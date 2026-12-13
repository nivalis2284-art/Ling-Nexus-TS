import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { test } from 'node:test';
import { build } from 'esbuild';
import {readFile} from 'node:fs/promises';
import {setTimeout as delay} from 'node:timers/promises';
import { Extensions } from '../src/core/extensions.js';
import {Nexus} from '../src/core/nexus.js';
import type {Snapshot} from '../src/core/types.js';
import type { Storage } from '../src/core/storage.js';
import { PluginSandbox, validatePackage, type PluginManifest, type PluginPackage } from '../src/plugins/index.js';
import { manifest as webManifest } from '../samples/web.js';
import { manifest as followupManifest } from '../samples/followup.js';

class MemoryStore implements Storage {
  readonly values = new Map<string, string>();
  async get(key: string) { return this.values.get(key) ?? null; }
  async list(prefix: string, newest?: number, before?: string): Promise<[string, string][]> {
    const rows = [...this.values].filter(([key]) => key.startsWith(prefix) && (before === undefined || key < before))
      .sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0);
    return newest === undefined ? rows : rows.slice(-newest);
  }
  async set(rows: [string, string | null][]) {
    for (const [key, value] of rows) value === null ? this.values.delete(key) : this.values.set(key, value);
  }
}

async function sample(name: 'web' | 'followup', manifest: PluginManifest): Promise<PluginPackage> {
  const result = await build({ entryPoints: [`samples/${name}.ts`], bundle: true, platform: 'browser', target: 'es2022',
    write: false, format: 'iife', globalName: 'NexusSample', logLevel: 'silent' });
  return validatePackage({manifest, source: `${result.outputFiles[0].text}\nglobalThis.nexusPlugin = NexusSample.handlers;`});
}

async function memoryExample(): Promise<PluginPackage | undefined> {
  const entry = 'templates/plugin/examples/memory.ts';
  if (!existsSync(entry)) return undefined;
  const [mod, guest] = await Promise.all([
    build({ entryPoints: [entry], bundle: true, platform: 'browser', target: 'es2022', write: false, format: 'esm', logLevel: 'silent' }),
    build({ entryPoints: [entry], bundle: true, platform: 'browser', target: 'es2022', write: false, format: 'iife', globalName: 'NexusSample', logLevel: 'silent' }),
  ]);
  const { manifest } = await import(`data:text/javascript;base64,${Buffer.from(mod.outputFiles[0].contents).toString('base64')}`);
  return validatePackage({manifest, source: `${guest.outputFiles[0].text}\nglobalThis.nexusPlugin = NexusSample.handlers;`});
}

test('the shared memory package recalls Chinese, indexes notes and falls back when embedding fails', async t => {
  const pack = await memoryExample();
  if (!pack) { t.skip('templates/plugin/examples/memory.ts excluded from release'); return; }
  for (const platform of ['desktop', 'android'] as const) {
    const store = new MemoryStore();
    let embeddingAvailable = true;
    const extensions = new Extensions(platform, store, new MemoryStore(), {
      embed: async () => { if (!embeddingAvailable) throw new Error('embedding unavailable'); return [1, 0]; },
      schedule: async () => null, wake: async () => null,
    });
    await extensions.load([pack]);
    await extensions.install({sampleId: 'memory'}, []);
    await store.set([['plugindata:memory:event:0000000000001-legacy', JSON.stringify({kind: 'note', summary: '旧版记录的绿茶偏好', at: 1, vector: null})]]);
    await extensions.hook('after_turn', {runId: 'main', scope: 'main', workspace: '/',
      messages: [{role: 'user', text: '去年我们去过京都旅行，在樱花季散步。'}]});
    const signal = new AbortController().signal;
    const chinese = await extensions.prompt('recall', {text: '之前去过哪里旅行？'}, signal);
    assert.match(chinese[0].text, /京都旅行/);
    assert.match(chinese[0].text, /交流/);
    assert.match((await extensions.prompt('recall', {text: '绿茶偏好'}, signal))[0].text, /旧版记录的绿茶偏好/);
    assert.deepEqual(await extensions.prompt('recall', {text: '量子化学方程式'}, signal), []);
    assert.deepEqual(await extensions.prompt('recall', {text: ''}, signal), []);

    await extensions.configure('memory', {use_embeddings: true}, {});
    const remember = extensions.tools('main').find((tool) => tool.name === 'remember_note')!;
    const context = {runId: 'main', scope: 'main' as const, workspace: '/', signal};
    await remember.execute({note: '老板喜欢抹茶冰淇淋'}, context);
    const stored = [...store.values].filter(([key]) => key.startsWith('plugindata:memory:note:')).map(([, value]) => JSON.parse(value));
    assert.deepEqual(stored.find((value) => value.kind === 'note').vector, [1, 0]);
    const semantic = await extensions.prompt('recall', {text: '甜品偏好'}, signal);
    assert.match(semantic[0].text, /抹茶冰淇淋/);

    embeddingAvailable = false;
    for (let index = 0; index < 25; index++) {
      await assert.rejects(extensions.hook('after_turn', {runId: 'main', messages: [{role: 'user', text: `例行记录 ${index}`}]}), /embedding unavailable/);
    }
    const fallback = await extensions.prompt('recall', {text: '抹茶冰淇淋'}, signal);
    assert.match(fallback[0].text, /文字匹配/);
    assert.match(fallback[0].text, /抹茶冰淇淋/);
    const saved = await remember.execute({note: '喜欢茉莉花茶'}, context) as {saved: boolean; embedding: string};
    assert.equal(saved.saved, true);
    assert.match(saved.embedding, /向量索引未生成/);
    assert.ok([...store.values.values()].some((value) => value.includes('喜欢茉莉花茶')));
    const aborted = new AbortController();
    aborted.abort();
    await assert.rejects(extensions.prompt('recall', {text: '抹茶冰淇淋'}, aborted.signal));
  }
});

test('web reading exposes usable visible links resolved against the final URL in QuickJS', async () => {
  const pack = await sample('web', webManifest);
  const result = await new PluginSandbox().invoke(pack, 'read', {url: 'https://example.com/start', limit: 20}, {
    'web.read': async () => ({status: 200, url: 'https://example.com/docs/guide/page.html?old=1', contentType: 'text/html', body: `
      <html><head><title>指南</title><a href="/hidden">隐藏</a></head><body>
      <p>阅读<a href="../intro?lang=zh#part">入门<strong>指南</strong></a>。</p>
      <a href="?page=2">下一页</a><a href="//other.example/item">其他</a>
      <a href="#section">本页</a><a href="mailto:someone@example.com">邮件</a>
      <a href="../intro?lang=zh">重复</a></body></html>`}),
  }) as {title: string; text: string; nextCursor: number | null; links: {title: string; url: string}[]};
  assert.equal(result.title, '指南');
  assert.ok(result.nextCursor !== null);
  assert.deepEqual(result.links, [
    {title: '入门指南', url: 'https://example.com/docs/intro?lang=zh'},
    {title: '下一页', url: 'https://example.com/docs/guide/page.html?page=2'},
    {title: '其他', url: 'https://other.example/item'},
  ]);
  const root = await new PluginSandbox().invoke(pack, 'read', {url: 'https://example.com'}, {
    'web.read': async () => ({status: 200, url: 'https://example.com', contentType: 'text/html',
      body: '<a href="guide">指南</a><a href="/docs//page">页面</a>'}),
  }) as {links: {title: string; url: string}[]};
  assert.deepEqual(root.links, [{title: '指南', url: 'https://example.com/guide'}, {title: '页面', url: 'https://example.com/docs//page'}]);
});

test('the optional Mwmbl search normalizes results and preserves existing Brave settings', async () => {
  const pack = await sample('web', webManifest);
  const sandbox = new PluginSandbox();
  const requests: Array<{url: string; headers: Record<string, string>}> = [];
  let provider: string | null = 'Mwmbl（免密钥）';
  let secretReads = 0;
  const host = {
    'config.get': async (input: unknown) => (input as {key: string}).key === 'search_provider' ? provider : 'en',
    'secret.get': async () => { secretReads++; return 'brave-key'; },
    'web.read': async (input: unknown) => {
      const request = input as {url: string; headers: Record<string, string>};
      requests.push(request);
      if (request.url.startsWith('https://api.mwmbl.org/')) return {status: 200, body: JSON.stringify({results: [
        {title: 'First', url: 'https://one.example/', content: 'First summary'},
        {title: 'Unsafe', url: 'javascript:alert(1)', content: 'Discard'},
        {title: 'Second', url: 'https://two.example/', content: 'Second summary'},
      ]})};
      return {status: 200, body: JSON.stringify({web: {results: [{title: 'Brave', url: 'https://brave.example/', description: 'Brave summary'}]}})};
    },
  };
  const keyless = await sandbox.invoke(pack, 'search', {query: 'open source 搜索', count: 2}, host);
  assert.deepEqual(keyless, [
    {title: 'First', url: 'https://one.example/', description: 'First summary'},
    {title: 'Second', url: 'https://two.example/', description: 'Second summary'},
  ]);
  assert.equal(secretReads, 0);
  assert.equal(requests[0].url, 'https://api.mwmbl.org/api/v2/search/?q=open%20source%20%E6%90%9C%E7%B4%A2');
  assert.deepEqual(requests[0].headers, {Accept: 'application/json'});
  provider = null;
  assert.deepEqual(await sandbox.invoke(pack, 'search', {query: 'test'}, host), [
    {title: 'Brave', url: 'https://brave.example/', description: 'Brave summary'},
  ]);
  assert.equal(secretReads, 1);
  assert.equal(requests[1].headers['X-Subscription-Token'], 'brave-key');
  assert.match(requests[1].url, /search_lang=en/);
  provider = 'Mwmbl（免密钥）';
  await assert.rejects(sandbox.invoke(pack, 'search', {query: 'test'}, {
    ...host, 'web.read': async () => ({status: 429, body: 'quota exceeded'}),
  }), /HTTP 429/);
  await assert.rejects(sandbox.invoke(pack, 'search', {query: 'test'}, {
    ...host, 'web.read': async () => ({status: 200, body: '{"message":"unexpected response"}'}),
  }), /Mwmbl 返回了无效的搜索结果/);
});

test('web search provider selection reaches the shared host on desktop and Android', async () => {
  const pack = await sample('web', webManifest);
  assert.equal(pack.manifest.fields?.find((field) => field.key === 'search_provider')?.options?.[0], 'Mwmbl（免密钥）');
  for (const platform of ['desktop', 'android'] as const) {
    const requests: {url: string; headers: Record<string, string>}[] = [];
    const extensions = new Extensions(platform, new MemoryStore(), new MemoryStore(), {
      embed: async () => [], schedule: async () => null, wake: async () => null,
      readWeb: async (url, headers) => {
        requests.push({url, headers});
        const results = [{title: 'Result', url: 'https://example.org/', content: 'Mwmbl result', description: 'Brave result'}];
        return {url, status: 200, contentType: 'application/json', body: JSON.stringify(
          url.includes('mwmbl.org') ? {results} : {web: {results}},
        )};
      },
    });
    await extensions.load([pack]);
    await extensions.install({sampleId: 'web'}, []);
    const run = () => extensions.tools('main').find((tool) => tool.name === 'web_search')!.execute(
      {query: 'example'}, {runId: 'main', scope: 'main', workspace: '/', signal: new AbortController().signal},
    );
    assert.deepEqual(await run(), [{title: 'Result', url: 'https://example.org/', description: 'Mwmbl result'}]);
    await extensions.configure('web', {search_language: 'en'}, {brave_api_key: 'saved-key'});
    assert.deepEqual(await run(), [{title: 'Result', url: 'https://example.org/', description: 'Brave result'}]);
    await extensions.configure('web', {search_provider: 'Mwmbl（免密钥）'}, {});
    assert.deepEqual(await run(), [{title: 'Result', url: 'https://example.org/', description: 'Mwmbl result'}]);
    await extensions.configure('web', {search_provider: 'Brave Search'}, {});
    assert.deepEqual(await run(), [{title: 'Result', url: 'https://example.org/', description: 'Brave result'}]);
    assert.deepEqual(requests[0].headers, {Accept: 'application/json'});
    assert.equal(requests[1].headers['X-Subscription-Token'], 'saved-key');
    assert.deepEqual(requests[2].headers, {Accept: 'application/json'});
    assert.equal(requests[3].headers['X-Subscription-Token'], 'saved-key');
  }
});

test('memory tools browse recent records, filter Chinese and page through full text', async t => {
  const pack = await memoryExample();
  if (!pack) { t.skip('templates/plugin/examples/memory.ts excluded from release'); return; }
  for (const platform of ['desktop', 'android'] as const) {
    const extensions = new Extensions(platform, new MemoryStore(), new MemoryStore(), {
      embed: async () => [], schedule: async () => null, wake: async () => null,
    });
    await extensions.load([pack]);
    await extensions.install({sampleId: 'memory'}, []);
    const signal = new AbortController().signal;
    const context = {runId: 'main', scope: 'main' as const, workspace: '/', signal};
    const tools = extensions.tools('main');
    const remember = tools.find((tool) => tool.name === 'remember_note')!;
    const list = tools.find((tool) => tool.name === 'list_memories')!;
    const read = tools.find((tool) => tool.name === 'read_memory')!;
    const remove = tools.find((tool) => tool.name === 'remove_memory')!;
    assert.equal(list.readOnly, true);
    assert.equal(read.readOnly, true);
    assert.equal(remove.readOnly, false);
    assert.equal(remove.mutatesWorkspace, false);
    const library: NonNullable<PluginManifest['pages']>[number]['records'] = pack.manifest.pages?.find(item => item.id === 'library')?.records;
    assert.equal(library?.createTool, 'remember_note');
    assert.equal(library?.updateTool, 'update_memory');
    assert.equal(library?.removeTool, 'remove_memory');
    assert.equal(extensions.tools('work').some((tool) => tool.name === 'list_memories'), false);
    await remember.execute({note: '喜欢京都的抹茶甜点'}, context);
    await remember.execute({note: '海边散步很舒服'}, context);
    await extensions.hook('after_turn', {runId: 'main', scope: 'main', workspace: '/',
      messages: [{role: 'user', text: '明年还想去京都旅行，赏樱花。'}]});

    const first = await list.execute({limit: 2}, context) as {records: {id: string}[]; total: number; nextOffset: number};
    assert.equal(first.total, 3);
    assert.equal(first.records.length, 2);
    assert.equal(first.nextOffset, 2);
    const second = await list.execute({limit: 2, offset: first.nextOffset}, context) as {records: {id: string}[]; nextOffset: null};
    assert.equal(second.records.length, 1);
    assert.equal(second.nextOffset, null);
    assert.equal(new Set([...first.records, ...second.records].map((item) => item.id)).size, 3);
    const matched = await list.execute({query: '京都旅行'}, context) as {records: {id: string; excerpt: string}[]; total: number};
    assert.equal(matched.total, 2);
    assert.match(matched.records[0].excerpt, /京都旅行/);
    const initial = await read.execute({id: matched.records[0].id, limit: 8}, context) as {text: string; nextCursor: number; context: {runId: string}};
    const rest = await read.execute({id: matched.records[0].id, cursor: initial.nextCursor}, context) as {text: string; nextCursor: null};
    assert.equal(initial.text + rest.text, 'user: 明年还想去京都旅行，赏樱花。');
    assert.equal(initial.context.runId, 'main');
    assert.equal(rest.nextCursor, null);
    const empty = await list.execute({query: '量子化学方程式'}, context) as {records: unknown[]; total: number};
    assert.deepEqual(empty.records, []);
    assert.equal(empty.total, 0);
    await assert.rejects(read.execute({id: 'note:missing'}, context), /找不到这条记忆/);
    const target = matched.records[0].id;
    assert.deepEqual(await extensions.pageRecords('memory', 'library', 'remove', {id: target}, '/', signal), {removed: true, id: target});
    await assert.rejects(read.execute({id: target}, context), /找不到这条记忆/);
    await assert.rejects(remove.execute({id: target}, context), /找不到这条记忆/);
    const remaining = await extensions.pageRecords('memory', 'library', 'list', {}, '/', signal) as {records: {id: string}[]; total: number};
    assert.equal(remaining.total, 2);
    assert.ok(remaining.records.every((item) => item.id !== target));
    const recalled = await extensions.prompt('recall', {text: '京都旅行'}, signal);
    assert.ok(!recalled.some((item) => item.text.includes('明年还想去京都旅行')));
  }
});

async function builtSample(name: string): Promise<PluginPackage> {
  const desktop = await readFile(new URL(`../dist/plugins/${name}.json`, import.meta.url));
  const android = await readFile(new URL(`../dist/android/plugins/${name}.json`, import.meta.url));
  assert.deepEqual(desktop, android);
  return validatePackage(JSON.parse(desktop.toString()));
}

test('structured memory edits and filters preserve old event data and recall beyond recent pages', async t => {
  const pack = await memoryExample();
  if (!pack) { t.skip('templates/plugin/examples/memory.ts excluded from release'); return; }
  const store = new MemoryStore();
  const extensions = new Extensions('android', store, new MemoryStore(), {embed: async () => [], schedule: async () => null, wake: async () => null});
  await extensions.load([pack]);
  await extensions.install({sampleId: 'memory'}, []);
  const signal = new AbortController().signal;
  const page = <T>(action: 'create' | 'update' | 'list' | 'read' | 'remove', args: Record<string, unknown>) =>
    extensions.pageRecords('memory', 'library', action, args, '/', signal) as Promise<T>;
  const old = {kind: 'turn', at: 1, vector: null, messages: [{role: 'user', content: '蓝纹陶瓷是客户指定样品'}]};
  const oldKey = 'event:0000000000001-legacy';
  await store.set([
    [`plugindata:memory:${oldKey}`, JSON.stringify(old)],
    ...Array.from({length: 47}, (_, i): [string, string] => [
      `plugindata:memory:event:${String(i + 2).padStart(13, '0')}-fixture`,
      JSON.stringify({kind: 'checkpoint', at: i + 2, vector: null, summary: '每日日志' + '甲'.repeat(15_000)}),
    ]),
  ]);
  assert.match((await extensions.prompt('recall', {text: '蓝纹陶瓷样品是什么'}, signal))[0].text, /客户指定样品/);
  assert.equal(await store.get(`plugindata:memory:${oldKey}`), JSON.stringify(old));
  const single = await page<{total: number}>('list', {query: '瓷'});
  assert.equal(single.total, 1);
  const alphabet = await page<{total: number}>('list', {query: 'x'});
  assert.equal(alphabet.total, 0);
  await extensions.hook('after_turn', {messages: [
    {role: 'user', text: '字'.repeat(8_000)}, {role: 'assistant', text: '回复'.repeat(8_000)},
  ]});
  const stored = [...store.values].filter(([key]) => /^plugindata:memory:event:\d{13}-[a-z0-9]{10,}$/.test(key)).at(-1);
  assert(stored);
  const recorded = JSON.parse(stored[1]);
  assert(recorded.messages.reduce((sum: number, message: {content: string}) => sum + message.content.length, 0) <= 2400);
  const created = await page<{key: string}>('create', {note: '周五交接原稿', category: '项目背景'});
  await page('create', {note: '交接最终件', category: '重要约定'});
  await page('update', {id: created.key, note: '周四交接原稿', category: '重要约定', pinned: true});
  const filtered = await page<{records: {id: string; pinned?: boolean}[]}>('list', {query: '交接', category: '重要约定'});
  assert.equal(filtered.records.length, 2);
  assert.equal(filtered.records[0].id, created.key);
  assert.equal(filtered.records[0].pinned, true);
  const detail = await page<{form: {note: string}}>('read', {id: created.key});
  assert.equal(detail.form.note, '周四交接原稿');
  await page('remove', {id: created.key});
  assert.equal((await page<{records: unknown[]}>('list', {category: '重要约定'})).records.length, 1);
});

test('Tavily and SearXNG use portable request parameters and Mwmbl fallback is opt-in', async () => {
  const pack = await builtSample('web');
  for (const platform of ['desktop', 'android'] as const) {
    const requests: {url: string; headers: Record<string, string>; json?: string}[] = [];
    const extensions = new Extensions(platform, new MemoryStore(), new MemoryStore(), {
      embed: async () => [], schedule: async () => null, wake: async () => null,
      readWeb: async (url, headers, _signal, post) => {
        requests.push({url, headers, json: post?.json});
        return {url, contentType: 'application/json', status: url.includes('invalid.example') ? 403 : 200,
          body: JSON.stringify({answer: '研究摘要', results: [{title: '页面', url: 'https://result.example', content: '证据'}]})};
      },
    });
    await extensions.load([pack]);
    await extensions.install({sampleId: 'web'}, []);
    const search = () => extensions.tools('main').find(tool => tool.name === 'web_search')!
      .execute({query: ' 搜索词 ', count: 3}, {runId: 'main', scope: 'main', workspace: '/', signal: new AbortController().signal});
    await extensions.configure('web', {search_provider: 'Tavily', tavily_depth: 'advanced'}, {tavily_api_key: 'test-key'});
    assert.match(JSON.stringify(await search()), /研究摘要/);
    assert.equal(requests[0].headers.Authorization, 'Bearer test-key');
    assert.deepEqual(JSON.parse(requests[0].json!), {query: '搜索词', max_results: 3, search_depth: 'advanced', include_answer: 'basic'});
    await extensions.configure('web', {search_provider: 'SearXNG', searxng_url: 'https://owner:password@instance.example/prefix/', searxng_language: 'zh-CN'}, {});
    await search();
    assert.equal(new URL(requests[1].url).pathname, '/prefix/search');
    assert.equal(new URL(requests[1].url).username, 'owner');
    assert.equal(new URL(requests[1].url).password, 'password');
    assert.equal(new URL(requests[1].url).searchParams.get('language'), 'zh-CN');
    assert.equal(new URL(requests[1].url).searchParams.get('format'), 'json');
    assert.deepEqual(requests[1].headers, {Accept: 'application/json'});
    await extensions.configure('web', {searxng_url: 'https://invalid.example'}, {});
    await assert.rejects(search(), /HTTP 403/);
    assert.equal(requests.length, 3);
    await extensions.configure('web', {search_fallback: true}, {});
    const fallback = await search() as {fallbackFrom: string; fallbackReason: string};
    assert.equal(fallback.fallbackFrom, 'SearXNG');
    assert.match(fallback.fallbackReason, /HTTP 403/);
    assert.deepEqual(requests.at(-1)?.headers, {Accept: 'application/json'});
    assert.match(requests.at(-1)!.url, /^https:\/\/api\.mwmbl\.org/);
  }
});

test('followup create and update accept zoned ISO times and label recent history', async () => {
  const plugin = await builtSample('followup');
  const store = new MemoryStore();
  const extensions = new Extensions('android', store, new MemoryStore(), {
    embed: async () => [], wake: async () => null,
    schedule: async (_id, _at, _reason, keyed) => {
      const record = keyed!.record!;
      await store.set([[record.key, record.next]]);
      return null;
    },
  });
  await extensions.load([plugin]);
  await extensions.install({sampleId: 'followup'}, []);
  const run = (name: string, args: Record<string, unknown>) => extensions.tools('main').find(tool => tool.name === name)!
    .execute(args, {runId: 'main', scope: 'main', workspace: '/', signal: new AbortController().signal});
  const created = await run('followup_create', {topic: '例行跟进', at: '2090-03-12T19:00:00+08:00', intervalHours: 24}) as {id: string; at: number};
  assert.equal(created.at, Date.parse('2090-03-12T11:00:00Z'));
  const other = await run('followup_create', {topic: '单次跟进', at: '2090-03-12T09:00:00Z'}) as {id: string};
  const updated = await run('followup_update', {id: created.id, at: '2090-03-12T12:15:00Z', status: '已完成'}) as {at: number};
  assert.equal(updated.at, Date.parse('2090-03-12T12:15:00Z'));
  await run('followup_update', {id: other.id, status: '已完成'});
  const list = await run('followup_list', {}) as {records: {id: string; label: string}[]};
  assert.deepEqual(list.records.map(({id, label}) => [id, label]), [[created.id, '每 24 小时'], [other.id, '单次']]);
  await assert.rejects(run('followup_update', {id: created.id, at: '2090-03-12T23:00:00'}), /时间/);
});

test('followup pauses with owner policy off, persists both schedules and restores notification plus recurrence', async t => {
  const pack = await builtSample('followup');
  for (const platform of ['desktop', 'android'] as const) {
    const store = new MemoryStore();
    const options = {platform, store, secrets: new MemoryStore(), samples: [pack]};
    const nexus = new Nexus(options);
    t.after(() => nexus.close());
    await nexus.start();
    const channel = nexus.channel();
    const page = <T>(action: string, args: Record<string, unknown>) =>
      channel.call<T>('plugin.records', {id: 'followup', pageId: 'plans', action, args});
    await channel.call('plugin.install', {sampleId: 'followup'});
    const at = Date.now() + 450;
    const repeat = await page<{id: string}>('create', {topic: '周期检查', note: '汇报交接情况', at, intervalHours: 2});
    const one = await page<{id: string}>('create', {topic: '临时提醒', at: at + 120_000});
    assert.equal((await store.list('wake:')).length, 2);
    await page('update', {id: one.id, at: at + 240_000});
    await page('update', {id: one.id, status: '已取消'});
    assert.equal((await store.list('wake:')).length, 1);
    await delay(480);
    assert.equal((await channel.call<Snapshot>('snapshot')).notifications.length, 0);
    await nexus.close();
    const restored = new Nexus(options);
    t.after(() => restored.close());
    await restored.start();
    const active = restored.channel();
    await active.call('plugin.configure', {id: 'followup', wakePolicy: 'notify'});
    for (let i = 0; i < 200 && !(await active.call<Snapshot>('snapshot')).notifications.length; i++) await delay(10);
    const snapshot = await active.call<Snapshot>('snapshot');
    assert.equal(snapshot.notifications.length, 1);
    assert.match(snapshot.notifications[0].text, /周期检查\n汇报交接情况/);
    assert.equal(snapshot.notifications[0].source.kind, 'wake');
    const key = `plugindata:followup:${repeat.id}`;
    for (let i = 0; i < 200 && JSON.parse((await store.get(key))!).at === at; i++) await delay(10);
    const next = JSON.parse((await store.get(key))!);
    assert.equal(next.at, at + 2 * 3_600_000);
    assert.equal(next.status, '待跟进');
    assert.ok(next.lastAt >= at);
    assert.equal((await store.list('wake:')).length, 1);
    await restored.close();
  }
});

test('followup runs one scheduled report only with the owner run policy', async t => {
  const pack = await builtSample('followup');
  const store = new MemoryStore();
  let requests = 0;
  const nexus = new Nexus({platform: 'android', store, secrets: new MemoryStore(), samples: [pack], fetcher: async (_url, init) => {
    requests++;
    assert.match(String(init?.body), /发布进度/);
    return Response.json({choices: [{message: {content: '跟进报告已完成'}, finish_reason: 'stop'}]});
  }});
  t.after(() => nexus.close());
  await nexus.start();
  const channel = nexus.channel();
  await channel.call('model.save', {profile: {id: 'fixture', model: 'fixture', protocol: 'openai_chat_completions',
    baseUrl: 'https://fixture.example/v1', contextWindow: 8192, maxOutputTokens: 1024}});
  await channel.call('plugin.install', {sampleId: 'followup'});
  await channel.call('plugin.configure', {id: 'followup', wakePolicy: 'run'});
  const record = {id: 'followup', pageId: 'plans'};
  const created = await channel.call<{id: string}>('plugin.records', {...record,
    action: 'create', args: {topic: '发布进度', at: Date.now() + 400}});
  for (let i = 0; i < 250 && !(await channel.call<Snapshot>('snapshot')).runs[0]?.history.some(item => item.text === '跟进报告已完成'); i++) await delay(10);
  const snapshot = await channel.call<Snapshot>('snapshot');
  assert(snapshot.runs[0].history.some(item => item.source?.kind === 'wake' && item.text?.includes('发布进度')));
  assert(snapshot.runs[0].history.some(item => item.text === '跟进报告已完成'));
  assert.equal(requests, 1);
  assert.equal((await channel.call<{status: string}>('plugin.records', {...record, action: 'read', args: {id: created.id}})).status, '已提醒');
  assert.equal((await store.list('wake:')).length, 0);
});

test('followup restores hundreds of missing schedules and supports minute intervals', async t => {
  const pack = await sample('followup', followupManifest);
  const store = new MemoryStore();
  const secrets = new MemoryStore();
  const options = {platform: 'android' as const, store, secrets, samples: [pack]};
  const initial = new Nexus(options);
  await initial.start();
  const initialChannel = initial.channel();
  await initialChannel.call('plugin.install', {sampleId: 'followup'});
  await initialChannel.call('plugin.configure', {id: 'followup', wakePolicy: 'notify'});
  const at = Date.now() + 3_600_000;
  const rows: [string, string][] = Array.from({length: 425}, (_, index) => [
    'plugindata:followup:plan:' + String(index).padStart(4, '0'),
    JSON.stringify({topic: '提醒 ' + index, note: '', at, intervalHours: 1 / 60, status: '待跟进'}),
  ]);
  const stale = Date.now() - 24 * 3_600_000;
  const overdue = (intervalHours: number) => JSON.stringify({topic: '旧提醒', note: '', at: stale, intervalHours, status: '待跟进'});
  await store.set([...rows, ['plugindata:followup:plan:overdue-once', overdue(0)], ['plugindata:followup:plan:overdue-repeat', overdue(2)]]);
  await initial.close();
  const app = new Nexus(options);
  t.after(() => app.close());
  await app.start();
  assert.equal((await store.list('wake:')).length, 426);
  assert.equal(JSON.parse((await store.get('plugindata:followup:plan:overdue-once'))!).status, '已到期');
  assert(JSON.parse((await store.get('plugindata:followup:plan:overdue-repeat'))!).at > Date.now());
  assert.equal((await app.channel().call<Snapshot>('snapshot')).notifications.length, 0);
  await app.channel().call('plugin.records', {id: 'followup', pageId: 'plans', action: 'create',
    args: {topic: '一分钟后重复', at, intervalHours: 1 / 60}});
  assert.equal((await store.list('wake:')).length, 427);
});

test('an embedding finishing after deletion does not restore a deleted note', async t => {
  const pack = await memoryExample();
  if (!pack) { t.skip('templates/plugin/examples/memory.ts excluded from release'); return; }
  const store = new MemoryStore();
  let finishEmbedding!: (value: number[]) => void;
  const embedding = new Promise<number[]>(resolve => { finishEmbedding = resolve; });
  let startedEmbedding!: () => void;
  const started = new Promise<void>(resolve => { startedEmbedding = resolve; });
  const ext = new Extensions('android', store, new MemoryStore(), {
    embed: () => { startedEmbedding(); return embedding; },
    schedule: async () => null, wake: async () => null,
  });
  await ext.load([pack]);
  await ext.install({sampleId: 'memory'}, []);
  await ext.configure('memory', {use_embeddings: true}, {});
  const call = (name: string, args: Record<string, unknown>) => ext.tools('main').find(tool => tool.name === name)!
    .execute(args, {runId:'main', scope:'main', workspace:'/', signal: new AbortController().signal});
  const pending = call('remember_note', {note:'将被删除'});
  await started;
  const [[key]] = await store.list('plugindata:memory:note:');
  await call('remove_memory', {id:key.slice('plugindata:memory:'.length)});
  finishEmbedding([1, 0]);
  await pending;
  assert.equal(await store.get(key), null);
});

test('web pagination uses the selected snapshot even after the same URL is read again', async () => {
  const pack = await sample('web', webManifest);
  let reads = 0;
  const ext = new Extensions('desktop', new MemoryStore(), new MemoryStore(), {
    embed: async () => [], schedule: async () => null, wake: async () => null,
    readWeb: async () => ({url:'http://local.invalid:9000/redirected', status:200, contentType:'text/plain',
      body: ++reads === 1 ? 'abcdefghij' : '0123456789'}),
  });
  await ext.load([pack]);
  await ext.install({sampleId:'web'}, []);
  const read = (args: Record<string, unknown>) => ext.tools('main').find(tool => tool.name === 'web_read')!
    .execute({url:'http://local.invalid:9000', limit:4, ...args}, {runId:'main', scope:'main', workspace:'/', signal:new AbortController().signal}) as Promise<{text: string; nextCursor: number; snapshot:string}>;
  const page = await read({});
  assert.equal(page.text,'abcd');
  assert.equal((await read({})).text,'0123');
  assert.equal((await read({cursor:page.nextCursor,snapshot:page.snapshot})).text,'efgh');
  const redirected = {url:'http://local.invalid:9000/redirected', cursor:page.nextCursor};
  assert.equal((await read({...redirected,snapshot:page.snapshot})).text,'efgh');
  assert.equal((await read(redirected)).text,'4567');
  assert.equal(reads,2);
});

test('simultaneous reminder plans are independent and a failed delivery write is retried', async t => {
  const pack = await sample('followup', followupManifest);
  let failedOnce = false;
  class FailingStore extends MemoryStore {
    override async set(rows: [string, string | null][]) {
      if (!failedOnce && rows.some(([key, value]) => key.startsWith('wake:') && value === null)
        && rows.some(([key, value]) => key.startsWith('note:') && value?.includes('需要重试'))) {
        failedOnce = true;
        throw new Error('transient fixture write failure');
      }
      await super.set(rows);
    }
  }
  const nexus = new Nexus({platform: 'android', store: new FailingStore(), secrets: new MemoryStore(), samples:[pack]});
  t.after(() => nexus.close());
  await nexus.start();
  const channel = nexus.channel();
  await channel.call('plugin.install', {sampleId: 'followup'});
  await channel.call('plugin.configure', {id: 'followup', wakePolicy: 'notify'});
  const at = Date.now() + 400;
  for (const topic of ['需要重试', '同时到期']) {
    await channel.call('plugin.records', {id:'followup', pageId:'plans', action:'create', args:{topic, at}});
  }
  const deadline = Date.now() + 8_000;
  const delivered = async () => (await channel.call<Snapshot>('snapshot')).notifications.filter(item => item.source.kind === 'wake');
  while ((await delivered()).length < 2 && Date.now() < deadline) await delay(50);
  assert(failedOnce);
  assert.deepEqual((await delivered()).map(item => item.text).sort(), ['定时跟进 · 同时到期', '定时跟进 · 需要重试']);
});

test('autoInstallSamples pre-installs followup (定时任务) and web (网页搜索) once and respects uninstall', async t => {
  const followup = await builtSample('followup');
  const web = await builtSample('web');
  assert.equal(followup.manifest.name, '定时任务');
  assert.equal(web.manifest.name, '网页搜索');
  const store = new MemoryStore();
  const secrets = new MemoryStore();
  const first = new Nexus({platform: 'android', store, secrets, samples: [followup, web], autoInstallSamples: true});
  await first.start();
  const snap1 = await first.channel().call<Snapshot>('snapshot');
  assert.deepEqual(snap1.plugins.map(p => [p.manifest.id, p.manifest.name, p.enabled]).sort(), [
    ['followup', '定时任务', true],
    ['web', '网页搜索', true],
  ]);
  await first.channel().call('plugin.uninstall', {id: 'web', removeData: true});
  await first.close();
  const second = new Nexus({platform: 'android', store, secrets, samples: [followup, web], autoInstallSamples: true});
  t.after(() => second.close());
  await second.start();
  const snap2 = await second.channel().call<Snapshot>('snapshot');
  assert.deepEqual(snap2.plugins.map(p => p.manifest.id), ['followup']);
});
