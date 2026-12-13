import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { test } from 'node:test';
import { build } from 'esbuild';
import { PluginSandbox, validatePackage, type PluginHost, type PluginManifest, type PluginPackage } from '../src/plugins/index.js';
import { manifest as webManifest } from '../samples/web.js';

function packageFor(source: string, changes: Partial<PluginManifest> = {}): PluginPackage {
  return {
    manifest: {
      id: 'test', name: 'Test', version: '1',
      tools: [{ name: 'run', handler: 'run', description: 'Run', inputSchema: { type: 'object' }, readOnly: false, mutatesWorkspace: false }],
      ...changes,
    },
    source,
  };
}

async function sample(name: 'web', manifest: PluginManifest): Promise<PluginPackage> {
  const result = await build({
    entryPoints: [`samples/${name}.ts`], bundle: true, platform: 'browser', target: 'es2022',
    write: false, format: 'iife', globalName: 'NexusSample', logLevel: 'silent',
  });
  return { manifest, source: `${result.outputFiles[0].text}\nglobalThis.nexusPlugin = NexusSample.handlers;` };
}

async function memoryExample(): Promise<PluginPackage | undefined> {
  const entry = 'templates/plugin/examples/memory.ts';
  if (!existsSync(entry)) return undefined;
  const [mod, guest] = await Promise.all([
    build({ entryPoints: [entry], bundle: true, platform: 'browser', target: 'es2022', write: false, format: 'esm', logLevel: 'silent' }),
    build({ entryPoints: [entry], bundle: true, platform: 'browser', target: 'es2022', write: false, format: 'iife', globalName: 'NexusSample', logLevel: 'silent' }),
  ]);
  const { manifest } = await import(`data:text/javascript;base64,${Buffer.from(mod.outputFiles[0].contents).toString('base64')}`);
  return validatePackage({ manifest, source: `${guest.outputFiles[0].text}\nglobalThis.nexusPlugin = NexusSample.handlers;` });
}

test('validates declarative packages, fields, pages, slots and tool flags', () => {
  const pkg = packageFor('globalThis.nexusPlugin = {}', {
    capabilities: ['store.get', 'wake.schedule'],
    fields: [
      { key: 'enabled', label: 'Enabled', type: 'boolean' },
      { key: 'password', label: 'Password', type: 'password', visibleWhen: { key: 'enabled', equals: true } },
      { key: 'choice', label: 'Choice', type: 'select', options: ['a', 'b'] },
    ],
    pages: [{ id: 'settings', title: 'Settings', description: 'Plain text', fields: ['password', 'choice'] }],
    hooks: { before_turn: 'hook', after_turn: 'hook', before_model_call: 'hook', after_model_call: 'hook', before_compaction: 'hook', after_compaction: 'hook', on_scheduled_wake: 'hook', on_restore: 'hook' },
    prompts: { principles: 'prompt', identity: 'prompt', permissions: 'prompt', recall: 'prompt', observation: 'prompt' },
    identityMode: 'replace',
  });
  const copy = validatePackage(pkg);
  assert.deepEqual(copy, pkg);
  assert.notEqual(copy, pkg);
  assert.throws(() => validatePackage({ ...pkg, manifest: { ...pkg.manifest, capabilities: ['process.exec'] } }), /capability/);
  assert.deepEqual(validatePackage({ ...pkg, manifest: { ...pkg.manifest, hooks: { surprise: 'hook' } } }).manifest.hooks, { surprise: 'hook' });
  assert.throws(() => validatePackage({ ...pkg, manifest: { ...pkg.manifest, pages: [{ id: 'x', title: 'X', html: '<script>' }] } }), /Unknown page property/);
  assert.throws(() => validatePackage({ ...pkg, manifest: { ...pkg.manifest, fields: [{ key: 'x', label: 'X', type: 'text', visibleWhen: { key: 'missing', equals: true } }] } }), /unknown field/);
  assert.throws(() => validatePackage({ ...pkg, manifest: { ...pkg.manifest, tools: [{ ...pkg.manifest.tools![0], readOnly: true, mutatesWorkspace: true }] } }), /read-only/);
});

test('code execution has no host globals and returns bounded JSON values only', async () => {
  const sandbox = new PluginSandbox({ timeoutMs: 1000, maxResultBytes: 128 });
  assert.deepEqual(await sandbox.runCode('({ process: typeof process, require: typeof require, fetch: typeof fetch, document: typeof document, host: typeof nexusHost })'), {
    process: 'undefined', require: 'undefined', fetch: 'undefined', document: 'undefined', host: 'undefined',
  });
  assert.deepEqual(await sandbox.runCode('({value: [1, true, null, "中文"]})'), { value: [1, true, null, '中文'] });
  await assert.rejects(sandbox.runCode('"x".repeat(1000)'), /size limit/);
  assert.deepEqual(await sandbox.runCode('({value: undefined, array: [undefined]})'), { array: [null] });
  await assert.rejects(sandbox.runCode('undefined'), /JSON serializable/);
  await assert.rejects(sandbox.runCode('({fn: () => {}})'), /JSON serializable/);
  await assert.rejects(sandbox.runCode('Promise.resolve(1)'), /synchronous/);
  await assert.rejects(sandbox.runCode('import("anything")'), /synchronous|module/i);
});

test('interrupts CPU loops, memory exhaustion and pending host work', async () => {
  const sandbox = new PluginSandbox({ timeoutMs: 100, memoryLimitBytes: 4 * 1024 * 1024 });
  await assert.rejects(sandbox.runCode('while (true) {}'), /timed out/);
  await assert.rejects(sandbox.runCode('new Array(100000000).fill(0)'), /memory|allocation|timed out/i);
  const pkg = packageFor('globalThis.nexusPlugin = { async run(_input, host) { return await host["store.get"]({key:"x"}); } }', { capabilities: ['store.get'] });
  const controller = new AbortController();
  let finish: ((value: unknown) => void) | undefined;
  const promise = sandbox.invoke(pkg, 'run', null, { 'store.get': () => new Promise((resolve) => { finish = resolve; controller.abort(); }) }, controller.signal);
  await assert.rejects(promise, /aborted/);
  finish?.('late result');
  await new Promise((resolve) => setTimeout(resolve, 0));
  await assert.rejects(sandbox.invoke(pkg, 'run', null, { 'store.get': () => new Promise(() => {}) }), /timed out/);
  assert.equal(await sandbox.runCode('7'), 7);
});

test('limits guest CPU independently of asynchronous host wait and cancels host I/O', async () => {
  const sandbox = new PluginSandbox({ timeoutMs: 500, cpuTimeMs: 40 });
  await assert.rejects(sandbox.runCode('while (true) {}'), /CPU time limit/);
  const hostileError = packageFor('globalThis.nexusPlugin = { async run() { throw { toString() { while (true) {} } }; } }');
  await assert.rejects(sandbox.invoke(hostileError, 'run', null, {}), /CPU time limit/);
  const pkg = packageFor('globalThis.nexusPlugin = { async run(_, h) { return await h["store.get"]({key:"x"}); } }', { capabilities: ['store.get'] });
  const value = await sandbox.invoke(pkg, 'run', null, { 'store.get': async () => {
    await new Promise((resolve) => setTimeout(resolve, 70));
    return 'done';
  } });
  assert.equal(value, 'done');
  let cancelled = false;
  const short = new PluginSandbox({ timeoutMs: 50 });
  await assert.rejects(short.invoke(pkg, 'run', null, { 'store.get': (_input, signal) => new Promise((_resolve, reject) => {
    signal?.addEventListener('abort', () => { cancelled = true; reject(new Error('cancelled')); }, { once: true });
  }) }), /timed out/);
  assert.equal(cancelled, true);
});

test('waits for host calls started by a handler before returning', async () => {
  const sandbox = new PluginSandbox();
  const pkg = packageFor('globalThis.nexusPlugin = { run(_, h) { h["store.set"]({key:"x", value:1}); return "done"; } }', { capabilities: ['store.set'] });
  let written = false;
  const result = await sandbox.invoke(pkg, 'run', null, { 'store.set': async () => {
    await new Promise((resolve) => setTimeout(resolve, 15));
    written = true;
    return null;
  } });
  assert.equal(result, 'done');
  assert.equal(written, true);
  written = false;
  const failed = packageFor('globalThis.nexusPlugin = { run(_, h) { h["store.set"]({key:"x", value:1}); throw new Error("failed"); } }', { capabilities: ['store.set'] });
  await assert.rejects(sandbox.invoke(failed, 'run', null, { 'store.set': async () => {
    await new Promise((resolve) => setTimeout(resolve, 15));
    written = true;
    return null;
  } }), /failed/);
  assert.equal(written, true);
});

test('reports interrupted host effects as a timeout', async () => {
  const sandbox = new PluginSandbox({ timeoutMs: 60 });
  const pkg = packageFor('globalThis.nexusPlugin = { async run(_, h) { return await h["wake.request"]({reason:"check"}); } }', { capabilities: ['wake.request'] });
  let cancelled = false;
  await assert.rejects(sandbox.invoke(pkg, 'run', null, { 'wake.request': (_input, signal) => new Promise((_resolve, reject) => {
    signal?.addEventListener('abort', () => { cancelled = true; reject(new Error('cancelled')); }, { once: true });
  }) }), /timed out/);
  assert.equal(cancelled, true);
});

test('grants only declared capabilities supplied for the execution kind', async () => {
  const sandbox = new PluginSandbox();
  const pkg = packageFor(`globalThis.nexusPlugin = {
    async run(input, host) { return { keys: Object.keys(host), value: await host['store.get'](input), bridge: typeof globalThis.__nexusBridge }; },
    async prompt(_input, host) { return Object.keys(host); }
  };`, {
    capabilities: ['store.get', 'store.set', 'wake.request'],
    tools: [{ name: 'run', handler: 'run', description: 'Read', inputSchema: {}, readOnly: true, mutatesWorkspace: false }],
    prompts: { identity: 'prompt' },
  });
  let writes = 0;
  const host: PluginHost = {
    'store.get': async (input) => input,
    'store.set': async () => { writes++; return null; },
    'wake.request': async () => { writes++; return null; },
    'secret.get': async () => 'hidden',
  };
  const readOnlyHost: PluginHost = { 'store.get': host['store.get'], 'secret.get': host['secret.get'] };
  assert.deepEqual(await sandbox.invoke(pkg, 'run', { key: 'example' }, readOnlyHost), { keys: ['store.get'], value: { key: 'example' }, bridge: 'undefined' });
  assert.deepEqual(await sandbox.invoke(pkg, 'run', { key: 'example', optional: undefined }, readOnlyHost), { keys: ['store.get'], value: { key: 'example' }, bridge: 'undefined' });
  assert.deepEqual(await sandbox.invoke(pkg, 'prompt', null, readOnlyHost), ['store.get']);
  assert.equal(writes, 0);
  await assert.rejects(sandbox.invoke(pkg, 'undeclared', null, host), /not declared/);
  const broken = packageFor('globalThis.nexusPlugin = { async run(_input, host) { return host["secret.get"]({key:"x"}); } }');
  await assert.rejects(sandbox.invoke(broken, 'run', null, host), /not a function/);
  const shared = packageFor('globalThis.nexusPlugin = { async shared(_, h) { return Object.keys(h); } }', {
    capabilities: ['store.set'],
    tools: [{ name: 'shared', handler: 'shared', description: 'Read', inputSchema: {}, readOnly: true, mutatesWorkspace: false }],
    hooks: { after_turn: 'shared' },
  });
  assert.deepEqual(await sandbox.invoke(shared, 'shared', null, {}), []);
  assert.deepEqual(await sandbox.invoke(shared, 'shared', null, { 'store.set': host['store.set'] }), ['store.set']);
});

test('supports lifecycle, wake handlers, asynchronous JSON calls and errors', async () => {
  const sandbox = new PluginSandbox({ maxHostCalls: 2 });
  const pkg = packageFor(`globalThis.nexusPlugin = {
    async hook(input, host) { return { input, scheduled: await host['wake.schedule']({ at: 1893456000000, reason: 'check' }) }; },
    async wake(_input, host) { return await host['wake.request']({ reason: 'ready' }); },
    async run(_input, host) { return await host['store.get']({key:'x'}); }
  };`, {
    capabilities: ['wake.schedule', 'wake.request', 'store.get'],
    hooks: { before_turn: 'hook', after_turn: 'hook', before_model_call: 'hook', after_model_call: 'hook', before_compaction: 'hook', after_compaction: 'hook', on_scheduled_wake: 'wake', on_restore: 'hook' },
  });
  const calls: unknown[] = [];
  const host: PluginHost = { 'wake.schedule': async (value) => { calls.push(value); return { accepted: true }; } };
  for (const event of Object.keys(pkg.manifest.hooks!).filter((item) => item !== 'on_scheduled_wake')) {
    assert.deepEqual(await sandbox.invoke(pkg, 'hook', { event, source: { kind: 'wake' } }, host), { input: { event, source: { kind: 'wake' } }, scheduled: { accepted: true } });
  }
  assert.equal(calls.length, 7);
  assert.deepEqual(await sandbox.invoke(pkg, 'wake', { reason: 'scheduled' }, {
    'wake.request': async (value) => ({ received: value }),
  }), { received: { reason: 'ready' } });
  await assert.rejects(sandbox.invoke(pkg, 'run', null, { 'store.get': async () => { throw new Error('store failed'); } }), /store failed/);
  const many = packageFor('globalThis.nexusPlugin = { async run(_, h) { await h["store.get"]({}); await h["store.get"]({}); return h["store.get"]({}); } }', { capabilities: ['store.get'] });
  await assert.rejects(sandbox.invoke(many, 'run', null, { 'store.get': async () => null }), /call limit/);
});

test('web package searches and reads parsed HTML with pagination', async () => {
  const pkg = await sample('web', webManifest);
  validatePackage(pkg);
  const requests: Array<{ url: string; headers?: Record<string, string> }> = [];
  const host: PluginHost = {
    'secret.get': async () => 'private-key',
    'config.get': async () => 'en',
    'web.read': async (value) => {
      const request = value as { url: string; headers?: Record<string, string> };
      requests.push(request);
      if (request.url.includes('search.brave.com')) return { status: 200, body: JSON.stringify({ web: { results: [{ title: 'A', url: 'https://example.com', description: 'Found' }] } }) };
      return { status: 200, url: request.url, contentType: 'text/html', body: '<html><head><title>Hidden</title></head><body><h1>Hello &amp; goodbye</h1><script>secret()</script><p>Readable text.</p></body></html>' };
    },
  };
  const sandbox = new PluginSandbox();
  assert.deepEqual(await sandbox.invoke(pkg, 'search', { query: 'hello' }, host), [{ title: 'A', url: 'https://example.com', description: 'Found' }]);
  assert.equal(requests[0].headers?.['X-Subscription-Token'], 'private-key');
  assert.match(requests[0].url, /search_lang=en/);
  const first = await sandbox.invoke(pkg, 'read', { url: 'https://example.com', limit: 8 }, host) as { title: string; text: string; nextCursor: number };
  const second = await sandbox.invoke(pkg, 'read', { url: 'https://example.com', cursor: first.nextCursor }, host) as { text: string; nextCursor: null };
  assert.equal(first.text + second.text, '# Hello & goodbye\n\nReadable text.');
  assert.equal(first.title, 'Hidden');
  assert.equal(second.nextCursor, null);
  await assert.rejects(sandbox.invoke(pkg, 'read', { url: 'https://example.com' }, { 'web.read': async () => ({ status: 403, body: 'denied' }) }), /403.*denied/);
});

test('memory package persists experiences, checkpoints, identity and optional vector recall', async t => {
  const pkg = await memoryExample();
  if (!pkg) { t.skip('templates/plugin/examples/memory.ts excluded from release'); return; }
  validatePackage(pkg);
  const values = new Map<string, unknown>();
  const host: PluginHost = {
    'store.list': async (input) => {
      const { prefix, limit } = input as { prefix: string; limit: number };
      return [...values.entries()].filter(([key]) => key.startsWith(prefix)).sort(([a], [b]) => b.localeCompare(a)).slice(0, limit);
    },
    'store.set': async (input) => { const { key, value } = input as { key: string; value: unknown }; values.set(key, value); return null; },
    'config.get': async (input) => (input as { key: string }).key === 'use_embeddings' ? true : 'A remembered identity',
    'model.embed': async () => ({ vector: [1, 0] }),
  };
  const sandbox = new PluginSandbox();
  assert.equal(await sandbox.invoke(pkg, 'identity', null, host), 'A remembered identity');
  await sandbox.invoke(pkg, 'afterTurn', { runId: 'one', scope: 'main', workspace: '/workspace', messages: [{ role: 'user', content: 'My cat is called Dot.', source: { kind: 'owner' } }, { role: 'assistant', content: 'I will remember Dot.' }], source: { kind: 'owner' } }, host);
  await sandbox.invoke(pkg, 'afterCompaction', { summary: 'The owner has a cat named Dot.' }, host);
  const recall = await sandbox.invoke(pkg, 'recall', { text: 'Which pet?' }, host) as string;
  assert.match(recall, /My cat is called Dot/);
  assert.match(recall, /owner has a cat/);
  assert.equal(values.size, 2);
  assert.ok([...values.keys()].every((key) => /^event:\d{13}-/.test(key)));
  await Promise.all(Array.from({ length: 12 }, (_, index) => sandbox.invoke(pkg, 'afterTurn', {
    runId: `parallel-${index}`, messages: [{ role: 'user', text: `Concurrent event ${index}` }],
  }, host)));
  assert.equal(values.size, 14);
  const recorded = [...values.values()] as Array<{ context: { runId: string }; messages?: Array<{ content: string }> }>;
  assert.ok(recorded.some((entry) => entry.context.runId === 'parallel-11' && entry.messages?.[0].content === 'Concurrent event 11'));
  await assert.rejects(sandbox.invoke(pkg, 'afterTurn', { messages: [{ role: 'user', content: 'Persist before embedding' }] }, {
    ...host, 'model.embed': async () => { throw new Error('embedding unavailable'); },
  }), /embedding unavailable/);
  assert.equal(values.size, 15);
  assert.ok([...values.values()].some((value) => JSON.stringify(value).includes('Persist before embedding')));
  const noted = await sandbox.invoke(pkg, 'remember', {note: 'The garden has a maple.', context: {runId: 'one', scope: 'main', workspace: '/workspace'}}, host);
  assert.match(JSON.stringify(noted), /"saved":true/);
  assert.equal(values.size, 16);
  assert.match(String(await sandbox.invoke(pkg, 'recall', {text: 'maple'}, host)), /The garden has a maple/);
});
