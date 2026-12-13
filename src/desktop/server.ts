import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { readFile, mkdir, readdir, realpath, rename, rm, stat } from 'node:fs/promises';
import { delimiter, dirname, isAbsolute, join, resolve } from 'node:path';
import { homedir, platform } from 'node:os';
import { timingSafeEqual } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { decodeAttachment } from './attachments.js';
import { exportEntity, restoreEntity } from './entity-backup.js';
import { desktopChannel } from './folder-picker.js';
import { DesktopFrontendPacks } from './frontend-packs.js';
import { loadSamples } from '../plugins/samples.js';
import { EntityHost } from '../core/entities.js';
import { Nexus } from '../core/nexus.js';
import { RequestError, errorText, object, nonempty } from '../core/input.js';
import type { Channel } from '../core/types.js';
import { desktopUpdates } from './updates.js';
import { listenWeb } from './listen.js';
import { McpSettings } from './mcp-settings.js';
import { nativeShell } from './native-shell.js';
import { SqliteStorage } from './storage.js';
import { DesktopTools, resolveWorkspaceWriteKey } from './tools/index.js';
import { ProcessManager } from './tools/processes.js';
import { findWorkspaceFiles, undoFileChanges, workspacePermissionTarget } from './tools/workspace.js';
import { readWeb } from './web-read.js';
import { discoverDirectorySkills, readDirectorySkill, workspaceContext, workspaceSkills, workspaceTouched } from './workspace-context.js';

const host = '127.0.0.1';
const cookie = 'nexus_session';
const bodyLimit = 72 * 1024 * 1024;
const dist = fileURLToPath(new URL('.', import.meta.url));
const staticFiles = new Map([
  ['/k1.svg', ['k1.svg', 'image/svg+xml']],
  ['/', ['index.html', 'text/html; charset=utf-8']],
  ['/main.js', ['main.js', 'text/javascript; charset=utf-8']],
  ['/host.css', ['host.css', 'text/css; charset=utf-8']],
  ['/builtin/entry.js', ['builtin/entry.js', 'text/javascript; charset=utf-8']],
  ['/builtin/style.css', ['builtin/style.css', 'text/css; charset=utf-8']],
]);
const csp = "default-src 'none'; script-src 'self' 'wasm-unsafe-eval'; style-src 'self' 'unsafe-inline'; connect-src 'self'; img-src 'self' data: blob: http: https:; media-src 'self' blob:; font-src 'self'; worker-src 'self'; base-uri 'none'; object-src 'none'; form-action 'none'; frame-ancestors 'none'; frame-src 'none'";

function headers(response: ServerResponse): void {
  response.setHeader('Content-Security-Policy', csp);
  response.setHeader('X-Content-Type-Options', 'nosniff');
  response.setHeader('Referrer-Policy', 'no-referrer');
  response.setHeader('Cache-Control', 'no-store');
  response.setHeader('X-Frame-Options', 'DENY');
}

function json(response: ServerResponse, status: number, body: unknown): void {
  response.writeHead(status, {'content-type': 'application/json; charset=utf-8'});
  response.end(JSON.stringify(body));
}

async function body(request: IncomingMessage): Promise<unknown> {
  if (!request.headers['content-type']?.match(/^application\/json(?:\s*;|$)/i)) throw new RequestError('请求需要 JSON', 415);
  if (Number(request.headers['content-length']) > bodyLimit) throw new RequestError('请求体过大', 413);
  const chunks: Buffer[] = [];
  let length = 0;
  for await (const chunk of request) {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    length += bytes.length;
    if (length > bodyLimit) throw new RequestError('请求体过大', 413);
    chunks.push(bytes);
  }
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { throw new RequestError('JSON 无效'); }
}

function authenticated(request: IncomingMessage, token: string): boolean {
  const bearer = request.headers.authorization?.match(/^Bearer (.+)$/)?.[1];
  const session = request.headers.cookie?.split(';').map(part => part.trim()).find(part => part.startsWith(`${cookie}=`))?.slice(cookie.length + 1);
  return tokenMatches(bearer, token) || tokenMatches(session, token);
}

function tokenMatches(value: string | null | undefined, token: string): boolean {
  return Boolean(value && Buffer.byteLength(value) === Buffer.byteLength(token) && timingSafeEqual(Buffer.from(value), Buffer.from(token)));
}

function events(response: ServerResponse, channel: Channel): void {
  response.writeHead(200, {'content-type': 'text/event-stream; charset=utf-8', connection: 'keep-alive', 'x-accel-buffering': 'no'});
  response.flushHeaders();
  const unsubscribe = channel.subscribe(event => {
    // Reconnecting clients fetch a fresh snapshot, so a slow socket need not retain an event backlog.
    if (!response.write(`id: ${event.epoch}:${event.seq}\ndata: ${JSON.stringify(event)}\n\n`)) response.destroy();
  });
  const heartbeat = setInterval(() => {
    if (!response.write(': keepalive\n\n')) response.destroy();
  }, 15_000);
  response.once('close', () => {
    clearInterval(heartbeat);
    unsubscribe();
  });
}

export function route(channel: Channel, expectedHost: string, token: string, frontends?: DesktopFrontendPacks) {
  const port = new URL(`http://${expectedHost}`).port || '80';
  return async (request: IncomingMessage, response: ServerResponse) => {
    headers(response);
    try {
      // A loopback listener alone does not protect browser callers from DNS rebinding.
      const origin = new URL(`http://${request.headers.host ?? ''}`);
      if (!['127.0.0.1', 'localhost'].includes(origin.hostname) || (origin.port || '80') !== port || origin.username || origin.password) {
        throw new RequestError('仅允许通过 Nexus 本地地址访问', 403);
      }
      const address = origin.origin;
      const requestTarget = request.url ?? '/';
      const target = new URL(requestTarget, address);
      if (target.origin !== address) throw new RequestError('请求地址无效', 403);
      const {pathname} = target;
      if (request.method === 'GET' && pathname === '/login' && tokenMatches(target.searchParams.get('token'), token)) {
        const location = target.searchParams.get('safe') === '1' ? '/?safe=1' : '/';
        response.writeHead(303, {location, 'set-cookie': `${cookie}=${token}; Path=/; HttpOnly; SameSite=Strict`});
        response.end();
        return;
      }
      if (!authenticated(request, token)) throw new RequestError('请打开 Nexus 终端中显示的登录地址', 401);
      if (requestTarget.startsWith('/frontends/') || pathname.startsWith('/frontends/')) {
        const rawPath = requestTarget.split('?')[0];
        const asset = request.method === 'GET' && rawPath === pathname && await frontends?.asset(pathname);
        if (!asset) throw new RequestError('前端包资源不存在', 404);
        response.writeHead(200, {'content-type': asset.type});
        response.end(asset.content);
        return;
      }
      if (request.method === 'GET' && pathname === '/api/events') {
        events(response, channel);
        return;
      }
      if (request.method === 'POST' && (pathname === '/api/call' || pathname === '/api/entity-backup')) {
        if (request.headers.origin && request.headers.origin !== address) throw new RequestError('请求来源无效', 403);
        const controller = new AbortController();
        const disconnect = () => {
          if (!response.writableFinished) controller.abort();
        };
        response.once('close', disconnect);
        try {
          const data = pathname === '/api/call' ? object(await body(request)) : {
            action: 'data.restore', input: {id: target.searchParams.get('id'), stream: request},
          };
          if (pathname === '/api/entity-backup' && request.headers['content-type'] !== 'application/x-ndjson') {
            throw new RequestError('恢复请求需要 JSONL', 415);
          }
          controller.signal.throwIfAborted();
          const result = await channel.call(nonempty(data.action, '接口名称'), data.input, controller.signal);
          if (!controller.signal.aborted) json(response, 200, {result});
        } finally {
          response.off('close', disconnect);
        }
        return;
      }
      const file = staticFiles.get(pathname);
      if (request.method !== 'GET' || !file) throw new RequestError('页面不存在', 404);
      const content = await readFile(join(dist, file[0]));
      response.writeHead(200, {'content-type': file[1]});
      response.end(content);
    } catch (error) {
      if (response.destroyed) return;
      if (response.headersSent) response.destroy();
      else json(response, error instanceof RequestError ? error.status : 400, {error: errorText(error)});
    }
  };
}

async function canonicalWorkspace(value: string): Promise<string> {
  if (!isAbsolute(value)) throw new Error('工作区必须是绝对路径');
  const path = await realpath(value);
  if (!(await stat(path)).isDirectory()) throw new Error('工作区必须是目录');
  return path;
}

async function main(shell?: ReturnType<typeof nativeShell>): Promise<void> {
  const {values} = parseArgs({options: {
    home: {type: 'string'}, workspace: {type: 'string'}, port: {type: 'string'},
    'default-ui': {type: 'boolean'}, 'desktop-shell': {type: 'boolean'}, help: {type: 'boolean'},
  }});
  if (values.help) {
    console.log('npm start -- [--home <数据目录>] [--workspace <工作区>] [--port <端口>] [--default-ui]');
    return;
  }
  if (shell) {
    // Stdio MCP servers configured with the command "node" can use the packaged runtime as well.
    process.env.PATH = [dirname(process.execPath), process.env.PATH].filter(Boolean).join(delimiter);
  }
  const defaultHome = platform() === 'win32'
    ? join(process.env.LOCALAPPDATA ?? homedir(), 'NexusTS')
    : join(process.env.XDG_DATA_HOME ?? join(homedir(), '.local', 'share'), 'nexus-ts');
  const data = resolve(values.home ?? process.env.NEXUS_TS_HOME ?? defaultHome);
  const directory = values.workspace ? resolve(values.workspace) : join(data, 'Work');
  const port = Number(values.port ?? process.env.NEXUS_PORT ?? 8766);
  if (!Number.isInteger(port) || port < 0 || port > 65_535) throw new Error('端口不合法');
  await mkdir(data, {recursive: true, mode: 0o700});
  if (!values.workspace) await mkdir(directory, {recursive: true});
  const workspace = await canonicalWorkspace(directory);

  // Reserve one owner lease in SQLite. A crashed process releases its OS-level database lock.
  const lease = new (await import('node:sqlite')).DatabaseSync(join(data, '.owner.sqlite'));
  try { lease.exec('BEGIN EXCLUSIVE'); } catch {
    lease.close();
    throw new Error('同一数据目录已由另一个 Nexus 实例使用');
  }
  const sharedFile = join(data, 'shared.sqlite');
  const secretsFile = join(data, 'secrets.sqlite');
  const shared = new SqliteStorage(sharedFile);
  const secrets = new SqliteStorage(secretsFile);
  const desktop = new DesktopTools({onMcpChange: () => entities.desktopStateChanged()});
  const mcp = new McpSettings(desktop, shared, secrets);
  const samples = await loadSamples(async file => JSON.parse(await readFile(join(dist, '..', 'plugins', file), 'utf8')) as unknown);
  const entityDirectory = (id: string) => {
    if (!/^[a-z0-9-]+$/.test(id)) throw new Error('无效的个体 ID');
    return join(data, 'entities', id);
  };
  const exists = async (path: string) => !!await stat(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error;
    return undefined;
  });
  const entityFile = (id: string) => join(entityDirectory(id), 'state.sqlite');
  const openStore = async (id: string) => {
    const directory = entityDirectory(id);
    await mkdir(directory, {recursive: true, mode: 0o700});
    const store = new SqliteStorage(entityFile(id));
    return {store, close: () => store.close()};
  };
  let starting = true;
  const entities = new EntityHost({
    platform: 'desktop', shared, secrets, openStore,
    remove: id => rm(entityDirectory(id), {recursive: true, force: true, maxRetries: 5, retryDelay: 100}),
    async legacy() {
      const file = join(data, 'state.sqlite');
      if (!await exists(file) && !await exists(join(data, 'skills')) && !await exists(join(data, 'process-output'))) return undefined;
      const store = new SqliteStorage(file);
      return {
        store, secrets, close: () => store.close(),
        async prepare(id) {
          const directory = entityDirectory(id);
          let moved = false;
          for (const dir of ['skills', 'process-output']) {
            const destination = join(directory, dir);
            const source = join(data, dir);
            if (!await exists(destination) && await exists(source) && (await readdir(source)).length) {
              await mkdir(directory, {recursive: true, mode: 0o700});
              await rename(source, destination);
            }
            if (await exists(destination)) moved = true;
          }
          return moved;
        },
      };
    },
    async finishMigration() {
      await Promise.all(['state.sqlite', 'state.sqlite-wal', 'state.sqlite-shm'].map(file => rm(join(data, file), {force: true})));
    },
    async open(entity) {
      const {store, close} = await openStore(entity.id);
      const directory = entityDirectory(entity.id);
      const processes = new ProcessManager(join(directory, 'process-output'));
      try { await processes.recover(); }
      catch (error) { close(); throw error; }
      const nexus = new Nexus({
        platform: 'desktop', store, shared, secrets, entity, samples, autoInstallSamples: true, readWeb,
        workspace: starting && values.workspace ? workspace : undefined, defaultWorkspace: workspace,
        desktop: {
          workspace: canonicalWorkspace, writeKey: resolveWorkspaceWriteKey, tools: dir => desktop.getTools(dir, processes),
          decodeAttachment, undoFileChanges,
          removeProcessLogs: id => processes.removeRunLogs(id),
          stopProcesses: id => processes.stopRun(id),
          processOutput: (runId, id, offset, signal) => processes.log(runId, id, offset, signal),
          call: (action, input, signal) => mcp.call(action, input, signal), context: workspaceContext, touched: workspaceTouched,
          findFiles: findWorkspaceFiles,
          permissionTarget: workspacePermissionTarget,
          skills: {
            async list(dir, signal) {
              const [work, personal] = await Promise.all([
                workspaceSkills(dir, signal), discoverDirectorySkills(directory, 'skills', signal),
              ]);
              return [
                ...work.map(({id: folder, manifest}) => ({origin: 'workspace' as const, folder, manifest})),
                ...personal.map(({id: folder, manifest}) => ({origin: 'data' as const, folder, manifest})),
              ];
            },
            read(dir, origin, folder, resource, signal) {
              return origin === 'workspace' ? readDirectorySkill(dir, '.nexus/skills', folder, resource, signal)
                : readDirectorySkill(directory, 'skills', folder, resource, signal);
            },
          },
        },
      });
      return {store, nexus, hasRunningProcesses: () => processes.hasRunning(), async close() {
        try { await processes.close(); }
        finally { close(); }
      }};
    },
    export: (store, includeCredentials) => exportEntity(store, shared, secrets, includeCredentials),
    restore: (id, input, signal, mount) => restoreEntity(entityFile(id), sharedFile, secretsFile, input, signal, mount),
  });
  await entities.start();
  starting = false;
  await mcp.start();
  const frontends = new DesktopFrontendPacks(data, shared, values['default-ui'] === true);
  const channel = frontends.channel(desktopChannel(entities.channel({id: 'desktop-web'}), shell?.pickFolder));
  const api = frontends.channel(desktopChannel(entities.channel({id: 'local-channel'}), shell?.pickFolder));
  const storedToken = await secrets.get('desktop:session');
  const token = storedToken ?? crypto.randomUUID() + crypto.randomUUID();
  if (!storedToken) await secrets.set([['desktop:session', token]]);
  const server = createServer();
  const listening = await listenWeb(server, host, port);
  const bound = `${host}:${listening.port}`;
  const webRoute = route(desktopUpdates(channel, entities, shell), bound, token, frontends);
  const apiRoute = route(api, bound, token, frontends);
  server.on('request', (request, response) => {
    void (request.headers.authorization ? apiRoute : webRoute)(request, response);
  });
  void mcp.connect().catch(error => console.error(errorText(error)));
  const login = `http://${bound}/login?token=${token}`;
  if (shell) shell.send({type: 'ready', login});
  else console.log(`Nexus ${login}`);
  let closing = false;
  async function close(): Promise<void> {
    if (closing) return;
    closing = true;
    server.close();
    server.closeAllConnections();
    await entities.close();
    await desktop.close();
    secrets.close();
    shared.close();
    lease.close();
  }
  const requestClose = () => {
    void close().catch(error => {
      console.error(errorText(error));
      process.exitCode = 1;
    });
  };
  if (shell) void shell.closed.then(requestClose);
  for (const signal of ['SIGINT', 'SIGTERM'] as const) process.on(signal, requestClose);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  const shell = process.argv.at(-1) === '--desktop-shell' ? nativeShell() : undefined;
  main(shell).catch(error => {
    const message = `Nexus 启动失败：${errorText(error)}`;
    if (shell) process.stdout.write(JSON.stringify({type: 'failed', message}) + '\n', () => process.exit(1));
    else {
      console.error(message);
      process.exit(1);
    }
  });
}
