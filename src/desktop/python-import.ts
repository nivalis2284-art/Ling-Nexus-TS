import { createHash } from 'node:crypto';
import { mkdir, readFile, realpath, rm, rmdir, stat } from 'node:fs/promises';
import { basename, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { historyPrefix, historyRows } from '../core/history.js';
import { object, type Input, type StoredAttachment } from '../core/input.js';
import { Nexus } from '../core/nexus.js';
import { attachmentRows } from '../core/runs.js';
import { get, row } from '../core/storage.js';
import type { Attachment, History, Snapshot, Source } from '../core/types.js';
import type { TokenUsage, ToolCall } from '../model/types.js';
import { SqliteStorage } from './storage.js';

const text = (value: unknown) => typeof value === 'string' ? value : '';
const array = (value: unknown): unknown[] => Array.isArray(value) ? value : [];
const tokens = (value: unknown): number | undefined => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined;

async function legacyPath(home: string, ...parts: string[]): Promise<string> {
  const file = await realpath(join(home, ...parts));
  const path = relative(home, file);
  if (path === '..' || path.startsWith('..' + sep) || isAbsolute(path)) throw new Error('旧版数据文件位于所选数据目录之外');
  return file;
}

async function readLegacyFile(home: string, ...parts: string[]): Promise<Buffer> {
  return readFile(await legacyPath(home, ...parts));
}

function json(bytes: Buffer): unknown {
  return JSON.parse(bytes.toString('utf8').replace(/^\uFEFF/, ''));
}

async function primaryId(home: string): Promise<string | undefined> {
  const file = await legacyPath(home, 'tasks.sqlite3').catch(error => {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  });
  if (!file) return undefined;
  const db = new DatabaseSync(file, {readOnly: true});
  try {
    if (!db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'ling_identity' AND type = 'table'").get()) return undefined;
    const id = db.prepare('SELECT session_id FROM ling_identity WHERE id = 1').get()?.session_id;
    if (typeof id === 'string' && /^[A-Za-z0-9_]+$/.test(id)) return id;
    if (id != null) throw new Error('旧版主交流标识无效');
    return undefined;
  } finally { db.close(); }
}

async function original(home: string, id: string, ref: Input): Promise<StoredAttachment> {
  const attachment = text(ref.id);
  if (!/^a_[a-f0-9]{32}$/.test(attachment)) throw new Error('旧版附件标识无效');
  const parts = ['attachments', 'sessions', id, attachment];
  const metadata = object(json(await readLegacyFile(home, ...parts, 'meta.json')), '旧版附件元数据');
  const name = text(metadata.name);
  if (!name || name === '.' || name === '..' || /[\\/:\0]/.test(name)) throw new Error('旧版附件名称无效');
  const bytes = await readLegacyFile(home, ...parts, 'original', name);
  if (tokens(metadata.size) !== bytes.length ||
      (metadata.sha256 && metadata.sha256 !== createHash('sha256').update(bytes).digest('hex'))) {
    throw new Error('旧版附件原件不完整：' + name);
  }
  return {id: attachment, name, mediaType: text(metadata.mime) || 'application/octet-stream', size: bytes.length, data: bytes.toString('base64')};
}

function projectHistory(records: Input[], files: Map<number, Attachment[]>): History[] {
  const history: History[] = [];
  const source = (item: Input, kind: Source['kind']): Source => ({
    kind, channelId: 'python-import', at: Date.parse(text(item.at)) || 0, reference: text(item._record_id) || undefined,
  });
  for (let index = 0; index < records.length; index++) {
    const item = records[index];
    const content = text(item.text);
    if (item.kind === 'user') {
      const attachments = files.get(index);
      if (content.trim() || attachments?.length) history.push({role: 'user', text: content, files: attachments, source: source(item, 'owner')});
    } else if (item.kind === 'assistant') {
      const calls = array(item.tool_calls).map(value => {
        const call = object(value, '旧版工具调用');
        return {id: text(call.id), name: text(call.name), args: object(call.arguments ?? {}, '旧版工具参数')};
      }).filter(call => call.id && call.name);
      const observed = new Map<string, Input>();
      while (records[index + 1]?.kind === 'tool') {
        const result = records[++index];
        observed.set(text(result.tool_call_id), result);
      }
      const paired: ToolCall[] = [];
      const results: Extract<History, {role: 'tool'}>['results'] = [];
      for (const call of calls) {
        const result = observed.get(call.id);
        if (!result || paired.some(value => value.id === call.id)) continue;
        paired.push(call);
        results.push({id: call.id, content: text(result.text) || text(result.error), error: result.ok === false});
        observed.delete(call.id);
      }
      const usage = object(item.usage ?? {});
      const counts: TokenUsage = {input: tokens(usage.input_tokens), output: tokens(usage.output_tokens),
        cacheRead: tokens(usage.cached_input_tokens), cacheWrite: tokens(usage.cache_creation_input_tokens)};
      const thinking = text(item.thinking) || undefined;
      if (content.trim() || paired.length) history.push({role: 'assistant', text: content, calls: paired, thinking,
        usage: Object.values(counts).some(value => value !== undefined) ? counts : undefined, source: source(item, 'system')});
      if (results.length) history.push({role: 'tool', results, source: source(item, 'system')});
      const unmatched = calls.filter(call => !paired.includes(call));
      if (unmatched.length) history.push({role: 'event', text: '旧版操作缺少确认结果：' + unmatched.map(call => call.name).join('、'),
        source: source(item, 'system')});
      for (const result of observed.values()) history.push(toolEvent(result));
    } else if (item.kind === 'tool') {
      history.push(toolEvent(item));
    } else if (item.kind !== 'meta' && item.kind !== 'checkpoint' && !item.hidden && content) {
      history.push({role: 'event', text: content, source: source(item, 'system')});
    }
  }
  return history;

  function toolEvent(item: Input): History {
    return {role: 'event', text: [text(item.name), text(item.text) || text(item.error)].filter(Boolean).join('\n'), source: source(item, 'system')};
  }
}

export async function importPythonHome(source: string, destination: string, options: {workspace?: string; includeCredentials?: boolean} = {}) {
  const home = await realpath(source);
  const target = resolve(destination);
  const config = object(json(await readLegacyFile(home, 'config.json')), '旧版配置');
  const id = await primaryId(home);
  const file = id ? (await readLegacyFile(home, 'sessions', id + '.jsonl')).toString('utf8') : '';
  const lines = file.replace(/^\uFEFF/, '').split(/\r?\n/);
  const tail = lines.findLastIndex(line => line.trim());
  const records: Input[] = [];
  let truncatedTail = false;
  for (const [index, line] of lines.entries()) {
    if (!line.trim()) continue;
    try { records.push(object(JSON.parse(line), '历史记录')); }
    catch {
      if (index !== tail || file.endsWith('\n')) throw new Error('旧版主交流的第 ' + (index + 1) + ' 行无效');
      truncatedTail = true;
    }
  }
  const credentials: Input = options.includeCredentials ? await readLegacyFile(home, 'credentials.json')
    .then(value => object(json(value), '旧版凭据'), error => {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return {};
      throw error;
    }) : {};
  const existingWorkspace = options.workspace || text(config.workspace);
  const workspace = existingWorkspace ? await realpath(existingWorkspace).catch(error => {
    if (options.workspace || (error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    return undefined;
  }) : undefined;
  if (workspace && !(await stat(workspace)).isDirectory()) throw new Error('项目路径必须是目录');
  await mkdir(target, {mode: 0o700});
  try {
    const project = workspace ?? join(target, 'Work');
    if (!workspace) await mkdir(project);
    const state = new SqliteStorage(join(target, 'state.sqlite'));
    try {
      const secrets = new SqliteStorage(join(target, 'secrets.sqlite'));
      try {
        const nexus = new Nexus({platform: 'desktop', workspace: project, store: state, secrets,
          desktop: {workspace: realpath, writeKey: realpath, tools: () => []}});
        const channel = nexus.channel({id: 'python-import'});
        await nexus.start();
        let profiles = 0;
        try {
          const current = object(config.current ?? {});
          for (const value of array(config.providers)) {
            const old = object(value, '旧版服务商');
            if (!text(old.base_url) || !array(old.models).length) continue;
            const {id: providerId} = await channel.call<{id: string}>('provider.save', {
              name: text(old.name) || '旧版服务商', protocol: old.family, baseUrl: old.base_url, apiKey: credentials[text(old.id)],
            });
            for (const value of array(old.models)) {
              const model = object(value, '旧版模型');
              const capability = object(model.capabilities ?? {});
              const effort = array(model.effort_levels).filter(value => typeof value === 'string' && value);
              const levels = effort.length ? effort : ['low', 'medium', 'high', 'xhigh', 'max'];
              const {id: modelId} = await channel.call<{id: string}>('provider.model.save', {providerId, kind: 'model', profile: {
                model: model.id, contextWindow: model.context_window_tokens ?? 65_536, maxOutputTokens: model.max_output_tokens ?? 8_192,
                capabilities: {tools: capability.tools !== false, images: capability.images === true,
                  temperature: capability.temperature === true, topP: capability.top_p === true,
                  promptCache: capability.prompt_caching === true, effort: levels},
              }});
              profiles++;
              if (old.id === current.provider && model.id === current.model) {
                await channel.call('conversation.model', {modelId, effort: levels.includes(config.effort) ? config.effort : undefined});
              }
            }
          }
          const known = (await channel.call<Snapshot>('snapshot')).projects;
          for (const value of array(config.projects)) {
            const old = object(value, '旧版项目');
            const path = text(old.path) ? await realpath(text(old.path)).catch(() => undefined) : undefined;
            if (!path || !(await stat(path)).isDirectory()) continue;
            await channel.call('project.save', {id: known.find(item => item.workspace === path)?.id, workspace: path, name: text(old.name) || basename(path)});
          }
        } finally { await nexus.close(); }
        const originals = new Map<string, Attachment>();
        const files = new Map<number, Attachment[]>();
        const warnings: string[] = [];
        for (const [index, record] of records.entries()) {
          if (record.kind !== 'user') continue;
          const attachments: Attachment[] = [];
          for (const item of array(record.attachments)) {
            const ref = object(item, '旧版附件');
            let file = originals.get(text(ref.id));
            if (!file) {
              const stored = await original(home, id!, ref).catch(error => {
                if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
                warnings.push(`旧版附件缺失，已跳过：${text(ref.id)}`);
                return undefined;
              });
              if (!stored) continue;
              const {data: _data, ...metadata} = stored;
              file = metadata;
              await state.set(attachmentRows(stored));
              originals.set(file.id, file);
            }
            attachments.push(file);
          }
          for (const raw of array(record.images)) {
            const image = object(raw, '旧版内嵌图片');
            const data = text(image.data);
            if (!data) continue;
            const file = {id: crypto.randomUUID(), name: '旧版图片', mediaType: text(image.mime ?? image.media_type) || 'image/png',
              size: Buffer.from(data, 'base64').length};
            await state.set(attachmentRows({...file, data}));
            originals.set(file.id, file);
            attachments.push(file);
          }
          if (attachments.length) files.set(index, attachments);
        }
        const history = projectHistory(records, files);
        const run = await get<Record<string, unknown>>(state, 'run:main');
        await state.set([...historyRows(historyPrefix('main'), history, 0), row('run:main', {...run, historyCount: history.length})]);
        return {history: history.length, attachments: originals.size, profiles, truncatedTail, ...(warnings.length ? {warnings} : {})};
      } finally { secrets.close(); }
    } finally { state.close(); }
  } catch (error) {
    await Promise.allSettled(['state.sqlite', 'secrets.sqlite'].flatMap(database =>
      ['', '-wal', '-shm'].map(suffix => rm(join(target, database + suffix), {force: true}))));
    if (!workspace) await rmdir(join(target, 'Work')).catch(() => {});
    await rmdir(target).catch(() => {});
    throw error;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    const {values} = parseArgs({options: {
      source: {type: 'string'}, destination: {type: 'string'}, workspace: {type: 'string'}, credentials: {type: 'boolean'},
    }});
    if (!values.source || !values.destination) {
      throw new Error('用法 npm run import:python -- --source <旧数据目录> --destination <新数据目录> [--workspace <项目目录>] [--credentials]');
    }
    const result = await importPythonHome(values.source, values.destination, {workspace: values.workspace, includeCredentials: values.credentials});
    console.log(JSON.stringify(result));
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
