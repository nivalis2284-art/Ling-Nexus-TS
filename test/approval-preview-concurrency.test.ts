import assert from 'node:assert/strict';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { Nexus } from '../src/core/nexus.js';
import type { Storage } from '../src/core/storage.js';
import type { Channel, RequestView, RunView, Snapshot, Tool } from '../src/core/types.js';

class Memory implements Storage {
  private readonly values = new Map<string, string>();
  async get(key: string) { return this.values.get(key) ?? null; }
  async list(prefix: string, newest?: number, before?: string): Promise<[string, string][]> {
    const rows = [...this.values].filter(([key]) => key.startsWith(prefix) && (before === undefined || key < before)).sort(([a], [b]) => a.localeCompare(b));
    return newest === undefined ? rows : rows.slice(-newest);
  }
  async set(entries: [string, string | null][]) {
    for (const [key, value] of entries) value === null ? this.values.delete(key) : this.values.set(key, value);
  }
}

const answer = (content: string) => Response.json({choices: [{message: {content}, finish_reason: 'stop'}]});
const toolCall = () => Response.json({choices: [{message: {content: '', tool_calls: [{
  id: 'write-call', type: 'function', function: {name: 'write', arguments: '{"path":"file.txt","content":"after"}'},
}]}, finish_reason: 'tool_calls'}]});

async function setup(preview: NonNullable<Tool['approvalPreview']>) {
  let executions = 0;
  const write: Tool = {name: 'write', description: 'fixture write', inputSchema: {type: 'object'}, readOnly: false,
    mutatesWorkspace: true, approvalPreview: preview, execute: async () => { executions++; return 'written'; }};
  const fetcher: typeof fetch = async (_url, init) => {
    const request = JSON.parse(String(init?.body)) as {messages: {role: string; content: unknown}[]; tools?: {function: {name: string}}[]};
    const input = String(request.messages.findLast(message => message.role === 'user')?.content ?? '');
    if (input === 'wait for stop') return new Promise((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => reject(init.signal?.reason), {once: true});
    });
    if (request.messages.some(message => message.role === 'tool')) return answer('write completed');
    return input === 'needs preview' ? toolCall() : answer(`completed ${input}`);
  };
  const nexus = new Nexus({platform: 'desktop', workspace: '/work', store: new Memory(), secrets: new Memory(), fetcher,
    desktop: {workspace: async value => value, writeKey: async value => value, tools: () => [write]}});
  await nexus.start();
  const channel = nexus.channel({id: 'owner'});
  await channel.call('model.save', {profile: {id: 'fixture', protocol: 'openai_chat_completions',
    baseUrl: 'https://model.test/v1', model: 'test', contextWindow: 60_000, maxOutputTokens: 1_024,
    capabilities: {tools: true}}});
  return {nexus, channel, executions: () => executions};
}

async function waitFor<T>(read: () => T | Promise<T>, matches: (value: T) => boolean): Promise<T> {
  for (let attempt = 0; attempt < 400; attempt++) {
    const value = await read();
    if (matches(value)) return value;
    await delay(5);
  }
  throw new Error('Timed out waiting for run state');
}

async function view(channel: Channel, id: string): Promise<RunView> {
  return (await channel.call<Snapshot>('snapshot')).runs.find(run => run.id === id)!;
}

async function promptly<T>(operation: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([operation, new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => reject(new Error('Operation waited for the blocked preview')), 1_000);
    })]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

test('blocked approval preview does not block input or stopping either run', async t => {
  let release!: (preview: RequestView['writePreview']) => void;
  let previewStarted = false;
  const {nexus, channel} = await setup(async () => {
    previewStarted = true;
    return new Promise(resolve => { release = resolve; });
  });
  t.after(() => { release?.({text: 'late', truncated: false}); return nexus.close(); });
  const first = await channel.call<{id: string}>('run.create', {title: 'preview', text: 'needs preview'});
  await waitFor(() => previewStarted, Boolean);
  const second = await promptly(channel.call<{id: string}>('run.create', {title: 'other', text: 'wait for stop'}));
  await promptly(waitFor(() => view(channel, second.id), run => run.status === 'running'));
  await promptly(channel.call('input', {text: 'hello'}));
  await promptly(waitFor(() => view(channel, 'main'), run => run.history.some(message => message.text === 'completed hello')));
  await promptly(channel.call('run.control', {runId: second.id, action: 'stop'}));
  assert.equal((await view(channel, second.id)).status, 'cancelled');
  await promptly(channel.call('run.control', {runId: first.id, action: 'stop'}));
  assert.equal((await view(channel, first.id)).status, 'cancelled');
  release({text: 'late', truncated: false});
  await delay(30);
  const stopped = await view(channel, first.id);
  assert.equal(stopped.status, 'cancelled');
  assert.equal(stopped.pending, undefined);
});

test('pause and resume starts a fresh preview and ignores the stale result', async t => {
  const pending: ((preview: RequestView['writePreview']) => void)[] = [];
  const {nexus, channel} = await setup(async () => new Promise(resolve => { pending.push(resolve); }));
  t.after(() => { for (const release of pending) release(undefined); return nexus.close(); });
  const work = await channel.call<{id: string}>('run.create', {title: 'preview', text: 'needs preview'});
  await waitFor(() => pending.length, count => count === 1);
  await promptly(channel.call('run.control', {runId: work.id, action: 'pause'}));
  await promptly(channel.call('run.control', {runId: work.id, action: 'resume'}));
  await promptly(waitFor(() => pending.length, count => count === 2));
  pending[1]({text: 'fresh', truncated: false});
  const approval = await waitFor(() => view(channel, work.id), run => run.status === 'approval');
  assert.deepEqual(approval.pending?.writePreview, {text: 'fresh', truncated: false});
  pending[0]({text: 'stale', truncated: false});
  await delay(30);
  const current = await view(channel, work.id);
  assert.equal(current.pending?.id, approval.pending?.id);
  assert.deepEqual(current.pending?.writePreview, {text: 'fresh', truncated: false});
});

test('permission changes during preview are checked before committing the request', async t => {
  let release!: (preview: RequestView['writePreview']) => void;
  let previewStarted = false;
  const {nexus, channel, executions} = await setup(async () => {
    previewStarted = true;
    return new Promise(resolve => { release = resolve; });
  });
  t.after(() => { release?.(undefined); return nexus.close(); });
  const work = await channel.call<{id: string}>('run.create', {title: 'preview', text: 'needs preview'});
  await waitFor(() => previewStarted, Boolean);
  await promptly(channel.call('settings.save', {mode: 'allow'}));
  release({text: 'old policy preview', truncated: false});
  const done = await waitFor(() => view(channel, work.id), run => run.status === 'done');
  assert.equal(done.pending, undefined);
  assert.equal(executions(), 1);
});
