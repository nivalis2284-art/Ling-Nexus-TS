import assert from 'node:assert/strict';
import test from 'node:test';
import {setTimeout as delay} from 'node:timers/promises';
import {Runs, makeSource, type RunServices} from '../src/core/runs.js';
import {historyPrefix, historyRows} from '../src/core/history.js';
import {fileChangeKey, changeSummaryKey, saveFileChanges} from '../src/core/file-changes.js';
import {row, Serial, type Storage} from '../src/core/storage.js';
import type {History, RunView, Tool} from '../src/core/types.js';
import type {Message, ModelProfile} from '../src/model/index.js';

class Memory implements Storage {
  readonly values = new Map<string, string>();
  async get(key: string) { return this.values.get(key) ?? null; }
  async list(prefix: string, newest?: number, before?: string): Promise<[string, string][]> {
    const rows = [...this.values].filter(([key]) => key.startsWith(prefix) && (!before || key < before)).sort(([a], [b]) => a.localeCompare(b));
    return newest === undefined ? rows : rows.slice(-newest);
  }
  async set(rows: [string, string | null][]) { for (const [key, value] of rows) value === null ? this.values.delete(key) : this.values.set(key, value); }
}
const profile: ModelProfile = {id: 'test', protocol: 'openai_chat_completions', model: 'test', baseUrl: 'https://example.test/v1', contextWindow: 64_000, maxOutputTokens: 1_024};
const source = makeSource('owner', 'test');
const reply = (text: string, thinking?: string) => ({role: 'assistant' as const, text, calls: [], thinking});
const call = (name: string, args: Record<string, unknown> = {}) => ({role: 'assistant' as const, text: '', calls: [{id: crypto.randomUUID(), name, args}]});
const tool = (name: string, execute: Tool['execute'], readOnly = true): Tool => ({name, execute, readOnly, mutatesWorkspace: !readOnly, description: name, inputSchema: {type: 'object'}});
function services(generate: RunServices['generate'], extra: Tool[] = []): RunServices {
  return {settings: () => ({mode: 'allow', workspace: '/work', principles: ''}), tools: () => extra, profile: () => profile,
    generate, prompt: async () => ({static: [], dynamic: []}), hook: async () => {}, change: () => {}};
}
async function until<T>(read: () => T | undefined, label: string): Promise<T> {
  for (let i = 0; i < 800; i++) { const value = read(); if (value !== undefined) return value; await delay(5); }
  throw new Error(`Timed out: ${label}`);
}
function gate() {
  let resolve!: () => void, reject!: (reason?: unknown) => void;
  const promise = new Promise<void>((done, fail) => {resolve = done; reject = fail;});
  return {promise, resolve, reject};
}
const current = (runs: Runs, id: string) => runs.view(runs.get(id));
const status = (runs: Runs, id: string, wanted: RunView['status']) => until(() => {
  const view = current(runs, id); return view.status === wanted ? view : undefined;
}, `${id} ${wanted}`);
function paired(messages: {role: string; calls?: {id: string}[]; results?: {id: string}[]}[]) {
  for (let i = 0; i < messages.length; i++) {
    const message = messages[i];
    if (message.role === 'assistant' && message.calls?.length) {
      assert.equal(messages[i + 1]?.role, 'tool');
      assert.deepEqual(messages[i + 1]?.results?.map(result => result.id), message.calls.map(item => item.id));
    }
  }
}

test('work_update retains structured progress and a natural final reply completes work', async t => {
  const store = new Memory(); let workId = ''; let count = 0; const requests: string[][] = [];
  const svc = services(async (_model, input, meta) => {
    if (meta.runId !== workId) return reply('event received');
    requests.push(input.tools.map(item => item.name));
    if (++count === 1) return call('work_update', {summary: 'investigated', decisions: ['use A'], steps: [{content: 'check', status: 'completed', verification: 'verified', evidence: ['test passed']}]});
    return reply('actual result');
  });
  const runs = new Runs(store, new Serial(), svc); t.after(() => runs.close()); await runs.load('/work');
  workId = await runs.create('work', '/work', 'Investigation', 'find evidence', source, undefined, undefined, false, [], [], 'read only');
  runs.kick(); const done = await status(runs, workId, 'done');
  assert.equal(done.result, 'actual result');
  assert.equal(done.work?.summary, 'investigated');
  assert.deepEqual(done.work?.decisions, ['use A']);
  assert.deepEqual(done.work?.steps[0], {content: 'check', status: 'completed', verification: 'verified', evidence: ['test passed']});
  assert(requests.every(names => names.includes('work_update') && !names.includes('work_finish')));
  paired((await runs.history(workId, undefined, 100)).messages);
  await runs.settled(); await runs.manageWork(workId, true); await runs.close();
  const restored = new Runs(store, new Serial(), svc); t.after(() => restored.close()); await restored.load('/work');
  assert.equal(restored.workViews(true).find(view => view.id === workId)?.result, 'actual result');
});

for (const ending of ['paused', 'cancelled', 'failed', 'done'] as const) {
  test(`child ${ending} immediately wakes its waiting parent with an event`, async t => {
    let parent = '', child = '', finish!: () => void, fail!: () => void, started = false, parentCalls = 0;
    const wait = tool('subagent_wait', async () => null);
    const svc = services(async (_model, input, meta) => {
      if (meta.runId === parent) return ++parentCalls === 1 ? call('subagent_wait', {runId: child}) : reply(`parent saw ${ending}`);
      if (meta.runId !== child) return reply('event received');
      return new Promise((resolve, reject) => {
        started = true; finish = () => resolve(reply('child result')); fail = () => reject(new Error('child failed'));
        input.signal?.addEventListener('abort', () => reject(input.signal?.reason), {once: true});
      });
    }, [wait]);
    const runs = new Runs(new Memory(), new Serial(), svc); t.after(() => runs.close()); await runs.load('/work');
    parent = await runs.create('work', '/work', 'Parent', 'wait for child', source);
    child = await runs.create('child', '/work', 'Child', 'investigate', source, undefined, parent);
    runs.kick(); await status(runs, parent, 'waiting'); await until(() => started || undefined, 'child started');
    if (ending === 'paused') await runs.control(child, 'pause');
    else if (ending === 'cancelled') await runs.control(child, 'stop');
    else if (ending === 'failed') fail(); else finish();
    await status(runs, child, ending);
    const result = await status(runs, parent, 'done'); assert.equal(result.result, `parent saw ${ending}`);
    const history = (await runs.history(parent, undefined, 100)).messages;
    assert(history.some(message => message.source?.workEvent?.runId === child && message.source.workEvent.status === ending));
    paired(history);
  });
}

test('default unlimited budget allows repeated identical reads and errors without pausing', async t => {
  for (const failing of [false, true]) {
    let id = '', calls = 0;
    const fixture = tool('inspect', async () => { if (failing) throw new Error('same error'); return 'same output'; });
    const svc = services(async (_model, _input, meta) => {
      if (meta.runId !== id) return reply('event');
      return ++calls <= 55 ? call('inspect') : reply('finished');
    }, [fixture]);
    const runs = new Runs(new Memory(), new Serial(), svc); t.after(() => runs.close()); await runs.load('/work');
    id = await runs.create('work', '/work', 'Repeat', 'repeat calls', source); runs.kick();
    assert.equal((await status(runs, id, 'done')).result, 'finished'); assert.equal(calls, 56);
    paired((await runs.history(id, undefined, 200)).messages);
  }
});

test('configured budget counts generation, not provider retries or compaction', async t => {
  const store = new Memory(); const history: History[] = [];
  for (let i = 0; i < 4; i++) history.push({role: 'user', text: 'old request '.repeat(100)}, reply('old answer '.repeat(100)));
  await store.set([row('run:main', {id: 'main', scope: 'main', title: 'main', workspace: '/work', created: 1, status: 'idle', steps: 0, inbox: [], historyCount: history.length}), ...historyRows(historyPrefix('main'), history, 0)]);
  let generations = 0, compactions = 0, retryCallbacks = 0;
  const svc = services(async (_model, input, meta) => {
    if (meta.purpose === 'compaction') { compactions++; return reply('summary of prior turns'); }
    generations++;
    for (let i = 0; i < 2; i++) { await input.beforeRetry?.(); input.onRetry?.(Date.now()); retryCallbacks++; }
    return call('inspect');
  }, [tool('inspect', async () => 'ok')]);
  svc.settings = () => ({mode: 'allow', workspace: '/work', principles: '', stepBudget: 1});
  svc.profile = () => ({...profile, contextWindow: 4_000, maxOutputTokens: 500});
  const runs = new Runs(store, new Serial(), svc); t.after(() => runs.close()); await runs.load('/work');
  await runs.input('main', 'new question', source); runs.kick();
  const paused = await status(runs, 'main', 'paused');
  assert.match(paused.error ?? '', /额度/); assert.equal(generations, 1); assert.equal(retryCallbacks, 2); assert(compactions > 0);
  paired((await runs.history('main', undefined, 100)).messages);
});

test('after_model_call sees committed replies and a failing hook cannot discard them', async t => {
  const store = new Memory(); let generations = 0, hooks = 0;
  const svc = services(async () => ++generations === 1 ? call('inspect') : reply('durable answer'), [tool('inspect', async () => 'ok')]);
  svc.hook = async name => {
    if (name !== 'after_model_call') return;
    hooks++;
    const rows = await store.list(historyPrefix('main'));
    const last = JSON.parse(rows.at(-1)![1]); assert.equal(last.role, 'assistant');
    if (hooks === 1) assert.equal(last.calls[0].name, 'inspect'); else assert.equal(last.text, 'durable answer');
    throw new Error('broken plugin');
  };
  const runs = new Runs(store, new Serial(), svc); t.after(() => runs.close()); await runs.load('/work');
  await runs.input('main', 'hello', source); runs.kick();
  await until(() => current(runs, 'main').history.some(message => message.text === 'durable answer') || undefined, 'durable answer');
  assert.equal(hooks, 2); paired((await runs.history('main', undefined, 100)).messages);
});

test('unbounded workers run concurrently and subagents may nest five levels', async t => {
  let started = 0;
  const svc = services(async (_model, input, meta) => {
    if (meta.scope === 'main') return reply('event');
    started++;
    return new Promise((_resolve, reject) => input.signal?.addEventListener('abort', () => reject(input.signal?.reason), {once: true}));
  });
  const runs = new Runs(new Memory(), new Serial(), svc); t.after(() => runs.close()); await runs.load('/work');
  for (let i = 0; i < 6; i++) await runs.create('work', '/work', `work ${i}`, 'work', source);
  let parent = await runs.create('work', '/work', 'root', 'work', source);
  for (let depth = 1; depth <= 5; depth++) parent = await runs.create('child', '/work', `depth ${depth}`, 'work', source, undefined, parent);
  await assert.rejects(runs.create('child', '/work', 'too deep', 'work', source, undefined, parent), /五层/);
  runs.kick(); await until(() => started >= 12 || undefined, 'all workers started');
});

test('running shell never holds the file-write lock across a child write or wait', async t => {
  let parent = '', child = '', releaseShell!: () => void, wrote = false, shellStarted = false, parentRequests = 0;
  const shell = tool('shell', async () => { shellStarted = true; await new Promise<void>(resolve => { releaseShell = resolve; }); return 'shell done'; }, false);
  const write = tool('write', async () => { wrote = true; return 'written'; }, false);
  const wait = tool('subagent_wait', async () => null);
  const svc = services(async (_model, _input, meta) => {
    if (meta.runId === parent) return ++parentRequests === 1 ? call('shell') : call('subagent_wait', {runId: child});
    if (meta.runId === child) return wrote ? reply('child done') : call('write', {path: 'x'});
    return reply('event');
  }, [shell, write, wait]);
  svc.workspaceKey = async value => value;
  const runs = new Runs(new Memory(), new Serial(), svc); t.after(() => { releaseShell?.(); return runs.close(); }); await runs.load('/work');
  parent = await runs.create('work', '/work', 'parent', 'run command', source);
  child = await runs.create('child', '/work', 'child', 'write file', source, undefined, parent);
  runs.kick(); await until(() => shellStarted || undefined, 'shell started');
  await until(() => wrote || undefined, 'child wrote while shell still running');
  assert.equal(current(runs, parent).status, 'running');
  releaseShell(); await status(runs, child, 'done');
  await runs.control(parent, 'stop');
});

test('an interrupted read-only tool resumes by default and warns only when configured', async t => {
  for (const confirm of [false, true]) {
    const store = new Memory();
    await store.set([row('run:main', {id: 'main', scope: 'main', title: 'main', workspace: '/work', created: 1, status: 'running', steps: 0,
      turnStart: 0, inbox: [], historyCount: 1, batch: {assistant: call('inspect'), results: [], current: {id: 'x', phase: 'executing', at: 1, readOnly: true}}}),
      ...historyRows(historyPrefix('main'), [{role: 'user', text: 'go'}], 0)]);
    const svc = services(async () => reply('continued')); svc.confirmResumeAfterRestart = confirm;
    const runs = new Runs(store, new Serial(), svc); t.after(() => runs.close()); await runs.load('/work');
    assert.equal(current(runs, 'main').status, confirm ? 'paused' : 'queued');
    assert.equal(current(runs, 'main').uncertainOutcome, undefined);
    paired((await runs.history('main', undefined, 20)).messages);
    if (!confirm) { runs.kick(); await until(() => current(runs, 'main').history.some(message => message.text === 'continued') || undefined, 'continued'); }
  }
});

test('remembered approval covers writes in one directory and shell command prefixes', async t => {
  for (const name of ['write', 'shell'] as const) {
    let calls = 0, executions = 0;
    const operation = tool(name, async () => { executions++; return 'done'; }, false);
    operation.approvalPreview = async () => ({text: 'preview', truncated: false, versions: {'src/a': 'old'}});
    const svc = services(async () => {
      calls++;
      if (calls === 1) return call(name, name === 'write' ? {path: 'src/a', content: 'a'} : {command: 'git status'});
      if (calls === 2) return call(name, name === 'write' ? {path: 'src/b', content: 'b'} : {command: 'git status --short'});
      return reply('finished');
    }, [operation]);
    svc.settings = () => ({mode: 'ask', workspace: '/work', principles: ''});
    svc.permissionTarget = async (_workspace, toolName, args) => toolName === 'write' ? {targets: [String(args.path)]} : undefined;
    const runs = new Runs(new Memory(), new Serial(), svc); t.after(() => runs.close()); await runs.load('/work');
    await runs.input('main', 'do work', source); runs.kick();
    const pending = (await status(runs, 'main', 'approval')).pending!;
    assert.equal(pending.canRemember, true); assert.equal(pending.writePreview?.text, 'preview');
    await runs.decide('main', pending.id, 'approval', true, true); runs.kick();
    await until(() => current(runs, 'main').history.some(message => message.text === 'finished') || undefined, `${name} finished`);
    assert.equal(executions, 2);
  }
});

test('steering waits for the current tool, skips its remaining batch, and leaves follow-up for the next turn', async t => {
  const releaseTool = gate(), releaseSteeredReply = gate(), releaseFollowUpReply = gate();
  let toolStarted = false, skippedExecutions = 0, generation = 0;
  const requests: {turnId?: string; messages: Message[]}[] = [];
  const first = tool('first', async () => { toolStarted = true; await releaseTool.promise; return 'first result'; });
  const remaining = tool('remaining', async () => { skippedExecutions++; return 'should not execute'; });
  let runs!: Runs;
  const svc = services(async (_model, input) => {
    requests.push({turnId: current(runs, 'main').turnId, messages: structuredClone(input.messages)});
    if (++generation === 1) return {role: 'assistant' as const, text: '', calls: [
      {id: 'first-call', name: 'first', args: {}}, {id: 'remaining-one', name: 'remaining', args: {}},
      {id: 'remaining-two', name: 'remaining', args: {}},
    ]};
    if (generation === 2) { await releaseSteeredReply.promise; return reply('steered turn finished'); }
    if (generation === 3) { await releaseFollowUpReply.promise; return reply('follow-up finished'); }
    throw new Error('unexpected model request');
  }, [first, remaining]);
  runs = new Runs(new Memory(), new Serial(), svc);
  t.after(() => { releaseTool.resolve(); releaseSteeredReply.resolve(); releaseFollowUpReply.resolve(); return runs.close(); });
  await runs.load('/work');
  await runs.input('main', 'initial request', source); runs.kick();
  await until(() => toolStarted || undefined, 'first tool started');
  const turnId = current(runs, 'main').turnId;
  assert(turnId);
  await runs.input('main', 'queued follow-up', source, [], [], [], {delivery: 'after_turn'});
  await runs.input('main', 'steer this turn', source, [], [], [], {delivery: 'steer', expectedTurnId: turnId});
  assert.equal(current(runs, 'main').turnId, turnId);
  assert.deepEqual(current(runs, 'main').inbox.map(message => message.delivery), ['after_turn', 'steer']);
  releaseTool.resolve();
  await until(() => requests.length >= 2 || undefined, 'steered model request');

  assert.equal(requests[1].turnId, turnId);
  assert(requests[1].messages.some(message => message.role === 'user' && message.text === 'steer this turn'));
  assert(!requests[1].messages.some(message => message.role === 'user' && message.text === 'queued follow-up'));
  const toolResults = requests[1].messages.find(message => message.role === 'tool');
  assert(toolResults?.role === 'tool');
  assert.deepEqual(toolResults.results.map(result => result.id), ['first-call', 'remaining-one', 'remaining-two']);
  assert.equal(toolResults.results[0].content, 'first result');
  assert.notEqual(toolResults.results[0].error, true);
  assert(toolResults.results.slice(1).every(result => result.error === true));
  assert.equal(skippedExecutions, 0);
  const committed = (await runs.history('main', undefined, 100)).messages.flatMap(message => message.results ?? []);
  assert.equal(committed.find(result => result.id === 'first-call')?.content, 'first result');
  assert.equal(committed.find(result => result.id === 'remaining-one')?.error, true);
  assert.equal(committed.find(result => result.id === 'remaining-two')?.error, true);

  releaseSteeredReply.resolve();
  await until(() => requests.length >= 3 || undefined, 'follow-up model request');
  assert(requests[2].turnId);
  assert.notEqual(requests[2].turnId, turnId);
  assert.equal(requests[2].messages.findLast(message => message.role === 'user')?.text, 'queued follow-up');
  await assert.rejects(runs.input('main', 'stale steering', source, [], [], [], {delivery: 'steer', expectedTurnId: turnId}));
  releaseFollowUpReply.resolve();
  const done = await status(runs, 'main', 'idle');
  assert.equal(done.turnId, undefined);
  const history = (await runs.history('main', undefined, 100)).messages;
  assert(!history.some(message => message.text === 'stale steering'));
  const firstReply = history.findIndex(message => message.text === 'steered turn finished');
  const followUp = history.findIndex(message => message.text === 'queued follow-up');
  assert(firstReply >= 0 && followUp > firstReply);
  paired(history);
});

test('owner input cancels a pending question and pairs interrupted tool results', async t => {
  let count = 0;
  const question = tool('ask_owner', async () => null);
  const svc = services(async () => ++count === 1 ? call('ask_owner', {question: 'continue?'}) : reply('new input handled'), [question]);
  const runs = new Runs(new Memory(), new Serial(), svc); t.after(() => runs.close()); await runs.load('/work');
  await runs.input('main', 'initial', source); runs.kick();
  const pending = (await status(runs, 'main', 'question')).pending!;
  await runs.input('main', 'additional input', source); runs.kick();
  await assert.rejects(runs.decide('main', pending.id, 'question', 'yes'), /请求已处理/);
  await until(() => current(runs, 'main').history.some(message => message.text === 'new input handled') || undefined, 'new input delivered');
  const history = (await runs.history('main', undefined, 30)).messages;
  assert(history.some(message => message.results?.some(result => result.error && result.content.includes('中断'))));
  paired(history);
});

test('explicit deny prevents ask_owner from raising a question', async t => {
  let calls = 0;
  const svc = services(async () => ++calls === 1 ? call('ask_owner', {question: 'denied?'}) : reply('continued'), [tool('ask_owner', async () => null)]);
  svc.settings = () => ({mode: 'allow', workspace: '/work', principles: '', permissionRules: [{tool: 'ask_owner', pattern: '*', action: 'deny'}]});
  const runs = new Runs(new Memory(), new Serial(), svc); t.after(() => runs.close()); await runs.load('/work');
  await runs.input('main', 'start', source); runs.kick();
  await until(() => current(runs, 'main').history.some(message => message.text === 'continued') || undefined, 'denied question result');
  const history = (await runs.history('main', undefined, 30)).messages;
  assert(history.some(message => message.results?.some(result => result.error && result.content.includes('拒绝')))); paired(history);
});

test('a model without explicit capabilities receives tools and image attachments', async t => {
  let observedTools = false, observedImage = false;
  const svc = services(async (_model, input) => {
    observedTools = input.tools.some(item => item.name === 'inspect');
    observedImage = input.messages.some(message => message.role === 'user' && Boolean(message.attachments?.length));
    return {...reply('', 'thinking only'), incomplete: true};
  }, [tool('inspect', async () => 'ok')]);
  const runs = new Runs(new Memory(), new Serial(), svc); t.after(() => runs.close()); await runs.load('/work');
  await runs.input('main', 'picture', source, [{id: crypto.randomUUID(), name: 'x.png', mediaType: 'image/png', size: 1, data: 'YQ=='}]);
  runs.kick(); await until(() => current(runs, 'main').history.some(message => message.thinking === 'thinking only') || undefined, 'thinking reply');
  assert(observedTools); assert(observedImage);
  assert.equal((await runs.history('main', undefined, 10)).messages.find(message => message.thinking === 'thinking only')?.incomplete, true);
});

test('pausing or stopping retains owner input and partial output across reload', async t => {
  for (const [action, withQueue] of [['pause', true], ['stop', true], ['stop', false]] as const) {
    let attempts = 0, started = false;
    const svc = services(async (_model, input) => {
      if (++attempts > 1) {
        assert(input.messages.some(message => message.role === 'user' && message.text === 'go'));
        assert.equal(input.messages.some(message => message.role === 'user' && message.text.includes('keep this')), withQueue);
        assert(!input.messages.some(message => message.role === 'user' && message.text === 'discard just this one'));
        return reply('continued');
      }
      return new Promise((_resolve, reject) => {
        started = true; input.onDelta?.('partial text');
        input.signal?.addEventListener('abort', () => reject(input.signal?.reason), {once: true});
      });
    });
    const store = new Memory();
    const runs = new Runs(store, new Serial(), svc); t.after(() => runs.close()); await runs.load('/work');
    await runs.input('main', 'go', source); runs.kick(); await until(() => started || undefined, 'started');
    const attachment = {id: crypto.randomUUID(), name: 'note.txt', mediaType: 'text/plain', size: 3, data: 'YWJj'};
    if (withQueue) {
      await runs.input('main', 'keep this', source, [attachment]);
      await runs.input('main', 'discard just this one', source);
    }
    await runs.control('main', action);
    await runs.close();
    const restored = new Runs(store, new Serial(), svc); t.after(() => restored.close()); await restored.load('/work');
    restored.kick();
    const stopped = current(restored, 'main');
    assert.equal(stopped.status, action === 'stop' ? 'cancelled' : 'paused');
    assert.equal(stopped.canResume, true);
    assert.equal(stopped.interruptedOutput, undefined);
    assert.equal(attempts, 1);
    assert.equal(stopped.history.filter(message => message.text === 'partial text' && message.incomplete).length, 1);
    if (withQueue) {
      assert.deepEqual(stopped.inbox.map(item => item.text), ['keep this', 'discard just this one']);
      await restored.removeQueued('main', stopped.inbox[1].id!);
      assert.equal((await restored.attachment('main', attachment.id)).data, attachment.data);
    } else assert.deepEqual(stopped.inbox, []);
    await restored.control('main', 'resume'); restored.kick();
    await until(() => current(restored, 'main').history.some(message => message.text === 'continued') || undefined, 'resumed');
  }
});

test('a completed side effect with an unsaved result pauses for verification', async t => {
  let writes = 0, generated = 0;
  class LostResult extends Memory {
    override async set(rows: [string, string | null][]) {
      if (rows.some(([key, value]) => key.startsWith(historyPrefix('main')) && value?.includes('"content":"fixture receipt"'))) {
        throw new Error('unable to save the receipt');
      }
      await super.set(rows);
    }
  }
  const writer = tool('fixture_write', async () => { writes++; return 'fixture receipt'; }, false);
  const svc = services(async () => ++generated === 1 ? call('fixture_write') : reply('continued'), [writer]);
  const runs = new Runs(new LostResult(), new Serial(), svc); t.after(() => runs.close()); await runs.load('/work');
  await runs.input('main', 'write once', source);
  runs.kick();
  const paused = await status(runs, 'main', 'paused');
  assert.equal(paused.uncertainOutcome, true);
  assert.equal(paused.history.find(item => item.role === 'tool')?.results?.[0].outcome, 'unknown');
  assert.equal(generated, 1);
  await assert.rejects(runs.control('main', 'resume'), /核验/);
  await runs.control('main', 'resume', true); runs.kick();
  assert.equal((await status(runs, 'main', 'idle')).result, 'continued');
  assert.equal(writes, 1);
});

test('a truncated work reply keeps its text and runs no calls until an explicit continuation', async t => {
  let id = '', attempts = 0, effects = 0;
  const change = tool('fixture_change', async () => { effects++; return 'recorded'; }, false);
  const svc = services(async (_model, input, meta) => {
    if (meta.runId !== id) return reply('work event received');
    if (++attempts === 1) return {...call('fixture_change'), text: 'partial work before the tool choice', incomplete: true};
    assert(!input.messages.some(message => message.role === 'assistant' && message.calls.length));
    assert(!input.messages.some(message => message.role === 'tool'));
    return reply('finished work');
  }, [change]);
  const runs = new Runs(new Memory(), new Serial(), svc); t.after(() => runs.close()); await runs.load('/work');
  id = await runs.create('work', '/work', 'Fixture work', 'finish the work', source);
  runs.kick();
  const paused = await status(runs, id, 'paused');
  assert.equal(paused.result, undefined);
  assert.equal(paused.canResume, true);
  assert.equal(effects, 0);
  const history = (await runs.history(id, undefined, 20)).messages;
  assert(history.some(message => message.text === 'partial work before the tool choice' && message.incomplete));
  assert(!history.some(message => message.calls?.length));
  const main = current(runs, 'main');
  const events = [...main.history, ...main.inbox].flatMap(message => message.source?.workEvent ?? []);
  assert(events.some(event => event.runId === id && event.status === 'paused'));
  assert(!events.some(event => event.runId === id && event.status === 'done'));
  await runs.control(id, 'resume'); runs.kick();
  assert.equal((await status(runs, id, 'done')).result, 'finished work');
});

test('a truncated summary never replaces fitting original history', async t => {
  const store = new Memory(), history: History[] = [];
  for (let i = 0; i < 4; i++) history.push({role: 'user', text: 'prior request ' + '脉'.repeat(380)}, reply('prior reply ' + '络'.repeat(380)));
  await store.set([row('run:main', {id: 'main', scope: 'main', title: 'main', workspace: '/work',
    created: 1, status: 'idle', steps: 0, inbox: [], historyCount: history.length}), ...historyRows(historyPrefix('main'), history, 0)]);
  let summaries = 0;
  const svc = services(async (_model, input, meta) => {
    if (meta.purpose === 'compaction') { summaries++; return {...reply('unusable half-summary'), incomplete: true}; }
    assert.equal(input.messages.filter(message => message.role === 'user' && message.text.startsWith('prior request')).length, 4);
    assert(!input.system.dynamic.some(text => text.includes('unusable half-summary')));
    return reply('done');
  });
  svc.profile = () => ({...profile, contextWindow: 3950, maxOutputTokens: 500});
  const runs = new Runs(store, new Serial(), svc); t.after(() => runs.close()); await runs.load('/work');
  await runs.input('main', 'current request', source);
  runs.kick();
  await until(() => current(runs, 'main').history.some(message => message.text === 'done') || undefined, 'reply retained');
  assert.equal(summaries, 1);
  assert.equal(runs.context('main')?.checkpoint, undefined);
});

test('an approved tool revision must still match at execution', async t => {
  let revision = 'version one';
  const calls: string[] = [];
  const svc = services(async (_model, input) => input.messages.some(message => message.role === 'tool') ? reply('done') : call('fixture'));
  svc.settings = () => ({mode: 'ask', workspace: '/work', principles: ''});
  svc.tools = () => [{...tool('fixture', async () => { calls.push(revision); return revision; }, false), revision}];
  const runs = new Runs(new Memory(), new Serial(), svc); t.after(() => runs.close()); await runs.load('/work');
  await runs.input('main', 'use fixture', source);
  runs.kick();
  const older = (await status(runs, 'main', 'approval')).pending!;
  revision = 'version two';
  await runs.decide('main', older.id, 'approval', true, true); runs.kick();
  const newer = (await status(runs, 'main', 'approval')).pending!;
  assert.notEqual(newer.id, older.id);
  assert.deepEqual(calls, []);
  await runs.decide('main', newer.id, 'approval', true); runs.kick();
  await status(runs, 'main', 'idle');
  assert.deepEqual(calls, ['version two']);
});

test('a writer evaluates the current permission rule once it acquires the workspace lock', async t => {
  const started = gate(), release = gate(), queued = gate();
  let first = '', second = '', denied = false, writes = 0, locking = 0;
  const writer = tool('fixture_write', async (_args, ctx) => {
    if (ctx.runId === first) { started.resolve(); await release.promise; }
    else writes++;
    return 'written';
  }, false);
  const svc = services(async (_model, input, meta) => meta.scope === 'main' || input.messages.some(message => message.role === 'tool')
    ? reply('finished') : call('fixture_write'), [writer]);
  svc.workspaceKey = async value => { if (++locking === 2) queued.resolve(); return value; };
  svc.settings = () => ({mode: 'allow', workspace: '/work', principles: '',
    permissionRules: denied ? [{tool: 'fixture_write', pattern: '*', action: 'deny'}] : []});
  const runs = new Runs(new Memory(), new Serial(), svc); t.after(() => { release.resolve(); return runs.close(); }); await runs.load('/work');
  first = await runs.create('work', '/work', 'first', 'write', source);
  runs.kick(); await started.promise;
  second = await runs.create('work', '/work', 'second', 'write', source);
  runs.kick(); await queued.promise;
  denied = true;
  release.resolve();
  await status(runs, second, 'done');
  assert.equal(writes, 0);
  assert.match((await runs.history(second, undefined, 10)).messages.find(message => message.role === 'tool')!.results![0].content, /权限规则拒绝/);
});

test('nested work archive and restore includes all descendants', async t => {
  const runs = new Runs(new Memory(), new Serial(), services(async () => reply('done'))); t.after(() => runs.close()); await runs.load('/work');
  const root = await runs.create('work', '/work', 'root', 'work', source);
  const child = await runs.create('child', '/work', 'child', 'work', source, undefined, root);
  const grandchild = await runs.create('child', '/work', 'grandchild', 'work', source, undefined, child);
  await runs.control(root, 'pause'); await runs.manageWork(root, true);
  assert([root, child, grandchild].every(id => runs.workViews(true).some(item => item.id === id)));
  await runs.restoreWork(root);
  assert([root, child, grandchild].every(id => runs.workViews(false).some(item => item.id === id)));
});

test('a work completes by final reply even with a running command and unwaited child', async t => {
  let root = '', childStarted = false, requests = 0;
  const shell = tool('shell', async () => ({status: 'running', id: 'background'}), false);
  const inspect = tool('inspect', async () => 'inspected');
  const svc = services(async (_model, input, meta) => {
    if (meta.runId === root) {
      if (++requests === 1) return {role: 'assistant' as const, text: '', calls: [
        {id: 'shell', name: 'shell', args: {}}, {id: 'inspect', name: 'inspect', args: {}}]};
      return reply('finished despite background work');
    }
    if (meta.scope === 'child') return new Promise((_resolve, reject) => {
      childStarted = true; input.signal?.addEventListener('abort', () => reject(input.signal?.reason), {once: true});
    });
    return reply('event');
  }, [shell, inspect]);
  const runs = new Runs(new Memory(), new Serial(), svc); t.after(() => runs.close()); await runs.load('/work');
  root = await runs.create('work', '/work', 'parent', 'run', source);
  await runs.create('child', '/work', 'child', 'continue', source, undefined, root);
  runs.kick(); await until(() => childStarted || undefined, 'child started');
  assert.equal((await status(runs, root, 'done')).result, 'finished despite background work');
  paired((await runs.history(root, undefined, 50)).messages);
});

test('paused main can switch workspace and can edit after an aborted request unwinds', async t => {
  let started = false, release!: () => void;
  const svc = services(async () => new Promise(resolve => { started = true; release = () => resolve(reply('late reply')); }));
  const runs = new Runs(new Memory(), new Serial(), svc); t.after(() => { release?.(); return runs.close(); }); await runs.load('/work');
  await runs.input('main', 'editable', source); runs.kick(); await until(() => started || undefined, 'request started');
  await runs.control('main', 'pause');
  await runs.workspace('/other', []); assert.equal(runs.currentWorkspace(), '/other');
  await assert.rejects(runs.editMessage(0, current(runs, 'main').historyVersion), /暂停主交流/);
  release(); await runs.settled();
  await runs.editMessage(0, current(runs, 'main').historyVersion);
  assert(!current(runs, 'main').history.some(message => message.text === 'editable'));
  assert(!current(runs, 'main').history.some(message => message.text === 'late reply'));
});

test('pausing a pending approval keeps assistant calls adjacent to their results', async t => {
  let count = 0;
  const write = tool('write', async () => 'written', false);
  const svc = services(async () => ++count === 1 ? call('write', {path: 'x'}) : reply('finished'), [write]);
  svc.settings = () => ({mode: 'ask', workspace: '/work', principles: ''});
  const runs = new Runs(new Memory(), new Serial(), svc); t.after(() => runs.close()); await runs.load('/work');
  await runs.input('main', 'write', source); runs.kick();
  const pending = (await status(runs, 'main', 'approval')).pending!;
  await runs.control('main', 'pause'); await runs.control('main', 'resume');
  assert.equal(current(runs, 'main').pending?.id, pending.id);
  await runs.decide('main', pending.id, 'approval', true); runs.kick();
  await until(() => current(runs, 'main').history.some(message => message.text === 'finished') || undefined, 'approved');
  paired((await runs.history('main', undefined, 30)).messages);
});

test('invalid paused edits preserve approval; a valid edit keeps queued owner input resumable', async t => {
  const write = tool('write', async () => 'written', false);
  const svc = services(async () => call('write', {path: 'x'}), [write]);
  svc.settings = () => ({mode: 'allow', workspace: '/work', principles: '', permissionRules: [{tool: 'write', pattern: '*', action: 'ask'}]});
  const runs = new Runs(new Memory(), new Serial(), svc); t.after(() => runs.close()); await runs.load('/work');
  await runs.input('main', 'write', source); runs.kick();
  const pending = (await status(runs, 'main', 'approval')).pending!;
  await runs.control('main', 'pause');
  await runs.settled();
  const version = current(runs, 'main').historyVersion;
  await assert.rejects(runs.editMessage(99, version), /只能编辑未压缩/);
  assert.equal(current(runs, 'main').pending?.id, pending.id);
  assert.equal(current(runs, 'main').history.length, 2);
  await runs.input('main', 'queued until resume', source);
  await runs.editMessage(0, version);
  const paused = current(runs, 'main');
  assert.equal(paused.status, 'paused');
  assert.equal(paused.pending, undefined);
  assert.equal(paused.inbox?.[0].text, 'queued until resume');
  paired(paused.history);
  assert.match(paused.history.at(-1)?.results?.[0].content ?? '', /历史已编辑/);
});

test('pausing five nested levels preserves waits and an independently paused branch', async t => {
  const children = new Map<string, string>();
  const started = gate(), resumed = gate(), finish = gate();
  let leaf = '', attempts = 0;
  const svc = services(async (_model, input, {runId}) => {
    if (runId === leaf) {
      if (++attempts === 1) {
        started.resolve();
        return new Promise((_resolve, reject) => input.signal?.addEventListener('abort', () => reject(input.signal?.reason), {once: true}));
      }
      resumed.resolve(); await finish.promise; return reply('leaf done');
    }
    const child = children.get(runId);
    return child && !input.messages.some(message => message.role === 'tool') ? call('subagent_wait', {runId: child}) : reply('done');
  }, [tool('subagent_wait', async () => null)]);
  const runs = new Runs(new Memory(), new Serial(), svc);
  t.after(() => { finish.resolve(); return runs.close(); }); await runs.load('/work');
  const root = await runs.create('work', '/work', 'root', 'run', source);
  const manual = await runs.create('child', '/work', 'manual', 'run', source, undefined, root);
  const manualChild = await runs.create('child', '/work', 'manual child', 'run', source, undefined, manual);
  await runs.control(manual, 'pause');
  leaf = root;
  for (let depth = 1; depth <= 5; depth++) {
    const child = await runs.create('child', '/work', `level ${depth}`, 'run', source, undefined, leaf);
    children.set(leaf, child);
    leaf = child;
  }
  runs.kick(); await started.promise;
  // The manually paused branch sends a status event. The root can consume it before waiting.
  for (const [parent, child] of children) assert.equal((await status(runs, parent, 'waiting')).waitingFor, child);
  await runs.control(root, 'pause');
  await runs.settled();
  for (const [parent, child] of children) assert.equal((await status(runs, parent, 'paused')).waitingFor, child);
  assert.equal(current(runs, leaf).status, 'paused');
  await runs.control(root, 'resume'); runs.kick();
  await resumed.promise;
  for (const [parent, child] of children) assert.equal((await status(runs, parent, 'waiting')).waitingFor, child);
  assert.equal(current(runs, manual).status, 'paused');
  assert.equal(current(runs, manualChild).status, 'paused');
  finish.resolve();
  await status(runs, root, 'done');
  await runs.control(manual, 'resume');
  assert.equal(current(runs, manualChild).status, 'queued');
});

test('permission lookup failure queued behind pause does not consume the tool batch', async t => {
  const paused = gate(), release = gate(), started = gate();
  const serial = new Serial(); let calls = 0, executions = 0, attempted = false;
  const inspect = tool('inspect', async () => { executions++; return 'executed after resume'; });
  const svc = services(async () => ++calls === 1 ? call('inspect') : reply('finished'), [inspect]);
  svc.permissionTarget = async () => {
    if (!attempted) {
      attempted = true;
      void serial.run(async () => { await release.promise; await runs.control('main', 'pause'); }).then(paused.resolve, paused.reject);
      started.resolve();
      throw new Error('stale lookup failure');
    }
  };
  const runs = new Runs(new Memory(), serial, svc); t.after(() => {release.resolve(); return runs.close();}); await runs.load('/work');
  await runs.input('main', 'inspect', source); runs.kick();
  await started.promise; await delay(0); release.resolve(); await paused.promise; await runs.settled();
  assert.equal(current(runs, 'main').history.at(-1)?.role, 'assistant');
  await serial.run(() => runs.control('main', 'resume')); runs.kick();
  await status(runs, 'main', 'idle');
  assert.equal(executions, 1);
  assert.equal(current(runs, 'main').history.find(message => message.role === 'tool')?.results?.[0].content, 'executed after resume');
});

test('file undo rechecks completion under the write lock and cannot re-create deleted records', async t => {
  const store = new Memory(), serial = new Serial();
  const svc = services(async () => reply('done'));
  svc.workspaceKey = async workspace => workspace;
  let calls = 0, entered = gate(), release = gate();
  svc.undoFileChanges = async () => {calls++; entered.resolve(); await release.promise; return undefined;};
  const runs = new Runs(store, serial, svc); t.after(() => {release.resolve(); return runs.close();}); await runs.load('/work');
  const id = await runs.create('work', '/work', 'files', 'go', source);
  await runs.control(id, 'pause');
  const record = (id: string) => ({id, workspace: '/work', at: Date.now(), changes: [{path: 'file', before: 'old', after: 'new'}]});
  const undo = (operation: string) => runs.undoFiles(id, operation, new AbortController().signal, {});
  await saveFileChanges(store, id, record('twice'));
  const first = undo('twice');
  await entered.promise;
  const duplicate = assert.rejects(undo('twice'), /找不到可撤销/);
  release.resolve();
  await Promise.all([first, duplicate]);
  assert.equal(calls, 1);

  entered = gate(); release = gate();
  await saveFileChanges(store, id, record('deleted'));
  const finishing = undo('deleted');
  await entered.promise;
  await serial.run(() => runs.manageWork(id, false));
  release.resolve(); await finishing;
  assert.deepEqual(await store.list(fileChangeKey(id)), []);
  assert.deepEqual(await store.list(changeSummaryKey(id)), []);
});

test('closing preserves an incomplete thinking-only message and clears the queued error', async () => {
  const store = new Memory(), started = gate();
  const svc = services(async (_model, input) => {
    input.onThinkingDelta?.('unfinished thought');
    started.resolve();
    return new Promise((_resolve, reject) => input.signal?.addEventListener('abort', () => reject(input.signal?.reason), {once: true}));
  });
  const runs = new Runs(store, new Serial(), svc); await runs.load('/work');
  await runs.input('main', 'think', source); runs.kick(); await started.promise;
  await runs.close();
  const view = current(runs, 'main');
  assert.equal(view.status, 'queued');
  assert.equal(view.error, undefined);
  const thought = view.history.find(message => message.thinking === 'unfinished thought');
  assert.equal(thought?.text, '');
  assert.equal(thought?.incomplete, true);
});

test('fork excludes the parent delegation batch while inheriting prior paired history', async t => {
  const store = new Memory(); let child = '', runs!: Runs, parentCalls = 0, release!: () => void;
  const delegate = tool('delegate', async () => {
    child = await runs.create('child', '/work', 'child', 'delegated input', makeSource('work', 'nexus', 'main'), undefined, 'main', true);
    runs.kick(); return {runId: child};
  });
  const svc = services(async (_model, input, meta) => {
    if (meta.scope === 'child') return new Promise((_resolve, reject) => {
      release = () => reject(new Error('release'));
      input.signal?.addEventListener('abort', () => reject(input.signal?.reason), {once: true});
    });
    return ++parentCalls === 1 ? reply('earlier answer') : parentCalls === 2 ? call('delegate') : reply('parent result');
  }, [delegate]);
  runs = new Runs(store, new Serial(), svc); t.after(() => { release?.(); return runs.close(); }); await runs.load('/work');
  await runs.input('main', 'earlier input', source); runs.kick();
  await until(() => current(runs, 'main').history.some(message => message.text === 'earlier answer') || undefined, 'earlier answer');
  await runs.input('main', 'delegate now', source); runs.kick(); await until(() => child || undefined, 'fork created');
  const history = (await runs.history(child, undefined, 30)).messages;
  assert(history.some(message => message.text === 'earlier answer'));
  assert(!history.some(message => message.calls?.some(item => item.name === 'delegate')));
  paired(history);
});
