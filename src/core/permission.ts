import type { ToolMetadata } from '../plugins/types.js';
import type { Permissions, Tool } from './types.js';

export type PermissionAction = 'allow' | 'ask' | 'deny';

export function stricter(...actions: PermissionAction[]): PermissionAction {
  return actions.includes('deny') ? 'deny' : actions.includes('ask') ? 'ask' : 'allow';
}

/** A workspace mutation detected a changed baseline before making any changes. */
export class ApprovalBaselineChanged extends Error {
  constructor(message: string, readonly readAgain?: string) { super(message); }
}

export interface PermissionRule {
  tool: string;
  pattern: string;
  action: PermissionAction;
}

// Only the host may opt in to broader approval scopes or additional rule aliases.
export interface ApprovalPolicy {
  remember?: RememberedScope['kind'];
  aliases?: readonly string[];
}

export interface PermissionRequest {
  permissionTarget?: ToolMetadata['permissionTarget'];
  approvalPolicy?: ApprovalPolicy;
  mode: Permissions;
  rules?: readonly PermissionRule[];
  tool: string;
  args: Record<string, unknown>;
  /** True only when the tool is read-only and does not mutate the workspace. */
  readOnly: boolean;
  target?: string;
  targets?: string[];
  ignorePathCase?: boolean;
  wake?: boolean;
  /** The caller matched an approval in this session. */
  remembered?: boolean;
}

export interface PermissionSubject {
  runId: string;
  workspace: string;
  sessionId: string;
}

export interface PermissionOperation {
  approvalPolicy?: ApprovalPolicy;
  tool: string;
  args: Record<string, unknown>;
  targets?: string[];
}

export type RememberedScope =
  | {kind: 'directories'; directories: string[]}
  | {kind: 'shell'; prefix: string[]; cwd: string}
  | {kind: 'exact'};

type GlobToken =
  | {kind: 'star'}
  | {kind: 'any'}
  | {kind: 'literal'; value: string}
  | {kind: 'class'; values: string[]; negated: boolean};

function globTokens(pattern: string): GlobToken[] {
  const chars = Array.from(pattern);
  const tokens: GlobToken[] = [];
  for (let index = 0; index < chars.length; index++) {
    const char = chars[index];
    if (char === '*') {
      if (tokens.at(-1)?.kind !== 'star') tokens.push({kind: 'star'});
    } else if (char === '?') {
      tokens.push({kind: 'any'});
    } else if (char === '[') {
      let start = index + 1;
      const negated = chars[start] === '!';
      if (negated) start++;
      let end = start;
      if (chars[end] === ']') end++;
      while (end < chars.length && chars[end] !== ']') end++;
      if (end === chars.length) tokens.push({kind: 'literal', value: char});
      else {
        tokens.push({kind: 'class', values: chars.slice(start, end), negated});
        index = end;
      }
    } else tokens.push({kind: 'literal', value: char});
  }
  return tokens;
}

function classMatches(char: string, values: string[], negated: boolean): boolean {
  let found = false;
  for (let index = 0; index < values.length; index++) {
    if (index + 2 < values.length && values[index + 1] === '-') {
      const value = char.codePointAt(0)!;
      found ||= value >= values[index].codePointAt(0)! && value <= values[index + 2].codePointAt(0)!;
      index += 2;
    } else found ||= char === values[index];
  }
  return negated ? !found : found;
}

/** Python fnmatch-style globs: *, ?, character sets and [!...] negation. */
export function permissionGlob(pattern: string, value: string): boolean {
  const chars = Array.from(value);
  let previous = new Array<boolean>(chars.length + 1).fill(false);
  previous[0] = true;
  for (const token of globTokens(pattern)) {
    const current = new Array<boolean>(chars.length + 1).fill(false);
    if (token.kind === 'star') {
      current[0] = previous[0];
      for (let index = 1; index <= chars.length; index++) current[index] = previous[index] || current[index - 1];
    } else {
      for (let index = 1; index <= chars.length; index++) {
        const char = chars[index - 1];
        current[index] = previous[index - 1] && (token.kind === 'any'
          || (token.kind === 'literal' && char === token.value)
          || (token.kind === 'class' && classMatches(char, token.values, token.negated)));
      }
    }
    previous = current;
  }
  return previous[chars.length];
}

export const pathTarget = {field: 'path', path: true};
export const commandTarget = {field: 'command'};
export const skillTarget = {field: 'id', fallbackField: 'name'};

export const directoryApproval: ApprovalPolicy = {remember: 'directories'};
export const patchApproval: ApprovalPolicy = {...directoryApproval, aliases: ['write', 'edit']};
export const commandApproval: ApprovalPolicy = {remember: 'shell'};

// Compatibility for v1 callers that only supply a name. New tools carry their own metadata.
const legacy = new Map<string, ToolMetadata & {approvalPolicy?: ApprovalPolicy}>([
  ['read', {permissionTarget: pathTarget}], ['glob', {permissionTarget: pathTarget}], ['grep', {permissionTarget: pathTarget}],
  ['write', {permissionTarget: pathTarget, approvalPolicy: directoryApproval}],
  ['edit', {permissionTarget: pathTarget, approvalPolicy: directoryApproval}],
  ['apply_patch', {permissionTarget: pathTarget, approvalPolicy: patchApproval}],
  ['shell', {permissionTarget: commandTarget, approvalPolicy: commandApproval}],
  ['skill_read', {permissionTarget: skillTarget}],
]);

function targetValue(target: ToolMetadata['permissionTarget'], args: Record<string, unknown>): string {
  if (!target) return '';
  const value = args[target.field] ?? (target.fallbackField ? args[target.fallbackField] : undefined);
  return typeof value === 'string' && value ? value : target.path ? '.' : '';
}

// Filesystem resolution needs the original spelling, including literal backslashes on Unix.
export function workspaceTargets(tool: Pick<Tool, 'workspacePaths' | 'permissionTarget'>, args: Record<string, unknown>): string[] {
  return tool.workspacePaths?.(args) ?? (tool.permissionTarget?.path ? [targetValue(tool.permissionTarget, args)] : []);
}

export function permissionTarget(tool: string | ToolMetadata, args: Record<string, unknown>): string {
  const target = (typeof tool === 'string' ? legacy.get(tool) : tool)?.permissionTarget;
  const value = targetValue(target, args);
  return target?.path ? value.replaceAll('\\', '/') : value;
}

/** Later matching rules win for each affected path. */
export function decidePermission(request: PermissionRequest): PermissionAction {
  const {tool, mode, rules = [], readOnly, remembered, ignorePathCase} = request;
  const defaults = request.approvalPolicy || request.permissionTarget ? undefined : legacy.get(tool);
  const policy = request.approvalPolicy ?? defaults?.approvalPolicy;
  const tools = [tool, ...(policy?.aliases ?? [])];
  const descriptor = request.permissionTarget ?? defaults?.permissionTarget;
  const normalize = (value: string) => descriptor?.path
    ? (ignorePathCase ? value.toLowerCase() : value).replaceAll('\\', '/') : value;
  let result: PermissionAction = 'allow';
  for (const target of request.targets?.length ? request.targets : [request.target ?? targetValue(descriptor, request.args)]) {
    let action: PermissionAction = readOnly || mode === 'allow' ? 'allow' : 'ask';
    for (const rule of rules) {
      if (tools.some(name => permissionGlob(rule.tool, name)) && permissionGlob(normalize(rule.pattern || '*'), normalize(target))) {
        action = rule.action;
      }
    }
    if (action === 'deny') return 'deny';
    if (action === 'ask' && !remembered) result = 'ask';
  }
  return result;
}

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)
      .map(([key, item]) => [key, canonical(item)]));
  }
  return value;
}

function shellPrefix(command: string): string[] | undefined {
  // A remembered prefix only covers a simple invocation. Script syntax still needs an exact match.
  if (!/^[\w./:\\-]+(?: +[\w./:\\@%+=,-]+)*$/.test(command) || /[%!\x00]/.test(command)) return undefined;
  const words = command.split(/ +/);
  return words.slice(0, 2);
}

export function rememberedScope({tool, args, targets, approvalPolicy}: PermissionOperation): RememberedScope {
  const scope = (approvalPolicy ?? legacy.get(tool)?.approvalPolicy)?.remember;
  if (scope === 'shell' && typeof args.command === 'string') {
    const prefix = shellPrefix(args.command.trim());
    if (prefix) return {kind: 'shell', prefix, cwd: typeof args.cwd === 'string' ? args.cwd : '.'};
  }
  if (scope === 'directories') {
    const paths = targets?.length ? targets : typeof args.path === 'string' ? [args.path] : [];
    if (paths.length && paths.every(path => !/(^|[\\/])\.\.([\\/]|$)/.test(path))) {
      const directories = [...new Set(paths.map(path => {
        const normalized = path.replaceAll('\\', '/');
        return normalized.slice(0, normalized.lastIndexOf('/') + 1);
      }))].sort();
      return {kind: 'directories', directories};
    }
  }
  return {kind: 'exact'};
}

export function permissionFingerprint(subject: PermissionSubject, operation: PermissionOperation): string {
  const identity = [subject.sessionId, subject.runId, subject.workspace, operation.tool];
  const scope = rememberedScope(operation);
  if (scope.kind === 'shell') return JSON.stringify([...identity, scope.kind, scope.prefix, scope.cwd]);
  if (scope.kind === 'directories') return JSON.stringify([...identity, scope.kind, scope.directories]);
  return JSON.stringify([...identity, scope.kind, canonical(operation.args)]);
}

export function permissionMatches(saved: string, current: string): boolean {
  if (saved === current) return true;
  const [session, run, workspace, tool, kind, grant, cwd] = JSON.parse(saved);
  const [session2, run2, workspace2, tool2, kind2, target, cwd2] = JSON.parse(current);
  return session === session2 && run === run2 && workspace === workspace2 && tool === tool2 && kind === kind2 &&
    (kind === 'directories' ? (target as string[]).every(path => (grant as string[]).includes(path))
      : kind === 'shell' && cwd === cwd2 && (grant as string[]).every((word, i) => word === target[i]));
}
