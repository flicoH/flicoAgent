import type {
  LlmContentPart,
  LlmFilePart,
  LlmImageUrlPart,
  LlmTextPart,
  LlmUserContent,
} from '../../contracts';
import {
  detectDocumentFormat,
  parseDocumentBuffer,
} from '../../rag/internal/document-parser';

const MAX_CONTENT_PARTS = 24;
const MAX_BASE64_FILE_BYTES = 10 * 1024 * 1024; // 10 MB
const MAX_PARSED_FILE_CHARS = 12_000;
const ALLOWED_IMAGE_URL_PATTERN = /^(?:https?:\/\/|data:image\/(?:png|jpeg|jpg|gif|webp|bmp|svg\+xml);base64,)/i;
const ALLOWED_FILE_URL_PATTERN = /^https?:\/\//i;

export interface NormalizedMultimodalInput {
  /** 是否包含图片或文件等多模态块 */
  isMultimodal: boolean;
  /** 传给模型的 user 消息 content（纯文本或多模态块数组） */
  content: LlmUserContent;
  /** 用于安全护栏、日志和意图检索的纯文本提取结果 */
  plainText: string;
  /** 写入会话 Checkpoint 的紧凑文本摘要（避免 base64 撑爆历史记忆） */
  checkpointText: string;
}

export function isContentPart(value: unknown): value is LlmContentPart {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return false;
  }
  const type = (value as { type?: unknown }).type;
  return type === 'text' || type === 'image_url' || type === 'file';
}

export function isContentPartArray(value: unknown): value is LlmContentPart[] {
  return Array.isArray(value) && value.length > 0 && value.every(isContentPart);
}

/**
 * 校验并规范化单条 LlmContentPart，拦截非法协议与超大 Base64。
 */
export function validateContentPart(part: unknown): LlmContentPart {
  if (!part || typeof part !== 'object' || Array.isArray(part)) {
    throw new Error('Invalid multimodal content part');
  }
  const record = part as Record<string, unknown>;
  if (record.type === 'text') {
    if (typeof record.text !== 'string') {
      throw new Error('Text content part requires string text');
    }
    return { type: 'text', text: record.text };
  }

  if (record.type === 'image_url') {
    const img = record.image_url as Record<string, unknown> | undefined;
    if (!img || typeof img !== 'object' || typeof img.url !== 'string' || !img.url.trim()) {
      throw new Error('image_url content part requires a non-empty url');
    }
    const url = img.url.trim();
    if (!ALLOWED_IMAGE_URL_PATTERN.test(url)) {
      throw new Error('image_url must use http(s):// or data:image/*;base64,');
    }
    if (url.startsWith('data:') && Buffer.byteLength(url, 'utf8') > MAX_BASE64_FILE_BYTES * 1.4) {
      throw new Error('Inline image data exceeds maximum allowed size');
    }
    const detail = img.detail;
    if (detail !== undefined && detail !== 'auto' && detail !== 'low' && detail !== 'high') {
      throw new Error('image_url.detail must be auto, low, or high');
    }
    const normalized: LlmImageUrlPart = {
      type: 'image_url',
      image_url: {
        url,
        ...(detail ? { detail } : {}),
      },
    };
    return normalized;
  }

  if (record.type === 'file') {
    const file = record.file as Record<string, unknown> | undefined;
    if (!file || typeof file !== 'object') {
      throw new Error('file content part requires file object');
    }
    const mimeType = typeof file.mimeType === 'string' && file.mimeType.trim()
      ? file.mimeType.trim()
      : 'application/octet-stream';
    const filename = typeof file.filename === 'string' && file.filename.trim()
      ? file.filename.trim().slice(0, 255)
      : undefined;
    const data = typeof file.data === 'string' && file.data.trim() ? file.data.trim() : undefined;
    const url = typeof file.url === 'string' && file.url.trim() ? file.url.trim() : undefined;
    const text = typeof file.text === 'string' ? file.text : undefined;

    if (!data && !url && text === undefined) {
      throw new Error('file content part requires at least one of data, url, or text');
    }
    if (url && !ALLOWED_FILE_URL_PATTERN.test(url)) {
      throw new Error('file.url must use http(s)://');
    }
    if (data && Buffer.byteLength(data, 'utf8') > MAX_BASE64_FILE_BYTES * 1.4) {
      throw new Error('file.data exceeds maximum allowed size');
    }
    const normalized: LlmFilePart = {
      type: 'file',
      file: {
        mimeType,
        ...(filename ? { filename } : {}),
        ...(data ? { data } : {}),
        ...(url ? { url } : {}),
        ...(text !== undefined ? { text } : {}),
      },
    };
    return normalized;
  }

  throw new Error(`Unsupported multimodal content part type "${String(record.type)}"`);
}

export function validateUserContent(content: unknown): LlmUserContent {
  if (typeof content === 'string') {
    return content;
  }
  if (!Array.isArray(content) || content.length === 0) {
    throw new Error('Invalid message content');
  }
  if (content.length > MAX_CONTENT_PARTS) {
    throw new Error(`Too many multimodal content parts (max ${MAX_CONTENT_PARTS})`);
  }
  return content.map(part => validateContentPart(part));
}

function guessExtensionFromMime(mimeType: string): string {
  const lower = mimeType.toLowerCase();
  if (lower.includes('pdf')) return 'attachment.pdf';
  if (lower.includes('wordprocessingml')) return 'attachment.docx';
  if (lower.includes('spreadsheetml')) return 'attachment.xlsx';
  if (lower.includes('csv')) return 'attachment.csv';
  if (lower.includes('html')) return 'attachment.html';
  if (lower.includes('markdown')) return 'attachment.md';
  if (lower.includes('json')) return 'attachment.json';
  if (lower.startsWith('text/')) return 'attachment.txt';
  return 'attachment.bin';
}

/**
 * 将含 Base64 文档的 LlmFilePart 尝试解析为文本（复用 E11 内置多格式解析器），使纯文本与多模态模型均可理解附件。
 */
export async function enrichMultimodalContent(content: LlmUserContent): Promise<LlmUserContent> {
  if (typeof content === 'string') {
    return content;
  }
  const enriched: LlmContentPart[] = [];
  for (const part of content) {
    if (part.type !== 'file') {
      enriched.push(part);
      continue;
    }
    if (typeof part.file.text === 'string' && part.file.text.trim()) {
      enriched.push(part);
      continue;
    }
    if (part.file.data) {
      const virtualName = part.file.filename || guessExtensionFromMime(part.file.mimeType);
      const parseCtx = { filename: virtualName, mimeType: part.file.mimeType };
      const format = detectDocumentFormat(parseCtx);
      if (format) {
        try {
          const cleanBase64 = part.file.data.replace(/^data:[^;]+;base64,/i, '');
          const buffer = Buffer.from(cleanBase64, 'base64');
          const parsed = await parseDocumentBuffer(buffer, parseCtx);
          const trimmed = parsed.text.trim().slice(0, MAX_PARSED_FILE_CHARS);
          enriched.push({
            type: 'file',
            file: {
              ...part.file,
              text: trimmed,
            },
          });
          continue;
        } catch {
          // 无法解析时保留原始文件块
        }
      }
    }
    enriched.push(part);
  }
  return enriched;
}

/**
 * 提取用户消息中的纯文本内容（供安全护栏检查、PII 脱敏与检索打分使用）。
 */
export function extractPlainTextFromContent(content: LlmUserContent): string {
  if (typeof content === 'string') {
    return content;
  }
  const chunks: string[] = [];
  for (const part of content) {
    if (part.type === 'text' && part.text) {
      chunks.push(part.text);
    } else if (part.type === 'file' && part.file.text) {
      chunks.push(part.file.text);
    }
  }
  return chunks.join('\n').trim();
}

/**
 * 将多模态内容压缩为适合持久化到会话 Checkpoint 的紧凑文本（保留语义与附件占位，不存 MB 级 Base64）。
 */
export function summarizeContentForCheckpoint(content: LlmUserContent): string {
  if (typeof content === 'string') {
    return content;
  }
  const segments: string[] = [];
  for (const part of content) {
    if (part.type === 'text' && part.text.trim()) {
      segments.push(part.text.trim());
    } else if (part.type === 'image_url') {
      const label = part.image_url.url.startsWith('data:')
        ? '[Image: inline]'
        : `[Image: ${part.image_url.url.slice(0, 120)}]`;
      segments.push(label);
    } else if (part.type === 'file') {
      const name = part.file.filename || part.file.mimeType;
      const snippet = part.file.text ? ` ${part.file.text.slice(0, 240)}` : '';
      segments.push(`[File: ${name}]${snippet}`);
    }
  }
  return segments.join('\n').trim();
}

/**
 * 对多模态内容中的文本块执行转换（例如 PII 脱敏），完整保留图片块不变。
 */
export function mapTextParts(
  content: LlmUserContent,
  mapper: (text: string) => string,
): LlmUserContent {
  if (typeof content === 'string') {
    return mapper(content);
  }
  return content.map((part): LlmContentPart => {
    if (part.type === 'text') {
      return { type: 'text', text: mapper(part.text) };
    }
    if (part.type === 'file' && typeof part.file.text === 'string') {
      return {
        type: 'file',
        file: {
          ...part.file,
          text: mapper(part.file.text),
        },
      };
    }
    return part;
  });
}

/**
 * 从 Agent 运行入参中智能识别多模态输入：
 * - 纯字符串 -> 纯文本
 * - LlmContentPart[] -> 多模态块数组
 * - { text?, content?: LlmContentPart[], attachments?: LlmContentPart[] }（含有效多模态键） -> 多模态块数组
 * - 其他业务 JSON 对象（如 { projKey: 'lab' }）-> 保持既有 JSON 序列化行为 100% 兼容
 */
export async function normalizeAgentInput(input: unknown): Promise<NormalizedMultimodalInput> {
  if (typeof input === 'string') {
    return {
      isMultimodal: false,
      content: input,
      plainText: input,
      checkpointText: input,
    };
  }

  let rawParts: LlmContentPart[] | undefined;

  if (isContentPartArray(input)) {
    rawParts = input.map(validateContentPart);
  } else if (input && typeof input === 'object' && !Array.isArray(input)) {
    const obj = input as Record<string, unknown>;
    const hasContentParts = isContentPartArray(obj.content);
    const hasAttachments = isContentPartArray(obj.attachments);
    if (hasContentParts || hasAttachments) {
      const combined: LlmContentPart[] = [];
      if (typeof obj.text === 'string' && obj.text.trim()) {
        combined.push({ type: 'text', text: obj.text });
      }
      if (hasContentParts) {
        combined.push(...(obj.content as unknown[]).map(validateContentPart));
      }
      if (hasAttachments) {
        combined.push(...(obj.attachments as unknown[]).map(validateContentPart));
      }
      if (combined.length > MAX_CONTENT_PARTS) {
        throw new Error(`Too many multimodal content parts (max ${MAX_CONTENT_PARTS})`);
      }
      rawParts = combined;
    }
  }

  if (rawParts) {
    const enriched = await enrichMultimodalContent(rawParts);
    const hasNonText = Array.isArray(enriched) && enriched.some(p => p.type !== 'text');
    return {
      isMultimodal: hasNonText,
      content: enriched,
      plainText: extractPlainTextFromContent(enriched),
      checkpointText: summarizeContentForCheckpoint(enriched),
    };
  }

  const serialized = JSON.stringify(input) ?? String(input);
  return {
    isMultimodal: false,
    content: serialized,
    plainText: serialized,
    checkpointText: serialized,
  };
}

/**
 * 将 LlmContentPart[] 转换为 LangChain HumanMessage 标准多模态内容块数组
 */
export function toLangChainMultimodalContent(
  content: LlmUserContent,
): string | Array<Record<string, unknown>> {
  if (typeof content === 'string') {
    return content;
  }
  const blocks: Array<Record<string, unknown>> = [];
  for (const part of content) {
    if (part.type === 'text') {
      blocks.push({ type: 'text', text: part.text });
    } else if (part.type === 'image_url') {
      blocks.push({
        type: 'image_url',
        image_url: {
          url: part.image_url.url,
          ...(part.image_url.detail ? { detail: part.image_url.detail } : {}),
        },
      });
    } else if (part.type === 'file') {
      const label = part.file.filename || part.file.mimeType;
      if (part.file.text && part.file.text.trim()) {
        blocks.push({
          type: 'text',
          text: `[Attached File: ${label} (${part.file.mimeType})]\n${part.file.text}`,
        });
      } else if (part.file.url) {
        blocks.push({
          type: 'text',
          text: `[Attached File: ${label} (${part.file.mimeType}) URL: ${part.file.url}]`,
        });
      } else {
        blocks.push({
          type: 'text',
          text: `[Attached Binary File: ${label} (${part.file.mimeType})]`,
        });
      }
    }
  }
  return blocks;
}

/**
 * 估算多模态内容块（文本 + 图片 + 文件）的 Token 消耗
 */
export function estimateMultimodalTokens(
  content: LlmUserContent,
  estimateText: (text: string) => number,
): number {
  if (typeof content === 'string') {
    return estimateText(content);
  }
  let total = 0;
  for (const part of content) {
    if (part.type === 'text') {
      total += estimateText(part.text);
    } else if (part.type === 'image_url') {
      // OpenAI Vision 标准基线估算：low=85, auto/high=255
      total += part.image_url.detail === 'low' ? 85 : 255;
    } else if (part.type === 'file') {
      total += part.file.text ? estimateText(part.file.text) + 16 : 64;
    }
  }
  return total;
}
