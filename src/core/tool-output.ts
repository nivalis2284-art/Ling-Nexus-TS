import { get, row, type Storage } from './storage.js';
import type { ToolOutputReference } from '../model/types.js';

const chunkSize = 64 * 1024;
const pageSize = 24_000;
export const toolOutputPreviewSize = 28_000;
export const toolOutputPrefix = (runId: string) => 'tool-output:' + runId + ':';
const outputKey = (runId: string, id: string) => toolOutputPrefix(runId) + id;
const partKey = (key: string, part: number) => key + ':' + String(part).padStart(9, '0');
type SavedOutput = ToolOutputReference & {runId: string};

export function customPreview(content: string, output: ToolOutputReference) {
  const preview = content + '\n[使用 tool_output 读取 ID ' + output.id + '（' + output.length + ' 字符）]';
  if (preview.length > toolOutputPreviewSize) throw new Error('工具预览超过长度上限');
  return preview;
}

export async function saveToolOutput(store: Storage, runId: string, id: string, content: string, visible = content) {
  const output = {id, length: content.length};
  const key = outputKey(runId, id);
  const rows: [string, string | null][] = [row(key, {...output, runId})];
  for (let index = 0; index < content.length; index += chunkSize) {
    // A code point crossing an SQLite text value is restored from its escaped halves.
    rows.push(row(partKey(key, index / chunkSize), content.slice(index, index + chunkSize)));
  }
  const preview = visible.length <= toolOutputPreviewSize - 128 ? customPreview(visible, output)
    : visible.slice(0, 12_000) + '\n[工具结果已保存，使用 tool_output 读取 ID ' + id +
    '（' + content.length + ' 字符）]\n' + visible.slice(-4_000);
  return {output, preview, rows};
}

export async function inheritToolOutput(store: Storage, parentId: string, runId: string, output: ToolOutputReference) {
  const saved = await get<SavedOutput>(store, outputKey(parentId, output.id));
  return saved ? row(outputKey(runId, output.id), saved) : undefined;
}

export async function readToolOutput(store: Storage, runId: string, id: string, offset: number) {
  if (!/^[a-f0-9-]{36}$/i.test(id)) throw new Error('工具结果标识无效');
  const saved = await get<SavedOutput>(store, outputKey(runId, id));
  if (!saved) throw new Error('此运行没有该工具结果，或该结果已被清理');
  if (offset >= saved.length) return {text: '', nextOffset: saved.length, more: false};
  const firstPart = Math.floor(offset / chunkSize);
  const key = outputKey(saved.runId, saved.id);
  let data = await get<string>(store, partKey(key, firstPart));
  if (data === undefined) throw new Error('工具结果已被清理或不完整');
  const start = offset % chunkSize;
  if (start + pageSize + 1 > data.length && (firstPart + 1) * chunkSize < saved.length) {
    const next = await get<string>(store, partKey(key, firstPart + 1));
    if (next === undefined) throw new Error('工具结果已被清理或不完整');
    data += next;
  }
  let end = start + pageSize;
  const nextCode = data.charCodeAt(end);
  if (nextCode >= 0xdc00 && nextCode <= 0xdfff) end++;
  const text = data.slice(start, end);
  const nextOffset = offset + text.length;
  return {text, nextOffset, more: nextOffset < saved.length};
}
