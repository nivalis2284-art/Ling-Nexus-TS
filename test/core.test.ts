import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { Nexus, type NexusOptions } from '../src/core/nexus.js';
import {row, type Storage} from '../src/core/storage.js';
import {ModelHistory} from '../src/core/model-history.js';
import type { Channel, ContextView, History, RunView, Snapshot, Tool } from '../src/core/types.js';
import { SqliteStorage } from '../src/desktop/storage.js';
import type { ModelProfile } from '../src/model/index.js';

class Memory implements Storage {
  readonly data = new Map<string, string>();

  async get(key: string) { return this.data.get(key) ?? null; }

  async list(prefix: string, newest?: number, before?: string): Promise<[string, string][]> {
    const matches = [...this.data].filter(([key]) => key.startsWith(prefix) && (before === undefined || key < before)).sort(([a], [b]) => a < b ? -1 : a === b ? 0 : 1);
    return newest === undefined ? matches : matches.slice(-newest);
  }

  async set(entries: [string, string | null][]) {
    for (const [key, value] of entries) {
      if (value === null) this.data.delete(key);
      else this.data.set(key, value);
    }
  }
}

const model: ModelProfile = {
  id: 'mock', protocol: 'openai_chat_completions', model: 'fixture',
  baseUrl: 'https://fixture.example/v1', contextWindow: 32_000, maxOutputTokens: 1_024,
  capabilities: {tools: true, images: true},
};
const answer = (content: string) => Response.json({choices: [{message: {content}, finish_reason: 'stop'}]});
const use = (name: string, args: Record<string, unknown> = {}, id = name) =>
  ({id, type: 'function', function: {name, arguments: JSON.stringify(args)}});
const calls = (...tool_calls: ReturnType<typeof use>[]) =>
  Response.json({choices: [{message: {content: null, tool_calls}, finish_reason: 'tool_calls'}]});

interface Chat {
  messages: {role: string; content: string | unknown[]; name?: string}[];
  tools?: {function: {name: string}}[];
  model: string;
}

function fake(next: (body: Chat, signal?: AbortSignal | null) => Response | Promise<Response>): typeof fetch {
  return async (_url, init) => next(JSON.parse(String(init?.body)) as Chat, init?.signal);
}

function desktop(getTools: (workspace: string) => Tool[]): NonNullable<NexusOptions['desktop']> {
  return {
    workspace: async value => value,
    writeKey: async path => path.startsWith('/repo') ? '/repo' : path,
    tools: getTools,
  };
}

function makeTool(name: string, execute: Tool['execute'], readOnly = false, mutatesWorkspace = false): Tool {
  return {name, execute, readOnly, mutatesWorkspace, description: name, inputSchema: {type: 'object'}};
}

async function waitRun(channel: Channel, id: string, check: (run: RunView) => boolean): Promise<RunView> {
  let last: RunView | undefined;
  for (let index = 0; index < 350; index++) {
    last = (await channel.call<Snapshot>('snapshot')).runs.find(run => run.id === id);
    if (last && check(last)) return last;
    await new Promise(resolve => setTimeout(resolve, 12));
  }
  throw new Error(`Waited for ${id}, received ${last?.status}: ${last?.error ?? ''}`);
}

async function start(options: Partial<NexusOptions> = {}) {
  const nexus = new Nexus({platform: 'android', store: new Memory(), secrets: new Memory(), ...options});
  await nexus.start();
  const channel = nexus.channel({id: 'fixture-channel'});
  await channel.call('model.save', {profile: model, apiKey: 'private-model-key'});
  return {nexus, channel};
}

test('removing work clears nested diagnostics and close drains the pending cleanup', {timeout: 5_000}, async t => {
  let signalClear!: () => void, releaseClear!: () => void;
  const clearing = new Promise<void>(resolve => { signalClear = resolve; });
  const allowClear = new Promise<void>(resolve => { releaseClear = resolve; });
  class DelayedStore extends Memory {
    override async set(entries: [string, string | null][]) {
      if (entries.some(([key, value]) => key.startsWith('model-request:summary:grandchild:') && value === null)) {
        signalClear(); await allowClear;
      }
      await super.set(entries);
    }
  }
  const store = new DelayedStore(), diagnostics = new ModelHistory(store);
  const ids = ['root', 'child', 'grandchild'];
  for (const [index, id] of ids.entries()) {
    const scope = index === 0 ? 'work' : 'child';
    await store.set([row('run:' + id, {id, scope, title: id, workspace: '/repo', created: index + 1,
      parentId: ids[index - 1], status: 'done', steps: 0, inbox: [], historyCount: 0})]);
    const finish = await diagnostics.begin({runId: id, scope, purpose: 'generation', model: model.model, protocol: model.protocol},
      {url: model.baseUrl, body: {}, attempt: 1});
    await finish('completed');
  }
  await diagnostics.settled();
  const {nexus, channel} = await start({platform: 'desktop', store, desktop: desktop(() => [])});
  t.after(() => {releaseClear(); return nexus.close();});
  await channel.call('run.remove', {runId: ids[0]});
  await clearing;
  let closed = false;
  const closing = nexus.close().then(() => { closed = true; });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(closed, false);
  releaseClear(); await closing;
  assert.deepEqual(await store.list('model-request:summary:'), []);
});

test('an empty request ID does not deduplicate desktop work submissions', async t => {
  const {nexus, channel} = await start({platform: 'desktop', desktop: desktop(() => []), fetcher: fake(() => answer('done'))});
  t.after(() => nexus.close());
  const submit = (requestId: string) => channel.call<{id: string}>('run.create', {title: 'same', text: 'do it', requestId});
  assert.notEqual((await submit('')).id, (await submit('')).id);
  assert.equal((await submit('same-request')).id, (await submit('same-request')).id);
});

test('approval retains tool arguments and is consumed once after restart', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'nexus-approval-'));
  const state = new SqliteStorage(join(directory, 'state.sqlite'));
  const secrets = new SqliteStorage(join(directory, 'secrets.sqlite'));
  t.after(async () => {
    state.close();
    secrets.close();
    await rm(directory, {recursive: true, force: true});
  });
  const seen: unknown[] = [];
  const changes = makeTool('mutate', async (args, ctx) => {seen.push({args, workspace: ctx.workspace}); return 'saved';});
  const makeOptions = () => ({
    platform: 'desktop' as const, store: state, secrets, workspace: '/repo/project', desktop: desktop(() => [changes]),
    fetcher: fake(body => body.messages.some(message => message.role === 'tool') ? answer('finished') : calls(use('mutate', {target: 'notes.txt'}))),
  });
  const first = await start(makeOptions());
  await first.channel.call('input', {text: 'save notes'});
  const pending = (await waitRun(first.channel, 'main', run => run.status === 'approval')).pending!;
  const epoch = (await first.channel.call<Snapshot>('snapshot')).epoch;
  assert.deepEqual({args: pending.args, scope: pending.scope, workspace: pending.workspace},
    {args: {target: 'notes.txt'}, scope: 'main', workspace: '/repo/project'});
  assert.equal(seen.length, 0);
  assert.equal((await state.list('')).some(([, value]) => value.includes('private-model-key')), false);
  await first.nexus.close();
  const second = new Nexus(makeOptions());
  t.after(() => second.close());
  await second.start();
  const channel = second.channel();
  assert.notEqual((await channel.call<Snapshot>('snapshot')).epoch, epoch);
  assert.equal((await waitRun(channel, 'main', run => run.status === 'approval')).pending?.id, pending.id);
  await assert.rejects(channel.call('approval', {id: 'unrelated', allow: true}), /请求已处理/);
  await channel.call('approval', {id: pending.id, allow: true});
  await assert.rejects(channel.call('approval', {id: pending.id, allow: true}), /请求已处理/);
  const done = await waitRun(channel, 'main', run => run.status === 'idle');
  assert.deepEqual(seen, [{args: {target: 'notes.txt'}, workspace: '/repo/project'}]);
  assert.deepEqual(done.history.map(item => item.role), ['user', 'assistant', 'tool', 'assistant']);
  assert.equal(done.history[0].source?.channelId, 'fixture-channel');
});

test('restarting holds an uncertain operation until the owner verifies it', async t => {
  const state = new Memory();
  const secrets = new Memory();
  let invoked = 0;
  const sideEffect = makeTool('commit_change', async (_args, ctx) => {
    invoked++;
    return new Promise((_resolve, reject) => ctx.signal.addEventListener('abort', () => reject(ctx.signal.reason), {once: true}));
  });
  const options: NexusOptions = {platform: 'desktop', store: state, secrets, desktop: desktop(() => [sideEffect]),
    fetcher: fake(body => body.messages.some(message => message.role === 'tool') ? answer('reviewed') : calls(use('commit_change')))};
  const first = await start(options);
  t.after(() => first.nexus.close());
  await first.channel.call('input', {text: 'perform'});
  const approval = (await waitRun(first.channel, 'main', run => run.status === 'approval')).pending!;
  await first.channel.call('approval', {id: approval.id, allow: true});
  await waitRun(first.channel, 'main', () => invoked === 1);

  const recoveredStore = new Memory();
  await recoveredStore.set(await state.list(''));
  await first.nexus.close();
  const replacement = new Nexus({...options, store: recoveredStore});
  t.after(() => replacement.close());
  await replacement.start();
  const channel = replacement.channel();
  const paused = await waitRun(channel, 'main', run => run.status === 'paused');
  assert.equal(paused.uncertainOutcome, true);
  assert.equal(paused.history.find(item => item.role === 'tool')!.results![0].outcome, 'unknown');
  await channel.call('input', {text: 'Keep this follow-up queued'});
  assert.equal((await waitRun(channel, 'main', run => Boolean(run.inbox.length))).status, 'paused');
  await assert.rejects(channel.call('run.control', {action: 'resume'}), /核验/);
  await channel.call('run.control', {action: 'resume', acknowledgeUnknown: true});
  const done = await waitRun(channel, 'main', run => run.status === 'idle');
  assert.match(done.history.find(item => item.role === 'tool')!.results![0].content, /中断/);
  assert(done.history.some(item => item.text === 'Keep this follow-up queued'));
  assert.equal(invoked, 1);
});

test('plugin slots and lifecycle share a real run, including scoped approval and source', async t => {
  const store = new Memory();
  const observed: Chat[] = [];
  const {nexus, channel} = await start({store, readWeb: async url => ({url, status: 200, body: 'public document', contentType: 'text/plain'}),
    fetcher: fake(body => {
      observed.push(body);
      return body.messages.some(message => message.role === 'tool') ? answer('parsed') : calls(use('plugin_effect', {tag: 'test'}));
    })});
  t.after(() => nexus.close());
  const manifest = {
    id: 'fixture', name: 'Fixture', version: '1', capabilities: ['store.get', 'store.set', 'config.get', 'secret.get', 'web.read'],
    identityMode: 'replace', fields: [{key: 'secret', label: 'Secret', type: 'password'}, {key: 'enabled', label: 'Enable', type: 'boolean'}],
    prompts: {identity: 'identity', recall: 'recall'}, hooks: {
      before_turn: 'beforeTurn', after_turn: 'afterTurn', before_model_call: 'beforeModel', after_model_call: 'afterModel',
    }, tools: [{name: 'plugin_effect', handler: 'effect', description: 'Fixture effect', inputSchema: {type: 'object'},
      readOnly: false, mutatesWorkspace: false, scopes: ['main']}],
  };
  const source = `globalThis.nexusPlugin = {
    identity: () => 'portable identity',
    recall: () => 'dynamic recall',
    beforeTurn: (value, host) => host['store.set']({key:'turn.start',value:value.source}),
    beforeModel: (value, host) => host['store.set']({key:'model.start',value:value.model}),
    afterModel: (value, host) => host['store.set']({key:'model.end',value:value.response.role}),
    afterTurn: (value, host) => host['store.set']({key:'turn.end',value:value.messages.length}),
    effect: async (args, host) => {
      const page = await host['web.read']({url:'https://public.example/'});
      await host['store.set']({key:'effect',value:args});
      return page.body;
    }
  };`;
  await channel.call('plugin.install', {package: {manifest, source}});
  await channel.call('plugin.configure', {id: 'fixture', config: {enabled: true}, secrets: {secret: 'secret-value'}});
  await channel.call('plugin.install', {package: {manifest: {...manifest, id: 'desktop-only', desktopOnly: true, tools: []}, source}});
  await channel.call('input', {text: 'Run'});
  const pending = (await waitRun(channel, 'main', run => run.status === 'approval')).pending!;
  assert.equal(await store.get('plugindata:fixture:effect'), null);
  await channel.call('approval', {id: pending.id, allow: true});
  const done = await waitRun(channel, 'main', run => run.status === 'idle');
  assert.equal(done.history[2].results![0].content, 'public document');
  assert.equal(await store.get('plugindata:fixture:model.end'), '"assistant"');
  assert.equal(await store.get('plugindata:fixture:turn.end'), '4');
  assert.match((await store.get('plugindata:fixture:turn.start'))!, /fixture-channel/);
  assert.equal(await store.get('plugindata:desktop-only:turn.end'), null);
  const context = await channel.call<ContextView>('context', {runId: 'main'});
  assert(context.static.includes('portable identity'));
  assert(!context.static.some(block => block.includes('长期共处')));
  assert(context.dynamic.includes('dynamic recall'));
  const prompt = observed[0].messages.filter(item => item.role === 'system').map(item => item.content);
  assert(prompt.indexOf('portable identity') < prompt.indexOf('dynamic recall'));
  assert(!JSON.stringify(await channel.call('snapshot')).includes('secret-value'));
});

test('plugin owner-selected wakes retain policy, provenance and restoration and respect allow mode', async t => {
  const state = new Memory();
  const secrets = new Memory();
  const outbound: Chat[] = [];
  const opts: NexusOptions = {platform: 'android', store: state, secrets, fetcher: fake(body => {
    outbound.push(body);
    const woke = body.messages.some(message => message.role === 'user' && String(message.content).includes('插件主动唤醒'));
    return woke && body.messages.at(-1)?.role !== 'tool' ? calls(use('wake_effect')) : answer('acknowledged');
  })};
  const first = await start(opts);
  await first.channel.call('settings.save', {mode: 'allow'});
  await first.channel.call('plugin.install', {package: {
    manifest: {id: 'waker', name: 'Waker', version: '1', capabilities: ['wake.schedule', 'store.set'],
      hooks: {after_turn: 'schedule', on_scheduled_wake: 'scheduled', on_restore: 'restored'},
      tools: [{name: 'wake_effect', handler: 'effect', readOnly: false, mutatesWorkspace: false,
        description: 'sample write', inputSchema: {type: 'object'}}]},
    source: `globalThis.nexusPlugin={
      schedule: (input, host) => input.source?.kind === 'wake' ? null : host['wake.schedule']({at:Date.now()+350,reason:'关注事项到了'}),
      scheduled: (_input, host) => host['store.set']({key:'scheduled',value:true}),
      restored: (_input, host) => host['store.set']({key:'restored',value:true}),
      effect: (_input, host) => host['store.set']({key:'effect',value:true})
    }`,
  }});
  await first.channel.call('plugin.configure', {id: 'waker', wakePolicy: 'run'});
  await first.channel.call('input', {text: 'Schedule'});
  await waitRun(first.channel, 'main', run => run.status === 'idle');
  assert.equal((await state.list('wake:')).length, 1);
  await first.nexus.close();
  const second = new Nexus(opts);
  t.after(() => second.close());
  await second.start();
  const waiting = await waitRun(second.channel(), 'main', run => run.status === 'idle' && run.history.some(message => message.role === 'tool'));
  assert(waiting.history.some(message => message.source?.kind === 'wake'));
  assert(outbound.at(-1)?.messages.some(message => String(message.content).includes('插件主动唤醒')));
  assert.equal(await state.get('plugindata:waker:restored'), 'true');
  assert.equal(await state.get('plugindata:waker:scheduled'), 'true');
  assert.equal(await state.get('plugindata:waker:effect'), 'true');
  assert.equal((await state.list('wake:')).length, 0);
});

test('independent background work proceeds while same-repository writes serialize', async t => {
  const releases = new Map<string, () => void>();
  const effects: string[] = [];
  const make = (name: string, readOnly: boolean) => makeTool(name, async (args, ctx) => {
    const label = String(args.label);
    effects.push(label);
    await new Promise<void>((resolve, reject) => {
      releases.set(label, resolve);
      ctx.signal.addEventListener('abort', () => reject(ctx.signal.reason), {once: true});
    });
    return label;
  }, readOnly, !readOnly);
  const {nexus, channel} = await start({platform: 'desktop', desktop: desktop(() => [make('write_note', false), make('read_note', true)]),
    fetcher: fake(body => {
      if (body.messages.some(message => message.role === 'tool')) return answer('done');
      const label = String(body.messages.filter(message => message.role === 'user').at(-1)?.content);
      return calls(use(label.startsWith('r') ? 'read_note' : 'write_note', {label}));
    })});
  t.after(() => nexus.close());
  await channel.call('settings.save', {mode: 'allow'});
  const create = (title: string, workspace: string) => channel.call<{id: string}>('run.create', {title, text: title, workspace});
  const a = await create('w1', '/repo/a');
  await waitRun(channel, a.id, () => effects.includes('w1'));
  const b = await create('w2', '/repo/b');
  const c = await create('r3', '/repo/c');
  const d = await create('r4', '/other');
  await waitRun(channel, c.id, () => effects.includes('r3'));
  await waitRun(channel, d.id, () => effects.includes('r4'));
  assert(!effects.includes('w2'));
  releases.get('w1')!();
  await waitRun(channel, b.id, () => effects.includes('w2'));
  await waitRun(channel, d.id, () => effects.includes('r4'));
  await channel.call('run.control', {runId: b.id, action: 'stop'});
  assert.equal((await waitRun(channel, b.id, run => run.status === 'cancelled')).status, 'cancelled');
  releases.get('r3')!();
  releases.get('r4')!();
  await waitRun(channel, d.id, run => run.status === 'done');
});

test('forked child inherits history, waits in its own approval scope and reports to parent', async t => {
  const {nexus, channel} = await start({platform: 'desktop', desktop: desktop(() => [makeTool('child_effect', async () => 'child ok')]),
    fetcher: fake(body => {
      const user = body.messages.filter(message => message.role === 'user').map(message => String(message.content));
      const effects = body.messages.filter(message => message.role === 'tool');
      if (body.model === 'child-fixture') {
        assert(user.includes('parent prompt'));
        assert(user.some(text => text.includes('child only')));
        assert(body.tools?.some(value => value.function.name === 'subagent_start'));
        return effects.some(effect => effect.content === 'child ok') ? answer('child result') : calls(use('child_effect'));
      }
      if (user.some(text => text.includes('child result')) || effects.some(item => String(item.content).includes('child result'))) return answer('parent result');
      if (effects.length === 1) {
        const {runId} = JSON.parse(String(effects[0].content)) as {runId: string};
        return calls(use('subagent_wait', {runId}));
      }
      return calls(use('subagent_start', {title: 'delegate', text: 'child only', context: 'fork', modelId: 'child-model'}));
    })});
  t.after(() => nexus.close());
  await channel.call('model.save', {profile: {...model, id: 'child-model', model: 'child-fixture'}});
  await channel.call('input', {text: 'parent prompt'});
  const dispatch = (await waitRun(channel, 'main', run => run.status === 'approval')).pending!;
  await channel.call('approval', {id: dispatch.id, allow: true});
  await waitRun(channel, 'main', run => run.status === 'waiting');
  const child = (await channel.call<Snapshot>('snapshot')).runs.find(run => run.scope === 'child')!;
  const pending = (await waitRun(channel, child.id, run => run.status === 'approval')).pending!;
  assert.equal(pending.scope, 'child');
  await assert.rejects(channel.call('approval', {id: pending.id, allow: true}), /不属于/);
  await channel.call('approval', {runId: child.id, id: pending.id, allow: true});
  const done = await waitRun(channel, 'main', run => run.status === 'idle');
  assert.equal(done.history.at(-1)?.text, 'parent result');
  assert(done.history.some(entry => entry.results?.some(result => result.content.includes('child result')) || entry.text?.includes('child result')));
});
