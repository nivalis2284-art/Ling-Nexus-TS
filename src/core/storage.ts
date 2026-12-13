export interface Storage {
  get(key: string): Promise<string | null>;
  list(prefix: string, newest?: number, before?: string): Promise<[string, string][]>;
  range?(start: string, end: string): Promise<[string, string][]>;
  set(entries: [string, string | null][]): Promise<void>;
}

export class Serial {
  private tail: Promise<unknown> = Promise.resolve();

  run<T>(operation: () => T | Promise<T>): Promise<T> {
    const result = this.tail.then(operation);
    this.tail = result.catch(() => undefined);
    return result;
  }
}

export const row = (key: string, value: unknown): [string, string] => [key, JSON.stringify(value)];

export async function get<T>(store: Storage, key: string): Promise<T | undefined> {
  const data = await store.get(key);
  return data === null ? undefined : JSON.parse(data) as T;
}

export async function list<T>(store: Storage, prefix: string): Promise<T[]> {
  return (await store.list(prefix)).map(([, value]) => JSON.parse(value) as T);
}
