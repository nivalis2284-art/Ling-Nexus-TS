import {promises as fs} from 'node:fs';
import path from 'node:path';
import {
  canonicalWorkspace, resolveWorkspacePath, runWorkspaceGit, WorkspaceBoundaryError, workspaceRelativePath,
} from './tools/workspace.js';

const RULE_FILES = ['AGENTS.md', 'CLAUDE.md', 'NEXUS.md'];
const WORKSPACE_SKILLS = '.nexus/skills';

interface WorkspaceRule {
  path: string;
  scope: string;
  content: string;
}

interface DirectorySkill {
  id: string;
  manifest: string;
}

function unavailable(error: unknown): boolean {
  return error instanceof WorkspaceBoundaryError
    || ['ENOENT', 'ENOTDIR', 'ELOOP'].includes((error as NodeJS.ErrnoException | null | undefined)?.code ?? '');
}

async function readRule(file: string, signal?: AbortSignal): Promise<string> {
  return fs.readFile(file, {encoding: 'utf8', signal});
}

async function gitOverview(root: string, signal?: AbortSignal): Promise<string | undefined> {
  try {
    // A workspace that is a subdirectory of a parent repository has no Git prompt of its own.
    const marker = await fs.lstat(path.join(root, '.git'));
    if (!marker.isFile() && !marker.isDirectory()) return undefined;
    const top = await runWorkspaceGit(root, ['rev-parse', '--show-toplevel'], signal);
    if (!top || path.relative(root, top)) return undefined;
    const [branch, commit] = await Promise.allSettled([
      runWorkspaceGit(root, ['symbolic-ref', '--quiet', '--short', 'HEAD'], signal),
      runWorkspaceGit(root, ['rev-parse', '--short', 'HEAD'], signal),
    ]);
    signal?.throwIfAborted();
    const name = branch.status === 'fulfilled' ? branch.value.slice(0, 160) : undefined;
    const oid = commit.status === 'fulfilled' && /^[a-f0-9]{4,64}$/i.test(commit.value) ? commit.value : undefined;
    if (!name && !oid) return undefined;
    const repo = path.basename(root).replace(/\p{Cc}/gu, ' ').slice(0, 120) || 'workspace';
    return `Git repository ${repo} · ${name ? `branch ${name}` : 'detached HEAD'} · ${oid ? `commit ${oid}` : 'no commits yet'}`;
  } catch {
    signal?.throwIfAborted();
    return undefined;
  }
}

/** Return fresh project instructions in root-to-child order for the touched directories. */
export async function workspaceContext(
  workspace: string, directories: string[], signal?: AbortSignal, includeGit = true,
): Promise<{rules: WorkspaceRule[]; git?: string}> {
  signal?.throwIfAborted();
  const root = await canonicalWorkspace(workspace);
  const scopes = new Set([root]);
  for (const requested of directories) {
    signal?.throwIfAborted();
    try {
      let directory = await resolveWorkspacePath(root, requested);
      while (path.relative(root, directory) && !scopes.has(directory)) {
        scopes.add(directory);
        directory = path.dirname(directory);
      }
    } catch (error) {
      if (!unavailable(error)) throw error;
    }
  }
  const rules: WorkspaceRule[] = [];
  for (const directory of [...scopes].sort()) {
    for (const name of RULE_FILES) {
      signal?.throwIfAborted();
      try {
        const file = await resolveWorkspacePath(root, path.join(directory, name));
        if (!(await fs.stat(file, {throwIfNoEntry: false}))?.isFile()) continue;
        const content = await readRule(file, signal);
        rules.push({path: workspaceRelativePath(root, file), scope: workspaceRelativePath(root, directory), content});
      } catch (error) {
        if (!unavailable(error)) throw error;
      }
    }
  }
  const git = includeGit ? await gitOverview(root, signal) : undefined;
  signal?.throwIfAborted();
  return git ? {rules, git} : {rules};
}

/** For workspace file tools, record the target directory or the parent of a file. */
export async function workspaceTouched(
  workspace: string, args: Record<string, unknown>, signal?: AbortSignal,
): Promise<string[]> {
  signal?.throwIfAborted();
  if (typeof args.path !== 'string' || !args.path || args.path.includes('\0')) return [];
  const root = await canonicalWorkspace(workspace);
  try {
    const file = await resolveWorkspacePath(root, args.path);
    const stat = await fs.stat(file, {throwIfNoEntry: false});
    const directory = stat?.isDirectory() || (!stat && /[\\/]$/.test(args.path)) ? file : path.dirname(file);
    signal?.throwIfAborted();
    return [workspaceRelativePath(root, directory)];
  } catch (error) {
    signal?.throwIfAborted();
    if (!unavailable(error)) throw error;
    return [];
  }
}

function skillRelativePath(value: string): string {
  const relative = value.replaceAll('\\', '/');
  if (!relative || relative.startsWith('/') || /[:\0]/.test(relative)) throw new Error('Expected a relative skill path');
  return relative;
}

function validSkillId(id: string): boolean {
  return !!id && id !== '.' && id !== '..' && !/[\\/:\0]/.test(id);
}

async function skillText(directory: string, resource: string, signal?: AbortSignal): Promise<string | undefined> {
  signal?.throwIfAborted();
  const file = await resolveWorkspacePath(directory, resource);
  if (!(await fs.stat(file, {throwIfNoEntry: false}))?.isFile()) return undefined;
  const data = await fs.readFile(file, {signal});
  try {
    const text = new TextDecoder('utf-8', {fatal: true}).decode(data);
    return text.includes('\0') ? undefined : text;
  } catch {
    return undefined;
  }
}

export async function discoverDirectorySkills(
  root: string, relativeDirectory: string, signal?: AbortSignal,
): Promise<DirectorySkill[]> {
  signal?.throwIfAborted();
  const canonical = await canonicalWorkspace(root);
  let directory;
  let entries;
  try {
    directory = await resolveWorkspacePath(canonical, skillRelativePath(relativeDirectory));
    entries = await fs.readdir(directory, {withFileTypes: true});
  } catch (error) {
    if (!unavailable(error)) throw error;
    return [];
  }
  const skills: DirectorySkill[] = [];
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    signal?.throwIfAborted();
    if ((!entry.isDirectory() && !entry.isSymbolicLink()) || !validSkillId(entry.name)) continue;
    try {
      const folder = await resolveWorkspacePath(directory, entry.name);
      const manifest = await skillText(folder, 'SKILL.md', signal);
      if (manifest !== undefined) skills.push({id: entry.name, manifest});
    } catch (error) {
      if (!unavailable(error)) throw error;
    }
  }
  signal?.throwIfAborted();
  return skills;
}

export async function readDirectorySkill(
  root: string, relativeDirectory: string, id: string, resource: string | undefined, signal?: AbortSignal,
): Promise<string> {
  signal?.throwIfAborted();
  if (!validSkillId(id)) throw new Error('Invalid skill ID');
  const canonical = await canonicalWorkspace(root);
  const directory = await resolveWorkspacePath(canonical, skillRelativePath(relativeDirectory));
  const folder = await resolveWorkspacePath(directory, id);
  const manifest = await skillText(folder, 'SKILL.md', signal);
  if (manifest === undefined) throw new Error('Skill has no readable UTF-8 SKILL.md');
  const content = resource === undefined ? manifest : await skillText(folder, skillRelativePath(resource), signal);
  signal?.throwIfAborted();
  if (content === undefined) throw new Error('Skill resource must be a UTF-8 text file');
  return content;
}

export function workspaceSkills(workspace: string, signal?: AbortSignal): Promise<DirectorySkill[]> {
  return discoverDirectorySkills(workspace, WORKSPACE_SKILLS, signal);
}

export function readWorkspaceSkill(
  workspace: string, id: string, resource: string | undefined, signal?: AbortSignal,
): Promise<string> {
  return readDirectorySkill(workspace, WORKSPACE_SKILLS, id, resource, signal);
}
