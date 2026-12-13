import { DatabaseSync } from 'node:sqlite';
import { chmodSync, existsSync, openSync, closeSync } from 'node:fs';
import type { Storage } from '../core/storage.js';

export class SqliteStorage implements Storage {
  private readonly db: DatabaseSync;
  private readonly select;
  private readonly selectPrefix;
  private readonly selectNewest;
  private readonly selectRange;
  private readonly upsert;
  private readonly remove;

  constructor(file: string) {
    if (!existsSync(file)) closeSync(openSync(file, 'a', 0o600));
    if (process.platform !== 'win32') chmodSync(file, 0o600);
    this.db = new DatabaseSync(file, {timeout: 5_000});
    this.db.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; CREATE TABLE IF NOT EXISTS kv (key TEXT PRIMARY KEY, value TEXT NOT NULL) WITHOUT ROWID');
    this.select = this.db.prepare('SELECT value FROM kv WHERE key = ?');
    this.selectPrefix = this.db.prepare("SELECT key, value FROM kv WHERE key >= ? AND key < ? AND substr(key, 1, length(?)) = ? ORDER BY key");
    this.selectNewest = this.db.prepare("SELECT key, value FROM kv WHERE key >= ? AND key < ? AND substr(key, 1, length(?)) = ? ORDER BY key DESC LIMIT ?");
    this.selectRange = this.db.prepare('SELECT key, value FROM kv WHERE key >= ? AND key < ? ORDER BY key');
    this.upsert = this.db.prepare('INSERT INTO kv(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value');
    this.remove = this.db.prepare('DELETE FROM kv WHERE key = ?');
  }

  async get(key: string): Promise<string | null> {
    return this.select.get(key)?.value as string | undefined ?? null;
  }

  async list(prefix: string, newest?: number, before?: string): Promise<[string, string][]> {
    const params = [prefix, before ?? `${prefix}\u{10ffff}`, prefix, prefix];
    const rows = newest === undefined ? this.selectPrefix.all(...params) : this.selectNewest.all(...params, newest).reverse();
    return rows.map(row => [row.key as string, row.value as string]);
  }

  async range(start: string, end: string): Promise<[string, string][]> {
    return this.selectRange.all(start, end).map(row => [row.key as string, row.value as string]);
  }

  async set(entries: [string, string | null][]): Promise<void> {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      for (const [key, value] of entries) {
        if (value === null) this.remove.run(key);
        else this.upsert.run(key, value);
      }
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  close(): void {
    this.db.close();
  }
}
