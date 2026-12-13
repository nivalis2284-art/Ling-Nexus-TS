import type {Storage} from './storage.js';

type Row = [string, string | null];
export type Cut = {start: number; end: number};
export interface HistoryChange {
  cuts: Cut[];
  undo?: boolean;
  discard?: boolean;
  summary?: boolean;
}
export const links = 'extensions:history:';
export const displaced = 'extensions:history-undo:';

// A plugin opts in per KV row. Only the host constructs namespaced storage keys.
export function linkRow(key: string, json: string | null): Row {
  const range = json && JSON.parse(json)?.$history;
  return [links + key, range?.runId === 'main' && Number.isSafeInteger(range.start) &&
    Number.isSafeInteger(range.end) && range.start >= 0 && range.end > range.start
    ? JSON.stringify({start: range.start, end: range.end, summary: range.summary === true}) : null];
}

// Runs inside the plugin write queue. The history edit and its dependent KV changes
// are persisted in one Storage.set, including the single available undo point.
export async function historyChanges(store: Storage, change: HistoryChange): Promise<Row[]> {
  const rows = new Map<string, string | null>();
  const update = (key: string, json: string | null) => {
    rows.set(key, json);
    rows.set(...linkRow(key, json));
  };
  const saved = await store.list(displaced + 'plugindata:');
  for (const [key] of saved) rows.set(key, null);
  if (change.discard) return [...rows];
  for (const [link, raw] of await store.list(links + 'plugindata:')) {
    const key = link.slice(links.length);
    const {start, end, summary} = JSON.parse(raw);
    const invalid = (change.summary && summary) || change.cuts.some(cut => start < cut.end && end > cut.start);
    const shift = change.cuts.reduce((n, cut) => cut.end <= start ? n + cut.end - cut.start : n, 0);
    if (!invalid && !shift) continue;
    const json = await store.get(key);
    if (json === null) { rows.set(link, null); continue; }
    const value = JSON.parse(json);
    if (!value?.$history) { rows.set(link, null); continue; }
    if (!change.undo) rows.set(displaced + key, JSON.stringify({json, shifted: !invalid}));
    if (invalid) update(key, null);
    else {
      value.$history = {...value.$history, start: start - shift, end: end - shift};
      update(key, JSON.stringify(value));
    }
  }
  if (change.undo) for (const [backup, raw] of saved) {
    const key = backup.slice(displaced.length);
    const {json, shifted} = JSON.parse(raw);
    const current = await store.get(key);
    if (shifted) {
      // Do not resurrect a record explicitly removed by the owner after the edit.
      if (current === null) continue;
      const value = JSON.parse(current);
      if (!value?.$history) continue;
      value.$history = JSON.parse(json).$history;
      update(key, JSON.stringify(value));
    } else if (!current || rows.get(key) === null) update(key, json);
  }
  return [...rows];
}
