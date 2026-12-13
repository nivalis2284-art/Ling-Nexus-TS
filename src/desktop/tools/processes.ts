import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { createWriteStream, promises as fs } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { commandApproval, commandTarget } from '../../core/permission.js';
import type { CommandOutcome } from '../../core/types.js';
import { checkAbort, stringArgument, type Tool, type ToolContext } from './types.js';
import { resolveWorkspacePath, workspaceForContext } from './workspace.js';

const outputLimit = 64 * 1024;
const previewLimit = 16 * 1024;
const previewHeadLimit = 4 * 1024;
const pageLimit = 24 * 1024;
const retainedProcesses = 64;
const windows = process.platform === 'win32';
const powerShell = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
const commandSession = fileURLToPath(new URL('./command-session.cjs', import.meta.url));
const windowsSupervisor = fileURLToPath(new URL(import.meta.url.endsWith('.ts') ? '../../../dist/desktop/command-job.exe' : './command-job.exe', import.meta.url));
const ownsOutput = /^[a-f0-9-]{36}\.log\.owner$/i;

interface ManagedProcess {
  id: string;
  workspace: string;
  runId: string;
  logPath?: string;
  child: ChildProcess;
  outputHead: Buffer;
  output: Buffer;
  outputOffset: number;
  status: 'running' | 'exited' | 'stopped' | 'timed_out' | 'failed';
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  error?: Error;
  stopReason?: 'stopped' | 'timed_out';
  stopPromise?: Promise<void>;
  finished: Promise<void>;
  finishedAt?: number;
  exited?: boolean;
}

function outcome(entry: ManagedProcess): CommandOutcome {
  return {status: entry.status, exitCode: entry.exitCode, signal: entry.signal, finishedAt: entry.finishedAt,
    error: entry.error?.message.slice(0, 512)};
}

// Continue at a whole UTF-8 character even when a caller supplies an arbitrary byte offset.
function characterBoundary(bytes: Buffer, index: number): number {
  while (index < bytes.length && (bytes[index] & 0xc0) === 0x80) index++;
  return index;
}

function outputPage(entry: ManagedProcess, requestedOffset: number, limit: number) {
  const total = entry.outputOffset + entry.output.length;
  const start = characterBoundary(entry.output, Math.min(Math.max(requestedOffset - entry.outputOffset, 0), entry.output.length));
  const end = characterBoundary(entry.output, Math.min(start + limit, entry.output.length));
  return {
    id: entry.id, ...outcome(entry), ...(entry.logPath ? {log: entry.id} : {}),
    offset: entry.outputOffset + start,
    nextOffset: entry.outputOffset + end,
    more: entry.outputOffset + end < total,
    truncated: requestedOffset < entry.outputOffset + start,
    output: entry.output.toString('utf8', start, end),
  };
}

function outputPreview(entry: ManagedProcess) {
  const total = entry.outputOffset + entry.output.length;
  if (total <= previewLimit) return outputPage(entry, 0, previewLimit);
  return {
    ...outputPage(entry, total - (previewLimit - previewHeadLimit), previewLimit),
    truncated: true,
    outputHead: entry.outputHead.toString('utf8'),
  };
}

function commandFailed(value: unknown): boolean {
  const {status} = value as ReturnType<typeof outputPreview>;
  return status !== 'running' && status !== 'exited';
}

export class ProcessManager {
  private readonly entries = new Map<string, ManagedProcess>();
  private closed = false;
  private pruning = Promise.resolve();

  constructor(private readonly logDirectory?: string, private readonly launch = spawn) {}

  private pruneEntries(): void {
    const finished = [...this.entries.values()].filter(entry => entry.finishedAt !== undefined);
    for (const entry of finished.slice(0, Math.max(0, finished.length - retainedProcesses))) this.entries.delete(entry.id);
  }

  private pruneLogs(): Promise<void> {
    if (!this.logDirectory) return Promise.resolve();
    const directory = this.logDirectory;
    this.pruning = this.pruning.then(async () => {
      const names = await fs.readdir(directory);
      const candidates = await Promise.all(names.filter(name => name.endsWith('.log.status') && ownsOutput.test(name.replace(/status$/, 'owner')))
        .map(async name => ({name, time: (await fs.stat(join(directory, name)).catch(() => undefined))?.mtimeMs ?? 0})));
      candidates.sort((left, right) => right.time - left.time);
      for (const {name} of candidates.slice(retainedProcesses)) {
        await this.deleteLog(join(directory, name.slice(0, -'.status'.length)));
      }
    }).catch(() => {}); // A failed cleanup may be retried on the next command or startup.
    return this.pruning;
  }

  private async deleteLog(path: string): Promise<void> {
    for (const suffix of ['', '.group', '.owner', '.status']) await fs.rm(path + suffix, {force: true});
  }

  async recover(): Promise<void> {
    if (!this.logDirectory) return;
    const directory = this.logDirectory;
    const names = await fs.readdir(directory).catch(error => {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw error;
    });
    const files = new Set(names);
    for (const name of names) {
      const base = name.replace(/\.owner$/, '');
      if (!ownsOutput.test(name) || files.has(base + '.status')) continue;
      const group = !windows && files.has(base + '.group')
        ? (await fs.readFile(join(directory, base + '.group'), 'utf8')).match(/^(\d+):(\d+|[a-f0-9]{64})$/) : undefined;
      if (windows || group) {
        await promisify(execFile)(windows ? windowsSupervisor : process.execPath, windows
          ? [name.slice(0, 36), '--recover'] : [commandSession, 'recover', group![1], group![2]],
        {env: process.env, windowsHide: true, timeout: 8_000});
      }
      await fs.writeFile(join(directory, base + '.status'),
        JSON.stringify({status: 'failed', exitCode: null, signal: null, error: '主程序已重启，无法取得命令结束状态'}), {flag: 'wx', mode: 0o600});
    }
    await this.pruneLogs();
  }

  hasRunning(runId?: string): boolean {
    return [...this.entries.values()].some(entry => (runId === undefined || entry.runId === runId) && entry.status === 'running');
  }

  async stopRun(runId: string): Promise<void> {
    const active = [...this.entries.values()].filter(entry => entry.runId === runId && entry.status === 'running');
    await Promise.all(active.map(entry => this.stop(entry)));
  }

  async removeRunLogs(runId: string): Promise<void> {
    const entries = [...this.entries.values()].filter(entry => entry.runId === runId);
    await Promise.all(entries.map(entry => entry.finished));
    for (const entry of entries) this.entries.delete(entry.id);
    if (!this.logDirectory) return;
    const directory = this.logDirectory;
    const names = await fs.readdir(directory).catch(error => {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw error;
    });
    for (const name of names) {
      if (!ownsOutput.test(name)) continue;
      const owner = join(directory, name);
      if (await fs.readFile(owner, 'utf8').catch(() => '') !== runId) continue;
      await this.deleteLog(owner.slice(0, -'.owner'.length));
    }
  }

  private async logPath(runId: string, id: string): Promise<string> {
    if (!this.logDirectory || !/^[0-9a-f-]{36}$/i.test(id)) throw new Error('没有该命令日志');
    const path = join(this.logDirectory, id + '.log');
    if (await fs.readFile(path + '.owner', 'utf8').catch(() => '') !== runId) throw new Error('该运行没有该命令日志');
    return path;
  }

  async status(runId: string, id: string): Promise<CommandOutcome> {
    const current = this.entries.get(id);
    if (current?.runId === runId) return outcome(current);
    if (!this.logDirectory) return {status: 'failed', exitCode: null, signal: null, error: '没有该命令记录'};
    const path = await this.logPath(runId, id);
    return await fs.readFile(path + '.status', 'utf8').then(value => JSON.parse(value), () => null)
      .catch(() => null) ?? {status: 'stopped', exitCode: null, signal: null, error: '命令记录未完成'};
  }

  async log(runId: string, id: string, offset: number, signal: AbortSignal) {
    checkAbort(signal);
    if (!this.logDirectory) {
      const entry = this.entries.get(id);
      if (!entry || entry.runId !== runId) throw new Error('没有该命令日志');
      return outputPage(entry, offset, pageLimit);
    }
    const path = await this.logPath(runId, id);
    const status = await this.status(runId, id);
    const file = await fs.open(path, 'r').catch(error => {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT' || (!status.error && status.status !== 'running')) throw error;
      return undefined;
    });
    if (!file) return {id, ...status, log: id, offset: 0, output: '', nextOffset: 0, more: false, truncated: false};
    try {
      const buffer = Buffer.alloc(pageLimit + 8);
      const {size} = await file.stat();
      const start = Math.min(offset, size);
      const {bytesRead} = await file.read(buffer, 0, buffer.length, start);
      checkAbort(signal);
      const bytes = buffer.subarray(0, bytesRead);
      const from = characterBoundary(bytes, 0);
      const end = characterBoundary(bytes, Math.min(from + pageLimit, bytesRead));
      return {id, ...status, log: id, offset: start + from, nextOffset: start + end, more: start + end < size,
        truncated: from > 0, output: bytes.toString('utf8', from, end)};
    } finally { await file.close(); }
  }

  private async stop(entry: ManagedProcess, reason: NonNullable<ManagedProcess['stopReason']> = 'stopped'): Promise<void> {
    if (entry.exited) return entry.finished;
    if (entry.status !== 'running') return;
    if (!entry.stopPromise) {
      entry.stopReason = reason;
      entry.child.stdin?.destroy();
      entry.stopPromise = entry.finished;
    }
    return entry.stopPromise;
  }

  private async start(workspace: string, command: string, cwd: string, ctx: ToolContext, timeoutMs?: number): Promise<ManagedProcess> {
    if (this.closed) throw new Error('Desktop tools are closed');
    checkAbort(ctx.signal);
    const executable = windows ? windowsSupervisor : process.execPath;
    const id = randomUUID();
    const logPath = this.logDirectory ? join(this.logDirectory, id + '.log') : undefined;
    if (logPath && this.logDirectory) await fs.mkdir(this.logDirectory, {recursive: true, mode: 0o700});
    await ctx.recordProcess?.(id);
    checkAbort(ctx.signal);
    if (this.closed) throw new Error('Desktop tools are closed');
    if (logPath) await fs.writeFile(logPath + '.owner', ctx.runId, {flag: 'wx', mode: 0o600});
    let child: ChildProcess;
    try {
      checkAbort(ctx.signal);
      if (this.closed) throw new Error('Desktop tools are closed');
      child = this.launch(executable, windows
        ? [id, powerShell, '-NoProfile', '-NonInteractive', '-Command', `chcp.com 65001 > $null 2> $null; [Console]::InputEncoding = [Console]::OutputEncoding = [System.Text.UTF8Encoding]::new(); $OutputEncoding = [Console]::OutputEncoding; ${command}`]
        : [commandSession, 'run', command], {
        cwd, env: process.env, stdio: ['pipe', 'pipe', 'pipe'],
        detached: !windows, windowsHide: true,
      });
    } catch (error) {
      if (logPath) await this.deleteLog(logPath);
      throw error;
    }
    const log = logPath ? createWriteStream(logPath, {flags: 'wx', mode: 0o600}) : undefined;
    let finish!: () => void;
    const finished = new Promise<void>(resolve => { finish = resolve; });
    const entry: ManagedProcess = {
      id, workspace, runId: ctx.runId, logPath, child,
      outputHead: Buffer.alloc(0), output: Buffer.alloc(0), outputOffset: 0,
      status: 'running', exitCode: null, signal: null, finished,
    };
    this.entries.set(entry.id, entry);
    child.stdin?.on('error', error => { if (!entry.stopReason) entry.error ??= error; });
    log?.on('error', error => {
      entry.error = error;
      child.stdout?.resume();
      child.stderr?.resume();
    });
    log?.on('drain', () => {
      child.stdout?.resume();
      child.stderr?.resume();
    });
    const collect = (chunk: string) => {
      const bytes = Buffer.from(chunk, 'utf8');
      if (log && !log.destroyed) {
        if (bytes.length && !log.write(bytes)) {
          child.stdout?.pause();
          child.stderr?.pause();
        }
      }
      if (entry.outputHead.length < previewHeadLimit) {
        const head = Buffer.concat([entry.outputHead, bytes]);
        const end = characterBoundary(head, Math.min(head.length, previewHeadLimit));
        entry.outputHead = Buffer.from(head.subarray(0, end));
      }
      const output = Buffer.concat([entry.output, bytes]);
      const removed = characterBoundary(output, Math.max(0, output.length - outputLimit));
      entry.output = Buffer.from(output.subarray(removed));
      entry.outputOffset += removed;
    };
    child.stdout?.setEncoding('utf8');
    child.stderr?.setEncoding('utf8');
    let ready = false;
    let handshake = '';
    let starting: Promise<void> | undefined;
    child.stdout?.on('data', (chunk: string) => {
      if (!ready) {
        handshake += chunk;
        const newline = handshake.indexOf('\n');
        if (newline < 0) return;
        const marker = /^NEXUS_COMMAND_READY(?: (\d+|[a-f0-9]{64}))?$/.exec(handshake.slice(0, newline).trimEnd());
        if (!marker || (!windows && !marker[1])) {
          entry.error ??= new Error('Invalid command supervisor response');
          child.stdin?.destroy();
          return;
        }
        ready = true;
        chunk = handshake.slice(newline + 1);
        handshake = '';
        starting = (async () => {
          if (!windows && logPath) await fs.writeFile(logPath + '.group', `${child.pid}:${marker[1]}`, {flag: 'wx', mode: 0o600});
          if (!ctx.signal.aborted && !entry.stopReason) child.stdin?.write(Buffer.from([1]));
        })().catch(error => { entry.error ??= error; child.stdin?.destroy(); });
      }
      if (chunk) collect(chunk);
    });
    child.stderr?.on('data', collect);

    let timer: NodeJS.Timeout | undefined;
    const abort = () => {
      void this.stop(entry).catch(error => { entry.error = error as Error; });
    };
    ctx.signal.addEventListener('abort', abort, { once: true });
    if (timeoutMs !== undefined) timer = setTimeout(() => {
      void this.stop(entry, 'timed_out').catch(error => { entry.error = error as Error; });
    }, timeoutMs);
    child.once('exit', () => {
      entry.exited = true;
      if (timer) clearTimeout(timer);
    });
    let finalized = false;
    const finalize = (code: number | null, signal: NodeJS.Signals | null) => {
      if (finalized) return;
      finalized = true;
      entry.exited = true;
      ctx.signal.removeEventListener('abort', abort);
      if (timer) clearTimeout(timer);
      entry.exitCode = code;
      entry.signal = signal;
      entry.status = entry.stopReason ?? (entry.error || code !== 0 ? 'failed' : 'exited');
      const settle = async () => {
        try {
          await starting;
          entry.finishedAt = Date.now();
          if (logPath) await fs.writeFile(logPath + '.status', JSON.stringify(outcome(entry)), {flag: 'wx', mode: 0o600});
        } catch (error) {
          entry.error ??= error as Error;
        } finally {
          entry.finishedAt ??= Date.now();
          this.pruneEntries();
          await this.pruneLogs();
          finish();
        }
      };
      if (log && !log.closed) {
        log.once('close', () => void settle());
        log.end();
      } else void settle();
    };
    child.once('close', finalize);
    await new Promise<void>((resolve, reject) => {
      child.once('spawn', resolve);
      child.once('error', error => {
        entry.error = error;
        if (child.pid !== undefined) {
          void this.stop(entry);
          return;
        }
        finalize(null, null);
        void entry.finished.then(() => reject(error));
      });
    });
    if (ctx.signal.aborted) abort();
    return entry;
  }

  private async find(id: string, workspace: string, runId: string): Promise<ManagedProcess> {
    const entry = this.entries.get(id);
    if (!entry || entry.workspace !== workspace || entry.runId !== runId) throw new Error('Unknown managed process');
    return entry;
  }

  tools(workspace: string): Tool[] {
    return [
      {
        name: 'shell', pagedResult: true, description: 'Run a managed PowerShell or sh command. Foreground calls wait for its process tree to exit. Use background for servers or watchers, and process_output to retrieve a truncated log.',
        readOnly: false, mutatesWorkspace: true, permissionTarget: commandTarget, approvalPolicy: commandApproval,
        workspacePaths: args => [typeof args.cwd === 'string' ? args.cwd : '.'],
        resultFailed: commandFailed,
        inputSchema: { type: 'object', properties: { command: { type: 'string' }, cwd: { type: 'string' }, background: { type: 'boolean' }, timeoutMs: { type: 'integer', minimum: 1 } }, required: ['command'], additionalProperties: false },
        execute: async (args, ctx) => {
          const root = await workspaceForContext(workspace, ctx);
          const command = stringArgument(args, 'command');
          if (args.cwd !== undefined && typeof args.cwd !== 'string') throw new Error('cwd must be a string');
          if (args.background !== undefined && typeof args.background !== 'boolean') throw new Error('background must be a boolean');
          if (args.timeoutMs !== undefined && (!Number.isInteger(args.timeoutMs) || (args.timeoutMs as number) < 1 || (args.timeoutMs as number) > 2147483647)) {
            throw new Error('timeoutMs must be a positive integer');
          }
          const cwd = await resolveWorkspacePath(root, (args.cwd as string | undefined) ?? '.');
          if (!(await fs.stat(cwd)).isDirectory()) throw new Error('cwd must be a directory');
          const entry = await this.start(root, command, cwd, ctx, args.timeoutMs as number | undefined);
          if (args.background === true) return outputPreview(entry);
          await entry.finished;
          if (ctx.signal.aborted) checkAbort(ctx.signal);
          return outputPreview(entry);
        },
      },
      {
        name: 'process_list', description: 'List commands managed for this workspace.', readOnly: true, mutatesWorkspace: false,
        inputSchema: { type: 'object', properties: {}, additionalProperties: false },
        execute: async (_args, ctx) => {
          const root = await workspaceForContext(workspace, ctx);
          return [...this.entries.values()].filter(entry => entry.workspace === root && entry.runId === ctx.runId).map(entry => ({
            id: entry.id, status: entry.status, exitCode: entry.exitCode, signal: entry.signal,
          }));
        },
      },
      {
        name: 'process_read', pagedResult: true, description: 'Read a page of managed command output. Offsets are UTF-8 bytes. Pass nextOffset for the next page.', readOnly: true, mutatesWorkspace: false,
        inputSchema: { type: 'object', properties: { id: { type: 'string' }, offset: { type: 'integer', minimum: 0 } }, required: ['id'], additionalProperties: false },
        execute: async (args, ctx) => {
          const root = await workspaceForContext(workspace, ctx);
          const id = stringArgument(args, 'id');
          const offset = args.offset ?? 0;
          if (!Number.isSafeInteger(offset) || Number(offset) < 0) throw new Error('offset must be a non-negative integer');
          const entry = this.entries.get(id);
          if (entry) {
            await this.find(id, root, ctx.runId);
            if (Number(offset) >= entry.outputOffset) return outputPage(entry, Number(offset), pageLimit);
          }
          if (this.logDirectory) return this.log(ctx.runId, id, Number(offset), ctx.signal);
          return outputPage(await this.find(id, root, ctx.runId), Number(offset), pageLimit);
        },
      },
      {
        name: 'process_wait', pagedResult: true, description: 'Wait for a background command owned by this run and return its exit status and output preview.',
        readOnly: true, mutatesWorkspace: false,
        resultFailed: commandFailed,
        inputSchema: {type: 'object', properties: {id: {type: 'string'}}, required: ['id']},
        execute: async (args, ctx) => {
          const root = await workspaceForContext(workspace, ctx);
          const id = stringArgument(args, 'id');
          const entry = this.entries.get(id);
          if (!entry) {
            const page = await this.log(ctx.runId, id, 0, ctx.signal);
            return {...page, log: id, truncated: page.more || page.truncated};
          }
          await this.find(id, root, ctx.runId);
          ctx.signal.throwIfAborted();
          await new Promise<void>((resolve, reject) => {
            const abort = () => reject(ctx.signal.reason);
            ctx.signal.addEventListener('abort', abort, {once: true});
            void entry.finished.then(() => {
              ctx.signal.removeEventListener('abort', abort);
              resolve();
            });
          });
          return outputPreview(entry);
        },
      },
      {
        name: 'process_output', pagedResult: true, description: 'Read the saved command log. Offsets are UTF-8 bytes. Pass nextOffset for the next page.',
        readOnly: true, mutatesWorkspace: false,
        inputSchema: {type: 'object', properties: {id: {type: 'string'}, offset: {type: 'integer', minimum: 0}}, required: ['id']},
        execute: async (args, ctx) => {
          await workspaceForContext(workspace, ctx);
          const offset = args.offset ?? 0;
          if (!Number.isSafeInteger(offset) || Number(offset) < 0) throw new Error('offset must be a non-negative integer');
          return this.log(ctx.runId, stringArgument(args, 'id'), Number(offset), ctx.signal);
        },
      },
      {
        name: 'process_stop', pagedResult: true, description: 'Stop a managed command and its child processes.', readOnly: false, mutatesWorkspace: false,
        inputSchema: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'], additionalProperties: false },
        execute: async (args, ctx) => {
          const root = await workspaceForContext(workspace, ctx);
          const entry = await this.find(stringArgument(args, 'id'), root, ctx.runId);
          checkAbort(ctx.signal);
          await this.stop(entry);
          return outputPreview(entry);
        },
      },
    ];
  }

  async close(): Promise<void> {
    this.closed = true;
    const results = await Promise.allSettled([...this.entries.values()].map(async entry => {
      await this.stop(entry);
      await entry.finished;
    }));
    this.entries.clear();
    const failed = results.find(result => result.status === 'rejected');
    if (failed?.status === 'rejected') throw failed.reason;
  }
}
