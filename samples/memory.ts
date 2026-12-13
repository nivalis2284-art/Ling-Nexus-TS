import type { PluginManifest, PluginToolContext } from '../src/plugins/types.js';

type Host = Record<string, (input: unknown) => Promise<unknown>>;
type Message = { role: 'user' | 'assistant'; content: string; source: unknown };
type EventContext = { runId: unknown; scope: unknown; workspace: unknown; source: unknown };
type EventInput = { runId?: unknown; scope?: unknown; workspace?: unknown; source?: unknown };
type Memory = ({ kind: 'turn'; messages: Message[]; context: EventContext; at: number; vector: number[] | null }
  | { kind: 'checkpoint' | 'note'; summary: string; context: EventContext; at: number; vector: number[] | null }) & {category?: string; pinned?: boolean};

const categories = ['所有者偏好', '长期事实', '项目背景', '重要约定', '未分类'];
const categoryOf = (memory: Memory) => memory.category ?? '未分类';
const batchSize = 8;
const excerptLimit = 2400;

export const manifest: PluginManifest = {
  id: 'memory',
  name: '记忆与成长',
  version: '2.2.0',
  optionalCapabilities: ['store.search', 'vector.search'],
  capabilities: ['store.get', 'store.list', 'store.set', 'config.get', 'model.embed'],
  fields: [
    { key: 'identity', label: '身份说明', type: 'text' },
    { key: 'use_embeddings', label: '启用向量召回', type: 'boolean' },
  ],
  pages: [
    { id: 'settings', title: '记忆设置', fields: ['identity', 'use_embeddings'],
      description: '保存交流与摘要。将长期有效的信息整理进记忆库，并为重要记忆置顶。开启语义召回前，请配置向量模型。' },
    { id: 'library', title: '记忆库', fields: [], records: {
      label: '记忆', listTool: 'list_memories', readTool: 'read_memory', removeTool: 'remove_memory',
      createTool: 'remember_note', updateTool: 'update_memory',
      filters: [{key: 'category', label: '分类', type: 'select', options: categories}],
      fields: [
        {key: 'note', label: '记忆内容', type: 'textarea', required: true},
        {key: 'category', label: '分类', type: 'select', options: categories},
        {key: 'pinned', label: '置顶', type: 'boolean'},
      ],
    } },
  ],
  prompts: { identity: 'identity', recall: 'recall' },
  identityMode: 'append',
  hooks: { after_turn: 'afterTurn', after_compaction: 'afterCompaction' },
  tools: [
    {
      name: 'remember_note', handler: 'remember', description: '按所有者的明确要求保存一条长期记忆。',
      inputSchema: {type: 'object', properties: {note: {type: 'string'}, category: {enum: categories, type: 'string'}, pinned: {type: 'boolean'}}, required: ['note'], additionalProperties: false},
      readOnly: false, mutatesWorkspace: false, scopes: ['main'],
    },
    {
      name: 'list_memories', handler: 'listMemories',
      description: '按所有者要求浏览、文字搜索或按分类筛选记忆。使用 nextOffset 继续。',
      inputSchema: {type: 'object', properties: {
        query: {type: 'string', description: '可选的文字搜索词'},
        category: {enum: categories, type: 'string'},
        offset: {type: 'integer', description: '结果起点，首次为 0'},
        limit: {type: 'integer', description: '每页条数，1 至 10'},
      }, additionalProperties: false},
      readOnly: true, mutatesWorkspace: false, scopes: ['main'],
    },
    {
      name: 'read_memory', handler: 'readMemory', description: '按 list_memories 返回的 id 查看记忆原文，可用 nextCursor 继续读取。',
      inputSchema: {type: 'object', properties: {
        id: {type: 'string', description: 'list_memories 返回的记忆 id'},
        cursor: {type: 'integer', description: '原文字符起点'},
        limit: {type: 'integer', description: '返回字符数，最多 6000'},
      }, required: ['id'], additionalProperties: false},
      readOnly: true, mutatesWorkspace: false, scopes: ['main'],
    },
    {
      name: 'update_memory', handler: 'updateMemory', description: '按所有者要求编辑一条手动记忆的内容、分类和置顶。',
      inputSchema: {type: 'object', properties: {id: {type: 'string'}, note: {type: 'string'},
        category: {enum: categories, type: 'string'}, pinned: {type: 'boolean'}},
        required: ['id', 'note'], additionalProperties: false},
      readOnly: false, mutatesWorkspace: false, scopes: ['main'],
    },
    {
      name: 'remove_memory', handler: 'removeMemory', description: '按所有者明确要求移除指定记忆记录；不会删除原始对话。',
      inputSchema: {type: 'object', properties: {id: {type: 'string', description: '要移除的记忆 id'}},
        required: ['id'], additionalProperties: false},
      readOnly: false, mutatesWorkspace: false, scopes: ['main'],
    },
  ],
};

async function vector(host: Host, text: string): Promise<number[] | null> {
  if (!host['model.embed'] || !await host['config.get']({ key: 'use_embeddings' })) return null;
  const result = await host['model.embed']({ text });
  const value = Array.isArray(result) ? result : (result as { vector?: unknown } | null)?.vector;
  if (!Array.isArray(value) || !value.every((item) => typeof item === 'number' && Number.isFinite(item))) {
    throw new Error('向量服务返回了无效结果');
  }
  return value.length <= 4096 ? value as number[] : null;
}

function textOf(memory: Memory, roles = true): string {
  return memory.kind === 'turn' ? memory.messages.map(message => roles ? `${message.role}: ${message.content}` : message.content).join('\n') : memory.summary;
}

async function append(host: Host, memory: Memory): Promise<string> {
  const timestamp = String(memory.at).padStart(13, '0');
  const nonce = Math.random().toString(36).slice(2) + Math.random().toString(36).slice(2);
  const key = `${memory.kind === 'note' ? 'note' : 'event'}:${timestamp}-${nonce}`;
  await host['store.set']({ key, value: memory });
  return key;
}

function contextOf(event: EventInput): EventContext {
  return {
    runId: event.runId ?? null,
    scope: event.scope ?? null,
    workspace: event.workspace ?? null,
    source: event.source ?? null,
  };
}

function cosine(left: number[], right: number[]): number {
  if (left.length !== right.length || left.length === 0) return 0;
  let dot = 0;
  let leftNorm = 0;
  let rightNorm = 0;
  for (let i = 0; i < left.length; i++) {
    dot += left[i] * right[i];
    leftNorm += left[i] * left[i];
    rightNorm += right[i] * right[i];
  }
  return leftNorm && rightNorm ? dot / Math.sqrt(leftNorm * rightNorm) : 0;
}

function searchTerms(query: string): string[] {
  const terms = new Set<string>();
  const parts = query.toLowerCase().match(/[a-z0-9_]+|[\u3400-\u9fff]+/g) ?? [];
  for (const part of parts) {
    if (/^[\u3400-\u9fff]+$/.test(part)) {
      if (part.length === 1) terms.add(part);
      else for (let index = 0; index < part.length - 1; index++) terms.add(part.slice(index, index + 2));
    } else terms.add(part);
  }
  return [...terms];
}

async function* recentMemories(host: Host): AsyncGenerator<{id: string; memory: Memory}> {
  for (const prefix of ['note:', 'event:']) {
    let before: string | undefined;
    for (;;) {
      const value = await host['store.list']({prefix, limit: batchSize, ...(before ? {before} : {})});
      if (!Array.isArray(value)) break;
      for (const row of value) {
        const [id, entry] = Array.isArray(row) ? row : [];
        if (typeof id === 'string' && entry && ['turn', 'checkpoint', 'note'].includes(entry.kind)) yield {id, memory: entry as Memory};
      }
      const next = value.at(-1)?.[0];
      if (typeof next !== 'string' || value.length < batchSize || next === before) break;
      before = next;
    }
  }
}

const searchOptions = {
  prefixes: ['note:', 'event:'], fields: ['summary', 'messages.content'], keysOnly: true,
  where: {kind: ['note', 'turn', 'checkpoint']}, prefer: 'pinned', recent: 'at',
};

// Existing rows already contain their vector. The host can index them without a migration or dual writes.
async function* candidates(host: Host, terms: string[], query: number[] | null) {
  if (host['store.search'] && (!query || host['vector.search'])) {
    type Hit = {key: string; score: number};
    const options = {...searchOptions, limit: 32};
    try {
      const lexical = terms.length ? await host['store.search']({...options, terms}) as Hit[] : [];
      const semantic = query ? await host['vector.search']({...options, source: 'store', vector: query}) as Hit[] : [];
      const scores = new Map(semantic.map(hit => [hit.key, hit.score]));
      const ids = new Set([...lexical, ...semantic.filter(hit => hit.score >= 0.45)].map(hit => hit.key));
      for (const key of ids) {
        const memory = await host['store.get']({key}) as Memory | null;
        if (memory && ['turn', 'checkpoint', 'note'].includes(memory.kind)) yield {memory, semantic: scores.get(key) ?? 0};
      }
      return;
    } catch {
      // Hosts without a usable index can still read the original v1 records.
    }
  }
  for await (const {memory} of recentMemories(host)) {
    yield {memory, semantic: query && memory.vector ? cosine(query, memory.vector) : 0};
  }
}

function matchScore(text: string, terms: string[]): number {
  const searchable = text.toLowerCase();
  return terms.reduce((total, term) => total + Number(searchable.includes(term)), 0);
}

function noteFields(input: unknown, previous?: Memory) {
  const {note, category, pinned} = input as {note?: unknown; category?: unknown; pinned?: unknown};
  if (typeof note !== 'string' || !note.trim() || note.length > 1200) throw new Error('记忆内容须为 1 至 1200 字符的文字');
  if (category !== undefined && (typeof category !== 'string' || !categories.includes(category))) throw new Error('请选择有效的记忆分类');
  if (pinned !== undefined && typeof pinned !== 'boolean') throw new Error('置顶状态无效');
  return {summary: note.trim(), category: (category as string | undefined) ?? previous?.category ?? '未分类',
    pinned: (pinned as boolean | undefined) ?? previous?.pinned ?? false};
}

async function indexNote(host: Host, key: string, memory: Extract<Memory, {summary: string}>) {
  try {
    const indexed = await vector(host, memory.summary);
    if (indexed) await host['store.set']({key, expected: memory, value: {...memory, vector: indexed}});
  } catch {
    return {saved: true, key, embedding: '向量索引未生成，仍可通过文字召回。'};
  }
  return {saved: true, key};
}

export const handlers = {
  async remember(input: unknown, host: Host): Promise<unknown> {
    const {context} = input as {context?: PluginToolContext};
    const memory = {kind: 'note' as const, ...noteFields(input), context: contextOf(context ?? {}), at: Date.now(), vector: null};
    return indexNote(host, await append(host, memory), memory);
  },

  async updateMemory(input: unknown, host: Host): Promise<unknown> {
    const {id} = input as {id?: unknown};
    if (typeof id !== 'string' || !/^(event|note):/.test(id)) throw new Error('请输入记忆 id');
    const previous = await host['store.get']({key: id}) as Memory | null;
    if (previous?.kind !== 'note') throw new Error('只有手动记忆可以编辑');
    const fields = noteFields(input, previous);
    const memory = {...previous, ...fields, vector: fields.summary === previous.summary ? previous.vector : null};
    await host['store.set']({key: id, value: memory});
    return fields.summary === previous.summary ? {saved: true, key: id} : indexNote(host, id, memory);
  },

  async listMemories(input: unknown, host: Host): Promise<unknown> {
    const args = input as {query?: unknown; category?: unknown; offset?: unknown; limit?: unknown};
    const query = typeof args?.query === 'string' ? args.query.trim() : '';
    const terms = searchTerms(query.slice(0, 500)).slice(0, 32);
    const offset = typeof args?.offset === 'number' && Number.isFinite(args.offset) ? Math.max(0, Math.floor(args.offset)) : 0;
    const limit = typeof args?.limit === 'number' && Number.isFinite(args.limit) ? Math.max(1, Math.min(10, Math.floor(args.limit))) : 5;
    const record = (id: string, memory: Memory) => ({id, kind: memory.kind, at: memory.at,
      label: memory.kind === 'note' ? categoryOf(memory) : undefined, pinned: memory.pinned, excerpt: textOf(memory).slice(0, 400)});
    if (query && !terms.length) return {records: [], total: 0, offset, nextOffset: null};
    if (host['store.search']) {
      try {
        const category = args?.category;
        const where = {...searchOptions.where, ...(category ? {category: category === '未分类' ? [category, null] : [category]} : {})};
        const {items, total} = await host['store.search']({...searchOptions, where, terms, offset, limit, page: true}) as
          {items: {key: string}[]; total: number};
        const records = [];
        for (const {key} of items) {
          const memory = await host['store.get']({key}) as Memory | null;
          if (memory) records.push(record(key, memory));
        }
        return {records, total, offset, nextOffset: offset + items.length < total ? offset + items.length : null};
      } catch { /* Older hosts can still page over the original KV records. */ }
    }
    const matches: {id: string; kind: Memory['kind']; at: number; label?: string; pinned?: boolean; excerpt: string; score: number}[] = [];
    for await (const {id, memory} of recentMemories(host)) {
      if (args?.category && categoryOf(memory) !== args.category) continue;
      const score = query ? matchScore(textOf(memory, false), terms) : 0;
      if (query && !score) continue;
      matches.push({...record(id, memory), score});
    }
    matches.sort((a, b) => Number(Boolean(b.pinned)) - Number(Boolean(a.pinned)) || b.score - a.score || b.at - a.at || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0));
    const page = matches.slice(offset, offset + limit);
    return {
      records: page.map(({score: _score, ...record}) => record),
      total: matches.length, offset, nextOffset: offset + page.length < matches.length ? offset + page.length : null,
    };
  },

  async readMemory(input: unknown, host: Host): Promise<unknown> {
    const args = input as {id?: unknown; cursor?: unknown; limit?: unknown};
    if (typeof args?.id !== 'string' || !/^(event|note):/.test(args.id)) throw new Error('请输入记忆 id');
    const value = await host['store.get']({key: args.id}) as Memory | null;
    if (!value || !['turn', 'checkpoint', 'note'].includes(value.kind)) throw new Error('找不到这条记忆');
    const text = textOf(value);
    const cursor = typeof args.cursor === 'number' && Number.isFinite(args.cursor) ? Math.max(0, Math.floor(args.cursor)) : 0;
    const limit = typeof args.limit === 'number' && Number.isFinite(args.limit) ? Math.max(1, Math.min(6_000, Math.floor(args.limit))) : 4_000;
    const end = Math.min(text.length, cursor + limit);
    return {id: args.id, kind: value.kind, at: value.at, context: value.context, text: text.slice(cursor, end),
      form: value.kind === 'note' ? {note: value.summary, category: categoryOf(value), pinned: value.pinned ?? false} : null,
      length: text.length, cursor, nextCursor: end < text.length ? end : null};
  },

  async removeMemory(input: unknown, host: Host): Promise<unknown> {
    const args = input as {id?: unknown};
    if (typeof args?.id !== 'string' || !/^(event|note):/.test(args.id)) throw new Error('请输入记忆 id');
    const value = await host['store.get']({key: args.id}) as Memory | null;
    if (!value || !['turn', 'checkpoint', 'note'].includes(value.kind)) throw new Error('找不到这条记忆');
    await host['store.set']({key: args.id});
    return {removed: true, id: args.id};
  },

  async identity(_input: unknown, host: Host): Promise<unknown> {
    const identity = await host['config.get']({ key: 'identity' });
    return typeof identity === 'string' && identity.trim()
      ? identity.trim()
      : '我与所有者的真实交流和经历会影响我对彼此、工作和世界的理解。';
  },

  async afterTurn(input: unknown, host: Host): Promise<unknown> {
    const event = input as EventInput & { messages?: Array<{ role?: unknown; content?: unknown; text?: unknown; source?: unknown }> };
    const messages: Message[] = [];
    let remaining = excerptLimit;
    for (const message of event?.messages ?? []) {
      if (remaining <= 0) break;
      if (message.role !== 'user' && message.role !== 'assistant') continue;
      const content = (typeof message.content === 'string' ? message.content
        : typeof message.text === 'string' ? message.text : '').slice(0, Math.min(1200, remaining));
      if (!content.trim()) continue;
      messages.push({role: message.role, content, source: message.source ?? null});
      remaining -= content.length + 12;
    }
    if (messages.length === 0) return null;
    const memory: Memory = { kind: 'turn', messages, context: contextOf(event), at: Date.now(), vector: null };
    const key = await append(host, memory);
    const indexed = await vector(host, textOf(memory));
    if (indexed) await host['store.set']({key, expected: memory, value: {...memory, vector: indexed}});
    return null;
  },

  async afterCompaction(input: unknown, host: Host): Promise<unknown> {
    const event = input as EventInput & { summary?: unknown };
    if (typeof event?.summary !== 'string' || !event.summary.trim()) return null;
    const memory: Memory = { kind: 'checkpoint', summary: event.summary.slice(0, excerptLimit), context: contextOf(event), at: Date.now(), vector: null };
    const key = await append(host, memory);
    const indexed = await vector(host, memory.summary);
    if (indexed) await host['store.set']({key, expected: memory, value: {...memory, vector: indexed}});
    return null;
  },

  async recall(input: unknown, host: Host): Promise<unknown> {
    const request = input as { text?: unknown; messages?: Array<{ role?: unknown; content?: unknown; text?: unknown }> };
    const latestUser = Array.isArray(request?.messages) ? [...request.messages].reverse().find((message) => message.role === 'user' && (typeof message.content === 'string' || typeof message.text === 'string')) : undefined;
    const query = typeof request?.text === 'string' ? request.text : typeof latestUser?.content === 'string' ? latestUser.content : typeof latestUser?.text === 'string' ? latestUser.text : '';
    if (!query.trim()) return '';
    let queryVector: number[] | null = null;
    let embeddingFailed = false;
    try { queryVector = await vector(host, query.slice(0, excerptLimit)); }
    catch { embeddingFailed = true; }
    const terms = searchTerms(query.slice(0, 500)).slice(0, 32);
    const now = Date.now();
    const selected: {kind: Memory['kind']; at: number; label: string; excerpt: string; score: number}[] = [];
    for await (const {memory, semantic} of candidates(host, terms, queryVector)) {
      const text = textOf(memory);
      const words = matchScore(textOf(memory, false), terms);
      if (!words && semantic < 0.45) continue;
      const fresh = 1 / (1 + Math.max(0, now - memory.at) / (30 * 86_400_000));
      const score = words / Math.max(1, terms.length) * 2 + Math.max(0, semantic) + fresh * 0.3 + (memory.pinned ? 0.25 : 0);
      selected.push({kind: memory.kind, at: memory.at, label: {turn: '交流', checkpoint: '压缩摘要', note: categoryOf(memory)}[memory.kind],
        excerpt: text.slice(0, 800), score});
      selected.sort((a, b) => b.score - a.score || Number(b.kind === 'note') - Number(a.kind === 'note') || b.at - a.at);
      if (selected.length > 4) selected.pop();
    }
    const text = selected.map(({at, label, excerpt}) => `[${new Date(at).toISOString()} · ${label}] ${excerpt}`).join('\n\n');
    return [embeddingFailed ? '向量召回暂不可用，以下为文字匹配。' : '', text ? `【相关记忆】\n${text}` : ''].filter(Boolean).join('\n');
  },
};
