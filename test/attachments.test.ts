import assert from 'node:assert/strict';
import test from 'node:test';
import { zipSync, strToU8, type Zippable } from 'fflate';
import { decodeAttachment } from '../src/desktop/attachments.js';
import type { StoredAttachment } from '../src/core/input.js';

const signal = () => new AbortController().signal;

function attachment(name: string, content: string | Uint8Array, mediaType = 'application/octet-stream'): StoredAttachment {
  const data = typeof content === 'string' ? Buffer.from(content) : Buffer.from(content);
  return {id: 'attachment', name, mediaType, size: data.length, data: data.toString('base64')};
}

function zip(files: Record<string, string | Uint8Array>, compress = false): Uint8Array {
  const entries: Zippable = {};
  for (const [name, value] of Object.entries(files)) entries[name] = typeof value === 'string' ? strToU8(value) : value;
  return zipSync(entries, {level: compress ? 6 : 0});
}

function pdfObjects(objects: string[]): Uint8Array {
  let source = '%PDF-1.4\n';
  const offsets = [0];
  for (const [index, object] of objects.entries()) {
    offsets.push(Buffer.byteLength(source));
    source += `${index + 1} 0 obj\n${object}\nendobj\n`;
  }
  const xref = Buffer.byteLength(source);
  source += `xref\n0 ${offsets.length}\n0000000000 65535 f \n`;
  for (const offset of offsets.slice(1)) source += `${String(offset).padStart(10, '0')} 00000 n \n`;
  source += `trailer\n<< /Size ${offsets.length} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(source);
}

function pdf(pages: string[]): Uint8Array {
  const objects: string[] = [];
  const pageReferences = pages.map((_, index) => `${4 + index * 2} 0 R`).join(' ');
  objects.push('<< /Type /Catalog /Pages 2 0 R >>');
  objects.push(`<< /Type /Pages /Kids [${pageReferences}] /Count ${pages.length} >>`);
  objects.push('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>');
  for (const [index, value] of pages.entries()) {
    const stream = `BT /F1 12 Tf 72 720 Td (${value}) Tj ET`;
    objects.push(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents ${5 + index * 2} 0 R >>`);
    objects.push(`<< /Length ${Buffer.byteLength(stream)} >>\nstream\n${stream}\nendstream`);
  }
  return pdfObjects(objects);
}

function chinesePdf(): Uint8Array {
  const stream = 'BT /F1 12 Tf 72 720 Td <4f60597d> Tj ET';
  return pdfObjects([
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> >> /Contents 7 0 R >>',
    '<< /Type /Font /Subtype /Type0 /BaseFont /STSong-Light /Encoding /UniGB-UCS2-H /DescendantFonts [5 0 R] >>',
    '<< /Type /Font /Subtype /CIDFontType0 /BaseFont /STSong-Light /CIDSystemInfo << /Registry (Adobe) /Ordering (GB1) /Supplement 4 >> /FontDescriptor 6 0 R >>',
    '<< /Type /FontDescriptor /FontName /STSong-Light /Flags 4 /FontBBox [0 -200 1000 900] /ItalicAngle 0 /Ascent 880 /Descent -120 /CapHeight 700 /StemV 80 >>',
    `<< /Length ${Buffer.byteLength(stream)} >>\nstream\n${stream}\nendstream`,
  ]);
}

function docx(): Uint8Array {
  return zip({
    '[Content_Types].xml': '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/></Types>',
    '_rels/.rels': '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>',
    'word/document.xml': '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><w:body><w:p><w:r><w:t>你好 Word</w:t></w:r></w:p><w:tbl><w:tr><w:tc><w:p><w:r><w:t>表格内容</w:t></w:r></w:p></w:tc></w:tr></w:tbl><w:p><w:hyperlink r:id="rId2"><w:r><w:t>外部链接</w:t></w:r></w:hyperlink></w:p></w:body></w:document>',
    'word/_rels/document.xml.rels': '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/hyperlink" Target="https://example.invalid/outside" TargetMode="External"/></Relationships>',
  });
}

function xlsx(sheetContent?: string, sharedString = '苹果'): Uint8Array {
  const sheet1 = sheetContent ?? '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>名称</t></is></c><c r="B1" t="inlineStr"><is><t>数值</t></is></c></row><row r="2"><c r="A2" t="s"><v>0</v></c><c r="B2"><f>2+3</f><v>5</v></c></row></sheetData></worksheet>';
  return zip({
    '[Content_Types].xml': '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"/>',
    'xl/workbook.xml': '<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="一月" sheetId="1" r:id="rId1"/><sheet name="二月" sheetId="2" r:id="rId2"/></sheets></workbook>',
    'xl/_rels/workbook.xml.rels': '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet2.xml"/><Relationship Id="rId3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/sharedStrings" Target="sharedStrings.xml"/></Relationships>',
    'xl/sharedStrings.xml': `<sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><si><t>${sharedString}</t></si></sst>`,
    'xl/worksheets/sheet1.xml': sheet1,
    'xl/worksheets/sheet2.xml': '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>第二表</t></is></c></row></sheetData></worksheet>',
  });
}

function pptx(first = '你好 &amp; hello', firstTarget = 'slides/slide9.xml', targetMode = ''): Uint8Array {
  return zip({
    '[Content_Types].xml': '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"/>',
    '_rels/.rels': '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="main" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="ppt/presentation.xml"/></Relationships>',
    'ppt/presentation.xml': '<p:presentation xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:rel="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:p14="http://schemas.microsoft.com/office/powerpoint/2010/main"><p:sldIdLst><p:sldId id="900" rel:id="first"/><p:sldId id="200" rel:id="second"/></p:sldIdLst><p:extLst><p:ext><p14:sectionLst><p14:section><p14:sldIdLst><p14:sldId id="900"/></p14:sldIdLst></p14:section></p14:sectionLst></p:ext></p:extLst></p:presentation>',
    'ppt/_rels/presentation.xml.rels': `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="second" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="/ppt/slides/slide2.xml"/><Relationship Id="first" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="${firstTarget}" ${targetMode}/></Relationships>`,
    'ppt/slides/slide9.xml': `<p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:d="http://schemas.openxmlformats.org/drawingml/2006/main"><p:cSld><p:spTree><p:sp><p:txBody><d:p><d:r><d:t>${first}</d:t></d:r><d:r><d:t> world</d:t></d:r><d:br/><d:r><d:t>next line</d:t></d:r></d:p><d:p><d:r><d:t>paragraph two</d:t></d:r></d:p></p:txBody></p:sp></p:spTree></p:cSld></p:sld>`,
    'ppt/slides/slide2.xml': '<p:sld xmlns:p="http://purl.oclc.org/ooxml/presentationml/main"><p:cSld><p:spTree><p:sp><p:txBody xmlns="http://purl.oclc.org/ooxml/drawingml/main"><p><r><t>Second slide</t></r></p></p:txBody></p:sp></p:spTree></p:cSld></p:sld>',
    'ppt/slides/slide1.xml': '<p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><a:p><a:r><a:t>Unused slide</a:t></a:r></a:p></p:sld>',
  }, true);
}

test('reads core text formats and caps long text with an explicit notice', async () => {
  assert.equal(await decodeAttachment(attachment('data.csv', '名称,数量\n苹果,5'), signal()), '名称,数量\n苹果,5');
  assert.equal(await decodeAttachment(attachment('blob', '{"ok":true}', 'application/json'), signal()), '{"ok":true}');
  const result = await decodeAttachment(attachment('long.txt', '界'.repeat(1_100_000)), signal());
  assert.equal(result.slice(0, 1_000_000), '界'.repeat(1_000_000));
  assert.match(result, /附件文本过长，已截断/);
  assert.equal(await decodeAttachment(attachment('unknown.bin', 'abc'), signal()), 'abc');
});

test('extracts each PDF page and reports corrupt PDFs', async () => {
  const result = await decodeAttachment(attachment('report.PDF', pdf(['First page', 'Second page'])), signal());
  assert.match(result, /\[第 1 页\][\s\S]*First page/);
  assert.match(result, /\[第 2 页\][\s\S]*Second page/);
  assert.match(await decodeAttachment(attachment('chinese.pdf', chinesePdf()), signal()), /你好/);
  await assert.rejects(decodeAttachment(attachment('bad.pdf', 'not a PDF'), signal()), /无法解析附件 bad\.pdf/);
});

test('extracts DOCX paragraphs and tables without resolving links', async () => {
  const originalFetch = globalThis.fetch;
  let fetches = 0;
  globalThis.fetch = async () => { fetches++; throw new Error('unexpected fetch'); };
  try {
    const result = await decodeAttachment(attachment('document', docx(), 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'), signal());
    assert.match(result, /你好 Word/);
    assert.match(result, /表格内容/);
    assert.match(result, /外部链接/);
    assert.equal(fetches, 0);
    const mislabeled = await decodeAttachment(attachment('document.docx', docx(), 'application/pdf'), signal());
    assert.match(mislabeled, /你好 Word/);
  } finally {
    globalThis.fetch = originalFetch;
  }
  await assert.rejects(decodeAttachment(attachment('bad.docx', 'bad zip'), signal()), /无法解析附件 bad\.docx/);
  await assert.rejects(decodeAttachment(attachment('empty.docx', zip({})), signal()), /无法解析附件 empty\.docx/);
});

test('extracts all XLSX sheets with rows, columns and cached formula results', async () => {
  const result = await decodeAttachment(attachment('book.xlsx', xlsx()), signal());
  assert.match(result, /\[工作表：一月\]\n名称\t数值\n苹果\t5/);
  assert.match(result, /\[工作表：二月\]\n第二表/);
  await assert.rejects(decodeAttachment(attachment('bad.xlsx', 'bad zip'), signal()), /无法解析附件 bad\.xlsx/);
});

test('infers XLSX cell coordinates when the optional r attribute is absent', async () => {
  const sheet = '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData><row><c t="inlineStr"><is><t>first</t></is></c><c r="C1"><v>3</v></c><c><v>4</v></c></row><row><c t="inlineStr"><is><t>next</t></is></c></row></sheetData></worksheet>';
  const result = await decodeAttachment(attachment('implicit.xlsx', xlsx(sheet)), signal());
  assert.match(result, /\[工作表：一月\]\nfirst\t\t3\t4\nnext/);
});

test('bounds spreadsheet output when the same large shared string appears repeatedly', async () => {
  const sheet = '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData><row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="s"><v>0</v></c><c r="C1" t="s"><v>0</v></c></row></sheetData></worksheet>';
  const result = await decodeAttachment(attachment('large.xlsx', xlsx(sheet, 'a'.repeat(600_000))), signal());
  assert.ok(result.length < 1_000_100);
  assert.match(result, /附件文本过长，已截断/);
});

test('quotes spreadsheet cells containing tabs and quotes', async () => {
  const sheet = '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>hello&#9;&quot;world&quot;</t></is></c><c r="B1"><v>3</v></c></row></sheetData></worksheet>';
  const result = await decodeAttachment(attachment('quoted.xlsx', xlsx(sheet)), signal());
  assert.match(result, /"hello\t""world"""\t3/);
});

test('extracts PPTX slide text in presentation order by extension and media type', async () => {
  const slides = pptx();
  const expected = '[第 1 张幻灯片]\n你好 & hello world\nnext line\nparagraph two\n\n\n[第 2 张幻灯片]\nSecond slide\n';
  assert.equal(await decodeAttachment(attachment('talk.PPTX', slides), signal()), expected);
  const mediaType = 'application/vnd.openxmlformats-officedocument.presentationml.presentation';
  assert.equal(await decodeAttachment(attachment('talk', slides, mediaType), signal()), expected);
  await assert.rejects(decodeAttachment(attachment('bad.pptx', 'bad zip'), signal()), /无法解析附件 bad\.pptx/);
  await assert.rejects(decodeAttachment(attachment('missing.pptx', pptx('content', 'slides/missing.xml')), signal()), /缺少第 1 张幻灯片/);
  await assert.rejects(decodeAttachment(attachment('external.pptx', pptx('content', 'https://example.invalid/slide.xml', 'TargetMode="External"')), signal()), /缺少第 1 张幻灯片/);
  const clipped = await decodeAttachment(attachment('long.pptx', pptx('界'.repeat(1_010_000))), signal());
  assert.equal(clipped.indexOf('\n\n[附件文本过长，已截断]'), 1_000_000);
});

test('rejects Office archive expansion and sparse spreadsheet grids beyond their bounds', async () => {
  const large = zip({'word/document.xml': new Uint8Array(64 * 1024 * 1024 + 1)}, true);
  await assert.rejects(decodeAttachment(attachment('large.pptx', large), signal()), /解压后超过 64 MiB/);
  await assert.rejects(decodeAttachment(attachment('large.docx', large), signal()), /解压后超过 64 MiB/);
  const many = zip(Object.fromEntries(Array.from({length: 4_097}, (_, index) => [`file-${index}.xml`, ''])));
  await assert.rejects(decodeAttachment(attachment('many.pptx', many), signal()), /压缩包内的文件超过 4096 个/);
  await assert.rejects(decodeAttachment(attachment('many.docx', many), signal()), /压缩包内的文件超过 4096 个/);
  const invalidPath = zip({'../outside.xml': '<document/>'});
  await assert.rejects(decodeAttachment(attachment('path.docx', invalidPath), signal()), /invalid relative path/);

  const sparse = '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData><row r="100000"><c r="XFD100000"><v>1</v></c></row></sheetData></worksheet>';
  await assert.rejects(decodeAttachment(attachment('sparse.xlsx', xlsx(sparse)), signal()), /单元格超过/);

  const falsified = Buffer.from(zip({'word/document.xml': 'x'.repeat(100_000)}, true));
  const centralDirectory = falsified.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]));
  assert.notEqual(centralDirectory, -1);
  falsified.writeUInt32LE(1, centralDirectory + 24);
  await assert.rejects(decodeAttachment(attachment('falsified.docx', falsified), signal()), /无法解析附件 falsified\.docx/);
});

test('honors an aborted signal before decoding', async () => {
  const controller = new AbortController();
  controller.abort(new Error('owner stopped'));
  await assert.rejects(decodeAttachment(attachment('cancelled.txt', 'data'), controller.signal), /owner stopped/);
});

test('honors cancellation while reading an Office archive', async () => {
  const document = zip({'word/document.xml': new Uint8Array(8 * 1024 * 1024)}, true);
  const controller = new AbortController();
  const decoding = decodeAttachment(attachment('cancelled.docx', document), controller.signal);
  setTimeout(() => controller.abort(new Error('owner stopped')), 0);
  await assert.rejects(decoding, /owner stopped/);
});
