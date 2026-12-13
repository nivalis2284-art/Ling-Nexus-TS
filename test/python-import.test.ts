import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { Nexus } from '../src/core/nexus.js';
import type { HistoryPage, Snapshot } from '../src/core/types.js';
import { importPythonHome } from '../src/desktop/python-import.js';
import { SqliteStorage } from '../src/desktop/storage.js';

test('Python import restores the actual legacy record layout into a new desktop profile', async t => {
  const root = await mkdtemp(join(tmpdir(), 'nexus-python-fixture-'));
  t.after(() => rm(root, {recursive: true, force: true}));
  const legacy = join(root, 'legacy');
  const target = join(root, 'converted');
  const workspace = join(root, '项目');
  const sourceId = 'slonglegacy';
  const attachment = 'a_' + 'a'.repeat(32);
  const missing = 'a_' + 'b'.repeat(32);
  const files = join(legacy, 'attachments', 'sessions', sourceId, attachment);
  await Promise.all([mkdir(join(legacy, 'sessions'), {recursive: true}), mkdir(join(files, 'original'), {recursive: true}),
    mkdir(workspace)]);
  const content = Buffer.from('旧版附件原件\n');
  await writeFile(join(files, 'original', '资料.txt'), content);
  await writeFile(join(files, 'meta.json'), JSON.stringify({name: '资料.txt', size: content.length, mime: 'text/plain',
    sha256: createHash('sha256').update(content).digest('hex')}));
  const index = new DatabaseSync(join(legacy, 'tasks.sqlite3'));
  index.exec("CREATE TABLE ling_identity (id INTEGER PRIMARY KEY, session_id TEXT); INSERT INTO ling_identity VALUES (1, 'slonglegacy')");
  index.close();
  const config = {
    workspace, projects: [{path: workspace, name: '旧项目'}], current: {provider: 'old', model: 'chosen'}, effort: 'high',
    permission: 'yolo', providers: [{id: 'old', name: '旧接口', family: 'openai_responses', base_url: 'https://model.invalid/v3',
      models: [{id: 'first'}, {id: 'chosen', context_window_tokens: 32_000, max_output_tokens: 1_000, capabilities: {tools: true}}]}],
  };
  const configFile = join(legacy, 'config.json');
  await writeFile(configFile, JSON.stringify(config));
  await writeFile(join(legacy, 'credentials.json'), JSON.stringify({old: 'fixture-key'}));
  const history = [
    {kind: 'meta', id: sourceId},
    {kind: 'user', text: ' '},
    {kind: 'assistant', thinking: '孤立的推理没有可重放的回复'},
    {kind: 'user', text: '读取旧文档', at: '2025-09-01T03:00:00Z', attachments: [{id: attachment, original_path: '/old/path'}, {id: missing}]},
    {kind: 'assistant', text: '需要查看原件', thinking: '可读思路', usage: {input_tokens: 100, cached_input_tokens: 20},
      tool_calls: [{id: 'finished', name: 'read', arguments: {path: '资料.txt'}}, {id: 'unconfirmed', name: 'write', arguments: {}}]},
    {kind: 'tool', text: '已读取', tool_call_id: 'finished', name: 'read', ok: true},
    {kind: 'assistant', text: '原来的总结'},
  ].map(value => JSON.stringify(value)).join('\n') + '\n{"kind":';
  const sourceFile = join(legacy, 'sessions', sourceId + '.jsonl');
  await writeFile(sourceFile, history);
  assert.deepEqual(await importPythonHome(legacy, target, {includeCredentials: true}),
    {history: 5, attachments: 1, profiles: 2, truncatedTail: true, warnings: [`旧版附件缺失，已跳过：${missing}`]});
  await assert.rejects(importPythonHome(legacy, target), {code: 'EEXIST'});
  assert.equal(await readFile(configFile, 'utf8'), JSON.stringify(config));
  assert.equal(await readFile(sourceFile, 'utf8'), history);
  const state = new SqliteStorage(join(target, 'state.sqlite'));
  const secrets = new SqliteStorage(join(target, 'secrets.sqlite'));
  let modelCalls = 0;
  const nexus = new Nexus({platform: 'desktop', store: state, secrets,
    desktop: {tools: () => [], workspace: async path => path, writeKey: async path => path},
    fetcher: async () => { modelCalls++; throw new Error('import must not send model requests'); }});
  try {
    await nexus.start();
    const channel = nexus.channel();
    const view = await channel.call<Snapshot>('snapshot');
    const chosen = view.models.find(model => model.id === view.settings.mainModelId);
    assert.equal(chosen?.model, 'chosen');
    assert.equal(chosen?.contextWindow, 32_000);
    assert.equal(chosen?.hasKey, true);
    assert.equal(view.settings.mainEffort, 'high');
    assert.equal(view.settings.mode, 'ask');
    assert.equal(view.projects.find(item => item.workspace === workspace)?.name, '旧项目');
    const messages = (await channel.call<HistoryPage>('history.list', {runId: 'main'})).messages;
    assert.equal(messages[0].text, '读取旧文档');
    assert.equal(messages[1].thinking, '可读思路');
    assert.deepEqual(messages[1].usage, {input: 100, cacheRead: 20});
    assert.deepEqual(messages[1].calls?.map(call => call.id), ['finished']);
    assert.equal(messages[2].results?.[0].content, '已读取');
    assert.match(messages[3].text!, /缺少确认结果/);
    assert.equal(messages[4].text, '原来的总结');
    const original = await channel.call<{data: string}>('attachment.get', {runId: 'main', id: attachment});
    assert.deepEqual(Buffer.from(original.data, 'base64'), content);
    assert.equal(modelCalls, 0);
  } finally {
    await nexus.close();
    state.close();
    secrets.close();
  }
});
