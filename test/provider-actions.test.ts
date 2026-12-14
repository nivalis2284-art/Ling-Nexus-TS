import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import test from 'node:test';
import { Nexus } from '../src/core/nexus.js';
import type { Storage } from '../src/core/storage.js';
import { route } from '../src/desktop/server.js';
import { desktopChannel } from '../src/desktop/folder-picker.js';
import { DesktopFrontendPacks } from '../src/desktop/frontend-packs.js';
import { ModelGateway } from '../src/model/index.js';

class Memory implements Storage {
  readonly values = new Map<string, string>();
  async get(key: string) { return this.values.get(key) ?? null; }
  async list(prefix: string, newest?: number, before?: string): Promise<[string, string][]> {
    const rows = [...this.values].filter(([key]) => key.startsWith(prefix) && (before === undefined || key < before)).sort(([a], [b]) => a.localeCompare(b));
    return newest === undefined ? rows : rows.slice(-newest);
  }
  async set(entries: [string, string | null][]) {
    for (const [key, value] of entries) {
      if (value === null) this.values.delete(key);
      else this.values.set(key, value);
    }
  }
}

test('provider actions use saved and pending connections without saving overrides', async t => {
  const requests: {url: string; method?: string; headers: Headers}[] = [];
  const store = new Memory();
  const secrets = new Memory();
  const fetcher: typeof fetch = async (url, init) => {
    requests.push({url: String(url), method: init?.method, headers: new Headers(init?.headers)});
    return Response.json({data: [{id: 'model-a'}, {id: 'model-b'}, {id: 'model-a'}]});
  };
  const nexus = new Nexus({platform: 'android', store, secrets, fetcher});
  t.after(() => nexus.close());
  await nexus.start();
  const channel = nexus.channel();
  const {id} = await channel.call<{id: string}>('provider.save', {
    name: 'Saved', protocol: 'openai_chat_completions', baseUrl: 'https://saved.test/v1', apiKey: 'saved-key',
  });
  const before = [...store.values];
  const secretBefore = [...secrets.values];

  assert.deepEqual(await channel.call('provider.test', {providerId: id}), {success: true});
  assert.deepEqual(await channel.call('provider.fetchModels', {providerId: id, provider: {
    baseUrl: 'https://saved.test/custom/v1',
  }}), {models: ['model-a', 'model-b']});
  assert.deepEqual(await channel.call('provider.fetchModels', {providerId: id, provider: {
    protocol: 'openai_responses', baseUrl: 'https://pending.test/v1/responses?region=test',
  }}), {models: ['model-a', 'model-b']});
  await channel.call('provider.test', {providerId: id, provider: {apiKey: ''}});
  await channel.call('provider.test', {provider: {
    protocol: 'openai_chat_completions', baseUrl: 'https://new.test/v1/chat/completions', apiKey: 'pending-key',
  }});

  assert.deepEqual(requests.map(request => [request.url, request.method, request.headers.get('authorization')]), [
    ['https://saved.test/v1/models', 'GET', 'Bearer saved-key'],
    ['https://saved.test/custom/v1/models', 'GET', 'Bearer saved-key'],
    ['https://pending.test/v1/models?region=test', 'GET', null],
    ['https://saved.test/v1/models', 'GET', null],
    ['https://new.test/v1/models', 'GET', 'Bearer pending-key'],
  ]);
  assert.deepEqual([...store.values], before);
  assert.deepEqual([...secrets.values], secretBefore);
  assert(!JSON.stringify(await channel.call('snapshot')).includes('pending-key'));
  await assert.rejects(channel.call('provider.fetchModels', {}), /提供商/);
  await assert.rejects(channel.call('provider.test', {providerId: 'missing'}), /找不到提供商/);
  await assert.rejects(channel.call('provider.test', {provider: {protocol: 'invalid', baseUrl: 'https://new.test'}}), /协议/);
});

test('Anthropic model listing uses its authentication and follows the documented cursor', async t => {
  const requests: {url: string; headers: Headers}[] = [];
  const fetcher: typeof fetch = async (url, init) => {
    requests.push({url: String(url), headers: new Headers(init?.headers)});
    return requests.length === 1
      ? Response.json({data: [{id: 'claude-a'}], has_more: true, last_id: 'claude-a'})
      : Response.json({data: [{id: 'claude-b'}], has_more: false, last_id: 'claude-b'});
  };
  const nexus = new Nexus({platform: 'android', store: new Memory(), secrets: new Memory(), fetcher});
  t.after(() => nexus.close());
  await nexus.start();
  assert.deepEqual(await nexus.channel().call('provider.fetchModels', {provider: {
    protocol: 'anthropic_messages', baseUrl: 'https://claude.test/custom/v1/messages', apiKey: 'anthropic-key',
  }}), {models: ['claude-a', 'claude-b']});
  assert.deepEqual(requests.map(request => request.url), [
    'https://claude.test/custom/v1/models', 'https://claude.test/custom/v1/models?after_id=claude-a',
  ]);
  assert(requests.every(request => request.headers.get('x-api-key') === 'anthropic-key'));
  assert(requests.every(request => request.headers.get('anthropic-version') === '2023-06-01'));
});

test('provider errors redact keys and a pending network request does not lock the channel', async t => {
  let finish!: (response: Response) => void;
  const fetcher: typeof fetch = async () => new Promise(resolve => { finish = resolve; });
  const nexus = new Nexus({platform: 'android', store: new Memory(), secrets: new Memory(), fetcher});
  t.after(() => nexus.close());
  await nexus.start();
  const channel = nexus.channel();
  const pending = channel.call('provider.test', {provider: {
    protocol: 'openai_chat_completions', baseUrl: 'https://new.test/v1', apiKey: 'private-key',
  }});
  await channel.call('settings.save', {mode: 'allow'});
  finish(new Response('request included private-key', {status: 401, statusText: 'Unauthorized'}));
  await assert.rejects(pending, error => error instanceof Error && /401/.test(error.message) &&
    error.message.includes('[REDACTED]') && !error.message.includes('private-key'));
});

test('provider actions use the Android native fetch bridge', async t => {
  const sent: {action: string; value: {url: string; method: string; redirect: string; headers: [string, string][]; body: string | null}}[] = [];
  const bridge: {onmessage: ((event: MessageEvent<string>) => void) | null; postMessage: (value: string) => void} = {
    onmessage: null,
    postMessage(value) {
      const message = JSON.parse(value);
      sent.push(message);
      if (message.action !== 'network.fetch') return;
      for (const [type, result] of [
        ['headers', {status: 200, statusText: 'OK', url: message.value.url, headers: [['content-type', 'application/json']]}],
        ['chunk', btoa(JSON.stringify({data: [{id: 'native-model'}]}))], ['end', undefined],
      ] as const) {
        queueMicrotask(() => bridge.onmessage?.(new MessageEvent('message', {data: JSON.stringify({id: message.id, type, value: result})})));
      }
    },
  };
  const previousWindow = Object.getOwnPropertyDescriptor(globalThis, 'window');
  Object.defineProperty(globalThis, 'window', {
    value: {NexusBridge: bridge}, configurable: true,
  });
  t.after(() => {
    if (previousWindow) Object.defineProperty(globalThis, 'window', previousWindow);
    else Reflect.deleteProperty(globalThis, 'window');
  });
  const { androidFetch } = await import('../src/android/network.js');
  const nexus = new Nexus({platform: 'android', store: new Memory(), secrets: new Memory(), fetcher: androidFetch});
  t.after(() => nexus.close());
  await nexus.start();
  assert.deepEqual(await nexus.channel().call('provider.fetchModels', {provider: {
    protocol: 'openai_chat_completions', baseUrl: 'https://native.test/v1', apiKey: 'native-key',
  }}), {models: ['native-model']});
  assert.equal(sent[0].action, 'network.fetch');
  assert.equal(sent[0].value.url, 'https://native.test/v1/models');
  assert.equal(sent[0].value.method, 'GET');
  assert.equal(sent[0].value.redirect, 'manual');
  assert.equal(sent[0].value.body, null);
  assert.equal(new Headers(sent[0].value.headers).get('authorization'), 'Bearer native-key');
});

test('connection testing reads only the first Anthropic page and listing can exceed 20 pages', async t => {
  let pages = 0;
  const fetcher: typeof fetch = async () => {
    pages++;
    return Response.json({data: [{id: `model-${pages}`}], has_more: pages < 25, last_id: `model-${pages}`});
  };
  const nexus = new Nexus({platform: 'android', store: new Memory(), secrets: new Memory(), fetcher});
  t.after(() => nexus.close());
  await nexus.start();
  const channel = nexus.channel();
  const provider = {protocol: 'anthropic_messages', baseUrl: 'https://claude.test', apiKey: 'key'};
  assert.deepEqual(await channel.call('provider.test', {provider}), {success: true});
  assert.equal(pages, 1);
  pages = 0;
  const result = await channel.call<{models: string[]}>('provider.fetchModels', {provider});
  assert.equal(result.models.length, 25);
  assert.equal(pages, 25);
});

test('model listing limits declared and streamed response bytes, including error responses', async () => {
  const connection = {protocol: 'openai_chat_completions' as const, baseUrl: 'https://models.test/v1'};
  let cancelled = false;
  const streamed = new ReadableStream<Uint8Array>({
    pull(controller) { controller.enqueue(new Uint8Array(1024 * 1024)); },
    cancel() { cancelled = true; },
  });
  const gateway = new ModelGateway(async () => new Response(streamed, {status: 500}));
  await assert.rejects(gateway.fetchModels(connection, ''), /exceeds 4 MiB/);
  assert.equal(cancelled, true);
  const declared = new ModelGateway(async () => new Response('x', {headers: {'content-length': String(5 * 1024 * 1024)}}));
  await assert.rejects(declared.fetchModels(connection, ''), /exceeds 4 MiB/);
});

test('model listing timeout and caller cancellation abort both requests and response streams', async t => {
  let requestSignal: AbortSignal | undefined;
  const stalled: typeof fetch = async (_url, init) => {
    requestSignal = init?.signal ?? undefined;
    return new Promise(() => {});
  };
  const connection = {protocol: 'openai_chat_completions' as const, baseUrl: 'https://models.test/v1'};
  await assert.rejects(new ModelGateway(stalled).fetchModels(connection, '', undefined, {timeoutMs: 30}), /timed out/);
  assert.equal(requestSignal?.aborted, true);

  let streamCancelled = false;
  let started!: () => void;
  const startedReading = new Promise<void>(resolve => { started = resolve; });
  const nexus = new Nexus({platform: 'android', store: new Memory(), secrets: new Memory(), fetcher: async () =>
    new Response(new ReadableStream<Uint8Array>({
      pull() { started(); },
      cancel() { streamCancelled = true; },
    }))});
  t.after(() => nexus.close());
  await nexus.start();
  const controller = new AbortController();
  const pending = nexus.channel().call('provider.fetchModels', {provider: connection}, controller.signal);
  await startedReading;
  controller.abort();
  await assert.rejects(pending, {name: 'AbortError'});
  assert.equal(streamCancelled, true);
});

test('Anthropic model redirects retain credentials only while staying on the same origin', async t => {
  const seen: {path: string; key: string | undefined}[] = [];
  const destination = createServer((request, response) => {
    seen.push({path: request.url!, key: request.headers['x-api-key'] as string | undefined});
    response.end(JSON.stringify({data: [{id: 'remote'}]}));
  });
  await new Promise<void>(resolve => destination.listen(0, '127.0.0.1', resolve));
  t.after(() => destination.close());
  const destinationPort = (destination.address() as {port: number}).port;
  const origin = createServer((request, response) => {
    seen.push({path: request.url!, key: request.headers['x-api-key'] as string | undefined});
    response.writeHead(302, {location: request.url === '/v1/models' ? '/same-origin' : `http://127.0.0.1:${destinationPort}/cross-origin`});
    response.end();
  });
  await new Promise<void>(resolve => origin.listen(0, '127.0.0.1', resolve));
  t.after(() => origin.close());
  const originPort = (origin.address() as {port: number}).port;
  const models = await new ModelGateway().fetchModels({protocol: 'anthropic_messages', baseUrl: `http://127.0.0.1:${originPort}`}, 'private-key');
  assert.deepEqual(models, ['remote']);
  assert.deepEqual(seen, [
    {path: '/v1/models', key: 'private-key'},
    {path: '/same-origin', key: 'private-key'},
    {path: '/cross-origin', key: undefined},
  ]);
});

test('desktop client disconnect reaches the model request through channel wrappers', async t => {
  let started!: () => void;
  let cancelled!: () => void;
  const startedRequest = new Promise<void>(resolve => { started = resolve; });
  const cancelledRequest = new Promise<void>(resolve => { cancelled = resolve; });
  const nexus = new Nexus({platform: 'android', store: new Memory(), secrets: new Memory(), fetcher: async (_url, init) => {
    started();
    return new Promise((_resolve, reject) => init!.signal!.addEventListener('abort', () => {
      cancelled();
      reject(new DOMException('Aborted', 'AbortError'));
    }, {once: true}));
  }});
  await nexus.start();
  t.after(() => nexus.close());
  const channel = new DesktopFrontendPacks('.', new Memory(), false).channel(desktopChannel(nexus.channel()));
  const server = createServer();
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const host = `127.0.0.1:${(server.address() as {port: number}).port}`;
  server.on('request', route(channel, host, 'test-token'));
  const controller = new AbortController();
  const pending = fetch(`http://${host}/api/call`, {
    method: 'POST', headers: {authorization: 'Bearer test-token', 'content-type': 'application/json'},
    body: JSON.stringify({action: 'provider.fetchModels', input: {provider: {protocol: 'openai_chat_completions', baseUrl: 'https://models.test'}}}),
    signal: controller.signal,
  });
  await startedRequest;
  controller.abort();
  await assert.rejects(pending, {name: 'AbortError'});
  await Promise.race([cancelledRequest, new Promise((_resolve, reject) => setTimeout(() => reject(new Error('disconnect did not cancel the model request')), 1000))]);
});

test('workspace and skill lookups use the caller cancellation signal', async t => {
  const calls: {workspace: string; query: string}[] = [];
  let skillStarted!: () => void;
  const started = new Promise<void>(resolve => { skillStarted = resolve; });
  const nexus = new Nexus({platform: 'desktop', store: new Memory(), secrets: new Memory(), workspace: 'main-workspace', desktop: {
    workspace: async value => value, writeKey: async value => value, tools: () => [],
    findFiles: async (workspace, query, signal) => {
      calls.push({workspace, query});
      signal.throwIfAborted();
      return {files: ['src/example.ts'], truncated: true, skipped: 2};
    },
    skills: {
      list: async (_workspace, signal) => {
        skillStarted();
        return new Promise((_resolve, reject) => signal!.addEventListener('abort', () => reject(signal!.reason), {once: true}));
      },
      read: async () => '',
    },
  }});
  t.after(() => nexus.close());
  await nexus.start();
  const channel = nexus.channel();
  assert.deepEqual(await channel.call('workspace.files', {query: '  example  '}), {files: ['src/example.ts'], truncated: true, skipped: 2});
  assert.deepEqual(calls, [{workspace: 'main-workspace', query: 'example'}]);
  await assert.rejects(channel.call('workspace.files', {query: 'x'.repeat(201)}), /200/);
  const controller = new AbortController();
  const pending = channel.call('skills.list', {}, controller.signal);
  await started;
  controller.abort();
  await assert.rejects(pending, {name: 'AbortError'});
});

test('saved credentials can be read on demand and a provider can save multiple modes of the same model', async t => {
  const nexus = new Nexus({platform: 'android', store: new Memory(), secrets: new Memory()});
  t.after(() => nexus.close());
  await nexus.start();
  const channel = nexus.channel();
  const provider = await channel.call<{id:string}>('provider.save', {
    name: 'Personal endpoint', protocol: 'openai_chat_completions', baseUrl: 'https://my.test/v1?key=alternative', apiKey: 'owner-model-key',
  });
  const save = (label: string) => channel.call<{id:string}>('provider.model.save', {
    providerId: provider.id, kind:'model', profile:{model:'my-model', label, timeoutMs: 5000, contextWindow: 8000},
  });
  assert.notEqual((await save('Fast')).id, (await save('Thinking')).id);
  assert.equal(await channel.call('provider.secret', provider), 'owner-model-key');
  assert(!JSON.stringify(await channel.call('snapshot')).includes('owner-model-key'));
});

test('provider.test falls back to zero-token endpoint probe when /models returns 404 and fetchModels explains clearly', async t => {
  const calls: {url: string; method?: string; auth: string | null}[] = [];
  const fetcher: typeof fetch = async (url, init) => {
    const auth = new Headers(init?.headers).get('authorization');
    calls.push({url: String(url), method: init?.method, auth});
    if (String(url).endsWith('/models')) return new Response('Not Found', {status: 404, statusText: 'Not Found'});
    if (auth !== 'Bearer valid-ark-key') return new Response('bad key wrong-ark-key', {status: 401, statusText: 'Unauthorized'});
    return new Response(JSON.stringify({error: {message: 'missing model'}}), {status: 400, statusText: 'Bad Request'});
  };
  const nexus = new Nexus({platform: 'android', store: new Memory(), secrets: new Memory(), fetcher});
  t.after(() => nexus.close());
  await nexus.start();
  const channel = nexus.channel();

  const ok = await channel.call<{success: boolean; note?: string}>('provider.test', {provider: {
    protocol: 'openai_chat_completions', baseUrl: 'https://ark.example/api/v3', apiKey: 'valid-ark-key',
  }});
  assert.equal(ok.success, true);
  assert.match(ok.note ?? '', /未提供模型列表接口/);
  assert.deepEqual(calls.map(item => [item.method, item.url]), [
    ['GET', 'https://ark.example/api/v3/models'],
    ['POST', 'https://ark.example/api/v3/chat/completions'],
  ]);

  await assert.rejects(channel.call('provider.test', {provider: {
    protocol: 'openai_chat_completions', baseUrl: 'https://ark.example/api/v3', apiKey: 'wrong-ark-key',
  }}), error => error instanceof Error && /401/.test(error.message) && !error.message.includes('wrong-ark-key'));

  await assert.rejects(channel.call('provider.fetchModels', {provider: {
    protocol: 'openai_chat_completions', baseUrl: 'https://ark.example/api/v3', apiKey: 'valid-ark-key',
  }}), /未提供模型列表接口（HTTP 404）/);
});

test('fetchModels accepts alternate model list shapes and surfaces HTTP 200 error envelopes', async () => {
  const alt = new ModelGateway(async () => Response.json({
    models: [{name: 'models/gemini-2.5-flash'}, {model: 'deepseek-r1'}, {id: ''}, {id: 'gpt-5'}],
  }));
  assert.deepEqual(await alt.fetchModels({protocol: 'openai_chat_completions', baseUrl: 'https://alt.test/v1'}, ''),
    ['gemini-2.5-flash', 'deepseek-r1', 'gpt-5']);

  const bare = new ModelGateway(async () => Response.json(['m-1', {id: 'm-2'}]));
  assert.deepEqual(await bare.fetchModels({protocol: 'openai_chat_completions', baseUrl: 'https://bare.test/v1'}, ''),
    ['m-1', 'm-2']);

  const envelope = new ModelGateway(async () => Response.json({code: 1001, msg: 'Header中未收到Authorization参数', success: false}));
  await assert.rejects(envelope.fetchModels({protocol: 'openai_chat_completions', baseUrl: 'https://err.test/v1'}, ''), /Authorization/);

  // Fallback zero-token probe must also reject HTTP 200 error envelopes and HTTP 400 auth errors.
  const fallbackEnvelope = new ModelGateway(async url => String(url).endsWith('/models')
    ? new Response('Not Found', {status: 404})
    : Response.json({code: 1001, msg: 'Header中未收到Authorization参数', success: false}));
  await assert.rejects(fallbackEnvelope.testConnection({protocol: 'openai_chat_completions', baseUrl: 'https://err.test/v1'}, ''), /Authorization/);

  const fallbackBadKey = new ModelGateway(async url => String(url).endsWith('/models')
    ? new Response('Not Found', {status: 404})
    : Response.json({error: {status: 'INVALID_ARGUMENT', message: 'API_KEY_INVALID'}}, {status: 400}));
  await assert.rejects(fallbackBadKey.testConnection({protocol: 'openai_chat_completions', baseUrl: 'https://err.test/v1'}, 'bad-key'), /400.*API_KEY_INVALID/);
});
