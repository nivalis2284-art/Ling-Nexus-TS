import {linkRow} from './history-links.js';
import { encodeJson } from '../plugins/json.js';
import { storagePages } from './entity-storage.js';
import { nonempty, object, type Input } from './input.js';
import type { Storage } from './storage.js';

export function fieldKey(key: unknown) {
  const value = nonempty(key, '插件存储键');
  if (value.length > 128 || value.includes('\0')) throw new Error('插件存储键无效或过长');
  return value;
}

export const dataPrefix = (id: string) => 'plugindata:' + id + ':';
export const vectorPrefix = (id: string) => 'extensions:vector:' + id + ':';
type Entry = [string, string | null];
const bridgeLimit = 1024 * 1024;
const encoder = new TextEncoder();

// Stop collecting rows before a large batch can allocate many times the sandbox bridge limit.
function charge(remaining: number, json: string) {
  const next = remaining - encoder.encode(json).length;
  if (next < 0) throw new Error('JSON value exceeds size limit');
  return next;
}

function bounded(value: unknown, max: number, min = 1) {
  if (!Number.isSafeInteger(value) || Number(value) < min || Number(value) > max) throw new Error(`数值必须在 ${min} 至 ${max} 之间`);
  return Number(value);
}

function strings(value: unknown) {
  if (!Array.isArray(value) || value.length > 32) throw new Error('需要最多 32 项的文本数组');
  return value.map(item => fieldKey(item));
}

function normalized(value: unknown): Float64Array | undefined {
  if (!Array.isArray(value) || !value.length || value.length > 4096 || !value.every(Number.isFinite)) return;
  const length = Math.hypot(...value);
  if (length && Number.isFinite(length)) return Float64Array.from(value, n => n / length);
}

function vector(value: unknown) {
  const result = normalized(value);
  if (!result) throw new Error('向量须为 1 至 4096 维的非零有限数值数组');
  return result;
}

type Hit = {key: string; score: number};
type Scalar = string | number | boolean | null;

function collect(value: unknown, path: string[], out: string[]) {
  if (Array.isArray(value)) {
    for (const item of value) collect(item, path, out);
  } else if (value && typeof value === 'object') {
    const record = value as Input;
    if (path.length) {
      if (Object.hasOwn(record, path[0])) collect(record[path[0]], path.slice(1), out);
    } else for (const [key, item] of Object.entries(record)) {
      if (key !== 'vector') collect(item, [], out);
    }
  } else if (!path.length && typeof value === 'string') out.push(value);
}

// The KV rows are the sole durable source. Each entity builds its own disposable index in bounded pages.
class SearchIndex {
  private readonly documents = new Map<string, {text: string; vector?: Float64Array; metadata: Record<string, Scalar>}>();
  private readonly postings = new Map<string, Set<string>>();

  constructor(readonly fields: string[], readonly vectorsOnly: boolean) {}

  private grams(text: string) {
    const grams = new Set<string>();
    for (let i = 0; i + 1 < text.length; i++) grams.add(text.slice(i, i + 2));
    return grams;
  }

  update(key: string, json: string | null) {
    const previous = this.documents.get(key);
    if (previous) {
      this.documents.delete(key);
      for (const gram of this.grams(previous.text)) {
        const keys = this.postings.get(gram)!;
        keys.delete(key);
        if (!keys.size) this.postings.delete(gram);
      }
    }
    if (json === null) return;
    const value = JSON.parse(json);
    const parts: string[] = [];
    if (!this.vectorsOnly) {
      if (this.fields.length) for (const field of this.fields) collect(value, field.split('.'), parts);
      else collect(value, [], parts);
    }
    const text = parts.join('\n').toLowerCase();
    const metadata: Record<string, Scalar> = Object.create(null);
    if (value && typeof value === 'object' && !Array.isArray(value)) for (const [name, field] of Object.entries(value)) {
      if (typeof field === 'boolean' || typeof field === 'number' || typeof field === 'string' && field.length <= 128) metadata[name] = field;
    }
    this.documents.set(key, {text, metadata, vector: normalized(this.vectorsOnly ? value : value?.vector)});
    for (const gram of this.grams(text)) {
      let keys = this.postings.get(gram);
      if (!keys) this.postings.set(gram, keys = new Set());
      keys.add(key);
    }
  }

  async find(terms: string[], query: Float64Array | undefined, prefixes: string[], input: Input, signal: AbortSignal) {
    const conditions = Object.entries(object(input.where ?? {})).map(([name, values]) => {
      if (!Array.isArray(values) || values.length > 32) throw new Error('筛选条件须为最多 32 项的数组');
      return {name, values};
    });
    const prefer = input.prefer === undefined ? undefined : fieldKey(input.prefer);
    const recent = input.recent === undefined ? undefined : fieldKey(input.recent);
    const candidates = new Set<string>();
    const scan = query || !terms.length || terms.some(term => term.length === 1);
    if (!scan) for (const term of terms) {
      let smallest: Set<string> | undefined;
      for (const gram of this.grams(term)) {
        const keys = this.postings.get(gram);
        if (!keys) { smallest = undefined; break; }
        if (!smallest || keys.size < smallest.size) smallest = keys;
      }
      if (smallest) for (const key of smallest) candidates.add(key);
    }
    const hits: Hit[] = [];
    let count = 0;
    for (const key of scan ? this.documents.keys() : candidates) {
      if (++count % 1024 === 0) await new Promise(resolve => setTimeout(resolve, 0));
      signal.throwIfAborted();
      if (prefixes.length && !prefixes.some(prefix => key.startsWith(prefix))) continue;
      const {text, vector, metadata} = this.documents.get(key)!;
      if (conditions.some(({name, values}) => !values.includes(metadata[name] ?? null))) continue;
      let score = 0;
      if (query) {
        if (query.length !== vector?.length) continue;
        for (let i = 0; i < query.length; i++) score += query[i] * vector[i];
        score = Math.max(-1, Math.min(1, score));
      } else {
        for (const term of terms) if (text.includes(term)) score++;
        if (terms.length && !score) continue;
      }
      hits.push({key, score});
    }
    hits.sort((a, b) => {
      const left = this.documents.get(a.key)!.metadata, right = this.documents.get(b.key)!.metadata;
      const priority = prefer ? Number(Boolean(right[prefer])) - Number(Boolean(left[prefer])) : 0;
      const age = recent ? Number(right[recent] ?? 0) - Number(left[recent] ?? 0) : 0;
      return (input.page === true ? priority : 0) || b.score - a.score || priority || age || (a.key < b.key ? 1 : -1);
    });
    return hits;
  }
}

export class PluginData {
  private readonly indexes = new Map<string, SearchIndex>();
  constructor(private readonly store: Storage) {}

  forget(id: string) {
    this.indexes.delete(dataPrefix(id));
    this.indexes.delete(vectorPrefix(id));
  }

  changed(namespace: string, entries: Entry[]) {
    const index = this.indexes.get(namespace);
    if (index) for (const [key, value] of entries) index.update(key.slice(namespace.length), value);
  }

  // All callers share Extensions' write queue, including writes coupled to a scheduled wake.
  async batch(id: string, input: Input, signal: AbortSignal) {
    const namespace = dataPrefix(id);
    const keys = input.keys ?? [], writes = input.writes ?? [];
    if (!Array.isArray(keys) || !Array.isArray(writes) || keys.length + writes.length > 256) throw new Error('批次最多 256 项');
    const entries = new Map<string, string | null>();
    for (const item of writes) {
      signal.throwIfAborted();
      const change = object(item), key = namespace + fieldKey(change.key);
      if (entries.has(key)) throw new Error('批次包含重复写入键');
      if (Object.hasOwn(change, 'expected') && await this.store.get(key) !==
          (change.expected === null ? null : JSON.stringify(change.expected))) return {applied: false, values: []};
      entries.set(key, change.value === undefined ? null : JSON.stringify(change.value));
    }
    const values = [];
    let remaining = bridgeLimit;
    for (const item of keys) {
      signal.throwIfAborted();
      const key = namespace + fieldKey(item);
      const json = entries.has(key) ? entries.get(key) : await this.store.get(key);
      remaining = charge(remaining, json ?? 'null');
      values.push(json == null ? null : JSON.parse(json));
    }
    const result = {applied: true, values};
    if (keys.length) encodeJson(result, bridgeLimit);
    signal.throwIfAborted();
    if (entries.size) {
      const rows = [...entries];
      const metadata = rows.map(([key, value]) => linkRow(key, value));
      await this.store.set([...rows, ...metadata]);
      this.changed(namespace, rows);
    }
    return result;
  }

  async writeVector(id: string, input: Input, remove: boolean, signal: AbortSignal) {
    const namespace = vectorPrefix(id), key = namespace + fieldKey(input.key);
    if (!remove) vector(input.vector);
    const entries: Entry[] = [[key, remove ? null : JSON.stringify(input.vector)]];
    signal.throwIfAborted();
    await this.store.set(entries);
    this.changed(namespace, entries);
    return null;
  }

  async search(id: string, input: Input, semantic: boolean, signal: AbortSignal) {
    const limit = bounded(input.limit ?? 10, 100);
    const offset = bounded(input.offset ?? 0, Number.MAX_SAFE_INTEGER, 0);
    const terms = semantic ? [] : [...new Set(strings(input.terms ?? (input.query === undefined ? [] : [input.query])).map(term => term.toLowerCase()))];
    const query = semantic ? vector(input.vector) : undefined;
    const prefixes = strings(input.prefixes ?? (input.prefix ? [input.prefix] : []));
    const explicit = semantic && input.source !== 'store';
    const namespace = explicit ? vectorPrefix(id) : dataPrefix(id);
    let index = this.indexes.get(namespace);
    const fields = semantic ? index?.fields ?? [] : strings(input.fields ?? []);
    if (!index || JSON.stringify(fields) !== JSON.stringify(index.fields)) {
      index = new SearchIndex(fields, explicit);
      let pages = 0;
      for await (const page of storagePages(this.store, namespace, 128)) {
        signal.throwIfAborted();
        for (const [key, json] of page) index.update(key.slice(namespace.length), json);
        if (++pages % 4 === 0) await new Promise(resolve => setTimeout(resolve, 0));
      }
      signal.throwIfAborted();
      this.indexes.set(namespace, index);
    }
    const matches = await index.find(terms, query, prefixes, input, signal);
    const hits = matches.slice(offset, offset + limit);
    const page = (items: Hit[]) => input.page === true ? {items, total: matches.length} : items;
    if (explicit || input.keysOnly === true) return page(hits);
    const result = [];
    let remaining = bridgeLimit;
    for (const hit of hits) {
      signal.throwIfAborted();
      const json = await this.store.get(namespace + hit.key);
      if (json === null) continue;
      const value = JSON.parse(json);
      if (input.omitVector === true && value && typeof value === 'object') delete value.vector;
      remaining = charge(remaining, input.omitVector === true ? JSON.stringify(value) : json);
      result.push({...hit, value});
    }
    return page(result);
  }
}
