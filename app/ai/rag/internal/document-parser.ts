import { extname } from 'node:path';
import { inflateRawSync, inflateSync } from 'node:zlib';
import type {
  DocumentFormat,
  DocumentParseContext,
  DocumentParser,
  DocumentParserFn,
  ParsedDocument,
  RagParsersOptions,
} from '../rag.interface';
import { readZipEntries } from './zip-reader';

export const BUILTIN_DOCUMENT_EXTENSIONS = [
  '.md',
  '.markdown',
  '.txt',
  '.json',
  '.csv',
  '.tsv',
  '.html',
  '.htm',
  '.pdf',
  '.docx',
  '.xlsx',
] as const;

export const BINARY_DOCUMENT_EXTENSIONS = new Set(['.pdf', '.docx', '.xlsx']);

export const DEFAULT_MAX_FILE_SIZE_BYTES = 15 * 1024 * 1024;
const MAX_PDF_STREAM_BYTES = 20 * 1024 * 1024;

const MIME_TO_FORMAT: Record<string, DocumentFormat> = {
  'text/markdown': 'md',
  'text/plain': 'txt',
  'application/json': 'json',
  'text/csv': 'csv',
  'text/tab-separated-values': 'tsv',
  'text/html': 'html',
  'application/pdf': 'pdf',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': 'docx',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': 'xlsx',
};

const EXT_TO_FORMAT: Record<string, DocumentFormat> = {
  '.md': 'md',
  '.markdown': 'md',
  '.txt': 'txt',
  '.json': 'json',
  '.csv': 'csv',
  '.tsv': 'tsv',
  '.html': 'html',
  '.htm': 'html',
  '.pdf': 'pdf',
  '.docx': 'docx',
  '.xlsx': 'xlsx',
};

export function detectDocumentExtension(context: DocumentParseContext): string {
  if (context.extension) {
    const ext = context.extension.trim().toLowerCase();
    return ext.startsWith('.') ? ext : `.${ext}`;
  }
  const source = context.filename || context.docId || '';
  return extname(source).toLowerCase();
}

export function detectDocumentFormat(context: DocumentParseContext, buffer?: Buffer): DocumentFormat {
  const ext = detectDocumentExtension(context);
  if (ext && Object.prototype.hasOwnProperty.call(EXT_TO_FORMAT, ext)) {
    return EXT_TO_FORMAT[ext];
  }
  const mime = (context.mimeType || '').split(';')[0].trim().toLowerCase();
  if (mime && Object.prototype.hasOwnProperty.call(MIME_TO_FORMAT, mime)) {
    return MIME_TO_FORMAT[mime];
  }
  if (buffer && buffer.length >= 5 && buffer.subarray(0, 5).toString('latin1') === '%PDF-') {
    return 'pdf';
  }
  return 'txt';
}

export function isSupportedDocumentExtension(filename: string, parsers?: RagParsersOptions): boolean {
  const lower = filename.toLowerCase();
  if (BUILTIN_DOCUMENT_EXTENSIONS.some(ext => lower.endsWith(ext))) {
    return true;
  }
  if (parsers?.byExtension) {
    return Object.keys(parsers.byExtension).some(ext => {
      const normalized = ext.toLowerCase().startsWith('.') ? ext.toLowerCase() : `.${ext.toLowerCase()}`;
      return lower.endsWith(normalized);
    });
  }
  return false;
}

export function isBinaryDocumentPath(filename: string): boolean {
  const ext = extname(filename).toLowerCase();
  return BINARY_DOCUMENT_EXTENSIONS.has(ext);
}

// ============================================================================
// XML & HTML Helpers
// ============================================================================

function decodeXmlEntities(input: string): string {
  return input
    .replace(/&#x([0-9a-fA-F]+);/g, (_, hex) => {
      const code = Number.parseInt(hex, 16);
      return Number.isFinite(code) ? String.fromCodePoint(code) : '';
    })
    .replace(/&#(\d+);/g, (_, dec) => {
      const code = Number.parseInt(dec, 10);
      return Number.isFinite(code) ? String.fromCodePoint(code) : '';
    })
    .replace(/&nbsp;/g, ' ')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, '\'')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');
}

function escapeMarkdownCell(value: string): string {
  return value.replace(/\r?\n/g, ' ').replace(/\|/g, '\\|').trim();
}

function renderMarkdownTable(rows: string[][]): string {
  const nonEmpty = rows.filter(row => row.some(cell => cell.trim().length > 0));
  if (!nonEmpty.length) return '';
  const colCount = Math.max(...nonEmpty.map(row => row.length));
  if (colCount === 0) return '';
  const pad = (row: string[]) => {
    const out: string[] = [];
    for (let i = 0; i < colCount; i++) {
      out.push(escapeMarkdownCell(row[i] ?? ''));
    }
    return `| ${out.join(' | ')} |`;
  };
  const header = pad(nonEmpty[0]);
  const separator = `| ${Array.from({ length: colCount }, () => '---').join(' | ')} |`;
  const body = nonEmpty.slice(1).map(pad);
  return [header, separator, ...body].join('\n');
}

function parseCoreXmlMetadata(xml: string): Record<string, unknown> {
  const metadata: Record<string, unknown> = {};
  const extract = (tag: string): string | undefined => {
    const pattern = new RegExp(`<(?:[a-zA-Z0-9_-]+:)?${tag}[^>]*>([\\s\\S]*?)<\\/(?:[a-zA-Z0-9_-]+:)?${tag}>`, 'i');
    const match = pattern.exec(xml);
    if (!match) return undefined;
    const text = decodeXmlEntities(match[1]).trim();
    return text || undefined;
  };

  const title = extract('title');
  const creator = extract('creator');
  const subject = extract('subject');
  const keywordsRaw = extract('keywords');
  if (title) metadata.title = title;
  if (creator) metadata.author = creator;
  if (subject) metadata.subject = subject;
  if (keywordsRaw) {
    const keywords = keywordsRaw.split(/[,;，；\n]+/).map(s => s.trim()).filter(Boolean);
    if (keywords.length) metadata.keywords = keywords;
  }
  return metadata;
}

// ============================================================================
// DOCX Parser
// ============================================================================

function detectHeadingLevel(styleVal: string): number | null {
  const normalized = styleVal.trim().toLowerCase();
  if (normalized === 'title') return 1;
  const match = /^(?:heading|标题|toc)\s*([1-6])$/i.exec(normalized) || /^([1-6])$/.exec(normalized);
  if (match) {
    return Number.parseInt(match[1], 10);
  }
  return null;
}

function extractParagraphContent(paragraphXml: string): { text: string; headingLevel: number | null } {
  let headingLevel: number | null = null;
  const styleMatch = /<w:pStyle\b[^>]*w:val="([^"]+)"/i.exec(paragraphXml);
  if (styleMatch) {
    headingLevel = detectHeadingLevel(styleMatch[1]);
  }

  let out = '';
  const tokenPattern = /<w:t(?:\s+[^>]*)?>([\s\S]*?)<\/w:t>|<w:tab\s*\/>|<w:(?:br|cr)(?:\s+[^>]*)?\/>/gi;
  let match: RegExpExecArray | null;
  while ((match = tokenPattern.exec(paragraphXml)) !== null) {
    if (match[1] !== undefined) {
      out += decodeXmlEntities(match[1]);
    } else if (/^<w:tab/i.test(match[0])) {
      out += '\t';
    } else {
      out += '\n';
    }
  }
  return { text: out.trim(), headingLevel };
}

function parseDocxTable(tableXml: string): string {
  const rows: string[][] = [];
  const rowPattern = /<w:tr(?:\s+[^>]*)?>([\s\S]*?)<\/w:tr>/gi;
  let rowMatch: RegExpExecArray | null;
  while ((rowMatch = rowPattern.exec(tableXml)) !== null) {
    const cells: string[] = [];
    const cellPattern = /<w:tc(?:\s+[^>]*)?>([\s\S]*?)<\/w:tc>/gi;
    let cellMatch: RegExpExecArray | null;
    while ((cellMatch = cellPattern.exec(rowMatch[1])) !== null) {
      const paras: string[] = [];
      const pPattern = /<w:p(?:\s+[^>]*)?>([\s\S]*?)<\/w:p>/gi;
      let pMatch: RegExpExecArray | null;
      while ((pMatch = pPattern.exec(cellMatch[1])) !== null) {
        const { text } = extractParagraphContent(pMatch[1]);
        if (text) paras.push(text);
      }
      cells.push(paras.join(' '));
    }
    if (cells.length) rows.push(cells);
  }
  return renderMarkdownTable(rows);
}

export function parseDocxBuffer(buffer: Buffer): ParsedDocument {
  const entries = readZipEntries(buffer);
  const documentEntry = entries.get('word/document.xml');
  if (!documentEntry) {
    throw new Error('Invalid DOCX file: missing word/document.xml');
  }

  const xml = documentEntry.data.toString('utf8');
  const bodyMatch = /<w:body(?:\s+[^>]*)?>([\s\S]*?)<\/w:body>/i.exec(xml);
  const bodyXml = bodyMatch ? bodyMatch[1] : xml;

  // Walk top-level <w:p> and <w:tbl> blocks in document order without duplicating table paragraphs
  const blocks: string[] = [];
  let cursor = 0;
  const openTagPattern = /<w:(p|tbl)(?=[\s/>])/gi;

  while (cursor < bodyXml.length) {
    openTagPattern.lastIndex = cursor;
    const match = openTagPattern.exec(bodyXml);
    if (!match) break;

    const tagName = match[1].toLowerCase();
    const startIdx = match.index;
    const closeToken = `</w:${tagName}>`;
    const openTokenRegex = new RegExp(`<w:${tagName}(?=[\\s/>])`, 'gi');
    const closeTokenRegex = new RegExp(`</w:${tagName}>`, 'gi');

    // Check self-closing tag (e.g., <w:p/>)
    const firstTagEnd = bodyXml.indexOf('>', startIdx);
    if (firstTagEnd < 0) break;
    if (bodyXml[firstTagEnd - 1] === '/') {
      cursor = firstTagEnd + 1;
      continue;
    }

    // Find matching closing tag accounting for nesting
    let depth = 1;
    let searchPos = firstTagEnd + 1;
    let endIdx = -1;
    while (depth > 0 && searchPos < bodyXml.length) {
      openTokenRegex.lastIndex = searchPos;
      closeTokenRegex.lastIndex = searchPos;
      const nextOpen = openTokenRegex.exec(bodyXml);
      const nextClose = closeTokenRegex.exec(bodyXml);
      if (!nextClose) break;
      if (nextOpen && nextOpen.index < nextClose.index) {
        const openEnd = bodyXml.indexOf('>', nextOpen.index);
        if (openEnd >= 0 && bodyXml[openEnd - 1] !== '/') {
          depth++;
        }
        searchPos = openEnd >= 0 ? openEnd + 1 : nextOpen.index + 4;
      } else {
        depth--;
        searchPos = nextClose.index + closeToken.length;
        if (depth === 0) {
          endIdx = searchPos;
        }
      }
    }

    if (endIdx < 0) {
      cursor = firstTagEnd + 1;
      continue;
    }

    const blockXml = bodyXml.slice(startIdx, endIdx);
    if (tagName === 'p') {
      const { text, headingLevel } = extractParagraphContent(blockXml);
      if (text) {
        blocks.push(headingLevel ? `${'#'.repeat(headingLevel)} ${text}` : text);
      }
    } else if (tagName === 'tbl') {
      const tableMd = parseDocxTable(blockXml);
      if (tableMd) {
        blocks.push(tableMd);
      }
    }

    cursor = endIdx;
  }

  const coreEntry = entries.get('docProps/core.xml');
  const metadata: Record<string, unknown> = {
    ...(coreEntry ? parseCoreXmlMetadata(coreEntry.data.toString('utf8')) : {}),
    format: 'docx',
  };

  return {
    text: blocks.join('\n\n').trim(),
    format: 'docx',
    metadata,
  };
}

// ============================================================================
// XLSX Parser
// ============================================================================

function columnLettersToIndex(letters: string): number {
  let col = 0;
  for (let i = 0; i < letters.length; i++) {
    col = col * 26 + (letters.charCodeAt(i) - 64);
  }
  return Math.max(0, col - 1);
}

function parseSharedStrings(xml: string): string[] {
  const strings: string[] = [];
  const siPattern = /<si(?:\s+[^>]*)?>([\s\S]*?)<\/si>/gi;
  let siMatch: RegExpExecArray | null;
  while ((siMatch = siPattern.exec(xml)) !== null) {
    let text = '';
    const tPattern = /<t(?:\s+[^>]*)?>([\s\S]*?)<\/t>/gi;
    let tMatch: RegExpExecArray | null;
    while ((tMatch = tPattern.exec(siMatch[1])) !== null) {
      text += decodeXmlEntities(tMatch[1]);
    }
    strings.push(text);
  }
  return strings;
}

function parseXmlAttributes(attrString: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  const pattern = /([a-zA-Z0-9_:-]+)="([^"]*)"/g;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(attrString)) !== null) {
    attrs[match[1]] = decodeXmlEntities(match[2]);
  }
  return attrs;
}

function parseWorksheetRows(xml: string, sharedStrings: string[]): string[][] {
  const rows: string[][] = [];
  const rowPattern = /<row(?:\s+[^>]*)?>([\s\S]*?)<\/row>/gi;
  let rowMatch: RegExpExecArray | null;

  while ((rowMatch = rowPattern.exec(xml)) !== null) {
    const rowValues: string[] = [];
    const cellPattern = /<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/gi;
    let cellMatch: RegExpExecArray | null;
    let sequentialCol = 0;

    while ((cellMatch = cellPattern.exec(rowMatch[1])) !== null) {
      const attrs = parseXmlAttributes(cellMatch[1] || '');
      const body = cellMatch[2] || '';
      const refMatch = /^([A-Z]+)\d+$/i.exec(attrs.r || '');
      const colIdx = refMatch ? columnLettersToIndex(refMatch[1].toUpperCase()) : sequentialCol;
      sequentialCol = colIdx + 1;

      const cellType = attrs.t || '';
      let value = '';
      if (cellType === 'inlineStr') {
        const tPattern = /<t(?:\s+[^>]*)?>([\s\S]*?)<\/t>/gi;
        let tMatch: RegExpExecArray | null;
        while ((tMatch = tPattern.exec(body)) !== null) {
          value += decodeXmlEntities(tMatch[1]);
        }
      } else {
        const vMatch = /<v(?:\s+[^>]*)?>([\s\S]*?)<\/v>/i.exec(body);
        const rawV = vMatch ? decodeXmlEntities(vMatch[1]) : '';
        if (cellType === 's') {
          const idx = Number.parseInt(rawV, 10);
          value = Number.isInteger(idx) && idx >= 0 && idx < sharedStrings.length ? sharedStrings[idx] : '';
        } else if (cellType === 'b') {
          value = rawV === '1' ? 'TRUE' : rawV === '0' ? 'FALSE' : rawV;
        } else {
          value = rawV;
        }
      }

      while (rowValues.length < colIdx) {
        rowValues.push('');
      }
      rowValues[colIdx] = value;
    }

    if (rowValues.some(cell => cell.trim().length > 0)) {
      rows.push(rowValues);
    }
  }

  return rows;
}

export function parseXlsxBuffer(buffer: Buffer): ParsedDocument {
  const entries = readZipEntries(buffer);
  const sharedEntry = entries.get('xl/sharedStrings.xml');
  const sharedStrings = sharedEntry ? parseSharedStrings(sharedEntry.data.toString('utf8')) : [];

  const relsEntry = entries.get('xl/_rels/workbook.xml.rels');
  const relMap = new Map<string, string>();
  if (relsEntry) {
    const relXml = relsEntry.data.toString('utf8');
    const relPattern = /<Relationship\b([^>]*)\/?>/gi;
    let relMatch: RegExpExecArray | null;
    while ((relMatch = relPattern.exec(relXml)) !== null) {
      const attrs = parseXmlAttributes(relMatch[1]);
      if (attrs.Id && attrs.Target) {
        const target = attrs.Target.replace(/^\/+/, '');
        relMap.set(attrs.Id, target.startsWith('xl/') ? target : `xl/${target}`);
      }
    }
  }

  const sheets: Array<{ name: string; path: string }> = [];
  const workbookEntry = entries.get('xl/workbook.xml');
  if (workbookEntry) {
    const wbXml = workbookEntry.data.toString('utf8');
    const sheetPattern = /<sheet\b([^>]*)\/?>/gi;
    let sheetMatch: RegExpExecArray | null;
    let fallbackIndex = 1;
    while ((sheetMatch = sheetPattern.exec(wbXml)) !== null) {
      const attrs = parseXmlAttributes(sheetMatch[1]);
      const name = attrs.name || `Sheet${fallbackIndex}`;
      const relId = attrs['r:id'] || attrs.id;
      const targetPath = (relId && relMap.get(relId)) || `xl/worksheets/sheet${fallbackIndex}.xml`;
      sheets.push({ name, path: targetPath });
      fallbackIndex++;
    }
  }

  if (!sheets.length) {
    const discovered = [...entries.keys()]
      .filter(k => /^xl\/worksheets\/sheet\d+\.xml$/i.test(k))
      .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
    for (const [idx, path] of discovered.entries()) {
      sheets.push({ name: `Sheet${idx + 1}`, path });
    }
  }

  if (!sheets.length) {
    throw new Error('Invalid XLSX file: no worksheets found');
  }

  const sections: string[] = [];
  const sheetNames: string[] = [];
  for (const sheet of sheets) {
    const entry = entries.get(sheet.path);
    if (!entry) continue;
    const rows = parseWorksheetRows(entry.data.toString('utf8'), sharedStrings);
    if (!rows.length) continue;
    sheetNames.push(sheet.name);
    const table = renderMarkdownTable(rows);
    sections.push(`## ${sheet.name}\n\n${table}`);
  }

  const coreEntry = entries.get('docProps/core.xml');
  const metadata: Record<string, unknown> = {
    ...(coreEntry ? parseCoreXmlMetadata(coreEntry.data.toString('utf8')) : {}),
    format: 'xlsx',
    sheets: sheetNames,
  };

  return {
    text: sections.join('\n\n').trim(),
    format: 'xlsx',
    metadata,
  };
}

// ============================================================================
// PDF Parser (Pure Node.js with FlateDecode + ToUnicode CMap + BT..ET)
// ============================================================================

function decodePdfLiteralString(raw: string): string {
  const bytes: number[] = [];
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (ch === '\\' && i + 1 < raw.length) {
      const next = raw[i + 1];
      if (next === 'n') { bytes.push(0x0a); i++; }
      else if (next === 'r') { bytes.push(0x0d); i++; }
      else if (next === 't') { bytes.push(0x09); i++; }
      else if (next === 'b') { bytes.push(0x08); i++; }
      else if (next === 'f') { bytes.push(0x0c); i++; }
      else if (next === '(' || next === ')' || next === '\\') { bytes.push(next.charCodeAt(0)); i++; }
      else if (next === '\r') {
        i++;
        if (raw[i + 1] === '\n') i++;
      } else if (next === '\n') {
        i++;
      } else if (/[0-7]/.test(next)) {
        let octal = next;
        i++;
        for (let k = 0; k < 2 && i + 1 < raw.length && /[0-7]/.test(raw[i + 1]); k++) {
          octal += raw[++i];
        }
        bytes.push(Number.parseInt(octal, 8) & 0xff);
      } else {
        bytes.push(next.charCodeAt(0));
        i++;
      }
    } else {
      bytes.push(raw.charCodeAt(i) & 0xff);
    }
  }
  const buf = Buffer.from(bytes);
  // UTF-16BE BOM
  if (buf.length >= 2 && buf[0] === 0xfe && buf[1] === 0xff) {
    let out = '';
    for (let i = 2; i + 1 < buf.length; i += 2) {
      out += String.fromCharCode((buf[i] << 8) | buf[i + 1]);
    }
    return out;
  }
  return buf.toString('utf8');
}

function decodeHexToUnicode(hex: string): string {
  const clean = hex.replace(/\s+/g, '');
  if (!clean) return '';
  const padded = clean.length % 2 === 1 ? `${clean}0` : clean;
  if (padded.length >= 4 && padded.toLowerCase().startsWith('feff')) {
    let out = '';
    for (let i = 4; i + 3 < padded.length; i += 4) {
      out += String.fromCharCode(Number.parseInt(padded.slice(i, i + 4), 16));
    }
    return out;
  }
  if (padded.length % 4 === 0 && padded.length >= 4) {
    // Check if UTF-16BE code units look valid (either has high-byte 0x00 ASCII or CJK/Unicode)
    let out = '';
    for (let i = 0; i < padded.length; i += 4) {
      out += String.fromCharCode(Number.parseInt(padded.slice(i, i + 4), 16));
    }
    return out;
  }
  return Buffer.from(padded, 'hex').toString('latin1');
}

function parseToUnicodeCMap(cmapText: string, map: Map<string, string>): void {
  const bfcharPattern = /beginbfchar([\s\S]*?)endbfchar/g;
  let match: RegExpExecArray | null;
  while ((match = bfcharPattern.exec(cmapText)) !== null) {
    const pairPattern = /<([0-9a-fA-F]+)>\s*<([0-9a-fA-F]+)>/g;
    let pair: RegExpExecArray | null;
    while ((pair = pairPattern.exec(match[1])) !== null) {
      map.set(pair[1].toUpperCase(), decodeHexToUnicode(pair[2]));
    }
  }

  const bfrangePattern = /beginbfrange([\s\S]*?)endbfrange/g;
  while ((match = bfrangePattern.exec(cmapText)) !== null) {
    const rangePattern = /<([0-9a-fA-F]+)>\s*<([0-9a-fA-F]+)>\s*(?:<([0-9a-fA-F]+)>|\[([\s\S]*?)\])/g;
    let range: RegExpExecArray | null;
    while ((range = rangePattern.exec(match[1])) !== null) {
      const startHex = range[1];
      const start = Number.parseInt(startHex, 16);
      const end = Number.parseInt(range[2], 16);
      const width = startHex.length;
      if (!Number.isFinite(start) || !Number.isFinite(end) || end < start || end - start > 4096) {
        continue;
      }
      if (range[3]) {
        const dstStart = Number.parseInt(range[3], 16);
        for (let code = start; code <= end; code++) {
          const srcKey = code.toString(16).toUpperCase().padStart(width, '0');
          map.set(srcKey, String.fromCodePoint(dstStart + (code - start)));
        }
      } else if (range[4]) {
        const dsts = [...range[4].matchAll(/<([0-9a-fA-F]+)>/g)].map(m => decodeHexToUnicode(m[1]));
        for (let offset = 0; offset <= end - start && offset < dsts.length; offset++) {
          const srcKey = (start + offset).toString(16).toUpperCase().padStart(width, '0');
          map.set(srcKey, dsts[offset]);
        }
      }
    }
  }
}

function decodePdfHexString(hex: string, cmap: Map<string, string>): string {
  const clean = hex.replace(/\s+/g, '').toUpperCase();
  if (!clean) return '';
  if (cmap.size > 0) {
    // Try 4-hex-char keys (CID / 2-byte) first, then 2-hex-char keys (1-byte)
    for (const keyLen of [4, 2]) {
      if (clean.length % keyLen !== 0) continue;
      let matched = 0;
      let out = '';
      for (let i = 0; i < clean.length; i += keyLen) {
        const token = clean.slice(i, i + keyLen);
        const mapped = cmap.get(token);
        if (mapped !== undefined) {
          out += mapped;
          matched++;
        } else {
          out += decodeHexToUnicode(token);
        }
      }
      if (matched > 0) return out;
    }
  }
  return decodeHexToUnicode(clean);
}

function readBalancedParen(content: string, start: number): { value: string; end: number } {
  let depth = 0;
  let i = start;
  for (; i < content.length; i++) {
    const ch = content[i];
    if (ch === '\\') {
      i++;
      continue;
    }
    if (ch === '(') depth++;
    else if (ch === ')') {
      depth--;
      if (depth === 0) {
        return { value: content.slice(start + 1, i), end: i + 1 };
      }
    }
  }
  return { value: content.slice(start + 1), end: content.length };
}

function extractTextFromPdfContentStream(content: string, cmap: Map<string, string>): string {
  const parts: string[] = [];
  const btPattern = /\bBT\b([\s\S]*?)\bET\b/g;
  let btMatch: RegExpExecArray | null;

  while ((btMatch = btPattern.exec(content)) !== null) {
    const block = btMatch[1];
    let blockText = '';
    const operands: Array<{ type: 'str' | 'hex' | 'array' | 'num'; value: unknown }> = [];

    let i = 0;
    while (i < block.length) {
      const ch = block[i];
      if (/\s/.test(ch)) {
        i++;
        continue;
      }
      if (ch === '%') {
        const nl = block.indexOf('\n', i);
        i = nl < 0 ? block.length : nl + 1;
        continue;
      }
      if (ch === '(') {
        const { value, end } = readBalancedParen(block, i);
        operands.push({ type: 'str', value: decodePdfLiteralString(value) });
        i = end;
        continue;
      }
      if (ch === '<' && block[i + 1] !== '<') {
        const close = block.indexOf('>', i + 1);
        if (close < 0) break;
        operands.push({ type: 'hex', value: decodePdfHexString(block.slice(i + 1, close), cmap) });
        i = close + 1;
        continue;
      }
      if (ch === '[') {
        i++;
        const items: Array<{ type: 'text' | 'num'; value: string | number }> = [];
        while (i < block.length && block[i] !== ']') {
          if (/\s/.test(block[i])) {
            i++;
          } else if (block[i] === '(') {
            const { value, end } = readBalancedParen(block, i);
            items.push({ type: 'text', value: decodePdfLiteralString(value) });
            i = end;
          } else if (block[i] === '<' && block[i + 1] !== '<') {
            const close = block.indexOf('>', i + 1);
            if (close < 0) break;
            items.push({ type: 'text', value: decodePdfHexString(block.slice(i + 1, close), cmap) });
            i = close + 1;
          } else {
            const numMatch = /^[-+]?(?:\d+\.?\d*|\.\d+)/.exec(block.slice(i));
            if (numMatch) {
              items.push({ type: 'num', value: Number(numMatch[0]) });
              i += numMatch[0].length;
            } else {
              i++;
            }
          }
        }
        if (block[i] === ']') i++;
        operands.push({ type: 'array', value: items });
        continue;
      }

      // Numbers or operator tokens
      const tokenMatch = /^[^\s()<>[\]{}/%]+/.exec(block.slice(i));
      if (!tokenMatch) {
        i++;
        continue;
      }
      const token = tokenMatch[0];
      i += token.length;

      if (/^[-+]?(?:\d+\.?\d*|\.\d+)$/.test(token)) {
        operands.push({ type: 'num', value: Number(token) });
        continue;
      }

      if (token === 'Tj' || token === '\'' || token === '"') {
        if (token === '\'' || token === '"') {
          if (blockText && !blockText.endsWith('\n')) blockText += '\n';
        }
        const last = operands[operands.length - 1];
        if (last && (last.type === 'str' || last.type === 'hex')) {
          blockText += String(last.value);
        }
        operands.length = 0;
      } else if (token === 'TJ') {
        const last = operands[operands.length - 1];
        if (last && last.type === 'array') {
          for (const item of last.value as Array<{ type: 'text' | 'num'; value: string | number }>) {
            if (item.type === 'text') {
              blockText += String(item.value);
            } else if (typeof item.value === 'number' && item.value < -150) {
              blockText += ' ';
            }
          }
        }
        operands.length = 0;
      } else if (token === 'T*') {
        if (blockText && !blockText.endsWith('\n')) blockText += '\n';
        operands.length = 0;
      } else if (token === 'Td' || token === 'TD') {
        const ty = operands.length >= 1 && operands[operands.length - 1].type === 'num'
          ? Number(operands[operands.length - 1].value)
          : 0;
        if (blockText) {
          if (Math.abs(ty) > 0.1) {
            if (!blockText.endsWith('\n')) blockText += '\n';
          } else if (!blockText.endsWith(' ') && !blockText.endsWith('\n')) {
            blockText += ' ';
          }
        }
        operands.length = 0;
      } else if (token === 'Tm') {
        if (blockText && !blockText.endsWith('\n')) blockText += '\n';
        operands.length = 0;
      } else {
        operands.length = 0;
      }
    }

    const cleaned = blockText.trim();
    if (cleaned) {
      parts.push(cleaned);
    }
  }

  return parts.join('\n');
}

function extractPdfInfoMetadata(rawLatin1: string): Record<string, unknown> {
  const metadata: Record<string, unknown> = {};
  const fields: Array<[string, string]> = [
    ['Title', 'title'],
    ['Author', 'author'],
    ['Subject', 'subject'],
    ['Keywords', 'keywords'],
  ];

  for (const [pdfKey, metaKey] of fields) {
    const parenRegex = new RegExp(`/${pdfKey}\\s*\\(((?:\\\\.|[^\\\\)])*)\\)`);
    const hexRegex = new RegExp(`/${pdfKey}\\s*<([0-9a-fA-F\\s]+)>`);
    const parenMatch = parenRegex.exec(rawLatin1);
    let value = '';
    if (parenMatch) {
      value = decodePdfLiteralString(parenMatch[1]).trim();
    } else {
      const hexMatch = hexRegex.exec(rawLatin1);
      if (hexMatch) {
        value = decodeHexToUnicode(hexMatch[1]).trim();
      }
    }
    if (!value) continue;
    if (metaKey === 'keywords') {
      const keywords = value.split(/[,;，；\n]+/).map(s => s.trim()).filter(Boolean);
      if (keywords.length) metadata.keywords = keywords;
    } else {
      metadata[metaKey] = value;
    }
  }

  return metadata;
}

export function parsePdfBuffer(buffer: Buffer): ParsedDocument {
  const headerSlice = buffer.subarray(0, Math.min(buffer.length, 1024)).toString('latin1');
  if (!headerSlice.includes('%PDF-')) {
    throw new Error('Invalid PDF file: missing %PDF- header');
  }

  const rawLatin1 = buffer.toString('latin1');
  const metadata: Record<string, unknown> = {
    ...extractPdfInfoMetadata(rawLatin1),
    format: 'pdf',
  };

  // Extract and decompress all candidate streams
  const decodedStreams: string[] = [];
  const cmap = new Map<string, string>();
  const streamToken = Buffer.from('stream');
  const endstreamToken = Buffer.from('endstream');

  let pos = 0;
  while (pos < buffer.length) {
    const streamIdx = buffer.indexOf(streamToken, pos);
    if (streamIdx < 0) break;

    // Verify "stream" is followed by LF or CRLF (not part of "endstream" or another word)
    const prevByte = streamIdx > 0 ? buffer[streamIdx - 1] : 0x20;
    const afterStream = streamIdx + 6;
    let dataStart = -1;
    if (prevByte === 0x20 || prevByte === 0x0a || prevByte === 0x0d || prevByte === 0x3e) {
      if (buffer[afterStream] === 0x0d && buffer[afterStream + 1] === 0x0a) {
        dataStart = afterStream + 2;
      } else if (buffer[afterStream] === 0x0a || buffer[afterStream] === 0x0d) {
        dataStart = afterStream + 1;
      }
    }
    if (dataStart < 0) {
      pos = afterStream;
      continue;
    }

    const endIdx = buffer.indexOf(endstreamToken, dataStart);
    if (endIdx < 0) break;

    const dictStart = Math.max(0, streamIdx - 512);
    const dictStr = buffer.subarray(dictStart, streamIdx).toString('latin1');

    // Skip image/font binary streams
    if (/\/Subtype\s*\/Image\b/i.test(dictStr)) {
      pos = endIdx + 9;
      continue;
    }

    let rawData = buffer.subarray(dataStart, endIdx);
    while (rawData.length > 0 && (rawData[rawData.length - 1] === 0x0a || rawData[rawData.length - 1] === 0x0d)) {
      rawData = rawData.subarray(0, rawData.length - 1);
    }

    let textStream = '';
    const isFlate = /\/Filter\s*(?:\[\s*)?\/(?:FlateDecode|Fl)\b/.test(dictStr);
    const hasOtherFilter = /\/Filter\s*(?:\[\s*)?\/(?:DCTDecode|JPXDecode|JBIG2Decode|CCITTFaxDecode)\b/.test(dictStr);

    if (!hasOtherFilter) {
      if (isFlate) {
        try {
          textStream = inflateSync(rawData, { maxOutputLength: MAX_PDF_STREAM_BYTES }).toString('latin1');
        } catch {
          try {
            textStream = inflateRawSync(rawData, { maxOutputLength: MAX_PDF_STREAM_BYTES }).toString('latin1');
          } catch {
            textStream = '';
          }
        }
      } else {
        textStream = rawData.toString('latin1');
      }
    }

    if (textStream) {
      if (textStream.includes('beginbfchar') || textStream.includes('beginbfrange')) {
        parseToUnicodeCMap(textStream, cmap);
      } else if (textStream.includes('BT') && textStream.includes('ET')) {
        decodedStreams.push(textStream);
      }
    }

    pos = endIdx + 9;
  }

  // Fallback for uncompressed top-level BT..ET blocks outside stream objects
  if (!decodedStreams.length && rawLatin1.includes('BT') && rawLatin1.includes('ET')) {
    decodedStreams.push(rawLatin1);
  }

  const extracted = decodedStreams
    .map(stream => extractTextFromPdfContentStream(stream, cmap))
    .filter(Boolean)
    .join('\n\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();

  return {
    text: extracted,
    format: 'pdf',
    metadata,
  };
}

// ============================================================================
// CSV / TSV & HTML Parsers
// ============================================================================

function parseDelimitedText(text: string, delimiter: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let inQuotes = false;

  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
      continue;
    }
    if (ch === '"' && field.length === 0) {
      inQuotes = true;
    } else if (ch === delimiter) {
      row.push(field.trim());
      field = '';
    } else if (ch === '\r' || ch === '\n') {
      if (ch === '\r' && text[i + 1] === '\n') i++;
      row.push(field.trim());
      if (row.some(cell => cell.length > 0)) {
        rows.push(row);
      }
      row = [];
      field = '';
    } else {
      field += ch;
    }
  }
  row.push(field.trim());
  if (row.some(cell => cell.length > 0)) {
    rows.push(row);
  }
  return rows;
}

export function parseCsvBuffer(buffer: Buffer, format: 'csv' | 'tsv' = 'csv'): ParsedDocument {
  const raw = buffer.toString('utf8').replace(/^\uFEFF/, '');
  const rows = parseDelimitedText(raw, format === 'tsv' ? '\t' : ',');
  const text = renderMarkdownTable(rows);
  return {
    text,
    format,
    metadata: {
      format,
      rows: rows.length,
    },
  };
}

export function parseHtmlBuffer(buffer: Buffer): ParsedDocument {
  const raw = buffer.toString('utf8');
  const metadata: Record<string, unknown> = { format: 'html' };

  const titleMatch = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(raw);
  if (titleMatch) {
    const title = decodeXmlEntities(titleMatch[1]).replace(/\s+/g, ' ').trim();
    if (title) metadata.title = title;
  }
  const kwMatch = /<meta\b[^>]*name=["']keywords["'][^>]*content=["']([^"']+)["'][^>]*>/i.exec(raw)
    || /<meta\b[^>]*content=["']([^"']+)["'][^>]*name=["']keywords["'][^>]*>/i.exec(raw);
  if (kwMatch) {
    const keywords = decodeXmlEntities(kwMatch[1]).split(/[,;，；]+/).map(s => s.trim()).filter(Boolean);
    if (keywords.length) metadata.keywords = keywords;
  }

  const stripped = raw
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, '')
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, '')
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<h([1-6])\b[^>]*>([\s\S]*?)<\/h\1>/gi, (_, level, body) => `\n\n${'#'.repeat(Number(level))} ${body}\n\n`)
    .replace(/<li\b[^>]*>([\s\S]*?)<\/li>/gi, '\n- $1')
    .replace(/<(?:p|div|section|article|tr|br|hr)\b[^>]*\/?>/gi, '\n')
    .replace(/<\/(?:p|div|section|article|tr|table|ul|ol)>/gi, '\n')
    .replace(/<t[dh]\b[^>]*>/gi, ' | ')
    .replace(/<[^>]+>/g, '');

  const text = decodeXmlEntities(stripped)
    .split('\n')
    .map(line => line.replace(/[ \t]+/g, ' ').trim())
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();

  return {
    text,
    format: 'html',
    metadata,
  };
}

// ============================================================================
// Unified Entrypoint with Custom Parser Injection
// ============================================================================

function instantiateCustomParser(use: NonNullable<RagParsersOptions['use']>, options?: RagParsersOptions): DocumentParser {
  if (typeof use === 'function') {
    try {
      const instance = new (use as new (opts?: RagParsersOptions) => DocumentParser)(options);
      if (instance && typeof instance.parse === 'function') return instance;
    } catch {
      // Fallback to factory function
    }
    const produced = (use as (opts?: RagParsersOptions) => DocumentParser)(options);
    if (!produced || typeof produced.parse !== 'function') {
      throw new Error('ai.rag.parsers.use must provide a DocumentParser with parse()');
    }
    return produced;
  }
  if (!use || typeof use.parse !== 'function') {
    throw new Error('ai.rag.parsers.use must provide a DocumentParser with parse()');
  }
  return use;
}

function normalizeCustomResult(result: ParsedDocument | string, fallbackFormat: DocumentFormat): ParsedDocument {
  if (typeof result === 'string') {
    return { text: result, format: fallbackFormat, metadata: { format: fallbackFormat } };
  }
  return {
    text: String(result.text ?? ''),
    format: result.format || fallbackFormat,
    metadata: { format: result.format || fallbackFormat, ...(result.metadata ?? {}) },
  };
}

/**
 * 统一多格式文档解析入口：
 * 1. 校验单文件体积上限；
 * 2. 优先匹配 ai.rag.parsers.byExtension 或 ai.rag.parsers.use 自定义解析器；
 * 3. 回退至内置零依赖解析器（PDF / DOCX / XLSX / CSV / TSV / HTML / MD / TXT / JSON）。
 */
export async function parseDocumentBuffer(
  buffer: Buffer,
  context: DocumentParseContext = {},
  options?: RagParsersOptions,
): Promise<ParsedDocument> {
  if (!Buffer.isBuffer(buffer)) {
    throw new Error('Document payload must be a Buffer');
  }
  const maxBytes = options?.maxFileSizeBytes ?? DEFAULT_MAX_FILE_SIZE_BYTES;
  if (buffer.length > maxBytes) {
    throw new Error(`Document exceeds maximum allowed size (${maxBytes} bytes)`);
  }

  const ext = detectDocumentExtension(context);
  const format = detectDocumentFormat(context, buffer);
  const fullContext: DocumentParseContext = { ...context, extension: ext || undefined };

  // 1. 按扩展名自定义解析器优先
  if (ext && options?.byExtension) {
    const extParser = options.byExtension[ext] ?? options.byExtension[ext.slice(1)];
    if (extParser) {
      const result = typeof extParser === 'function'
        ? await extParser(buffer, fullContext)
        : await extParser.parse(buffer, fullContext);
      return normalizeCustomResult(result, format);
    }
  }

  // 2. 全局自定义解析器
  if (options?.use) {
    const custom = instantiateCustomParser(options.use, options);
    const result = await custom.parse(buffer, fullContext);
    return normalizeCustomResult(result, format);
  }

  // 3. 内置解析器
  switch (format) {
    case 'pdf':
      return parsePdfBuffer(buffer);
    case 'docx':
      return parseDocxBuffer(buffer);
    case 'xlsx':
      return parseXlsxBuffer(buffer);
    case 'csv':
      return parseCsvBuffer(buffer, 'csv');
    case 'tsv':
      return parseCsvBuffer(buffer, 'tsv');
    case 'html':
      return parseHtmlBuffer(buffer);
    case 'md':
    case 'txt':
    case 'json':
    default:
      return {
        text: buffer.toString('utf8'),
        format,
        metadata: {},
      };
  }
}
