import type { Attachment } from './types.js';

export type Input = Record<string, unknown>;

export function object(value: unknown, name = '参数'): Input {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(`${name}必须是对象`);
  return value as Input;
}

export function string(value: unknown, name: string): string {
  if (typeof value !== 'string') throw new Error(`${name}必须是文本`);
  return value;
}

export function nonempty(value: unknown, name: string): string {
  const result = string(value, name).trim();
  if (!result) throw new Error(`请填写${name}`);
  return result;
}

export function flag(value: unknown, name: string): boolean {
  if (typeof value !== 'boolean') throw new Error(`${name}必须是布尔值`);
  return value;
}

export function choice<T extends string>(value: unknown, options: readonly T[], name: string): T {
  if (!options.includes(value as T)) throw new Error(`无效的${name}`);
  return value as T;
}

export function page(value: unknown): number {
  if (value === undefined) return 1;
  if (!Number.isSafeInteger(value) || Number(value) < 1) throw new Error('页码必须是正整数');
  return Number(value);
}

export interface StoredAttachment extends Attachment {
  data: string;
}

export const ATTACHMENT_COUNT = 32;
export const ATTACHMENT_SIZE = 32 * 1024 * 1024;
export const ATTACHMENT_TOTAL = 48 * 1024 * 1024;

export function decodedSize(data: string): number {
  return data.length / 4 * 3 - (data.endsWith('==') ? 2 : data.endsWith('=') ? 1 : 0);
}

export function attachments(input: unknown): StoredAttachment[] {
  if (input === undefined) return [];
  if (!Array.isArray(input) || input.length > ATTACHMENT_COUNT) throw new Error(`每条消息最多上传 ${ATTACHMENT_COUNT} 个附件`);
  let total = 0;
  return input.map(value => {
    const item = object(value, '附件');
    const name = nonempty(item.name, '附件名');
    const mediaType = string(item.mediaType ?? 'application/octet-stream', '附件类型').toLowerCase() || 'application/octet-stream';
    const data = string(item.data, '附件数据');
    const size = decodedSize(data);
    if (size > ATTACHMENT_SIZE || data.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(data)) {
      throw new Error(`附件太大或编码无效：${name}`);
    }
    total += size;
    if (total > ATTACHMENT_TOTAL) throw new Error('单条消息的附件总大小上限为 48 MiB');
    return {id: crypto.randomUUID(), name, mediaType, size, data};
  });
}

export function bytes(data: string): Uint8Array {
  const decoded = atob(data);
  const result = new Uint8Array(decoded.length);
  for (let index = 0; index < decoded.length; index++) result[index] = decoded.charCodeAt(index);
  return result;
}

export function attachmentText(file: StoredAttachment): string {
  try {
    const text = new TextDecoder('utf-8', {fatal: true}).decode(bytes(file.data));
    if (text.includes('\0')) throw new Error('binary attachment');
    return text;
  } catch {
    throw new Error(`当前平台无法解析 ${file.name}`);
  }
}

export function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export class RequestError extends Error {
  constructor(message: string, readonly status = 400) {
    super(message);
  }
}
