import assert from 'node:assert/strict';
import {mkdtemp, readFile, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {assemble, assertGenerationInput} from '../src/core/context.js';
import {findHistoryAttachment, groupTurns, HistoryEditor, historyPrefix, historyRows, orphanAttachments, readHistory,
  removeHistoryRows, turnBoundaries, undoPrefix, type HistoryEditState} from '../src/core/history.js';
import {makeSource, Runs, type RunServices} from '../src/core/runs.js';
import {row, Serial, type Storage} from '../src/core/storage.js';
import {readToolOutput} from '../src/core/tool-output.js';
import type {History, Tool} from '../src/core/types.js';
import type {ModelProfile} from '../src/model/index.js';

class Memory implements Storage {
  readonly values = new Map<string, string>();
  async get(key: string) { return this.values.get(key) ?? null; }
  async list(prefix: string, newest?: number, before?: string): Promise<[string, string][]> {
    const rows = [...this.values].filter(([key]) => key.startsWith(prefix) && (before === undefined || key < before))
      .sort(([a], [b]) => a.localeCompare(b));
    return newest === undefined ? rows : rows.slice(-newest);
  }
  async set(rows: [string, string | null][]) {
    for (const [key, value] of rows) value === null ? this.values.delete(key) : this.values.set(key, value);
  }
}

type RecordLine = {state: string; call?: {id: string; name: string; args: Record<string, unknown>};
  result?: {id: string; content: string; error?: boolean; outcome?: string; output?: {id: string; length: number}}};
const records = (text: string): RecordLine[] => text.split('\n').filter(line => line.startsWith('{"state":')).map(line => JSON.parse(line));
const evidence = (messages: {role: string; text?: string; source?: {channelId: string}}[]) =>
  messages.filter(message => message.role === 'event' && message.source?.channelId === 'history-edit-evidence');
const source = makeSource('owner', 'fixture');
const reply = (text: string) => ({role: 'assistant' as const, text, calls: []});
const profile: ModelProfile = {id: 'fixture', protocol: 'openai_chat_completions', model: 'test',
  baseUrl: 'https://model.test/v1', contextWindow: 100_000, maxOutputTokens: 1_024};

test('editing preserves actual file effects in model-visible history across undo, regeneration, repeated edits and restart', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'nexus-edit-evidence-'));
  const path = join(directory, 'modified.txt');
  const store = new Memory();
  let reads = 0, writes = 0;
  const requests: {role: string; text?: string; calls?: {id: string}[]}[][] = [];
  const tools: Tool[] = [
    {name: 'inspect', description: 'inspect', inputSchema: {type: 'object'}, readOnly: true, mutatesWorkspace: false,
      execute: async () => { reads++; return 'prior inspection'; }},
    {name: 'write_file', description: 'write file', inputSchema: {type: 'object'}, readOnly: false, mutatesWorkspace: true,
      execute: async args => { writes++; await writeFile(String(args.path), 'changed on disk'); return 'file was changed'; }},
  ];
  const services: RunServices = {
    settings: () => ({mode: 'allow', workspace: directory, principles: ''}), tools: () => tools, profile: () => profile,
    prompt: async () => ({static: [], dynamic: []}), hook: async () => {}, change: () => {},
    generate: async (_model, input) => {
      requests.push(input.messages);
      const last = input.messages.findLast(message => message.role === 'user')!;
      assert.equal(last.role, 'user');
      if (last.text.startsWith('before') && !input.messages.some(message => message.role === 'tool' && message.results.some(item => item.id === 'read-1'))) {
        return {role: 'assistant', text: '', calls: [{id: 'read-1', name: 'inspect', args: {}}]};
      }
      if (last.text.startsWith('original') && !input.messages.some(message => message.role === 'tool' && message.results.some(item => item.id === 'write-1'))) {
        return {role: 'assistant', text: '', calls: [{id: 'write-1', name: 'write_file', args: {path, content: 'changed on disk'}}]};
      }
      return reply('reply to ' + last.text.split('\n')[0]);
    },
  };
  let runs = new Runs(store, new Serial(), services);
  t.after(async () => { await runs.close(); await rm(directory, {recursive: true, force: true}); });
  await runs.load(directory);
  const send = async (text: string, files: Parameters<Runs['input']>[3] = []) => {
    await runs.input('main', text, source, files);
    runs.kick();
    await runs.settled();
    assert.equal(runs.view(runs.get('main')).status, 'idle');
  };
  const page = () => runs.history('main', undefined, 100);
  await send('before');
  const attachment = {id: crypto.randomUUID(), name: 'notes.txt', mediaType: 'text/plain', size: 5, data: 'aGVsbG8='};
  await send('original', [attachment]);
  const original = await page();
  const originalIndex = original.messages.findIndex(message => message.text === 'original');
  assert.equal(await readFile(path, 'utf8'), 'changed on disk');
  assert.equal(writes, 1);

  await runs.editMessage(originalIndex, original.version, {text: 'cancel this resend', source});
  const queued = runs.view(runs.get('main')).inbox[0];
  assert.match(queued.id ?? '', /^[0-9a-f-]{36}$/i);
  assert.equal(queued.attachments?.[0].id, attachment.id);
  await runs.removeQueued('main', queued.id!);
  assert.equal(runs.view(runs.get('main')).inbox.length, 0);
  runs.kick();
  await runs.settled();
  await runs.undoHistory();
  assert.deepEqual((await page()).messages, original.messages);

  const edit = async (index: number, text: string) => {
    await runs.editMessage(index, (await page()).version, {text, source});
    runs.kick();
    await runs.settled();
    assert.equal(runs.view(runs.get('main')).status, 'idle');
  };
  await edit(originalIndex, 'revised');
  let current = await page();
  const firstEvidence = evidence(current.messages);
  assert.equal(firstEvidence.length, 1);
  const write = records(firstEvidence[0].text!).find(item => item.call?.id === 'write-1');
  assert.equal(write?.state, 'recorded');
  assert.equal(write?.call?.args.path, path);
  assert.equal(write?.result?.content, 'file was changed');
  assert.equal(current.messages.find(message => message.text === 'revised')?.attachments?.[0].id, attachment.id);
  const revisedRequest = requests.at(-1)!;
  assert(revisedRequest.some(message => message.role === 'user' && message.text?.includes('file was changed')));
  assert.deepEqual(revisedRequest.flatMap(message => message.calls?.map(call => call.id) ?? []), ['read-1']);
  assert.equal(writes, 1);

  await runs.undoHistory();
  assert.deepEqual((await page()).messages, original.messages);
  assert.equal(await readFile(path, 'utf8'), 'changed on disk');
  await edit(originalIndex, 'revised');
  current = await page();
  await runs.regenerate(current.messages.length - 1, current.version);
  runs.kick();
  await runs.settled();
  assert(requests.at(-1)!.some(message => message.role === 'user' && message.text?.includes('file was changed')));
  await runs.undoHistory();
  assert.deepEqual((await page()).messages, current.messages);

  await edit(0, 'rewrite earlier');
  current = await page();
  const carried = evidence(current.messages).flatMap(message => records(message.text!));
  assert.equal(carried.filter(item => item.call?.id === 'write-1').length, 1);
  assert(carried.some(item => item.call?.id === 'read-1' && item.result?.content === 'prior inspection'));
  assert.equal(writes, 1);
  assert.equal(reads, 1);
  await send('later');
  assert.equal(runs.view(runs.get('main')).canUndo, false);
  await runs.close();
  runs = new Runs(store, new Serial(), services);
  await runs.load(directory);
  await send('after restart');
  assert(requests.at(-1)!.some(message => message.role === 'user' && message.text?.includes('file was changed')));
  assert.equal(writes, 1);

  current = await page();
  const evidenceIndex = current.messages.findIndex(message => message.role === 'event' && message.text?.includes('file was changed'));
  assert(evidenceIndex >= 0);
  await runs.editMessage(evidenceIndex, current.version);
  assert(!evidence((await page()).messages).some(message => message.text?.includes('file was changed')));
  await runs.undoHistory();
  assert.deepEqual((await page()).messages, current.messages);
});

test('records uncertain, missing and unmatched results without claiming calls were executed', async () => {
  const store = new Memory();
  const history: History[] = [
    {role: 'user', text: 'original', source},
    {role: 'assistant', text: '', calls: [
      {id: 'known', name: 'write', args: {path: 'a'}},
      {id: 'unknown', name: 'write', args: {path: 'b'}},
      {id: 'missing', name: 'write', args: {path: 'c'}},
      {id: 'skipped', name: 'write', args: {path: 'd'}},
    ]},
  ];
  const tail: History[] = [{role: 'tool', source: makeSource('system', 'tool'), results: [
    {id: 'unknown', content: 'outcome needs inspection', error: true, outcome: 'unknown'},
    {id: 'known', content: 'saved preview', output: {id: 'saved-output', length: 50_000}},
    {id: 'skipped', content: '历史已编辑，操作已中断。', error: true},
    {id: 'orphan', content: 'unmatched error', error: true},
  ]}];
  const run: {state: HistoryEditState} = {state: {id: 'main', historyCount: history.length, status: 'paused', steps: 0, inbox: []}};
  await store.set(historyRows(historyPrefix('main'), history, 0));
  const commit = async (fields: Partial<HistoryEditState>, messages: History[], extra: [string, string | null][], from: number) => {
    await store.set([...historyRows(historyPrefix('main'), messages, from),
      ...removeHistoryRows(historyPrefix('main'), Math.min(from + messages.length, run.state.historyCount), run.state.historyCount), ...extra]);
    run.state = {...run.state, ...fields, historyCount: from + messages.length};
  };
  await new HistoryEditor(store, run, commit, assertGenerationInput, tail).editMessage(0, 0, {text: 'revised', source});
  const changed = await readHistory(store, historyPrefix('main'), 0, run.state.historyCount);
  assert.equal(changed.length, 1);
  assert.equal(changed[0].role, 'event');
  if (changed[0].role !== 'event') throw new Error('missing event');
  const items = records(changed[0].text);
  assert.deepEqual(items.map(item => [item.call?.id ?? item.result?.id, item.state]), [
    ['known', 'recorded'], ['unknown', 'unknown'], ['missing', 'no_result'], ['skipped', 'recorded'], ['orphan', 'recorded'],
  ]);
  assert.deepEqual(items[0].result?.output, {id: 'saved-output', length: 50_000});
  assert.equal(items[1].result?.error, true);
  assert.equal(items[2].result, undefined);
  assert.equal(items[3].result?.content, '历史已编辑，操作已中断。');
  assert.match(changed[0].text, /调用本身不能证明已经执行/);
  assert.match(changed[0].text, /不确定时应先核验/);
  const [queued] = run.state.inbox;
  assert.match(queued.queuedId ?? '', /^[0-9a-f-]{36}$/i);
  assert.deepEqual({...queued, queuedId: undefined}, {role: 'user', text: 'revised', source, files: undefined, queuedId: undefined});

  await new HistoryEditor(store, run, commit, assertGenerationInput, []).undoHistory();
  assert.deepEqual(await readHistory(store, historyPrefix('main'), 0, run.state.historyCount), JSON.parse(JSON.stringify([...history, ...tail])));
});

test('large discarded tool histories remain compact and their complete records can be read after undo is cleared', async () => {
  const store = new Memory();
  const content = 'a'.repeat(30_000) + 'middle evidence' + 'z'.repeat(30_000);
  const calls = Array.from({length: 16}, (_, index) => ({id: `call-${index}`, name: 'write', args: {path: `file-${index}`, text: 'x'.repeat(2_000)}}));
  const history: History[] = [{role: 'user', text: 'original', source}, {role: 'assistant', text: '', calls},
    {role: 'tool', results: calls.map(call => ({id: call.id, content}))}];
  const run: {state: HistoryEditState} = {state: {id: 'main', historyCount: history.length, status: 'idle', steps: 0, inbox: []}};
  await store.set(historyRows(historyPrefix('main'), history, 0));
  const commit = async (fields: Partial<HistoryEditState>, messages: History[], extra: [string, string | null][], from: number) => {
    await store.set([...historyRows(historyPrefix('main'), messages, from),
      ...removeHistoryRows(historyPrefix('main'), Math.min(from + messages.length, run.state.historyCount), run.state.historyCount), ...extra]);
    run.state = {...run.state, ...fields, historyCount: from + messages.length};
  };
  await new HistoryEditor(store, run, commit, assertGenerationInput, []).editMessage(0, 0, {text: 'revised', source});
  const [event] = await readHistory(store, historyPrefix('main'), 0, run.state.historyCount);
  assert(event.role === 'event');
  assert(event.text.length < 8_000);
  assert.match(event.text, /另有 \d+ 条记录/);
  const id = event.text.match(/tool_output 分页读取 ID ([0-9a-f-]{36})/i)?.[1];
  assert(id);
  await store.set(removeHistoryRows(undoPrefix('main'), run.state.undo!.from, run.state.undo!.total));
  run.state.undo = undefined;
  let offset = 0, saved = '', more = true;
  while (more) {
    const page = await readToolOutput(store, 'main', id, offset);
    saved += page.text; offset = page.nextOffset; more = page.more;
  }
  const all: RecordLine[] = saved.split('\n').map(line => JSON.parse(line));
  assert.equal(all.length, calls.length);
  assert.equal(all[0].result?.content, content);
  assert.equal(all.at(-1)?.call?.args.path, 'file-15');
  const input: History[] = [event, {role: 'user', text: 'revised', source}];
  assertGenerationInput(input);
  const assembled = await assemble({static: [], dynamic: []}, [], input, undefined,
    {...profile, contextWindow: 8_000, maxOutputTokens: 1_000}, async () => '', async () => {});
  assert(assembled.messages.some(message => message.role === 'event' && message.text.includes(id)));
});

test('an incomplete reply and pause stay in the same turn as the continued conversation', () => {
  const history: History[] = [
    {role: 'user', text: 'request', source},
    {role: 'assistant', text: 'partial', calls: [], incomplete: true},
    {role: 'event', text: 'paused'},
    {role: 'user', text: 'continue', source},
    {role: 'assistant', text: 'complete', calls: []},
    {role: 'user', text: 'next', source},
  ];
  assert.deepEqual(turnBoundaries(history), [5]);
  assert.deepEqual(groupTurns(history).map(({start, end, preview}) => ({start, end, preview})), [
    {start: 0, end: 5, preview: 'request'}, {start: 5, end: 6, preview: 'next'},
  ]);
});

test('regeneration validates the inputs retained by its active checkpoint', async () => {
  const store = new Memory();
  const owner: History = {role: 'user', text: 'original request', source};
  const history: History[] = [owner, {role: 'assistant', text: '', calls: [{id: 'c', name: 'read', args: {}}]},
    {role: 'tool', results: [{id: 'c', content: 'result'}]}, {role: 'assistant', text: 'reply', calls: []}];
  const checkpoint = {through: 3, summary: 'earlier work', at: 1, activeInputs: [owner]};
  const state: HistoryEditState = {id: 'main', historyCount: history.length, status: 'idle', steps: 0, inbox: [], checkpoint};
  await store.set(historyRows(historyPrefix('main'), history, 0));
  let committed: Partial<HistoryEditState> | undefined, from: number | undefined;
  const editor = new HistoryEditor(store, {state}, async (fields, _messages, _extra, index) => {committed = fields; from = index;},
    assertGenerationInput, []);
  await editor.regenerate(3, 0);
  assert.equal(from, 3);
  assert.deepEqual(committed?.checkpoint, checkpoint);
  assert.equal(committed?.status, 'queued');
  state.checkpoint = {...checkpoint, activeInputs: []};
  await assert.rejects(new HistoryEditor(store, {state}, async () => {}, assertGenerationInput, []).regenerate(3, 0), /输入/);
});

test('checkpoint attachments remain accessible and undo-only attachments survive orphan cleanup', async () => {
  const store = new Memory();
  const file = (id: string) => ({id, name: `${id}.txt`, mediaType: 'text/plain', size: 5});
  const active = file('active'), undo = file('undo'), orphan = file('orphan');
  const input = (attachment: typeof active): Extract<History, {role: 'user'}> => ({role: 'user', text: '', source, files: [attachment]});
  const state: HistoryEditState = {id: 'main', historyCount: 0, status: 'idle', steps: 0, inbox: [],
    checkpoint: {through: 0, summary: 'current', at: 1, activeInputs: [input(active)]},
    undo: {from: 0, total: 0, checkpoint: {through: 0, summary: 'undo', at: 1, activeInputs: [input(undo)]}}};
  await store.set([active, undo, orphan].flatMap(attachment => [row(`attachment:${attachment.id}`, attachment),
    [`attachment:${attachment.id}:000`, 'contents'] as [string, string]]));
  assert.deepEqual(await findHistoryAttachment(store, state, [], active.id), active);
  await assert.rejects(findHistoryAttachment(store, state, [], undo.id), /没有该附件/);
  assert.deepEqual(await orphanAttachments(store, [state], true), {files: 1, bytes: 5});
  assert(await store.get('attachment:active'));
  assert(await store.get('attachment:undo'));
  assert.equal(await store.get('attachment:orphan'), null);
  state.undo = undefined;
  assert.deepEqual(await orphanAttachments(store, [state], true), {files: 1, bytes: 5});
  assert(await store.get('attachment:active'));
  assert.equal(await store.get('attachment:undo'), null);
});
