import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {promises as fs} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, {type TestContext} from 'node:test';
import {
  discoverDirectorySkills, readDirectorySkill, readWorkspaceSkill, workspaceContext, workspaceSkills, workspaceTouched,
} from '../src/desktop/workspace-context.js';

async function fixture(t: TestContext) {
  const temp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'nexus-context-')));
  const workspace = path.join(temp, 'workspace');
  const outside = path.join(temp, 'outside');
  await Promise.all([fs.mkdir(workspace), fs.mkdir(outside)]);
  t.after(() => fs.rm(temp, {recursive: true, force: true}));
  return {temp, workspace, outside};
}

function link(directory: string, alias: string) {
  return fs.symlink(directory, alias, process.platform === 'win32' ? 'junction' : 'dir');
}

test('workspace rules load root and canonical touched ancestors in order and refresh each call', async t => {
  const {temp, workspace, outside} = await fixture(t);
  const product = path.join(workspace, 'product');
  const service = path.join(product, 'service');
  await fs.mkdir(service, {recursive: true});
  await fs.mkdir(path.join(workspace, 'unrelated'));
  await Promise.all([
    fs.writeFile(path.join(temp, 'AGENTS.md'), 'outside parent rules'),
    fs.writeFile(path.join(outside, 'NEXUS.md'), 'outside link rules'),
    fs.writeFile(path.join(workspace, 'AGENTS.md'), 'root rules'),
    fs.writeFile(path.join(workspace, 'NEXUS.md'), 'root custom rules'),
    fs.writeFile(path.join(product, 'CLAUDE.md'), 'parent rules'),
    fs.writeFile(path.join(service, 'AGENTS.md'), 'child rules'),
    fs.writeFile(path.join(service, 'index.ts'), 'fixture file'),
    fs.writeFile(path.join(workspace, 'unrelated', 'NEXUS.md'), 'unrelated rules'),
    link(service, path.join(workspace, 'internal-alias')),
    link(outside, path.join(workspace, 'external-alias')),
    link(product, path.join(outside, 'back-inside')),
  ]);
  const rootRules = [
    {path: 'AGENTS.md', scope: '.', content: 'root rules'},
    {path: 'NEXUS.md', scope: '.', content: 'root custom rules'},
  ];
  assert.deepEqual(await workspaceContext(workspace, []), {rules: rootRules});
  assert.deepEqual(await workspaceContext(workspace, [outside, '..', 'external-alias', 'external-alias/back-inside/service']), {rules: rootRules});
  assert.deepEqual(await workspaceTouched(workspace, {path: 'external-alias/back-inside/service/index.ts'}), []);
  assert.deepEqual(await workspaceTouched(workspace, {path: path.join(service, 'index.ts')}), ['product/service']);
  assert.deepEqual(await workspaceTouched(workspace, {path: 'internal-alias'}), ['product/service']);
  assert.deepEqual(await workspaceTouched(workspace, {path: 'internal-alias/subdir/new.txt'}), ['product/service/subdir']);
  assert.deepEqual(await workspaceTouched(workspace, {path: 'root-file.md'}), ['.']);
  assert.deepEqual(await workspaceTouched(workspace, {}), []);
  const touched = ['internal-alias', 'product/service/subdir', service];
  assert.deepEqual((await workspaceContext(workspace, touched)).rules, [
    ...rootRules,
    {path: 'product/CLAUDE.md', scope: 'product', content: 'parent rules'},
    {path: 'product/service/AGENTS.md', scope: 'product/service', content: 'child rules'},
  ]);
  await fs.writeFile(path.join(product, 'CLAUDE.md'), 'updated parent');
  await fs.rm(path.join(service, 'AGENTS.md'));
  await fs.writeFile(path.join(service, 'NEXUS.md'), '_' + '😀'.repeat(5_000));
  const refreshed = (await workspaceContext(workspace, touched)).rules;
  assert.equal(refreshed.at(-2)?.content, 'updated parent');
  assert.equal(refreshed.at(-1)?.path, 'product/service/NEXUS.md');
  assert.equal(refreshed.at(-1)?.content, '_' + '😀'.repeat(5_000));
});

test('Git context reflects the workspace branch and omits an enclosing repository', async t => {
  const {temp, workspace} = await fixture(t);
  const git = (root: string, ...args: string[]) => execFileSync('git', ['-C', root, ...args], {stdio: 'pipe'});
  try {
    git(temp, 'init', '-q', '--initial-branch=parent-private-branch');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    return t.skip('Git executable unavailable');
  }
  assert.equal((await workspaceContext(workspace, [])).git, undefined);
  git(workspace, 'init', '-q', '--initial-branch=workspace-branch');
  assert.equal((await workspaceContext(workspace, [])).git, 'Git repository workspace · branch workspace-branch · no commits yet');
  git(workspace, '-c', 'user.name=Nexus', '-c', 'user.email=fixture@example.test', 'commit', '--allow-empty', '-qm', 'fixture');
  git(workspace, 'config', 'core.longpaths', 'true');
  git(workspace, 'branch', '-m', 'updated-' + 'x'.repeat(190));
  const updated = (await workspaceContext(workspace, [])).git!;
  assert.match(updated, /^Git repository workspace · branch updated-x+ · commit [a-f0-9]+$/);
  assert.ok(updated.length < 230);
  assert.ok(!updated.includes(temp));
  git(workspace, 'checkout', '-q', '--detach');
  assert.match((await workspaceContext(workspace, [])).git!, /detached HEAD · commit [a-f0-9]+$/);
});

test('discovers workspace and personal folder manifests and confines UTF-8 resources to each skill', async t => {
  const {temp, workspace, outside} = await fixture(t);
  const base = path.join(workspace, '.nexus', 'skills');
  const skill = path.join(base, 'market-folder');
  const sibling = path.join(base, 'second');
  const personal = path.join(temp, 'data');
  assert.deepEqual(await workspaceSkills(workspace), []);
  for (const folder of [path.join(skill, 'references'), sibling, path.join(base, 'empty'), path.join(personal, 'skills', 'my-skill')]) {
    await fs.mkdir(folder, {recursive: true});
  }
  const manifest = '---\nname: 市场分析\ndescription: Read public market data\nwhen: When asked for a report\n---\nSkill body';
  await Promise.all([
    fs.writeFile(path.join(skill, 'SKILL.md'), manifest),
    fs.writeFile(path.join(sibling, 'SKILL.md'), 'the second skill'),
    fs.writeFile(path.join(personal, 'skills', 'my-skill', 'SKILL.md'), 'personal skill'),
    fs.writeFile(path.join(skill, 'references', 'notes.md'), '数据,42'),
    fs.writeFile(path.join(skill, 'references', 'binary'), Uint8Array.of(1, 0, 0xff)),
    fs.writeFile(path.join(outside, 'SKILL.md'), 'outside secret'),
    link(outside, path.join(base, 'escaped-skill')),
    link(outside, path.join(skill, 'escaped-ref')),
    link(sibling, path.join(skill, 'sibling-ref')),
  ]);
  assert.deepEqual(await workspaceSkills(workspace), [
    {id: 'market-folder', manifest},
    {id: 'second', manifest: 'the second skill'},
  ]);
  assert.deepEqual(await discoverDirectorySkills(personal, 'skills'), [{id: 'my-skill', manifest: 'personal skill'}]);
  assert.equal(await readDirectorySkill(personal, 'skills', 'my-skill', undefined), 'personal skill');
  assert.equal(await readWorkspaceSkill(workspace, 'market-folder', undefined), manifest);
  assert.equal(await readWorkspaceSkill(workspace, 'market-folder', 'references/notes.md'), '数据,42');
  for (const resource of ['../second/SKILL.md', 'sibling-ref/SKILL.md', 'escaped-ref/SKILL.md', '..\\second\\SKILL.md']) {
    await assert.rejects(readWorkspaceSkill(workspace, 'market-folder', resource), /outside the workspace/);
  }
  await assert.rejects(readWorkspaceSkill(workspace, 'market-folder', path.join(outside, 'SKILL.md')), /relative skill path/);
  await assert.rejects(readWorkspaceSkill(workspace, 'market-folder', 'references/binary'), /UTF-8 text file/);
  await assert.rejects(readWorkspaceSkill(workspace, 'escaped-skill', undefined), /outside the workspace/);
  await assert.rejects(readWorkspaceSkill(workspace, '../second', undefined), /Invalid skill ID/);
  await assert.rejects(readWorkspaceSkill(workspace, 'empty', undefined), /no readable UTF-8 SKILL.md/);
  const stopped = AbortSignal.abort(new Error('stopped'));
  await assert.rejects(workspaceContext(workspace, [], stopped), /stopped/);
  await assert.rejects(workspaceTouched(workspace, {path: 'file'}, stopped), /stopped/);
  await assert.rejects(readDirectorySkill(personal, 'skills', 'mine', undefined, stopped), /stopped/);
});

test('skill discovery preserves long manifests and front matter', async t => {
  const {workspace} = await fixture(t);
  const folder = path.join(workspace, '.nexus', 'skills', 'long-skill');
  await fs.mkdir(folder, {recursive: true});
  const frontMatter = '---\nname: 示例\ndescription: A disk skill\nwhen: On request\n---\n';
  const prefix = frontMatter + 'x'.repeat(16 * 1024 - Buffer.byteLength(frontMatter) - 1);
  const manifest = prefix + '😀 remainder of body';
  await fs.writeFile(path.join(folder, 'SKILL.md'), manifest);

  assert.deepEqual(await workspaceSkills(workspace), [{id: 'long-skill', manifest}]);
  assert.equal(await readWorkspaceSkill(workspace, 'long-skill', undefined), manifest);
});
