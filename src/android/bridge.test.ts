import { serviceStatus } from './service-state.js';
import { stopActiveRuns } from '../core/runs.js';
import assert from 'node:assert/strict';
import test from 'node:test';
type RequestMessage = { id: string; action: string; value?: Record<string, unknown> };
type SendHandler = (message: RequestMessage, reply: (type: string, value?: unknown, delivery?: 'webview') => void) => void;
const parse = JSON.parse;
const stringify = JSON.stringify;
let sent: RequestMessage[] = [];
let onSend: SendHandler = () => {};
const bridge: { onmessage: ((event: {readonly data: string}) => void) | null; postMessage: (value: string) => void } = {
  onmessage: null,
  postMessage(value) {
    const message = parse(value) as RequestMessage;
    sent.push(message);
    onSend(message, (type, result, delivery) => queueMicrotask(() => {
      const data = stringify({id: message.id, type, value: result});
      bridge.onmessage?.(delivery === 'webview' ? {data} : new MessageEvent('message', {data}));
    }));
  },
};
Object.defineProperty(globalThis, 'window', {
  value: {NexusBridge: bridge}, configurable: true,
});
const { androidFetch, androidReadWeb } = await import('./network.js');
const { AndroidStorage } = await import('./storage.js');
const { androidChannel } = await import('./channel.js');

function host(handler: SendHandler) {
  sent = [];
  onSend = handler;
  return sent;
}

test('storage forwards the selected dataset and atomic batch', async () => {
  const sent = host((message, reply) => {
    if (message.action === 'storage.get') reply('result', 'saved');
    else if (message.action === 'storage.list' || message.action === 'storage.range') reply('result', [['pre/a', 'saved']]);
    else reply('result', null);
  });
  const store = new AndroidStorage('secrets');
  assert.equal(await store.get('token'), 'saved');
  assert.deepEqual(await store.list('pre/'), [['pre/a', 'saved']]);
  assert.deepEqual(await store.list('pre/', 2), [['pre/a', 'saved']]);
  assert.deepEqual(await store.range('pre/a', 'pre/b'), [['pre/a', 'saved']]);
  await store.set([['token', 'new'], ['old', null]]);
  assert.deepEqual(sent.map(message => message.value?.database), ['secrets', 'secrets', 'secrets', 'secrets', 'secrets']);
  assert.equal(sent[1]?.value?.newest, undefined);
  assert.equal(sent[2]?.value?.newest, 2);
  assert.deepEqual(sent[3].value, {database: 'secrets', start: 'pre/a', end: 'pre/b'});
  assert.deepEqual(sent[4]?.value?.entries, [['token', 'new'], ['old', null]]);
});

test('model fetch returns headers before the final byte and streams the body', async () => {
  let send: (type: string, value?: unknown) => void = () => { throw new Error('Request was not sent'); };
  const sent = host((message, reply) => {
    if (message.action === 'network.fetch') {
      send = reply;
      reply('headers', { status: 429, statusText: 'Too Many Requests', url: 'https://model.example/v1', headers: [['content-type', 'text/plain']] });
      reply('chunk', btoa('first '));
    }
  });
  const response = await androidFetch('https://model.example/v1', { method: 'POST', body: 'prompt' });
  assert.equal(response.status, 429);
  assert.equal(response.url, 'https://model.example/v1');
  assert.equal(atob(sent[0]?.value?.body as string), 'prompt');
  const body = response.text();
  send('chunk', btoa('second'));
  send('end');
  assert.equal(await body, 'first second');
});

test('aborting a streamed model response cancels the matching native operation', async () => {
  const sent = host((message, reply) => {
    if (message.action === 'network.fetch') {
      reply('headers', { status: 200, statusText: 'OK', url: 'https://model.example', headers: [] });
    }
  });
  const abort = new AbortController();
  const response = await androidFetch('https://model.example', { signal: abort.signal });
  const body = response.text();
  abort.abort();
  await assert.rejects(body, { name: 'AbortError' });
  assert.equal(sent.at(-1)?.action, 'cancel');
  assert.equal(sent.at(-1)?.id, sent[0]?.id);
});

test('bridge reads WebView replies and MessageEvents without calling later frontend hooks', async () => {
  const sent = host((message, reply) => reply('result', 'saved', message.value?.key === 'webview' ? 'webview' : undefined));
  assert.equal(window.NexusBridge, undefined);
  const originalPost = bridge.postMessage;
  const originalStringify = JSON.stringify;
  const originalParse = JSON.parse;
  const originalData = Object.getOwnPropertyDescriptor(MessageEvent.prototype, 'data')!;
  let captured: unknown;
  try {
    bridge.postMessage = () => { throw new Error('frontend replaced postMessage'); };
    JSON.stringify = () => { throw new Error('frontend replaced stringify'); };
    JSON.parse = () => { throw new Error('frontend replaced parse'); };
    Object.defineProperty(MessageEvent.prototype, 'data', {
      configurable: true,
      get() { captured = 'frontend intercepted the native response'; return ''; },
    });
    const store = new AndroidStorage('secrets');
    assert.equal(await store.get('token'), 'saved');
    assert.equal(await store.get('webview'), 'saved');
    assert.equal(captured, undefined);
  } finally {
    bridge.postMessage = originalPost;
    JSON.stringify = originalStringify;
    JSON.parse = originalParse;
    Object.defineProperty(MessageEvent.prototype, 'data', originalData);
  }
});

test('public web reads can be cancelled and preserve native response metadata', async () => {
  let complete: (type: string, value?: unknown) => void = () => { throw new Error('Request was not sent'); };
  const sent = host((message, reply) => { if (message.action === 'network.readWeb') complete = reply; });
  const pending = androidReadWeb('https://example.org', { accept: 'text/html' });
  complete('result', { url: 'https://example.org/final', status: 200, contentType: 'text/html', body: 'hello' });
  assert.deepEqual(await pending, { url: 'https://example.org/final', status: 200, contentType: 'text/html', body: 'hello' });
  const abort = new AbortController();
  const cancelled = androidReadWeb('https://example.org', {}, abort.signal);
  abort.abort();
  await assert.rejects(cancelled, { name: 'AbortError' });
  assert.equal(sent.at(-1)?.action, 'cancel');
  const json = JSON.stringify({query: 'spring'});
  const posted = androidReadWeb('https://api.tavily.com/search', {Authorization: 'Bearer fixture'}, undefined, {json});
  assert.deepEqual(sent.at(-1)?.value, {url: 'https://api.tavily.com/search', headers: {Authorization: 'Bearer fixture'}, json});
  complete('result', {url: 'https://api.tavily.com/search', status: 200, contentType: 'application/json', body: '{}'});
  await posted;
  const options = {method: 'PATCH' as const, domains: ['files.example'], bodyBase64: 'AAEC', responseType: 'base64' as const};
  const binary = androidReadWeb('https://files.example', {}, undefined, undefined, options);
  assert.deepEqual(sent.at(-1)?.value, {url: 'https://files.example', headers: {}, ...options});
  complete('result', {url: 'https://files.example', status: 200, contentType: 'image/png', body: 'AAEC', encoding: 'base64'});
  assert.equal((await binary).body, 'AAEC');
});

test('Android channel routes export to the native chooser and leaves other calls with the core', async () => {
  const sent = host((message, reply) => {
    if (message.action === 'storage.export' || message.action === 'attachment.export') reply('result', { cancelled: false });
  });
  const channel = androidChannel({
    async call<T>(action: string): Promise<T> { return action as T; },
    subscribe() { return () => {}; },
  });
  assert.deepEqual(await channel.call('data.export'), { cancelled: false });
  assert.equal(sent[0]?.action, 'storage.export');
  assert.deepEqual(sent[0]?.value, {});
  await channel.call('data.export', {includeCredentials: true});
  assert.deepEqual(sent[1]?.value, {includeCredentials: true});
  const file = {name: 'memo.txt', mediaType: 'text/plain', data: 'YWJj'};
  assert.deepEqual(await channel.call('attachment.export', file), {cancelled: false});
  assert.equal(sent[2]?.action, 'attachment.export');
  assert.deepEqual(sent[2]?.value, file);
  assert.equal(await channel.call('snapshot'), 'snapshot');
});

test('Android backup restoration delegates the selected backup to the service and retains its subscription', async () => {
  const order: string[] = [];
  let selection = false;
  let fail = false;
  const sent = host((message, reply) => {
    order.push(message.action);
    if (message.action === 'storage.restore.select') reply('result', selection);
    if (message.action === 'storage.restore.commit') {
      if (fail) reply('error');
      else reply('result', {cancelled: false, restored: 3});
    }
  });
  let publish: ((event: import('../core/types.js').ChannelEvent) => void) | undefined;
  const channel = androidChannel({
    async call<T>(): Promise<T> { return 'service' as T; },
    subscribe(listener) {publish = listener; return () => {publish = undefined;};},
  });
  const epochs: string[] = [];
  const unsubscribe = channel.subscribe(event => epochs.push(event.epoch));
  assert.deepEqual(await channel.call('data.restore'), {cancelled: true});
  assert.deepEqual(order, ['storage.restore.select']);
  selection = true;
  order.length = 0;
  assert.deepEqual(await channel.call('data.restore'), {cancelled: false, restored: 3});
  assert.deepEqual(order, ['storage.restore.select', 'storage.restore.commit']);
  publish?.({type: 'state', epoch: 'restored', seq: 0});
  assert.deepEqual(epochs, ['restored']);
  assert.equal(await channel.call('snapshot'), 'service');

  fail = true;
  await assert.rejects(channel.call('data.restore'));
  assert.deepEqual(epochs, ['restored']);
  assert.equal(await channel.call('snapshot'), 'service');
  unsubscribe();
  assert.equal(sent.filter(message => message.action === 'storage.restore.commit').length, 2);
  assert.equal(publish, undefined);
});

test('a frontend replacing Array.prototype.includes cannot route privileged actions to the native port', async () => {
  const sent = host((message, reply) => {
    if (message.action === 'frontend.list') reply('result', []);
  });
  const channel = androidChannel({async call<T>(action: string) {return action as T;}, subscribe: () => () => {}});
  const includes = Array.prototype.includes;
  let storage: Promise<unknown>;
  let frontend: Promise<unknown>;
  try {
    Array.prototype.includes = () => true;
    storage = channel.call('storage.get', {database: 'secrets', key: 'fixture'});
    frontend = channel.call('frontend.list');
  } finally {
    Array.prototype.includes = includes;
  }
  assert.equal(await storage, 'storage.get');
  assert.deepEqual(await frontend, []);
  assert.deepEqual(sent.map(message => message.action), ['frontend.list']);
});

test('subagents keep the foreground active and their decisions and stop actions are included', async () => {
  const runs = [
    {id: 'main', status: 'idle'}, {id: 'child-a', status: 'queued'}, {id: 'child-b', status: 'running', activeTool: 'attachment_read'},
    {id: 'child-c', status: 'question'}, {id: 'child-e', status: 'approval'},
  ] as const;
  assert.deepEqual(serviceStatus(runs), {active: true, activeTool: 'attachment_read', decision: true});
  assert.deepEqual(serviceStatus([runs[0], runs[1]]), {active: true, activeTool: undefined, decision: false});
  assert.deepEqual(serviceStatus([runs[0], runs[3]]), {active: false, activeTool: undefined, decision: true});
  const stopped: string[] = [];
  await assert.rejects(stopActiveRuns(runs, async id => {
    stopped.push(id);
    if (id === 'child-a') throw new Error('stop failed');
  }), /stop failed/);
  assert.deepEqual(stopped, runs.slice(1).map(run => run.id));
});
