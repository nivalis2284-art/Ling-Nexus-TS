import assert from 'node:assert/strict';
import test from 'node:test';
import { ModelHistory, type ModelRequestAttempt, type ModelRequestMeta } from '../src/core/model-history.js';
import type { Storage } from '../src/core/storage.js';

class Memory implements Storage {
  readonly data = new Map<string, string>();
  readonly reads: {prefix: string; newest?: number; before?: string}[] = [];
  async get(key: string): Promise<string | null> { return this.data.get(key) ?? null; }
  async list(prefix: string, newest?: number, before?: string): Promise<[string, string][]> {
    this.reads.push({prefix, newest, before});
    const rows = [...this.data].filter(([key]) => key.startsWith(prefix) && (before === undefined || key < before))
      .sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0);
    return newest === undefined ? rows : rows.slice(-newest);
  }
  async set(entries: [string, string | null][]): Promise<void> {
    for (const [key, value] of entries) value === null ? this.data.delete(key) : this.data.set(key, value);
  }
}

const meta: ModelRequestMeta = {
  runId: 'main', scope: 'main', purpose: 'generation', model: 'fixture', protocol: 'openai_chat_completions',
};
const request = (attempt = 1): ModelRequestAttempt => ({
  url: 'https://models.example/v1/chat/completions', body: {model: 'fixture'}, attempt,
});

test('stores only lightweight request metadata and tracks each attempt independently', async () => {
  const store = new Memory();
  const history = new ModelHistory(store);
  const body: Record<string, unknown> = {image: 'data:image/png;base64,PRIVATE_IMAGE', messages: ['PRIVATE_MESSAGE']};
  body.circular = body; // Diagnostics must never stringify or retain the request body.
  const finishFirst = await history.begin(meta, {...request(), body});
  const finishRetry = await history.begin(meta, request(2));
  const finishCompaction = await history.begin({...meta, purpose: 'compaction'}, request());
  const finishOther = await history.begin({...meta, runId: 'other', scope: 'work'}, request());
  await finishFirst('failed', 'HTTP 503');
  await finishRetry('completed');
  await finishCompaction('cancelled');
  await finishOther('completed');
  await finishFirst('completed');

  const page = await history.list('main');
  assert.deepEqual(page.requests.map(item => [item.purpose, item.attempt, item.status]), [
    ['compaction', 1, 'cancelled'], ['generation', 2, 'completed'], ['generation', 1, 'failed'],
  ]);
  assert(page.requests.every(item => !('body' in item) && !('url' in item)));
  const detail = await history.get('main', page.requests[2].id);
  assert.equal(detail?.body, null);
  assert.equal(detail?.url, 'https://models.example/v1/chat/completions');
  assert.equal(detail?.error, 'HTTP 503');
  assert.equal(await history.get('other', page.requests[2].id), null);
  assert.equal((await history.list('other')).requests[0].status, 'completed');
  assert(![...store.data].some(([key]) => key.startsWith('model-request:body:')));
  assert.doesNotMatch([...store.data.values()].join('\n'), /PRIVATE_IMAGE|PRIVATE_MESSAGE|circular/);
});

test('sanitizes URL diagnostics and redacts URL secrets from errors', async () => {
  const store = new Memory();
  const history = new ModelHistory(store);
  const finish = await history.begin(meta, {
    url: 'https://alice:secret-pass@models.example/v1/chat?api_key=query-token&signature=signed%2ftoken#private',
    body: {secret: 'body-secret'}, attempt: 1,
  });
  await finish('failed', 'https://alice:secret-pass@models.example/v1/chat?api_key=query-token&signature=signed%2ftoken Authorization: Bearer header-token');
  const summary = (await history.list('main')).requests[0];
  const detail = await history.get('main', summary.id);
  assert.equal(detail?.url, 'https://models.example/v1/chat');
  assert.equal(detail?.body, null);
  const persisted = [...store.data.values()].join('\n');
  for (const secret of ['alice', 'secret-pass', 'query-token', 'signed%2ftoken', 'signed/token', 'header-token', '#private', 'body-secret']) {
    assert(!persisted.includes(secret), 'stored ' + secret);
  }
  assert.match(summary.error ?? '', /REDACTED/);
});

test('pages use bounded cursor reads and shared sequence numbers without a retention deadline', async t => {
  let now = 1_700_000_000_000;
  t.mock.method(Date, 'now', () => now);
  const store = new Memory();
  const history = new ModelHistory(store);
  const second = new ModelHistory(store);
  await Promise.all(Array.from({length: 105}, (_, index) =>
    (index % 2 ? history : second).begin(meta, request(index + 1))));
  await history.begin({...meta, runId: 'main:other'}, request());
  const first = await history.list('main');
  assert.deepEqual(first.requests.map(item => item.attempt), Array.from({length: 50}, (_, i) => 105 - i));
  assert(first.next);
  now += 30 * 24 * 60 * 60 * 1_000;
  await history.begin(meta, request(106));
  store.reads.length = 0;
  const older = await second.list('main', first.next);
  assert.deepEqual(older.requests.map(item => item.attempt), Array.from({length: 50}, (_, i) => 55 - i));
  assert.equal(store.reads.length, 1);
  assert.equal(store.reads[0].newest, 51);
  assert(store.reads[0].before?.endsWith(first.next));
  const last = await history.list('main', older.next);
  assert.deepEqual(last.requests.map(item => item.attempt), [5, 4, 3, 2, 1]);
  assert.equal(last.next, undefined);
  assert.equal((await history.list('main:other')).requests.length, 1);
  assert.equal(new Set([...first.requests, ...older.requests, ...last.requests].map(item => item.id)).size, 105);
});

test('recovery removes legacy bodies and expiration indexes while preserving sanitized diagnostics', async () => {
  const store = new Memory();
  const history = new ModelHistory(store);
  for (let index = 0; index < 55; index++) {
    const id = String(index + 1).padStart(16, '0');
    store.data.set('model-request:summary:main:' + id, JSON.stringify({
      ...meta, id, attempt: 1, status: index ? 'completed' : 'pending', createdAt: 1, updatedAt: 1,
    }));
    store.data.set('model-request:body:main:' + id, JSON.stringify({
      url: 'https://alice:password@models.example/v1?key=legacy-token',
      body: {messages: ['LEGACY_PRIVATE_CONTENT'], image: 'data:image/png;base64,LEGACY_IMAGE'},
    }));
    store.data.set('model-request:expiry:0000000000001:' + id, 'model-request:summary:main:' + id);
  }
  store.data.set('model-request:body:orphan:001', '{"body":"ORPHAN_PRIVATE_CONTENT"}');
  const oldId = '0000000000000001';
  assert.equal((await history.get('main', oldId))?.body, null);
  await history.recover();
  assert(![...store.data.keys()].some(key => key.startsWith('model-request:body:') || key.startsWith('model-request:expiry:')));
  assert.doesNotMatch([...store.data.values()].join('\n'), /LEGACY_PRIVATE_CONTENT|LEGACY_IMAGE|ORPHAN_PRIVATE_CONTENT|password|legacy-token/);
  const detail = await history.get('main', oldId);
  assert.equal(detail?.url, 'https://models.example/v1');
  assert.equal(detail?.body, null);
  assert.equal(detail?.status, 'cancelled');
  assert.match(detail?.error ?? '', /退出/);
  assert.equal((await history.list('main')).requests.length, 50);
});

test('clearing a run removes only its records and late completion cannot resurrect them', async () => {
  const store = new Memory();
  const history = new ModelHistory(store);
  const finish = await history.begin(meta, request());
  await history.begin({...meta, runId: 'main:other'}, request());
  await history.clear('main');
  await finish('completed');
  assert.equal((await history.list('main')).requests.length, 0);
  assert.equal((await history.list('main:other')).requests.length, 1);
});

test('slow and failed diagnostic writes never delay or reject model attempts', async () => {
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  class SlowStorage extends Memory {
    override async get(key: string): Promise<string | null> {
      if (key === 'model-request:sequence') await gate;
      return super.get(key);
    }
  }
  const history = new ModelHistory(new SlowStorage());
  const finish = await Promise.race([
    history.begin(meta, request()),
    new Promise<never>((_, reject) => setTimeout(() => reject(new Error('begin blocked on diagnostics')), 500)),
  ]);
  await Promise.race([
    finish('completed'),
    new Promise<never>((_, reject) => setTimeout(() => reject(new Error('finish blocked on diagnostics')), 500)),
  ]);
  release();
  assert.equal((await history.list('main')).requests[0].status, 'completed');

  class FailedStorage extends Memory {
    override async set(): Promise<void> { throw new Error('disk unavailable'); }
  }
  const broken = new ModelHistory(new FailedStorage());
  const finishBroken = await broken.begin(meta, request());
  await finishBroken('completed');
  await broken.recover();
  assert.deepEqual((await broken.list('main')).requests, []);
});
