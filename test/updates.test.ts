import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {mkdtemp, readdir, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test} from 'node:test';
import {desktopUpdates} from '../src/desktop/updates.js';
import {EntityHost} from '../src/core/entities.js';
import {Nexus} from '../src/core/nexus.js';
import {row} from '../src/core/storage.js';
import type {Channel, Snapshot} from '../src/core/types.js';
import {compareVersions, parseRelease, updateChannel, verifySha256} from '../src/core/updates.js';
import {Memory} from './loop-fixture.js';
import published from './release-v0.1.0.json' with {type: 'json'};

const base: Channel = {subscribe: () => () => {}, async call() { throw new Error('unexpected call'); }};
const newer = JSON.parse(JSON.stringify(published).replaceAll('0.1.0', '999.1.0'));
const input = {version: '999.1.0'};

test('stable versions compare numerically and never downgrade or install a prerelease', () => {
  assert.equal(compareVersions('v0.10.0', '0.9.99'), 1);
  assert.equal(compareVersions('1.0.0', 'v1.0.0'), 0);
  assert.equal(compareVersions('1.0.9', '1.0.10'), -1);
  for (const version of ['v1', '1.2.3-beta', '1.0.x', 'v1.0.0/other']) {
    assert.throws(() => compareVersions(version, '0.1.0'));
  }
  for (const current of ['0.1.0', '1.0.0']) {
    const result = parseRelease(published, 'windows', current);
    assert.equal(result.info.available, false);
    assert.equal(result.asset, undefined);
  }
  assert.throws(() => parseRelease({...published, prerelease: true}, 'android', '0.0.1'));
});

test('v0.1.0 GitHub table binds each checksum to the exact release asset even without API digest', () => {
  const bodyOnly = {...published, assets: published.assets.map(({digest, ...asset}) => asset)};
  for (const target of ['windows', 'android'] as const) {
    const file = published.assets.find(item => item.name.endsWith(target === 'windows' ? '.exe' : '.apk'))!;
    for (const release of [bodyOnly, published]) {
      const {asset, info} = parseRelease(release, target, '0.0.1');
      assert.equal(asset?.url, file.browser_download_url);
      assert.equal(asset?.sha256, file.digest.slice(7));
      assert.match(info.notes, /本版亮点/);
      assert.doesNotMatch(info.notes, /文件校验/);
    }
  }
  const source = parseRelease(published, 'source', '0.0.1');
  assert.equal(source.asset, undefined);
  assert.match(source.info.page, /releases\/tag\/v0\.1\.0$/);
  for (const release of [
    {...published, body: ''}, {...published, body: published.body.repeat(2)},
    {...published, assets: published.assets.map(file => ({...file, digest: 'sha256:' + '0'.repeat(64)}))},
    {...published, assets: published.assets.map(file => ({...file, browser_download_url: 'https://example.org/app-debug.apk'}))},
  ]) {
    const {asset, info} = parseRelease(release, 'android', '0.0.1');
    assert.equal(asset, undefined);
    assert.ok(info.problem);
  }
  assert.throws(() => verifySha256('', ''), /SHA-256/);
});

test('manual check only, no install without a verified download, source has no install capability', async () => {
  let checks = 0, installs = 0, valid = false;
  const check = async () => { checks++; return Response.json(newer); };
  const channel = updateChannel(base, 'windows', check, async asset => valid ? asset.sha256 : '0'.repeat(64),
    async () => { installs++; });
  assert.equal(checks, 0);
  await channel.call('update.check');
  await assert.rejects(channel.call('update.install', input), /校验/);
  await assert.rejects(channel.call('update.download', input), /SHA-256/);
  await assert.rejects(channel.call('update.install', input), /校验/);
  assert.equal(installs, 0);
  valid = true;
  await channel.call('update.download', input);
  await channel.call('update.install', input);
  assert.equal(installs, 1);
  const source = updateChannel(base, 'source', check);
  await source.call('update.check');
  await assert.rejects(source.call('update.download', input));
  await assert.rejects(source.call('update.install', input));
});

test('cancel and timeout propagate to the check or download and invalidate the install', async t => {
  const wait = (signal: AbortSignal) => new Promise<never>((_, reject) => {
    signal.addEventListener('abort', () => reject(signal.reason), {once: true});
  });
  const channel = updateChannel(base, 'windows', async (_, init) => wait(init!.signal!));
  const cancel = new AbortController();
  const checking = channel.call('update.check', {}, cancel.signal);
  cancel.abort();
  await assert.rejects(checking, {name: 'AbortError'});
  const downloads = updateChannel(base, 'windows', async () => Response.json(newer), (_, signal) => wait(signal));
  await downloads.call('update.check');
  const stop = new AbortController();
  const downloading = downloads.call('update.download', input, stop.signal);
  stop.abort();
  await assert.rejects(downloading, {name: 'AbortError'});
  t.mock.timers.enable({apis: ['setTimeout']});
  const checkTimeout = channel.call('update.check');
  t.mock.timers.tick(15_000);
  await assert.rejects(checkTimeout, /超时/);
  const downloadTimeout = downloads.call('update.download', input);
  t.mock.timers.tick(300_000);
  await assert.rejects(downloadTimeout, /超时/);
  await assert.rejects(downloads.call('update.install', input), /校验/);
});

test('update refuses a pending background run, remains usable and waits for storage close after pause', async () => {
  const shared = new Memory(), secrets = new Memory(), store = new Memory();
  await store.set([row('run:work', {id: 'work', scope: 'work', title: '任务', status: 'approval',
    workspace: '', created: 1, inbox: [], historyCount: 0, steps: 0})]);
  let closing!: () => void, release!: () => void;
  const started = new Promise<void>(resolve => { closing = resolve; });
  const done = new Promise<void>(resolve => { release = resolve; });
  let commandRunning = false;
  const host = new EntityHost({
    shared, secrets, platform: 'desktop', async remove() {}, async openStore() { return {store, close() {}}; },
    async open(entity) {
      return {store, nexus: new Nexus({platform: 'desktop', shared, secrets, store, entity}),
        hasRunningProcesses: () => commandRunning,
        async close() { closing(); await done; }};
    },
  });
  await host.start();
  const channel = host.channel();
  await channel.call('entity.create', {name: 'test'});
  await assert.rejects(host.closeForUpdate(), /先暂停/);
  assert.equal((await channel.call<Snapshot>('snapshot')).runs.find(run => run.id === 'work')?.status, 'approval');
  await channel.call('run.control', {runId: 'work', action: 'pause'});
  // Pausing work can itself wake the main conversation with a status report.
  await channel.call('run.control', {runId: 'main', action: 'pause'});
  commandRunning = true;
  await assert.rejects(host.closeForUpdate(), /后台命令/);
  commandRunning = false;
  let installed = false;
  const update = host.closeForUpdate().then(() => { installed = true; });
  await started;
  assert.equal(installed, false);
  release();
  await update;
  assert.equal(installed, true);
  await assert.rejects(channel.call('snapshot'), /正在关闭/);
});

test('desktop inspects every redirect and never requests the HTTP downgrade target', async t => {
  const requests: string[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string, options: RequestInit) => {
    if (url.endsWith('/releases/latest')) return Response.json(newer);
    assert.equal(options.redirect, 'manual');
    requests.push(url);
    assert.ok(requests.length <= 2);
    return Response.redirect(requests.length === 1 ? 'https://cdn.example.org/package' : 'http://cdn.example.org/file');
  });
  const channel = desktopUpdates(base, {async closeForUpdate() { assert.fail(); }}, {send: () => assert.fail()});
  await channel.call('update.check');
  await assert.rejects(channel.call('update.download', input), /HTTPS/);
  assert.equal(requests.length, 2);
  assert.ok(requests.every(url => url.startsWith('https://')));
  await assert.rejects(channel.call('update.install', input), /校验/);
});

test('desktop retries remove previous staging directories even on network, checksum or shutdown failure', async t => {
  const root = await mkdtemp(join(tmpdir(), 'nexus-download-test-'));
  const key = process.platform === 'win32' ? 'TEMP' : 'TMPDIR';
  const previous = process.env[key];
  process.env[key] = root;
  t.after(async () => {
    if (previous === undefined) delete process.env[key];
    else process.env[key] = previous;
    await rm(root, {recursive: true, force: true});
  });
  const digest = createHash('sha256').update('verified').digest('hex');
  const old = published.assets.find(asset => asset.name.endsWith('.exe'))!.digest.slice(7);
  const release = JSON.parse(JSON.stringify(newer).replaceAll(old, digest));
  let mode = 'verified';
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    if (url.endsWith('/releases/latest')) return Response.json(release);
    if (mode === 'offline') throw new TypeError('offline');
    if (url.endsWith('.exe')) return new Response(null, {status: 307, headers: {location: './download'}});
    assert.ok(url.startsWith('https://') && url.endsWith('/download'));
    return new Response(mode);
  });
  const channel = desktopUpdates(base, {async closeForUpdate() { throw new Error('busy'); }}, {send: () => assert.fail()});
  const download = () => channel.call('update.download', input);
  await channel.call('update.check');
  await download();
  const first = await readdir(root);
  assert.equal(first.length, 1);
  assert.match(first[0], /^Nexus-update-/);
  await download();
  const second = await readdir(root);
  assert.equal(second.length, 1);
  assert.notEqual(second[0], first[0]);
  mode = 'offline';
  await assert.rejects(download(), /无法连接/);
  assert.deepEqual(await readdir(root), []);
  mode = 'corrupt';
  await assert.rejects(download(), /SHA-256/);
  assert.deepEqual(await readdir(root), []);
  mode = 'verified';
  await download();
  await assert.rejects(channel.call('update.install', input), /busy/);
  assert.deepEqual(await readdir(root), []);
});
