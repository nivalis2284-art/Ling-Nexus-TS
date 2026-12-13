import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { backup, DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import type { ModelRequestSummary } from '../src/core/model-history.js';
import { historyPrefix, historyRows } from '../src/core/history.js';
import { Nexus } from '../src/core/nexus.js';
import { makeSource } from '../src/core/runs.js';
import { saveFileChanges } from '../src/core/file-changes.js';
import { readToolOutput, saveToolOutput } from '../src/core/tool-output.js';
import { row } from '../src/core/storage.js';
import type { Channel, ContextView, History, HistoryPage, RunView, Snapshot, Tool } from '../src/core/types.js';
import { SqliteStorage } from '../src/desktop/storage.js';
import { undoFileChanges, workspacePermissionTarget, workspaceTools } from '../src/desktop/tools/workspace.js';
import { DesktopTools } from '../src/desktop/tools/index.js';
import { discoverDirectorySkills, readDirectorySkill, workspaceContext, workspaceTouched } from '../src/desktop/workspace-context.js';
import { Memory, profile, type Request, use, answer, tools, finishWork, fake, lastUser, isReport, desktop, until, state, setup } from './loop-fixture.js';

test('attachment cleanup preserves undo history and removes released original chunks', async t => {
  const store = new Memory();
  const {nexus, channel} = await setup({store, fetcher: fake(() => answer('Done'))});
  t.after(() => nexus.close());
  const bytes = 'shared bytes';
  await channel.call('input', {text: 'discard this', attachments: [
    {name: 'notes.txt', mediaType: 'text/plain', data: Buffer.from(bytes).toString('base64')},
  ]});
  const complete = await state(channel, 'main', 'idle');
  const id = complete.history[0].attachments![0].id;
  await channel.call('history.deleteTurns', {starts: [0], version: complete.historyVersion});
  assert.deepEqual(await channel.call('attachments.orphans', {remove: true}), {files: 0, bytes: 0});
  await channel.call('input', {text: 'replace old undo point'});
  await state(channel, 'main', 'idle');
  assert.deepEqual(await channel.call('attachments.orphans'), {files: 1, bytes: bytes.length});
  assert.equal((await store.list('attachment:' + id)).length, 2);
  assert.deepEqual(await channel.call('attachments.orphans', {remove: true}), {files: 1, bytes: bytes.length});
  assert.equal((await store.list('attachment:' + id)).length, 0);
});

for (const platform of ['android', 'desktop'] as const) test(`${platform} resumes a queued owner input automatically after restart`, async t => {
  const store = new Memory();
  const secrets = new Memory();
  const first = await setup({store, secrets, platform, ...(platform === 'desktop' ? {desktop: desktop()} : {})});
  await first.nexus.close();
  const run = JSON.parse((await store.get('run:main'))!);
  await store.set([row('run:main', {...run, status: 'queued', inbox: [
    {role: 'user', text: 'pending input', source: makeSource('owner', 'test-owner')},
  ]})]);
  let requested = 0;
  const second = new Nexus({...first.config, fetcher: fake(() => {requested++; return answer('completed once');})});
  t.after(() => second.close());
  await second.start();
  const channel = second.channel({id: 'test-owner'});
  const done = await state(channel, 'main', 'idle');
  assert.deepEqual(done.history.map(message => message.text), ['pending input', 'completed once']);
  assert.equal(requested, 1);
});

test('three transient failures retry without consuming additional generation steps', async t => {
  let calls = 0;
  const {nexus, channel} = await setup({fetcher: fake(() => ++calls <= 3
    ? Response.json({error: {message: 'upstream busy'}}, {status: 503, headers: {'Retry-After':'0'}})
    : answer('continued after retries'))});
  t.after(() => nexus.close());
  await channel.call('settings.save', {stepBudget: 1});
  await channel.call('input', {text: 'Run once'});
  const done = await until(async () => {
    const run = await state(channel, 'main');
    return run.history.at(-1)?.text === 'continued after retries' ? run : undefined;
  }, 'model retries', 12_000);
  assert.equal(calls, 4);
  assert.equal(done.history.filter(message => message.role === 'user').length, 1);
});

test('malformed tool JSON is returned to the model as an error and never executes as empty arguments', async t => {
  const wire: string[] = [];
  const {nexus, channel} = await setup({fetcher: fake(body => {
    const result = body.messages.at(-1);
    if (result?.role === 'tool') {
      wire.push(String(result.content));
      if (wire.length === 1) return tools(use('sandbox_code', {code: '21 * 2'}, 'corrected'));
      return answer('Fixed');
    }
    const invalid = ['{', 'oops', '['].map((argumentsText, index) => {
      const call = use('sandbox_code', {}, 'invalid-' + index);
      call.function.arguments = argumentsText;
      return call;
    });
    return tools(...invalid);
  })});
  t.after(() => nexus.close());
  await channel.call('input', {text: 'Compute 42'});
  const main = await state(channel, 'main', 'idle');
  assert.equal(main.history.at(-1)?.text, 'Fixed');
  assert.match(wire[0], /Invalid tool arguments/);
  assert.equal(wire[1], '42');
  assert(main.history.find(message => message.role === 'tool')?.results?.every(result => result.error));
});

test('repeated results and failures no longer stop the run by default', async t => {
  let reads = 0;
  const read: Tool = {name: 'read', description: 'Read fixture', inputSchema: {type: 'object'},
    readOnly: true, mutatesWorkspace: false, execute: async args => {
      reads++;
      if (args.fail) throw new Error('fixed failure');
      return 'same contents';
    }};
  const {nexus, channel} = await setup({platform: 'desktop', desktop: desktop(() => [read]),
    fetcher: fake(() => reads === 12 ? answer('Completed')
      : tools(use('read', {path: 'fixture.txt', fail: reads >= 6}, String(reads))))});
  t.after(() => nexus.close());
  await channel.call('input', {text: 'Read the file'});
  const result = await state(channel, 'main', 'idle');
  assert.equal(result.history.at(-1)?.text, 'Completed');
  assert.equal(reads, 12);
});

test('long tool results have a scoped preview and remain readable after reopening the runtime', async t => {
  const store = new Memory();
  const payload = 'BEGIN' + '中'.repeat(65_530) + '🚀' + '文'.repeat(19_000) + 'END';
  let runs = 0;
  let preview = '';
  const first = await setup({store, platform: 'desktop', workspace: '/work', desktop: desktop(() => [{
    name: 'fixture_large', description: 'test', inputSchema: {type: 'object'}, readOnly: true, mutatesWorkspace: false,
    execute: async () => {runs++; return payload;},
  }]), fetcher: fake(body => {
    const returned = body.messages.find(message => message.role === 'tool');
    if (!returned) return tools(use('fixture_large'));
    preview = String(returned.content);
    const id = /读取 ID ([0-9a-f-]+)/.exec(preview)?.[1];
    if (String(body.messages.findLast(message => message.role === 'tool')?.content).startsWith('nextOffset=')) return answer('Done');
    return tools(use('tool_output', {id}));
  })});
  let output: {id: string; length: number};
  try {
    await first.channel.call('input', {text: 'Read a long fixture'});
    const result = await state(first.channel, 'main', 'idle');
    assert.equal(runs, 1);
    assert.ok(preview.includes('使用 tool_output'));
    assert.ok(preview.length < 28_000);
    assert.match(result.history.findLast(message => message.role === 'tool')?.results?.[0].content ?? '', /nextOffset=24000/);
    output = result.history.find(message => message.role === 'tool')!.results![0].output!;
    assert.equal(output.length, payload.length);
  } finally {await first.nexus.close();}
  const reopened = new Nexus(first.config);
  t.after(() => reopened.close());
  await reopened.start();
  const channel = reopened.channel({id: 'test-owner'});
  const other = await channel.call<{id: string}>('run.create', {title: 'Other', text: 'Other run'});
  await assert.rejects(channel.call('tool.output', {runId: other.id, id: output.id}), /没有该工具结果/);
  let data = '';
  let offset = 0;
  while (true) {
    const page = await channel.call<{text: string; nextOffset: number; more: boolean}>('tool.output', {id: output.id, offset});
    data += page.text;
    offset = page.nextOffset;
    if (!page.more) break;
  }
  assert.equal(data, payload);
  assert.equal(offset, payload.length);
});

test('a SQLite backup reopens with history, settings, attachments and installed plugins', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'nexus-backup-'));
  t.after(() => rm(directory, {recursive: true, force: true}));
  const originalFile = join(directory, 'current.sqlite');
  const restoredFile = join(directory, 'restored.sqlite');
  const store = new SqliteStorage(originalFile);
  try {
    const {nexus, channel} = await setup({store, fetcher: fake(() => answer('Stored reply'))});
    try {
      await channel.call('plugin.install', {package: {
        manifest: {id: 'backup-fixture', name: 'Backup fixture', version: '1'}, source: 'globalThis.nexusPlugin={};',
      }});
      await channel.call('plugin.enable', {id: 'backup-fixture', enabled: false});
      await channel.call('input', {text: 'Store this exchange', attachments: [
        {name: 'notes.txt', mediaType: 'text/plain', data: Buffer.from('backup note').toString('base64')},
      ]});
      await state(channel, 'main', 'idle');
      const reader = new DatabaseSync(originalFile, {readOnly: true});
      try { await backup(reader, restoredFile); } finally { reader.close(); }
    } finally { await nexus.close(); }
  } finally { store.close(); }

  const restored = new SqliteStorage(restoredFile);
  const reopened = new Nexus({store: restored, secrets: new Memory(), platform: 'android'});
  try {
    await reopened.start();
    const channel = reopened.channel({id: 'test-owner'});
    const saved = await channel.call<Snapshot>('snapshot');
    assert.equal(saved.settings.mainModelId, profile.id);
    assert.equal(saved.plugins.find(plugin => plugin.manifest.id === 'backup-fixture')?.enabled, false);
    const main = saved.runs.find(run => run.id === 'main')!;
    assert.equal(main.history.at(-1)?.text, 'Stored reply');
    const id = main.history[0].attachments![0].id;
    const attachment = await channel.call<{data: string}>('attachment.get', {id, runId: 'main'});
    assert.equal(Buffer.from(attachment.data, 'base64').toString(), 'backup note');
  } finally {
    await reopened.close();
    restored.close();
  }
});

test('completed work publishes a durable event and can be continued, archived or removed', async t => {
  const store = new Memory();
  const {nexus, channel, config} = await setup({platform: 'desktop', store, workspace: '/work', desktop: desktop(),
    fetcher: fake(body => answer(lastUser(body).includes('后台工作事件') ? 'Work event received' : 'Finished ' + lastUser(body)))});
  t.after(() => nexus.close());
  const work = await channel.call<{id: string}>('run.create', {title:'Start', text:'start work'});
  assert.equal((await state(channel, work.id, 'done')).result,'Finished start work');
  await channel.call('input', {runId:work.id,text:'continue work'});
  assert.equal((await state(channel, work.id, 'done')).result,'Finished continue work');
  const main = await until(async () => {
    const view = await state(channel,'main');
    const events = view.history.filter(item => item.source?.workEvent?.runId === work.id);
    return events.length >= 2 ? events : undefined;
  }, 'two work completion events');
  assert(main.every(event => event.role === 'event'));
  assert.equal(new Set(main.map(event => event.source!.workEvent!.id)).size,2);
  await channel.call('run.archive',{runId:work.id});
  assert((await channel.call<RunView[]>('work.list',{archived:true})).some(run => run.id === work.id));
  await assert.rejects(channel.call('input',{runId:work.id,text:'archived'}), /归档/);
  await channel.call('run.remove',{runId:work.id});
  assert.equal((await store.list(historyPrefix(work.id))).length,0);
  await nexus.close();
  const restored = new Nexus(config);
  t.after(() => restored.close());
  await restored.start();
  assert.deepEqual((await state(restored.channel(),'main')).history.filter(item => item.source?.workEvent?.runId === work.id),main);
});

test('history pages migrate old rows lazily, keep tool pairs together, and undo edits and summary changes', async t => {
  const store = new Memory();
  const owner = makeSource('owner', 'legacy');
  const history: History[] = Array.from({length: 46}, (_, index): History => index % 2 === 0
    ? {role: 'user', text: `question ${index}`, source: owner} : {role: 'assistant', text: `reply ${index}`, calls: []});
  history[32] = {role: 'assistant', text: '', calls: [{id: 'pair', name: 'fixture', args: {}}]};
  history[33] = {role: 'tool', results: [{id: 'pair', content: 'external evidence'}]};
  const checkpoint = {through: 18, summary: 'previous summary', at: 1};
  await store.set([row('run:main', {id: 'main', scope: 'main', title: '灵', workspace: 'Android',
    status: 'idle', created: 1, inbox: [], steps: 0, checkpoint}), ...historyRows(historyPrefix('main'), history, 0)]);
  const {nexus, channel} = await setup({store, fetcher: fake(() => answer('resent', {reasoning_content: 'visible thought'}, {
    prompt_tokens: 37, completion_tokens: 8, prompt_tokens_details: {cached_tokens: 12},
  }))});
  t.after(() => nexus.close());
  assert.deepEqual(store.reads.filter(entry => entry.prefix === historyPrefix('main')).map(entry => entry.newest), [1]);
  assert.equal((await state(channel, 'main')).historyStart, 16);
  const old = await channel.call<HistoryPage>('history.list', {runId: 'main', before: 16, limit: 5});
  assert.deepEqual(old.messages.map(item => item.id), ['11', '12', '13', '14', '15']);
  assert.equal(old.total, 46);
  await assert.rejects(channel.call('history.delete', {id: '10', version: 0}), /未压缩/);
  await channel.call('history.delete', {id: '33', version: 0});
  let main = await state(channel, 'main');
  assert.equal(main.historyCount, 44);
  assert(!main.history.some(item => item.calls?.some(call => call.id === 'pair') || item.results?.some(result => result.id === 'pair')));
  await assert.rejects(channel.call('history.delete', {id: '25', version: 0}), /更新/);
  await channel.call('history.undo');
  assert.equal((await state(channel, 'main')).historyCount, 46);
  await assert.rejects(channel.call('history.undo'), /没有可撤销/);
  await channel.call('history.summary', {summary: 'owner-edited summary', version: 2});
  assert.equal((await channel.call<ContextView>('context', {runId: 'main'})).checkpoint?.summary, 'owner-edited summary');
  await channel.call('history.undo');
  assert.equal((await channel.call<ContextView>('context', {runId: 'main'})).checkpoint?.summary, checkpoint.summary);
  await assert.rejects(channel.call('history.edit', {id: '43', version: 4, text: 'wrong author'}), /自己的消息/);
  await channel.call('history.edit', {id: '42', version: 4, text: 'edited owner entry'});
  main = await state(channel, 'main', 'idle');
  assert.equal(main.historyCount, 44);
  assert(main.history.some(item => item.text === 'edited owner entry'));
  assert(!main.history.some(item => item.text === 'reply 45'));
  assert.equal(main.history.at(-1)?.thinking, 'visible thought');
  assert.deepEqual(main.usage, {input: 37, output: 8, cacheRead: 12});
  const context = await channel.call<ContextView>('context', {runId: 'main'});
  assert(context.estimatedInputTokens! > 0);
  assert.equal(context.contextWindow, profile.contextWindow);
  await channel.call('history.undo');
  assert.equal((await state(channel, 'main')).history.at(-1)?.text, 'reply 45');
  await channel.call('history.delete', {id: '44', version: 6});
  await channel.call('input', {text: 'continue'});
  await state(channel, 'main', 'idle');
  await assert.rejects(channel.call('history.undo'), /没有可撤销/);
});

test('main attachments can be transferred to new and completed PC work, and projects can switch after pausing the conversation', async t => {
  const store = new Memory();
  const request = makeSource('system', 'nexus');
  const {nexus, channel} = await setup({platform: 'desktop', workspace: '/origin', desktop: desktop(), store,
    fetcher: fake(body => {
      if (isReport(body)) return answer('Status noted');
      if (lastUser(body) === 'wait for project') return tools(use('ask_owner', {question: 'Ready?'}));
      return answer('Answered');
    })});
  t.after(() => nexus.close());
  await channel.call('input', {text: 'original', attachments: [
    {name: 'notes.txt', mediaType: 'text/plain', data: Buffer.from('shared bytes').toString('base64')},
  ]});
  const main = await state(channel, 'main', 'idle');
  const file = main.history[0].attachments![0];
  const work = await channel.call<{id: string}>('run.create', {title: 'Read', text: 'Take this file', workspace: '/second', attachmentIds: [file.id]});
  await state(channel, work.id, 'done');
  const one = await channel.call<HistoryPage>('history.list', {runId: work.id});
  assert.equal(one.messages[0].attachments?.[0].id, file.id);
  await channel.call('input', {runId: work.id, attachmentIds: [file.id]});
  await state(channel, work.id, 'done');
  const two = await channel.call<HistoryPage>('history.list', {runId: work.id});
  assert.deepEqual(two.messages.findLast(message => message.role === 'user')?.attachments, [file]);
  const downloaded = await channel.call<{data: string}>('attachment.get', {runId: work.id, id: file.id});
  assert.equal(Buffer.from(downloaded.data, 'base64').toString(), 'shared bytes');
  const unrelated = await channel.call<{id: string}>('run.create', {title: 'Unrelated', text: 'No file'});
  await state(channel, unrelated.id, 'done');
  await assert.rejects(channel.call('attachment.get', {runId: unrelated.id, id: file.id}), /没有该附件/);
  assert.equal((await store.list('attachment:')).length, 2, 'transfer should reference the original bytes');
  const afterReports = await state(channel, 'main', 'idle');
  assert(afterReports.history.some(item => item.source?.kind === 'work' && item.source.channelId === request.channelId));
  let projects = (await channel.call<Snapshot>('snapshot')).projects;
  const second = projects.find(item => item.workspace === '/second')!;
  await channel.call('project.save', {...second, name: 'Renamed project'});
  await channel.call('project.select', {id: second.id});
  assert.equal((await channel.call<Snapshot>('snapshot')).settings.workspace, '/second');
  await channel.call('project.remove', {id: second.id});
  projects = (await channel.call<Snapshot>('snapshot')).projects;
  assert(!projects.some(item => item.workspace === '/second'));
  assert.equal((await channel.call<Snapshot>('snapshot')).settings.workspace, '/second');
  await channel.call('input', {text: 'wait for project'});
  await state(channel, 'main', 'question');
  const origin = projects.find(item => item.workspace === '/origin')!;
  await assert.rejects(channel.call('project.select', {id: origin.id}), /暂停当前交流/);
  await channel.call('run.model', {runId: 'main', modelId: profile.id});
  await channel.call('model.save', {profile: {...profile, id: 'alternative'}});
  await channel.call('settings.save', {mainModelId: 'alternative'});
  await assert.rejects(channel.call('model.remove', {id: profile.id}), /尚未结束/);
  await channel.call('run.control', {action: 'pause'});
  await channel.call('project.select', {id: origin.id});
  await channel.call('run.control', {action: 'stop'});
  await channel.call('model.remove', {id: profile.id});
  assert.equal((await state(channel, 'main')).modelId, undefined);
});

test('the owner can delete configurations, saved skills, notices and plugin credentials and choose whether data is retained', async t => {
  const store = new Memory();
  const secrets = new Memory();
  await store.set([row('note:n1', {id: 'n1', text: 'note', at: 1, source: makeSource('system', 'fixture')})]);
  const {nexus, channel} = await setup({store, secrets});
  t.after(() => nexus.close());
  await channel.call('model.save', {profile, apiKey: 'fixture-not-a-real-secret'});
  await assert.rejects(channel.call('model.remove', {id: profile.id}), /切换或取消/);
  await channel.call('model.save', {profile: {...profile, id: 'replacement'}});
  await channel.call('settings.save', {mainModelId: 'replacement'});
  await channel.call('model.remove', {id: profile.id});
  assert.equal((await secrets.list(`model:${profile.id}:`)).length, 0);
  await channel.call('embedding.save', {profile: {id: 'embed', model: 'fake-vector', baseUrl: profile.baseUrl}, apiKey: 'fixture-embed'});
  await channel.call('settings.save', {embeddingId: 'embed'});
  await assert.rejects(channel.call('embedding.remove', {id: 'embed'}), /切换或取消/);
  await channel.call('settings.save', {embeddingId: ''});
  await channel.call('embedding.remove', {id: 'embed'});
  assert.equal((await secrets.list('embedding:embed:')).length, 0);
  await channel.call('notifications.clear');
  assert.equal((await store.list('note:')).length, 0);
  await channel.call('skills.save', {name: 'local', content: 'Personal body', description: 'Personal description', when: 'On request'});
  await channel.call('skills.remove', {name: 'local'});
  assert(!(await channel.call<{id: string}[]>('skills.list')).some(item => item.id === 'personal:local'));

  const pack = {manifest: {id: 'retention', name: 'Retention fixture', version: '1', capabilities: ['store.set', 'wake.schedule'],
    fields: [{key: 'key', type: 'password', label: 'Fixture password'}, {key: 'label', type: 'text', label: 'Label'}],
    hooks: {before_turn: 'turn'}},
  source: `globalThis.nexusPlugin={turn:async(_data,host)=>{
    await host['store.set']({key:'entry',value:'saved value'});
    await host['wake.schedule']({at:Date.now()+300000,reason:'Scheduled fixture'});
    return null;
  }}`};
  await channel.call('plugin.install', {package: pack});
  await channel.call('plugin.configure', {id: 'retention', config: {label: 'setting'}, secrets: {key: 'fixture-plugin'}, wakePolicy: 'notify'});
  await channel.call('input', {text: 'Create retained plugin data'});
  await state(channel, 'main', 'idle');
  assert.equal((await store.list('wake:')).length, 1);
  await channel.call('plugin.uninstall', {id: 'retention', removeData: false});
  assert.equal((await store.list('wake:')).length, 0);
  assert(await store.get('plugindata:retention:entry'));
  assert.equal((await secrets.list('plugin:retention:')).length, 0);
  await channel.call('plugin.install', {package: pack});
  const view = (await channel.call<Snapshot>('snapshot')).plugins[0];
  assert.deepEqual(view.config, {});
  assert.deepEqual(view.secretKeys, []);
  await channel.call('plugin.uninstall', {id: 'retention', removeData: true});
  assert.equal((await store.list('plugindata:retention:')).length, 0);
});

test('providers migrate legacy credentials, share one key within a group, and switch model effort without editing profiles', async t => {
  const store = new Memory();
  const secrets = new Memory();
  await store.set([row('model:fixture', {profile, secretRef: 'legacy-key'}),
    row('settings', {mode: 'ask', mainModelId: 'fixture', principles: 'legacy', workspace: 'Android'})]);
  await secrets.set([['legacy-key', 'legacy-secret']]);
  const requests: {model: string; effort?: string; authorization: string | null}[] = [];
  const nexus = new Nexus({platform: 'android', store, secrets, fetcher: async (_url, init) => {
    const body = JSON.parse(String(init?.body));
    requests.push({model: body.model, effort: body.reasoning_effort, authorization: new Headers(init?.headers).get('authorization')});
    return answer('reply');
  }});
  t.after(() => nexus.close());
  await nexus.start();
  const channel = nexus.channel();
  const migrated = await channel.call<Snapshot>('snapshot');
  assert.equal(migrated.models[0].providerId, migrated.providers[0].id);
  assert.equal(migrated.settings.mainModelId, profile.id);
  await channel.call('input', {text: 'legacy access'});
  await state(channel, 'main', 'idle');
  assert.equal(requests[0].authorization, 'Bearer legacy-secret');

  const connection = {name: 'Local fixture', protocol: profile.protocol, baseUrl: profile.baseUrl};
  const {id} = await channel.call<{id: string}>('provider.save', {...connection, apiKey: 'one-provider-key', firstModel: {model: 'model-one'}});
  const {id: second} = await channel.call<{id: string}>('provider.model.save', {providerId: id, kind: 'model',
    profile: {model: 'model-two', capabilities: {effort: ['low', 'high']}, effort: 'low'}});
  await channel.call('conversation.model', {modelId: second, effort: 'high'});
  await channel.call('input', {text: 'new model'});
  await state(channel, 'main', 'idle');
  assert.deepEqual(requests.at(-1), {model: 'model-two', effort: 'high', authorization: 'Bearer one-provider-key'});
  assert.equal((await channel.call<Snapshot>('snapshot')).models.find(model => model.id === second)?.effort, 'low');
  await channel.call('provider.save', {...connection, id, apiKey: 'rotated-key'});
  const first = (await channel.call<Snapshot>('snapshot')).models.find(model => model.model === 'model-one')!;
  await channel.call('conversation.model', {modelId: first.id});
  await channel.call('input', {text: 'same provider'});
  await state(channel, 'main', 'idle');
  assert.deepEqual(requests.at(-1), {model: 'model-one', effort: undefined, authorization: 'Bearer rotated-key'});
  assert.equal((await secrets.list(`provider:${id}:`)).length, 1);
  await channel.call('provider.remove', {id});
  assert.equal((await channel.call<Snapshot>('snapshot')).settings.mainModelId, profile.id);
  assert.equal((await secrets.list(`provider:${id}:`)).length, 0);
});

test('current context uses effective instructions and request history exposes retry metadata without raw payloads', async t => {
  const requests: string[] = [];
  const {channel, nexus} = await setup({fetcher: async (_url, init) => {
    requests.push(String(init?.body));
    if (requests.length === 1) return new Response('Transient fixture', {status: 500});
    return answer('final reply');
  }});
  t.after(() => nexus.close());
  await channel.call('instructions.save', {text: 'Use a local fixture', enabled: true});
  await channel.call('instructions.save', {text: 'Disabled instruction', enabled: false});
  await channel.call('instructions.role.save', {scope: 'main', text: 'Active role rule'});
  const before = await channel.call<ContextView>('context.preview', {runId: 'main'});
  assert(before.static.includes('Active role rule') && before.static.includes('Use a local fixture'));
  assert(!before.static.includes('Disabled instruction'));
  await channel.call('input', {text: 'Inspect this request'});
  await state(channel, 'main', 'idle');
  const actual = await channel.call<ContextView>('context', {runId: 'main'});
  assert.equal(actual.estimatedInputTokens, actual.estimatedSegments?.total);
  assert(actual.messages?.some(message => message.text === 'Inspect this request'));
  const {requests: entries} = await channel.call<{requests: {id: string; status: string; attempt: number}[]}>('model.requests.list', {runId: 'main'});
  assert.deepEqual(entries.map(record => [record.attempt, record.status]), [[2, 'completed'], [1, 'failed']]);
  assert(entries.every(record => !('body' in record)));
  for (const entry of entries) {
    const detail = await channel.call<{body: unknown}>('model.requests.get', {runId: 'main', id: entry.id});
    assert.equal(detail.body, null);
    assert(!('headers' in detail));
  }
  const current = await channel.call<ContextView>('context.preview', {runId: 'main'});
  assert(current.messages?.some(message => message.text === 'final reply'));
});

test('a restored model profile reflects whether its referenced key is actually present', async t => {
  const store = new Memory();
  const original = await setup({store});
  const provider = {name: 'Restored', protocol: profile.protocol, baseUrl: profile.baseUrl, firstModel: {model: 'restored'}};
  const {id} = await original.channel.call<{id: string}>('provider.save', {...provider, apiKey: 'previous-device-key'});
  await original.nexus.close();

  const restored = new Nexus({...original.config, secrets: new Memory()});
  t.after(() => restored.close());
  await restored.start();
  const channel = restored.channel();
  const saved = await channel.call<Snapshot>('snapshot');
  assert.equal(saved.providers.find(item => item.id === id)?.hasKey, false);
  assert.equal(saved.models.find(item => item.providerId === id)?.hasKey, false);
  await channel.call('provider.save', {...provider, firstModel: undefined, id, apiKey: 'new-device-key'});
  const updated = await channel.call<Snapshot>('snapshot');
  assert.equal(updated.providers.find(item => item.id === id)?.hasKey, true);
  assert.equal(updated.models.find(item => item.providerId === id)?.hasKey, true);
});

test('permission rules and remembered approvals are applied to actual tool calls and remain scoped', async t => {
  const seen: string[] = [];
  const action: Tool = {name: 'write', description: 'fixture write', inputSchema: {type: 'object'}, readOnly: false, mutatesWorkspace: false,
    execute: async args => { seen.push(`${args.path}:${args.content}`); return 'saved'; }};
  const config = {platform: 'desktop' as const, desktop: desktop(() => [action]), workspace: '/work', store: new Memory(), secrets: new Memory(),
    fetcher: fake(body => {
      const last = body.messages.at(-1);
      if (last?.role === 'tool') return answer(String(last.content));
      const [path, content] = lastUser(body).split(' ');
      return tools(use('write', {path, content}));
    })};
  const first = await setup(config);
  t.after(() => first.nexus.close());
  const channel = first.channel;
  await channel.call('settings.save', {permissionRules: [
    {tool: 'write', pattern: 'public/*', action: 'allow'}, {tool: 'write', pattern: 'private/*', action: 'deny'},
  ]});
  const send = (text: string) => channel.call('input', {text});
  await send('public/readme yes');
  await state(channel, 'main', 'idle');
  await send('private/readme blocked');
  assert.match((await state(channel, 'main', 'idle')).history.at(-1)?.text ?? '', /权限规则拒绝/);
  await send('other/readme once');
  const pending = (await state(channel, 'main', 'approval')).pending!;
  await channel.call('approval', {id: pending.id, allow: true, remember: true});
  await state(channel, 'main', 'idle');
  await send('other/readme once');
  await state(channel, 'main', 'idle');
  await send('other/another changed');
  await state(channel, 'main', 'idle');
  assert.deepEqual(seen, ['public/readme:yes', 'other/readme:once', 'other/readme:once', 'other/another:changed']);
  await channel.call('settings.save', {permissionRules: [
    {tool: 'write', pattern: 'public/*', action: 'allow'}, {tool: 'write', pattern: 'private/*', action: 'deny'},
    {tool: 'write', pattern: 'other/special', action: 'deny'},
  ]});
  await send('other/another after-rules-change');
  const renewed = (await state(channel, 'main', 'approval')).pending!;
  assert.deepEqual(seen, ['public/readme:yes', 'other/readme:once', 'other/readme:once', 'other/another:changed']);
  await channel.call('approval', {id: renewed.id, allow: true});
  await state(channel, 'main', 'idle');
  assert.equal(seen.at(-1), 'other/another:after-rules-change');
  await first.nexus.close();

  const next = new Nexus(config);
  t.after(() => next.close());
  await next.start();
  const resumed = next.channel();
  await resumed.call('input', {text: 'other/readme once'});
  assert((await state(resumed, 'main', 'approval')).pending);
});

test('plugin hook toggles persist and expose invocation status without copying arguments', async t => {
  const {nexus, channel, config} = await setup();
  t.after(() => nexus.close());
  const pack = {manifest: {id: 'hook-fixture', name: 'Fixture', version: '1', capabilities: ['store.set'],
    hooks: {before_turn: 'note', after_turn: 'note'}},
    source: 'globalThis.nexusPlugin={note: async (input, host) => host["store.set"]({key:"seen",value:input.text})};'};
  await channel.call('plugin.install', {package: pack});
  await channel.call('plugin.hook.enable', {id: 'hook-fixture', hook: 'before_turn', enabled: false});
  await channel.call('input', {text: 'private argument'});
  await state(channel, 'main', 'idle');
  const reports = await channel.call<{hook: string; status: string}[]>('plugin.hooks.list', {id: 'hook-fixture'});
  assert.deepEqual(reports.map(report => [report.hook, report.status]), [['after_turn', 'completed']]);
  assert(!JSON.stringify(reports).includes('private argument'));
  assert.equal(await config.store.get('plugindata:hook-fixture:seen'), '"private argument"');
});

test('a post-model plugin error leaves the delivered reply complete and identifies the plugin', async t => {
  const {nexus, channel} = await setup();
  t.after(() => nexus.close());
  await channel.call('plugin.install', {package: {
    manifest: {id: 'broken-hook', name: 'Broken hook', version: '1', hooks: {after_model_call: 'fail'}},
    source: 'globalThis.nexusPlugin={fail: () => { throw new Error("fixture hook failed"); }};',
  }});
  await channel.call('input', {text: 'A reply is expected'});
  const main = await state(channel, 'main', 'idle');
  assert.equal(main.history.at(-1)?.text, 'reply');
  assert.equal(main.error, undefined);
  const {notifications} = await channel.call<Snapshot>('snapshot');
  assert(notifications.some(note => note.text.includes('broken-hook') && note.text.includes('fixture hook failed')));
});

test('batch-deleting compressed and uncompressed turns invalidates the checkpoint and undo restores the exact history', async t => {
  const store = new Memory();
  const history: History[] = ['one', 'two', 'three'].flatMap(text => [
    {role: 'user' as const, text, source: makeSource('owner', 'test-owner')},
    {role: 'assistant' as const, text: `reply ${text}`, calls: []},
  ]);
  const checkpoint = {through: 2, summary: 'edited summary', at: 5};
  await store.set([row('run:main', {id: 'main', scope: 'main', title: '交流', status: 'idle', workspace: 'Android',
    created: 1, steps: 0, inbox: [], historyCount: history.length, historyVersion: 1, checkpoint}),
  ...historyRows(historyPrefix('main'), history, 0)]);
  const {nexus, channel} = await setup({store});
  t.after(() => nexus.close());
  const page = await channel.call<{turns: {start: number}[]; version: number}>('history.turns', {runId: 'main'});
  assert.deepEqual(page.turns.map(turn => turn.start), [4, 2, 0]);
  await channel.call('history.deleteTurns', {starts: [4, 0], version: page.version});
  assert.equal(await channel.call<ContextView | null>('context', {runId: 'main'}), null);
  assert.deepEqual((await channel.call<HistoryPage>('history.list', {})).messages.map(message => message.text), ['two', 'reply two']);
  await assert.rejects(channel.call('history.deleteTurns', {starts: [0], version: page.version}), /历史已更新/);
  await channel.call('history.undo');
  assert.deepEqual((await channel.call<ContextView>('context', {runId: 'main'})).checkpoint, checkpoint);
  assert.deepEqual((await channel.call<HistoryPage>('history.list', {})).messages.map(message => message.text), history.map(message => 'text' in message ? message.text : ''));
});

test('native directory skills, personal records and plugin skills share metadata and bounded resource reads', async t => {
  const root = await mkdtemp(join(tmpdir(), 'nexus-disk-skills-'));
  const work = join(root, 'work');
  const personal = join(root, 'personal');
  await mkdir(join(work, '.nexus', 'skills', 'review', 'ref'), {recursive: true});
  await mkdir(join(personal, 'skills', 'help'), {recursive: true});
  await writeFile(join(work, '.nexus', 'skills', 'review', 'SKILL.md'),
    '---\nname: review\ndescription: >-\n  Review behavior\n  in context\nwhen: On a patch\n---\nProject skill body');
  await writeFile(join(work, '.nexus', 'skills', 'review', 'ref', 'large.txt'), 'x'.repeat(24_000) + 'tail');
  await writeFile(join(personal, 'skills', 'help', 'SKILL.md'), '---\nname: help\ndescription: Data directory skill\n---\nData skill body');
  const host = desktop();
  host.skills = {
    async list(dir, signal) {
      return [
        ...(await discoverDirectorySkills(dir, '.nexus/skills', signal)).map(entry => ({origin: 'workspace' as const, folder: entry.id, manifest: entry.manifest})),
        ...(await discoverDirectorySkills(personal, 'skills', signal)).map(entry => ({origin: 'data' as const, folder: entry.id, manifest: entry.manifest})),
      ];
    },
    read(dir, origin, id, resource, signal) {
      return origin === 'workspace' ? readDirectorySkill(dir, '.nexus/skills', id, resource, signal)
        : readDirectorySkill(personal, 'skills', id, resource, signal);
    },
  };
  const {channel, nexus} = await setup({platform: 'desktop', workspace: work, desktop: host});
  t.after(async () => {await nexus.close(); await rm(root, {recursive: true, force: true});});
  await channel.call('skills.save', {name: 'local', description: 'Saved by owner', when: 'When editing', content: 'Personal body',
    resources: {'refs/note.txt': 'stored reference'}});
  await channel.call('plugin.install', {package: {
    manifest: {id: 'sample-skill', name: 'Skill package', version: '1'}, source: 'globalThis.nexusPlugin={};',
    skills: [{name: 'quick', description: 'Quick help', content: 'Guest skill body', resources: {'refs/help.txt': 'guest resource'}}],
  }});
  const list = await channel.call<{id: string; description: string; when?: string}[]>('skills.list');
  assert.deepEqual(list.map(item => item.id).sort(), ['builtin:ling-nexus-guide', 'builtin:nexus-extension-builder', 'data:help', 'personal:local', 'plugin:sample-skill/quick', 'workspace:review']);
  assert.equal(list.find(item => item.id === 'workspace:review')?.description, 'Review behavior in context');
  assert.equal(list.find(item => item.id === 'workspace:review')?.when, 'On a patch');
  const resource = await channel.call<{text: string; pages: number}>('skills.read', {id: 'workspace:review', resource: 'ref/large.txt', page: 2});
  assert.equal(resource.text, 'tail');
  assert.equal(resource.pages, 2);
  assert.equal((await channel.call<{text: string}>('skills.read', {id: 'plugin:sample-skill/quick', resource: 'refs/help.txt'})).text, 'guest resource');
  assert.equal((await channel.call<{text: string}>('skills.read', {id: 'personal:local', resource: 'refs/note.txt'})).text, 'stored reference');
  await assert.rejects(channel.call('skills.read', {id: 'workspace:review', resource: '../NEXUS.md'}), /相对路径/);
  await channel.call('input', {text: 'Summarize available skill metadata'});
  await state(channel, 'main', 'idle');
  const context = await channel.call<ContextView>('context', {runId: 'main'});
  assert(context.dynamic.some(text => text.includes('Review behavior') && text.includes('On a patch') && text.includes('Quick help')));
  assert(![...context.static, ...context.dynamic].some(text => text.includes('Project skill body')));
  await channel.call('plugin.enable', {id: 'sample-skill', enabled: false});
  assert(!(await channel.call<{id: string}[]>('skills.list')).some(item => item.id.startsWith('plugin:')));
});

test('nested project rules reach the model before the first targeted write can be approved', async t => {
  const root = await mkdtemp(join(tmpdir(), 'nexus-dynamic-rules-'));
  const work = join(root, 'work');
  await mkdir(join(work, 'sub'), {recursive: true});
  await writeFile(join(root, 'AGENTS.md'), 'parent-outside-must-not-load');
  await writeFile(join(work, 'AGENTS.md'), 'root-project-rule');
  await writeFile(join(work, 'sub', 'NEXUS.md'), 'sub-project-rule-first');
  const host = desktop(workspaceTools);
  host.context = workspaceContext;
  host.touched = workspaceTouched;
  const planned: Request[] = [];
  const {channel, nexus} = await setup({platform: 'desktop', workspace: work, desktop: host, fetcher: fake(body => {
    planned.push(body);
    if (body.messages.some(message => message.role === 'tool' && String(message.content).includes('replaced.txt'))) return answer('Written');
    if (lastUser(body) === 'refresh rule') return answer('Refreshed');
    return tools(use('write', {path: 'sub/replaced.txt', content: 'real bytes'}, `w${planned.length}`));
  })});
  t.after(async () => {await nexus.close(); await rm(root, {recursive: true, force: true});});
  await channel.call('input', {text: 'write under sub'});
  const pending = (await state(channel, 'main', 'approval')).pending!;
  assert(planned[0].messages.some(message => String(message.content).includes('root-project-rule')));
  assert(!planned[0].messages.some(message => String(message.content).includes('sub-project-rule-first')));
  assert.equal(planned.length, 2);
  assert(planned[1].messages.some(message => message.role === 'tool' && String(message.content).includes('剩余操作未执行')));
  assert(planned[1].messages.some(message => String(message.content).includes('sub-project-rule-first')));
  assert(!planned.some(body => body.messages.some(message => String(message.content).includes('parent-outside-must-not-load'))));
  await assert.rejects(readFile(join(work, 'sub', 'replaced.txt')));
  await channel.call('approval', {id: pending.id, allow: true});
  await state(channel, 'main', 'idle');
  assert.equal(await readFile(join(work, 'sub', 'replaced.txt'), 'utf8'), 'real bytes');
  assert(planned[2].messages.some(message => message.role === 'tool' && String(message.content).includes('replaced.txt')));
  await writeFile(join(work, 'sub', 'NEXUS.md'), 'sub-project-rule-updated');
  await channel.call('input', {text: 'refresh rule'});
  await state(channel, 'main', 'idle');
  const context = await channel.call<ContextView>('context', {runId: 'main'});
  assert(!context.static.some(value => value.includes('project-rule')));
  assert(context.dynamic.some(value => value.includes('sub/NEXUS.md') && value.includes('sub-project-rule-updated')));
});

test('a cross-directory patch discovers rules for targets the model has not read', async t => {
  const work = await mkdtemp(join(tmpdir(), 'nexus-patch-rules-'));
  await mkdir(join(work, 'docs'));
  await mkdir(join(work, 'code'));
  await writeFile(join(work, 'docs', 'NEXUS.md'), 'docs rule fixture');
  await writeFile(join(work, 'code', 'NEXUS.md'), 'code rule fixture');
  const files = ['docs/note.txt', 'code/note.txt'];
  for (const file of files) await writeFile(join(work, file), 'before');
  const patch = {files: files.map(path => ({path, action: 'edit', oldText: 'before', newText: 'after'}))};
  const planned: Request[] = [];
  const {channel, nexus} = await setup({
    platform: 'desktop', workspace: work,
    desktop: {...desktop(workspaceTools), context: workspaceContext, touched: workspaceTouched},
    fetcher: fake(body => {
      planned.push(body);
      if (planned.length === 1) return tools(use('read', {path: files[0]}));
      if (planned.length <= 3) return tools(use('apply_patch', patch, 'patch-' + planned.length));
      return answer('Updated both files');
    }),
  });
  t.after(async () => { await nexus.close(); await rm(work, {recursive: true, force: true}); });
  await channel.call('input', {text: 'Read the documentation note, then update both notes'});
  const pending = (await state(channel, 'main', 'approval')).pending!;
  const saw = (request: Request, rule: string) => request.messages.some(message =>
    message.role === 'system' && String(message.content).includes(rule));
  assert.equal(planned.length, 3);
  assert(saw(planned[1], 'docs rule fixture'));
  assert(!saw(planned[1], 'code rule fixture'));
  assert(saw(planned[2], 'docs rule fixture') && saw(planned[2], 'code rule fixture'));
  for (const file of files) assert.equal(await readFile(join(work, file), 'utf8'), 'before');
  await channel.call('approval', {id: pending.id, allow: true});
  await state(channel, 'main', 'idle');
  for (const file of files) assert.equal(await readFile(join(work, file), 'utf8'), 'after');
});

test('an ordinary file change requires a fresh diff before an approved write', async t => {
  const work = await mkdtemp(join(tmpdir(), 'nexus-write-review-'));
  const file = join(work, 'note.txt');
  await writeFile(file, 'original');
  const {channel, nexus} = await setup({platform: 'desktop', workspace: work, desktop: desktop(workspaceTools),
    fetcher: fake(body => body.messages.some(message => message.role === 'tool') ? answer('Written')
      : tools(use('write', {path: 'note.txt', content: 'model requested text'})))});
  t.after(async () => { await nexus.close(); await rm(work, {recursive: true, force: true}); });
  await channel.call('input', {text: 'Update the note'});
  const previous = (await state(channel, 'main', 'approval')).pending!;
  assert.equal(previous.writePreview?.files?.[0].before, 'original');
  await writeFile(file, 'the owner saved another version');
  await channel.call('approval', {id: previous.id, allow: true, remember: true});
  const current = (await state(channel, 'main', 'approval')).pending!;
  assert.notEqual(current.id, previous.id);
  assert.match(current.reason ?? '', /变化|失效|changed|expired/i);
  assert.equal(current.writePreview?.files?.[0].before, 'the owner saved another version');
  assert.equal(await readFile(file, 'utf8'), 'the owner saved another version');
  await assert.rejects(channel.call('approval', {id: previous.id, allow: true}), /请求已处理/);
  await channel.call('approval', {id: current.id, allow: true});
  const done = await state(channel, 'main', 'idle');
  assert.equal(await readFile(file, 'utf8'), 'model requested text');
  const result = done.history.flatMap(message => message.results ?? []).find(item => item.id === 'write');
  assert.equal(result?.approval?.id, current.id);
  assert.equal(result?.approval?.status, 'completed');
  assert.deepEqual(result?.approval?.superseded, [previous.id]);
});

test('a stale versioned edit expires its approval and must be reread before a fresh approval', async t => {
  const work = await mkdtemp(join(tmpdir(), 'nexus-version-review-'));
  const file = join(work, 'note.txt');
  const original = 'target: old\nunrelated: original\n';
  const userEdit = 'target: old\nunrelated: owner edit\n';
  const desired = 'target: new\nunrelated: owner edit\n';
  await writeFile(file, original);
  const reads: {content: string; version: string}[] = [];
  let calls = 0, expiredWire = '', fileAtExpiredResult = '';
  const {channel, nexus} = await setup({platform: 'desktop', workspace: work, desktop: desktop(workspaceTools),
    fetcher: fake(async body => {
      const last = body.messages.at(-1);
      switch (calls++) {
        case 0: return tools(use('read', {path: 'note.txt'}, 'read-original'));
        case 1: {
          const page = JSON.parse(String(last?.content)) as {content: string; version: string};
          reads.push(page);
          return tools(use('edit', {path: 'note.txt', oldText: 'target: old', newText: 'target: new', expectedVersion: page.version}, 'edit-old'));
        }
        case 2:
          expiredWire = String(last?.content);
          fileAtExpiredResult = await readFile(file, 'utf8');
          return tools(use('read', {path: 'note.txt'}, 'read-current'));
        case 3: {
          const page = JSON.parse(String(last?.content)) as {content: string; version: string};
          reads.push(page);
          return tools(use('edit', {path: 'note.txt', oldText: 'target: old', newText: 'target: new', expectedVersion: page.version}, 'edit-current'));
        }
        default: return answer('Updated');
      }
    })});
  t.after(async () => { await nexus.close(); await rm(work, {recursive: true, force: true}); });
  await channel.call('input', {text: 'Update the target line'});
  const previous = (await state(channel, 'main', 'approval')).pending!;
  assert.equal(reads[0].content, original);
  assert(reads[0].version);
  assert.equal(previous.args.expectedVersion, reads[0].version);
  assert.equal(previous.writePreview?.files?.[0].before, original);
  await writeFile(file, userEdit);
  await channel.call('approval', {id: previous.id, allow: true, remember: true});
  const pending = await state(channel, 'main', 'approval');
  const current = pending.pending!;
  assert.notEqual(current.id, previous.id);
  assert.equal(fileAtExpiredResult, userEdit);
  assert.equal(await readFile(file, 'utf8'), userEdit);
  assert.match(expiredWire, /^\[Tool error\]/);
  assert.match(expiredWire, /文件版本.*变化|file.*version.*changed/i);
  assert.match(expiredWire, /重新读取|re-?read|read.*again/i);
  assert.equal(reads[1].content, userEdit);
  assert.notEqual(reads[1].version, reads[0].version);
  assert.equal(current.args.expectedVersion, reads[1].version);
  assert.equal(current.writePreview?.files?.[0].before, userEdit);
  assert.equal(current.writePreview?.files?.[0].after, desired);
  const expired = pending.history.flatMap(message => message.results ?? []).find(item => item.id === 'edit-old');
  assert.equal(expired?.error, true);
  assert.equal(expired?.approval?.id, previous.id);
  assert.equal(expired?.approval?.status, 'expired');
  await assert.rejects(channel.call('approval', {id: previous.id, allow: true}), /请求已处理/);
  await channel.call('approval', {id: current.id, allow: true});
  const done = await state(channel, 'main', 'idle');
  assert.equal(await readFile(file, 'utf8'), desired);
  const completed = done.history.flatMap(message => message.results ?? []).find(item => item.id === 'edit-current');
  assert.equal(completed?.approval?.id, current.id);
  assert.equal(completed?.approval?.status, 'completed');
});

test('cancelling a waiting writer preserves the first writer’s lock until it finishes', async t => {
  const releases = new Map<string, () => void>();
  const entered: string[] = [];
  const write: Tool = {name: 'write_fixture', description: 'writes a fixture', inputSchema: {type: 'object'},
    readOnly: false, mutatesWorkspace: true,
    execute: async (args, ctx) => {
      ctx.signal.throwIfAborted();
      const label = String(args.value);
      entered.push(label);
      await new Promise<void>((resolve, reject) => {
        releases.set(label, resolve);
        ctx.signal.addEventListener('abort', () => reject(ctx.signal.reason), {once: true});
      });
      return label;
    }};
  const {channel, nexus} = await setup({platform: 'desktop', workspace: '/repo', desktop: desktop(() => [write]),
    fetcher: fake(body => isReport(body) ? answer('Done') : body.messages.some(message => message.role === 'tool')
      ? finishWork('Done') : tools(use('write_fixture', {value: lastUser(body)})))});
  t.after(() => nexus.close());
  await channel.call('settings.save', {mode: 'allow'});
  const start = (text: string) => channel.call<{id: string}>('run.create', {title: text, text});
  const first = await start('first');
  await until(async () => entered.includes('first') ? true : undefined, 'first write');
  const second = await start('second');
  await state(channel, second.id, 'running');
  const third = await start('third');
  await state(channel, third.id, 'running');
  await channel.call('run.control', {runId: second.id, action: 'stop'});
  await state(channel, second.id, 'cancelled');
  await delay(25);
  assert.deepEqual(entered, ['first']);
  releases.get('first')!();
  await state(channel, first.id, 'done');
  await until(async () => entered.includes('third') ? true : undefined, 'third write');
  assert.deepEqual(entered, ['first', 'third']);
  releases.get('third')!();
  await state(channel, third.id, 'done');
});

test('new owner input interrupts a pending approval and continues without parking', async t => {
  let writes = 0;
  const change: Tool = {name:'change', description:'Fixture write', inputSchema:{type:'object'},
    readOnly:false, mutatesWorkspace:false, execute:async () => { writes++; return 'saved'; }};
  const {nexus, channel} = await setup({platform:'desktop', desktop:desktop(() => [change]),
    fetcher:fake(body => lastUser(body).includes('Change topic') ? answer('Answered the new topic') : tools(use('change')))});
  t.after(() => nexus.close());
  await channel.call('input', {text:'Ask for a write'});
  const request = (await state(channel,'main','approval')).pending!;
  await channel.call('input', {text:'Change topic'});
  const done = await state(channel,'main','idle');
  assert.equal(done.history.at(-1)?.text,'Answered the new topic');
  assert.equal(writes,0);
  const interrupted = done.history.flatMap(message => message.results ?? []).find(item => item.id === 'change');
  assert.equal(interrupted?.approval?.id, request.id);
  assert.equal(interrupted?.approval?.status, 'cancelled');
  await assert.rejects(channel.call('approval',{id:request.id,allow:true}), /请求已处理/);
});

test('after-turn input leaves a pending approval active until it is decided', async t => {
  let writes = 0;
  const change: Tool = {name: 'change', description: 'Fixture write', inputSchema: {type: 'object'},
    readOnly: false, mutatesWorkspace: false, execute: async () => { writes++; return 'saved'; }};
  const {nexus, channel} = await setup({platform: 'desktop', desktop: desktop(() => [change]),
    fetcher: fake(body => lastUser(body) === 'follow-up' ? answer('Follow-up answered')
      : body.messages.at(-1)?.role === 'tool' ? answer('First request finished') : tools(use('change')))});
  t.after(() => nexus.close());
  await channel.call('input', {text: 'First request'});
  const initial = await state(channel, 'main', 'approval');
  const request = initial.pending!;
  assert(initial.turnId);
  await assert.rejects(channel.call('input', {text: 'missing turn', delivery: 'steer'}));
  await assert.rejects(channel.call('input', {text: 'stale turn', delivery: 'steer', expectedTurnId: `${initial.turnId}-stale`}));
  await channel.call('input', {text: 'follow-up', delivery: 'after_turn'});
  const waiting = await state(channel, 'main', 'approval');
  assert.equal(waiting.pending?.id, request.id);
  assert.equal(waiting.turnId, initial.turnId);
  assert(waiting.inbox.some(message => message.text === 'follow-up' && message.delivery === 'after_turn'));
  assert.equal(writes, 0);
  await channel.call('approval', {id: request.id, allow: true});
  const done = await until(async () => {
    const run = await state(channel, 'main');
    return run.status === 'idle' && run.history.some(message => message.text === 'Follow-up answered') ? run : undefined;
  }, 'follow-up answered after approval');
  assert.equal(writes, 1);
  const firstReply = done.history.findIndex(message => message.text === 'First request finished');
  const followUp = done.history.findIndex(message => message.text === 'follow-up');
  assert(firstReply >= 0 && followUp > firstReply);
  assert(!done.history.some(message => message.text === 'missing turn' || message.text === 'stale turn'));
});

test('a normal file approval keeps a full preview and records an undo', async t => {
  const root = await mkdtemp(join(tmpdir(), 'nexus-file-changes-'));
  const file = join(root, 'one.txt');
  await writeFile(file, '\uFEFFold\r\n');
  const body = {files: [{path: 'one.txt', action: 'edit', oldText: 'old', newText: 'changed'},
    {path: 'two.txt', action: 'create', newText: 'new file'}]};
  const host = desktop(workspaceTools);
  host.undoFileChanges = undoFileChanges;
  const {channel, nexus} = await setup({platform: 'desktop', workspace: root, desktop: host,
    fetcher: fake(request => request.messages.at(-1)?.role === 'tool' ? answer('applied') : tools(use('apply_patch', body)))});
  t.after(async () => {await nexus.close(); await rm(root, {recursive: true, force: true});});
  await channel.call('input', {text: 'change both files'});
  const first = (await state(channel, 'main', 'approval')).pending!;
  assert.equal(first.writePreview?.files?.length, 2);
  await channel.call('approval', {id: first.id, allow: true});
  await state(channel, 'main', 'idle');
  assert.equal(await readFile(file, 'utf8'), '\uFEFFchanged\r\n');
  const data = {runId: 'main', id: first.id};
  const preview = await channel.call<{versions: Record<string, string>}>('fileChanges.preview', data);
  await channel.call('fileChanges.undo', {...data, versions: preview.versions});
  assert.equal(await readFile(file, 'utf8'), '\uFEFFold\r\n');
  await assert.rejects(readFile(join(root, 'two.txt')), {code: 'ENOENT'});
});

test('a patch follows the last applicable explicit deny rule', async t => {
  await Promise.all(['write', 'edit', 'writ?'].map(async policyTool => {
    const body = {files: [{path: 'locked.txt', action: 'delete'}]};
    let executed = false;
    const patch: Tool = {name: 'apply_patch', description: 'Patch', inputSchema: {type: 'object'},
      readOnly: false, mutatesWorkspace: true,
      execute: async () => {executed = true;}};
    const {nexus, channel} = await setup({platform: 'desktop', desktop: {...desktop(() => [patch]), permissionTarget: async () => ({targets: ['locked.txt']})},
      fetcher: fake(request => request.messages.at(-1)?.role === 'tool' ? answer('blocked') : tools(use('apply_patch', body)))});
    try {
      await channel.call('settings.save', {mode: 'allow', permissionRules: [
        {tool: 'apply_patch', pattern: '*', action: 'allow'}, {tool: policyTool, pattern: 'locked.txt', action: 'deny'},
      ]});
      await channel.call('input', {text: 'apply the patch'});
      const run = await state(channel, 'main', 'idle');
      assert.equal(executed, false);
      assert.match(run.history.find(item => item.role === 'tool')?.results?.[0]?.content ?? '', /权限规则拒绝/);
    } finally {await nexus.close();}
  }));
});

test('command previews and self-paginated tool results retain their cursors and log ID on the model wire', async t => {
  const log = crypto.randomUUID();
  const reply = {id: log, log, output: '\n"中'.repeat(3000), offset: 10, nextOffset: 15010, truncated: true};
  const names = ['shell', 'process_wait', 'process_read', 'process_output', 'read', 'attachment_read'];
  const toolList: Tool[] = names.filter(name => name !== 'attachment_read').map(name => ({name, description: name,
    inputSchema: {}, readOnly: true, mutatesWorkspace: false, pagedResult: true, execute: async () => reply}));
  const seen: string[] = [];
  const store = new Memory();
  const {nexus, channel} = await setup({store, platform: 'desktop', desktop: desktop(() => toolList),
    fetcher: fake(request => {
      if (request.messages.at(-1)?.role === 'tool') {
        seen.push(...request.messages.filter(item => item.role === 'tool').map(item => String(item.content)));
        return answer('read');
      }
      return tools(...names.slice(0, -1).map(name => use(name)));
    })});
  t.after(() => nexus.close());
  await channel.call('input', {text: 'Read the command and file pages'});
  await state(channel, 'main', 'idle');
  assert.equal(seen.length, names.length - 1);
  for (const content of seen) assert.deepEqual(JSON.parse(content), reply);
  assert.equal([...store.values.keys()].filter(key => key.startsWith('tool-output:')).length, 0);
});

test('one recall failure creates a notice and preserves the other recall blocks', async t => {
  const {nexus, channel} = await setup({fetcher: fake(request => {
    assert(request.messages.some(item => item.role === 'system' && String(item.content).includes('Healthy recall fixture')));
    assert(request.messages.some(item => item.role === 'system' && /本地时区 .+，Unix 毫秒 \d+/.test(String(item.content))));
    return answer('Completed with recall');
  })});
  t.after(() => nexus.close());
  for (const [id, source] of [
    ['broken-recall', 'globalThis.nexusPlugin={recall(){throw new Error("fixture recall error")}};'],
    ['healthy-recall', 'globalThis.nexusPlugin={recall(){return "Healthy recall fixture"}};'],
  ]) {
    await channel.call('plugin.install', {package: {manifest: {id, name: id, version: '1',
      prompts: {recall: 'recall'}}, source}});
  }
  await channel.call('input', {text: 'Use my recall plugins'});
  const run = await state(channel, 'main', 'idle');
  assert.equal(run.history.at(-1)?.text, 'Completed with recall');
  const notices = (await channel.call<Snapshot>('snapshot')).notifications;
  assert(notices.some(notice => /broken-recall.*fixture recall error/.test(notice.text)));
});

test('file-change listing loads metadata only and long tool outputs stay readable', async t => {
  const store = new Memory();
  const {nexus, channel} = await setup({store});
  t.after(() => nexus.close());
  for (let index = 0; index < 28; index++) {
    const id = String(index);
    await saveFileChanges(store, 'main', {id, workspace: '/', at: index,
      changes: [{path: 'file.txt', before: 'before', after: index === 27 ? 'x'.repeat(800_000) : 'after'}]});
  }
  store.reads.length = 0;
  const changes = await channel.call<{id: string; undoable: boolean}[]>('fileChanges.list', {runId: 'main'});
  assert.equal(changes.length, 28);
  assert.equal(changes[0].id, '27');
  assert.equal(changes[0].undoable, true);
  assert(!store.reads.some(read => read.prefix?.startsWith('file-change:')));
  assert(await store.get('file-change:main:0'));

  const first = crypto.randomUUID();
  const storeOutput = async (id: string) => {
    const saved = await saveToolOutput(store, 'main', id, 'x'.repeat(600_000));
    await store.set(saved.rows);
    return saved;
  };
  const initial = await storeOutput(first);
  assert.equal(initial.output.length, 600_000);
  for (let index = 0; index < 8; index++) await storeOutput(crypto.randomUUID());
  assert.deepEqual(await readToolOutput(store, 'main', first, 590_000), {text: 'x'.repeat(10_000), nextOffset: 600_000, more: false});
});

test('plugin tool metadata selects permission targets and preserves opaque pages in model history', async t => {
  const seen: string[] = [];
  const {nexus, channel} = await setup({fetcher: fake(request => {
    if (request.messages.at(-1)?.role !== 'tool') {
      return tools(use('fetch_page', {resource: 'blocked'}, 'a'), use('fetch_page', {resource: 'public'}, 'b'));
    }
    seen.push(...request.messages.filter(message => message.role === 'tool').map(message => String(message.content)));
    return answer('done');
  })});
  t.after(() => nexus.close());
  await channel.call('plugin.install', {package: {
    manifest: {id: 'book', name: 'Book', version: '1', tools: [{
      name: 'fetch_page', handler: 'page', description: 'Page', inputSchema: {}, readOnly: true, mutatesWorkspace: false,
      permissionTarget: {field: 'resource'}, pagedResult: true,
    }]},
    source: `globalThis.nexusPlugin = {page: ({resource}) => resource + 'x'.repeat(32000)}`,
  }});
  await channel.call('settings.save', {permissionRules: [{tool: 'fetch_page', pattern: 'blocked', action: 'deny'}]});
  await channel.call('input', {text: 'get pages'});
  const run = await state(channel, 'main', 'idle');
  assert.match(seen[0], /权限规则拒绝/);
  assert.equal(seen[1], 'public' + 'x'.repeat(32000));
  const result = run.history.find(item => item.role === 'tool')!.results![1];
  assert.equal(result.pagedResult, true);
  assert.equal(result.output, undefined);
});

test('desktop plugin actions and records use canonical permission paths and exact approvals', async t => {
  const root = await mkdtemp(join(tmpdir(), 'nexus-paths-'));
  try {
    await writeFile(join(root, 'locked.txt'), 'original');
    const {nexus, channel} = await setup({platform: 'desktop', workspace: root,
      desktop: {...desktop(), permissionTarget: workspacePermissionTarget}});
    try {
      const target = {field: 'resource', path: true};
      const common = {description: 'record', inputSchema: {}, mutatesWorkspace: false, permissionTarget: target, handler: 'invoke'};
      await channel.call('plugin.install', {package: {manifest: {
        id: 'paths', name: 'Paths', version: '1',
        actions: [{name: 'view', handler: 'invoke', readOnly: true, permissionTarget: target}],
        tools: [{...common, name: 'lookup', readOnly: true}, {...common, name: 'change', readOnly: false}],
        pages: [{id: 'items', title: 'Items', records: {listTool: 'lookup', readTool: 'lookup', updateTool: 'change'}}],
      }, source: 'globalThis.nexusPlugin = {invoke: () => "executed"}'}});
      await channel.call('settings.save', {mode: 'ask', permissionRules: [
        {tool: '*', pattern: 'locked.txt', action: 'deny'},
      ]});
      for (const [method, action] of [['plugin.action', 'view'], ['plugin.records', 'read'], ['plugin.records', 'update']]) {
        const run = (resource: string) => channel.call(method, {id: 'paths', pageId: 'items', action, args: {resource}});
        for (const path of ['./locked.txt', 'nested/../locked.txt', join(root, 'locked.txt'),
          ...(process.platform === 'win32' ? ['LoCkEd.TxT'] : [])]) await assert.rejects(run(path), /拒绝/);
        await assert.rejects(run('../outside.txt'), /outside/);
        assert.equal(await run('public.txt'), 'executed');
      }
    } finally { await nexus.close(); }
  } finally { await rm(root, {recursive: true, force: true}); }
});

const requests = async (channel: Channel) =>
  (await channel.call<{requests: ModelRequestSummary[]}>('model.requests.list')).requests;

test('model.generate is metered per invocation, text only, audited and never re-enters lifecycle hooks', async t => {
  const calls: Request[] = [];
  const {channel, nexus} = await setup({fetcher: fake(body => {
    calls.push(body);
    if (lastUser(body) === 'extract') return answer('summary');
    return body.messages.at(-1)?.role === 'tool' ? answer('done') : tools(use('summarize'));
  })});
  t.after(() => nexus.close());
  await channel.call('model.save', {profile: {...profile, id: 'alternate', model: 'small'}});
  await channel.call('plugin.install', {package: {
    manifest: {id: 'generate', name: 'Generate', version: '1', capabilities: ['model.generate', 'store.set'],
      hooks: {before_model_call: 'noop', after_model_call: 'noop'}, prompts: {identity: 'inspect'},
      actions: [{name: 'again', handler: 'generate', readOnly: true}],
      tools: [{name: 'summarize', handler: 'generate', readOnly: true, mutatesWorkspace: false, description: 'Summarize', inputSchema: {}}]},
    source: `globalThis.nexusPlugin = {
      noop: () => null,
      inspect: (_, h) => 'prompt grants:' + Object.keys(h).length,
      async generate(_, h) {
        const call = () => h['model.generate']({modelId:'alternate', prompt:'extract', runId:'fake'});
        const result = await Promise.all([call(),call()]);
        try {await call();} catch (error) {return [result, String(error), Object.keys(h)];}
      }
    }`,
  }});
  await channel.call('input', {text: 'test'});
  const run = await state(channel, 'main', 'idle');
  const result = JSON.parse(run.history.find(item => item.role === 'tool')!.results![0].content);
  assert.deepEqual(result[0], [{text: 'summary'}, {text: 'summary'}]);
  assert.match(result[1], /额度/);
  assert.deepEqual(result[2], ['model.generate']);
  assert(calls[0].messages.some(item => String(item.content).includes('prompt grants:0')));
  assert.deepEqual(await channel.call('plugin.action', {id:'generate', action:'again'}), result);
  assert.equal(calls.length, 6);
  assert(calls.filter(item => item.model === 'small').every(item => !item.tools));
  const audits = (await requests(channel)).filter(request => request.purpose === 'plugin');
  assert.equal(audits.length, 4);
  assert(audits.every(request => request.pluginId === 'generate' && request.status === 'completed'
    && request.model === 'small' && request.runId === 'main' && request.scope === 'main'));
  const hooks = await channel.call<{hook: string}[]>('plugin.hooks.list', {id: 'generate'});
  assert.deepEqual(hooks.map(entry => entry.hook), ['after_model_call','before_model_call','after_model_call','before_model_call']);
});

const compactSlot = 'context.compactor';
const compactorSample = {
  manifest: {
    id: 'compactor', name: '交接摘要', version: '1.0.0', apiVersion: 2,
    capabilities: ['model.generate', 'config.get'], slots: {'context.compactor': 'compact'},
    fields: [{key: 'simulateFailure', label: '模拟压缩失败，验证系统回退', type: 'boolean'}],
  },
  source: `globalThis.nexusPlugin = {
    async compact(input, host) {
      if (await host['config.get']({key: 'simulateFailure'})) throw new Error('示范插件模拟压缩失败');
      const through = input.through > input.from ? input.through : input.boundaries.at(-1);
      const prefix = input.history.slice(0, through - input.from);
      const limit = Math.max(1, Math.floor(input.budget.available * 0.65));
      const prior = (input.previous?.summary ?? '').slice(0, Math.floor(limit / 3));
      const recent = prefix.map(item => JSON.stringify(item)).join('\\n').slice(-(limit - prior.length));
      const {text} = await host['model.generate']({
        modelId: input.modelId,
        system: '将历史资料整理成交接摘要，分为目标、已验证进展、待办。',
        prompt: '既有摘要\\n' + prior + '\\n近期记录节选\\n' + recent + '\\n' + (input.force ? '请进一步精简至 120 字以内。' : '不超过 300 字。'),
      });
      return {through, summary: text, state: {count: (input.previous?.state?.count ?? 0) + 1}};
    }
  };`,
};
async function compactionFixture(t: test.TestContext, options: {
  small?: boolean; rejectFirst?: boolean; fault?: string; simulateFailure?: boolean; timeout?: number; wait?: boolean; badHook?: boolean;
} = {}) {
  const store = new Memory();
  const history: History[] = [
    {role: 'user', text: 'old request ' + 'a'.repeat(options.small ? 2400 : 22000)},
    {role: 'assistant', calls: [{name: 'read', id: 'pair', args: {}}], text: ''},
    {role: 'tool', results: [{id: 'pair', content: 'evidence', output: {id: 'ref', length: 42}}]},
    {role: 'assistant', text: 'old reply', calls: []},
  ];
  const rows = historyRows(historyPrefix('main'), history, 0);
  await store.set([row('run:main', {id:'main', title:'Test', scope:'main', workspace:'Android',
    created:1, status:'idle', steps:0, inbox:[], historyCount:history.length}), ...rows]);
  const sample = compactorSample;
  const calls: string[] = [], generations: Request[] = [];
  let pending: AbortSignal | undefined;
  const {channel, nexus} = await setup({store, samples: [sample], pluginTimeoutMs: options.timeout,
    fetcher: fake((request, signal) => {
      const system = request.messages.filter(item => item.role === 'system').map(item => String(item.content)).join('');
      if (system.includes('你负责压缩')) { calls.push('default'); return answer('built-in summary'); }
      if (system.includes('交接摘要')) {
        calls.push('plugin');
        if (options.wait) {
          pending = signal!;
          return new Promise<Response>((_resolve, reject) => signal!.addEventListener('abort', () => reject(signal!.reason), {once:true}));
        }
        return answer(lastUser(request).includes('进一步精简') ? 'forced' : 'plugin summary ' + 'z'.repeat(300));
      }
      calls.push('generation');
      generations.push(request);
      if (options.rejectFirst && generations.length === 1) return new Response('context_length_exceeded', {status:400});
      return answer('finished');
    })});
  t.after(() => nexus.close());
  await channel.call('model.save', {profile: {...profile, contextWindow: 10000, capabilities: {tools:false}}});
  if (options.fault) {
    await channel.call('plugin.install', {package: {manifest: sample.manifest,
      source: `globalThis.nexusPlugin = {compact(input,host){ ${options.fault} }}`}});
  } else await channel.call('plugin.install', {sampleId: 'compactor'});
  if (options.badHook) await channel.call('plugin.install', {package: {
    manifest: {id: 'hook-failure', name: 'Hook', version: '1', hooks: {before_compaction: 'before'}},
    source: 'globalThis.nexusPlugin = {before(){throw new Error("independent hook error")}}',
  }});
  if (options.simulateFailure) await channel.call('plugin.configure', {id:'compactor', config:{simulateFailure:true}});
  await channel.call('slot.bind', {name:compactSlot, pluginId:'compactor'});
  await channel.call('input', {text:'owner current input'});
  const finish = async () => {
    const run = await state(channel, 'main', 'idle');
    assert.equal(run.history.at(-1)?.text, 'finished');
    assert.deepEqual((await store.list('history:main:')).slice(0, rows.length), rows);
    assert.equal(lastUser(generations.at(-1)!), 'owner current input');
    const context = await channel.call<ContextView>('context', {runId:'main'});
    assert(context.estimatedInputTokens! <= context.contextWindow! - context.maxOutputTokens!);
    assert.equal(context.checkpoint?.through, 4);
    assert.deepEqual(context.checkpoint.toolOutputs, [{id:'ref',length:42}]);
    return context.checkpoint;
  };
  return {finish, channel, calls, generations, pending: () => pending, store};
}

test('before_compaction errors belong to the hook and do not interrupt a separate strategy', async t => {
  const {finish, channel, calls, store} = await compactionFixture(t, {badHook: true});
  const checkpoint = await finish();
  assert.equal(checkpoint.pluginId, 'compactor');
  assert.deepEqual(calls, ['plugin', 'generation']);
  const notices = (await channel.call<Snapshot>('snapshot')).notifications;
  assert.equal(notices.length, 1);
  assert.match(notices[0].text, /hook-failure.*independent hook error/);
  assert.doesNotMatch(notices[0].text, /compactor/);
  const persisted = JSON.parse((await store.get('run:main'))!);
  assert.deepEqual(persisted.checkpoint.state, {count: 1});
  assert(!persisted.context.checkpoint);
});

test('the built sample replaces normal compaction and receives its state on a forced retry', async t => {
  const {channel, calls, generations, finish} = await compactionFixture(t, {rejectFirst:true});
  const checkpoint = await finish();
  assert.deepEqual(calls, ['plugin','generation','plugin','generation']);
  assert.equal(checkpoint.pluginId,'compactor');
  assert.equal(checkpoint.summary,'forced');
  assert.deepEqual(checkpoint.state,{count:2});
  assert.match(JSON.stringify(generations[0]), /plugin summary/);
  assert.match(JSON.stringify(generations[1]), /forced/);
  assert(!(await channel.call<Snapshot>('snapshot')).notifications.length);
  assert.deepEqual((await requests(channel)).map(item => [item.purpose, item.status]), [
    ['generation','completed'],['plugin','completed'],['generation','failed'],['plugin','completed'],
  ]);
});

test('a provider overflow below the normal threshold dispatches the bound strategy', async t => {
  const {calls, finish} = await compactionFixture(t, {rejectFirst:true, small:true});
  assert.equal((await finish()).summary, 'forced');
  assert.deepEqual(calls, ['generation','plugin','generation']);
});

for (const [label, options, message] of [
  ['guest exception', {simulateFailure:true}, /模拟压缩失败/],
  ['sandbox timeout', {timeout:200, wait:true}, /timed out/],
  ['split tool pair', {fault:"return {through:2,summary:'split'}"}, /配对/],
  ['oversized output', {fault:"return {through:4,summary:'x'.repeat(40000)}"}, /超出/],
  ['out-of-range checkpoint', {fault:"return {through:50,summary:'bad'}"}, /范围/],
  ['oversized checkpoint state', {fault:"return {through:4,summary:'ok',state:'态'.repeat(22000)}"}, /64 KiB/],
  ['forged messages', {fault:"return {through:4,summary:'bad',messages:[]}"}, /仅允许/],
] as const) test('compactor falls back to the built-in implementation on ' + label, async t => {
  const {channel, calls, finish, pending} = await compactionFixture(t, options);
  const checkpoint = await finish();
  assert.equal(checkpoint.summary,'built-in summary');
  assert.equal(checkpoint.pluginId,undefined);
  assert.deepEqual(calls.slice(-2),['default','generation']);
  const snapshot = await channel.call<Snapshot>('snapshot');
  const notices = snapshot.notifications.filter(note => note.text.includes(compactSlot));
  assert.equal(notices.length,1);
  assert.match(notices[0].text,message);
  assert.equal(snapshot.slots![0].pluginId,'compactor');
  if (label === 'sandbox timeout') assert(pending()?.aborted);
});

test('pausing during plugin generation aborts transport and prevents fallback or any more generation', async t => {
  const {channel, calls, pending} = await compactionFixture(t, {wait:true});
  const signal = await until(async () => pending(), 'plugin model request');
  await channel.call('run.control', {action:'pause'});
  assert(signal.aborted);
  await until(async () => (await requests(channel)).find(item => item.status === 'cancelled'), 'cancel audit');
  assert.deepEqual(calls,['plugin']);
  const snapshot = await channel.call<Snapshot>('snapshot');
  assert.equal(snapshot.runs[0].status,'paused');
  assert.equal(snapshot.notifications.length,0);
  assert.equal(snapshot.runs[0].compressedThrough,0);
});
