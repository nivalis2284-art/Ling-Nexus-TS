import { get, row, type Storage } from './storage.js';
import type { FileChange } from './types.js';

export const fileChangeKey = (runId: string) => 'file-change:' + runId + ':';
export const changeSummaryKey = (runId: string) => 'file-change-summary:' + runId + ':';
const migrationKey = (runId: string) => changeSummaryKey(runId) + 'migrated';
const snapshotLimit = 16 * 1024 * 1024;
const recordLimit = 64;

export type FileChangeRecord = {id: string; workspace: string; changes: FileChange[]; at: number; undone?: boolean};
type ChangeSummary = {id: string; paths: string[]; at: number; undone?: boolean; undoable: boolean};

function summarize(change: FileChangeRecord, undoable: boolean): ChangeSummary {
  return {id: change.id, paths: change.changes.map(item => item.path), at: change.at, undone: change.undone, undoable};
}

export async function fileChangeSummaries(store: Storage, runId: string): Promise<ChangeSummary[]> {
  const data = await store.list(changeSummaryKey(runId));
  return data.filter(([key]) => key !== migrationKey(runId)).map(([, value]) => JSON.parse(value) as ChangeSummary)
    .sort((left, right) => right.at - left.at);
}

export async function saveFileChanges(store: Storage, runId: string, record: FileChangeRecord): Promise<void> {
  const dataKey = fileChangeKey(runId) + record.id;
  const summaryKey = changeSummaryKey(runId) + record.id;
  const size = record.changes.reduce((total, change) => total + change.path.length + (change.before?.length ?? 0)
    + (change.after?.length ?? 0) + (change.beforeBinary?.length ?? 0), 0);
  const data = size <= snapshotLimit && !record.changes.some(change => change.beforeUnavailable) ? JSON.stringify(record) : '';
  const undoable = data.length > 0 && data.length <= snapshotLimit;
  const recent = (await fileChangeSummaries(store, runId)).filter(summary => summary.id !== record.id);
  const summary = summarize(record, undoable);
  const rows: [string, string | null][] = [[dataKey, undoable ? data : null], row(summaryKey, summary)];
  for (const old of [summary, ...recent].sort((left, right) => right.at - left.at).slice(recordLimit)) {
    rows.push([fileChangeKey(runId) + old.id, null], [changeSummaryKey(runId) + old.id, null]);
  }
  await store.set(rows);
}

export async function migrateFileChanges(store: Storage, runId: string): Promise<void> {
  if (await get<boolean>(store, migrationKey(runId))) return;
  const prefix = fileChangeKey(runId);
  let before: string | undefined;
  for (;;) {
    const page = await store.list(prefix, 4, before);
    if (!page.length || page[0][0] === before) break;
    for (const [, data] of page) await saveFileChanges(store, runId, JSON.parse(data) as FileChangeRecord);
    before = page[0][0];
  }
  await store.set([row(migrationKey(runId), true)]);
}
