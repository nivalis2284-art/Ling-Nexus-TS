import { createWriteStream } from 'node:fs';
import { mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, stat } from 'node:fs/promises';
import { extname, isAbsolute, join, relative, sep } from 'node:path';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { fromBufferPromise } from 'yauzl';
import { RequestError, nonempty, object } from '../core/input.js';
import { get, row, Serial, type Storage } from '../core/storage.js';
import type { Channel } from '../core/types.js';
import {
  BUILTIN_FRONTEND_ID, FRONTEND_API_VERSION, FRONTEND_ZIP_LIMIT, builtinFrontend,
  type FrontendList, type FrontendPack, type FrontendPlatform,
} from '../frontend-host/types.js';

const stateKey = 'desktop:frontend';
const expandedLimit = 64 * 1024 * 1024;
const entryLimit = 2048;
const manifestLimit = 64 * 1024;
const validId = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const reservedName = /^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i;
const unsafeCharacter = /[\p{Cc}<>:"\\|?*%#]/u;
const mime = new Map(Object.entries({
  '.mjs': 'text/javascript; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.json': 'application/json; charset=utf-8',
  '.map': 'application/json; charset=utf-8', '.txt': 'text/plain; charset=utf-8',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp',
  '.avif': 'image/avif', '.gif': 'image/gif', '.svg': 'image/svg+xml', '.ico': 'image/x-icon',
  '.woff': 'font/woff', '.woff2': 'font/woff2', '.ttf': 'font/ttf', '.otf': 'font/otf',
  '.wasm': 'application/wasm',
}));

interface Selection {
  selected: string;
}

function archivePath(name: string): string[] {
  const parts = name.split('/');
  if (parts.some(part => !part || /[. ]$/.test(part) || reservedName.test(part) || unsafeCharacter.test(part))) {
    throw new RequestError(`前端包资源路径无效：${name}`);
  }
  return parts;
}

function inside(parent: string, child: string): boolean {
  const path = relative(parent, child);
  return Boolean(path && path !== '..' && !path.startsWith(`..${sep}`) && !isAbsolute(path));
}

function missing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException).code === 'ENOENT';
}

async function exists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch (error) {
    if (missing(error)) return false;
    throw error;
  }
}

function manifest(value: unknown): FrontendPack {
  const data = object(value);
  const id = nonempty(data.id, '前端包 ID');
  if (!validId.test(id)) throw new RequestError('前端包 ID 请使用小写字母、数字、连字符和下划线，且以字母或数字开头');
  if (data.apiVersion !== FRONTEND_API_VERSION) throw new RequestError('该前端包使用的接口版本不受支持');
  if (!Array.isArray(data.platforms) || !data.platforms.length ||
      data.platforms.some(item => item !== 'desktop' && item !== 'android') || !data.platforms.includes('desktop')) {
    throw new RequestError('该前端包不支持桌面端');
  }
  const entry = nonempty(data.entry, '入口文件');
  archivePath(entry);
  if (!/\.m?js$/i.test(entry)) throw new RequestError('入口文件需要使用 .js 或 .mjs');
  let styles: string[] | undefined;
  if (data.styles !== undefined) {
    if (!Array.isArray(data.styles)) throw new RequestError('styles 需要是 CSS 文件路径列表');
    styles = data.styles.map(item => {
      const path = nonempty(item, '样式路径');
      archivePath(path);
      if (!/\.css$/i.test(path)) throw new RequestError('样式文件需要使用 .css');
      return path;
    });
  }
  return {
    id, entry, styles, apiVersion: FRONTEND_API_VERSION,
    platforms: [...new Set(data.platforms as FrontendPlatform[])],
    name: nonempty(data.name, '前端包名称'), version: nonempty(data.version, '前端包版本'),
    description: nonempty(data.description, '前端包说明'), author: nonempty(data.author, '前端包作者'),
  };
}

async function readManifest(root: string): Promise<FrontendPack> {
  const file = join(root, 'manifest.json');
  if ((await stat(file)).size > manifestLimit) throw new RequestError('前端包清单超过 64 KiB');
  let data: unknown;
  try { data = JSON.parse(await readFile(file, 'utf8')); }
  catch { throw new RequestError('无法读取前端包的 manifest.json'); }
  return manifest(data);
}

async function unpack(bytes: Buffer, target: string): Promise<Set<string>> {
  const archive = await fromBufferPromise(bytes, {lazyEntries: true, validateEntrySizes: true, strictFileNames: true});
  const files = new Set<string>();
  const paths = new Map<string, {name: string; directory: boolean}>();
  const names = new Set<string>();
  let size = 0;
  let count = 0;
  try {
    for await (const entry of archive.eachEntry()) {
      if (++count > entryLimit) throw new RequestError('压缩包内的文件超过 2048 个');
      const mode = (entry.externalFileAttributes >>> 16) & 0o170000;
      if (entry.isEncrypted() || (mode !== 0 && mode !== 0o100000 && mode !== 0o040000)) {
        throw new RequestError('前端包只接受普通文件和目录');
      }
      const directory = entry.fileName.endsWith('/');
      const path = directory ? entry.fileName.slice(0, -1) : entry.fileName;
      const parts = archivePath(path);
      const key = path.toLowerCase();
      if (names.has(key)) throw new RequestError(`压缩包包含重复路径：${path}`);
      names.add(key);
      const depth = parts.length - Number(!directory);
      for (let index = 1; index <= depth; index++) {
        const parent = parts.slice(0, index).join('/');
        const lower = parent.toLowerCase();
        const known = paths.get(lower);
        if (known && (known.name !== parent || !known.directory)) throw new RequestError(`压缩包路径冲突：${parent}`);
        paths.set(lower, {name: parent, directory: true});
      }
      const file = join(target, ...parts);
      if (directory) {
        await mkdir(file, {recursive: true});
        continue;
      }
      if (paths.has(key)) throw new RequestError(`压缩包路径冲突：${path}`);
      paths.set(key, {name: path, directory: false});
      if (entry.uncompressedSize > expandedLimit - size) throw new RequestError('前端包解压后超过 64 MiB');
      if (path === 'manifest.json' && entry.uncompressedSize > manifestLimit) throw new RequestError('前端包清单超过 64 KiB');
      await mkdir(join(target, ...parts.slice(0, -1)), {recursive: true});
      await pipeline(
        await archive.openReadStreamPromise(entry),
        new Transform({
          transform(chunk: Buffer, _encoding, done) {
            size += chunk.length;
            if (size > expandedLimit) done(new RequestError('前端包解压后超过 64 MiB'));
            else done(null, chunk);
          },
        }),
        createWriteStream(file, {flags: 'wx', mode: 0o600}),
      );
      files.add(path);
    }
  } finally {
    if (archive.isOpen) archive.close();
  }
  return files;
}

export class DesktopFrontendPacks {
  private readonly serial = new Serial();
  private readonly root: string;

  constructor(data: string, private readonly store: Storage, private readonly forcedDefault: boolean) {
    this.root = join(data, 'frontends');
  }

  channel(inner: Channel): Channel {
    return {
      subscribe: listener => inner.subscribe(listener),
      call: <T>(action: string, input?: unknown, signal?: AbortSignal): Promise<T> => {
        if (!action.startsWith('frontend.')) return inner.call<T>(action, input, signal);
        return this.serial.run(() => this.call(action, input)) as Promise<T>;
      },
    };
  }

  async asset(pathname: string): Promise<{content: Buffer; type: string} | undefined> {
    const [id, ...parts] = pathname.slice('/frontends/'.length).split('/');
    if (!validId.test(id) || !parts.length) return undefined;
    try {
      const decoded = parts.map(part => decodeURIComponent(part));
      if (decoded.some(part => part.includes('/'))) return undefined;
      archivePath(decoded.join('/'));
      const root = await realpath(this.root);
      const directory = await realpath(join(root, id));
      if (!inside(root, directory)) return undefined;
      const file = await realpath(join(directory, ...decoded));
      if (!inside(directory, file) || !(await stat(file)).isFile()) return undefined;
      return {content: await readFile(file), type: mime.get(extname(file).toLowerCase()) ?? 'application/octet-stream'};
    } catch (error) {
      if (missing(error) || error instanceof RequestError || error instanceof URIError) return undefined;
      throw error;
    }
  }

  private async selection(): Promise<Selection> {
    return await get<Selection>(this.store, stateKey) ?? {selected: BUILTIN_FRONTEND_ID};
  }

  private async save(selection: Selection): Promise<void> {
    await this.store.set([row(stateKey, selection)]);
  }

  private async list(): Promise<FrontendList> {
    const packs = [builtinFrontend];
    const installed = await readdir(this.root, {withFileTypes: true}).catch(error => {
      if (missing(error)) return [];
      throw error;
    });
    for (const dir of installed) {
      if (!dir.isDirectory() || !validId.test(dir.name)) continue;
      try {
        const pack = await readManifest(join(this.root, dir.name));
        if (pack.id === dir.name) packs.push(pack);
      } catch { /* A package removed or damaged on disk is no longer selectable. */ }
    }
    let selection = await this.selection();
    if (!packs.some(pack => pack.id === selection.selected)) {
      selection = {selected: BUILTIN_FRONTEND_ID};
      await this.save(selection);
    }
    return {packs, selected: selection.selected, forcedDefault: this.forcedDefault};
  }

  private async import(input: Record<string, unknown>): Promise<FrontendPack> {
    const data = nonempty(input.data, 'ZIP 数据');
    if (data.length > Math.ceil(FRONTEND_ZIP_LIMIT / 3) * 4) throw new RequestError('前端包超过 18 MiB');
    if (!/^[A-Za-z0-9+/]+={0,2}$/.test(data) || data.length % 4 !== 0) throw new RequestError('ZIP 数据编码无效');
    const bytes = Buffer.from(data, 'base64');
    if (bytes.length > FRONTEND_ZIP_LIMIT) throw new RequestError('前端包超过 18 MiB');
    await mkdir(this.root, {mode: 0o700, recursive: true});
    const staging = await mkdtemp(join(this.root, '.import-'));
    try {
      const files = await unpack(bytes, staging);
      if (!files.has('manifest.json')) throw new RequestError('前端包根目录缺少 manifest.json');
      const pack = await readManifest(staging);
      if (![pack.entry, ...(pack.styles ?? [])].every(path => files.has(path))) throw new RequestError('前端包缺少清单声明的入口或样式文件');
      const final = join(this.root, pack.id);
      if (!await exists(final)) await rename(staging, final);
      else {
        const backup = await mkdtemp(join(this.root, '.previous-'));
        await rm(backup, {recursive: true});
        await rename(final, backup);
        try { await rename(staging, final); }
        catch (error) {
          await rename(backup, final);
          throw error;
        }
        await rm(backup, {recursive: true, force: true});
      }
      return pack;
    } finally {
      await rm(staging, {recursive: true, force: true});
    }
  }

  private async call(action: string, input: unknown): Promise<unknown> {
    if (action === 'frontend.list') return this.list();
    const args = object(input);
    if (action === 'frontend.import') return this.import(args);
    const id = nonempty(args.id, '前端包 ID');
    if (id !== BUILTIN_FRONTEND_ID && !validId.test(id)) throw new RequestError('前端包 ID 无效');
    switch (action) {
      case 'frontend.select': {
        if (!(await this.list()).packs.some(pack => pack.id === id)) throw new RequestError('未找到该前端包', 404);
        await this.save({selected: id});
        return;
      }
      case 'frontend.remove': {
        if (id === BUILTIN_FRONTEND_ID) throw new RequestError('默认前端包无法移除');
        const directory = join(this.root, id);
        if (!await exists(directory)) throw new RequestError('前端包不存在', 404);
        const current = await this.selection();
        if (current.selected === id) {
          await this.save({selected: BUILTIN_FRONTEND_ID});
        }
        await rm(directory, {recursive: true});
        return;
      }
      default:
        throw new RequestError('未知前端包操作', 404);
    }
  }
}
