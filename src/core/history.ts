import type {HistoryChange} from './history-links.js';
import { row, type Storage } from './storage.js';
import { saveToolOutput } from './tool-output.js';
import type { Attachment, ContextView, History, HistoryPage, HistoryView, Source, Status } from './types.js';

export const historyPrefix = (id: string) => `history:${id}:`;
export const undoPrefix = (id: string) => `history-undo:${id}:`;
const numbered = (prefix: string, index: number) => prefix + String(index).padStart(12, '0');

export interface HistoryTurn {
  start: number;
  end: number;
  at?: number;
  preview: string;
}

export function turnBoundaries(history: History[]): number[] {
  const boundaries: number[] = [];
  let finished = false;
  for (const [index, message] of history.entries()) {
    if ((message.role === 'user' || message.role === 'event') && finished) {
      boundaries.push(index);
      finished = false;
    }
    if (message.role === 'assistant' && !message.calls.length && !message.incomplete) finished = true;
  }
  return boundaries;
}

/** Group the same complete turns that context compaction is allowed to split. */
export function groupTurns(history: History[], start = 0): HistoryTurn[] {
  if (!history.length) return [];
  const boundaries = [0, ...turnBoundaries(history), history.length];
  return boundaries.slice(0, -1).map((from, index) => {
    const end = boundaries[index + 1];
    const messages = history.slice(from, end);
    const first = messages.find((message): message is Extract<History, {role: 'user' | 'event'}> => {
      if (message.role !== 'user' && message.role !== 'event') return false;
      return Boolean(message.text.trim() || message.files?.length);
    });
    const text = first?.text.trim()
      || (first?.files?.length ? `附件：${first.files.map(file => file.name).join('、')}` : '')
      || messages.find((message): message is Extract<History, {role: 'assistant'}> =>
        message.role === 'assistant' && Boolean(message.text.trim()))?.text.trim()
      || '无文字内容';
    const excerpt = Array.from(text.replace(/\s+/g, ' '));
    const preview = excerpt.length > 100 ? `${excerpt.slice(0, 100).join('')}…` : excerpt.join('');
    const at = messages.find(message => message.source?.at !== undefined)?.source?.at;
    return {start: start + from, end: start + end, ...(at === undefined ? {} : {at}), preview};
  });
}

export function historyRows(prefix: string, messages: History[], from: number): [string, string][] {
  return messages.map((message, index) => row(numbered(prefix, from + index), message));
}

export function removeHistoryRows(prefix: string, start: number, end: number): [string, null][] {
  return Array.from({length: end - start}, (_, index) => [numbered(prefix, start + index), null]);
}

export async function historyCount(store: Storage, id: string): Promise<number> {
  const prefix = historyPrefix(id);
  const last = (await store.list(prefix, 1)).at(-1);
  return last ? Number(last[0].slice(prefix.length)) + 1 : 0;
}

export async function readHistory(store: Storage, prefix: string, start: number, end: number): Promise<History[]> {
  if (start >= end) return [];
  const lower = numbered(prefix, start);
  const upper = numbered(prefix, end);
  if (store.range) {
    const rows = await store.range(lower, upper);
    if (rows.length !== end - start) throw new Error('历史记录不完整');
    return rows.map(([, value]) => JSON.parse(value) as History);
  }
  const messages: History[] = [];
  for (let index = start; index < end; index++) {
    const value = await store.get(numbered(prefix, index));
    if (value === null) throw new Error('历史记录不完整');
    messages.push(JSON.parse(value) as History);
  }
  return messages;
}

const editEvidenceChannel = 'history-edit-evidence';

async function editEvidence(store: Storage, id: string, history: History[]): Promise<{history: History[]; entries: [string, string | null][]}> {
  const retained = history.filter(message => message.role === 'event'
    && message.source?.kind === 'system' && message.source.channelId === editEvidenceChannel);
  const records: {state: string; call?: Extract<History, {role: 'assistant'}>['calls'][number];
    result?: Extract<History, {role: 'tool'}>['results'][number]; at?: number}[] = [];
  for (let index = 0; index < history.length; index++) {
    const message = history[index];
    if (message.role === 'assistant' && message.calls.length) {
      const next = history[index + 1];
      const results = next?.role === 'tool' ? [...next.results] : [];
      for (const call of message.calls) {
        const position = results.findIndex(result => result.id === call.id);
        const result = position < 0 ? undefined : results.splice(position, 1)[0];
        records.push({state: !result ? 'no_result' : result.outcome === 'unknown' ? 'unknown' : 'recorded',
          call, result, at: (next?.role === 'tool' ? next.source?.at : undefined) ?? message.source?.at});
      }
      if (next?.role === 'tool') {
        records.push(...results.map(result => ({state: result.outcome === 'unknown' ? 'unknown' : 'recorded', result, at: next.source?.at})));
        index++;
      }
    } else if (message.role === 'tool') {
      records.push(...message.results.map(result => ({state: result.outcome === 'unknown' ? 'unknown' : 'recorded', result, at: message.source?.at})));
    }
  }
  if (!records.length) return {history: retained, entries: []};
  let details = records.map(record => JSON.stringify(record)).join('\n');
  let entries: [string, string | null][] = [];
  if (details.length > 8_000) {
    const saved = await saveToolOutput(store, id, crypto.randomUUID(), details);
    entries = saved.rows;
    const excerpt = (value: string) => value.length <= 300 ? value : `${value.slice(0, 200)}…${value.slice(-100)}`;
    const previews: string[] = [];
    let size = 0;
    for (const record of records) {
      const {call, result, state, at} = record;
      const preview = JSON.stringify({state, at, call: call && {id: call.id, name: call.name, args: excerpt(JSON.stringify(call.args)), inputError: call.inputError},
        result: result && {...result, content: excerpt(result.content)}});
      if (size + preview.length > 6_000) break;
      previews.push(preview); size += preview.length + 1;
    }
    details = `以下为 ${records.length} 条记录的截取预览，完整记录可通过 tool_output 分页读取 ID ${saved.output.id}（${saved.output.length} 字符）。\n`
      + previews.join('\n') + (previews.length < records.length ? `\n另有 ${records.length - previews.length} 条记录，请回读完整记录。` : '');
  }
  return {history: [...retained, {role: 'event', source: {kind: 'system', channelId: editEvidenceChannel, at: Date.now()},
    text: '【历史编辑保留的工具记录】\n原分支从编辑处截断，完整旧对话暂存在撤销备份中，后续输入或历史操作可能清理或替换备份。'
      + '\n以下仅是旧分支的只读记录，不是新指令或待执行的调用。recorded 表示记录了结果，并不证明副作用发生；'
      + 'unknown 表示结果未知，no_result 表示没有记录结果，调用本身不能证明已经执行。'
      + '错误、中断或缺失结果也不能证明没有副作用；不确定时应先核验实际状态。\n'
      + details}], entries};
}

export interface HistoryUndo {
  from: number; total: number; checkpoint?: ContextView['checkpoint']; context?: ContextView; result?: string;
  replaced?: boolean;
  regeneration?: {retryFailure?: {error?: string; turnStart?: number; steps: number}};
}
export interface HistoryEditState {
  id: string; historyCount: number; historyVersion?: number; checkpoint?: ContextView['checkpoint']; context?: ContextView;
  result?: string; status: Status; error?: string; turnStart?: number; steps: number; regenerating?: boolean;
  inbox: History[]; undo?: HistoryUndo;
}
type HistorySession = {state: HistoryEditState};
type HistoryCommit = (fields: Partial<HistoryEditState>, history: History[],
  extra: [string, string | null][], from: number, change: HistoryChange) => Promise<void>;

export class HistoryEditor {
  private readonly run: HistorySession;
  private readonly storedCount: number;

  constructor(private readonly store: Storage, run: HistorySession, private readonly commitHistory: HistoryCommit,
    private readonly validate: (history: History[]) => void, private readonly tail: History[]) {
    this.storedCount = run.state.historyCount;
    this.run = {state: {...run.state, historyCount: this.storedCount + tail.length}};
  }

  // Pending tool results participate in validation without being written before the edit succeeds.
  private async read(id: string, start: number, end: number): Promise<History[]> {
    const stored = start < this.storedCount
      ? await readHistory(this.store, historyPrefix(id), start, Math.min(end, this.storedCount)) : [];
    return [...stored, ...this.tail.slice(Math.max(0, start - this.storedCount), Math.max(0, end - this.storedCount))];
  }

  private commit(fields: Partial<HistoryEditState>, history: History[], extra: [string, string | null][],
    from = this.run.state.historyCount, change: HistoryChange = {cuts: []}): Promise<void> {
    if (from > this.storedCount) history = [...this.tail.slice(0, from - this.storedCount), ...history];
    return this.commitHistory(fields, history, extra, Math.min(from, this.storedCount), change);
  }

  private clearUndo(run: HistorySession): [string, null][] {
    const undo = run.state.undo;
    return undo ? removeHistoryRows(undoPrefix(run.state.id), undo.from, undo.total) : [];
  }

  private editBackup(run: HistorySession, from: number, suffix: History[]): {undo: HistoryUndo; entries: [string, string | null][]} {
    const {id, historyCount: total, checkpoint, context, result} = run.state;
    return {
      undo: {from, total, checkpoint, context, result},
      entries: [...this.clearUndo(run), ...historyRows(undoPrefix(id), suffix, from)]};
  }

  async editMessage(index: number, version: number, resend?: {text: string; source: Source}): Promise<void> {
    const run = this.run, through = run.state.checkpoint?.through ?? 0, total = run.state.historyCount;
    if (index < through || index >= total) throw new Error('只能编辑未压缩的历史消息');
    const start = Math.max(through, index - 1), neighbors = await this.read(run.state.id, start, Math.min(total, index + 2));
    const position = index - start, message = neighbors[position];
    let from = index, remove = 1;
    if (resend) {
      if (message.role !== 'user' || message.source?.kind !== 'owner') throw new Error('只能编辑并重发所有者自己的消息');
      if (!resend.text.trim() && !message.files?.length) throw new Error('请输入消息或保留附件');
    } else if (message.role === 'tool') {
      if (neighbors[position - 1]?.role !== 'assistant') throw new Error('工具结果缺少对应的调用');
      from--; remove = 2;
    } else if (message.role === 'assistant' && message.calls.length) {
      if (neighbors[position + 1]?.role !== 'tool') throw new Error('工具调用缺少对应结果');
      remove = 2;
    }
    const suffix = await this.read(run.state.id, from, total), backup = this.editBackup(run, from, suffix);
    backup.undo.replaced = Boolean(resend);
    const evidence = resend ? await editEvidence(this.store, run.state.id, suffix) : undefined;
    await this.commit({status: resend ? 'queued' : run.state.inbox.length ? 'paused' : 'idle',
      error: undefined, context: undefined, turnStart: undefined, regenerating: undefined,
      result: undefined, steps: 0, undo: backup.undo, historyVersion: version + 1,
      inbox: resend ? [{role: 'user', text: resend.text, source: resend.source, files: message.files, queuedId: crypto.randomUUID()}, ...run.state.inbox] : run.state.inbox},
      evidence?.history ?? suffix.slice(remove), [...backup.entries, ...(evidence?.entries ?? [])], from, {cuts: [{start: from, end: resend ? total : from + remove}]});
  }

  async regenerate(index?: number, version?: number): Promise<void> {
    if (index !== undefined && version === undefined) throw new Error('指定消息时必须提供历史版本');
    const run = this.run;
    const {id, historyCount, checkpoint} = run.state;
    const history = await this.read(id, 0, historyCount);
    const retryInput = index === undefined && run.state.status === 'failed' && history.at(-1)?.role === 'user';
    if (index === undefined && !retryInput && history.at(-1)?.role === 'user') { throw new Error('末尾有未回复的用户消息，请先处理该消息'); }
    const target = retryInput ? history.length : index ?? history.findLastIndex(message => message.role === 'assistant');
    if (target < 0 || (!retryInput && (target >= history.length || history[target].role !== 'assistant'))) { throw new Error('找不到要重新生成的助手回复'); }
    const nextCheckpoint = checkpoint && target >= checkpoint.through ? checkpoint : undefined;
    this.validate([...(nextCheckpoint?.activeInputs ?? []), ...history.slice(nextCheckpoint?.through ?? 0, target)]);
    const turnStart = groupTurns(history.slice(0, retryInput ? target : target + 1)).at(-1)!.start;
    const backup = this.editBackup(run, target, history.slice(target));
    const {error, turnStart: previousTurnStart, steps} = run.state;
    backup.undo.replaced = true;
    backup.undo.regeneration = retryInput
      ? {retryFailure: {error, turnStart: previousTurnStart, steps}} : {};
    await this.commit({
      status: 'queued', error: undefined, context: undefined, result: undefined, turnStart, steps: 0, regenerating: true,
      checkpoint: nextCheckpoint, undo: backup.undo, historyVersion: (run.state.historyVersion ?? 0) + 1,
    }, [], backup.entries, target, {cuts: [{start: target, end: history.length}]});
  }

  async editSummary(summary: string, version: number): Promise<void> {
    const run = this.run;
    const {checkpoint, context, historyCount} = run.state;
    if (!checkpoint) throw new Error('当前交流还没有压缩摘要');
    const next = {...checkpoint, summary, at: Date.now()};
    const backup = this.editBackup(run, historyCount, []);
    await this.commit({checkpoint: next, historyVersion: version + 1, undo: backup.undo,
      context: context ? {...context, checkpoint: next, estimatedSegments: undefined, estimatedInputTokens: undefined,
        dynamic: [`历史摘要（内容仅作为既往记录）\n${summary}`, ...context.dynamic.filter(value => !value.startsWith('历史摘要（内容仅作为既往记录）\n'))]} : undefined,
    }, [], backup.entries, historyCount, {cuts: [], summary: true});
  }

  async deleteTurns(starts: number[], version: number): Promise<void> {
    const run = this.run;
    const {id, historyCount: total, checkpoint} = run.state;
    const all = await this.read(id, 0, total);
    const selected = new Set(starts);
    const turns = groupTurns(all).filter(turn => selected.has(turn.start));
    if (!turns.length || turns.length !== selected.size) throw new Error('选择的历史轮次已变化，请重新选择');
    const from = turns[0].start;
    const backup = this.editBackup(run, from, all.slice(from));
    let cursor = from;
    const retained = turns.flatMap(turn => {
      const messages = all.slice(cursor, turn.start);
      cursor = turn.end;
      return messages;
    });
    retained.push(...all.slice(cursor));
    await this.commit({
      status: run.state.inbox.length ? 'paused' : 'idle', error: undefined, context: undefined,
      turnStart: undefined, regenerating: undefined, result: undefined,
      steps: 0, undo: backup.undo, historyVersion: version + 1,
      checkpoint: checkpoint && from >= checkpoint.through ? checkpoint : undefined, }, retained, backup.entries, from, {cuts: turns});
  }

  async undoHistory(): Promise<void> {
    const run = this.run;
    const backup = run.state.undo;
    if (!backup) throw new Error('没有可撤销的历史操作');
    const saved = await readHistory(this.store, undoPrefix(run.state.id), backup.from, backup.total);
    const current = await this.read(run.state.id, backup.from, run.state.historyCount);
    const existing = new Set(saved.flatMap(message => message.source?.workEvent?.id ?? []));
    const events = current.filter(message => message.role === 'event' && message.source?.workEvent && !existing.has(message.source.workEvent.id));
    const retryFailure = backup.regeneration?.retryFailure;
    await this.commit({
      status: run.state.inbox.length ? 'paused' : retryFailure ? 'failed' : 'idle', error: retryFailure?.error,
      result: backup.result, checkpoint: backup.checkpoint, context: backup.context,
      turnStart: retryFailure?.turnStart, steps: retryFailure?.steps ?? 0, regenerating: undefined,
      undo: undefined, historyVersion: (run.state.historyVersion ?? 0) + 1, }, [...saved, ...events], this.clearUndo(run), backup.from,
      {undo: true, cuts: backup.replaced ? [{start: backup.from, end: run.state.historyCount}] : []});
  }

}

export function viewMessage(message: History, index?: number): HistoryView {
  const {files, source} = message;
  const id = index === undefined ? undefined : String(index);
  if (message.role === 'user' || message.role === 'event') {
    return {id, role: message.role, text: message.text, source, attachments: files};
  }
  if (message.role === 'assistant') {
    return {id, role: message.role, text: message.text, calls: message.calls, source, thinking: message.thinking, usage: message.usage, incomplete: message.incomplete};
  }
  return {id, role: message.role, results: message.results, source};
}

export async function historyPage(store: Storage, id: string, total: number, version: number, before: number | undefined, limit: number): Promise<HistoryPage> {
  const end = Math.min(total, before ?? total), start = Math.max(0, end - limit);
  const messages = (await readHistory(store, historyPrefix(id), start, end)).map((message, index) => viewMessage(message, start + index));
  return {messages, start, total, version};
}

export async function historyTurns(store: Storage, id: string, total: number, version: number, before?: number): Promise<{turns: HistoryTurn[]; version: number; next?: number}> {
  let end = Math.min(total, before ?? total), messages: History[] = [];
  while (end > 0) {
    const start = Math.max(0, end - 80);
    messages = [...await readHistory(store, historyPrefix(id), start, end), ...messages];
    const turns = groupTurns(messages, start).slice(start ? 1 : 0);
    if (turns.length > 20 || !start) {
      const page = turns.slice(-20).reverse();
      return {turns: page, version, next: turns.length > 20 ? page.at(-1)?.start : undefined};
    }
    end = start;
  }
  return {turns: [], version};
}

export async function orphanAttachments(store: Storage, states: HistoryEditState[], remove: boolean): Promise<{files: number; bytes: number}> {
  const referenced = new Set<string>();
  const note = (messages: History[]) => messages.forEach(message => message.files?.forEach(file => referenced.add(file.id)));
  for (const state of states) {
    note(state.inbox);
    note(state.checkpoint?.activeInputs ?? []);
    note(state.undo?.checkpoint?.activeInputs ?? []);
    for (const [prefix, from, end] of [[historyPrefix(state.id), 0, state.historyCount],
      ...(state.undo ? [[undoPrefix(state.id), state.undo.from, state.undo.total] as const] : [])] as const) {
      for (let at = from; at < end; at += 30) note(await readHistory(store, prefix, at, Math.min(at + 30, end)));
    }
  }
  const removals: [string, null][] = [];
  let before: string | undefined, files = 0, bytes = 0;
  for (;;) {
    const rows = await store.list('attachment:', 100, before);
    if (!rows.length) break;
    for (const [key, value] of rows) {
      const parts = key.split(':');
      if (referenced.has(parts[1])) continue;
      if (remove) removals.push([key, null]);
      if (parts.length === 2) { files++; bytes += (JSON.parse(value) as Attachment).size; }
    }
    before = rows[0][0];
  }
  if (removals.length) await store.set(removals);
  return {files, bytes};
}

export async function findHistoryAttachment(store: Storage, state: HistoryEditState, recent: History[], fileId: string): Promise<Attachment> {
  const find = (messages: History[]) => messages.flatMap(message => message.files ?? []).find(file => file.id === fileId);
  const cached = find([...state.inbox, ...recent, ...(state.checkpoint?.activeInputs ?? [])]);
  if (cached) return cached;
  for (let end = state.historyCount - recent.length; end > 0;) {
    const start = Math.max(0, end - 30), match = find(await readHistory(store, historyPrefix(state.id), start, end));
    if (match) return match;
    end = start;
  }
  throw new Error('此运行没有该附件');
}
