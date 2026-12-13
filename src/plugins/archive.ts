import {Inflate} from 'fflate';
import {parsePackage} from './validate.js';

export const pluginZipLimit = 4 * 1024 * 1024;
const decoder = new TextDecoder('utf-8', {fatal: true, ignoreBOM: true});
const crcTable = Uint32Array.from({length: 256}, (_, n) => {
  for (let i = 0; i < 8; i++) n = (n >>> 1) ^ ((n & 1) ? 0xedb88320 : 0);
  return n;
});

function check(ok: unknown): asserts ok {
  if (!ok) throw new Error('插件 ZIP 结构、路径或大小无效');
}

function reservePath(names: Set<string>, name: string) {
  const canonical = name.normalize('NFC').toLowerCase();
  check(!names.has(canonical) && !/[\p{Cc}<>:"\\|?*%#]/u.test(name) && name.split('/').every(part =>
    part && !/[. ]$/.test(part) && !/^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i.test(part)));
  names.add(canonical);
}

function unpack(data: Uint8Array, method: number, size: number, crc: number) {
  const result = new Uint8Array(size);
  let length = 0;
  const append = (chunk: Uint8Array) => {
    check(length + chunk.length <= size);
    result.set(chunk, length);
    length += chunk.length;
  };
  if (!method) append(data);
  else {
    // Bound actual expansion before concatenation, including archives lying about their size.
    check(data.length > 0);
    const inflater = new Inflate(append);
    for (let i = 0; i < data.length; i += 1024) inflater.push(data.subarray(i, i + 1024), i + 1024 >= data.length);
  }
  let sum = -1;
  for (const byte of result) sum = crcTable[(sum ^ byte) & 255] ^ (sum >>> 8);
  check(length === size && (~sum >>> 0) === crc);
  return decoder.decode(result);
}

/** Portable subset of ZIP. Files stay in memory and never become executable frontend assets. */
export function unpackPlugin(data: Uint8Array) {
  check(data.length >= 22 && data.length <= pluginZipLimit);
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const u16 = (i: number) => view.getUint16(i, true);
  const u32 = (i: number) => view.getUint32(i, true);
  const end = data.length - 22;
  check(u32(end) === 0x06054b50 && !u16(end + 20) && !u32(end + 4));
  const count = u16(end + 10), start = u32(end + 16);
  check(count >= 2 && count <= 128 && count === u16(end + 8) && start + u32(end + 12) === end);
  // Reject alternate path/size metadata. Accept ordinary timestamp and other non-routing fields.
  function extras(at: number, length: number, limit: number) {
    const end = at + length;
    check(end <= limit);
    while (at < end) {
      check(at + 4 <= end);
      const tag = u16(at);
      check(tag !== 0x0001 && tag !== 0x7075 && tag !== 0x9901);
      at += 4 + u16(at + 2);
    }
    check(at === end);
  }
  const files = new Map<string, string>();
  const names = new Set<string>();
  let total = 0, offset = start, local = 0;
  for (let i = 0; i < count; i++) {
    check(offset + 46 <= end && u32(offset) === 0x02014b50 && u32(offset + 42) === local);
    const flags = u16(offset + 8), method = u16(offset + 10), crc = u32(offset + 16);
    const packed = u32(offset + 20), size = u32(offset + 24), n = u16(offset + 28);
    total += size;
    check(total <= pluginZipLimit && n > 0 && n <= 512 && (flags & ~0x806) === 0 && (method === 0 || method === 8));
    const attributes = u32(offset + 38), type = attributes >>> 28;
    check((type === 0 || type === 8) && !(attributes & 0x10) && !u16(offset + 34));
    extras(offset + 46 + n, u16(offset + 30), end);
    const name = decoder.decode(data.subarray(offset + 46, offset + 46 + n));
    reservePath(names, name);
    check(['manifest.json', 'plugin.js', 'skills.json'].includes(name) || /^resources\/(?:0|[1-9]\d*)\/.+/.test(name));
    check(local + 30 <= start && u32(local) === 0x04034b50 && u16(local + 6) === flags && u16(local + 8) === method
      && u32(local + 14) === crc && u32(local + 18) === packed && u32(local + 22) === size && u16(local + 26) === n);
    extras(local + 30 + n, u16(local + 28), start);
    const body = local + 30 + n + u16(local + 28);
    check(body + packed <= start && decoder.decode(data.subarray(local + 30, local + 30 + n)) === name);
    files.set(name, unpack(data.subarray(body, body + packed), method, size, crc));
    local = body + packed;
    offset += 46 + n + u16(offset + 30) + u16(offset + 32);
  }
  check(offset === end && local === start && files.has('manifest.json') && files.has('plugin.js'));
  const pack = parsePackage({manifest: JSON.parse(files.get('manifest.json')!), source: files.get('plugin.js'),
    skills: files.has('skills.json') ? JSON.parse(files.get('skills.json')!) : undefined});
  for (const [index, skill] of (pack.skills ?? []).entries()) {
    for (const path of Object.keys(skill.resources ?? {})) reservePath(names, 'resources/' + index + '/' + path);
  }
  for (const [name, text] of files) {
    const match = /^resources\/(\d+)\/(.+)$/.exec(name);
    if (!match) continue;
    const skill = pack.skills?.[Number(match[1])];
    check(skill && !Object.hasOwn(skill.resources ?? {}, match[2]));
    // Define an own property even for a resource named __proto__.
    Object.defineProperty(skill.resources ??= {}, match[2], {value: text, enumerable: true});
  }
  return parsePackage(pack);
}
