import { createHash } from 'node:crypto';
import { rm } from 'node:fs/promises';
import { createInterface } from 'node:readline';
import { DatabaseSync } from 'node:sqlite';
import type { Readable } from 'node:stream';
import { isModelSetting, isSharedEntry, pluginCredentialKey } from '../core/entity-storage.js';
import { object, string } from '../core/input.js';
import type { Storage } from '../core/storage.js';

const format = 'nexus-state-jsonl-v1';

export async function exportEntity(store: Storage, shared: Storage, secrets: Storage, includeCredentials: boolean): Promise<string> {
  const [entries, config, credentials] = await Promise.all([
    store.list(''), includeCredentials ? shared.list('') : [], includeCredentials ? secrets.list('') : [],
  ]);
  const lines = [JSON.stringify({format, ...(includeCredentials ? {includeCredentials: true} : {})})];
  const hash = createHash('sha256');
  function write(rows: [string, string][], accept: (key: string) => boolean, database?: string) {
    for (const [key, value] of rows) {
      if (!accept(key)) continue;
      const line = JSON.stringify({key, value, database});
      lines.push(line);
      hash.update(line + '\n');
    }
  }
  write(entries, key => includeCredentials || !key.startsWith('plugin-secret:'));
  write(config, isModelSetting, 'shared');
  write(credentials, isModelSetting, 'secrets');
  lines.push(JSON.stringify({end: format, rows: lines.length - 1, sha256: hash.digest('hex')}));
  return lines.join('\n') + '\n';
}

export async function restoreEntity(
  entityFile: string, sharedFile: string, secretsFile: string, input: unknown, signal?: AbortSignal, mount?: () => Promise<void>,
): Promise<{restored: number}> {
  const {data, stream} = object(input);
  const file = stream ? createInterface({input: stream as Readable, crlfDelay: Infinity}) : undefined;
  const hash = createHash('sha256');
  const local = new Map<string, string>();
  const config = new Map<string, string>();
  const credentials = new Map<string, string>();
  let header: Record<string, unknown> | undefined;
  let ended = false;
  let rows = 0;
  try {
    const lines = file ?? string(data, '备份内容').trimEnd().split(/\r?\n/);
    for await (const line of lines) {
      signal?.throwIfAborted();
      if (!header) {
        header = object(JSON.parse(line.replace(/^\uFEFF/, '')));
        if (header.format !== format) throw new Error('备份格式版本不支持');
        continue;
      }
      if (ended) throw new Error('备份结束记录后还有数据');
      const entry = object(JSON.parse(line));
      if (entry.end !== undefined) {
        if (entry.end !== format || entry.rows !== rows || entry.sha256 !== hash.digest('hex')) throw new Error('备份校验失败');
        ended = true;
        continue;
      }
      rows++;
      hash.update(line + '\n');
      const key = string(entry.key, '备份键');
      const value = string(entry.value, '备份值');
      const database = entry.database ?? 'state';
      if (!key || !['state', 'shared', 'secrets'].includes(String(database))) throw new Error('备份数据集无效');
      if (header.includeCredentials !== true && (database === 'secrets' || key.startsWith('plugin-secret:'))) {
        throw new Error('普通备份不能包含凭据');
      }
      const pluginSecret = database === 'secrets' && key.startsWith('plugin:');
      const target = pluginSecret ? local : database === 'secrets' ? credentials : isModelSetting(key) ? config : local;
      if (pluginSecret || (database === 'state' && !isSharedEntry(key) && !key.startsWith('entities:')) || isModelSetting(key)) {
        const id = pluginSecret ? pluginCredentialKey(key) : key;
        if (target.has(id)) throw new Error('备份包含重复的键');
        target.set(id, value);
      }
    }
  } finally { file?.close(); }
  if (!ended) throw new Error('备份缺少结束记录，文件可能不完整');
  const main = object(JSON.parse(local.get('run:main') ?? 'null'));
  if (main.id !== 'main' || main.scope !== 'main' || !Array.isArray(main.inbox)) throw new Error('此文件缺少 Nexus 主运行记录');
  if (main.historyCount !== undefined && [...local.keys()].filter(key => key.startsWith('history:main:')).length !== main.historyCount) {
    throw new Error('备份的主交流历史不完整');
  }
  signal?.throwIfAborted();
  const includeCredentials = header?.includeCredentials === true;
  const backup = entityFile + '.restore-bak';
  const merged = [];
  if (config.size) merged.push('shared');
  if (credentials.size) merged.push('secrets');
  const modelKeys = "key GLOB 'provider:*' OR key GLOB 'model:*' OR key GLOB 'embedding:*'";
  let cleanup = false;
  const db = new DatabaseSync(entityFile, {timeout: 5_000});
  try {
    if (credentials.size) db.prepare('ATTACH DATABASE ? AS secrets').run(secretsFile);
    if (config.size) db.prepare('ATTACH DATABASE ? AS shared').run(sharedFile);
    if (mount) {
      db.prepare('VACUUM main INTO ?').run(backup);
      cleanup = true;
    }
    db.exec('BEGIN IMMEDIATE');
    if (mount) {
      for (const schema of merged) {
        db.exec(`CREATE TEMP TABLE prior_${schema} AS SELECT * FROM ${schema}.kv WHERE ${modelKeys}`);
      }
    }
    if (credentials.size) {
      const put = db.prepare('INSERT INTO secrets.kv(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value');
      for (const [key, value] of credentials) put.run(key, value);
    }
    if (config.size) {
      const conflict = includeCredentials ? 'DO UPDATE SET value=excluded.value' : 'DO NOTHING';
      const put = db.prepare('INSERT INTO shared.kv(key, value) VALUES (?, ?) ON CONFLICT(key) ' + conflict);
      for (const [key, value] of config) put.run(key, value);
    }
    if (!includeCredentials) {
      // Configuring a new plugin key changes its reference. Keep the current references with their values.
      const current = db.prepare('SELECT value FROM main.kv WHERE key = ?');
      for (const [key, value] of local) {
        if (!key.startsWith('plugin:')) continue;
        const existing = current.get(key);
        const install = object(JSON.parse(value));
        const refs = existing && JSON.parse(existing.value as string)?.secretRefs;
        install.secretRefs = refs && typeof refs === 'object' && !Array.isArray(refs) && Object.keys(refs).length ? refs : {};
        local.set(key, JSON.stringify(install));
      }
    }
    db.exec(includeCredentials ? 'DELETE FROM main.kv' : "DELETE FROM main.kv WHERE key NOT GLOB 'plugin-secret:*'");
    const put = db.prepare('INSERT OR REPLACE INTO main.kv(key, value) VALUES (?, ?)');
    for (const [key, value] of local) put.run(key, value);
    db.exec('COMMIT');
    if (mount) {
      try { await mount(); }
      catch (error) {
        // Startup reads the committed files and can fail on semantically invalid records.
        cleanup = false;
        db.prepare('ATTACH DATABASE ? AS original').run(backup);
        db.exec('BEGIN IMMEDIATE; DELETE FROM main.kv; INSERT INTO main.kv SELECT * FROM original.kv');
        for (const schema of merged) {
          db.exec(`DELETE FROM ${schema}.kv WHERE ${modelKeys}; INSERT INTO ${schema}.kv SELECT * FROM prior_${schema}`);
        }
        db.exec('COMMIT');
        cleanup = true;
        throw error;
      }
    }
  } catch (error) {
    if (db.isTransaction) db.exec('ROLLBACK');
    throw error;
  } finally {
    db.close();
    if (cleanup) await rm(backup, {force: true});
  }
  return {restored: rows};
}
