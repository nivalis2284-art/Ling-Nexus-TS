import {createHash} from 'node:crypto';
import {createWriteStream} from 'node:fs';
import {mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {dirname, join} from 'node:path';
import {pipeline} from 'node:stream/promises';
import type {EntityHost} from '../core/entities.js';
import type {Channel} from '../core/types.js';
import {updateChannel, verifySha256} from '../core/updates.js';
import type {nativeShell} from './native-shell.js';

async function fetchInstaller(url: string, signal: AbortSignal): Promise<Response> {
  for (let redirects = 0; ; redirects++) {
    const response = await fetch(url, {signal, redirect: 'manual'});
    if (![301, 302, 303, 307, 308].includes(response.status)) return response;
    await response.body?.cancel();
    const location = response.headers.get('location');
    if (!location || redirects >= 5) throw new Error('安装包下载重定向无效或次数过多。');
    const next = new URL(location, url);
    if (next.protocol !== 'https:') throw new Error('已阻止不安全的下载重定向，安装包仅允许通过 HTTPS 下载。');
    url = next.href;
  }
}

export function desktopUpdates(channel: Channel, entities: Pick<EntityHost, 'closeForUpdate'>,
  shell?: Pick<ReturnType<typeof nativeShell>, 'send'>): Channel {
  if (!shell) return updateChannel(channel, 'source', fetch);
  let staged: string | undefined;
  async function discard() {
    if (!staged) return;
    await rm(dirname(staged), {recursive: true, force: true});
    staged = undefined;
  }
  return updateChannel(channel, 'windows', fetch, async (asset, signal) => {
    await discard();
    const res = await fetchInstaller(asset.url, signal);
    if (!res.ok || !res.body) {
      await res.body?.cancel();
      throw new Error('安装包下载失败，GitHub 返回 HTTP ' + res.status + '。');
    }
    const dir = await mkdtemp(join(tmpdir(), 'Nexus-update-'));
    const file = join(dir, 'Nexus-setup.exe');
    const hash = createHash('sha256');
    try {
      await pipeline(res.body, async function* (chunks) {
        for await (const chunk of chunks) {
          hash.update(chunk);
          yield chunk;
        }
      }, createWriteStream(file, {flags: 'wx'}), {signal});
      const actual = hash.digest('hex');
      verifySha256(asset.sha256, actual);
      signal.throwIfAborted();
      staged = file;
      return actual;
    } catch (error) {
      await rm(dir, {recursive: true, force: true});
      throw error;
    }
  }, async asset => {
    if (!staged) throw new Error('请重新下载更新。');
    try {
      await entities.closeForUpdate();
      // Only the parent can start an installer outside the backend's kill-on-close job.
      shell.send({type: 'installUpdate', path: staged, sha256: asset.sha256});
      staged = undefined;
    } catch (error) {
      await discard();
      throw error;
    }
  });
}
