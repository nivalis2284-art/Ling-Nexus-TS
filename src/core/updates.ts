import manifest from '../../package.json' with {type: 'json'};
import {object} from './input.js';
import type {Channel} from './types.js';

const repo = 'nivalis2284-art/Ling-Nexus-TS';
const releases = 'https://github.com/' + repo + '/releases';
const latest = 'https://api.github.com/repos/' + repo + '/releases/latest';
const hash = /^[a-f0-9]{64}$/i;
type Target = 'windows' | 'android' | 'source';
export interface UpdateInfo {
  current: string;
  version: string;
  available: boolean;
  page: string;
  notes: string;
  target: Target;
  problem?: string;
}
export interface Asset {url: string; sha256: string; version: string}

function versionParts(version: string): number[] {
  const parts = version.replace(/^v/, '').split('.').map(Number);
  if (!/^v?(?:0|[1-9]\d*)(?:\.(?:0|[1-9]\d*)){2}$/.test(version) || !parts.every(Number.isSafeInteger)) {
    throw new Error('无法识别发布版本号，请查看 GitHub Releases。');
  }
  return parts;
}

// GitHub /latest and the installers use stable major.minor.patch versions.
export function compareVersions(left: string, right: string): number {
  const a = versionParts(left), b = versionParts(right);
  return Math.sign(a[0] - b[0] || a[1] - b[1] || a[2] - b[2]);
}

export function verifySha256(expected: string, actual: string): void {
  if (!hash.test(expected) || expected.toLowerCase() !== actual.toLowerCase()) {
    throw new Error('SHA-256 校验失败，已阻止安装。请重新下载。');
  }
}

export function parseRelease(value: unknown, target: Target, current = manifest.version): {info: UpdateInfo; asset?: Asset} {
  const data = object(value);
  if (typeof data.tag_name !== 'string' || data.draft || data.prerelease) throw new Error('未找到有效的正式发行版。');
  const tag = data.tag_name;
  const available = compareVersions(tag, current) > 0;
  const version = tag.replace(/^v/, '');
  const body = typeof data.body === 'string' ? data.body : '';
  const notes = body.split(/^###\s*文件校验.*$/m)[0].trim();
  const info: UpdateInfo = {current, version, available, target, notes, page: releases + '/tag/' + tag};
  if (!available || target === 'source') return {info};

  const name = target === 'android' ? 'app-debug.apk' : 'Nexus_' + version + '_x64-setup.exe';
  const url = releases + '/download/' + tag + '/' + name;
  const file = Array.isArray(data.assets) && data.assets.find(item => item?.name === name);
  if (!file || file.browser_download_url !== url) {
    return {info: {...info, problem: '发行页缺少对应平台的安装包。'}};
  }
  // v0.1.0 lists multiple artifacts. Only read the checksum in this file's table row.
  const rows = body.split(/\r?\n/).map(line => line.split('|').map(cell => cell.trim().replace(/^`|`$/g, '')))
    .filter(cells => cells[0] === '' && cells[1] === name);
  const checksum = rows[0]?.[4];
  if (rows.length !== 1 || !hash.test(checksum) ||
      (file.digest != null && String(file.digest).toLowerCase() !== 'sha256:' + checksum.toLowerCase())) {
    return {info: {...info, problem: '安装包的 SHA-256 缺失或不一致，无法安全更新。'}};
  }
  return {info, asset: {url, sha256: checksum.toLowerCase(), version}};
}

async function timed<T>(signal: AbortSignal | undefined, ms: number, task: (stop: AbortSignal) => Promise<T>): Promise<T> {
  const controller = new AbortController();
  const cancel = () => controller.abort();
  signal?.throwIfAborted();
  signal?.addEventListener('abort', cancel, {once: true});
  const timer = setTimeout(cancel, ms);
  try {
    const result = await task(controller.signal);
    controller.signal.throwIfAborted();
    return result;
  } catch (error) {
    signal?.throwIfAborted();
    if (controller.signal.aborted) throw new Error('连接 GitHub 超时，请检查网络后重试。');
    if (error instanceof TypeError) throw new Error('无法连接 GitHub，请检查网络或代理后重试。');
    throw error;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', cancel);
  }
}

export function updateChannel(channel: Channel, target: Target, request: typeof fetch,
  download?: (asset: Asset, signal: AbortSignal) => Promise<string>,
  install?: (asset: Asset) => Promise<void>): Channel {
  let offered: Asset | undefined;
  let verified: Asset | undefined;
  let busy = false;
  async function update(action: string, input: unknown, signal?: AbortSignal) {
    if (busy) throw new Error('正在处理更新，请稍候。');
    busy = true;
    try {
      if (action === 'update.check') {
        offered = verified = undefined;
        const release = await timed(signal, 15_000, async stop => {
          const response = await request(latest, {signal: stop, redirect: 'error', headers: {Accept: 'application/vnd.github+json'}});
          if (!response.ok) {
            await response.body?.cancel();
            throw new Error('GitHub 返回 HTTP ' + response.status + '，请稍后再试。');
          }
          try { return parseRelease(await response.json(), target); }
          catch (error) {
            if (error instanceof SyntaxError) throw new Error('GitHub 返回的版本信息无法读取。');
            throw error;
          }
        });
        offered = release.asset;
        return release.info;
      }
      // Callers can only refer to an offer, never supply the download address, hash or local path.
      if (!offered || object(input).version !== offered.version) throw new Error('请重新检查更新。');
      const asset = offered;
      if (action === 'update.download' && download) {
        verified = undefined;
        const actual = await timed(signal, 300_000, stop => download(asset, stop));
        verifySha256(asset.sha256, actual);
        verified = asset;
        return {sha256: asset.sha256};
      }
      if (action === 'update.install' && verified === asset && install) return await install(asset);
      throw new Error('安装包尚未通过校验。');
    } finally { busy = false; }
  }
  return {
    subscribe: listener => channel.subscribe(listener),
    call: <T>(action: string, input?: unknown, signal?: AbortSignal) => action.startsWith('update.')
      ? update(action, input, signal) as Promise<T> : channel.call<T>(action, input, signal),
  };
}
