import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { assemble, assertGenerationInput } from '../src/core/context.js';
import { historyPrefix, historyRows } from '../src/core/history.js';
import { Nexus, type NexusOptions } from '../src/core/nexus.js';
import { makeSource, Runs, type RunServices } from '../src/core/runs.js';
import { row, Serial, type Storage } from '../src/core/storage.js';
import type { Channel, ChannelEvent, History, HistoryPage, RunView, Snapshot } from '../src/core/types.js';
import { SqliteStorage } from '../src/desktop/storage.js';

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

const user = (text: string): History => ({role: 'user', text, source: makeSource('owner', 'fixture')});
const assistant = (text: string): History => ({role: 'assistant', text, calls: []});
const answer = (content: string) => Response.json({choices: [{message: {content, reasoning_content: 'thought'}, finish_reason: 'stop'}]});

async function setup(history: History[], fetcher: typeof fetch, checkpoint?: {through: number; summary: string; at: number},
  options: {status?: RunView['status']; desktop?: boolean; error?: string; turnStart?: number; store?: Storage} = {}) {
  const store = options.store ?? new Memory();
  await store.set([
    row('run:main', {id: 'main', scope: 'main', title: '交流', workspace: 'Android', created: 1,
      status: options.status ?? 'idle', error: options.error, turnStart: options.turnStart,
      steps: 0, inbox: [], historyCount: history.length, historyVersion: 7, checkpoint}),
    ...historyRows(historyPrefix('main'), history, 0),
  ]);
  const desktop: NexusOptions['desktop'] = {workspace: async value => value, writeKey: async value => value, tools: () => []};
  const nexus = new Nexus({platform: options.desktop ? 'desktop' : 'android', store, secrets: new Memory(), fetcher,
    desktop: options.desktop ? desktop : undefined});
  await nexus.start();
  const channel = nexus.channel({id: 'owner'});
  await channel.call('model.save', {profile: {
    id: 'fixture', protocol: 'openai_chat_completions', baseUrl: 'https://model.test/v1', model: 'test',
    contextWindow: 60_000, maxOutputTokens: 1_024, capabilities: {tools: true},
  }});
  return {nexus, channel, store};
}

async function waitRun(channel: Channel, check: (run: RunView) => boolean): Promise<RunView> {
  for (let i = 0; i < 300; i++) {
    const run = (await channel.call<Snapshot>('snapshot')).runs.find(item => item.id === 'main')!;
    if (check(run)) return run;
    await delay(10);
  }
  throw new Error('Run did not reach the expected state');
}

test('regenerating a specified reply preserves prior tool results, emits events and can restore the original suffix', async t => {
  const history: History[] = [user('first'), assistant('first reply'), user('second'),
    {role: 'assistant', text: 'checking', calls: [{id: 'call', name: 'read', args: {}}]},
    {role: 'tool', results: [{id: 'call', content: 'evidence'}]}, assistant('second reply'), user('third'), assistant('third reply')];
  const checkpoint = {through: 2, summary: 'prior summary', at: 1};
  const requests: {messages: {role: string; content: unknown}[]}[] = [];
  const {nexus, channel} = await setup(history, async (_url, init) => {
    requests.push(JSON.parse(String(init?.body)));
    return answer('new reply');
  }, checkpoint);
  t.after(() => nexus.close());
  const before = await channel.call<HistoryPage>('history.list', {limit: 60});
  const events: ChannelEvent[] = [];
  const unsubscribe = channel.subscribe(event => events.push(event));
  t.after(unsubscribe);

  await assert.rejects(channel.call('history.regenerate', {messageId: '5', version: 6}), /历史已更新/);
  await assert.rejects(channel.call('history.regenerate', {messageId: '2'}), /版本/);
  await assert.rejects(channel.call('history.regenerate', {messageId: '2', version: 7}), /助手回复/);
  await channel.call('history.regenerate', {messageId: '5', version: 7});
  const run = await waitRun(channel, value => value.status === 'idle' && value.historyVersion === 8);
  assert.equal(run.history.at(-1)?.text, 'new reply');
  assert(run.canUndo);
  assert.equal(run.compressedThrough, 2);
  const messages = requests[0].messages;
  assert(messages.some(message => message.role === 'system' && String(message.content).includes('prior summary')));
  assert.deepEqual(messages.filter(message => message.role !== 'system').map(message => message.role), ['user', 'assistant', 'tool']);
  assert.equal(messages.find(message => message.role === 'tool')?.content, 'evidence');
  assert(!JSON.stringify(messages).includes('second reply'));
  assert(!JSON.stringify(messages).includes('third'));
  assert(events.some(event => event.type === 'state'));
  assert(events.some(event => event.type === 'delta' && event.runId === 'main' && event.text === 'new reply'));
  assert(events.some(event => event.type === 'thinking' && event.runId === 'main' && event.text === 'thought'));

  await channel.call('history.undo');
  const after = await channel.call<HistoryPage>('history.list', {limit: 60});
  assert.deepEqual(after.messages, before.messages);
  assert.equal(after.version, 9);
  assert.equal((await channel.call<Snapshot>('snapshot')).runs[0].compressedThrough, checkpoint.through);
});

test('default regeneration selects the last reply, blocks concurrent edits, and keeps undo after completion', async t => {
  const history = [user('one'), assistant('old one'), user('two'), assistant('old two')];
  let finish!: (response: Response) => void;
  const {nexus, channel} = await setup(history, async () => new Promise(resolve => { finish = resolve; }));
  t.after(() => nexus.close());
  await channel.call('history.regenerate');
  await waitRun(channel, run => run.status === 'running' && Boolean(finish));
  await assert.rejects(channel.call('history.regenerate'), /暂停主交流/);
  await assert.rejects(channel.call('history.undo'), /暂停主交流/);
  finish(answer('replacement'));
  const run = await waitRun(channel, value => value.status === 'idle' && value.history.at(-1)?.text === 'replacement');
  assert.deepEqual(run.history.map(message => message.text), ['one', 'old one', 'two', 'replacement']);
  assert(run.canUndo);
  await channel.call('history.undo');
  assert.deepEqual((await channel.call<HistoryPage>('history.list', {})).messages.map(message => message.text),
    ['one', 'old one', 'two', 'old two']);
});

test('regenerating a compressed reply invalidates its summary and failure still allows undo', async t => {
  const history = [user('first'), assistant('old reply'), user('second'), assistant('later reply')];
  const checkpoint = {through: 4, summary: 'contains later reply', at: 1};
  const requests: {messages: {role: string; content: unknown}[]}[] = [];
  const {nexus, channel} = await setup(history, async (_url, init) => {
    requests.push(JSON.parse(String(init?.body)));
    return Response.json({error: {message: 'unavailable'}}, {status: 400});
  }, checkpoint);
  t.after(() => nexus.close());
  await channel.call('history.regenerate', {messageId: '1', version: 7});
  const failed = await waitRun(channel, run => run.status === 'failed');
  assert.equal(failed.compressedThrough, 0);
  assert(failed.canUndo);
  assert(!JSON.stringify(requests[0]).includes('contains later reply'));
  assert(requests[0].messages.some(message => message.role === 'user' && message.content === 'first'));
  await channel.call('history.undo');
  const restored = (await channel.call<Snapshot>('snapshot')).runs[0];
  assert.equal(restored.compressedThrough, checkpoint.through);
  assert.deepEqual(restored.history.map(message => message.text), history.map(message => 'text' in message ? message.text : ''));
});

test('invalid truncated inputs leave history and state untouched without calling the model', async t => {
  const invalid: {history: History[]; target: number; checkpoint?: {through: number; summary: string; at: number}}[] = [
    {history: [assistant('orphan')], target: 0},
    {history: [user('question'), assistant('first'), assistant('second')], target: 2},
    {history: [user('question'), assistant('first'), assistant('second')], target: 2,
      checkpoint: {through: 2, summary: 'previous conversation', at: 1}},
    {history: [user('question'), assistant('completed'),
      {role: 'assistant', text: '', calls: [{id: 'call', name: 'read', args: {}}]},
      {role: 'tool', results: [{id: 'call', content: 'result'}]}, assistant('reply')], target: 4},
    {history: [user('question'), {role: 'assistant', text: '', calls: [{id: 'call', name: 'read', args: {}}]},
      {role: 'tool', results: [{id: 'different', content: 'result'}]}, assistant('reply')], target: 3},
    {history: [user('question'), assistant('reply'), user('  '), assistant('empty input reply')], target: 3},
  ];
  for (const fixture of invalid) {
    let requests = 0;
    const {nexus, channel} = await setup(fixture.history, async () => { requests++; return answer('unexpected'); }, fixture.checkpoint);
    t.after(() => nexus.close());
    const before = await channel.call<Snapshot>('snapshot');
    const history = await channel.call<HistoryPage>('history.list', {});
    await assert.rejects(channel.call('history.regenerate', {messageId: String(fixture.target), version: 7}), /输入|配对/);
    assert.deepEqual((await channel.call<Snapshot>('snapshot')).runs[0], before.runs[0]);
    assert.deepEqual(await channel.call<HistoryPage>('history.list', {}), history);
    assert.equal(requests, 0);
    await nexus.close();
  }
});

test('default regeneration retries a failed unanswered user input and undo restores the failure', async t => {
  const history = [user('first'), assistant('old answer'), user('unanswered')];
  const requests: {messages: {role: string; content: unknown}[]}[] = [];
  const {nexus, channel} = await setup(history, async (_url, init) => {
    requests.push(JSON.parse(String(init?.body)));
    return answer('retry answer');
  }, undefined, {status: 'failed', error: 'previous failure', turnStart: 2});
  t.after(() => nexus.close());
  const before = await channel.call<HistoryPage>('history.list', {});
  await channel.call('history.regenerate');
  const done = await waitRun(channel, run => run.status === 'idle' && run.history.at(-1)?.text === 'retry answer');
  assert.deepEqual(done.history.map(message => message.text), ['first', 'old answer', 'unanswered', 'retry answer']);
  assert.equal(requests[0].messages.findLast(message => message.role === 'user')?.content, 'unanswered');
  await channel.call('history.undo');
  assert.deepEqual((await channel.call<HistoryPage>('history.list', {})).messages, before.messages);
  const restored = (await channel.call<Snapshot>('snapshot')).runs[0];
  assert.equal(restored.status, 'failed');
  assert.equal(restored.error, 'previous failure');
  await channel.call('history.regenerate');
  await waitRun(channel, run => run.status === 'idle' && run.history.at(-1)?.text === 'retry answer');
  assert.equal(requests[1].messages.findLast(message => message.role === 'user')?.content, 'unanswered');
});

test('compaction retains the complete current turn when regeneration input ends with a tool result', async () => {
  const history: History[] = [user('earlier context '.repeat(800)), assistant('earlier reply'), user('short'),
    {role: 'assistant', text: '', calls: [{id: 'call', name: 'read', args: {}}]},
    {role: 'tool', results: [{id: 'call', content: 'result'}]}];
  assertGenerationInput(history);
  const summary = JSON.stringify({facts: ['earlier context'], decisions: [], open: [], evidence: []});
  const assembled = await assemble({static: [], dynamic: []}, [], history, undefined,
    {id: 'fixture', protocol: 'openai_chat_completions', baseUrl: 'https://model.test/v1', model: 'test',
      contextWindow: 2_000, maxOutputTokens: 400}, async () => summary, async () => {});
  assert.equal(assembled.checkpoint?.through, 2);
  assert.deepEqual(assembled.messages, history.slice(2));
  assertGenerationInput(assembled.messages);
});

for (const retryFails of [false, true]) {
  test(`resuming a failed regeneration preserves undo and a concurrent report when the retry ${retryFails ? 'fails' : 'succeeds'}`, async t => {
    let mainCalls = 0;
    let finishRetry!: (response: Response) => void;
    const {nexus, channel} = await setup([user('initial'), assistant('old reply'), user('later'), assistant('later reply')],
      async (_url, init) => {
        const body = JSON.parse(String(init?.body)) as {messages: {role: string; content: unknown}[]};
        if (body.messages.some(message => message.role === 'user' && String(message.content).includes('new work goal'))) {
          return answer('work completed');
        }
        mainCalls++;
        if (mainCalls === 1) return Response.json({error: {message: 'initial failure'}}, {status: 400});
        if (mainCalls === 2) return new Promise(resolve => { finishRetry = resolve; });
        return answer('report received');
      }, undefined, {desktop: true});
    t.after(() => { finishRetry?.(answer('released')); return nexus.close(); });
    const original = await channel.call<HistoryPage>('history.list', {});
    await channel.call('history.regenerate', {messageId: '1', version: 7});
    const failed = await waitRun(channel, run => run.status === 'failed');
    assert(failed.canUndo);
    await channel.call('run.control', {action: 'resume'});
    await waitRun(channel, run => run.status === 'running' && mainCalls === 2);
    const work = await channel.call<{id: string}>('run.create', {title: 'new work', text: 'new work goal'});
    await waitRun(channel, run => run.inbox.some(message => message.source?.workEvent?.runId === work.id));
    finishRetry(retryFails ? Response.json({error: {message: 'retry failed'}}, {status: 400}) : answer('retry completed'));
    if (retryFails) {
      const failedAgain = await waitRun(channel, run => run.status === 'failed');
      assert.match(failedAgain.error ?? '', /retry failed/);
      await channel.call('run.control', {action: 'resume'});
    }
    const done = await waitRun(channel, run => run.status === 'idle' && !run.inbox.length
      && run.history.some(message => message.source?.workEvent?.runId === work.id));
    assert(done.canUndo);
    await channel.call('history.undo');
    const restored = await channel.call<HistoryPage>('history.list', {});
    assert.deepEqual(restored.messages.slice(0, original.messages.length), original.messages);
    assert.equal(restored.messages.filter(message => message.source?.workEvent?.runId === work.id).length, 1);

  });
}

test('pausing and resuming an in-flight regeneration retains undo', async t => {
  let calls = 0;
  let finishFirst!: (response: Response) => void;
  const {nexus, channel} = await setup([user('initial'), assistant('old reply')], async () => {
    calls++;
    if (calls === 1) return new Promise(resolve => { finishFirst = resolve; });
    return answer('resumed reply');
  });
  t.after(() => { finishFirst?.(answer('late')); return nexus.close(); });
  await channel.call('history.regenerate');
  await waitRun(channel, run => run.status === 'running' && calls === 1);
  await channel.call('run.control', {action: 'pause'});
  finishFirst(answer('late'));
  await channel.call('run.control', {action: 'resume'});
  const done = await waitRun(channel, run => run.status === 'idle' && run.history.at(-1)?.text === 'resumed reply');
  assert(done.canUndo);
  await channel.call('history.undo');
  assert.deepEqual((await channel.call<HistoryPage>('history.list', {})).messages.map(message => message.text),
    ['initial', 'old reply']);
});

test('a new owner message after stopping regeneration remains outside any undo backup', async t => {
  let calls = 0;
  let finishFirst!: (response: Response) => void;
  const {nexus, channel} = await setup([user('initial'), assistant('old reply')], async (_url, init) => {
    calls++;
    if (calls === 1) return new Promise(resolve => { finishFirst = resolve; });
    const body = JSON.parse(String(init?.body)) as {messages: {role: string; content: unknown}[]};
    assert(body.messages.some(message => message.role === 'user' && message.content === 'new message'));
    return answer('new reply');
  });
  t.after(() => { finishFirst?.(answer('late')); return nexus.close(); });
  await channel.call('history.regenerate');
  await waitRun(channel, run => run.status === 'running' && calls === 1);
  await channel.call('run.control', {action: 'stop'});
  finishFirst(answer('late'));
  await channel.call('input', {text: 'new message'});
  const done = await waitRun(channel, run => run.status === 'idle' && run.history.at(-1)?.text === 'new reply');
  assert.equal(done.canUndo, false);
  await assert.rejects(channel.call('history.undo'), /没有可撤销/);
});

test('SQLite undo restores the prior history atomically after a failed attempt', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'nexus-regenerate-'));
  const database = new SqliteStorage(join(directory, 'state.sqlite'));
  let failNext = false;
  const store: Storage = {
    get: key => database.get(key), list: (prefix, newest, before) => database.list(prefix, newest, before),
    range: (start, end) => database.range(start, end),
    set: entries => {
      if (!failNext) return database.set(entries);
      failNext = false;
      return database.set([...entries, [null as unknown as string, 'force a transaction failure']]);
    },
  };
  const {nexus, channel} = await setup([user('initial'), assistant('old reply')], async () => answer('replacement'), undefined, {store});
  t.after(async () => {await nexus.close(); database.close(); await rm(directory, {recursive: true, force: true});});
  const original = await channel.call<HistoryPage>('history.list', {});
  await channel.call('history.regenerate', {messageId: '1', version: 7});
  await waitRun(channel, run => run.status === 'idle' && run.canUndo);
  const before = await channel.call<HistoryPage>('history.list', {});
  failNext = true;
  await assert.rejects(channel.call('history.undo'));
  assert.deepEqual(await channel.call<HistoryPage>('history.list', {}), before);
  await channel.call('history.undo');
  assert.deepEqual((await channel.call<HistoryPage>('history.list', {})).messages, original.messages);
});
