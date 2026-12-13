import assert from 'node:assert/strict';
import test from 'node:test';
import type { ContextView, Snapshot } from '../src/core/types.js';
import { answer, fake, setup, state } from './loop-fixture.js';

const toolReply = (id: string, name: string, args: unknown) => Response.json({
  choices: [{
    message: {content: '', tool_calls: [{id, type: 'function', function: {name, arguments: JSON.stringify(args)}}]},
    finish_reason: 'tool_calls',
  }],
});

test('built-in skills expose progressive docs, resources and support owner disable/enable', async t => {
  const {nexus, channel} = await setup();
  t.after(() => nexus.close());
  const list = await channel.call<{id: string; name: string; source: string; editable: boolean}[]>('skills.list');
  const ids = list.map(item => item.id);
  assert(ids.includes('builtin:ling-nexus-guide'));
  assert(ids.includes('builtin:nexus-extension-builder'));
  for (const id of ['builtin:ling-nexus-guide', 'builtin:nexus-extension-builder']) {
    const entry = list.find(item => item.id === id)!;
    assert.equal(entry.source, 'builtin');
    assert.equal(entry.editable, false);
  }
  const guide = await channel.call<{text: string; resources: string[]}>('skills.read', {id: 'builtin:ling-nexus-guide'});
  assert.match(guide.text, /Ling Nexus/);
  assert(guide.resources.includes('references/capabilities.md'));
  const builderRef = await channel.call<{text: string}>('skills.read', {
    id: 'builtin:nexus-extension-builder',
    resource: 'references/plugin-reference.md',
  });
  assert.match(builderRef.text, /globalThis\.nexusPlugin/);

  await channel.call('skills.enable', {id: 'builtin:ling-nexus-guide', enabled: false});
  await assert.rejects(channel.call('skills.read', {id: 'builtin:ling-nexus-guide'}), /找不到技能/);
  const preview = await channel.call<ContextView>('context.preview', {runId: 'main'});
  assert.doesNotMatch(JSON.stringify(preview.dynamic), /builtin:ling-nexus-guide/);
  await channel.call('skills.enable', {id: 'builtin:ling-nexus-guide', enabled: true});
  const restored = await channel.call<ContextView>('context.preview', {runId: 'main'});
  assert.match(JSON.stringify(restored.dynamic), /builtin:ling-nexus-guide/);
});

test('skill_install and plugin_install validate before approval and install directly upon approval', async t => {
  let step = 0;
  const {nexus, channel} = await setup({
    fetcher: fake(request => {
      step++;
      if (step === 1) {
        return toolReply('c1', 'plugin_install', {
          manifest: {id: 'bad id!', name: 'Bad', version: '1'},
          source: 'globalThis.nexusPlugin = {};',
        });
      }
      if (step === 2) {
        assert.match(JSON.stringify(request.messages), /invalid format|无效/i);
        return toolReply('c2', 'skill_install', {
          name: 'release-check',
          description: '发版核对清单',
          when: '准备发版时',
          content: '# 发版核对\n1. 跑测试',
          resources: {'references/extra.md': '详细说明'},
        });
      }
      if (step === 3) {
        return toolReply('c3', 'plugin_install', {
          manifest: {
            id: 'quick-greet', name: '问候插件', version: '1.0.0', apiVersion: 2,
            slots: {'context.compactor': 'compact'},
            tools: [{
              name: 'quick_greet', handler: 'greet', description: '打招呼',
              inputSchema: {type: 'object', properties: {who: {type: 'string'}}, required: ['who'], additionalProperties: false},
              readOnly: true, mutatesWorkspace: false, scopes: ['main'],
            }],
          },
          source: 'globalThis.nexusPlugin = { greet(input) { return "你好，" + input.who; }, compact() { return null; } };',
        });
      }
      return answer('全部安装完成');
    }),
  });
  t.after(() => nexus.close());
  await channel.call('input', {text: '帮我装一个技能和一个插件'});

  // Invalid plugin_install fails validation directly without prompting approval; next call is skill_install approval.
  const firstApproval = await state(channel, 'main', 'approval');
  assert.equal(firstApproval.pending?.name, 'skill_install');
  await channel.call('approval', {runId: 'main', id: firstApproval.pending!.id, allow: true});

  const secondApproval = await state(channel, 'main', 'approval');
  assert.equal(secondApproval.pending?.name, 'plugin_install');
  await channel.call('approval', {runId: 'main', id: secondApproval.pending!.id, allow: true});

  const done = await state(channel, 'main', 'idle');
  assert.equal(done.history.at(-1)?.text, '全部安装完成');

  // Verify skill installed directly and readable with resource.
  const skill = await channel.call<{text: string; resources: string[]}>('skills.read', {id: 'personal:release-check'});
  assert.match(skill.text, /发版核对/);
  assert.deepEqual(skill.resources, ['references/extra.md']);

  // Verify plugin installed and enabled, and did NOT silently hijack the slot.
  const snap = await channel.call<Snapshot>('snapshot');
  const installed = snap.plugins.find(p => p.manifest.id === 'quick-greet');
  assert(installed && installed.enabled);
  const compactorSlot = snap.slots?.find(s => s.name === 'context.compactor');
  assert.equal(compactorSlot?.pluginId, null);
  assert(compactorSlot?.candidates.some(c => c.id === 'quick-greet'));
});
