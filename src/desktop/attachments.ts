import { dirname, join, posix } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Parser, type Handler } from 'htmlparser2';
import mammoth from 'mammoth';
import { getDocument } from 'pdfjs-dist/legacy/build/pdf.mjs';
import { fromBufferPromise } from 'yauzl';
import { attachmentText, bytes, errorText, type StoredAttachment } from '../core/input.js';

const MAX_TEXT_LENGTH = 1_000_000;
const MAX_ARCHIVE_SIZE = 64 * 1024 * 1024;
const MAX_ARCHIVE_ENTRIES = 4_096;
const MAX_SPREADSHEET_ROWS = 100_000;
const MAX_SPREADSHEET_CELLS = 1_000_000;
const TRUNCATION_NOTICE = '\n\n[附件文本过长，已截断]';

class TextOutput {
  private readonly parts: string[] = [];
  private length = 0;
  private tail = '';
  truncated = false;

  append(value: string): void {
    if (this.truncated || !value) return;
    const remaining = MAX_TEXT_LENGTH - this.length;
    if (value.length <= remaining) {
      this.parts.push(value);
      this.length += value.length;
      this.tail = value[value.length - 1];
      return;
    }
    let end = remaining;
    if (end > 0 && /[\uD800-\uDBFF]/.test(value[end - 1]) && /[\uDC00-\uDFFF]/.test(value[end])) end--;
    if (end === 0 && /[\uD800-\uDBFF]/.test(this.tail) && /[\uDC00-\uDFFF]/.test(value[0])) {
      const last = this.parts.length - 1;
      this.parts[last] = this.parts[last].slice(0, -1);
      this.length--;
    }
    this.parts.push(value.slice(0, end));
    this.length += end;
    this.truncated = true;
  }

  text(): string {
    return this.parts.join('') + (this.truncated ? TRUNCATION_NOTICE : '');
  }
}

/** Guard the dense table allocated by read-excel-file for sparse spreadsheets. */
function spreadsheetArea(content: Uint8Array): {area: number; content: Uint8Array} {
  let rootSeen = false;
  let worksheet = false;
  let currentRow = 0;
  let maxRow = 0;
  let maxColumn = 0;
  let currentColumn = 0;
  const additions: Array<{at: number; text: string}> = [];
  const xml = new TextDecoder().decode(content);
  const parser = new Parser({
    onopentag(name, attributes) {
      const element = localName(name);
      if (!rootSeen) {
        rootSeen = true;
        worksheet = element === 'worksheet';
        return;
      }
      if (!worksheet) return;
      if (element === 'row') {
        currentRow = attributes.r ? Number(attributes.r) : currentRow + 1;
        currentColumn = 0;
        if (!Number.isSafeInteger(currentRow) || currentRow < 1 || currentRow > MAX_SPREADSHEET_ROWS) {
          throw new Error(`工作表行数超过 ${MAX_SPREADSHEET_ROWS} 或行号无效`);
        }
        maxRow = Math.max(maxRow, currentRow);
      } else if (element === 'c') {
        const address = attributes.r ? /^([A-Z]+)([0-9]+)$/.exec(attributes.r) : undefined;
        if (attributes.r && !address) throw new Error('工作表单元格地址无效');
        const row = address ? Number(address[2]) : currentRow;
        let column = address ? 0 : currentColumn + 1;
        if (address) for (const character of address[1]) column = column * 26 + character.charCodeAt(0) - 64;
        if (!Number.isSafeInteger(row) || row < 1 || row > MAX_SPREADSHEET_ROWS || !Number.isSafeInteger(column) || column > 16_384) {
          throw new Error('工作表单元格地址超出支持范围');
        }
        maxRow = Math.max(maxRow, row);
        maxColumn = Math.max(maxColumn, column);
        currentColumn = column;
        if (!address) {
          let value = column;
          let letters = '';
          while (value) { value--; letters = String.fromCharCode(65 + value % 26) + letters; value = Math.floor(value / 26); }
          const at = xml[parser.endIndex - 1] === '/' ? parser.endIndex - 1 : parser.endIndex;
          additions.push({at, text: ` r="${letters}${row}"`});
        }
      }
      if (maxRow * Math.max(1, maxColumn) > MAX_SPREADSHEET_CELLS) {
        throw new Error(`工作表展开后的单元格超过 ${MAX_SPREADSHEET_CELLS}`);
      }
    },
  }, {xmlMode: true});
  parser.end(xml);
  const area = worksheet ? maxRow * Math.max(1, maxColumn) : 0;
  if (!additions.length) return {area, content};
  const parts: string[] = [];
  let start = 0;
  for (const {at, text} of additions) {
    parts.push(xml.slice(start, at), text);
    start = at;
  }
  parts.push(xml.slice(start));
  return {area, content: new TextEncoder().encode(parts.join(''))};
}

/** Validate the directory without unpacking or repackaging the original DOCX. */
async function validateDocx(input: Buffer, signal: AbortSignal): Promise<void> {
  const archive = await fromBufferPromise(input, {lazyEntries: true, strictFileNames: true});
  try {
    if (!archive.entryCount) throw new Error('Office 压缩包为空');
    if (archive.entryCount > MAX_ARCHIVE_ENTRIES) throw new Error(`压缩包内的文件超过 ${MAX_ARCHIVE_ENTRIES} 个`);
    let expanded = 0;
    for await (const entry of archive.eachEntry()) {
      signal.throwIfAborted();
      if (entry.isEncrypted()) throw new Error('不支持加密的 Office 附件');
      expanded += entry.uncompressedSize;
      if (expanded > MAX_ARCHIVE_SIZE) throw new Error('附件解压后超过 64 MiB');
    }
  } finally {
    archive.close();
  }
}

/** Count expanded bytes from the streams before passing the entries to downstream readers. */
async function boundedArchive(input: Uint8Array, spreadsheet: boolean, signal: AbortSignal): Promise<Record<string, Uint8Array>> {
  const archive = await fromBufferPromise(Buffer.from(input), {lazyEntries: true, validateEntrySizes: true});
  const files: Record<string, Uint8Array> = Object.create(null);
  let expanded = 0;
  let entries = 0;
  let cells = 0;
  try {
    for await (const entry of archive.eachEntry()) {
      signal.throwIfAborted();
      if (++entries > MAX_ARCHIVE_ENTRIES) throw new Error(`压缩包内的文件超过 ${MAX_ARCHIVE_ENTRIES} 个`);
      if (entry.isEncrypted()) throw new Error('不支持加密的 Office 附件');
      if (entry.fileName.endsWith('/')) continue;
      if (entry.fileName.split('/').includes('..') || entry.fileName.startsWith('/') || entry.fileName.includes('\\')) throw new Error('Office 压缩包路径无效');
      if (!/\.(?:xml|rels)$/i.test(entry.fileName)) continue;
      if (Object.hasOwn(files, entry.fileName)) throw new Error(`压缩包包含重复文件：${entry.fileName}`);
      if (entry.uncompressedSize > MAX_ARCHIVE_SIZE - expanded) throw new Error('附件解压后超过 64 MiB');

      const stream = await archive.openReadStreamPromise(entry);
      const abort = () => stream.destroy();
      signal.addEventListener('abort', abort, {once: true});
      const chunks: Buffer[] = [];
      let size = 0;
      try {
        signal.throwIfAborted();
        for await (const chunk of stream) {
          signal.throwIfAborted();
          const part = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          size += part.length;
          if (size > MAX_ARCHIVE_SIZE - expanded) throw new Error('附件解压后超过 64 MiB');
          chunks.push(part);
        }
      } finally {
        signal.removeEventListener('abort', abort);
        stream.destroy();
      }
      expanded += size;
      let content: Uint8Array = Buffer.concat(chunks, size);
      if (spreadsheet && entry.fileName.toLowerCase().endsWith('.xml')) {
        const parsed = spreadsheetArea(content);
        cells += parsed.area;
        content = parsed.content;
        if (cells > MAX_SPREADSHEET_CELLS) throw new Error(`工作表展开后的单元格总数超过 ${MAX_SPREADSHEET_CELLS}`);
      }
      files[entry.fileName] = content;
    }
    if (entries === 0) throw new Error('Office 压缩包为空');
    signal.throwIfAborted();
    return files;
  } finally {
    archive.close();
  }
}

function localName(name: string): string {
  return name.slice(name.lastIndexOf(':') + 1);
}

function visitXml(input: Uint8Array, handler: Partial<Handler>, signal: AbortSignal, output?: TextOutput): void {
  const parser = new Parser(handler, {xmlMode: true});
  const decoder = new TextDecoder();
  const chunkSize = 64 * 1024;
  for (let offset = 0; offset < input.length && !output?.truncated; offset += chunkSize) {
    signal.throwIfAborted();
    parser.write(decoder.decode(input.subarray(offset, offset + chunkSize), {stream: true}));
  }
  if (!output?.truncated) parser.end(decoder.decode());
}

function relationshipTargets(input: Uint8Array, source: string, type: string, signal: AbortSignal): Map<string, string> {
  const targets = new Map<string, string>();
  visitXml(input, {
    onopentag(name, attributes) {
      if (localName(name) !== 'Relationship' || !attributes.Type?.endsWith(`/${type}`)
        || attributes.TargetMode?.toLowerCase() === 'external') return;
      const {Id, Target} = attributes;
      if (!Id || !Target || /[:\\?#\0]/.test(Target) || Target.startsWith('//')) return;
      const part = Target.startsWith('/') ? posix.normalize(Target.slice(1)) : posix.join(posix.dirname(source), Target);
      if (part !== '..' && !part.startsWith('../')) targets.set(Id, part);
    },
  }, signal);
  return targets;
}

function appendSlide(input: Uint8Array, output: TextOutput, signal: AbortSignal): void {
  const drawingPrefixes = new Set<string>();
  let root = false;
  let inText = false;
  let hasText = false;
  visitXml(input, {
    onopentag(name, attributes) {
      if (!root) {
        if (localName(name) !== 'sld') throw new Error('幻灯片文档结构无效');
        root = true;
      }
      for (const [key, value] of Object.entries(attributes)) {
        if (value !== 'http://schemas.openxmlformats.org/drawingml/2006/main' && value !== 'http://purl.oclc.org/ooxml/drawingml/main') continue;
        if (key === 'xmlns') drawingPrefixes.add('');
        else if (key.startsWith('xmlns:')) drawingPrefixes.add(key.slice(6) + ':');
      }
      if (!drawingPrefixes.has(name.slice(0, name.lastIndexOf(':') + 1))) return;
      if (localName(name) === 't') inText = true;
      if (localName(name) === 'br' && hasText) output.append('\n');
    },
    ontext(text) {
      if (inText && text) {
        output.append(text);
        hasText = true;
      }
    },
    onclosetag(name) {
      if (!drawingPrefixes.has(name.slice(0, name.lastIndexOf(':') + 1))) return;
      if (localName(name) === 't') inText = false;
      if (localName(name) === 'p' && hasText) {
        output.append('\n');
        hasText = false;
      }
    },
  }, signal, output);
  if (!root && !output.truncated) throw new Error('幻灯片文档结构无效');
}

function presentationText(files: Record<string, Uint8Array>, signal: AbortSignal): string {
  const packageRels = files['_rels/.rels'];
  const packageTargets = packageRels && relationshipTargets(packageRels, '', 'officeDocument', signal);
  const part = packageTargets?.values().next().value ?? 'ppt/presentation.xml';
  const presentation = files[part];
  if (!presentation) throw new Error('缺少演示文稿');
  const ids: string[] = [];
  let root = false;
  let depth = 0;
  let inSlideList = false;
  visitXml(presentation, {
    onopentag(name, attributes) {
      const element = localName(name);
      depth++;
      if (depth === 1) {
        if (element !== 'presentation') throw new Error('演示文稿结构无效');
        root = true;
      }
      if (depth === 2) inSlideList = element === 'sldIdLst';
      if (depth === 3 && inSlideList && element === 'sldId') {
        const id = Object.entries(attributes).find(([key]) => key.endsWith(':id'))?.[1];
        if (!id) throw new Error('幻灯片缺少关系 ID');
        ids.push(id);
      }
    },
    onclosetag() { depth--; },
  }, signal);
  if (!root) throw new Error('演示文稿结构无效');
  if (!ids.length) return '';
  const rels = files[posix.join(posix.dirname(part), '_rels', posix.basename(part) + '.rels')];
  if (!rels) throw new Error('缺少演示文稿的幻灯片关系');
  const slideTargets = relationshipTargets(rels, part, 'slide', signal);
  const output = new TextOutput();
  for (const [index, id] of ids.entries()) {
    signal.throwIfAborted();
    const target = slideTargets.get(id);
    if (!target || !files[target]) throw new Error(`缺少第 ${index + 1} 张幻灯片`);
    output.append(`${index === 0 ? '' : '\n\n'}[第 ${index + 1} 张幻灯片]\n`);
    appendSlide(files[target], output, signal);
    if (output.truncated) break;
  }
  return output.text();
}

async function pdfText(input: Uint8Array, signal: AbortSignal): Promise<string> {
  const pdfModule = import.meta.resolve('pdfjs-dist/legacy/build/pdf.mjs');
  const task = getDocument({
    data: input,
    cMapUrl: fileURLToPath(new URL('../../cmaps/', pdfModule)).replaceAll('\\', '/'),
    standardFontDataUrl: fileURLToPath(new URL('../../standard_fonts/', pdfModule)).replaceAll('\\', '/'),
    disableFontFace: true,
    useSystemFonts: false,
    useWorkerFetch: false,
    useWasm: false,
    verbosity: 0,
  });
  const abort = () => { void task.destroy().catch(() => {}); };
  signal.addEventListener('abort', abort, {once: true});
  const output = new TextOutput();
  try {
    signal.throwIfAborted();
    const document = await task.promise;
    for (let number = 1; number <= document.numPages && !output.truncated; number++) {
      signal.throwIfAborted();
      output.append(`${number === 1 ? '' : '\n\n'}[第 ${number} 页]\n`);
      const page = await document.getPage(number);
      const reader = page.streamTextContent().getReader();
      try {
        while (!output.truncated) {
          signal.throwIfAborted();
          const {value, done} = await reader.read();
          if (done) break;
          for (const item of value.items) {
            if ('str' in item) {
              output.append(item.str);
              if (item.hasEOL) output.append('\n');
            }
            if (output.truncated) break;
          }
        }
      } finally {
        await reader.cancel().catch(() => {});
        page.cleanup();
      }
    }
    signal.throwIfAborted();
    return output.text();
  } finally {
    signal.removeEventListener('abort', abort);
    await task.destroy();
  }
}

function appendCell(output: TextOutput, value: string | number | boolean | Date | null): void {
  if (value === null) return;
  const text = value instanceof Date ? value.toISOString() : String(value);
  if (!/[\t\r\n"]/.test(text)) {
    output.append(text);
    return;
  }
  output.append('"');
  output.append(text.slice(0, MAX_TEXT_LENGTH + 1).replaceAll('"', '""'));
  output.append('"');
}

async function spreadsheetText(files: Record<string, Uint8Array>, signal: AbortSignal): Promise<string> {
  // Parse the XML already extracted for validation instead of zipping and unpacking it again.
  const modules = join(dirname(fileURLToPath(import.meta.resolve('read-excel-file/package.json'))), 'modules');
  const [{default: parse}, {default: parseXml}] = await Promise.all([
    import(pathToFileURL(join(modules, 'xlsx', 'parseSpreadsheetContents.js')).href),
    import(pathToFileURL(join(modules, 'xml', 'parseXml.js')).href),
  ]);
  const sheets: Array<{sheet: string; data: Array<Array<string | number | boolean | Date | null>>}> = await parse(undefined, parseXml, files, {trim: false});
  signal.throwIfAborted();
  const output = new TextOutput();
  let firstSheet = true;
  for (const sheet of sheets) {
    output.append(`${firstSheet ? '' : '\n\n'}[工作表：${sheet.sheet}]\n`);
    firstSheet = false;
    for (const row of sheet.data) {
      signal.throwIfAborted();
      for (const [index, cell] of row.entries()) {
        if (index) output.append('\t');
        appendCell(output, cell);
        if (output.truncated) break;
      }
      output.append('\n');
      if (output.truncated) break;
    }
    if (output.truncated) break;
  }
  return output.text();
}

export async function decodeAttachment(file: StoredAttachment, signal: AbortSignal): Promise<string> {
  signal.throwIfAborted();
  const mediaType = file.mediaType.toLowerCase().split(';', 1)[0].trim();
  const extension = /\.([^.]+)$/.exec(file.name)?.[1].toLowerCase();
  const format = extension === 'pdf' || extension === 'docx' || extension === 'xlsx' || extension === 'pptx' ? extension
    : mediaType === 'application/pdf' ? 'pdf'
    : mediaType === 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' ? 'docx'
    : mediaType === 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' ? 'xlsx'
    : mediaType === 'application/vnd.openxmlformats-officedocument.presentationml.presentation' ? 'pptx'
    : undefined;
  try {
    if (format === 'pdf') return await pdfText(bytes(file.data), signal);
    if (format === 'docx') {
      const buffer = Buffer.from(bytes(file.data));
      await validateDocx(buffer, signal);
      const result = await mammoth.extractRawText({buffer});
      signal.throwIfAborted();
      const output = new TextOutput();
      output.append(result.value);
      return output.text();
    }
    if (format === 'xlsx' || format === 'pptx') {
      const files = await boundedArchive(bytes(file.data), format === 'xlsx', signal);
      signal.throwIfAborted();
      if (format === 'pptx') return presentationText(files, signal);
      return await spreadsheetText(files, signal);
    }
    const output = new TextOutput();
    output.append(attachmentText(file));
    return output.text();
  } catch (error) {
    signal.throwIfAborted();
    throw new Error(`无法解析附件 ${file.name}：${errorText(error)}`, {cause: error});
  }
}
