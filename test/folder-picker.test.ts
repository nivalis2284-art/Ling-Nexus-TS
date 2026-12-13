import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import test from 'node:test';
import { desktopChannel, pickFolder } from '../src/desktop/folder-picker.js';
import { route } from '../src/desktop/server.js';
import type { Channel } from '../src/core/types.js';

test('Windows uses the built-in dialog and passes the initial path without script interpolation', async () => {
  const initial = `C:\\项目\\it's $(not a command)`;
  const chosen = 'C:\\项目\\资料';
  const result = await pickFolder(initial, {
    platform: 'win32', env: {SystemRoot: 'C:\\Windows'},
    run: async command => {
      assert.equal(command.file, 'powershell.exe');
      assert.deepEqual(command.args.slice(0, 4), ['-NoProfile', '-NonInteractive', '-STA', '-EncodedCommand']);
      assert.equal(command.env.NEXUS_FOLDER_PICKER_INITIAL, initial);
      const script = Buffer.from(command.args[4], 'base64').toString('utf16le');
      assert.match(script, /FolderBrowserDialog/);
      assert.match(script, /UserInteractive/);
      assert(!script.includes(initial));
      return {code: 0, stdout: chosen, stderr: ''};
    },
  });
  assert.deepEqual(result, {path: chosen});
  assert.deepEqual(await pickFolder('', {
    platform: 'win32', run: async () => ({code: 0, stdout: '', stderr: ''}),
  }), {path: null});
});

test('Linux chooses an installed desktop dialog, preserving paths and cancellation', async () => {
  const files: string[] = [];
  const result = await pickFolder('/home/我/space folder', {
    platform: 'linux', env: {WAYLAND_DISPLAY: 'wayland-0', XDG_CURRENT_DESKTOP: 'KDE'},
    run: async command => {
      files.push(command.file);
      if (command.file === 'kdialog') {
        assert.deepEqual(command.args, ['--getexistingdirectory', '/home/我/space folder', '--title', '选择项目文件夹']);
        throw Object.assign(new Error('missing'), {code: 'ENOENT'});
      }
      assert.deepEqual(command.args, ['--file-selection', '--directory', '--title=选择项目文件夹', '--filename=/home/我/space folder/']);
      return {code: 0, stdout: '/home/我/ chosen folder \n', stderr: ''};
    },
  });
  assert.deepEqual(files, ['kdialog', 'zenity']);
  assert.deepEqual(result, {path: '/home/我/ chosen folder '});

  let attempts = 0;
  const cancelled = await pickFolder('/tmp', {
    platform: 'linux', env: {DISPLAY: ':0', XDG_CURRENT_DESKTOP: 'GNOME'},
    run: async command => {
      attempts++;
      assert.equal(command.file, 'zenity');
      return {code: 1, stdout: '', stderr: 'Gtk-WARNING: unrelated warning'};
    },
  });
  assert.deepEqual(cancelled, {path: null});
  assert.equal(attempts, 1);

  for (const [code, stdout, expected] of [[0, '/home/我/项目\n', '/home/我/项目'], [1, '', null]] as const) {
    const kde = await pickFolder('/home/我', {
      platform: 'linux', env: {DISPLAY: ':0', XDG_CURRENT_DESKTOP: 'KDE'},
      run: async command => {
        assert.equal(command.file, 'kdialog');
        return {code, stdout, stderr: ''};
      },
    });
    assert.deepEqual(kde, {path: expected});
  }
});

test('headless, missing, and failed dialogs explain the manual path fallback', async () => {
  await assert.rejects(pickFolder('/tmp', {
    platform: 'linux', env: {}, run: async () => { throw new Error('must not launch'); },
  }), /手动输入.*绝对路径/);
  const files: string[] = [];
  await assert.rejects(pickFolder('/tmp', {
    platform: 'linux', env: {DISPLAY: ':0'}, run: async command => {
      files.push(command.file);
      throw Object.assign(new Error('missing'), {code: 'ENOENT'});
    },
  }), /手动输入.*zenity.*kdialog/);
  assert.deepEqual(files, ['zenity', 'kdialog']);
  await assert.rejects(pickFolder('/tmp', {
    platform: 'linux', env: {DISPLAY: ':0'},
    run: async () => ({code: 1, stdout: '', stderr: 'Gtk-WARNING: cannot open display: :0'}),
  }), /手动输入/);
  await assert.rejects(pickFolder('C:\\Work', {
    platform: 'win32', run: async () => ({code: 1, stdout: '', stderr: 'No interactive desktop'}),
  }), /手动输入/);
});

test('desktop picker action passes through the authenticated local Channel', async t => {
  const forwarded: unknown[] = [];
  const core: Channel = {
    async call<T>(action: string, input?: unknown): Promise<T> {
      forwarded.push({action, input});
      return 'core-result' as T;
    },
    subscribe: () => () => {},
  };
  const picked: string[] = [];
  const channel = desktopChannel(core, async (initial = '') => {
    picked.push(initial);
    return {path: initial === 'cancel' ? null : 'C:\\选择'};
  });
  const server = createServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())));
  const address = server.address();
  assert(address && typeof address !== 'string');
  const host = `127.0.0.1:${address.port}`;
  server.on('request', route(channel, host, 'test-token'));
  const request = (action: string, input: unknown, headers: Record<string, string> = {}) => fetch(`http://${host}/api/call`, {
    method: 'POST', headers: {'content-type': 'application/json', ...headers}, body: JSON.stringify({action, input}),
  });

  assert.equal((await request('desktop.folder.pick', {initial: 'blocked'})).status, 401);
  assert.equal((await request('desktop.folder.pick', {initial: 'blocked'}, {authorization: 'Bearer test-token', origin: 'http://example.test'})).status, 403);
  assert.deepEqual(picked, []);
  const authorization = {authorization: 'Bearer test-token'};
  assert.deepEqual(await (await request('desktop.folder.pick', {initial: 'C:\\起点'}, authorization)).json(), {result: {path: 'C:\\选择'}});
  assert.deepEqual(await (await request('desktop.folder.pick', {initial: 'cancel'}, authorization)).json(), {result: {path: null}});
  assert.deepEqual(picked, ['C:\\起点', 'cancel']);
  assert.deepEqual(await (await request('snapshot', {example: true}, authorization)).json(), {result: 'core-result'});
  assert.deepEqual(forwarded, [{action: 'snapshot', input: {example: true}}]);
});
