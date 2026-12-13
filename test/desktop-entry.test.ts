import assert from 'node:assert/strict';
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { exportEntity, restoreEntity } from '../src/desktop/entity-backup.js';
import { listenWeb } from '../src/desktop/listen.js';
import { SqliteStorage } from '../src/desktop/storage.js';
import type { ChannelEvent, RunView, Snapshot } from '../src/core/types.js';

test('automatic desktop listener retries a Fetch-blocked allocation before publishing its address', async t => {
  const server = createServer();
  t.after(() => { server.close(); });
  const address = server.address.bind(server);
  let attempts = 0;
  server.on('listening', () => attempts++);
  t.mock.method(server, 'address', () => attempts === 1
    ? {address:'127.0.0.1', family:'IPv4', port:10080} : address());
  const listening = await listenWeb(server, '127.0.0.1');
  assert(attempts >= 2);
  assert.deepEqual(listening, address());
  assert.notEqual(listening.port, 10080);
});

const entry = fileURLToPath(new URL('../dist/desktop/server.js', import.meta.url));
const outputText = 'Local fixture completed.';
const fileText = 'fixture output 42\n';
const publicWeb = process.env.NEXUS_PUBLIC_WEB === '1';

interface ModelRequest {
  model: string;
  stream: boolean;
  messages: Array<{role: string; content?: string; tool_call_id?: string}>;
  tools: Array<{function: {name: string}}>;
}

interface ServerInstance {
  child: ChildProcessWithoutNullStreams;
  base: string;
  token: string;
}

async function waitUntil<T>(description: string, read: () => Promise<T | undefined>, timeout = 15_000): Promise<T> {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const value = await read();
    if (value !== undefined) return value;
    await delay(40);
  }
  throw new Error(`Timed out waiting for ${description}`);
}

async function startDesktop(home: string, port = 0, timeout = 15_000): Promise<ServerInstance> {
  const child = spawn(process.execPath, [entry, '--home', home, '--port', String(port)], {
    stdio: 'pipe', windowsHide: true,
  });
  const output: string[] = [];
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', chunk => output.push(String(chunk)));
  // The login URL contains an access token. Keep all child output out of test logs.
  child.stderr.resume();
  try {
    return await waitUntil('desktop server startup', async () => {
      if (child.exitCode !== null || child.signalCode !== null) throw new Error('Desktop server exited during startup. Run npm run build and inspect the entry point.');
      const match = /Nexus (http:\/\/127\.0\.0\.1:\d+)\/login\?token=([^\s]+)/.exec(output.join(''));
      return match ? {child, base: match[1], token: match[2]} : undefined;
    }, timeout);
  } catch (error) {
    child.kill();
    throw error;
  }
}

async function stopDesktop(instance: ServerInstance): Promise<void> {
  const {child} = instance;
  if (child.exitCode !== null || child.signalCode !== null) return;
  const exit = once(child, 'exit');
  child.kill('SIGTERM');
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      exit,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error('Desktop server did not exit')), 5_000);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

async function call<T>(instance: ServerInstance, action: string, input: unknown = {}): Promise<T> {
  const response = await fetch(`${instance.base}/api/call`, {
    method: 'POST',
    headers: {'content-type': 'application/json', authorization: `Bearer ${instance.token}`},
    body: JSON.stringify({action, input}),
    signal: AbortSignal.timeout(5_000),
  });
  const data = await response.json() as {result: T; error?: string};
  if (!response.ok) throw new Error(`Desktop action ${action} failed (${response.status}): ${data.error}`);
  return data.result;
}

async function runState(instance: ServerInstance, predicate: (run: RunView) => boolean): Promise<RunView> {
  return waitUntil('run state', async () => {
    const snapshot = await call<Snapshot>(instance, 'snapshot');
    const run = snapshot.runs.find(item => item.id === 'main');
    if (run?.status === 'failed') throw new Error(`Run failed: ${run.error}`);
    return run && predicate(run) ? run : undefined;
  });
}

function sendTool(response: ServerResponse, id: string, name: string, args: Record<string, unknown>): void {
  response.writeHead(200, {'content-type': 'text/event-stream'});
  const event = {choices: [{index: 0, delta: {tool_calls: [{index: 0, id, type: 'function', function: {name, arguments: JSON.stringify(args)}}]}, finish_reason: null}]};
  response.end(`data: ${JSON.stringify(event)}\n\ndata: ${JSON.stringify({choices: [{index: 0, delta: {}, finish_reason: 'tool_calls'}]})}\n\ndata: [DONE]\n\n`);
}

async function modelFixture(request: IncomingMessage, response: ServerResponse, requests: ModelRequest[]): Promise<void> {
  if (request.method === 'GET' && request.url === '/web-fixture') {
    response.writeHead(200, {'content-type': 'text/plain'}).end('Local web fixture');
    return;
  }
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(Buffer.from(chunk));
  const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as ModelRequest;
  requests.push(body);
  if (request.method !== 'POST' || request.url !== '/v1/chat/completions' || request.headers.authorization) {
    response.writeHead(400).end('Unexpected fixture request');
    return;
  }
  const calls = [
    {id: 'sandbox-1', name: 'sandbox_code', args: {code: '6 * 7'}},
    {id: 'web-1', name: 'web_read', args: {url: `http://127.0.0.1:${request.socket.localPort}/web-fixture`}},
    ...(publicWeb ? [{id: 'web-public', name: 'web_read', args: {url: 'https://example.com/'}}] : []),
    {id: 'write-1', name: 'write', args: {path: 'fixture.txt', content: fileText}},
    {id: 'question-1', name: 'ask_owner', args: {question: 'May I finish?'}},
  ];
  const tool = calls[requests.length - 1];
  if (tool) {
    sendTool(response, tool.id, tool.name, tool.args);
    return;
  }
  if (requests.length > calls.length + 2) {
    response.writeHead(500).end('Unexpected extra model request');
    return;
  }
  response.writeHead(200, {'content-type': 'text/event-stream'});
  const text = requests.length === calls.length + 1 ? outputText : 'Restored memory seen.';
  const delta = {choices: [{index: 0, delta: {content: text}, finish_reason: null}]};
  response.end(`data: ${JSON.stringify(delta)}\n\ndata: ${JSON.stringify({choices: [{index: 0, delta: {}, finish_reason: 'stop'}]})}\n\ndata: [DONE]\n\n`);
}

async function subscribe(instance: ServerInstance, cookie?: string): Promise<{events: ChannelEvent[]; close: () => Promise<void>}> {
  const abort = new AbortController();
  const response = await fetch(`${instance.base}/api/events`, {
    headers: cookie ? {cookie} : {authorization: `Bearer ${instance.token}`}, signal: abort.signal,
  });
  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-type') ?? '', /text\/event-stream/);
  assert.ok(response.body);
  const events: ChannelEvent[] = [];
  const reader = response.body.getReader();
  const reading = (async () => {
    const decoder = new TextDecoder();
    let buffer = '';
    for (;;) {
      const part = await reader.read();
      if (part.done) break;
      buffer += decoder.decode(part.value, {stream: true});
      let end: number;
      while ((end = buffer.indexOf('\n\n')) !== -1) {
        const frame = buffer.slice(0, end);
        buffer = buffer.slice(end + 2);
        const data = frame.split('\n').find(line => line.startsWith('data: '));
        if (data) events.push(JSON.parse(data.slice(6)) as ChannelEvent);
      }
    }
  })().catch(error => {
    if (!abort.signal.aborted) throw error;
  });
  return {events, close: async () => { abort.abort(); await reading; }};
}

test('desktop CLI serves authenticated streaming conversation, plugins and owner decisions across restart', {timeout: 60_000}, async () => {
  const home = await mkdtemp(join(tmpdir(), 'nexus-entry-'));
  const requests: ModelRequest[] = [];
  const fixture = createServer((request, response) => {
    void modelFixture(request, response, requests).catch(() => response.writeHead(500).end('Fixture failure'));
  });
  let instance: ServerInstance | undefined;
  let other: ServerInstance | undefined;
  let stream: Awaited<ReturnType<typeof subscribe>> | undefined;
  try {
    const address = await listenWeb(fixture, '127.0.0.1');
    instance = await startDesktop(home);

    assert.equal((await fetch(`${instance.base}/api/call`, {method: 'POST'})).status, 401);
    const login = await fetch(`${instance.base}/login?token=${instance.token}`, {redirect: 'manual'}).catch(() => {
      throw new Error('Desktop login request failed');
    });
    assert.equal(login.status, 303);
    const cookie = login.headers.get('set-cookie')?.split(';')[0];
    assert.ok(cookie);
    assert.equal((await fetch(instance.base, {headers: {cookie}})).status, 200);
    assert.equal((await fetch(`${instance.base}/api/call`, {
      method: 'POST', headers: {'content-type': 'application/json', cookie, origin: 'http://example.invalid'}, body: '{}',
    })).status, 403);

    const empty = await call<Snapshot>(instance, 'snapshot');
    assert.equal(empty.needsOnboarding, true);
    assert.deepEqual(empty.entities, []);
    await assert.rejects(call(instance, 'entity.create', {name: '  '}), /个体名称/);
    const entity = await call<{id: string}>(instance, 'entity.create', {name: ' 小墨 ', persona: '请用简洁的句子。'});
    const before = await call<Snapshot>(instance, 'snapshot');
    assert.equal(before.entity?.id, entity.id);
    assert.equal(before.runs[0].title, '小墨');
    assert.equal(before.platform, 'desktop');
    const catalog = JSON.parse(await readFile(new URL('../dist/plugins/_samples.json', import.meta.url), 'utf8'));
    assert.deepEqual(before.samples.map(sample => sample.id).sort(), catalog.sort());
    await mkdir(join(home, 'Work', 'src'));
    await writeFile(join(home, 'Work', 'src', 'WorkspaceSearch.ts'), '// fixture');
    assert.deepEqual((await call<{files: string[]}>(instance, 'workspace.files', {runId: 'main', query: 'wss.ts'})).files, ['src/WorkspaceSearch.ts']);
    await assert.rejects(call(instance, 'workspace.files', {runId: 'missing', query: ''}), /找不到|不存在/);
    stream = await subscribe(instance);
    await waitUntil('initial event', async () => stream!.events.length ? true : undefined);
    assert.equal(stream.events[0].epoch, before.epoch);

    await call(instance, 'model.save', {profile: {
      id: 'fixture', protocol: 'openai_chat_completions', baseUrl: `http://127.0.0.1:${address.port}/v1`,
      model: 'fixture-model', contextWindow: 32768, maxOutputTokens: 1024, capabilities: {tools: true},
    }});
    await call(instance, 'plugin.install', {package: {
      manifest: {
        id: 'memory', name: 'Memory Fixture', version: '1', capabilities: ['config.get', 'store.get', 'store.list', 'store.set'],
        fields: [{key: 'identity', label: '身份', type: 'text'}],
        pages: [{id: 'library', title: 'Notes', records: {listTool: 'list_notes', readTool: 'read_note', createTool: 'create_note'}}],
        prompts: {identity: 'identity', recall: 'recall'},
        tools: [
          {name: 'create_note', handler: 'create', description: 'create', inputSchema: {type: 'object', properties: {note: {type: 'string'}}}, readOnly: false, mutatesWorkspace: false},
          {name: 'list_notes', handler: 'list', description: 'list', inputSchema: {type: 'object'}, readOnly: true, mutatesWorkspace: false},
          {name: 'read_note', handler: 'read', description: 'read', inputSchema: {type: 'object', properties: {id: {type: 'string'}}}, readOnly: true, mutatesWorkspace: false},
        ],
      },
      source: `globalThis.nexusPlugin={
        identity:(_,h)=>h['config.get']({key:'identity'}),
        async recall(_,h){const rows=await h['store.list']({prefix:'note:'});return rows.map(([,v])=>v.note).join('\\n');},
        async create(i,h){const id='note:'+Date.now();await h['store.set']({key:id,value:{note:i.note}});return {id};},
        async list(_,h){const rows=await h['store.list']({prefix:'note:'});return {records:rows.map(([id,v])=>({id,kind:'note',at:1,excerpt:v.note})),nextOffset:null};},
        async read(i,h){const v=await h['store.get']({key:i.id});return {text:v?.note??'',nextCursor:null};}
      };`,
    }});
    await call(instance, 'plugin.configure', {id: 'memory', config: {identity: 'Fixture identity'}});
    await call(instance, 'plugin.install', {sampleId: 'web'});
    await call(instance, 'plugin.enable', {id: 'web', enabled: false});
    await call(instance, 'plugin.enable', {id: 'web', enabled: true});
    await call(instance, 'input', {text: 'Run the local fixture.'});

    const approval = await runState(instance, run => run.status === 'approval');
    assert.equal(approval.pending?.name, 'write');
    assert.deepEqual(approval.pending?.args, {path: 'fixture.txt', content: fileText});
    assert.equal(approval.pending?.scope, 'main');
    await assert.rejects(readFile(join(home, 'Work', 'fixture.txt')), {code: 'ENOENT'});
    assert.ok(approval.pending);
    const approvalId = approval.pending.id;
    await call(instance, 'approval', {runId: 'main', id: approvalId, allow: true});
    const question = await runState(instance, run => run.status === 'question');
    await assert.rejects(call(instance, 'approval', {runId: 'main', id: approvalId, allow: true}), /请求已处理/);
    assert.equal(question.pending?.name, 'ask_owner');
    assert.ok(question.pending);
    await call(instance, 'question', {runId: 'main', id: question.pending.id, answer: 'Yes.'});
    const finished = await runState(instance, run => run.status === 'idle' && run.history.some(item => item.role === 'assistant' && item.text === outputText));
    assert.equal(await readFile(join(home, 'Work', 'fixture.txt'), 'utf8'), fileText);
    assert.ok(finished.history.some(item => item.role === 'tool' && item.results?.some(result => result.id === 'sandbox-1' && result.content === '42')));
    assert.ok(finished.history.some(item => item.role === 'tool' && item.results?.some(result => result.id === 'web-1' && !result.error && /Local web fixture/.test(result.content))));
    if (publicWeb) {
      const result = finished.history.flatMap(item => item.role === 'tool' ? item.results ?? [] : []).find(item => item.id === 'web-public');
      assert.ok(result && !result.error, `Public webpage extraction failed: ${result?.content.slice(0, 300)}`);
      const page = JSON.parse(result.content) as {url: string; text: string};
      assert.equal(new URL(page.url).hostname, 'example.com');
      assert.ok(page.text.length > 30, 'Public webpage extraction returned too little text');
    }
    await waitUntil('streamed answer', async () => stream!.events.some(event => event.type === 'delta' && event.text === outputText) ? true : undefined);
    assert.equal(requests.length, publicWeb ? 6 : 5);
    assert.ok(requests.every(request => request.model === 'fixture-model' && request.stream));
    assert.ok(requests[0].messages.some(message => message.role === 'system' && message.content?.includes('Fixture identity')));
    const system = requests[0].messages.filter(message => message.role === 'system').map(message => message.content).join('\n');
    assert.match(system, /你是小墨/);
    assert.match(system, /请用简洁的句子。/);
    assert.ok(['sandbox_code', 'web_read', 'write', 'ask_owner'].every(name => requests[0].tools.some(tool => tool.function.name === name)));
    assert.ok(requests.at(-1)?.messages.some(message => message.role === 'tool' && message.tool_call_id === 'question-1' && message.content?.includes('Yes.')));

    await call(instance, 'plugin.records', {id: 'memory', pageId: 'library', action: 'create', args: {note: 'Fixture manual note'}});
    await stream.close();
    stream = undefined;
    const oldToken = instance.token;
    const port = Number(new URL(instance.base).port);
    await stopDesktop(instance);
    instance = await startDesktop(home, port);
    assert.ok(instance.token === oldToken, 'Same data directory should retain its session');
    const oldAuth = await fetch(`${instance.base}/api/call`, {
      method: 'POST', headers: {'content-type': 'application/json', authorization: `Bearer ${oldToken}`}, body: '{"action":"snapshot"}',
    });
    assert.equal(oldAuth.status, 200);
    assert.equal((await fetch(instance.base, {headers: {cookie}})).status, 200);
    const after = await call<Snapshot>(instance, 'snapshot');
    assert.notEqual(after.epoch, before.epoch);
    assert.ok(after.models.some(model => model.id === 'fixture'));
    assert.ok(after.plugins.some(plugin => plugin.manifest.id === 'memory' && plugin.enabled && plugin.config.identity === 'Fixture identity'));
    assert.ok(after.runs.find(run => run.id === 'main')?.history.some(item => item.role === 'assistant' && item.text === outputText));
    const resumedStream = await subscribe(instance, cookie);
    stream = resumedStream;
    await waitUntil('event after restart', async () => resumedStream.events.length ? true : undefined);
    assert.equal(resumedStream.events[0].epoch, after.epoch);
    await call(instance, 'input', {text: 'Recall the fixture.'});
    await runState(instance, run => run.status === 'idle' && run.history.some(item => item.role === 'assistant' && item.text === 'Restored memory seen.'));
    assert.equal(requests.length, publicWeb ? 7 : 6);
    const resumed = requests.at(-1)!.messages;
    const remembered = resumed.filter(item => item.role === 'system').map(item => item.content).join('\n');
    assert.match(remembered, /Fixture manual note/);
    assert.doesNotMatch(remembered, /Run the local fixture\./);
    assert.equal(resumed.filter(item => item.role === 'user' && item.content?.includes('Run the local fixture.')).length, 1);
    other = await startDesktop(join(home, 'other-instance'));
    assert.ok(other.token !== oldToken, 'Different data directories should use separate sessions');
    assert.equal((await fetch(`${other.base}/api/call`, {
      method: 'POST', headers: {'content-type': 'application/json', authorization: `Bearer ${oldToken}`}, body: '{"action":"snapshot"}',
    })).status, 401);
  } finally {
    await stream?.close();
    if (other) await stopDesktop(other);
    if (instance) await stopDesktop(instance);
    fixture.closeAllConnections();
    await new Promise<void>(resolve => fixture.close(() => resolve()));
    const parent = resolve(tmpdir());
    assert.ok(resolve(home).startsWith(parent + (process.platform === 'win32' ? '\\' : '/')));
    await rm(home, {recursive: true, force: true});
  }
});

test('desktop dashboard and snapshot start while a persisted MCP server is unresponsive', {timeout: 20_000}, async () => {
  const home = await mkdtemp(join(tmpdir(), 'nexus-slow-mcp-'));
  let received!: () => void;
  const connected = new Promise<void>(resolve => { received = resolve; });
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  const slow = createServer((request, response) => {
    void (async () => {
      if (request.method !== 'POST') { response.writeHead(200).end(); return; }
      let body = '';
      for await (const chunk of request) body += chunk.toString();
      const message = JSON.parse(body);
      if (message.id === undefined) { response.writeHead(202).end(); return; }
      if (message.method === 'initialize') { received(); await held; }
      const result = message.method === 'initialize'
        ? {protocolVersion: message.params.protocolVersion, capabilities: {tools: {}}, serverInfo: {name: 'slow', version: '1'}}
        : {tools: []};
      response.writeHead(200, {'content-type': 'application/json'}).end(JSON.stringify({jsonrpc: '2.0', id: message.id, result}));
    })().catch(() => response.destroy());
  });
  const address = await listenWeb(slow, '127.0.0.1');
  const store = new SqliteStorage(join(home, 'state.sqlite'));
  await store.set([['desktop:mcp', JSON.stringify([{server: {id: 'slow', transport: 'http',
    url: `http://127.0.0.1:${address.port}/mcp`, headerKeys: []}}])]]);
  store.close();
  let instance: ServerInstance | undefined;
  let stream: Awaited<ReturnType<typeof subscribe>> | undefined;
  try {
    instance = await startDesktop(home, 0, 4_000);
    await Promise.race([connected, delay(4_000).then(() => { throw new Error('MCP connection was not attempted'); })]);
    const snapshot = await call<Snapshot>(instance, 'snapshot');
    assert.equal(snapshot.platform, 'desktop');
    const dashboard = await fetch(instance.base, {headers: {authorization: `Bearer ${instance.token}`}, signal: AbortSignal.timeout(2_000)});
    assert.equal(dashboard.status, 200);
    const status = await call<{servers: {id: string; error?: string}[]}>(instance, 'mcp.list');
    assert.match(status.servers.find(server => server.id === 'slow')?.error ?? '', /正在连接/);
    stream = await subscribe(instance);
    await waitUntil('initial MCP state event', async () => stream!.events.length ? true : undefined);
    const previous = stream.events.at(-1)!.seq;
    release();
    await waitUntil('MCP connection state event', async () => stream!.events.some(event => event.type === 'state' && event.seq > previous) ? true : undefined);
    const ready = await call<{servers: {id: string; error?: string}[]}>(instance, 'mcp.list');
    assert.equal(ready.servers.find(server => server.id === 'slow')?.error, undefined);
  } finally {
    release();
    await stream?.close();
    if (instance) await stopDesktop(instance);
    slow.closeAllConnections();
    await new Promise<void>(resolve => slow.close(() => resolve()));
    await rm(home, {recursive: true, force: true});
  }
});

test('legacy SQLite migrates into one entity and switches, backs up, and deletes independently', async () => {
  const home = await mkdtemp(join(tmpdir(), 'nexus-entities-'));
  const identity = '旧日';
  const now = Date.now();
  const model = createServer((request, response) => {
    request.resume();
    response.writeHead(200, {'content-type': 'text/event-stream'});
    response.flushHeaders();
  });
  const address = await listenWeb(model, '127.0.0.1');
  let instance: ServerInstance | undefined;
  let stream: Awaited<ReturnType<typeof subscribe>> | undefined;
  try {
    await mkdir(join(home, 'Work'));
    const workspace = join(home, 'Work');
    const old = new SqliteStorage(join(home, 'state.sqlite'));
    const credentials = new SqliteStorage(join(home, 'secrets.sqlite'));
    const baseUrl = 'http://127.0.0.1:' + address.port + '/v1';
    const protocol = 'openai_chat_completions';
    const profile = {providerId: 'shared', contextWindow: 32768, maxOutputTokens: 1024, baseUrl, protocol};
    const put = (key: string, value: unknown): [string, string] => [key, JSON.stringify(value)];
    await old.set([
      put('run:main', {id: 'main', scope: 'main', title: identity, workspace, created: now,
        status: 'idle', steps: 0, inbox: [], historyCount: 1}),
      put('history:main:000000000000', {role: 'user', text: 'legacy message'}),
      put('settings', {mode: 'ask', workspace, mainModelId: 'deleted-later', embeddingId: 'deleted-embedding', principles: 'legacy principle'}),
      put('provider:shared', {provider: {id: 'shared', name: 'Shared', baseUrl, protocol}, secretRef: 'provider:shared:fixture'}),
      put('model:deleted-later', {profile: {...profile, id: 'deleted-later', model: 'first'}}),
      put('model:fallback', {profile: {...profile, id: 'fallback', model: 'second'}}),
      put('embedding:deleted-embedding', {profile: {...profile, id: 'deleted-embedding', model: 'first-embedding'}}),
      put('embedding:fallback-embedding', {profile: {...profile, id: 'fallback-embedding', model: 'second-embedding'}}),
      put('plugindata:memory:legacy', {note: 'legacy memory'}),
    ]);
    await credentials.set([['provider:shared:fixture', 'shared-key']]);
    old.close();
    credentials.close();
    const client = instance = await startDesktop(home);
    const snapshot = () => call<Snapshot>(client, 'snapshot');
    const a = await snapshot();
    assert(!a.needsOnboarding && a.entity);
    const aId = a.entity.id;
    const aPath = join(home, 'entities', aId);
    await assert.rejects(readFile(join(home, 'state.sqlite')), {code: 'ENOENT'});
    assert.equal(a.entity.name, identity);
    assert.equal(a.runs[0].history[0].text, 'legacy message');
    assert.equal(a.settings.principles, 'legacy principle');
    const migrated = new SqliteStorage(join(aPath, 'state.sqlite'));
    assert.match((await migrated.get('plugindata:memory:legacy')) ?? '', /legacy memory/);
    assert.deepEqual(await migrated.list('provider:'), []);
    migrated.close();
    const secret = () => call<string>(client, 'provider.secret', {id: 'shared'});
    assert.equal(await secret(), 'shared-key');

    const notesPack = {
      manifest: {
        id: 'notes', name: 'Notes', version: '1', capabilities: ['store.get', 'store.list', 'store.set'],
        pages: [{id: 'library', title: 'Notes', records: {listTool: 'list_notes', readTool: 'read_note', createTool: 'create_note'}}],
        tools: [
          {name: 'create_note', handler: 'create', description: 'create', inputSchema: {type: 'object', properties: {note: {type: 'string'}}}, readOnly: false, mutatesWorkspace: false},
          {name: 'list_notes', handler: 'list', description: 'list', inputSchema: {type: 'object'}, readOnly: true, mutatesWorkspace: false},
          {name: 'read_note', handler: 'read', description: 'read', inputSchema: {type: 'object', properties: {id: {type: 'string'}}}, readOnly: true, mutatesWorkspace: false},
        ],
      },
      source: `globalThis.nexusPlugin={
        async create(i,h){const id='note:'+Date.now();await h['store.set']({key:id,value:{note:i.note}});return {id};},
        async list(_,h){const rows=await h['store.list']({prefix:'note:'});return {records:rows.map(([id,v])=>({id,kind:'note',at:1,excerpt:v.note})),nextOffset:null};},
        async read(i,h){const v=await h['store.get']({key:i.id});return {text:v?.note??'',nextCursor:null};}
      };`,
    };
    await call(client, 'plugin.install', {package: notesPack});
    for (const id of ['followup', 'web']) await call(client, 'plugin.install', {sampleId: id});
    const record = (id: string, pageId: string, action: string, args = {}) =>
      call<{records: unknown[]}>(client, 'plugin.records', {id, pageId, action, args});
    await record('notes', 'library', 'create', {note: 'Only A remembers oolong'});
    await record('followup', 'plans', 'create', {topic: 'Only A reminder', at: now + 3_600_000});
    await call(client, 'plugin.configure', {id: 'web', config: {}, secrets: {brave_api_key: 'private-to-A'}});
    await call(client, 'instructions.save', {text: 'Only A instructions', enabled: true});
    const ownWorkspace = join(home, 'A-workspace');
    await mkdir(ownWorkspace);
    await call(client, 'settings.save', {workspace: ownWorkspace, mode: 'allow'});
    await mkdir(join(aPath, 'process-output'));
    await writeFile(join(aPath, 'process-output', 'archive-marker'), 'A process logs');
    const work = await call<{id: string}>(client, 'run.create', {title: 'Only A work', text: 'Wait for me.', modelId: 'deleted-later'});
    assert.equal((await snapshot()).runs[0].status, 'idle');
    const temporary = await call<{id: string}>(client, 'entity.create', {name: '临时'});
    await call(client, 'entity.remove', {id: temporary.id, confirmed: true});
    const idle = (await snapshot()).runs[0];
    assert.equal(idle.status, 'idle');
    assert.equal(idle.historyCount, a.runs[0].historyCount);
    await call(client, 'input', {text: 'Pause this request when switching.'});
    await runState(client, run => run.status === 'running');
    await assert.rejects(call(client, 'entity.remove', {id: aId}), /确认/);
    stream = await subscribe(client);
    const b = await call<{id: string}>(client, 'entity.create', {name: '青禾'});
    const afterSwitch = await snapshot();
    assert.notEqual(afterSwitch.epoch, a.epoch);
    await waitUntil('entity epoch event', async () => stream!.events.some(event =>
      event.type === 'state' && event.epoch === afterSwitch.epoch) ? true : undefined);
    assert.equal(afterSwitch.entity?.id, b.id);
    assert.equal(afterSwitch.runs[0].title, '青禾');
    assert.deepEqual(afterSwitch.runs[0].history, []);
    assert.equal(afterSwitch.runs.length, 1);
    assert.deepEqual(afterSwitch.plugins.map(p => p.manifest.id).sort(), ['followup', 'web']);
    assert.doesNotMatch(afterSwitch.settings.principles, /legacy principle|Only A instructions/);
    assert.notEqual(afterSwitch.settings.workspace, ownWorkspace);
    assert.equal(afterSwitch.settings.mode, 'ask');
    assert.equal(await secret(), 'shared-key');
    await call(client, 'plugin.install', {package: notesPack});
    assert.deepEqual((await record('notes', 'library', 'list')).records, []);
    assert.deepEqual((await record('followup', 'plans', 'list')).records, []);
    assert.equal(await call(client, 'plugin.secret', {id: 'web', key: 'brave_api_key'}), null);
    await call(client, 'provider.model.remove', {kind: 'model', id: 'deleted-later'});
    await call(client, 'provider.model.remove', {kind: 'embedding', id: 'deleted-embedding'});
    await call(client, 'plugin.configure', {id: 'web', config: {}, secrets: {brave_api_key: 'B-before-export'}});
    const bBackup = await call<string>(client, 'data.export', {id: b.id});
    assert.doesNotMatch(bBackup, /shared-key|provider:shared|Only A|B-before-export/);
    await call(client, 'plugin.configure', {id: 'web', config: {}, secrets: {brave_api_key: 'B-after-export'}});

    await call(client, 'entity.switch', {id: aId});
    const restoredA = await snapshot();
    assert.equal(restoredA.settings.mainModelId, 'fallback');
    assert.equal(restoredA.settings.embeddingId, 'fallback-embedding');
    assert.equal(restoredA.settings.workspace.toLowerCase(), ownWorkspace.toLowerCase());
    assert.equal(restoredA.runs[0].status, 'paused');
    const pausedWork = restoredA.runs.find(run => run.id === work.id);
    assert.equal(pausedWork?.status, 'paused');
    assert.equal(pausedWork?.modelId, undefined);
    assert.match(JSON.stringify(await record('notes', 'library', 'list')), /Only A remembers oolong/);
    assert.match(JSON.stringify(await record('followup', 'plans', 'list')), /Only A reminder/);
    assert.equal(await call(client, 'plugin.secret', {id: 'web', key: 'brave_api_key'}), 'private-to-A');
    assert.match(await call<string>(client, 'data.export', {id: aId, includeCredentials: true}), /private-to-A/);
    await assert.rejects(call(client, 'data.restore', {id: b.id, data: bBackup}), /个体已切换/);
    await call(client, 'entity.rename', {id: aId, name: '小墨', color: '#657d9e'});
    assert.equal((await snapshot()).runs[0].title, '小墨');

    await call(client, 'entity.switch', {id: b.id});
    await call(client, 'instructions.save', {text: 'B after backup', enabled: true});
    const complete = await call<string>(client, 'data.export', {id: b.id, includeCredentials: true});
    const lines = complete.trimEnd().split('\n');
    const records = lines.slice(1, -1).map(line => {
      const entry = JSON.parse(line);
      if (entry.key === 'plugin:web') entry.value = '{"secretRefs":{}}';
      if (entry.database === 'secrets') entry.value = 'wrong-key';
      return JSON.stringify(entry) + '\n';
    }).join('');
    const footer = {...JSON.parse(lines.at(-1)!), sha256: createHash('sha256').update(records).digest('hex')};
    const damaged = lines[0] + '\n' + records + JSON.stringify(footer);
    await assert.rejects(call(client, 'data.restore', {id: b.id, data: damaged}), /manifest/);
    assert.equal((await snapshot()).entity?.id, b.id);
    assert.match((await snapshot()).settings.principles, /B after backup/);
    assert.equal(await secret(), 'shared-key');
    assert.equal(await call(client, 'plugin.secret', {id: 'web', key: 'brave_api_key'}), 'B-after-export');
    await assert.rejects(readFile(join(home, 'entities', b.id, 'state.sqlite.restore-bak')), {code: 'ENOENT'});
    const restoredBackup = await fetch(client.base + '/api/entity-backup?id=' + b.id, {
      method: 'POST',
      headers: {'content-type': 'application/x-ndjson', authorization: 'Bearer ' + client.token},
      body: bBackup,
    });
    assert.equal(restoredBackup.status, 200, JSON.stringify(await restoredBackup.json()));
    assert.doesNotMatch((await snapshot()).settings.principles, /B after backup/);
    assert.equal(await secret(), 'shared-key');
    assert.equal(await call(client, 'plugin.secret', {id: 'web', key: 'brave_api_key'}), 'B-after-export');
    await call(client, 'entity.switch', {id: aId});
    assert.match((await snapshot()).settings.principles, /Only A instructions/);
    await call(client, 'entity.remove', {id: aId, confirmed: true});
    await assert.rejects(readFile(join(aPath, 'state.sqlite')), {code: 'ENOENT'});
    await assert.rejects(readFile(join(aPath, 'process-output', 'archive-marker')), {code: 'ENOENT'});
    assert.equal((await snapshot()).entity?.id, b.id);
    await call(client, 'entity.remove', {id: b.id, confirmed: true});
    const end = await snapshot();
    assert.equal(end.needsOnboarding, true);
    assert.deepEqual(end.entities, []);
    assert.deepEqual(end.runs, []);
    assert.deepEqual(end.models.map(model => model.id), ['fallback']);
    assert.equal(end.providers[0].hasKey, true);
  } finally {
    await stream?.close();
    if (instance) await stopDesktop(instance);
    model.closeAllConnections();
    model.close();
    await rm(home, {recursive: true, force: true});
  }
});

test('cancelled, completed and delivered followups stay private across switching and restarting', async () => {
  const home = await mkdtemp(join(tmpdir(), 'nexus-followup-'));
  let client = await startDesktop(home);
  try {
    const a = await call<{id: string}>(client, 'entity.create', {name: 'A'});
    await call(client, 'plugin.install', {sampleId: 'followup'});
    const record = (action: string, args: object) =>
      call<{id: string; status: string}>(client, 'plugin.records', {id: 'followup', pageId: 'plans', action, args});
    const statuses = ['已取消', '已完成', '已提醒'];
    for (const status of statuses) {
      const {id} = await record('create', {topic: status, at: Date.now() + 500});
      if (status !== '已提醒') await record('update', {id, status});
      else {
        await call(client, 'plugin.configure', {id: 'followup', wakePolicy: 'notify'});
        await waitUntil('single reminder delivered', async () => (await record('read', {id})).status === status || undefined);
      }
    }
    const check = async () => {
      const local = new SqliteStorage(join(home, 'entities', a.id, 'state.sqlite'));
      const shared = new SqliteStorage(join(home, 'shared.sqlite'));
      try {
        assert.deepEqual(await local.list('wake:'), []);
        const plans = await local.list('plugindata:followup:plan:');
        assert.deepEqual(plans.map(([, value]) => JSON.parse(value).status).sort(), [...statuses].sort());
        assert.deepEqual(await shared.list('plugindata:followup:'), []);
        assert.deepEqual(await shared.list('wake:'), []);
        assert.equal((await call<Snapshot>(client, 'snapshot')).notifications.length, 1);
      } finally { local.close(); shared.close(); }
    };
    await check();
    await call(client, 'entity.create', {name: 'B'});
    await call(client, 'entity.switch', {id: a.id});
    await check();
    await stopDesktop(client);
    client = await startDesktop(home);
    await check();
  } finally {
    await stopDesktop(client);
    await rm(home, {recursive: true, force: true});
  }
});

test('desktop backup restore rolls back write errors and persists a complete restore', async t => {
  const home = await mkdtemp(join(tmpdir(), 'nexus-restore-'));
  try {
    const files = {
      state: join(home, 'state.sqlite'), shared: join(home, 'shared.sqlite'),
      secrets: join(home, 'secrets.sqlite'), other: join(home, 'other.sqlite'),
    };
    const historyKey = 'history:main:000000000000';
    const modelKey = 'model:fixture';
    const secretKey = 'provider:fixture:key';
    const main = JSON.stringify({id: 'main', scope: 'main', inbox: [], historyCount: 1});
    async function writeFixture(version: string) {
      const state = new SqliteStorage(files.state);
      const shared = new SqliteStorage(files.shared);
      const secrets = new SqliteStorage(files.secrets);
      try {
        await state.set([['run:main', main], [historyKey, JSON.stringify({role: 'user', text: version})]]);
        await shared.set([[modelKey, JSON.stringify({profile: {id: 'fixture', model: version}})]]);
        await secrets.set([[secretKey, 'fake-key-' + version]]);
        return await exportEntity(state, shared, secrets, true);
      } finally { state.close(); shared.close(); secrets.close(); }
    }
    async function readAll() {
      const snapshot: Record<string, [string, string][]> = {};
      for (const [name, file] of Object.entries(files)) {
        const store = new SqliteStorage(file);
        try { snapshot[name] = await store.list(''); } finally { store.close(); }
      }
      return snapshot;
    }
    const other = new SqliteStorage(files.other);
    try { await other.set([['run:main', main], [historyKey, 'only in the other entity']]); }
    finally { other.close(); }
    const backup = await writeFixture('backup');
    const expected = await readAll();
    await writeFixture('original');
    const state = new SqliteStorage(files.state);
    try { await state.set([['settings', '{"onlyInOriginal":true}']]); } finally { state.close(); }
    const before = await readAll();
    const forged = backup.replace('"includeCredentials":true', '"includeCredentials":false');
    await assert.rejects(restoreEntity(files.state, files.shared, files.secrets, {data: forged}), /凭据/);
    assert.deepEqual(await readAll(), before);
    const restore = () => restoreEntity(files.state, files.shared, files.secrets, {data: backup});
    for (const [stage, key] of [['secrets', secretKey], ['shared', modelKey], ['state', historyKey]] as const) {
      await t.test('reopens unchanged after a write error in ' + stage, async () => {
        const db = new DatabaseSync(files[stage]);
        try {
          db.exec(`CREATE TRIGGER fail_write BEFORE INSERT ON kv WHEN NEW.key = '${key}'
                   BEGIN SELECT RAISE(ABORT, 'fixture ${stage} write failed'); END`);
          await assert.rejects(restore(), new RegExp('fixture ' + stage + ' write failed'));
        } finally { db.exec('DROP TRIGGER IF EXISTS fail_write'); db.close(); }
        assert.deepEqual(await readAll(), before);
      });
    }
    await t.test('reopens with backup history, settings and key after success', async () => {
      assert.deepEqual(await restore(), {restored: 4});
      assert.deepEqual(await readAll(), expected);
    });
  } finally { await rm(home, {recursive: true, force: true}); }
});
