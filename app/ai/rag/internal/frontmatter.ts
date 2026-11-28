const FORBIDDEN_KEYS = new Set([
  '__proto__',
  'constructor',
  'prototype',
  'docId',
  'version',
  'start',
  'end',
  'kind',
  'wiki',
  'relativePath',
  'filePath',
  'root',
  'source',
  'collection',
]);

const FRONTMATTER_PATTERN = /^---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/;
const SAFE_KEY_PATTERN = /^[a-zA-Z_][a-zA-Z0-9_.-]{0,63}$/;

export interface ParsedFrontmatter {
  metadata: Record<string, unknown>;
  bodyOffset: number;
  hasFrontmatter: boolean;
}

function parseScalar(raw: string): string | number | boolean {
  const trimmed = raw.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2)
    || (trimmed.startsWith('\'') && trimmed.endsWith('\'') && trimmed.length >= 2)
  ) {
    const inner = trimmed.slice(1, -1);
    return trimmed.startsWith('"')
      ? inner.replace(/\\(["\\])/g, '$1')
      : inner.replace(/''/g, '\'');
  }
  if (trimmed === 'true') return true;
  if (trimmed === 'false') return false;
  if (/^-?(?:0|[1-9]\d*)(?:\.\d+)?$/.test(trimmed)) {
    const num = Number(trimmed);
    if (Number.isFinite(num)) return num;
  }
  return trimmed;
}

function splitInlineList(raw: string): Array<string | number | boolean> {
  const inner = raw.slice(1, -1).trim();
  if (!inner) return [];
  const items: Array<string | number | boolean> = [];
  let current = '';
  let quote: '"' | '\'' | null = null;
  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i];
    if (quote) {
      if (ch === '\\' && quote === '"' && i + 1 < inner.length) {
        current += ch + inner[++i];
      } else if (ch === quote) {
        quote = null;
        current += ch;
      } else {
        current += ch;
      }
      continue;
    }
    if (ch === '"' || ch === '\'') {
      quote = ch;
      current += ch;
      continue;
    }
    if (ch === ',') {
      if (current.trim()) items.push(parseScalar(current));
      current = '';
      continue;
    }
    current += ch;
  }
  if (current.trim()) items.push(parseScalar(current));
  return items;
}

/**
 * 零依赖解析文档开头的 YAML Frontmatter（`--- ... ---`）。
 * 支持标量（string/number/boolean）、行内列表 `[a, b]` 与多行 `- item` 列表。
 * 自动忽略系统保留字段与原型污染键，返回正文起始 UTF-16 偏移 `bodyOffset`。
 */
export function extractDocumentFrontmatter(text: string): ParsedFrontmatter {
  if (typeof text !== 'string' || !text.startsWith('---')) {
    return { metadata: {}, bodyOffset: 0, hasFrontmatter: false };
  }
  const match = FRONTMATTER_PATTERN.exec(text);
  if (!match) {
    return { metadata: {}, bodyOffset: 0, hasFrontmatter: false };
  }

  const block = match[1];
  const bodyOffset = match[0].length;
  const metadata: Record<string, unknown> = {};
  const lines = block.split(/\r?\n/);

  let activeListKey: string | null = null;
  let activeList: Array<string | number | boolean> = [];

  const flushList = () => {
    if (activeListKey) {
      metadata[activeListKey] = activeList;
      activeListKey = null;
      activeList = [];
    }
  };

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith('#')) {
      continue;
    }

    if (activeListKey && /^\s*-\s+/.test(rawLine)) {
      const itemRaw = rawLine.replace(/^\s*-\s+/, '');
      if (itemRaw.trim()) {
        activeList.push(parseScalar(itemRaw));
      }
      continue;
    }

    flushList();

    const colonIndex = rawLine.indexOf(':');
    if (colonIndex <= 0) {
      continue;
    }
    const key = rawLine.slice(0, colonIndex).trim();
    if (!SAFE_KEY_PATTERN.test(key) || FORBIDDEN_KEYS.has(key)) {
      continue;
    }
    const valueRaw = rawLine.slice(colonIndex + 1).trim();
    if (!valueRaw) {
      activeListKey = key;
      activeList = [];
      continue;
    }
    if (valueRaw.startsWith('[') && valueRaw.endsWith(']')) {
      metadata[key] = splitInlineList(valueRaw);
    } else {
      metadata[key] = parseScalar(valueRaw);
    }
  }

  flushList();

  return {
    metadata,
    bodyOffset,
    hasFrontmatter: true,
  };
}
