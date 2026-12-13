import { redact } from '../model/errors.js';
import type { Protocol } from '../model/types.js';
import { get, row, Serial, type Storage } from './storage.js';
import type { Scope } from './types.js';

export type ModelRequestStatus = 'pending' | 'completed' | 'failed' | 'cancelled';

export interface ModelRequestMeta {
  runId: string;
  scope: Scope;
  purpose: 'generation' | 'compaction' | 'plugin';
  pluginId?: string;
  model: string;
  protocol: Protocol;
}

export interface ModelRequestSummary extends ModelRequestMeta {
  id: string;
  /** One-based transport attempt number. */
  attempt: number;
  status: ModelRequestStatus;
  createdAt: number;
  updatedAt: number;
  error?: string;
}

export interface ModelRequestDetail extends ModelRequestSummary {
  /** The endpoint without URL credentials, query string, or fragment. */
  url: string;
  body: null;
}

export interface ModelRequestAttempt {
  url: string;
  body: Record<string, unknown>;
  attempt: number;
}

const pageSize = 50;
const summaryPrefix = 'model-request:summary:';
const bodyPrefix = 'model-request:body:';
const expiryPrefix = 'model-request:expiry:';
const sequenceKey = 'model-request:sequence';
const runPrefix = (runId: string) => summaryPrefix + encodeURIComponent(runId) + ':';
const summaryKey = (runId: string, id: string) => runPrefix(runId) + id;
const bodyKey = (key: string) => bodyPrefix + key.slice(summaryPrefix.length);
type StoredRequest = ModelRequestSummary & {url?: string; body?: unknown};

function withoutDetail(request: StoredRequest): ModelRequestSummary {
  const {url: _url, body: _body, ...summary} = request;
  return summary;
}

// Instances on the same storage share sequence allocation and write ordering.
const serials = new WeakMap<Storage, Serial>();
function serialFor(store: Storage): Serial {
  let serial = serials.get(store);
  if (!serial) serials.set(store, serial = new Serial());
  return serial;
}

function endpoint(raw: string): {url: string; secrets: string[]} {
  const url = new URL(raw);
  const decode = (value: string) => {
    try { return decodeURIComponent(value); } catch { return value; }
  };
  const secrets = [url.username, url.password, decode(url.username), decode(url.password)];
  url.searchParams.forEach(value => { if (value) secrets.push(value); });
  for (const parameter of url.search.slice(1).split('&')) {
    const equals = parameter.indexOf('=');
    if (equals >= 0) secrets.push(parameter.slice(equals + 1));
  }
  url.username = '';
  url.password = '';
  url.search = '';
  url.hash = '';
  return {url: url.toString(), secrets};
}

/** Request diagnostics are lightweight and never block generation. */
export class ModelHistory {
  private readonly serial: Serial;

  constructor(private readonly store: Storage) {
    this.serial = serialFor(store);
  }

  recover(): Promise<void> {
    return this.serial.run(async () => {
      for (const prefix of [bodyPrefix, expiryPrefix, summaryPrefix]) {
        let before: string | undefined;
        for (;;) {
          const rows = await this.store.list(prefix, pageSize, before);
          if (!rows.length) break;
          const changes: [string, string | null][] = [];
          for (const [key, value] of rows) {
            if (prefix === expiryPrefix) { changes.push([key, null]); continue; }
            if (prefix === bodyPrefix) {
              try {
                const old = JSON.parse(value) as {url?: string};
                const summaryKey = summaryPrefix + key.slice(bodyPrefix.length);
                const request = await get<StoredRequest>(this.store, summaryKey);
                if (old.url && request) changes.push(row(summaryKey, {...withoutDetail(request), url: endpoint(old.url).url}));
              } catch { /* Discard malformed legacy details. */ }
              changes.push([key, null]);
              continue;
            }
            try {
              const request = JSON.parse(value) as StoredRequest;
              let url = '';
              try { if (request.url) url = endpoint(request.url).url; } catch { /* Invalid legacy endpoint. */ }
              if (request.status === 'pending' || 'body' in request || request.url !== url) {
                changes.push(row(key, {...withoutDetail(request), url, ...(request.status === 'pending' ? {
                  status: 'cancelled', updatedAt: Date.now(), error: '宿主在请求完成前退出。',
                } : {})}));
              }
            } catch { /* A malformed diagnostic should not prevent startup. */ }
          }
          if (changes.length) await this.store.set(changes);
          before = rows[0][0];
        }
      }
    }).catch(() => undefined);
  }

  async begin(meta: ModelRequestMeta, request: ModelRequestAttempt): Promise<(
    status: Exclude<ModelRequestStatus, 'pending'>, error?: string,
  ) => Promise<void>> {
    let details: {url: string; secrets: string[]};
    try { details = endpoint(request.url); } catch { details = {url: '', secrets: []}; }
    const {url, secrets} = details;
    const {runId, scope, purpose, model, protocol, pluginId} = meta;
    const attempt = request.attempt;
    const key = this.serial.run(async () => {
      const sequence = Number(await this.store.get(sequenceKey) ?? '0') + 1;
      const id = String(sequence).padStart(16, '0');
      const now = Date.now();
      const summary: ModelRequestSummary = {
        id, runId, scope, purpose, pluginId, model, protocol, attempt, status: 'pending', createdAt: now, updatedAt: now,
      };
      const key = summaryKey(runId, id);
      await this.store.set([[sequenceKey, String(sequence)], row(key, {...summary, url})]);
      return key;
    }).catch(() => undefined);
    return async (status, error) => {
      void this.serial.run(async () => {
        const storedKey = await key;
        if (!storedKey) return;
        const current = await get<ModelRequestSummary>(this.store, storedKey);
        if (!current || current.status !== 'pending') return;
        current.status = status;
        current.updatedAt = Date.now();
        if (error) current.error = redact(error, secrets).slice(0, 4_000);
        await this.store.set([row(storedKey, current)]);
      }).catch(() => undefined);
    };
  }

  list(runId: string, before?: string): Promise<{requests: ModelRequestSummary[]; next?: string}> {
    return this.serial.run(async () => {
      const prefix = runPrefix(runId);
      const rows = await this.store.list(prefix, pageSize + 1, before ? prefix + before : undefined);
      const page = rows.reverse();
      const requests = page.slice(0, pageSize).map(([, value]) => withoutDetail(JSON.parse(value) as StoredRequest));
      return {requests, ...(page.length > pageSize ? {next: requests.at(-1)!.id} : {})};
    });
  }

  get(runId: string, id: string): Promise<ModelRequestDetail | null> {
    return this.serial.run(async () => {
      const key = summaryKey(runId, id);
      const request = await get<StoredRequest>(this.store, key);
      if (!request) return null;
      const detail = request.url === undefined ? await get<{url?: string}>(this.store, bodyKey(key)) : undefined;
      let url = '';
      try { if (request.url ?? detail?.url) url = endpoint((request.url ?? detail!.url)!).url; } catch { /* Invalid legacy endpoint. */ }
      return {...withoutDetail(request), url, body: null};
    });
  }

  settled(): Promise<void> {
    return this.serial.run(() => undefined);
  }

  clear(runId: string): Promise<void> {
    return this.serial.run(async () => {
      const rows = await this.store.list(runPrefix(runId));
      const removals: [string, null][] = rows.flatMap(([key]) => [[key, null], [bodyKey(key), null]]);
      if (removals.length) await this.store.set(removals);
    });
  }
}
