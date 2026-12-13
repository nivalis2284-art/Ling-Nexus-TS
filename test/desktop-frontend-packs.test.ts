import assert from 'node:assert/strict';
import {mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {strToU8, zipSync} from 'fflate';
import type {Channel} from '../src/core/types.js';
import type {Storage} from '../src/core/storage.js';
import {DesktopFrontendPacks} from '../src/desktop/frontend-packs.js';

test('a front-end package can be upgraded in place and an invalid update preserves the installed package', async t => {
  const root = await mkdtemp(join(tmpdir(), 'nexus-packs-'));
  t.after(() => rm(root, {recursive: true, force: true}));
  const records = new Map<string, string>();
  const store: Storage = {
    async get(key) { return records.get(key) ?? null; },
    async list(prefix) { return [...records].filter(([key]) => key.startsWith(prefix)); },
    async set(entries) { for (const [key, value] of entries) value === null ? records.delete(key) : records.set(key, value); },
  };
  const inner: Channel = {call: async () => undefined as never, subscribe: () => () => {}};
  const packs = new DesktopFrontendPacks(root, store, false);
  const channel = packs.channel(inner);
  const bundle = (version: string, includeEntry = true) => Buffer.from(zipSync({
    'manifest.json': strToU8(JSON.stringify({id: 'custom', name: 'Custom', version, author: 'Owner', description: 'Demo',
      apiVersion: 1, platforms: ['desktop'], entry: 'entry.js'})),
    ...(includeEntry ? {'entry.js': strToU8(`version ${version}`)} : {}),
  })).toString('base64');
  await channel.call('frontend.import', {data: bundle('1')});
  await channel.call('frontend.select', {id: 'custom'});
  await assert.rejects(channel.call('frontend.import', {data: bundle('broken', false)}), /缺少/);
  assert.equal((await packs.asset('/frontends/custom/entry.js'))?.content.toString(), 'version 1');
  await channel.call('frontend.import', {data: bundle('2')});
  assert.equal((await packs.asset('/frontends/custom/entry.js'))?.content.toString(), 'version 2');
  const list = await channel.call<{selected: string; packs: {id: string; version: string}[]}>('frontend.list');
  assert.equal(list.selected, 'custom');
  assert.equal(list.packs.find(pack => pack.id === 'custom')?.version, '2');
});
