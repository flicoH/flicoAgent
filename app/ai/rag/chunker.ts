import { Chunk, ChunkStrategy, Chunker as IChunker, RagOptions } from './rag.interface';
import { extractDocumentFrontmatter } from './internal/frontmatter';

export interface MarkdownChunkOptions {
  size: number;
  overlap: number;
  prependHeading?: boolean;
  respectCodeBlocks?: boolean;
}

interface LineInfo {
  text: string;
  start: number;
  end: number;
}

interface AtomicBlock {
  start: number;
  end: number;
  kind: 'paragraph' | 'code' | 'table' | 'heading';
}

interface MarkdownSection {
  headingPath: string[];
  heading?: string;
  sectionLevel?: number;
  blocks: AtomicBlock[];
}

const HEADING_PATTERN = /^(#{1,6})\s+(.+?)\s*#*\s*$/;
const FENCE_PATTERN = /^(\s*)(`{3,}|~{3,})/;
const TABLE_ROW_PATTERN = /^\s*\|.*\|\s*$/;

function splitLinesWithOffsets(text: string, fromOffset = 0): LineInfo[] {
  const lines: LineInfo[] = [];
  let cursor = fromOffset;
  while (cursor < text.length) {
    let end = text.indexOf('\n', cursor);
    let nextCursor: number;
    if (end === -1) {
      end = text.length;
      nextCursor = text.length;
    } else {
      nextCursor = end + 1;
      if (end > cursor && text[end - 1] === '\r') {
        end -= 1;
      }
    }
    lines.push({
      text: text.slice(cursor, end),
      start: cursor,
      end,
    });
    cursor = nextCursor;
  }
  return lines;
}

function slicePiece(text: string, start: number, end: number): { text: string; start: number; end: number } | null {
  if (start >= end || start < 0 || end > text.length) return null;
  const raw = text.slice(start, end);
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const leading = raw.length - raw.trimStart().length;
  const exactStart = start + leading;
  return {
    text: trimmed,
    start: exactStart,
    end: exactStart + trimmed.length,
  };
}

function splitOversizedBlock(
  text: string,
  blockStart: number,
  blockEnd: number,
  size: number,
  overlap: number,
): Array<{ text: string; start: number; end: number }> {
  const full = slicePiece(text, blockStart, blockEnd);
  if (!full) return [];
  if (full.text.length <= size) return [full];

  const pieces: Array<{ text: string; start: number; end: number }> = [];
  const step = Math.max(1, size - overlap);
  let pos = full.start;

  while (pos < full.end) {
    let end = Math.min(pos + size, full.end);
    if (end < full.end) {
      // 尽量在换行或中英文句末标点处断开，避免生硬截断单词或句子
      const windowText = text.slice(pos, end);
      const minSplit = Math.floor(size * 0.5);
      let breakAt = -1;
      for (let idx = windowText.length - 1; idx >= minSplit; idx--) {
        const ch = windowText[idx];
        if (ch === '\n' || ch === '。' || ch === '！' || ch === '？' || ch === ';' || ch === '；') {
          breakAt = idx + 1;
          break;
        }
        if ((ch === '.' || ch === '!' || ch === '?') && (idx + 1 >= windowText.length || /\s/.test(windowText[idx + 1]))) {
          breakAt = idx + 1;
          break;
        }
      }
      if (breakAt > 0) {
        end = pos + breakAt;
      }
    }
    const piece = slicePiece(text, pos, end);
    if (piece) {
      pieces.push(piece);
    }
    if (end >= full.end) break;
    const nextPos = Math.max(pos + 1, end - overlap);
    pos = Math.min(nextPos, pos + step);
  }
  return pieces;
}

/**
 * 框架默认纯函数文本切分实现
 *
 * 【约束规范】
 * 通过固定宽度的滑动窗口切分。位置使用 JavaScript 字符串的 UTF-16 下标，end 不包含在窗口内。
 * 切片文本会 trim；元数据中的 start/end 仍指向原始窗口，而不是 trim 后的文本范围。
 */
export function chunk(
  text: string,
  options: { size: number; overlap: number },
  meta?: Record<string, unknown>,
): Chunk[] {
  const chunks: Chunk[] = [];
  if (!text || typeof text !== 'string') {
    return chunks;
  }

  // 限制 overlap 小于 size，确保每次循环至少向前移动一个位置。
  const size = Math.max(1, options.size);
  const overlap = Math.max(0, Math.min(options.overlap, size - 1));
  const step = Math.max(1, size - overlap);

  let start = 0;
  while (start < text.length) {
    const end = Math.min(start + size, text.length);
    const piece = text.slice(start, end).trim();

    if (piece) {
      chunks.push({
        text: piece,
        meta: {
          ...meta,
          start,
          end,
        },
      });
    }

    if (end >= text.length) {
      break;
    }
    start += step;
  }

  return chunks;
}

/**
 * Markdown / 段落结构感知切分器 (chunkMarkdown)
 *
 * 1. 自动跳过文档开头可选 YAML Frontmatter，同时保持所有 [start, end) 偏移与原文严格对齐；
 * 2. 追踪 Markdown 标题层级栈，产出 meta.headingPath / meta.heading / meta.sectionLevel；
 * 3. 将围栏代码块（``` / ~~~）与 Markdown 管道表格作为原子块尽量不从中间截断，且忽略代码块内的 `#`；
 * 4. 在单节内按段落边界贪心打包至 size 上限，并在超长块时优先沿句末/换行切分；
 * 5. prependHeading=false（默认）时切片正文保持原文精确子串，100% 兼容 citations 与精确原文定位。
 */
export function chunkMarkdown(
  text: string,
  options: MarkdownChunkOptions,
  meta?: Record<string, unknown>,
): Chunk[] {
  if (!text || typeof text !== 'string') {
    return [];
  }

  const size = Math.max(1, Math.floor(options.size || 500));
  const overlap = Math.max(0, Math.min(Math.floor(options.overlap ?? 50), size - 1));
  const respectCodeBlocks = options.respectCodeBlocks !== false;
  const prependHeading = options.prependHeading === true;

  const { bodyOffset } = extractDocumentFrontmatter(text);
  const lines = splitLinesWithOffsets(text, bodyOffset);
  if (lines.length === 0) {
    return [];
  }

  const sections: MarkdownSection[] = [];
  const headingStack: Array<{ level: number; title: string }> = [];
  let currentSection: MarkdownSection = { headingPath: [], blocks: [] };

  const pushCurrentSection = () => {
    if (currentSection.blocks.length > 0) {
      sections.push(currentSection);
    }
  };

  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    const trimmed = line.text.trim();

    if (!trimmed) {
      i++;
      continue;
    }

    // 1. 围栏代码块原子块（``` 或 ~~~）
    const fenceMatch = respectCodeBlocks ? FENCE_PATTERN.exec(line.text) : null;
    if (fenceMatch) {
      const fenceChar = fenceMatch[2][0];
      const fenceLen = fenceMatch[2].length;
      const blockStart = line.start;
      let blockEnd = line.end;
      i++;
      while (i < lines.length) {
        blockEnd = lines[i].end;
        const closeMatch = FENCE_PATTERN.exec(lines[i].text);
        if (closeMatch && closeMatch[2][0] === fenceChar && closeMatch[2].length >= fenceLen
          && lines[i].text.slice(closeMatch[0].length).trim() === '') {
          i++;
          break;
        }
        i++;
      }
      currentSection.blocks.push({ start: blockStart, end: blockEnd, kind: 'code' });
      continue;
    }

    // 2. ATX Markdown 标题（开启新节并更新标题栈）
    const headingMatch = HEADING_PATTERN.exec(trimmed);
    if (headingMatch) {
      pushCurrentSection();
      const level = headingMatch[1].length;
      const title = headingMatch[2].trim();
      while (headingStack.length > 0 && headingStack[headingStack.length - 1].level >= level) {
        headingStack.pop();
      }
      headingStack.push({ level, title });
      currentSection = {
        headingPath: headingStack.map(item => item.title),
        heading: title,
        sectionLevel: level,
        blocks: [{ start: line.start, end: line.end, kind: 'heading' }],
      };
      i++;
      continue;
    }

    // 3. Markdown 管道表格原子块
    if (respectCodeBlocks && TABLE_ROW_PATTERN.test(line.text)) {
      const blockStart = line.start;
      let blockEnd = line.end;
      i++;
      while (i < lines.length && TABLE_ROW_PATTERN.test(lines[i].text)) {
        blockEnd = lines[i].end;
        i++;
      }
      currentSection.blocks.push({ start: blockStart, end: blockEnd, kind: 'table' });
      continue;
    }

    // 4. 普通段落（合并到空行、标题、代码块或表格前）
    const blockStart = line.start;
    let blockEnd = line.end;
    i++;
    while (i < lines.length) {
      const next = lines[i];
      const nextTrimmed = next.text.trim();
      if (!nextTrimmed) break;
      if (HEADING_PATTERN.test(nextTrimmed)) break;
      if (respectCodeBlocks && (FENCE_PATTERN.test(next.text) || TABLE_ROW_PATTERN.test(next.text))) break;
      blockEnd = next.end;
      i++;
    }
    currentSection.blocks.push({ start: blockStart, end: blockEnd, kind: 'paragraph' });
  }

  pushCurrentSection();

  const chunks: Chunk[] = [];

  const emitChunk = (
    piece: { text: string; start: number; end: number },
    section: MarkdownSection,
  ) => {
    const headingPrefix = prependHeading && section.headingPath.length > 0
      ? `${section.headingPath.join(' > ')}\n\n`
      : '';
    const finalText = headingPrefix && !piece.text.startsWith('#')
      ? `${headingPrefix}${piece.text}`
      : piece.text;
    chunks.push({
      text: finalText,
      meta: {
        ...meta,
        ...(section.headingPath.length > 0 ? { headingPath: [...section.headingPath] } : {}),
        ...(section.heading ? { heading: section.heading } : {}),
        ...(section.sectionLevel !== undefined ? { sectionLevel: section.sectionLevel } : {}),
        start: piece.start,
        end: piece.end,
      },
    });
  };

  for (const section of sections) {
    let accBlocks: AtomicBlock[] = [];

    const flushAcc = () => {
      if (accBlocks.length === 0) return;
      const start = accBlocks[0].start;
      const end = accBlocks[accBlocks.length - 1].end;
      const piece = slicePiece(text, start, end);
      if (piece) {
        emitChunk(piece, section);
      }
      accBlocks = [];
    };

    for (const block of section.blocks) {
      const blockLen = block.end - block.start;

      if (accBlocks.length === 0) {
        if (blockLen <= size) {
          accBlocks.push(block);
        } else {
          for (const piece of splitOversizedBlock(text, block.start, block.end, size, overlap)) {
            emitChunk(piece, section);
          }
        }
        continue;
      }

      const combinedLen = block.end - accBlocks[0].start;
      if (combinedLen <= size) {
        accBlocks.push(block);
        continue;
      }

      // 刷出当前累积块，并按 overlap 尝试保留同节尾部连续块（跳过单独的 heading 重复）
      const previousBlocks = accBlocks;
      flushAcc();

      if (blockLen > size) {
        for (const piece of splitOversizedBlock(text, block.start, block.end, size, overlap)) {
          emitChunk(piece, section);
        }
        continue;
      }

      if (overlap > 0 && previousBlocks.length > 1) {
        const carry: AtomicBlock[] = [];
        for (let k = previousBlocks.length - 1; k >= 1; k--) {
          const candidateStart = previousBlocks[k].start;
          const carriedSpan = previousBlocks[previousBlocks.length - 1].end - candidateStart;
          if (carriedSpan <= overlap && block.end - candidateStart <= size) {
            carry.unshift(previousBlocks[k]);
          } else {
            break;
          }
        }
        accBlocks = [...carry, block];
      } else {
        accBlocks = [block];
      }
    }

    flushAcc();
  }

  return chunks;
}

/**
 * 依据 RAG 配置决定当前生效的切分器 (Chunker)
 *
 * 【业务可覆盖纪律】
 * 若配置了 `ai.rag.chunker.use`，优先实例化或直接使用业务方注入的实现（同 ai.llm 的 use: 纪律），
 * 否则按 `ai.rag.chunk.strategy` 选择固定滑窗（默认）或 Markdown 结构感知切分。
 */
export function resolveChunker(ragOptions: RagOptions): IChunker {
  if (ragOptions.chunker?.use) {
    const custom = ragOptions.chunker.use;
    if (typeof custom === 'function') {
      // 先按构造器调用；抛错后再按普通工厂函数调用，参数均为完整 RAG 配置。
      try {
        return new (custom as new (opts?: unknown) => IChunker)(ragOptions);
      } catch {
        return (custom as any)(ragOptions);
      }
    }
    return custom;
  }

  const strategy: ChunkStrategy = ragOptions.chunk?.strategy === 'markdown' ? 'markdown' : 'fixed';
  const size = ragOptions.chunk?.size ?? 500;
  const overlap = ragOptions.chunk?.overlap ?? 50;
  const prependHeading = ragOptions.chunk?.prependHeading === true;
  const respectCodeBlocks = ragOptions.chunk?.respectCodeBlocks !== false;

  return {
    chunk: (text: string, meta?: Record<string, unknown>) => {
      if (strategy === 'markdown') {
        const docId = typeof meta?.docId === 'string' ? meta.docId.toLowerCase() : '';
        if (docId.endsWith('.json')) {
          return chunk(text, { size, overlap }, meta);
        }
        return chunkMarkdown(text, { size, overlap, prependHeading, respectCodeBlocks }, meta);
      }
      return chunk(text, { size, overlap }, meta);
    },
  };
}

/**
 * 框架默认文档切分器类实现
 */
export class Chunker implements IChunker {
  chunk(text: string, meta?: Record<string, unknown>): Chunk[] {
    // 供默认注入或简单调用，实际由 RetrieverService 通过 resolveChunker 统一调度
    return chunk(text, { size: 500, overlap: 50 }, meta);
  }
}
