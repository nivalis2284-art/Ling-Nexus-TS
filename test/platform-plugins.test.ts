import assert from 'node:assert/strict';
import {existsSync} from 'node:fs';
import {readFile} from 'node:fs/promises';
import {execFileSync} from 'node:child_process';
import test from 'node:test';
import {strToU8, zipSync} from 'fflate';
import {Nexus} from '../src/core/nexus.js';
import {answer, desktop, Memory, profile, setup, state} from './loop-fixture.js';
import type {Channel, Snapshot} from '../src/core/types.js';
import {McpSettings} from '../src/desktop/mcp-settings.js';
import type {DesktopTools} from '../src/desktop/tools/index.js';
import {unpackPlugin} from '../src/plugins/archive.js';
import {validatePackage} from '../src/plugins/index.js';
import {ModelGateway} from '../src/model/index.js';

const manifest = {id: 'demo', name: 'Demo', version: '1'};
const source = 'globalThis.nexusPlugin={}';
async function bind(channel: Channel, name: string, fn: string, extra = {}) {
  await channel.call('plugin.install', {package: {
    manifest: {...manifest, capabilities: ['secret.get','store.set','net.fetch','model.generate'], slots: {[name]: 'run'}, ...extra},
    source: 'globalThis.nexusPlugin={run:' + fn + '}',
  }});
  await channel.call('slot.bind', {name, pluginId: 'demo'});
}

test('model.protocol runs the selected codec in isolation and falls back once at the configured endpoint', async t => {
  const requests: {url: string; body: string; auth: string | null}[] = [];
  const {channel,nexus} = await setup({fetcher: async (url, init) => {
    requests.push({url: String(url), body: String(init?.body), auth: new Headers(init?.headers).get('authorization')});
    return requests.length === 1 ? Response.json({result: 'custom', echo: 'Bearer hidden-key', other: 'private-token'})
      : answer('builtin');
  }});
  t.after(() => nexus.close());
  const custom = {...profile, protocol: 'plugin:demo', baseUrl: 'https://model.example.test/rpc?token=private-token'};
  await assert.rejects(channel.call('model.save', {profile: custom}), /协议/);
  await bind(channel,'model.protocol',`(x,h) => {
    if (Object.keys(h).length || JSON.stringify(x).includes('hidden-key') || JSON.stringify(x).includes('private-token') || x.baseUrl)
      throw Error('leak');
    return x.phase === 'encode' ? {body:{prompt:x.messages.at(-1).text}} : {text:'decoded '+x.data.result,usage:{input:7}};
  }`);
  await channel.call('model.save', {profile: custom, apiKey: 'hidden-key'});
  await channel.call('input', {text:'encode'});
  const run = await state(channel,'main','idle');
  assert.match(JSON.stringify(run.history), /decoded custom/);
  assert.equal(requests[0].auth,'Bearer hidden-key');
  assert.equal(requests[0].url,custom.baseUrl);
  assert.match(requests[0].body,/encode/);
  assert.doesNotMatch(requests[0].body,/hidden-key|private-token|baseUrl/);
  for (const handler of ['()=>({url:"https://other.invalid",body:{}})', 'x=>x.phase==="encode"?{body:{ok:1}}:{calls:[{}]}']) {
    await bind(channel, 'model.protocol', handler);
    await channel.call('input',{text:'again'});
    assert.match(JSON.stringify((await state(channel,'main','idle')).history), /builtin/);
  }
  assert.equal(requests.length,3);
  assert(requests.every(req => req.url === custom.baseUrl));
  assert.equal((await channel.call<Snapshot>('snapshot')).notifications.filter(n => n.text.includes('model.protocol')).length,2);
});

test('gateway registered protocols never receive credentials or raw errors', async () => {
  const gateway = new ModelGateway(async () => new Response('key-fixture', {status:400}));
  const remove = gateway.protocols.register('plugin:test', async input => {
    assert.doesNotMatch(JSON.stringify(input),/key-fixture|username|password/);
    return {body:{model:'demo'}};
  });
  assert.equal(gateway.protocols.names().length,4);
  await assert.rejects(gateway.generate({...profile,protocol:'plugin:test',baseUrl:'https://username:password@example.test/rpc'},
    'key-fixture',{messages:[{role:'user',text:'key-fixture'}],system:{static:[],dynamic:[]},tools:[]}), /HTTP 400.*REDACTED/);
  remove();
  assert.equal(gateway.protocols.names().length,3);
});

test('attachment.decoder matches MIME or suffix, bounds input, falls back on errors and propagates cancellation', async t => {
  const {channel,nexus} = await setup();
  t.after(() => nexus.close());
  const file = {id:'id',name:'x.DEMO',mediaType:'text/plain',size:3,data:btoa('old')};
  const decode = (changes = {}, signal = new AbortController().signal) =>
    nexus.extensions.runSlot('attachment.decoder',{...file,...changes},signal);
  await bind(channel, 'attachment.decoder', `(x,h)=>{
    if(Object.keys(h).length || x.id || x.name==='broken.demo') throw Error('bad');
    return 'decoded '+x.data;
  }`, {attachmentTypes:['.demo','application/x-demo']});
  assert.equal(await decode(), 'decoded b2xk');
  assert.equal(await decode({name:'x',mediaType:'application/x-demo; charset=utf-8'}),'decoded b2xk');
  assert.equal(await decode({name:'x.txt'}),'old');
  assert.equal(await decode({name:'broken.demo'}),'old');
  assert.equal(await decode({size:512*1024+1}),'old');
  await assert.rejects(decode({},AbortSignal.abort()), /abort/i);
  await channel.call('plugin.enable',{id:'demo',enabled:false});
  assert.equal(await decode(),'old');
});

test('channel.adapter authenticates before transformation, limits dispatch and revokes callbacks', async t => {
  const {channel,nexus} = await setup();
  t.after(() => nexus.close());
  await bind(channel,'channel.adapter',`(x,h)=>x.id+' '+x.text+Object.keys(h).join()`);
  let receive!: (envelope: unknown) => Promise<void>;
  let stopped = 0, events = 0;
  const adapter = {id:'bridge', authenticate:async (envelope: unknown) => envelope === 'signed' ? {text:'verified'} : null,
    event(){events++;}, start(fn: typeof receive){receive=fn;}, stop(){stopped++;}};
  const dispose = await nexus.adapters.register(adapter);
  await assert.rejects(nexus.adapters.register(adapter),/重复/);
  await assert.rejects(receive({action:'provider.secret'}),/身份验证/);
  assert.equal(events,0);
  await receive('signed');
  const history = JSON.stringify((await state(channel,'main','idle')).history);
  assert.match(history,/bridge verified/);
  assert.match(history,/adapter:bridge/);
  assert(events > 0);
  await assert.rejects(receive('invalid'), /身份验证/);
  const before = events;
  await channel.call('notifications.clear');
  assert.equal(events,before,'prior authentication must not outlive a rejected envelope');
  await dispose();
  await assert.rejects(receive('signed'),/abort/i);
  assert.deepEqual(nexus.adapters.ids(),[]);
  await nexus.adapters.register(adapter);
  await nexus.close();
  assert.equal(stopped,2);
  await assert.rejects(nexus.adapters.register(adapter), /关闭/);
});

test('desktop imports only a reviewed MCP template without overwriting existing servers', async t => {
  let connections = 0;
  const settings = new McpSettings({mcpStatus:()=>({}),refreshMcp:async()=>{connections++;}} as unknown as DesktopTools,new Memory(),new Memory());
  await settings.start();
  const {channel,nexus} = await setup({platform:'desktop',desktop:{...desktop(),call:(action,input)=>settings.call(action,input)}});
  t.after(() => nexus.close());
  const server = {id:'pair',transport:'stdio',command:'tool',args:['--local']};
  const controller = new AbortController();
  const pack = {manifest:{...manifest,mcpTemplates:[server]},source};
  assert.throws(()=>validatePackage({...pack,manifest:{...manifest,mcpTemplates:[{...server,env:{KEY:'bad'}}]}}));
  await channel.call('plugin.install',{package:pack});
  const input = {pluginId:'demo',id:'pair',reviewed:JSON.stringify(server)};
  await assert.rejects(channel.call('mcp.import',input),/确认/);
  await assert.rejects(channel.call('mcp.import',{...input,confirmed:true,reviewed:'stale'}),/审阅/);
  const confirmed = {...input,confirmed:true};
  controller.abort();
  await assert.rejects(channel.call('mcp.import',confirmed,controller.signal), /abort/i);
  const snapshot = await channel.call<Snapshot>('snapshot');
  const copied = snapshot.plugins[0].manifest.mcpTemplates![0];
  Object.assign(copied, {command:'changed'});
  await assert.rejects(channel.call('mcp.import',{...confirmed, reviewed:JSON.stringify(copied)}),/审阅/);
  const disable = channel.call('plugin.enable',{id:'demo',enabled:false});
  await assert.rejects(channel.call('mcp.import',confirmed),/审阅/);
  await disable;
  await channel.call('plugin.enable',{id:'demo',enabled:true});
  assert.equal(connections,0);
  await channel.call('mcp.import',{...input,confirmed:true});
  assert.equal(connections,1);
  const config = await channel.call<{command:string}>('mcp.get',{id:'pair'});
  assert.equal(config.command,'tool');
  await assert.rejects(channel.call('mcp.import',{...input,confirmed:true}),/已存在/);
});

test('plugin ZIP validates real expansion, paths, entry counts, CRC and packaged skill resources', () => {
  const files = {'manifest.json':strToU8(JSON.stringify(manifest)), 'plugin.js':strToU8(source),
    'skills.json':strToU8(JSON.stringify([{name:'guide',description:'demo',content:'read'}]))};
  const zip = (path: string, text = 'hello') => zipSync({...files,[path]:strToU8(text)});
  assert.equal(unpackPlugin(zip('resources/0/guide.txt')).skills?.[0].resources?.['guide.txt'],'hello');
  for (const path of ['../plugin.js','resources/0/../x','resources/0/C:/test','resources/0/..\\test','/plugin.js','resources/0/%2e%2e','resources/0/NUL']) {
    assert.throws(()=>unpackPlugin(zip(path)),/ZIP/);
  }
  assert.throws(()=>unpackPlugin(zipSync({...files,...Object.fromEntries(Array.from({length:126},(_,i)=>['resources/0/'+i,new Uint8Array()]))})),/ZIP/);
  assert.throws(()=>unpackPlugin(zip('resources/0/data','x'.repeat(4*1024*1024))),/ZIP/);
  assert.throws(()=>unpackPlugin(zip('resources/00/guide.txt')),/ZIP/);
  const inline = strToU8(JSON.stringify([{name:'guide',description:'demo',content:'read',resources:{'Guide.TXT':'inline'}}]));
  assert.throws(()=>unpackPlugin(zipSync({...files,'skills.json':inline,'resources/0/guide.txt':strToU8('file')})),/ZIP/);
  const link = zip('resources/0/test');
  const header = new DataView(link.buffer, link.byteOffset);
  header.setUint32(header.getUint32(link.length-6,true)+38,0xa0000000,true);
  assert.throws(()=>unpackPlugin(link),/ZIP/);
  const forged = zipSync({'plugin.js':strToU8('x'.repeat(800000)),'manifest.json':files['manifest.json']});
  const view = new DataView(forged.buffer, forged.byteOffset);
  const central = view.getUint32(forged.length-6,true);
  view.setUint32(22,8,true);
  view.setUint32(central+24,8,true);
  assert.throws(()=>unpackPlugin(forged),/ZIP/);
  const bad = zip('resources/0/test');
  const damaged = new DataView(bad.buffer,bad.byteOffset);
  const directory = damaged.getUint32(bad.length-6,true);
  bad[14] ^= 1;
  bad[directory+16] ^= 1; // Both headers agree, so the content CRC must be checked.
  assert.throws(()=>unpackPlugin(bad),/ZIP/);
});

test('standalone starter builds equivalent validated JSON and ZIP packages with an executable command', async t => {
  const cwd = 'templates/plugin';
  if (!existsSync(cwd)) {
    t.skip('starter template is distributed separately in nexus-sdk.zip');
    return;
  }
  for (const name of ['archive','types','validate','json']) {
    assert.deepEqual(await readFile(cwd+'/sdk/'+name+'.ts','utf8'),await readFile('src/plugins/'+name+'.ts','utf8'));
  }
  execFileSync(process.execPath,['--import','tsx','build.mjs'],{cwd});
  const json = validatePackage(JSON.parse(await readFile(cwd+'/dist/hello-nexus.json','utf8')));
  const zip = await readFile(cwd+'/dist/hello-nexus.zip');
  assert.deepEqual(validatePackage(unpackPlugin(zip)),json);
  const {channel,nexus} = await setup();
  t.after(()=>nexus.close());
  await assert.rejects(channel.call('plugin.install',{package:json,zipBase64:zip.toString('base64')}),/一种/);
  await channel.call('plugin.install',{zipBase64:zip.toString('base64')});
  const card = await channel.call<{title:string}>('plugin.action',{id:json.manifest.id,action:'hello',args:{text:'开发者'}});
  assert.equal(card.title,'你好，开发者');
});

test('credentials stay out of fallback JSON, streamed deltas, tool arguments and registered codec data', async () => {
  const key = 'fixture-model-key';
  const auth = btoa('username:password');
  const custom = {...profile, protocol:'plugin:echo' as const, baseUrl:'https://username:password@example.test/rpc?auth=query-token'};
  const responses = [
    answer('fallback '+key, {reasoning_content:'reason '+key}),
    answer('echo '+auth+' query-token'),
    new Response(['fixture-mo','del-key'].map((content,index) =>
      'data: '+JSON.stringify({choices:[{index:0,delta:{content},finish_reason:index?'stop':null}]})+'\n\n').join('')+
      'data: [DONE]\n\n',{headers:{'content-type':'text/event-stream'}}),
    answer('safe',{tool_calls:[{id:'one',function:{name:'lookup',arguments:JSON.stringify({value:key})}}]}),
  ];
  const gateway = new ModelGateway(async () => responses.shift()!);
  const received: unknown[] = [];
  gateway.protocols.register('plugin:echo',async input => {
    received.push(input);
    return (input as {phase:string}).phase==='encode' ? {body:{}} : null;
  });
  const visible: string[] = [];
  const args = {messages:[],system:{static:[],dynamic:[]},tools:[],onDelta:(text:string)=>visible.push(text)};
  const results = [await gateway.generate(custom,key,args), await gateway.generate(custom,'',args),
    await gateway.generate(custom,key,args),await gateway.generate(profile,key,args)];
  assert.match(visible.join(''),/fallback \[REDACTED\]/);
  assert.equal(results[2].text,'[REDACTED]');
  assert.equal(results[3].calls[0].args.value,'[REDACTED]');
  assert.match(results[3].calls[0].inputError!,/已拒绝执行/);
  for (const token of [key,auth,'query-token']) {
    assert(!JSON.stringify([received,results,visible.join('')]).includes(token));
  }
});

test('a revoked host codec cannot process an in-flight reply or a later registration', async () => {
  let remove: () => void;
  const gateway = new ModelGateway(async () => {
    remove();
    gateway.protocols.register('plugin:old',async()=>{throw Error('new codec called');});
    return answer('original reply');
  });
  remove = gateway.protocols.register('plugin:old',async input => {
    assert.equal((input as {phase:string}).phase,'encode');
    return {body:{}};
  });
  const result = await gateway.generate({...profile,protocol:'plugin:old'},'',{messages:[],system:{static:[],dynamic:[]},tools:[]});
  assert.equal(result.text,'original reply');
});

test('provider and legacy model edits cannot carry a stored key to another origin implicitly', async t => {
  const {channel,nexus} = await setup();
  t.after(()=>nexus.close());
  await channel.call('model.save',{profile,apiKey:'fixture-credential'});
  const provider = (await channel.call<Snapshot>('snapshot')).providers[0];
  const baseUrl = 'https://changed.test/v1';
  await assert.rejects(channel.call('provider.save',{...provider,baseUrl}),/API Key/);
  await assert.rejects(channel.call('model.save',{profile:{...profile,baseUrl}}),/API Key/);
  assert.equal(await channel.call('provider.secret',{id:provider.id}),'fixture-credential');
  await channel.call('provider.save',{...provider,baseUrl,apiKey:''});
  assert.equal(await channel.call('provider.secret',{id:provider.id}),null);
});

test('restored v1 actions survive an untyped future slot, foreign credential references are discarded', async t => {
  const store = new Memory(), secrets = new Memory();
  const other = 'plugin:other:credential', own = 'plugin:demo:credential';
  await secrets.set([[other,'foreign'],[own,'mine'],['provider:one:key','model-secret']]);
  const install = {enabled:true,config:{},wakePolicy:'off',revision:'old',secretRefs:{own,other,model:'provider:one:key'},
    package:{manifest:{...manifest,capabilities:['secret.get'],slots:{'attachment.decoder':'future'},
      actions:[{name:'read',handler:'read',readOnly:true}]},
      source:"globalThis.nexusPlugin={read:({key},host)=>host['secret.get']({key})}"}};
  await store.set([['plugin:demo',JSON.stringify(install)],['plugin:wrong',JSON.stringify({...install,enabled:false})]]);
  const damaged = new Nexus({platform:'android',store,secrets});
  await assert.rejects(damaged.start(),/manifest/);
  await damaged.close();
  await store.set([['plugin:wrong',null]]);
  const nexus = new Nexus({platform:'android', store,secrets});
  t.after(()=>nexus.close());
  await nexus.start();
  const channel = nexus.channel();
  const read = (key: string) => channel.call('plugin.action',{id:'demo',action:'read',args:{key}});
  assert.equal(await read('own'),'mine');
  assert.equal(await read('other'),null);
  assert.equal(await read('model'),null);
  assert.equal(await read('constructor'),null);
  await assert.rejects(channel.call('slot.bind',{name:'attachment.decoder',pluginId:'demo'}),/未启用/);
  await channel.call('plugin.uninstall',{id:'demo',removeData:true});
  assert.equal(await secrets.get(other),'foreign');
  assert.equal(await secrets.get('provider:one:key'),'model-secret');
});

test('a late channel handshake cannot reopen an event subscription after authentication fails', async t => {
  const {nexus,channel}=await setup();
  t.after(()=>nexus.close());
  let receive!: (envelope:unknown)=>Promise<void>, release!: ()=>void, count=0;
  const wait = new Promise<void>(resolve=>{release=resolve;});
  const dispose = await nexus.adapters.register({id:'delayed',
    async authenticate(value){if(value!=='valid')return null;await wait;return {text:'verified'};},
    start(fn){receive=fn;},event(){count++;}});
  const first = receive('valid');
  await assert.rejects(receive(null),/身份验证/);
  release();
  await first;
  await state(channel,'main','idle');
  assert.equal(count,0);
  await dispose();
});
