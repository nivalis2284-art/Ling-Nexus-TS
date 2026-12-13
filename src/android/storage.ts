import { callNative } from './bridge.js';
import type { Storage } from '../core/storage.js';


export class AndroidStorage implements Storage {
  constructor(private readonly database: 'state' | 'secrets' | 'shared' | 'shared-secrets' | `entity_${string}`) {}

  get(key: string): Promise<string | null> {
    return callNative('storage.get', { database: this.database, key });
  }

  list(prefix: string, newest?: number, before?: string): Promise<[string, string][]> {
    return callNative('storage.list', { database: this.database, prefix, newest, before });
  }

  range(start: string, end: string): Promise<[string, string][]> {
    return callNative('storage.range', {database: this.database, start, end});
  }

  set(entries: [string, string | null][]): Promise<void> {
    return callNative('storage.set', { database: this.database, entries });
  }
}
