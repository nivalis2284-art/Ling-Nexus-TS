import assert from 'node:assert/strict';
import test from 'node:test';
import { Instructions } from '../src/core/instructions.js';
import type { Storage } from '../src/core/storage.js';
import type { Scope } from '../src/core/types.js';

class Memory implements Storage {
  readonly values = new Map<string, string>();
  fail = false;
  async get(key: string): Promise<string | null> { return this.values.get(key) ?? null; }
  async list(prefix: string): Promise<[string, string][]> {
    return [...this.values].filter(([key]) => key.startsWith(prefix));
  }
  async set(entries: [string, string | null][]): Promise<void> {
    if (this.fail) throw new Error('storage unavailable');
    for (const [key, value] of entries) {
      if (value === null) this.values.delete(key);
      else this.values.set(key, value);
    }
  }
}

test('migrates the legacy principles once as one intact first item', async () => {
  const store = new Memory();
  const service = new Instructions(store);
  const legacy = '  第一行\n\n  第二行\n';
  await service.load(legacy);
  const first = service.view().owner[0];
  assert.deepEqual(first, {id: first.id, text: legacy, enabled: true});
  assert.ok(first.id);
  await service.save({text: '新的指令\n第二行', enabled: true});
  await service.save({text: '暂停使用', enabled: false});
  assert.deepEqual(service.ownerText(), [legacy, '新的指令\n第二行']);
  const second = service.view().owner[1];
  await service.save({id: second.id, text: '  更新\n内容  ', enabled: false});
  assert.deepEqual(service.ownerText(), [legacy]);

  const reloaded = new Instructions(store);
  await reloaded.load(legacy);
  assert.deepEqual(reloaded.view().owner, service.view().owner);
  await reloaded.remove(first.id);
  const again = new Instructions(store);
  await again.load(legacy);
  assert.deepEqual(again.view().owner, reloaded.view().owner);
  assert.equal(again.view().owner.some(item => item.text === legacy), false);

  for (const item of again.view().owner) await again.remove(item.id);
  await again.load(legacy);
  assert.deepEqual(again.view().owner, []);
});

test('an empty legacy value is recorded as migrated and not reintroduced', async () => {
  const store = new Memory();
  const service = new Instructions(store);
  await service.load('');
  assert.deepEqual(service.view().owner, []);
  const reloaded = new Instructions(store);
  await reloaded.load('a later legacy value');
  assert.deepEqual(reloaded.view().owner, []);
});

test('roles have distinct defaults, independent overrides, and reset to the current defaults', async () => {
  const store = new Memory();
  const service = new Instructions(store);
  await service.load('');
  const initial = service.view().roles;
  const scopes: Scope[] = ['main', 'work', 'child'];
  assert.equal(new Set(scopes.map(scope => service.role(scope))).size, 3);
  for (const scope of scopes) assert.equal(initial[scope].isDefault, true);
  assert.match(initial.main.text, /work_start/);
  assert.match(initial.work.text, /executing the user's requested work/);
  assert.match(initial.child.text, /delegated scope/);

  await service.saveRole('main', ' 主交流\n\n自定义 ');
  await service.saveRole('child', '子代理\n自定义');
  assert.deepEqual(service.view().roles.main, {text: ' 主交流\n\n自定义 ', isDefault: false});
  assert.deepEqual(service.view().roles.work, initial.work);
  const reloaded = new Instructions(store);
  await reloaded.load('');
  assert.equal(reloaded.role('child'), '子代理\n自定义');
  await reloaded.resetRole('main');
  assert.deepEqual(reloaded.view().roles.main, initial.main);
  assert.deepEqual(reloaded.view().roles.child, {text: '子代理\n自定义', isDefault: false});
  await reloaded.resetRole('child');
  assert.deepEqual(reloaded.view().roles, initial);
});

test('validates edits, serializes writes, and leaves memory unchanged on storage failure', async () => {
  const store = new Memory();
  const service = new Instructions(store);
  await service.load('');
  await Promise.all([
    service.save({text: '一', enabled: true}),
    service.save({text: '二', enabled: false}),
    service.saveRole('work', '工作角色'),
  ]);
  assert.deepEqual(service.view().owner.map(item => item.text), ['一', '二']);
  await assert.rejects(service.save({text: '\n ', enabled: true}), /指令内容/);
  await assert.rejects(service.save({id: 'missing', text: '文本', enabled: true}), /找不到指令/);
  await assert.rejects(service.remove('missing'), /找不到指令/);
  await assert.rejects(service.saveRole('main', '\n '), /角色提示词/);
  await assert.rejects(service.saveRole('invalid' as Scope, '文本'), /角色/);
  const before = service.view();
  store.fail = true;
  await assert.rejects(service.save({text: '未保存', enabled: true}), /storage unavailable/);
  await assert.rejects(service.resetRole('work'), /storage unavailable/);
  assert.deepEqual(service.view(), before);
  store.fail = false;
  const reloaded = new Instructions(store);
  await reloaded.load('');
  assert.deepEqual(reloaded.view(), before);
  const copy = service.view();
  copy.owner[0].text = '外部修改';
  copy.roles.work.text = '外部修改';
  assert.deepEqual(service.view(), before);
});
