import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { promises as fs, type BigIntStats } from 'node:fs';
import type { FileHandle } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { checkAbort, stringArgument, type Tool, type ToolContext } from './types.js';
import type { FileChange, RequestView } from '../../core/types.js';
import { ApprovalBaselineChanged, directoryApproval, patchApproval, pathTarget, workspaceTargets } from '../../core/permission.js';

const execFileAsync = promisify(execFile);
const DEFAULT_READ_LINES = 200;
const MAX_READ_BYTES = 32 * 1024;
const MAX_GREP_FILE_BYTES = 2 * 1024 * 1024;
const BINARY_PROBE_BYTES = 4 * 1024;
const skippedDirectories = new Set(['.git', '.hg', '.svn', 'node_modules']);
const composerSkippedDirectories = new Set([...skippedDirectories, 'dist', 'target', 'build', '.venv']);
const composerScanLimit = 10_000;
const skippedSearchErrors = new Set(['EACCES', 'EPERM', 'ELOOP', 'ENOENT', 'ENOTDIR']);
const committingFiles = new Set<string>();

function comparisonPath(value: string): string {
  return process.platform === 'win32' ? value.toLowerCase() : value;
}

function isWithin(root: string, target: string): boolean {
  const relative = path.relative(comparisonPath(root), comparisonPath(target));
  return relative === '' || (!path.isAbsolute(relative) && relative !== '..' && !relative.startsWith(`..${path.sep}`));
}

export function workspaceRelativePath(root: string, target: string): string {
  return path.relative(root, target).split(path.sep).join('/') || '.';
}

export class WorkspaceBoundaryError extends Error {}

export async function canonicalWorkspace(workspace: string): Promise<string> {
  const root = await fs.realpath(workspace);
  if (!(await fs.stat(root)).isDirectory()) throw new Error('Workspace must be a directory');
  return root;
}

/** Resolve each link inside the boundary before following it, including Windows junctions. */
export async function resolveWorkspacePath(root: string, requested: string): Promise<string> {
  const target = path.resolve(root, requested);
  if (!isWithin(root, target)) throw new WorkspaceBoundaryError('Path is outside the workspace');
  let links = 0;

  const canonical = async (existing: string): Promise<string> => {
    const resolved = await fs.realpath(existing);
    if (!isWithin(root, resolved)) throw new WorkspaceBoundaryError('Path resolves outside the workspace');
    return resolved;
  };

  async function resolveInside(destination: string, allowMissing: boolean): Promise<string> {
    const relative = path.relative(root, destination);
    if (!relative) return root;
    const parts = relative.split(path.sep);
    let directory = root;
    for (const [index, part] of parts.entries()) {
      const entry = path.join(directory, part);
      let stat;
      try {
        stat = await fs.lstat(entry);
      } catch (error) {
        if (!allowMissing || (error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
        return path.join(await canonical(directory), ...parts.slice(index));
      }
      if (stat.isSymbolicLink()) {
        if (++links > 40) throw new WorkspaceBoundaryError('Too many symbolic links in workspace path');
        const linked = path.resolve(directory, await fs.readlink(entry));
        if (!isWithin(root, linked)) throw new WorkspaceBoundaryError('Path resolves outside the workspace');
        directory = await resolveInside(linked, false);
      } else {
        directory = entry;
      }
    }
    return canonical(directory);
  }
  return resolveInside(target, true);
}

export async function workspacePermissionTarget(workspace: string, _name: string, args: Record<string, unknown>,
  tool?: Pick<Tool, 'permissionTarget' | 'workspacePaths'>) {
  if (!tool?.permissionTarget?.path) return undefined;
  const root = await canonicalWorkspace(workspace);
  const targets = await Promise.all(workspaceTargets(tool, args).map(async file =>
    workspaceRelativePath(root, await resolveWorkspacePath(root, file))));
  return {targets, ignorePathCase: process.platform === 'win32'};
}

export async function workspaceForContext(workspace: string, ctx: ToolContext): Promise<string> {
  checkAbort(ctx.signal);
  const expected = await canonicalWorkspace(workspace);
  checkAbort(ctx.signal);
  if (comparisonPath(expected) !== comparisonPath(path.resolve(ctx.workspace))) throw new Error('Tool belongs to a different workspace');
  return expected;
}

function fileVersion(info: BigIntStats | undefined): string {
  return info ? [info.dev, info.ino, info.size, info.mtimeNs].join(':') : 'missing';
}

async function fileInfo(target: string): Promise<BigIntStats | undefined> {
  const info = await fs.lstat(target, {bigint: true}).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error;
    return undefined;
  });
  if (info && !info.isFile()) throw new Error('Path must be a regular file');
  return info;
}

function requireVersion(info: BigIntStats | undefined, expected: string | undefined, readAgain?: string): void {
  if (expected !== undefined && fileVersion(info) !== expected) {
    throw new ApprovalBaselineChanged('File changed since it was last read or staged', readAgain);
  }
}

function expectedVersion(args: Record<string, unknown>): string | undefined {
  const value = args.expectedVersion;
  if (value !== undefined && (typeof value !== 'string' || !value)) throw new Error('expectedVersion must be a non-empty string');
  return value;
}

async function writeText(root: string, target: string, content: string | Buffer, before: BigIntStats | undefined, signal: AbortSignal, mode?: number): Promise<void> {
  const key = comparisonPath(target);
  if (comparisonPath(await resolveWorkspacePath(root, target)) !== key) throw new Error('File path changed before writing');
  checkAbort(signal);
  const temp = path.join(path.dirname(target), `.nexus-write-${randomUUID()}`);
  let data;
  try {
    data = await fs.open(temp, 'wx');
    if (mode !== undefined || before) await data.chmod(mode ?? Number(before!.mode));
    await data.writeFile(content, {encoding: 'utf8', signal});
    await data.sync();
    await data.close();
    data = undefined;
    checkAbort(signal);
    if (committingFiles.has(key)) throw new Error('File changed or has another write in progress');
    committingFiles.add(key);
    try {
      if (comparisonPath(await resolveWorkspacePath(root, target)) !== key) throw new Error('File path changed before writing');
      requireVersion(await fileInfo(target), fileVersion(before));
      checkAbort(signal);
      await fs.rename(temp, target);
    } finally {
      committingFiles.delete(key);
    }
  } finally {
    await data?.close().catch(() => undefined);
    await fs.rm(temp, {force: true}).catch(() => undefined);
  }
}

async function gitKeyFromMarkers(root: string): Promise<string | undefined> {
  let directory = root;
  for (;;) {
    const marker = path.join(directory, '.git');
    const stat = await fs.lstat(marker).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error;
      return undefined;
    });
    if (stat) {
      let gitDirectory = marker;
      if (stat.isFile()) {
        const markerText = await fs.readFile(marker, 'utf8');
        const match = /^gitdir: ([^\r\n]+)\r?\n?$/.exec(markerText);
        if (!match) return undefined;
        gitDirectory = path.resolve(directory, match[1]);
      } else if (!stat.isDirectory() && !stat.isSymbolicLink()) {
        return undefined;
      }
      gitDirectory = await fs.realpath(gitDirectory);
      if (!(await fs.stat(gitDirectory)).isDirectory()) return undefined;
      try {
        const common = (await fs.readFile(path.join(gitDirectory, 'commondir'), 'utf8')).replace(/\r?\n$/, '');
        gitDirectory = await fs.realpath(path.resolve(gitDirectory, common));
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      }
      return `git:${comparisonPath(gitDirectory)}`;
    }
    const parent = path.dirname(directory);
    if (parent === directory) return undefined;
    directory = parent;
  }
}

export async function runWorkspaceGit(root: string, args: string[], signal?: AbortSignal, maxBuffer = 64 * 1024): Promise<string> {
  const {stdout} = await execFileAsync('git', ['-C', root, ...args], {
    env: process.env, signal, windowsHide: true, maxBuffer,
  });
  return stdout.replace(/\r?\n$/, '');
}

/** Linked Git worktrees share the common Git directory and therefore one write key. */
export async function resolveWorkspaceWriteKey(workspace: string): Promise<string> {
  const root = await canonicalWorkspace(workspace);
  try {
    const common = await runWorkspaceGit(root, ['rev-parse', '--git-common-dir']);
    if (!common) throw new Error('Git did not return a common directory');
    const commonDir = await fs.realpath(path.resolve(root, common));
    return `git:${comparisonPath(commonDir)}`;
  } catch {
    // Filesystem markers preserve lock grouping when Git is unavailable or refuses the repository.
    const key = await gitKeyFromMarkers(root).catch(() => undefined);
    return key ?? `directory:${comparisonPath(root)}`;
  }
}

function readRange(args: Record<string, unknown>): {startLine: number; lineCount: number} {
  const {offset, startLine, lineCount, limit} = args;
  if (offset !== undefined && (typeof offset !== 'number' || !Number.isSafeInteger(offset) || offset < 0 || offset === Number.MAX_SAFE_INTEGER)) {
    throw new Error('offset must be a non-negative integer smaller than Number.MAX_SAFE_INTEGER');
  }
  const first = startLine === undefined ? (offset ?? 0) + 1 : startLine;
  if (typeof first !== 'number' || !Number.isSafeInteger(first) || first < 1 || (offset !== undefined && first !== offset + 1)) {
    throw new Error('startLine must be a positive integer consistent with offset');
  }
  const count = lineCount === undefined ? limit ?? DEFAULT_READ_LINES : lineCount;
  if (typeof count !== 'number' || !Number.isSafeInteger(count) || count < 1 || (limit !== undefined && count !== limit)) {
    throw new Error('lineCount must be a positive integer consistent with limit');
  }
  return {startLine: first, lineCount: count};
}

async function readTextPage(target: string, startLine: number, lineCount: number, signal: AbortSignal, byteOffset?: number) {
  const info = await fileInfo(target);
  if (!info) throw new Error('File not found');
  const version = fileVersion(info);
  checkAbort(signal);
  const file = await fs.open(target, 'r');
  try {
    requireVersion(await file.stat({bigint: true}), version);
    const chunk = Buffer.allocUnsafe(64 * 1024);
    let line = 1;
    let position = byteOffset ?? 0;
    if (byteOffset === undefined) while (line < startLine) {
      checkAbort(signal);
      const {bytesRead} = await file.read(chunk, 0, chunk.length, position);
      if (!bytesRead) break;
      let offset = 0;
      while (line < startLine) {
        const newline = chunk.indexOf(10, offset);
        if (newline < 0 || newline >= bytesRead) break;
        line++;
        offset = newline + 1;
      }
      position += line === startLine ? offset : bytesRead;
    }
    if (byteOffset !== undefined) line = startLine;
    const page = Buffer.allocUnsafe(MAX_READ_BYTES);
    let used = (await file.read(page, 0, page.length, position)).bytesRead;
    let lines = 0;
    for (let i = 0; i < used; i++) {
      if (page[i] === 10 && ++lines === lineCount) { used = i + 1; break; }
    }
    // Only a byte-limited partial line can end in the middle of a character.
    const maxTrim = used === page.length && page[used - 1] !== 10 && position + used < Number(info.size)
      ? Math.min(3, used - 1) : 0;
    let content = '';
    let encoding = 'utf-8';
    let decoded = false;
    for (const candidate of ['utf-8', 'gb18030']) {
      for (let trim = 0; trim <= maxTrim; trim++) {
        try {
          content = new TextDecoder(candidate, {fatal: true, ignoreBOM: true}).decode(page.subarray(0, used - trim));
          used -= trim;
          encoding = candidate;
          decoded = true;
          break;
        } catch { /* A character can cross the page boundary. */ }
      }
      if (decoded) break;
    }
    if (!decoded) { encoding = 'gb18030'; content = new TextDecoder(encoding).decode(page.subarray(0, used)); }
    const returned = page.subarray(0, used);
    const newlines = returned.reduce((count, byte) => count + Number(byte === 10), 0);
    const endLine = used ? startLine + newlines - Number(returned[used - 1] === 10) : startLine - 1;
    const more = position + used < Number(info.size);
    const partial = more && used > 0 && returned[used - 1] !== 10;
    const nextLine = more ? startLine + newlines : null;
    requireVersion(await file.stat({bigint: true}), version);
    checkAbort(signal);
    return {content, startLine, endLine, nextLine, version,
      ...(partial ? {nextByteOffset: position + used} : {}), ...(encoding === 'utf-8' ? {} : {encoding})};
  } finally {
    await file.close();
  }
}

function optionalString(args: Record<string, unknown>, name: string, fallback: string): string {
  const value = args[name];
  if (value === undefined) return fallback;
  if (typeof value !== 'string') throw new Error(`${name} must be a string`);
  return value;
}

function maxResults(args: Record<string, unknown>): number {
  const value = args.maxResults ?? 1000;
  if (!Number.isInteger(value) || (value as number) < 1 || (value as number) > 10000) {
    throw new Error('maxResults must be an integer between 1 and 10000');
  }
  return value as number;
}

interface WorkspaceEntry {
  absolute: string;
  relative: string;
  searchRelative: string;
  directory: boolean;
}

async function readable<T>(operation: () => Promise<T>): Promise<T | undefined> {
  try {
    return await operation();
  } catch (error) {
    if (skippedSearchErrors.has((error as NodeJS.ErrnoException).code ?? '')) return undefined;
    throw error;
  }
}

function skippedPath(base: string, target: string, skipped = skippedDirectories): boolean {
  return path.relative(base, target).split(path.sep).some(part => skipped.has(part.toLowerCase()));
}

async function* directoryEntries(directory: string, streamEntries: boolean) {
  if (streamEntries) {
    const handle = await readable(() => fs.opendir(directory));
    if (handle) yield* handle;
  } else {
    const entries = await readable(() => fs.readdir(directory, {withFileTypes: true}));
    if (entries) yield* entries.sort((a, b) => a.name.localeCompare(b.name));
  }
}

async function* searchEntries(root: string, start: string, signal: AbortSignal, includeIgnored: boolean,
  status?: {skipped: number; truncated: boolean}): AsyncGenerator<WorkspaceEntry> {
  const ignored = new Set<string>();
  if (!includeIgnored) {
    try {
      const output = await runWorkspaceGit(root, ['ls-files', '--others', '--ignored', '--exclude-standard',
        '--directory', '-z'], signal, 8 * 1024 * 1024);
      for (const entry of output.split('\0')) if (entry) ignored.add(comparisonPath(path.resolve(root, entry)));
    } catch {
      checkAbort(signal);
    }
  }
  yield* walk(root, start, signal, includeIgnored ? new Set(['.git', '.hg', '.svn']) : skippedDirectories, undefined, ignored, status);
}

async function* walk(root: string, start: string, signal: AbortSignal, skipped = skippedDirectories, limit?: number,
  ignored = new Set<string>(), status?: {skipped: number; truncated: boolean}): AsyncGenerator<WorkspaceEntry> {
  checkAbort(signal);
  const initial = await readable(() => fs.stat(start));
  if (!initial) return;
  if (initial.isFile()) {
    yield {
      absolute: start,
      relative: path.relative(root, start).split(path.sep).join('/'),
      searchRelative: path.basename(start),
      directory: false,
    };
    return;
  }
  if (!initial.isDirectory()) return;
  const visited = new Set<string>();
  let remaining = limit ?? Infinity;
  async function* visit(directory: string, shownDirectory: string): AsyncGenerator<WorkspaceEntry> {
    checkAbort(signal);
    if (remaining <= 0) { if (status) status.truncated = true; return; }
    const canonical = await readable(() => fs.realpath(directory));
    if (!canonical || !isWithin(root, canonical) || skippedPath(start, canonical, skipped) || visited.has(comparisonPath(canonical))) return;
    visited.add(comparisonPath(canonical));
    for await (const entry of directoryEntries(canonical, limit !== undefined)) {
      checkAbort(signal);
      if (remaining-- <= 0) { if (status) status.truncated = true; return; }
      const visible = path.join(shownDirectory, entry.name);
      const candidate = path.join(canonical, entry.name);
      if (ignored.has(comparisonPath(visible)) || (skipped.has(entry.name.toLowerCase()) && !entry.isFile())) {
        if (status) status.skipped++;
        continue;
      }
      const absolute = entry.isSymbolicLink() ? await readable(() => fs.realpath(candidate)) : candidate;
      if (!absolute || !isWithin(root, absolute) || skippedPath(start, absolute, skipped)) continue;
      const stat = entry.isSymbolicLink() ? await readable(() => fs.stat(absolute)) : entry;
      if (!stat) continue;
      if (!stat.isDirectory() && !stat.isFile()) continue;
      const relative = path.relative(root, visible).split(path.sep).join('/');
      const searchRelative = path.relative(start, visible).split(path.sep).join('/');
      yield { absolute, relative, searchRelative, directory: stat.isDirectory() };
      if (stat.isDirectory()) yield* visit(absolute, visible);
    }
  }
  yield* visit(start, start);
}

function matchCost(text: string, query: string): number {
  const direct = text.indexOf(query);
  if (direct !== -1) return direct;
  let previous = -1;
  let gap = 0;
  for (const character of query) {
    const next = text.indexOf(character, previous + 1);
    if (next === -1) return Infinity;
    gap += next - previous - 1;
    previous = next;
  }
  return 100 + gap;
}

/** Return workspace-relative file names for the owner composer. */
export async function findWorkspaceFiles(workspace: string, query: string, signal: AbortSignal): Promise<{files: string[]; truncated: boolean; skipped: number}> {
  const root = await canonicalWorkspace(workspace);
  const terms = query.trim().toLowerCase().replaceAll('\\', '/').split(/\s+/).filter(Boolean);
  const ranked: {file: string; score: number}[] = [];
  const status = {truncated: false, skipped: 0};
  const limit = 18;
  const compare = (a: typeof ranked[number], b: typeof ranked[number]) => a.score - b.score || a.file.localeCompare(b.file);
  for await (const entry of walk(root, root, signal, composerSkippedDirectories, terms.length ? composerScanLimit : undefined, undefined, status)) {
    if (entry.directory) continue;
    if (!terms.length) {
      ranked.push({file: entry.relative, score: 0});
      if (ranked.length >= limit) { status.truncated = true; break; }
      continue;
    }
    const relative = entry.relative.toLowerCase();
    const basename = path.posix.basename(relative);
    const score = terms.reduce((sum, term) => sum + Math.min(matchCost(basename, term), 20 + matchCost(relative, term)), 0);
    if (!Number.isFinite(score)) continue;
    const value = {file: entry.relative, score};
    if (ranked.length === limit) status.truncated = true;
    if (ranked.length === limit && compare(value, ranked[limit - 1]) >= 0) continue;
    ranked.push(value);
    ranked.sort(compare);
    if (ranked.length > limit) ranked.pop();
  }
  return {files: ranked.map(item => item.file), ...status};
}

async function fill(file: FileHandle, buffer: Buffer, signal: AbortSignal, start = 0): Promise<number> {
  let offset = start;
  while (offset < buffer.length) {
    checkAbort(signal);
    const {bytesRead} = await file.read(buffer, offset, buffer.length - offset, offset);
    if (!bytesRead) break;
    offset += bytesRead;
  }
  checkAbort(signal);
  return offset;
}

function textContent(bytes: Buffer, partial = false): string | undefined {
  if (bytes.includes(0)) return undefined;
  let controls = 0;
  for (const byte of bytes) {
    if (byte < 32 && (byte < 9 || byte > 13)) controls++;
  }
  if (controls > bytes.length / 20) return undefined;
  try {
    return new TextDecoder('utf-8', {fatal: true, ignoreBOM: true}).decode(bytes, {stream: partial});
  } catch {
    return undefined;
  }
}

async function grepContent(root: string, _start: string, target: string, signal: AbortSignal): Promise<string | undefined> {
  return readable(async () => {
    const filePath = await fs.realpath(target);
    if (!isWithin(root, filePath)) return undefined;
    const info = await fs.stat(filePath);
    if (!info.isFile() || info.size > MAX_GREP_FILE_BYTES) return undefined;
    const file = await fs.open(filePath, 'r');
    try {
      const current = await file.stat();
      if (!current.isFile() || current.size > MAX_GREP_FILE_BYTES) return undefined;
      const probe = Buffer.alloc(Math.min(current.size, BINARY_PROBE_BYTES));
      const probed = await fill(file, probe, signal);
      if (current.size <= probe.length || probed < probe.length) return textContent(probe.subarray(0, probed));
      if (textContent(probe, true) === undefined) return undefined;
      const bytes = Buffer.alloc(current.size);
      probe.copy(bytes);
      const length = await fill(file, bytes, signal, probed);
      return textContent(bytes.subarray(0, length));
    } finally {
      await file.close();
    }
  });
}

type MutationTool = 'write' | 'edit' | 'apply_patch';
type PreparedChange = FileChange & {target: string; info?: BigIntStats; afterBinary?: string};

function patchFiles(args: Record<string, unknown>): Record<string, unknown>[] {
  if (!Array.isArray(args.files) || !args.files.length) throw new Error('Expected at least one patch file');
  return args.files.map(item => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) throw new Error('Expected a patch file object');
    return item as Record<string, unknown>;
  });
}

export function patchPaths(args: Record<string, unknown>): string[] {
  return patchFiles(args).map(file => stringArgument(file, 'path'));
}

function replacement(text: string, oldText: string, newText: string): string {
  const bom = text.startsWith('\uFEFF') ? '\uFEFF' : '';
  const content = text.slice(bom.length);
  const exact = content.includes(oldText);
  // The read view accepts LF input for CRLF files, but replacement keeps the original line endings.
  const lineEnding = content.includes('\r\n') ? '\r\n' : '\n';
  const needle = !exact && lineEnding === '\r\n' ? oldText.replace(/\r?\n/g, lineEnding) : oldText;
  const index = content.indexOf(needle);
  if (index < 0) throw new Error('oldText was not found; re-read the file for exact context');
  if (content.indexOf(needle, index + 1) >= 0) throw new Error('oldText occurs more than once; include surrounding lines');
  const replacementText = lineEnding === '\r\n' ? newText.replace(/\r?\n/g, lineEnding) : newText;
  return bom + content.slice(0, index) + replacementText + content.slice(index + needle.length);
}

async function readChange(root: string, name: string, signal: AbortSignal, overwrite = false) {
  const target = await resolveWorkspacePath(root, name);
  const relative = workspaceRelativePath(root, target);
  const info = await fileInfo(target);
  checkAbort(signal);
  const beforeUnavailable = !!(info && overwrite && info.size > 32n * 1024n * 1024n);
  const bytes = info && !beforeUnavailable ? await fs.readFile(target, {signal}) : undefined;
  const before = bytes ? textContent(bytes) : null;
  if (before === undefined && !overwrite) throw new Error('File is not valid UTF-8 text: ' + relative);
  requireVersion(await fileInfo(target), fileVersion(info));
  return {target, path: relative, info, before: before ?? null, mode: info ? Number(info.mode) : undefined,
    beforeBinary: before === undefined ? bytes?.toString('base64') : undefined, beforeUnavailable};
}

async function prepareChanges(root: string, name: MutationTool, args: Record<string, unknown>, ctx: ToolContext): Promise<PreparedChange[]> {
  const changes: PreparedChange[] = [];
  const seen = new Set<string>();
  for (const item of name === 'apply_patch' ? patchFiles(args) : [args]) {
    const current = await readChange(root, stringArgument(item, 'path'), ctx.signal, name === 'write');
    requireVersion(current.info, expectedVersion(item), current.path);
    if (ctx.approvedVersions) {
      if (!Object.hasOwn(ctx.approvedVersions, current.path)) throw new ApprovalBaselineChanged('File path changed after approval');
      requireVersion(current.info, ctx.approvedVersions[current.path]);
    }
    const target = comparisonPath(current.target);
    if (seen.has(target)) throw new Error('Patch lists the same file more than once: ' + current.path);
    seen.add(target);
    const action = name === 'apply_patch' ? item.action : name;
    let after: string | null;
    if (action === 'delete') {
      if (!current.info) throw new Error('File not found: ' + current.path);
      after = null;
    } else if (action === 'edit') {
      if (current.before === null) throw new Error('File not found: ' + current.path);
      if (typeof item.newText !== 'string') throw new Error('newText must be a string');
      after = replacement(current.before, stringArgument(item, 'oldText'), item.newText);
    } else if (action === 'create' || action === 'write') {
      if (action === 'create' && current.info) throw new Error('File already exists: ' + current.path);
      const value = action === 'write' ? item.content : item.newText;
      if (typeof value !== 'string') throw new Error('New file content must be a string');
      after = value;
    } else throw new Error('Invalid patch action');
    changes.push({...current, after});
  }
  return changes;
}

function previewChanges(changes: PreparedChange[]): NonNullable<RequestView['writePreview']> {
  const files = changes.map(({path, before, after, beforeBinary, beforeUnavailable, afterBinary}) => {
    return {path, before, after: afterBinary === undefined ? after : '', truncated: false,
      ...(beforeBinary !== undefined ? {beforeBinary: true} : {}),
      ...(afterBinary !== undefined ? {afterBinary: true} : {}),
      ...(beforeUnavailable ? {beforeUnavailable: true} : {})};
  });
  return {text: files[0].before ?? '', truncated: files.some(file => file.truncated), files,
    versions: Object.fromEntries(changes.map(change => [change.path, fileVersion(change.info)]))};
}

async function applyChanges(root: string, changes: PreparedChange[], ctx: ToolContext): Promise<void> {
  for (const change of changes) requireVersion(await fileInfo(change.target), fileVersion(change.info));
  const applied: FileChange[] = [];
  try {
    for (const change of changes) {
      if (change.before === change.after && change.beforeBinary === change.afterBinary && !change.beforeUnavailable) continue;
      checkAbort(ctx.signal);
      if (change.after === null && change.afterBinary === undefined) {
        if (comparisonPath(await resolveWorkspacePath(root, change.path)) !== comparisonPath(change.target)) {
          throw new Error('Path changed before deletion');
        }
        requireVersion(await fileInfo(change.target), fileVersion(change.info));
        await fs.unlink(change.target);
      } else {
        await fs.mkdir(path.dirname(change.target), {recursive: true});
        const content = change.afterBinary === undefined ? change.after! : Buffer.from(change.afterBinary, 'base64');
        await writeText(root, change.target, content, change.info, ctx.signal, change.mode);
      }
      const {path: relative, before, after, mode, beforeBinary, beforeUnavailable} = change;
      const appliedChange: FileChange = {path: relative, before, after, mode, beforeBinary, beforeUnavailable};
      applied.push(appliedChange);
      appliedChange.afterVersion = fileVersion(await fileInfo(change.target));
    }
  } catch (error) {
    if (!applied.length) throw error;
    try { await ctx.recordFileChanges?.(applied); }
    catch (journalError) {
      throw Object.assign(new Error('文件只完成部分变更，且无法保存撤销记录', {cause: journalError}), {uncertain: true});
    }
    throw Object.assign(new Error('文件变更只完成了一部分，请核查实际结果', {cause: error}), {uncertain: true});
  }
  if (applied.length) {
    try { await ctx.recordFileChanges?.(applied); }
    catch (error) { throw Object.assign(new Error('文件已变更，但无法保存撤销记录', {cause: error}), {uncertain: true}); }
  }
}

export async function undoFileChanges(workspace: string, changes: FileChange[], ctx: ToolContext, preview: boolean) {
  const root = await workspaceForContext(workspace, ctx);
  const prepared: PreparedChange[] = [];
  for (const change of changes.toReversed()) {
    const current = await readChange(root, change.path, ctx.signal);
    if (current.path !== change.path || current.before !== change.after
        || (change.afterVersion && change.afterVersion !== fileVersion(current.info))) {
      throw new Error('文件在操作后已经变化，请重新核对：' + change.path);
    }
    prepared.push({...current, after: change.before, afterBinary: change.beforeBinary, mode: change.mode});
  }
  const result = previewChanges(prepared);
  if (!preview) await applyChanges(root, prepared, ctx);
  return result;
}

const pathSchema = { type: 'string', description: 'Path relative to the workspace, or an absolute path within it.' };
const fileVersionSchema = { type: 'string', description: 'File version returned by read. Use "missing" to require a new file.' };
const lineCountSchema = { type: 'integer', minimum: 1 };

export function workspaceTools(workspace: string): Tool[] {
  const withPath = async (args: Record<string, unknown>, ctx: ToolContext) => {
    const root = await workspaceForContext(workspace, ctx);
    const target = await resolveWorkspacePath(root, stringArgument(args, 'path'));
    checkAbort(ctx.signal);
    return { root, target };
  };
  function mutationTool(name: MutationTool, description: string, inputSchema: Record<string, unknown>): Tool {
    return {
      name, description, inputSchema, readOnly: false, mutatesWorkspace: true, permissionTarget: pathTarget,
      approvalPolicy: name === 'apply_patch' ? patchApproval : directoryApproval,
      workspacePaths: name === 'apply_patch' ? patchPaths : undefined,
      revision: 'workspace:' + name + ':v2',
      async approvalPreview(args, ctx) {
        const root = await workspaceForContext(workspace, ctx);
        return previewChanges(await prepareChanges(root, name, args, ctx));
      },
      async execute(args, ctx) {
        const root = await workspaceForContext(workspace, ctx);
        const changes = await prepareChanges(root, name, args, ctx);
        await applyChanges(root, changes, ctx);
        return name === 'write' ? {path: changes[0].path}
          : name === 'edit' ? {replaced: 1} : {files: changes.map(change => change.path)};
      },
    };
  }
  return [
    {
      name: 'read', permissionTarget: pathTarget, pagedResult: true, description: 'Read a workspace file with UTF-8 or GB18030 decoding. Continue at nextLine and, when supplied, nextByteOffset as byteOffset.', readOnly: true, mutatesWorkspace: false,
      inputSchema: { type: 'object', properties: {
        path: pathSchema,
        startLine: {type: 'integer', minimum: 1, description: 'First line, starting at 1.'},
        offset: {type: 'integer', minimum: 0, description: 'Zero-based alternative to startLine.'},
        byteOffset: {type: 'integer', minimum: 0, description: 'Absolute byte cursor returned as nextByteOffset for a partial line.'},
        lineCount: {...lineCountSchema, description: `Default ${DEFAULT_READ_LINES} lines, up to ${MAX_READ_BYTES / 1024} KiB of file data.`},
        limit: {...lineCountSchema, description: 'Alternative to lineCount.'},
      }, required: ['path'], additionalProperties: false },
      async execute(args, ctx) {
        const {startLine, lineCount} = readRange(args);
        if (args.byteOffset !== undefined && (!Number.isSafeInteger(args.byteOffset) || (args.byteOffset as number) < 0)) throw new Error('byteOffset must be a non-negative integer');
        const { target } = await withPath(args, ctx);
        return readTextPage(target, startLine, lineCount, ctx.signal, args.byteOffset as number | undefined);
      },
    },
    mutationTool('write', 'Write a UTF-8 file inside the workspace, creating parent directories.', {
      type: 'object', properties: {path: pathSchema, content: {type: 'string'}, expectedVersion: fileVersionSchema},
      required: ['path', 'content'], additionalProperties: false,
    }),
    mutationTool('edit', 'Replace one unique string in a UTF-8 workspace file. Match against the read view without line prefixes.', {
      type: 'object', properties: {path: pathSchema, oldText: {type: 'string'}, newText: {type: 'string'}, expectedVersion: fileVersionSchema},
      required: ['path', 'oldText', 'newText'], additionalProperties: false,
    }),
    mutationTool('apply_patch', 'Apply a batch of exact text changes. For edits include unique oldText and replacement newText. For create supply newText. Delete applies to a whole file.', {
      type: 'object', required: ['files'], additionalProperties: false, properties: {
        files: {type: 'array', minItems: 1, items: {
          type: 'object', required: ['path', 'action'], additionalProperties: false, properties: {
            path: pathSchema, action: {enum: ['create', 'edit', 'delete']}, oldText: {type: 'string'},
            newText: {type: 'string'}, expectedVersion: fileVersionSchema,
          },
        }},
      },
    }),
    {
      name: 'glob', permissionTarget: pathTarget, description: 'Find workspace paths matching a glob pattern. Recursive searches respect Git ignore rules and skip dependency and version-control directories.', readOnly: true, mutatesWorkspace: false,
      inputSchema: { type: 'object', properties: { pattern: { type: 'string' }, path: pathSchema, includeIgnored: {type: 'boolean'}, maxResults: { type: 'integer', minimum: 1, maximum: 10000 } }, required: ['pattern'], additionalProperties: false },
      async execute(args, ctx) {
        const root = await workspaceForContext(workspace, ctx);
        const start = await readable(() => resolveWorkspacePath(root, optionalString(args, 'path', '.')));
        const pattern = stringArgument(args, 'pattern').replaceAll('\\', '/');
        const limit = maxResults(args);
        const matches: string[] = [];
        if (!start) return {matches, truncated: false};
        for await (const entry of searchEntries(root, start, ctx.signal, args.includeIgnored === true)) {
          if (path.posix.matchesGlob(entry.searchRelative, pattern)) {
            if (matches.length === limit) return { matches, truncated: true };
            matches.push(entry.relative);
          }
        }
        return { matches, truncated: false };
      },
    },
    {
      name: 'grep', permissionTarget: pathTarget, description: 'Search UTF-8 workspace files with a regular expression. Respects Git ignore rules. Skips binary files, files over 2 MiB, and dependency and version-control directories.', readOnly: true, mutatesWorkspace: false,
      inputSchema: { type: 'object', properties: { pattern: { type: 'string' }, path: pathSchema, glob: { type: 'string' }, caseInsensitive: { type: 'boolean' }, includeIgnored: {type: 'boolean'}, maxResults: { type: 'integer', minimum: 1, maximum: 10000 } }, required: ['pattern'], additionalProperties: false },
      async execute(args, ctx) {
        const root = await workspaceForContext(workspace, ctx);
        const start = await readable(() => resolveWorkspacePath(root, optionalString(args, 'path', '.')));
        const expression = new RegExp(stringArgument(args, 'pattern'), args.caseInsensitive === true ? 'i' : '');
        const glob = optionalString(args, 'glob', '**/*').replaceAll('\\', '/');
        const limit = maxResults(args);
        const matches: Array<{ path: string; line: number; text: string }> = [];
        const status = {skipped: 0, truncated: false};
        if (!start) return {matches, truncated: false, skipped: 1};
        for await (const entry of searchEntries(root, start, ctx.signal, args.includeIgnored === true, status)) {
          if (entry.directory || !path.posix.matchesGlob(entry.searchRelative, glob)) continue;
          const text = await grepContent(root, start, entry.absolute, ctx.signal);
          if (text === undefined) { status.skipped++; continue; }
          const lines = text.split(/\r?\n/);
          for (let index = 0; index < lines.length; index++) {
            checkAbort(ctx.signal);
            if (!expression.test(lines[index])) continue;
            if (matches.length === limit) return { matches, truncated: true, skipped: status.skipped };
            matches.push({ path: entry.relative, line: index + 1, text: lines[index] });
          }
        }
        return { matches, truncated: false, skipped: status.skipped };
      },
    },
  ];
}
