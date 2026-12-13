import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { build } from 'esbuild';
import { bundledCorrection } from '../src/plugins/samples.js';
import test from 'node:test';
import type {ContextView} from '../src/core/types.js';
import {Nexus} from '../src/core/nexus.js';
import {validatePackage, type PluginPackage} from '../src/plugins/index.js';
import {setup, Memory, answer, fake, state, until} from './loop-fixture.js';

async function buildMemoryExample(): Promise<PluginPackage | undefined> {
  const entry = 'templates/plugin/examples/memory.ts';
  if (!existsSync(entry)) return undefined;
  const [mod, guest] = await Promise.all([
    build({entryPoints: [entry], bundle: true, platform: 'browser', target: 'es2022', write: false, format: 'esm', logLevel: 'silent'}),
    build({entryPoints: [entry], bundle: true, platform: 'browser', target: 'es2022', write: false, format: 'iife', globalName: 'NexusSample', logLevel: 'silent'}),
  ]);
  const {manifest} = await import(`data:text/javascript;base64,${Buffer.from(mod.outputFiles[0].contents).toString('base64')}`);
  return validatePackage({manifest, source: `${guest.outputFiles[0].text}\nglobalThis.nexusPlugin = NexusSample.handlers;`});
}

test('history-linked automatic turns follow edits, regeneration, selective deletion and undo without duplicating live context', async t => {
  const pack = await buildMemoryExample();
  if (!pack) { t.skip('templates/plugin/examples/memory.ts excluded from release'); return; }
  const store = new Memory();
  const sent: string[] = [];
  const {nexus, channel} = await setup({store, samples: [pack], fetcher: fake(request => {
    sent.push(request.messages.filter(item => item.role === 'system').map(item => item.content).join('\n'));
    return answer('秘密代号回复' + sent.length);
  })});
  t.after(() => nexus.close());
  await channel.call('plugin.install', {sampleId: 'memory'});
  const prefix = 'plugindata:memory:';
  const turns = async () => (await store.list(prefix + 'event:')).map(([,raw]) => JSON.parse(raw));
  const done = async (count: number) => until(async () => {
    const run = await state(channel, 'main');
    if (run.status === 'idle' && (await turns()).length === count && run.canUndo === (count > 0 && sent.length >= 3)) return run;
  }, 'committed turn and hook');
  const preview = async () => (await channel.call<ContextView>('context.preview', {runId: 'main'})).dynamic.join('\n');
  await channel.call('input', {text: '秘密代号第一轮'});
  await done(1);
  await channel.call('input', {text: '秘密代号第二轮'});
  let run = await done(2);
  assert.doesNotMatch(sent[1], /【相关记忆】/);
  assert.doesNotMatch(await preview(), /【相关记忆】/);
  await channel.call('history.regenerate', {version: run.historyVersion, messageId: 1});
  run = await done(1);
  assert.doesNotMatch(sent[2], /秘密代号回复[12]/);
  assert.match(JSON.stringify(await turns()), /秘密代号回复3/);
  await channel.call('history.undo');
  assert.equal((await turns()).length, 2);
  assert.doesNotMatch(JSON.stringify(await turns()), /秘密代号回复3/);
  run = await state(channel, 'main');
  await channel.call('history.deleteTurns', {starts: [0], version: run.historyVersion});
  assert.deepEqual((await turns()).map(item => item.$history.start), [0]);
  assert.match(JSON.stringify(await turns()), /秘密代号回复2/);
  await channel.call('history.undo');
  assert.deepEqual((await turns()).map(item => item.$history.start).sort(), [0,2]);
  await channel.call('history.delete', {id: 3, version: (await state(channel, 'main')).historyVersion});
  assert.doesNotMatch(JSON.stringify(await turns()), /秘密代号回复2/);
  await channel.call('history.undo');
  await channel.call('history.edit', {id: 0, version: (await state(channel, 'main')).historyVersion, text: '秘密代号修改'});
  run = await done(1);
  assert.doesNotMatch(sent[3], /秘密代号回复[123]/);
  assert.match(JSON.stringify(await turns()), /秘密代号修改/);
  await channel.call('plugin.records', {id: 'memory', pageId: 'library', action: 'create', args: {note: '秘密代号手写笔记'}});
  await channel.call('history.deleteTurns', {starts: [0], version: run.historyVersion});
  assert.deepEqual(await turns(), []);
  assert.equal((await store.list(prefix + 'note:')).length, 1);
  await channel.call('input', {text: '秘密代号还有吗'});
  await state(channel, 'main', 'idle');
  assert.match(sent[4], /秘密代号手写笔记/);
  assert.doesNotMatch(sent[4], /秘密代号回复|秘密代号修改/);
  assert.deepEqual(await store.list('extensions:history-undo:'), []);
});

test('disabled skills cannot be suggested or read by the model and stay disabled after restart', async t => {
  const {config, nexus, channel} = await setup();
  const id = 'personal:helper';
  await channel.call('skills.save', {name:'helper', description:'testskill', content:'instructions'});
  await channel.call('skills.enable', {id, enabled:false});
  await nexus.close();
  const restored = new Nexus(config);
  t.after(() => restored.close());
  await restored.start();
  const next = restored.channel();
  assert(!(await next.call<{id: string}[]>('skills.list')).some(item => item.id === id));
  assert.equal((await next.call<{id: string; enabled: boolean}[]>('skills.list', {includeDisabled:true})).find(item => item.id === id)?.enabled, false);
  await assert.rejects(next.call('skills.read', {id}), /找不到技能/);
  const prompt = async () => JSON.stringify(await next.call('context.preview', {runId:'main'}));
  assert.doesNotMatch(await prompt(), /testskill/);
  await next.call('skills.enable', {id, enabled:true});
  assert.match(await prompt(), /testskill/);
});

test('history-linked records work generically for any plugin across regenerate, delete and undo', async t => {
  const store = new Memory();
  const pack = validatePackage({
    manifest: {id: 'tracker', name: 'Tracker', version: '1', capabilities: ['store.set', 'store.get', 'store.list'],
      hooks: {after_turn: 'afterTurn'}},
    source: `globalThis.nexusPlugin = {
      async afterTurn(input, host) {
        if (!input.historyRange) return null;
        await host['store.set']({key: 'turn:' + input.historyRange.start, value: {text: input.text, $history: {runId: input.runId, ...input.historyRange}}});
        return null;
      }
    };`,
  });
  const {nexus, channel} = await setup({store, samples: [pack], fetcher: fake(() => answer('ok'))});
  t.after(() => nexus.close());
  await channel.call('plugin.install', {sampleId: 'tracker'});
  await channel.call('input', {text: 'first'});
  await until(async () => (await state(channel, 'main')).status === 'idle' && (await store.list('plugindata:tracker:turn:')).length === 1 || undefined, 'first turn');
  const run = await state(channel, 'main');
  await channel.call('history.deleteTurns', {starts: [0], version: run.historyVersion});
  assert.deepEqual(await store.list('plugindata:tracker:turn:'), []);
  await channel.call('history.undo');
  assert.equal((await store.list('plugindata:tracker:turn:')).length, 1);
  assert.equal(await bundledCorrection({...pack, source: pack.source + '\n// local'}, pack), false);
});
