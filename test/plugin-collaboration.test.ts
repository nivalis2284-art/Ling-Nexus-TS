import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import test from 'node:test';
import { build } from 'esbuild';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Extensions } from '../src/core/extensions.js';
import type { Channel } from '../src/core/types.js';
import { SqliteStorage } from '../src/desktop/storage.js';
import { PluginSandbox, validatePackage } from '../src/plugins/index.js';
import { setup, until } from './loop-fixture.js';

const signal = new AbortController().signal;
const install = (channel: Channel, id: string, manifest: Record<string, unknown>, handlers: string) =>
  channel.call('plugin.install', {package: {manifest: {id, name: id, version: '1', ...manifest},
    source: 'globalThis.nexusPlugin = {' + handlers + '}'}});

test('memory retrieves old Chinese and vector records beyond the QuickJS host-call ceiling and reuses the index', async t => {
  const entry = 'templates/plugin/examples/memory.ts';
  if (!existsSync(entry)) { t.skip('templates/plugin/examples/memory.ts excluded from release'); return; }
  const root = await mkdtemp(join(tmpdir(), 'nexus-memory-index-'));
  const store = new SqliteStorage(join(root, 'store.db'));
  t.after(async () => {store.close(); await rm(root, {recursive: true, force: true});});
  const [mod, guest] = await Promise.all([
    build({entryPoints: [entry], bundle: true, platform: 'browser', target: 'es2022', write: false, format: 'esm', logLevel: 'silent'}),
    build({entryPoints: [entry], bundle: true, platform: 'browser', target: 'es2022', write: false, format: 'iife', globalName: 'NexusSample', logLevel: 'silent'}),
  ]);
  const {manifest} = await import(`data:text/javascript;base64,${Buffer.from(mod.outputFiles[0].contents).toString('base64')}`);
  const pack = validatePackage({manifest, source: `${guest.outputFiles[0].text}\nglobalThis.nexusPlugin = NexusSample.handlers;`});
  const extensions = new Extensions('android', store, store, {
    embed: async () => [1,0], schedule: async () => null, wake: async () => null,
  });
  await extensions.load([pack]);
  await extensions.install({sampleId: 'memory'}, []);
  const old = {kind: 'turn', at: 1, vector: null, messages: [{role: 'user', content: '孔雀蓝陶瓷订单'}]};
  const note = {kind: 'note', at: 2, vector: [1,0], summary: '乌龙茶偏好'};
  const rows: [string, string][] = Array.from({length: 16100}, (_, i) => [
    'plugindata:memory:event:' + String(i + 3).padStart(6,'0'),
    JSON.stringify({kind: 'checkpoint', summary: '日志' + i, at: i + 3, vector: [0,1]}),
  ]);
  await store.set([...rows, ['plugindata:memory:event:000001', JSON.stringify(old)], ['plugindata:memory:note:000002', JSON.stringify(note)]]);
  let pages = 0;
  const list = store.list.bind(store);
  store.list = async (...args) => { pages++; return list(...args); };
  const recall = async (text: string) => (await extensions.prompt('recall', {text}, signal)).map(block => block.text).join('');
  assert.match(await recall('孔雀蓝'), /陶瓷订单/);
  assert(pages > 1 && pages < 150);
  pages = 0;
  await extensions.configure('memory', {use_embeddings: true}, {});
  assert.match(await recall('饮品'), /乌龙茶偏好/);
  const library = await extensions.pageRecords('memory','library','list',{offset:16100},'/',signal) as
    {total: number; records: {excerpt: string}[]};
  assert.equal(library.total,16102);
  assert.match(library.records[1].excerpt,/孔雀蓝/);
  assert.equal(pages, 0);
  assert.equal(await store.get('plugindata:memory:event:000001'), JSON.stringify(old));
  const fallback = await new PluginSandbox().invoke(pack, 'recall', {text: '陶瓷'}, {
    'store.list': async args => (args as {prefix: string}).prefix === 'event:' ? [['event:000001', old]] : [],
  });
  assert.match(String(fallback), /孔雀蓝/);
});

test('installation and version migrations run once, target only their owner and defer disabled upgrades', async t => {
  const {nexus, channel, config} = await setup();
  t.after(() => nexus.close());
  const add = (version: string) => install(channel, 'schema', {version, capabilities: ['store.batch','store.get','wake.request','net.fetch'],
    hooks: {on_install: 'migrate', on_upgrade: 'migrate'}}, `
    async migrate(input,h){
      if(h['wake.request'] || h['net.fetch']) throw Error('unexpected grants');
      const log = await h['store.get']({key:'log'}) || [];
      return h['store.batch']({writes:[{key:'log',value:[...log,[input.previousVersion,input.version]]}]});
    }`);
  await add('1');
  await add('1');
  await install(channel,'other',{},'');
  await add('2');
  const log = async () => JSON.parse((await config.store.get('plugindata:schema:log'))!);
  assert.deepEqual(await log(), [[null,'1'],['1','2']]);
  await channel.call('plugin.enable', {id:'schema',enabled:false});
  await add('3');
  await add('4');
  assert.equal((await log()).length, 2);
  await channel.call('plugin.enable', {id:'schema',enabled:true});
  assert.deepEqual(await log(), [[null,'1'],['1','2'],['2','4']]);
});

const sender = {capabilities: ['events.emit','services.call'], services: {loop: 'loop'},
  actions: [{name:'run',handler:'run',readOnly:false}]};
const send = (channel: Channel, data: unknown) => channel.call('plugin.action', {id:'sender',action:'run',args:data});
const sendCode = `
  run: ({method, input}, h) => h[method](input),
  loop: () => 'should not be reached'
`;
const event = {method:'events.emit',input:{name:'changed',source:'impostor',data:42}};
const service = {method:'services.call',input:{pluginId:'receiver',name:'lookup',data:'test',caller:'impostor'}};

test('manifest subscriptions and services are source-bound, reject cycles and disappear on disable, upgrade and uninstall', async t => {
  const {channel,nexus,config} = await setup();
  t.after(() => nexus.close());
  await channel.call('settings.save', {mode:'allow'});
  await install(channel, 'sender', sender, sendCode);
  const receiver = () => install(channel, 'receiver', {
    capabilities:['store.set','services.call'], subscriptions:{'sender:changed':'onEvent'},
    services:{lookup:'lookup',loop:'loop'},
  }, `
    onEvent:(input,h)=>h['store.set']({key:'received',value:input}),
    lookup:input=>input,
    loop:(input,h)=>h['services.call']({pluginId:'sender',name:'loop'})
  `);
  await receiver();
  await install(channel, 'other', {subscriptions:{'impostor:changed':'bad'}}, "bad:()=>{throw Error('wrong topic')}");
  assert.deepEqual(await send(channel,event), {delivered:1});
  assert.deepEqual(JSON.parse((await config.store.get('plugindata:receiver:received'))!), {source:'sender',name:'changed',data:42});
  assert.deepEqual(await send(channel,service), {caller:'sender',name:'lookup',data:'test'});
  await assert.rejects(send(channel,{...service,input:{...service.input,name:'loop'}}), /循环/);
  await assert.rejects(send(channel,{...event,input:{name:'impostor:changed'}}), /事件名/);
  await channel.call('plugin.enable', {id:'receiver',enabled:false});
  assert.deepEqual(await send(channel,event), {delivered:0});
  await assert.rejects(send(channel,service), /不可用/);
  await channel.call('plugin.enable', {id:'receiver',enabled:true});
  assert.deepEqual(await send(channel,event), {delivered:1});
  await install(channel, 'receiver', {version:'2'}, '');
  assert.deepEqual(await send(channel,event), {delivered:0});
  await assert.rejects(send(channel,service), /不可用/);
  await receiver();
  await channel.call('plugin.uninstall', {id:'receiver', removeData:true});
  assert.deepEqual(await send(channel,event), {delivered:0});
  await assert.rejects(send(channel,service), /找不到/);
  assert.equal(await config.store.get('plugindata:receiver:received'), null);
});

test('reinstall revokes a running provider and prevents stale service writes', async t => {
  const {channel,nexus,config} = await setup();
  t.after(() => nexus.close());
  await channel.call('settings.save', {mode:'allow'});
  let pending: AbortSignal | undefined;
  nexus.extensions.registry.registerCapability('test.wait', {readOnly:true,invoke:async (_, signal) => {
    pending = signal;
    return new Promise(resolve => signal.addEventListener('abort', () => resolve(null), {once:true}));
  }});
  await install(channel,'sender',sender,sendCode);
  await install(channel,'receiver',{services:{lookup:'slow'},capabilities:['test.wait','store.set']},
    "async slow(_,h){await h['test.wait'](null);return h['store.set']({key:'stale',value:true})}");
  const done = assert.rejects(send(channel,service), /停用|版本/);
  const request = await until(async () => pending, 'in-flight service');
  await install(channel,'receiver',{services:{lookup:'current'}}, "current:()=>42");
  await done;
  assert(request.aborted);
  assert.equal(await send(channel,service),42);
  assert.equal(await config.store.get('plugindata:receiver:stale'),null);
});

test('preview forces local access even on readOnly pipelines and prompts cannot delegate writes', async t => {
  const {channel,nexus} = await setup({readWeb: async () => {throw Error('unexpected network');}});
  t.after(() => nexus.close());
  const ext = nexus.extensions;
  ext.registry.registerMiddleware('demo.preview','readOnly');
  ext.registry.registerCapability('test.noPreview',{readOnly:true,local:true,preview:false,invoke:async () => null});
  await install(channel,'caps',{capabilities:['store.set','store.batch','store.search','vector.upsert','vector.delete','vector.search',
    'events.emit','services.call','model.generate','model.embed','secret.get','web.read','net.fetch','test.noPreview'],
    middleware:[{name:'demo.preview',handler:'keys'}],prompts:{identity:'prompt'}},
    "keys:(_,h)=>Object.keys(h),prompt:(_,h)=>Object.keys(h).join(',')");
  const granted = await ext.pipe('demo.preview', [] as string[],signal,'main',(_,result)=> result as string[],undefined,true);
  assert.deepEqual(granted,['store.search','vector.search']);
  assert.equal((await ext.prompt('identity',{},signal))[0].text, 'store.search,vector.search,model.embed');
});
