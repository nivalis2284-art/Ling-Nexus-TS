import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { Nexus, type NexusOptions } from '../src/core/nexus.js';
import type { Snapshot } from '../src/core/types.js';
import { exportEntity, restoreEntity } from '../src/desktop/entity-backup.js';
import { SqliteStorage } from '../src/desktop/storage.js';
import { PluginSandbox, validatePackage, type PluginPackage } from '../src/plugins/index.js';
import { loadSamples } from '../src/plugins/samples.js';

const signal = new AbortController().signal;
const sample: PluginPackage = {
  manifest: {
    id: 'probe', name: 'Probe', version: '1', apiVersion: '2.1',
    capabilities: ['store.get'], optionalCapabilities: ['future.unknown', 'store.set', 'demo.write', 'demo.read'],
    hooks: {'demo:event': 'update'}, prompts: {'demo.section': 'section'},
    actions: [{name: 'show', handler: 'show', readOnly: true},
      {name: 'update', handler: 'update', readOnly: false, permissionTarget: {field: 'key'}}],
    slots: {'test.strategy': 'strategy'},
    middleware: [{name: 'future.chain', handler: 'chain', priority: 1}],
    fields: [{key: 'token', type: 'password', label: 'Token'}],
    extensions: {'third.party': {enabled: true}}, future: [1, 2],
  },
  source: `globalThis.nexusPlugin = {
    show: async (args, host) => [Object.keys(host), await host['demo.read'](args.value), args.context.scope],
    update: (args, host) => host['store.set'](args),
    section: (_, host) => Object.keys(host).join(','),
    strategy: (input, host) => {
      if (input === 'error') throw new Error('broken');
      if (input === 'bad') return false;
      return 'custom:' + Object.keys(host).join(',');
    }
  }`,
};

const directory = () => mkdtemp(join(tmpdir(), 'nexus-extension-'));

async function setup(t: TestContext, options: Partial<NexusOptions> = {}) {
  const root = await directory();
  const file = join(root, 'entity.sqlite');
  const store = new SqliteStorage(file);
  const shared = new SqliteStorage(join(root, 'shared.sqlite'));
  const secrets = new SqliteStorage(join(root, 'secrets.sqlite'));
  const nexus = new Nexus({platform: 'android', store, shared, secrets, ...options});
  t.after(async () => {
    await nexus.close();
    store.close(); shared.close(); secrets.close();
    await rm(root, {recursive: true, force: true});
  });
  await nexus.start();
  const channel = nexus.channel();
  const {extensions} = nexus;
  return {file, store, shared, secrets, nexus, extensions, channel};
}

test('manifest preserves future fields and validates known flags, references and required capabilities', async () => {
  assert.deepEqual(validatePackage(sample), sample);
  const changed = (options: object) => ({...sample, manifest: {...sample.manifest, ...options}});
  for (const invalid of [
    {capabilities: ['missing']}, {optionalCapabilities: [null]}, {apiVersion: {}}, {extensions: []},
    {hooks: {'abc:event': 'not a handler'}}, {slots: {test: 2}}, {middleware: [{name: 'm', handler: 'm', priority: 'first'}]},
    {actions: [{name: 'run', handler: 'run', readOnly: 'yes'}]},
    {actions: [{name: 'run', handler: 'run', readOnly: false, mutatesWorkspace: true}]},
    {actions: [sample.manifest.actions![0], sample.manifest.actions![0]]},
    {tools: [{name: 'x', handler: 'x', description: 'test', inputSchema: {}, readOnly: true, mutatesWorkspace: false, pagedResult: 'true'}]},
    {actions: [{name: 'run', handler: 'run', readOnly: true, permissionTarget: {field: 1}}]},
  ]) assert.throws(() => validatePackage(changed(invalid)));
  const dynamic = changed({capabilities: ['third.echo'], actions: [{name: 'test', handler: 'test', readOnly: true}]});
  dynamic.source = `globalThis.nexusPlugin = { test: (x, h) => h['third.echo']([x, Object.keys(h)]) }`;
  assert.deepEqual(await new PluginSandbox().invoke(dynamic, 'test', 2,
    {'third.echo': async input => input, 'third.hidden': async () => 1}), [2, ['third.echo']]);
});

test('dynamic grants, namespaced hooks, prompt assembly and plugin.action obey owner rules', async t => {
  const {extensions, channel, store} = await setup(t);
  const {registry} = extensions;
  const pack = {...sample, manifest: {...sample.manifest, capabilities: ['store.get', 'demo.read']}};
  await assert.rejects(channel.call('plugin.install', {package: pack}), /Unknown capability/);
  registry.registerCapability('demo.read', {readOnly: true, prompt: true, invoke: async (value, signal, id) => {
    signal.throwIfAborted();
    return [id, value];
  }});
  registry.registerCapability('demo.write', {readOnly: false, prompt: true, invoke: async () => null});
  assert.throws(() => registry.registerHook('before_turn'), /已.*注册/);
  await channel.call('plugin.install', {package: pack});
  const event = {key: 'event', value: 42};
  await extensions.hook('demo:event', event);
  assert.equal(await store.get('plugindata:probe:event'), null);
  assert.deepEqual(await extensions.prompt('demo.section', {}, signal), []);
  registry.registerHook('demo:event');
  registry.registerPrompt('demo.section', 'static');
  await extensions.hook('demo:event', event);
  assert.equal(await store.get('plugindata:probe:event'), '42');
  const context = await channel.call<{static: string[]}>('context.preview', {runId: 'main'});
  assert(context.static.includes('store.get,demo.read'));
  const action = (action: string, args = {}) => channel.call('plugin.action', {id: 'probe', action, args});
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(channel.call('plugin.action', {id: 'probe', action: 'show'}, controller.signal), /abort/i);
  assert.deepEqual(await action('show', {value: 7, context: {scope: 'child'}}), [['store.get', 'demo.read'], ['probe', 7], 'main']);
  await assert.rejects(action('strategy'), /未声明/);
  await assert.rejects(action('update', event), /授权/);
  await channel.call('settings.save', {mode: 'allow', permissionRules: [
    {tool: 'plugin:probe:update', pattern: 'locked', action: 'deny'},
    {tool: 'plugin:probe:show', pattern: '*', action: 'deny'},
  ]});
  await assert.rejects(action('show'), /拒绝/);
  await assert.rejects(action('update', {key: 'locked', value: 4}), /拒绝/);
  assert.equal(await store.get('plugindata:probe:locked'), null);
  await action('update', {key: 'free', value: 4});
  assert.equal(await store.get('plugindata:probe:free'), '4');
  await channel.call('plugin.enable', {id: 'probe', enabled: false});
  await assert.rejects(action('update'), /启用/);
});

const slot = {default: async () => 'builtin', validate: (value: unknown) => typeof value === 'string'};
test('slot binding is exclusive, falls back visibly on failure and clears on disable, removal and upgrade', async t => {
  const {extensions, channel, store} = await setup(t);
  const name = 'test.strategy';
  extensions.registry.registerSlot(name, slot);
  const run = (value = '') => extensions.runSlot(name, value, signal);
  await channel.call('plugin.install', {package: sample});
  assert.equal(await run(), 'builtin');
  await extensions.bindSlot(name, 'probe');
  assert.equal(await run(), 'custom:store.get');
  await channel.call('plugin.install', {package: {...sample, manifest: {...sample.manifest, id: 'alternate'},
    source: 'globalThis.nexusPlugin = {strategy: () => "alternate"}'}});
  assert.equal(await run(), 'custom:store.get');
  await extensions.bindSlot(name, 'alternate');
  assert.equal(await run(), 'alternate');
  await extensions.bindSlot(name, 'probe');
  assert.equal(await run('bad'), 'builtin');
  assert.equal(await run('error'), 'builtin');
  assert.equal((await channel.call<Snapshot>('snapshot')).notifications.filter(note => note.text.includes(name)).length, 2);
  await assert.rejects(extensions.runSlot(name, {}, AbortSignal.abort()), /abort/i);
  await channel.call('plugin.enable', {id: 'probe', enabled: false});
  assert.equal(await run(), 'builtin');
  await assert.rejects(extensions.bindSlot(name, 'probe'), /未启用/);
  await channel.call('plugin.enable', {id: 'probe', enabled: true});
  assert.equal(await run(), 'builtin');
  await extensions.bindSlot(name, 'probe');
  await channel.call('plugin.install', {package: {...sample, manifest: {...sample.manifest, slots: {}}}});
  assert.equal(await run(), 'builtin');
  assert.deepEqual(await store.list('extensions:'), []);
  await channel.call('plugin.install', {package: sample});
  await extensions.bindSlot(name, 'probe');
  await channel.call('plugin.uninstall', {id: 'probe', removeData: false});
  assert.equal(await run(), 'builtin');
  assert.deepEqual(await store.list('extensions:'), []);
});

test('ordinary JSONL restore preserves current credentials alongside the saved slot binding', async t => {
  const {file, store, shared, secrets, nexus, channel, extensions} = await setup(t);
  const name = 'test.strategy';
  extensions.registry.registerSlot(name, slot);
  await channel.call('plugin.install', {package: sample});
  const configure = (token: string) => channel.call('plugin.configure', {id: 'probe', secrets: {token}});
  await configure('old-secret');
  await extensions.bindSlot(name, 'probe');
  assert.equal((await store.list('plugin:')).length, 1);
  assert.equal((await store.list('plugin-secret:')).length, 1);
  const data = await exportEntity(store, shared, secrets, false);
  assert(!data.includes('old-secret'));
  assert(data.includes('extensions:slot:'));
  await configure('new-secret');
  await extensions.bindSlot(name, null);
  await nexus.close();
  await restoreEntity(file, '', '', {data});
  const restored = new Nexus({platform: 'desktop', store, shared, secrets});
  restored.extensions.registry.registerSlot(name, slot);
  await restored.start();
  try {
    assert.equal(restored.extensions.views().length, 1);
    assert.equal(await restored.extensions.secret('probe', 'token'), 'new-secret');
    assert.equal(await restored.extensions.runSlot(name, {}, signal), 'custom:store.get');
  } finally { await restored.close(); }
});

test('build discovers new sample IDs from exports and both platforms read the same catalog', async t => {
  const root = await directory();
  t.after(() => rm(root, {recursive: true, force: true}));
  const output = join(root, 'dist');
  const {buildSamples} = await import(new URL('../samples/build.mjs', import.meta.url).href);
  await writeFile(join(root, 'entry.ts'), "export const manifest = {id:'fourth.sample',name:'Extra',version:'1'}, handlers = {};");
  await writeFile(join(root, 'helper.ts'), "export const value = 1;");
  await buildSamples(root, output);
  await writeFile(join(output, 'obsolete.json'), '{}');
  await writeFile(join(output, 'keep.txt'), 'keep');
  await buildSamples(root, output);
  await assert.rejects(readFile(join(output, 'obsolete.json')), {code: 'ENOENT'});
  assert.equal(await readFile(join(output, 'keep.txt'), 'utf8'), 'keep');
  const read = async (file: string) => JSON.parse(await readFile(join(output, file), 'utf8'));
  assert.deepEqual(await read('_samples.json'), ['fourth.sample']);
  assert.equal(validatePackage((await loadSamples(read))[0]).manifest.id, 'fourth.sample');
  await assert.rejects(loadSamples(async () => ['../wrong']), /清单无效/);
  const desktop = await readFile('dist/plugins/_samples.json');
  assert.deepEqual(JSON.parse(desktop.toString()), ['followup', 'web']);
  assert.deepEqual(await readFile('dist/android/plugins/_samples.json'), desktop);
  for (const id of JSON.parse(desktop.toString())) {
    assert.deepEqual(await readFile(`dist/plugins/${id}.json`), await readFile(`dist/android/plugins/${id}.json`));
  }
});

test('slot channel persists the selected candidate and filters disabled and desktop-only providers', async t => {
  const pack = validatePackage({
    manifest: {id: 'compactor', name: '交接摘要', version: '1.0.0', apiVersion: 2, slots: {'context.compactor': 'compact'}},
    source: 'globalThis.nexusPlugin = { compact() { return null; } };',
  });
  const {store, shared, secrets, channel, nexus} = await setup(t, {samples: [pack]});
  const name = 'context.compactor';
  const slots = () => channel.call<NonNullable<Snapshot['slots']>>('slot.list');
  assert.deepEqual((await slots())[0].candidates, []);
  await channel.call('plugin.install', {sampleId: pack.manifest.id});
  await channel.call('plugin.install', {package: {...pack, manifest: {...pack.manifest, id: 'other', desktopOnly: true}}});
  await assert.rejects(channel.call('slot.bind', {name, pluginId: 'other'}), /未启用/);
  assert.deepEqual((await slots())[0].candidates.map(candidate => candidate.id), ['compactor']);
  const events: string[] = [];
  const unsubscribe = channel.subscribe(event => events.push(event.type));
  events.length = 0;
  await channel.call('slot.bind', {name, pluginId: 'compactor'});
  unsubscribe();
  assert(events.includes('state'));
  assert.deepEqual((await channel.call<Snapshot>('snapshot')).slots, await slots());
  await nexus.close();
  const reopened = new Nexus({platform: 'android', store, shared, secrets});
  await reopened.start();
  try {
    const next = reopened.channel();
    const current = async () => (await next.call<Snapshot>('snapshot')).slots![0];
    assert.equal((await current()).pluginId, 'compactor');
    await next.call('slot.bind', {name, pluginId: null});
    assert.equal((await current()).pluginId, null);
    await next.call('slot.bind', {name, pluginId: 'compactor'});
    await next.call('plugin.install', {package: {...pack, manifest: {...pack.manifest, desktopOnly: true}}});
    assert.equal(await store.get('extensions:slot:' + name), null);
    await next.call('plugin.install', {package: pack});
    assert.equal((await current()).pluginId, null);
    await next.call('slot.bind', {name, pluginId: 'compactor'});
    await next.call('plugin.enable', {id: 'compactor', enabled: false});
    assert.deepEqual((await current()).candidates, []);
    assert.equal((await current()).pluginId, null);
  } finally { await reopened.close(); }
});

test('plugin batch, text and vector indexes are atomic, isolated, disposable and rebuilt from JSONL', async t => {
  const {file, store, shared, secrets, nexus, channel} = await setup(t);
  await channel.call('settings.save', {mode: 'allow'});
  for (const id of ['index','index.extra']) await channel.call('plugin.install', {package: {
    manifest: {id, name: id, version: '1', capabilities: ['store.batch','store.set','store.search','vector.upsert','vector.search','vector.delete'],
      actions: [{name: 'run', handler: 'run', readOnly: false}]},
    source: 'globalThis.nexusPlugin={run:({method,input},h)=>h[method](input)}',
  }});
  const run = (method: string, input: unknown, id = 'index', client = channel) =>
    client.call('plugin.action', {id, action: 'run', args: {method, input}});
  const search = {query: '蓝色', keysOnly: true};
  const nearest = {vector: [1,0]};
  const document = {text: '蓝色纸张', vector: [1,0]};
  const write = {key: 'doc:1', value: document};
  assert.deepEqual(await run('store.batch', {writes: [write, {key: 'b', value: 'blue'}], keys: ['b','doc:1','c']}),
    {applied: true, values: ['blue', document, null]});
  assert.deepEqual(await run('store.batch', {writes: [{key: 'b', value: 2}, {...write, expected: false}]}),
    {applied: false, values: []});
  await assert.rejects(run('store.batch', {writes: [{key: 'b', value: 2}, {key: ''}]}));
  assert.equal(await store.get('plugindata:index:b'), '"blue"');
  await run('store.batch', {writes: [{key: 'large', value: '字'.repeat(190000)}]});
  await assert.rejects(run('store.batch', {writes: [{key: 'b', value: 'must not commit'}], keys: ['large','large']}), /size limit/);
  assert.equal(await store.get('plugindata:index:b'), '"blue"');
  await run('store.set', {key: 'large'});
  const races = await Promise.all([1,2].map(value => run('store.batch', {writes: [{key: 'b', value, expected: 'blue'}]})));
  assert.equal(races.filter(result => (result as {applied: boolean}).applied).length, 1);
  assert.deepEqual(await run('store.search', {prefix: 'doc:', keysOnly: true}), [{key: 'doc:1', score: 0}]);
  assert.deepEqual(await run('store.search', search), [{key: 'doc:1', score: 1}]);
  assert.deepEqual(await run('store.search', {...search, prefix: 'b'}), []);
  assert.deepEqual(await run('store.search', search, 'index.extra'), []);
  assert.deepEqual(await run('vector.search', {...nearest, source: 'store', keysOnly: true}), [{key: 'doc:1', score: 1}]);
  await assert.rejects(run('vector.upsert', {key: 'zero', vector: [0,0]}), /向量/);
  await run('vector.upsert', {key: 'north', vector: [0,1]});
  await run('vector.upsert', {key: 'east', vector: [4,0]});
  await run('vector.upsert', {key: 'other', vector: [1,0,0]});
  const expected = [{key: 'east', score: 1}, {key: 'north', score: 0}];
  assert.deepEqual(await run('vector.search', nearest), expected);
  assert.deepEqual(await run('vector.search', nearest, 'index.extra'), []);
  const data = await exportEntity(store, shared, secrets, false);
  assert(data.includes('extensions:vector:index:east'));
  assert.equal((await store.list('plugin:')).length, 2);
  await run('store.set', {key: 'doc:1', value: {text: 'green'}});
  await run('vector.delete', {key: 'east'});
  assert.deepEqual(await run('store.search', search), []);
  assert.deepEqual(await run('vector.search', nearest), expected.slice(1));
  await nexus.close();
  await restoreEntity(file, '', '', {data});
  const restored = new Nexus({platform: 'desktop', store, shared, secrets});
  await restored.start();
  try {
    const client = restored.channel();
    assert.deepEqual(await run('store.search', search, 'index', client), [{key: 'doc:1', score: 1}]);
    assert.deepEqual(await run('vector.search', nearest, 'index', client), expected);
    await client.call('plugin.uninstall', {id: 'index', removeData: true});
    assert.deepEqual(await store.list('extensions:vector:index:'), []);
    assert.deepEqual(await store.list('plugindata:index:'), []);
    assert.equal((await store.list('plugin:')).length, 1);
  } finally { await restored.close(); }
});
