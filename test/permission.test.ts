import assert from 'node:assert/strict';
import test from 'node:test';
import {
  decidePermission, permissionFingerprint, permissionMatches, permissionGlob, permissionTarget, workspaceTargets, rememberedScope,
  type PermissionRequest, type PermissionRule,
} from '../src/core/permission.js';

const request = (overrides: Partial<PermissionRequest> = {}): PermissionRequest => ({
  mode: 'ask', tool: 'write', args: {path: 'notes.txt', content: 'one'}, readOnly: false, ...overrides,
});

test('existing ask and allow modes keep their default behavior', () => {
  assert.equal(decidePermission(request()), 'ask');
  assert.equal(decidePermission(request({tool: 'read', readOnly: true})), 'allow');
  assert.equal(decidePermission(request({tool: 'shell', args: {command: 'git status'}})), 'ask');
  assert.equal(decidePermission(request({mode: 'allow'})), 'allow');
  assert.equal(decidePermission(request({rules: []})), 'ask');
  assert.equal(decidePermission(request({rules: [{tool: 'edit', pattern: '*', action: 'allow'}]})), 'ask');
  assert.equal(decidePermission(request({tool: 'shell', args: {command: 'ls'},
    rules: [{tool: 'edit', pattern: '*', action: 'allow'}]})), 'ask');
});

test('the last matching rule wins for command, path and tool globs', () => {
  const rules: PermissionRule[] = [
    {tool: 'shell', pattern: '*', action: 'ask'},
    {tool: 'shell', pattern: 'git *', action: 'allow'},
    {tool: 'shell', pattern: 'git push*', action: 'deny'},
    {tool: 'writ?', pattern: 'docs/*.md', action: 'allow'},
    {tool: 'write', pattern: 'docs/private/*', action: 'deny'},
  ];
  const shell = (command: string) => decidePermission(request({tool: 'shell', args: {command}, rules}));
  assert.equal(shell('git status'), 'allow');
  assert.equal(shell('git push origin main'), 'deny');
  assert.equal(shell('ls'), 'ask');
  assert.equal(decidePermission(request({args: {path: 'docs/readme.md'}, rules})), 'allow');
  assert.equal(decidePermission(request({args: {path: 'docs/private/key.md'}, rules})), 'deny');
  assert.equal(decidePermission(request({args: {path: 'src/app.ts'}, rules})), 'ask');
  assert.equal(decidePermission(request({tool: 'shell', args: {command: 'git status'}, rules: [...rules, rules[0]]})), 'ask');
});

test('globs match whole values with fnmatch-style wildcards and character sets', () => {
  assert(permissionGlob('docs/*.[ch]', 'docs/nested/file.c'));
  assert(permissionGlob('item[0-9]?', 'item3中'));
  assert(permissionGlob('[!a-z]*', '3 files'));
  assert(!permissionGlob('[!a-z]*', 'abc'));
  assert(permissionGlob('[[]test]', '[test]'));
  assert(permissionGlob('[oops', '[oops'));
  assert(permissionGlob('one*two', 'one\ntwo'));
  assert(!permissionGlob('git *', 'say git status'));
});

test('target extraction uses current paths, shell commands and skill names', () => {
  assert.equal(permissionTarget('read', {path: 'docs\\guide.md'}), 'docs/guide.md');
  assert.equal(permissionTarget('glob', {pattern: '*.ts'}), '.');
  assert.equal(permissionTarget('shell', {command: 'git status'}), 'git status');
  assert.equal(permissionTarget('skill_read', {name: 'writing'}), 'writing');
  assert.equal(permissionTarget('skill_read', {id: 'personal:writing', name: 'fallback'}), 'personal:writing');
  assert.equal(decidePermission(request({tool: 'skill_read', args: {id: 'personal:writing'}, mode: 'allow', readOnly: true,
    rules: [{tool: 'skill_read', pattern: 'personal:writing', action: 'ask'}]})), 'ask');
  assert.equal(decidePermission(request({tool: 'skill_read', args: {name: 'writing'}, readOnly: true,
    rules: [{tool: 'skill_read', pattern: 'writing', action: 'deny'}]})), 'deny');
});

test('patch rules use one ordering for aliases, patch and wildcard rules on every path', () => {
  const ordered: PermissionRule[] = [
    {tool: 'write', pattern: 'docs/*', action: 'deny'},
    {tool: '*', pattern: 'docs/public/*', action: 'allow'},
    {tool: 'apply_patch', pattern: 'docs/public/archive/*', action: 'deny'},
  ];
  const patch = request({tool: 'apply_patch', targets: ['docs/public/index.md'], rules: ordered});
  assert.equal(decidePermission(patch), 'allow');
  assert.equal(decidePermission({...patch, targets: ['docs/public/index.md', 'docs/private/index.md']}), 'deny');
  assert.equal(decidePermission({...patch, targets: ['docs/public/archive/index.md']}), 'deny');
});

test('allow mode applies to wakes and explicit denial wins over remembered approval', () => {
  const deny: PermissionRule[] = [{tool:'write', pattern:'*', action:'deny'}];
  assert.equal(decidePermission(request({mode: 'allow', wake: true})), 'allow');
  assert.equal(decidePermission(request({mode: 'allow', rules: [{tool: '*', pattern: '*', action: 'ask'}]})), 'ask');
  assert.equal(decidePermission(request({remembered: true})), 'allow');
  assert.equal(decidePermission(request({remembered: true, rules: deny})), 'deny');
  assert.equal(decidePermission(request({mode:'allow', wake: true, rules: deny})), 'deny');
});

test('session approvals scope write directories and simple command prefixes', () => {
  const subject = {runId: 'run', workspace: '/work', sessionId: 'channel'};
  const write = (path: string, content = '') => permissionFingerprint(subject, {tool: 'write', args: {path, content}});
  assert(permissionMatches(write('docs/one.md'), write('docs/two.md', 'new')));
  assert(!permissionMatches(write('docs/one.md'), write('elsewhere/two.md')));
  assert(!permissionMatches(write('docs/one.md'), write('docs/../elsewhere/two.md')));
  const shell = (command: string, cwd = '.') => permissionFingerprint(subject, {tool: 'shell', args: {command, cwd}});
  assert(permissionMatches(shell('git status --short'), shell('git status --branch')));
  assert(!permissionMatches(shell('git status'), shell('git push')));
  assert(!permissionMatches(shell('git --version'), shell('git push')));
  assert(!permissionMatches(shell('git status'), shell('git status; git push')));
  assert(!permissionMatches(shell('git status'), shell('git status', 'other')));
});

test('metadata preserves raw workspace paths and restricts unrelated names to exact approvals', () => {
  const target = {permissionTarget: {field: 'source', path: true}};
  const args = {source: 'docs\\file', path: 'other'};
  assert.deepEqual(workspaceTargets(target, args), ['docs\\file']);
  assert.equal(permissionTarget(target, args), 'docs/file');
  assert.equal(decidePermission(request({...target, tool: 'custom', args, readOnly: true,
    rules: [{tool: 'custom', pattern: 'docs/*', action: 'deny'}]})), 'deny');
  assert.deepEqual(rememberedScope({tool: 'write', args, approvalPolicy: {remember: 'exact'}}), {kind: 'exact'});
});
