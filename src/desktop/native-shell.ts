import {createInterface} from 'node:readline';
import type {FolderPickerResult} from './folder-picker.js';

export function nativeShell() {
  const pending = new Map<number, (value: FolderPickerResult) => void>();
  let nextId = 0;
  const input = createInterface({input: process.stdin});
  const send = (message: object) => process.stdout.write(JSON.stringify(message) + '\n');
  input.on('line', line => {
    let reply: {id: number; path: string | null};
    try { reply = JSON.parse(line); } catch { return; }
    if (!reply || (reply.path !== null && typeof reply.path !== 'string')) return;
    pending.get(reply.id)?.({path: reply.path});
    pending.delete(reply.id);
  });
  const closed = new Promise<void>(resolve => input.once('close', () => {
    for (const complete of pending.values()) complete({path: null});
    pending.clear();
    resolve();
  }));
  return {
    send,
    closed,
    pickFolder(initial: string): Promise<FolderPickerResult> {
      if (!process.stdin.readable) return Promise.resolve({path: null});
      const id = nextId++;
      return new Promise(resolve => {
        pending.set(id, resolve);
        send({type: 'pickFolder', id, initial});
      });
    },
  };
}
