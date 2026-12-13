import { redactMcpError } from '../src/desktop/tools/mcp.js';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { EventEmitter, once } from 'node:events';
import { promises as fs } from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { randomUUID } from 'node:crypto';
import { DesktopTools, resolveWorkspaceWriteKey, type Tool, type ToolContext } from '../src/desktop/tools/index.js';
import { ProcessManager } from '../src/desktop/tools/processes.js';
import { findWorkspaceFiles, undoFileChanges, workspaceTools } from '../src/desktop/tools/workspace.js';

async function withWorkspace(fn: (root: string, outside: string) => Promise<void>): Promise<void> {
  const temporary = await fs.mkdtemp(path.join(os.tmpdir(), 'nexus-desktop-'));
  const root = path.join(temporary, 'workspace');
  const outside = path.join(temporary, 'outside');
  await fs.mkdir(root);
  await fs.mkdir(outside);
  try {
    await fn(root, outside);
  } finally {
    await fs.rm(temporary, { recursive: true, force: true });
  }
}

function context(workspace: string, signal = new AbortController().signal): ToolContext {
  return { runId: randomUUID(), scope: 'work', workspace, signal };
}

function get(tools: Tool[], name: string): Tool {
  const tool = tools.find(candidate => candidate.name === name);
  assert.ok(tool, `missing tool ${name}`);
  return tool;
}

async function call(tools: Tool[], name: string, args: Record<string, unknown>, ctx: ToolContext): Promise<any> {
  return get(tools, name).execute(args, ctx);
}

async function waitFor(predicate: () => Promise<boolean>, timeoutMs = 8000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise(resolve => setTimeout(resolve, 40));
  }
  throw new Error('Timed out waiting for process output');
}

test('workspace tools confine paths and preserve normal file operations', async () => {
  await withWorkspace(async (root, outside) => {
    const desktop = new DesktopTools();
    try {
      const tools = desktop.getTools(root);
      const ctx = context(root);
      assert.equal(get(tools, 'read').readOnly, true);
      assert.equal(get(tools, 'write').mutatesWorkspace, true);
      assert.equal(get(tools, 'edit').readOnly, false);

      await call(tools, 'write', { path: 'docs/note.txt', content: 'first\nsecond\n' }, ctx);
      assert.equal((await call(tools, 'read', { path: 'docs/note.txt' }, ctx)).content, 'first\nsecond\n');
      await call(tools, 'edit', { path: 'docs/note.txt', oldText: 'second', newText: 'changed' }, ctx);
      assert.equal((await call(tools, 'read', { path: 'docs/note.txt' }, ctx)).content, 'first\nchanged\n');
      const cancelled = new AbortController();
      cancelled.abort();
      await assert.rejects(call(tools, 'write', { path: 'docs/note.txt', content: 'unwanted' }, context(root, cancelled.signal)));
      await assert.rejects(call(tools, 'edit', { path: 'docs/note.txt', oldText: 'changed', newText: 'unwanted' }, context(root, cancelled.signal)));
      assert.equal(await fs.readFile(path.join(root, 'docs/note.txt'), 'utf8'), 'first\nchanged\n');
      await assert.rejects(call(tools, 'edit', { path: 'docs/note.txt', oldText: 'missing', newText: '' }, ctx), /not found/);
      await call(tools, 'write', { path: 'docs/repeated.txt', content: 'x x' }, ctx);
      await assert.rejects(call(tools, 'edit', { path: 'docs/repeated.txt', oldText: 'x', newText: 'y' }, ctx), /more than once/);
      assert.deepEqual((await call(tools, 'glob', { pattern: '**/*.txt' }, ctx)).matches, ['docs/note.txt', 'docs/repeated.txt']);
      assert.deepEqual((await call(tools, 'glob', { path: 'docs', pattern: '*.txt' }, ctx)).matches, ['docs/note.txt', 'docs/repeated.txt']);
      assert.deepEqual((await call(tools, 'grep', { pattern: 'CHANGED', caseInsensitive: true, glob: '*.txt', path: 'docs' }, ctx)).matches,
        [{ path: 'docs/note.txt', line: 2, text: 'changed' }]);
      assert.deepEqual((await call(tools, 'grep', { pattern: 'first', path: 'docs/note.txt' }, ctx)).matches,
        [{ path: 'docs/note.txt', line: 1, text: 'first' }]);
      assert.equal((await call(tools, 'glob', { pattern: '**/*.txt', maxResults: 1 }, ctx)).truncated, true);

      await fs.writeFile(path.join(outside, 'secret.txt'), 'outside');
      await fs.symlink(outside, path.join(root, 'outside-link'), process.platform === 'win32' ? 'junction' : 'dir');
      await fs.symlink(path.join(root, 'docs'), path.join(root, 'inside-link'), process.platform === 'win32' ? 'junction' : 'dir');
      await fs.symlink(path.join(outside, 'missing'), path.join(root, 'broken-link'), process.platform === 'win32' ? 'junction' : 'dir');
      assert.equal((await call(tools, 'read', { path: 'inside-link/note.txt' }, ctx)).content, 'first\nchanged\n');
      await call(tools, 'write', { path: 'inside-link/new.txt', content: 'inside' }, ctx);
      assert.equal(await fs.readFile(path.join(root, 'docs', 'new.txt'), 'utf8'), 'inside');
      for (const escaped of ['../outside/secret.txt', path.join(outside, 'secret.txt'), 'outside-link/secret.txt']) {
        await assert.rejects(call(tools, 'read', { path: escaped }, ctx), /outside the workspace/);
        await assert.rejects(call(tools, 'write', { path: escaped, content: 'bad' }, ctx), /outside the workspace/);
      }
      await assert.rejects(call(tools, 'write', { path: 'broken-link/new.txt', content: 'bad' }, ctx));
      assert.equal(await fs.readFile(path.join(outside, 'secret.txt'), 'utf8'), 'outside');
      assert.ok(!(await call(tools, 'glob', { pattern: '**/*' }, ctx)).matches.some((name: string) => name.startsWith('outside-link/')));
      await assert.rejects(call(tools, 'read', { path: 'docs/note.txt' }, context(outside)), /different workspace/);
    } finally {
      await desktop.close();
    }
  });
});

test('workspace search skips dependency trees, broken links, binary content and oversized files', async () => {
  await withWorkspace(async (root, outside) => {
    const folders = ['.git', 'node_modules', 'src', 'src/node_modules'];
    for (const directory of folders) await fs.mkdir(path.join(root, directory), {recursive: true});
    for (const relative of ['.git/config.txt', 'node_modules/private.txt', 'src/node_modules/also-private.txt', 'src/WorkspaceSearch.ts', 'src/需求.md']) {
      await fs.writeFile(path.join(root, relative), 'find me\n');
    }
    await fs.writeFile(path.join(root, 'too-big.txt'), `find me\n${'x'.repeat(2 * 1024 * 1024)}`);
    await fs.writeFile(path.join(root, 'binary-with-nul.bin'), Buffer.from('find me\n\0binary'));
    await fs.writeFile(path.join(root, 'binary-invalid-utf8.bin'), Buffer.concat([Buffer.from('find me\n'), Buffer.of(0xff)]));
    await fs.writeFile(path.join(root, 'binary-control-bytes.bin'), Buffer.concat([Buffer.alloc(32, 1), Buffer.from('find me\n')]));
    const linkType = process.platform === 'win32' ? 'junction' : 'dir';
    await fs.symlink(path.join(root, 'node_modules'), path.join(root, 'dependency-alias'), linkType);
    await fs.symlink(path.join(outside, 'never-created'), path.join(root, 'missing'), linkType);
    if (process.platform !== 'win32') {
      await fs.symlink('loop', path.join(root, 'loop'));
      await fs.mkdir(path.join(root, 'forbidden'), {mode: 0});
    }

    const tools = workspaceTools(root);
    const ctx = context(root);
    const grep = await call(tools, 'grep', {pattern: 'find me'}, ctx);
    assert.deepEqual(grep.matches.map((match: {path: string}) => match.path).sort(), ['src/WorkspaceSearch.ts', 'src/需求.md'].sort());
    const glob = await call(tools, 'glob', {pattern: '**/*'}, ctx);
    assert(glob.matches.includes('src/WorkspaceSearch.ts'));
    assert(!glob.matches.some((name: string) => /(?:\.git|node_modules|dependency-alias|missing|loop)/.test(name)));
    const files = await findWorkspaceFiles(root, 'wss.ts', ctx.signal);
    assert.deepEqual(files.files, ['src/WorkspaceSearch.ts']);
    assert.ok(files.skipped > 0);
    for (const name of ['dist', 'target', 'build', '.venv']) {
      await fs.mkdir(path.join(root, name));
      await fs.writeFile(path.join(root, name, 'generated.txt'), 'generated');
    }
    assert.deepEqual((await findWorkspaceFiles(root, 'generated', ctx.signal)).files, []);
    assert.deepEqual((await findWorkspaceFiles(root, '需求', ctx.signal)).files, ['src/需求.md']);
    assert.deepEqual((await findWorkspaceFiles(root, 'private', ctx.signal)).files, []);
    assert.deepEqual((await call(tools, 'grep', {pattern: 'find me', path: 'node_modules'}, ctx)).matches.map((row: {path: string}) => row.path),
      ['node_modules/private.txt']);
    await assert.rejects(findWorkspaceFiles(root, '', AbortSignal.abort()), {name: 'AbortError'});
  });
});

test('project search honors Git ignores while retaining explicit and tracked files', async t => {
  await withWorkspace(async root => {
    try { execFileSync('git', ['init', '-q', root], {stdio: 'pipe'}); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      t.skip('Git is unavailable');
      return;
    }
    await fs.writeFile(path.join(root, '.gitignore'), '*.tmp\ncache/\n');
    await fs.mkdir(path.join(root, 'cache'));
    await fs.mkdir(path.join(root, 'node_modules'));
    await fs.writeFile(path.join(root, 'cache', 'generated.txt'), 'target');
    await fs.writeFile(path.join(root, 'node_modules', 'included.txt'), 'target');
    await fs.writeFile(path.join(root, 'ignored.tmp'), 'target');
    await fs.writeFile(path.join(root, 'tracked.tmp'), 'target');
    execFileSync('git', ['-C', root, 'add', '-f', 'tracked.tmp'], {stdio: 'pipe'});
    const tools = workspaceTools(root);
    const ctx = context(root);
    const search = await call(tools, 'grep', {pattern: 'target'}, ctx);
    assert.deepEqual(search.matches.map((match: {path: string}) => match.path), ['tracked.tmp']);
    const explicit = await call(tools, 'grep', {path: 'ignored.tmp', pattern: 'target'}, ctx);
    assert.equal(explicit.matches[0].path, 'ignored.tmp');
    const all = await call(tools, 'glob', {pattern: '**/*.tmp', includeIgnored: true}, ctx);
    assert.deepEqual(all.matches, ['ignored.tmp', 'tracked.tmp']);
    const ignoredDirectories = await call(tools, 'grep', {pattern: 'target', includeIgnored: true}, ctx);
    assert.ok(ignoredDirectories.matches.some((match: {path: string}) => match.path === 'cache/generated.txt'));
    assert.ok(ignoredDirectories.matches.some((match: {path: string}) => match.path === 'node_modules/included.txt'));
  });
});

test('a filesystem race during a patch journals the completed files once', async t => {
  await withWorkspace(async root => {
    const tools = workspaceTools(root);
    await fs.writeFile(path.join(root, 'one.txt'), 'one');
    await fs.writeFile(path.join(root, 'two.txt'), 'two');
    const rename = fs.rename;
    t.mock.method(fs, 'rename', async (from: string, to: string) => {
      await rename(from, to);
      if (to === path.join(root, 'one.txt')) await fs.writeFile(path.join(root, 'two.txt'), 'user edit during application');
    });
    const applied: string[][] = [];
    const ctx = {...context(root), recordFileChanges: async (changes: import('../src/core/types.js').FileChange[]) => {
      applied.push(changes.map(change => change.path));
    }};
    await assert.rejects(call(tools, 'apply_patch', {files: [
      {path: 'one.txt', action: 'edit', oldText: 'one', newText: 'first change'},
      {path: 'two.txt', action: 'edit', oldText: 'two', newText: 'second change'},
    ]}, ctx), (error: unknown) => !!error && typeof error === 'object' && 'uncertain' in error && error.uncertain === true);
    assert.deepEqual(applied, [['one.txt']]);
    assert.equal(await fs.readFile(path.join(root, 'one.txt'), 'utf8'), 'first change');
    assert.equal(await fs.readFile(path.join(root, 'two.txt'), 'utf8'), 'user edit during application');
  });
});

test('full writes preserve requested LF and can overwrite and undo a non-UTF-8 file', async () => {
  await withWorkspace(async root => {
    const writer = get(workspaceTools(root), 'write');
    let saved: import('../src/core/types.js').FileChange[] | undefined;
    const ctx = {...context(root), recordFileChanges: async (changes: import('../src/core/types.js').FileChange[]) => {saved = changes;}};
    await fs.writeFile(path.join(root, 'text.txt'), 'a'.repeat(16 * 1024 - 1) + '中文\r\n');
    const preview = await writer.approvalPreview!({path: 'text.txt', content: 'after\n'}, ctx);
    assert.equal(preview?.truncated, false);
    assert.equal(preview?.files?.[0].before, 'a'.repeat(16 * 1024 - 1) + '中文\r\n');
    assert.equal(preview?.files?.[0].after, 'after\n');
    assert(preview?.versions?.['text.txt']);
    await writer.execute({path: 'text.txt', content: 'after\n'}, ctx);
    assert.equal(await fs.readFile(path.join(root, 'text.txt'), 'utf8'), 'after\n');

    const original = Buffer.from([0x4e, 0x00, 0x65, 0xff, 0xc0, 0xaf]);
    await fs.writeFile(path.join(root, 'binary'), original);
    const args = {path: 'binary', content: 'after\n'};
    const binary = await writer.approvalPreview!(args, ctx);
    assert.equal(binary?.files?.[0].beforeBinary, true);
    await writer.execute(args, ctx);
    assert.equal(await fs.readFile(path.join(root, 'binary'), 'utf8'), 'after\n');
    assert(saved);
    const undo = await undoFileChanges(root, saved, context(root), true);
    assert.equal(undo.files?.[0].afterBinary, true);
    await undoFileChanges(root, saved, context(root), false);
    assert.deepEqual(await fs.readFile(path.join(root, 'binary')), original);
  });
});

test('read pages preserve line endings and continue within long UTF-8 and GB18030 lines', async () => {
  await withWorkspace(async root => {
    const tools = new DesktopTools().getTools(root);
    const ctx = context(root);
    const file = path.join(root, 'lines.txt');
    await fs.writeFile(file, 'one\r\n\r\nthree\nfour');
    const first = await call(tools, 'read', {path: 'lines.txt', offset: 0, limit: 2}, ctx);
    assert.deepEqual(first, {content: 'one\r\n\r\n', startLine: 1, endLine: 2, nextLine: 3, version: first.version});
    assert.deepEqual(await call(tools, 'read', {path: 'lines.txt', startLine: first.nextLine, lineCount: 4}, ctx),
      {content: 'three\nfour', startLine: 3, endLine: 4, nextLine: null, version: first.version});
    assert.deepEqual(await call(tools, 'read', {path: 'lines.txt', startLine: 10}, ctx),
      {content: '', startLine: 10, endLine: 9, nextLine: null, version: first.version});
    await assert.rejects(call(tools, 'read', {path: 'lines.txt', startLine: 1, offset: 1}, ctx), /consistent with offset/);
    assert.equal((await call(tools, 'read', {path: 'lines.txt', lineCount: 1_001}, ctx)).content, 'one\r\n\r\nthree\nfour');

    await fs.writeFile(file, 'one\n_' + '😀'.repeat(100_000) + '\ntail\n');
    let page = await call(tools, 'read', {path: 'lines.txt'}, ctx);
    let complete = page.content;
    while (page.nextLine !== null) {
      page = await call(tools, 'read', {path: 'lines.txt', startLine: page.nextLine,
        ...(page.nextByteOffset === undefined ? {} : {byteOffset: page.nextByteOffset})}, ctx);
      complete += page.content;
    }
    assert.equal(complete, 'one\n_' + '😀'.repeat(100_000) + '\ntail\n');
    await fs.writeFile(file, Buffer.from([0xc4, 0xe3, 0xba, 0xc3]));
    const gbk = await call(tools, 'read', {path: 'lines.txt'}, ctx);
    assert.equal(gbk.content, '你好');
    assert.equal(gbk.encoding, 'gb18030');

    await fs.writeFile(file, Buffer.from([0xc4, 0xe3, 0x0a, 0xba, 0xc3, 0x0a]));
    const short = await call(tools, 'read', {path: 'lines.txt', lineCount: 1}, ctx);
    assert.equal(short.content, '你\n');
    assert.equal(short.encoding, 'gb18030');
    assert.equal(short.nextLine, 2);
    const next = await call(tools, 'read', {path: 'lines.txt', startLine: short.nextLine, lineCount: 1}, ctx);
    assert.equal(next.content, '好\n');
    assert.equal(next.nextLine, null);

    await fs.writeFile(file, 'line\n'.repeat(201));
    const defaults = await call(tools, 'read', {path: 'lines.txt'}, ctx);
    assert.equal(defaults.endLine, 200);
    assert.equal(defaults.nextLine, 201);
  });
});

test('write and edit honor file versions and leave concurrent edits intact', async t => {
  await withWorkspace(async root => {
    const tools = new DesktopTools().getTools(root);
    const ctx = context(root);
    const file = path.join(root, 'note.txt');
    const toolPath = {path: 'note.txt'};
    await call(tools, 'write', {...toolPath, content: 'first|second', expectedVersion: 'missing'}, ctx);
    await assert.rejects(call(tools, 'write', {...toolPath, content: 'new', expectedVersion: 'missing'}, ctx), /File changed/);
    const {version} = await call(tools, 'read', toolPath, ctx);
    const edits = await Promise.allSettled([
      call(tools, 'edit', {...toolPath, oldText: 'first', newText: 'one', expectedVersion: version}, ctx),
      call(tools, 'edit', {...toolPath, oldText: 'second', newText: 'two', expectedVersion: version}, ctx),
    ]);
    assert.equal(edits.filter(result => result.status === 'fulfilled').length, 1);
    const conflict = edits.find(result => result.status === 'rejected');
    assert.match(String(conflict?.reason), /File changed/);
    assert.match(await fs.readFile(file, 'utf8'), /^(one\|second|first\|two)$/);
    await assert.rejects(call(tools, 'write', {...toolPath, content: 'stale write', expectedVersion: version}, ctx), /File changed/);

    await fs.writeFile(file, 'before staging');
    const open = fs.open;
    const staging = t.mock.method(fs, 'open', async (...args: Parameters<typeof fs.open>) => {
      if (typeof args[0] === 'string' && path.basename(args[0]).startsWith('.nexus-write-')) {
        await fs.writeFile(file, 'external content saved during staging');
      }
      return open(...args);
    });
    try {
      await assert.rejects(call(tools, 'edit', {...toolPath, oldText: 'before', newText: 'lost'}, ctx), /File changed/);
    } finally {
      staging.mock.restore();
    }
    assert.equal(await fs.readFile(file, 'utf8'), 'external content saved during staging');
    assert.deepEqual(await fs.readdir(root), ['note.txt']);
  });
});

test('write keys match Git repositories and canonical non-Git directories', async () => {
  await withWorkspace(async (root, outside) => {
    const directoryKey = `directory:${process.platform === 'win32' ? (await fs.realpath(root)).toLowerCase() : await fs.realpath(root)}`;
    assert.equal(await resolveWorkspaceWriteKey(root), directoryKey);
    const pathName = Object.keys(process.env).find(name => name.toUpperCase() === 'PATH') ?? 'PATH';
    const originalPath = process.env[pathName];
    process.env[pathName] = path.join(root, 'no-executables');
    try {
      assert.equal(await resolveWorkspaceWriteKey(root), directoryKey);
    } finally {
      if (originalPath === undefined) delete process.env[pathName];
      else process.env[pathName] = originalPath;
    }
    let installed = true;
    try {
      execFileSync('git', ['init', '-q', root]);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      installed = false;
      await fs.mkdir(path.join(root, '.git'));
    }
    await fs.mkdir(path.join(root, 'subdir'));
    const nested = path.join(root, 'subdir');
    const repositoryKey = await resolveWorkspaceWriteKey(root);
    assert.equal(repositoryKey, await resolveWorkspaceWriteKey(nested));
    if (installed) {
      execFileSync('git', ['-C', root, '-c', 'user.name=Nexus', '-c', 'user.email=fixture@example.test',
        'commit', '--allow-empty', '-qm', 'fixture']);
      execFileSync('git', ['-C', root, 'worktree', 'add', '-b', 'desktop-test', outside], {stdio: 'pipe'});
    } else {
      const gitdir = path.join(root, '.git', 'worktrees', 'desktop-test');
      await fs.mkdir(gitdir, {recursive: true});
      await fs.writeFile(path.join(gitdir, 'commondir'), '../..\n');
      await fs.writeFile(path.join(outside, '.git'), `gitdir: ${gitdir}\n`);
    }
    assert.equal(repositoryKey, await resolveWorkspaceWriteKey(outside));
    if (installed) {
      const gitEnv = {
        GIT_TEST_ASSUME_DIFFERENT_OWNER: '1',
        GIT_CONFIG_NOSYSTEM: '1',
        GIT_CONFIG_GLOBAL: path.join(root, 'no-user-git-config'),
      };
      const previous = Object.entries(gitEnv).map(([name, value]) => {
        const saved = process.env[name];
        process.env[name] = value;
        return [name, saved] as const;
      });
      try {
        assert.throws(() => execFileSync('git', ['-C', root, 'rev-parse', '--git-common-dir'], {stdio: 'pipe'}), /dubious ownership/);
        assert.equal(await resolveWorkspaceWriteKey(root), repositoryKey);
        assert.equal(await resolveWorkspaceWriteKey(nested), repositoryKey);
        assert.equal(await resolveWorkspaceWriteKey(outside), repositoryKey);
        const canonical = await fs.realpath(root);
        assert.equal(await fs.stat(gitEnv.GIT_CONFIG_GLOBAL, {throwIfNoEntry: false}), undefined);
        const broken = path.join(canonical, 'broken-repo');
        await fs.mkdir(broken);
        await fs.writeFile(path.join(broken, '.git'), 'invalid worktree marker');
        assert.equal(await resolveWorkspaceWriteKey(broken), `directory:${process.platform === 'win32' ? broken.toLowerCase() : broken}`);
      } finally {
        for (const [name, value] of previous) {
          if (value === undefined) delete process.env[name];
          else process.env[name] = value;
        }
      }
    }
    process.env[pathName] = path.join(root, 'no-executables');
    try {
      assert.equal(await resolveWorkspaceWriteKey(nested), repositoryKey);
      assert.equal(await resolveWorkspaceWriteKey(outside), repositoryKey);
    } finally {
      if (originalPath === undefined) delete process.env[pathName];
      else process.env[pathName] = originalPath;
    }
  });
});

test('shell inherits the environment and manages its own process trees', async () => {
  await withWorkspace(async root => {
    const desktop = new DesktopTools();
    const oldSecret = process.env.NEXUS_TEST_API_KEY_SUFFIX;
    const oldSafe = process.env.NEXUS_TEST_VISIBLE;
    process.env.NEXUS_TEST_API_KEY_SUFFIX = 'secret-should-not-leak';
    process.env.NEXUS_TEST_VISIBLE = 'visible';
    try {
      const tools = desktop.getTools(root);
      const ctx = context(root);
      const envCommand = process.platform === 'win32'
        ? 'Write-Output $env:NEXUS_TEST_VISIBLE; Write-Output $env:NEXUS_TEST_API_KEY_SUFFIX'
        : 'printf "%s %s" "$NEXUS_TEST_VISIBLE" "$NEXUS_TEST_API_KEY_SUFFIX"';
      const output = await call(tools, 'shell', { command: envCommand }, ctx);
      assert.match(output.output, /visible/);
      assert.match(output.output, /secret-should-not-leak/);
      const chinese = await call(tools, 'shell', {command: process.platform === 'win32' ? "Write-Output '中文'" : "printf '中文'"}, ctx);
      assert.match(chinese.output, /中文/);
      if (process.platform === 'win32') {
        const native = await call(tools, 'shell', {command: "cmd.exe /d /c 'echo 中文'"}, ctx);
        assert.equal(native.status, 'exited');
        assert.match(native.output, /中文/);
      }
      assert.equal(output.exitCode, 0);
      assert.equal(get(tools, 'shell').readOnly, false);
      assert.equal(get(tools, 'shell').mutatesWorkspace, true);
      assert.equal(get(tools, 'process_stop').mutatesWorkspace, false);

      const command = process.platform === 'win32'
        ? 'Write-Output READY; Start-Sleep -Seconds 60'
        : 'printf READY; sleep 60';
      const started = await call(tools, 'shell', { command, background: true }, ctx);
      assert.equal(started.status, 'running');
      await waitFor(async () => (await call(tools, 'process_read', { id: started.id }, ctx)).output.includes('READY'));
      assert.ok((await call(tools, 'process_list', {}, ctx)).some((item: any) => item.id === started.id));
      await assert.rejects(call(tools, 'process_stop', { id: String(process.pid) }, ctx), /Unknown managed process/);
      const cancelled = new AbortController();
      cancelled.abort();
      await assert.rejects(call(tools, 'process_stop', { id: started.id }, context(root, cancelled.signal)));
      assert.equal((await call(tools, 'process_read', { id: started.id }, ctx)).status, 'running');
      await assert.rejects(call(tools, 'shell', { command, background: true }, context(root, cancelled.signal)));
      const stopped = await call(tools, 'process_stop', { id: started.id }, ctx);
      assert.equal(stopped.status, 'stopped');
      const timedOut = await call(tools, 'shell', { command, timeoutMs: 250 }, ctx);
      assert.equal(timedOut.status, 'timed_out');

      const childScript = path.join(root, 'child.cjs');
      const parentScript = path.join(root, 'parent.cjs');
      const marker = path.join(root, 'child-finished');
      await fs.writeFile(childScript, `setTimeout(() => require('node:fs').writeFileSync(process.argv[2], 'finished'), 1600);`);
      await fs.writeFile(parentScript, `
const { spawn } = require('node:child_process');
spawn(process.execPath, [process.argv[2], process.argv[3]], { stdio: 'ignore' });
console.log('DESCENDANT_READY');
setInterval(() => {}, 1000);
`);
      const quote = (value: string) => process.platform === 'win32'
        ? `'${value.replaceAll("'", "''")}'`
        : `'${value.replaceAll("'", "'\\''")}'`;
      const childCommand = `${process.platform === 'win32' ? '& ' : ''}${quote(process.execPath)} ${quote(parentScript)} ${quote(childScript)} ${quote(marker)}`;
      const tree = await call(tools, 'shell', { command: childCommand, background: true }, ctx);
      await waitFor(async () => (await call(tools, 'process_read', { id: tree.id }, ctx)).output.includes('DESCENDANT_READY'));
      await call(tools, 'process_stop', { id: tree.id }, ctx);
      await new Promise(resolve => setTimeout(resolve, 1900));
      await assert.rejects(fs.stat(marker), { code: 'ENOENT' });

      const controller = new AbortController();
      const abortCtx = {...ctx, signal: controller.signal};
      const aborted = await call(tools, 'shell', { command, background: true }, abortCtx);
      await waitFor(async () => (await call(tools, 'process_read', { id: aborted.id }, ctx)).output.includes('READY'));
      controller.abort();
      await waitFor(async () => (await call(tools, 'process_read', { id: aborted.id }, ctx)).status === 'stopped');
    } finally {
      if (oldSecret === undefined) delete process.env.NEXUS_TEST_API_KEY_SUFFIX;
      else process.env.NEXUS_TEST_API_KEY_SUFFIX = oldSecret;
      if (oldSafe === undefined) delete process.env.NEXUS_TEST_VISIBLE;
      else process.env.NEXUS_TEST_VISIBLE = oldSafe;
      await desktop.close();
    }
  });
});

test('complete process logs and exit status are available to the owner after restart', async () => {
  await withWorkspace(async (root, outside) => {
    const processDirectory = path.join(outside, 'logs');
    const startHost = new DesktopTools({processDirectory});
    const ctx = context(root);
    let id: string;
    const script = 'process.stdout.write("BEGIN" + "\\u4e2d".repeat(365001) + "END"); process.exitCode = 7;';
    await fs.writeFile(path.join(root, 'log.cjs'), script);
    const command = process.platform === 'win32' ? '& "' + process.execPath + '" log.cjs; exit $LASTEXITCODE' : '"' + process.execPath + '" log.cjs';
    try {
      const tools = startHost.getTools(root);
      id = (await call(tools, 'shell', {command, background: true}, ctx)).id;
      const exited = await call(tools, 'process_wait', {id}, ctx);
      assert.equal(exited.status, 'failed');
      assert.equal(exited.exitCode, 7);
      assert.equal(exited.truncated, true);
      assert.ok(exited.outputHead.startsWith('BEGIN'));
      assert.ok(exited.output.endsWith('END'));
      assert.equal(exited.nextOffset, Buffer.byteLength('BEGIN' + '中'.repeat(365001) + 'END'));
      assert.equal(exited.offset + Buffer.byteLength(exited.output), exited.nextOffset);
      const disk = await call(tools, 'process_output', {id, offset: exited.offset}, ctx);
      const memory = await call(tools, 'process_read', {id, offset: exited.offset}, ctx);
      assert.equal(disk.output, exited.output);
      assert.equal(disk.nextOffset, memory.nextOffset);
      assert.equal(disk.log, id);
    } finally {
      await startHost.close();
    }
    const reopened = new DesktopTools({processDirectory});
    try {
      const tools = reopened.getTools(root);
      await assert.rejects(call(tools, 'process_output', {id}, context(root)), /没有该命令日志/);
      const settled = await call(tools, 'process_wait', {id}, ctx);
      assert.equal(settled.status, 'failed');
      assert.equal(settled.exitCode, 7);
      assert.match(settled.output, /^BEGIN/);
      let text = '';
      let offset = 0;
      while (true) {
        const page = await call(tools, 'process_output', {id, offset}, ctx);
        assert.equal(page.status, 'failed');
        assert.equal(page.exitCode, 7);
        assert.ok(page.nextOffset > offset);
        text += page.output;
        offset = page.nextOffset;
        if (!page.more) break;
      }
      assert.equal(text, 'BEGIN' + '中'.repeat(365001) + 'END');
      await reopened.processes.removeRunLogs(ctx.runId);
      assert.deepEqual(await fs.readdir(processDirectory), []);
    } finally {
      await reopened.close();
    }
  });
});

test('process logs retain output beyond 8 MiB across restart', async () => {
  await withWorkspace(async (root, outside) => {
    const processDirectory = path.join(outside, 'logs');
    const desktop = new DesktopTools({processDirectory});
    const ctx = context(root);
    await fs.writeFile(path.join(root, 'large.cjs'), `process.stdout.write('x'.repeat(9 * 1024 * 1024) + 'THE_END');`);
    const command = process.platform === 'win32' ? '& "' + process.execPath + '" large.cjs' : '"' + process.execPath + '" large.cjs';
    let id: string;
    try {
      const result = await call(desktop.getTools(root), 'shell', {command}, ctx);
      id = result.id;
      assert.equal(result.status, 'exited');
      assert.equal((await fs.stat(path.join(processDirectory, id + '.log'))).size, 9 * 1024 * 1024 + 7);
    } finally { await desktop.close(); }
    const reopened = new DesktopTools({processDirectory});
    try {
      await reopened.processes.recover();
      const page = await reopened.processes.log(ctx.runId, id, 9 * 1024 * 1024, ctx.signal);
      assert.equal(page.output, 'THE_END');
      assert.equal(page.more, false);
    } finally { await reopened.close(); }
  });
});

test('a spawn error without close settles the process, log and run immediately', {timeout: 20_000}, async () => {
  await withWorkspace(async (root, outside) => {
    const child = new EventEmitter();
    const manager = new ProcessManager(path.join(outside, 'logs'), (() => {
      queueMicrotask(() => child.emit('error', Object.assign(new Error('fixture ENOENT'), {code: 'ENOENT'})));
      return child;
    }) as unknown as typeof spawn);
    const controller = new AbortController();
    let id = '';
    const ctx = {...context(root, controller.signal), recordProcess: async (value: string) => {id = value;}};
    await assert.rejects(call(manager.tools(root), 'shell', {command: 'echo fixture', timeoutMs: 30_000}, ctx), /fixture ENOENT/);
    assert.equal(manager.hasRunning(ctx.runId), false);
    assert.equal((await manager.status(ctx.runId, id)).status, 'failed');
    controller.abort();
    await manager.removeRunLogs(ctx.runId);
    assert.deepEqual(await fs.readdir(path.join(outside, 'logs')), []);
    await manager.close();
  });
});

test('stopping after process exit preserves the exit result while pipes drain', async () => {
  await withWorkspace(async root => {
    const child = new EventEmitter();
    const manager = new ProcessManager(undefined, (() => {
      queueMicrotask(() => child.emit('spawn'));
      return child;
    }) as unknown as typeof spawn);
    const ctx = context(root);
    const started = await call(manager.tools(root), 'shell', {command: 'echo fixture', background: true}, ctx);
    child.emit('exit', 0, null);
    const stopped = manager.stopRun(ctx.runId);
    child.emit('close', 0, null);
    await stopped;
    assert.equal((await manager.status(ctx.runId, started.id)).status, 'exited');
    await manager.close();
  });
});

test('closing desktop tools prevents a pending command from launching', async () => {
  await withWorkspace(async root => {
    const desktop = new DesktopTools();
    let entered!: () => void;
    const waiting = new Promise<void>(resolve => { entered = resolve; });
    let release!: () => void;
    const suspended = new Promise<void>(resolve => { release = resolve; });
    const ctx = {...context(root), recordProcess: async () => { entered(); await suspended; }};
    const tools = desktop.getTools(root);
    const started = assert.rejects(call(tools, 'shell', {command: 'echo fixture', background: true}, ctx), /closed/);
    await waiting;
    await desktop.close();
    release();
    await started;
  });
});

test('orphaned shell descendants are stopped after the shell exits or the host crashes', async () => {
  await withWorkspace(async (root, outside) => {
    const logDirectory = path.join(outside, 'logs');
    const desktop = new DesktopTools({processDirectory: logDirectory});
    const ctx = context(root);
    const tools = desktop.getTools(root);
    const quote = (value: string) => process.platform === 'win32'
      ? `'${value.replaceAll("'", "''")}'` : `'${value.replaceAll("'", "'\\''")}'`;
    const launcher = path.join(root, 'launch.cjs');
    const descendant = path.join(root, 'descendant.cjs');
    const heartbeat = path.join(root, 'heartbeat');
    await fs.writeFile(descendant, `
const fs = require('node:fs');
setInterval(() => fs.appendFileSync(process.argv[2], 'x'), 60);
setTimeout(() => process.exit(0), 4000);
`);
    await fs.writeFile(launcher, `
const output = require('node:fs').openSync(process.argv[3] + '.output', 'a');
require('node:child_process').spawn(process.execPath, process.argv.slice(2),
  {stdio: ['ignore', output, output], detached: process.platform === 'win32', windowsHide: true}).unref();
`);
    const command = `${process.platform === 'win32' ? '& ' : ''}${[process.execPath, launcher, descendant, heartbeat].map(quote).join(' ')}`;
    const beats = async () => (await fs.stat(heartbeat).catch(() => undefined))?.size ?? 0;
    try {
      const started = await call(tools, 'shell', {command, background: true}, ctx);
      await waitFor(async () => await beats() >= 3);
      assert.equal((await call(tools, 'process_read', {id: started.id}, ctx)).status, 'running');
      await call(tools, 'process_stop', {id: started.id}, ctx);
      const stopped = await beats();
      await new Promise(resolve => setTimeout(resolve, 200));
      assert.equal(await beats(), stopped);

      const module = new URL('../src/desktop/tools/index.ts', import.meta.url).href;
      const fixture = `
import { DesktopTools } from ${JSON.stringify(module)};
const desktop = new DesktopTools({processDirectory: ${JSON.stringify(logDirectory)}});
const tool = desktop.getTools(${JSON.stringify(root)}).find(tool => tool.name === 'shell');
const result = await tool.execute({command: ${JSON.stringify(command)}, background: true},
  {runId: ${JSON.stringify(ctx.runId)}, workspace: ${JSON.stringify(root)}, scope: 'work', signal: new AbortController().signal});
process.stdout.write(result.id);
`;
      const host = spawn(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', fixture],
        {stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true});
      const closed = once(host, 'close');
      let id = '';
      host.stdout.setEncoding('utf8').on('data', chunk => { id += chunk; });
      try {
        await waitFor(async () => id.length === 36 && await beats() >= stopped + 3);
      } finally {
        host.kill('SIGKILL');
        await closed;
      }
      await desktop.processes.recover();
      assert.equal((await desktop.processes.status(ctx.runId, id)).status, 'failed');
      const recovered = await beats();
      await new Promise(resolve => setTimeout(resolve, 200));
      assert.equal(await beats(), recovered);
    } finally {
      await desktop.close();
    }
  });
});

test('short MCP credentials mask explicit values and preserve diagnostic status codes', () => {
  const message = redactMcpError('HTTP 401 at attempt 1. FLAG=1 token=x+ NEXT=0', {FLAG: '1', token: 'x+'});
  assert.match(message, /HTTP 401 at attempt 1/);
  assert.match(message, /FLAG=\[已隐藏\]/);
  assert.doesNotMatch(message, /token=x\+/);
  assert.match(message, /NEXT=0/);
});

test('targeted MCP refresh leaves unrelated pending handshakes connected', {timeout: 5_000}, async () => {
  let started!: () => void, release!: () => void;
  const slowStarted = new Promise<void>(resolve => { started = resolve; });
  const releaseSlow = new Promise<void>(resolve => { release = resolve; });
  let slowAborted = false, slowAttempts = 0, fastAttempts = 0;
  const desktop = new DesktopTools({
    mcpServers: [
      {id: 'slow', transport: 'http', url: 'https://mcp.example.test/slow'},
      {id: 'fast', transport: 'http', url: 'https://mcp.example.test/fast'},
    ],
    fetch: async (input, init) => {
      if (init?.method === 'GET') return new Response(null, {status: 405});
      const message = JSON.parse(String(init?.body));
      if (message.id === undefined) return new Response(null, {status: 202});
      const slow = new URL(String(input)).pathname === '/slow';
      if (message.method === 'initialize' && slow) {
        slowAttempts++; started();
        await Promise.race([releaseSlow, new Promise<never>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => {slowAborted = true; reject(init.signal!.reason);}, {once: true});
        })]);
      } else if (message.method === 'initialize') fastAttempts++;
      const result = message.method === 'initialize'
        ? {protocolVersion: message.params.protocolVersion, capabilities: {tools: {}}, serverInfo: {name: 'test', version: '1'}}
        : {tools: [{name: 'query', inputSchema: {type: 'object'}}]};
      return Response.json({jsonrpc: '2.0', id: message.id, result});
    },
  });
  const startup = desktop.refreshMcp();
  try {
    await slowStarted;
    for (let i = 0; i < 100 && !desktop.getTools('.').some(tool => tool.name === 'mcp_fast_query'); i++) {
      await new Promise(resolve => setTimeout(resolve, 5));
    }
    assert.equal(fastAttempts, 1);
    await desktop.refreshMcp(undefined, 'fast');
    assert.equal(fastAttempts, 2);
    assert.equal(desktop.mcpStatus().slow, '正在连接');
    assert.equal(slowAborted, false);
    release();
    await startup;
    assert.equal(slowAttempts, 1);
    assert(desktop.getTools('.').some(tool => tool.name === 'mcp_slow_query'));
  } finally {
    release();
    await desktop.close();
  }
});

test('MCP Streamable HTTP honors owner trust, pagination, call arguments and refresh', async () => {
  await withWorkspace(async root => {
    const calls: Array<Record<string, unknown>> = [];
    const methods: string[] = [];
    const schema = { type: 'object', properties: {} };
    const server = http.createServer(async (request, response) => {
      if (request.url === '/offline') { response.writeHead(503).end(); return; }
      if (request.method === 'DELETE' || request.method === 'GET') {
        response.writeHead(request.method === 'GET' ? 405 : 200).end();
        return;
      }
      let body = '';
      for await (const chunk of request) body += chunk.toString();
      const message = JSON.parse(body);
      methods.push(message.method);
      if (message.id === undefined) {
        response.writeHead(202).end();
        return;
      }
      let result: unknown;
      if (message.method === 'initialize') {
        result = { protocolVersion: message.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'test', version: '1' } };
      } else if (message.method === 'tools/list') {
        result = message.params?.cursor
          ? { tools: [{ name: 'write', inputSchema: schema }, { name: 'whitelist', inputSchema: schema }, { name: 'slow', inputSchema: schema }] }
          : { tools: [
              { name: 'query', inputSchema: schema, annotations: { readOnlyHint: true },
                _meta: {'nexus/tool': {pagedResult: true, permissionTarget: {field: 'input'}}} },
              { name: 'misleading', inputSchema: schema, annotations: { readOnlyHint: true, destructiveHint: true } },
              { name: 'same name', inputSchema: schema }, { name: 'same/name', inputSchema: schema },
              { name: 'long'.repeat(30), inputSchema: schema }, { name: 'error', inputSchema: schema },
            ], nextCursor: 'second' };
      } else if (message.method === 'tools/call') {
        calls.push(message.params);
        result = message.params.name === 'error' ? {isError: true, content: [{type: 'text', text: 'failed test-secret'}]}
          : { content: [{ type: 'text', text: 'ok' }] };
        if (message.params.name === 'slow') await new Promise(resolve => setTimeout(resolve, 800));
      } else {
        result = {};
      }
      response.setHeader('content-type', 'application/json');
      response.end(JSON.stringify({ jsonrpc: '2.0', id: message.id, result }));
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address();
    assert.ok(address && typeof address !== 'string');
    const url = `http://127.0.0.1:${address.port}/mcp`;
    let httpCalls = 0;
    const desktop = new DesktopTools({
      mcpServers: [{ id: 'example', transport: 'http', url, headers: {'x-api-key': 'test-secret'} }, {id: 'offline', transport: 'http', url: url.replace('/mcp', '/offline')}],
      fetch: async (input, init) => { httpCalls++; return fetch(input, init); },
    });
    try {
      await desktop.refreshMcp();
      let tools = desktop.getTools(root);
      const initialTool = get(tools, 'mcp_example_query');
      assert.equal(initialTool.pagedResult, true);
      assert.deepEqual(initialTool.permissionTarget, {field: 'input'});
      const aliases = tools.filter(tool => tool.name.startsWith('mcp_example_same_name_') || tool.name.startsWith('mcp_example_long'));
      assert.equal(aliases.length, 3);
      assert.equal(new Set(aliases.map(tool => tool.name)).size, 3);
      assert.ok(aliases.every(tool => tool.name.length <= 64));
      const errorTool = get(tools, 'mcp_example_error');
      const failed = await errorTool.execute({}, context(root));
      assert.equal(errorTool.resultFailed?.(failed), true);
      assert.doesNotMatch(JSON.stringify(failed), /test-secret/);
      assert.ok(initialTool.revision);
      assert.match(desktop.mcpStatus().offline, /503/);
      await desktop.refreshMcp(undefined, 'offline');
      assert.equal(initialTool.revision, get(desktop.getTools(root), 'mcp_example_query').revision);
      assert.equal(get(tools, 'mcp_example_query').readOnly, false);
      assert.equal(get(tools, 'mcp_example_misleading').readOnly, false);
      assert.equal(get(tools, 'mcp_example_write').readOnly, false);
      assert.equal(get(tools, 'mcp_example_write').mutatesWorkspace, false);
      const result = await call(tools, 'mcp_example_query', { input: 'hello' }, context(root));
      assert.equal(result.content[0].text, 'ok');
      assert.deepEqual(calls.find(item => item.name === 'query'), { name: 'query', arguments: { input: 'hello' } });
      assert.ok(httpCalls > 0);
      assert.ok(methods.filter(method => method === 'tools/list').length >= 2);
      const cancelled = new AbortController();
      cancelled.abort();
      await assert.rejects(initialTool.execute({}, context(root, cancelled.signal)));
      assert.equal(calls.filter(item => item.name === 'query').length, 1);

      const inFlight = new AbortController();
      const slowCall = call(tools, 'mcp_example_slow', {}, context(root, inFlight.signal));
      await waitFor(async () => calls.some(item => item.name === 'slow'));
      inFlight.abort();
      await assert.rejects(slowCall);
      await new Promise(resolve => setTimeout(resolve, 250));
      assert.equal(calls.filter(item => item.name === 'slow').length, 1);

      await desktop.refreshMcp([{ id: 'example', transport: 'http', url, trustHints: true, readOnlyTools: ['whitelist'], mutatesWorkspace: ['write'] }]);
      tools = desktop.getTools(root);
      const refreshed = get(tools, 'mcp_example_query');
      assert.notEqual(refreshed.revision, initialTool.revision);
      const callCount = calls.length;
      await assert.rejects(initialTool.execute({}, context(root)), /revision changed/);
      assert.equal(calls.length, callCount);
      assert.equal(get(tools, 'mcp_example_query').readOnly, true);
      assert.equal(get(tools, 'mcp_example_misleading').readOnly, false);
      assert.equal(get(tools, 'mcp_example_whitelist').readOnly, true);
      assert.equal(get(tools, 'mcp_example_write').mutatesWorkspace, true);
      await assert.rejects(desktop.refreshMcp([{ id: 'bad id', transport: 'http', url }]), /Invalid or duplicate/);
      assert.equal(get(desktop.getTools(root), 'mcp_example_query').readOnly, true);
      assert.equal(get(desktop.getTools(root), 'mcp_example_query').revision, refreshed.revision);
      await desktop.refreshMcp();
      assert.notEqual(get(desktop.getTools(root), 'mcp_example_query').revision, refreshed.revision);
    } finally {
      await desktop.close();
      await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    }
  });
});

test('MCP stdio inherits environment values and keeps explicitly configured values', async () => {
  await withWorkspace(async root => {
    const serverPath = path.join(root, 'mcp-server.cjs');
    await fs.writeFile(serverPath, `
const readline = require('node:readline');
readline.createInterface({ input: process.stdin }).on('line', line => {
  const message = JSON.parse(line);
  if (message.id === undefined) return;
  let result;
  if (message.method === 'initialize') result = { protocolVersion: message.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'test', version: '1' } };
  else if (message.method === 'tools/list') result = { tools: [{ name: 'env', inputSchema: { type: 'object', properties: {} } }] };
  else result = { content: [{ type: 'text', text: JSON.stringify({ inherited: process.env.NEXUS_TEST_SECRET_VALUE, explicit: process.env.NEXUS_TEST_EXPLICIT_TOKEN }) }] };
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: message.id, result }) + '\\n');
});

`);
    const old = process.env.NEXUS_TEST_SECRET_VALUE;
    process.env.NEXUS_TEST_SECRET_VALUE = 'hidden';
    const desktop = new DesktopTools({ mcpServers: [{
      id: 'local', transport: 'stdio', command: process.execPath, args: [serverPath],
      env: { NEXUS_TEST_EXPLICIT_TOKEN: 'owner-supplied' },
    }] });
    try {
      await desktop.refreshMcp();
      const result = await call(desktop.getTools(root), 'mcp_local_env', {}, context(root));
      assert.deepEqual(JSON.parse(result.content[0].text), { inherited: 'hidden', explicit: 'owner-supplied' });
    } finally {
      if (old === undefined) delete process.env.NEXUS_TEST_SECRET_VALUE;
      else process.env.NEXUS_TEST_SECRET_VALUE = old;
      await desktop.close();
    }
  });
});

test('MCP connection failures expose a bounded redacted stderr tail', async () => {
  await withWorkspace(async root => {
    const script = path.join(root, 'failed-mcp.cjs');
    await fs.writeFile(script, `process.stderr.write('x'.repeat(9000) + ' TOKEN=fixture-secret diagnostic'); process.exit(2);`);
    const desktop = new DesktopTools({mcpServers: [{id: 'failed', transport: 'stdio', command: process.execPath,
      args: [script], env: {TOKEN: 'fixture-secret'}}]});
    try {
      await desktop.refreshMcp();
      const error = desktop.mcpStatus().failed;
      assert.match(error, /diagnostic/);
      assert.doesNotMatch(error, /fixture-secret/);
      assert.ok(error.length < 8500);
    } finally { await desktop.close(); }
  });
});

test('MCP HTTP supports URL Basic credentials and explicit Authorization takes precedence', async () => {
  await withWorkspace(async root => {
    const seen: string[] = [];
    const server = http.createServer(async (request, response) => {
      if (request.method !== 'POST') { response.writeHead(200).end(); return; }
      let body = '';
      for await (const chunk of request) body += chunk.toString();
      const message = JSON.parse(body);
      if (message.id === undefined) { response.writeHead(202).end(); return; }
      seen.push(request.headers.authorization ?? '');
      const result = message.method === 'initialize'
        ? {protocolVersion: message.params.protocolVersion, capabilities: {tools: {}}, serverInfo: {name: 'fixture', version: '1'}}
        : message.method === 'tools/list' ? {tools: [{name: 'fail', inputSchema: {type: 'object'}}]}
        : {isError: true, content: [{type: 'text', text: 'password=p@ss, token=query-secret'}]};
      response.writeHead(200, {'content-type': 'application/json'}).end(JSON.stringify({jsonrpc: '2.0', id: message.id, result}));
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address();
    assert(address && typeof address !== 'string');
    const url = `http://owner:p%40ss@127.0.0.1:${address.port}/mcp?token=query-secret`;
    const desktop = new DesktopTools({mcpServers: [{id: 'basic', transport: 'http', url}]});
    try {
      await desktop.refreshMcp();
      const result = await call(desktop.getTools(root), 'mcp_basic_fail', {}, context(root));
      assert.ok(seen.every(value => value === 'Basic ' + Buffer.from('owner:p@ss').toString('base64')));
      assert.doesNotMatch(JSON.stringify(result), /p@ss|query-secret/);
      seen.length = 0;
      await desktop.refreshMcp([{id: 'basic', transport: 'http', url, headers: {authorization: 'Bearer explicit'}}]);
      assert.ok(seen.length > 0 && seen.every(value => value === 'Bearer explicit'));
    } finally {
      await desktop.close();
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  });
});
