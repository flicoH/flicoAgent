import { createHash } from 'node:crypto';
import type { LlmMessage, LlmUserContent } from '../../contracts';
import { estimateMultimodalTokens } from '../../runtime/internal/multimodal';
import type { MemoryEntry } from '../../store/store.interface';

export const SCOPED_CHECKPOINT_PREFIX = 'agent-scope-';
export const SCOPED_CHECKPOINT_ID_PATTERN = /^agent-scope-[a-f0-9]{64}$/i;

const CJK_CHAR_PATTERN = /[\u3400-\u9fff\uf900-\ufaff\u3000-\u303f\uff00-\uffef]/;
export const MESSAGE_OVERHEAD_TOKENS = 4;

export interface TokenBudgetTrimResult {
  kept: MemoryEntry[];
  dropped: MemoryEntry[];
  estimatedTokens: number;
}

/**
 * 计算按 scope 隔离的持久化检查点存储键
 */
export function computeScopedCheckpointId(scope: string | undefined, threadId: string): string {
  const clean = threadId.trim();
  return scope === undefined
    ? clean
    : SCOPED_CHECKPOINT_PREFIX + createHash('sha256').update(JSON.stringify([scope, clean])).digest('hex');
}

/**
 * 判断字符串是否命中内部作用域检查点键格式（防止无 scope 请求探测租户 hash 键）
 */
export function isScopedCheckpointKey(threadId: string): boolean {
  let decoded = threadId;
  try {
    decoded = decodeURIComponent(threadId);
  } catch {
    // 保留原始文本，避免非法百分号编码抛出 URIError
  }
  const normalized = decoded.replace(/^\{|\}$/g, '').trim();
  return SCOPED_CHECKPOINT_ID_PATTERN.test(normalized);
}

/**
 * 零外部依赖的中英文混合 Token 估算器
 * - CJK / 全角字符按 ~0.8 token/字 估算
 * - 非 CJK 字符按 ~0.25 token/字符 估算
 */
export function estimateTextTokens(text: string): number {
  if (!text || typeof text !== 'string') {
    return 0;
  }
  let cjkCount = 0;
  let otherCount = 0;
  for (const char of text) {
    if (CJK_CHAR_PATTERN.test(char)) {
      cjkCount++;
    } else {
      otherCount++;
    }
  }
  return Math.max(1, Math.ceil(cjkCount * 0.8 + otherCount / 4));
}

export function estimateMessageTokens(message: { role?: string; content?: LlmUserContent | null }): number {
  const content = message?.content;
  if (typeof content === 'string') {
    return MESSAGE_OVERHEAD_TOKENS + estimateTextTokens(content);
  }
  if (Array.isArray(content)) {
    return MESSAGE_OVERHEAD_TOKENS + estimateMultimodalTokens(content, estimateTextTokens);
  }
  return MESSAGE_OVERHEAD_TOKENS;
}

export function estimateMessagesTokens(messages: ReadonlyArray<{ role?: string; content?: LlmUserContent | null }>): number {
  if (!Array.isArray(messages) || messages.length === 0) {
    return 0;
  }
  let total = 0;
  for (const msg of messages) {
    total += estimateMessageTokens(msg);
  }
  return total;
}

/**
 * 按 Token 预算逆序裁剪历史消息，优先保留最新对话并避免孤立 assistant 开头。
 */
export function trimMessagesToTokenBudget(
  messages: MemoryEntry[],
  maxTokens: number,
  options: { minRecentMessages?: number } = {},
): TokenBudgetTrimResult {
  if (!Array.isArray(messages) || messages.length === 0) {
    return { kept: [], dropped: [], estimatedTokens: 0 };
  }
  const budget = Math.max(1, Math.floor(maxTokens));
  const minRecent = Math.max(0, Math.floor(options.minRecentMessages ?? 1));

  let startIndex = messages.length;
  let accTokens = 0;

  for (let i = messages.length - 1; i >= 0; i--) {
    const cost = estimateMessageTokens(messages[i]);
    const keptCount = messages.length - i;
    if (accTokens + cost <= budget) {
      accTokens += cost;
      startIndex = i;
    } else if (keptCount <= minRecent && startIndex === messages.length) {
      // 当预算小于最新单条消息时，若允许保底保留则至少保留最新一条避免上下文完全归零
      accTokens += cost;
      startIndex = i;
      break;
    } else {
      break;
    }
  }

  let kept = messages.slice(startIndex);
  let dropped = messages.slice(0, startIndex);

  // 若裁剪后首条消息为孤立 assistant 且还有后续消息，将孤立 assistant 移出以保持对话以 user 开头
  if (kept.length > 1 && kept[0].role === 'assistant') {
    dropped = [...dropped, kept[0]];
    kept = kept.slice(1);
    accTokens = estimateMessagesTokens(kept);
  }

  return {
    kept,
    dropped,
    estimatedTokens: accTokens,
  };
}

const CONSTRAINT_SIGNAL_PATTERN = /(必须|务必|严禁|禁止|不要|不得|只能|仅限|只返回|只输出|请保持|请用|请以|请使用|以后|始终|格式|约束|要求|偏好|代号|编号|预算|上限|不要包含|切勿|must\b|never\b|always\b|only\b|do not\b|don't\b|forbidden|prohibit|strictly|constraint|prefer|format\b|limit\b|require)/i;
const CONSTRAINT_SECTION_HEADER_PATTERN = /^\[?\s*(约束|偏好|禁止|格式|constraints?|preferences?)/i;
const OTHER_SECTION_HEADER_PATTERN = /^\[?\s*(关键事实|事实|待办|后续|facts?|todo|open)/i;
const BARE_SECTION_HEADER_PATTERN = /^\[?\s*(约束与偏好|约束|偏好|禁止|格式|关键事实|事实|待办事项|待办|后续|constraints?|preferences?|facts?|todo|open)\s*\]?[:：]?$/i;

/**
 * 从即将滑出上下文窗口的早期消息中，确定性地抽取用户的硬性约束、偏好与关键标识符，
 * 不再丢弃早期约束或强制腰斩单条约束长度，确保即使摘要模型失败、返回空值或摘要超长裁剪，核心约束也不会丢失。
 */
export function extractConstraintsFromMessages(
  messages: ReadonlyArray<MemoryEntry>,
  existing: readonly string[] = [],
): string[] {
  const result: string[] = [];
  const seen = new Set<string>();

  const pushUnique = (raw: string) => {
    const cleaned = raw.replace(/\s+/g, ' ').trim();
    if (!cleaned || cleaned.length < 3) return;
    const key = cleaned.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    result.push(cleaned);
  };

  for (const item of existing) {
    if (typeof item === 'string') pushUnique(item);
  }

  for (const msg of messages) {
    if (!msg || msg.role !== 'user' || typeof msg.content !== 'string') continue;
    const segments = msg.content
      .split(/[\n。！？!?；;]+/)
      .map(seg => seg.trim())
      .filter(Boolean);
    for (const seg of segments) {
      if (CONSTRAINT_SIGNAL_PATTERN.test(seg)) {
        pushUnique(seg);
      }
    }
  }

  return result;
}

function splitSummaryUnits(summary: string): {
  rawUnits: string[];
  constraintUnits: string[];
  otherUnits: string[];
} {
  const trimmed = summary.trim();
  if (!trimmed) {
    return { rawUnits: [], constraintUnits: [], otherUnits: [] };
  }
  const rawUnits = trimmed
    .split(/\n+|(?<=[。！？!?；;])\s*/)
    .map(unit => unit.trim())
    .filter(Boolean);

  const constraintUnits: string[] = [];
  const otherUnits: string[] = [];
  let inConstraintSection = false;
  for (const unit of rawUnits) {
    if (CONSTRAINT_SECTION_HEADER_PATTERN.test(unit)) {
      inConstraintSection = true;
      constraintUnits.push(unit);
      continue;
    }
    if (OTHER_SECTION_HEADER_PATTERN.test(unit)) {
      inConstraintSection = false;
      otherUnits.push(unit);
      continue;
    }
    if (inConstraintSection || CONSTRAINT_SIGNAL_PATTERN.test(unit)) {
      constraintUnits.push(unit);
    } else {
      otherUnits.push(unit);
    }
  }

  return { rawUnits, constraintUnits, otherUnits };
}

/**
 * 从摘要文本中提取包含硬性约束的条目（过滤纯小节标题）
 */
export function extractConstraintsFromSummary(summary?: string): string[] {
  if (typeof summary !== 'string' || !summary.trim()) {
    return [];
  }
  const { constraintUnits } = splitSummaryUnits(summary);
  return constraintUnits
    .map(unit => unit.replace(/^-\s*/, '').trim())
    .filter(unit => unit.length >= 3 && !BARE_SECTION_HEADER_PATTERN.test(unit));
}

/**
 * 在精确估算 Token 预算内按自然边界裁剪文本，保证 estimateTextTokens(result) <= maxTokens。
 */
export function fitTextToTokenBudget(text: string, maxTokens: number): string {
  const trimmed = typeof text === 'string' ? text.trim() : '';
  const budget = Math.floor(maxTokens);
  if (!trimmed || budget <= 0) {
    return '';
  }
  if (estimateTextTokens(trimmed) <= budget) {
    return trimmed;
  }

  let lo = 0;
  let hi = trimmed.length;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    const candidate = trimmed.slice(0, mid).trimEnd();
    if (estimateTextTokens(candidate) <= budget) {
      lo = mid;
    } else {
      hi = mid - 1;
    }
  }

  if (lo <= 0) {
    return '';
  }

  const cut = trimmed.slice(0, lo);
  const boundary = Math.max(
    cut.lastIndexOf('\n'),
    cut.lastIndexOf('。'),
    cut.lastIndexOf('；'),
    cut.lastIndexOf('！'),
    cut.lastIndexOf('？'),
    cut.lastIndexOf('. '),
    cut.lastIndexOf('; '),
    cut.lastIndexOf(' '),
  );
  const candidate = boundary >= Math.floor(lo * 0.6)
    ? cut.slice(0, boundary + 1).trim()
    : cut.trim();

  if (candidate && estimateTextTokens(candidate) <= budget) {
    return candidate;
  }
  return cut.trim();
}

/**
 * 按区段与句子/行边界裁剪超长摘要：优先保全包含硬性约束与偏好的行/句，绝不盲目按字符下标腰斩。
 */
export function truncateSummaryPreservingConstraints(summary: string, maxChars: number): string {
  const trimmed = summary.trim();
  if (trimmed.length <= maxChars) {
    return trimmed;
  }
  const budget = Math.max(16, Math.floor(maxChars));
  const { rawUnits, constraintUnits, otherUnits } = splitSummaryUnits(trimmed);

  if (rawUnits.length <= 1) {
    const cut = trimmed.slice(0, budget);
    const boundary = Math.max(
      cut.lastIndexOf('。'),
      cut.lastIndexOf('；'),
      cut.lastIndexOf('！'),
      cut.lastIndexOf('？'),
      cut.lastIndexOf('. '),
      cut.lastIndexOf('; '),
      cut.lastIndexOf(' '),
    );
    return boundary >= Math.floor(budget * 0.5) ? cut.slice(0, boundary + 1).trim() : cut.trim();
  }

  const ordered = [...constraintUnits, ...otherUnits];
  const kept: string[] = [];
  let used = 0;

  for (const unit of ordered) {
    const sepLen = kept.length > 0 ? 1 : 0;
    if (used + sepLen + unit.length <= budget) {
      kept.push(unit);
      used += sepLen + unit.length;
    } else if (kept.length === 0) {
      kept.push(unit.slice(0, budget));
      used = budget;
      break;
    }
  }

  return kept.join('\n');
}

export function buildSummarySystemMessage(
  summary?: string,
  pinnedConstraints?: readonly string[],
): LlmMessage {
  const summaryText = typeof summary === 'string' ? summary.trim() : '';
  const summaryLower = summaryText.toLowerCase();
  const missingConstraints = (pinnedConstraints ?? [])
    .map(c => c.trim())
    .filter(c => c.length > 0 && !summaryLower.includes(c.toLowerCase()));

  const parts: string[] = [];
  if (summaryText) {
    parts.push(`以下是本会话早期对话的压缩摘要（请严格遵守其中已确认的约束、偏好、实体信息与未完成事项）：\n${summaryText}`);
  }
  if (missingConstraints.length > 0) {
    parts.push(
      '以下是早期对话中明确提出且必须严格遵守的用户硬性约束（不可忽略）：\n'
      + missingConstraints.map(item => `- ${item}`).join('\n'),
    );
  }
  return {
    role: 'system',
    content: parts.join('\n\n'),
  };
}

/**
 * 按 Token 上限构造摘要 + 硬性约束系统消息：
 * 1. 若标准消息已在预算内，原样返回；
 * 2. 若超预算，切换紧凑格式并优先保全所有硬性约束（按先后顺序从第一条起优先保留），再填充其余摘要正文；
 * 3. 严格保证返回消息的 estimateMessageTokens(msg) <= maxTokens（预算连单条消息开销都不够时返回 undefined）。
 */
export function fitSummarySystemMessageToTokenBudget(
  summary: string | undefined,
  pinnedConstraints: readonly string[] | undefined,
  maxTokens: number,
): LlmMessage | undefined {
  const summaryText = typeof summary === 'string' ? summary.trim() : '';
  const cleanedPinned: string[] = [];
  const seenPinned = new Set<string>();
  for (const item of pinnedConstraints ?? []) {
    if (typeof item !== 'string') continue;
    const c = item.replace(/\s+/g, ' ').trim();
    if (!c) continue;
    const key = c.toLowerCase();
    if (seenPinned.has(key)) continue;
    seenPinned.add(key);
    cleanedPinned.push(c);
  }

  if (!summaryText && cleanedPinned.length === 0) {
    return undefined;
  }

  const budget = Math.floor(maxTokens);
  if (budget <= MESSAGE_OVERHEAD_TOKENS) {
    return undefined;
  }

  const standard = buildSummarySystemMessage(summaryText, cleanedPinned);
  if (estimateMessageTokens(standard) <= budget) {
    return standard;
  }

  const textBudget = budget - MESSAGE_OVERHEAD_TOKENS;
  const { otherUnits } = splitSummaryUnits(summaryText);
  const summaryConstraints = extractConstraintsFromSummary(summaryText);

  const allConstraints: string[] = [...cleanedPinned];
  const seenConstraints = new Set<string>(cleanedPinned.map(c => c.toLowerCase()));
  for (const unit of summaryConstraints) {
    const lower = unit.toLowerCase();
    if (seenConstraints.has(lower)) continue;
    if (allConstraints.some(existing => existing.toLowerCase().includes(lower) || lower.includes(existing.toLowerCase()))) {
      continue;
    }
    seenConstraints.add(lower);
    allConstraints.push(unit);
  }

  let content = '';
  let allConstraintsIncluded = true;

  if (allConstraints.length > 0) {
    const bulletBlock = `硬性约束：\n${allConstraints.map(item => `- ${item}`).join('\n')}`;
    const compactBlock = `约束：${allConstraints.join('；')}`;
    if (estimateTextTokens(bulletBlock) <= textBudget) {
      content = bulletBlock;
    } else if (estimateTextTokens(compactBlock) <= textBudget) {
      content = compactBlock;
    } else {
      allConstraintsIncluded = false;
      const prefix = '约束：';
      const usePrefix = estimateTextTokens(prefix) < textBudget;
      let acc = usePrefix ? prefix : '';
      let keptCount = 0;

      for (const item of allConstraints) {
        const sep = keptCount > 0 ? '；' : '';
        const next = `${acc}${sep}${item}`;
        if (estimateTextTokens(next) <= textBudget) {
          acc = next;
          keptCount++;
        } else {
          break;
        }
      }

      if (keptCount > 0) {
        content = acc;
      } else {
        const fallbackRaw = usePrefix ? `${prefix}${allConstraints[0]}` : allConstraints[0];
        content = fitTextToTokenBudget(fallbackRaw, textBudget);
      }
    }
  }

  const nonConstraintText = otherUnits
    .filter(unit => !BARE_SECTION_HEADER_PATTERN.test(unit))
    .join('\n')
    .trim();

  if (allConstraintsIncluded && nonConstraintText) {
    const header = content ? `${content}\n摘要：` : '摘要：';
    const fullWithSummary = `${header}${nonConstraintText}`;
    if (estimateTextTokens(fullWithSummary) <= textBudget) {
      content = fullWithSummary;
    } else if (estimateTextTokens(header) < textBudget) {
      const unitsToTry = otherUnits.filter(unit => !BARE_SECTION_HEADER_PATTERN.test(unit));
      let acc = header;
      let addedUnits = 0;
      for (const unit of unitsToTry) {
        const sep = addedUnits > 0 ? '\n' : '';
        const candidate = `${acc}${sep}${unit}`;
        if (estimateTextTokens(candidate) <= textBudget) {
          acc = candidate;
          addedUnits++;
        } else {
          break;
        }
      }
      if (addedUnits > 0) {
        content = acc;
      } else {
        const remainingForSummary = textBudget - estimateTextTokens(header);
        if (remainingForSummary >= 2) {
          const fitted = fitTextToTokenBudget(nonConstraintText, remainingForSummary);
          if (fitted && estimateTextTokens(`${header}${fitted}`) <= textBudget) {
            content = `${header}${fitted}`;
          }
        }
      }
    }
  }

  if (!content && summaryText) {
    content = fitTextToTokenBudget(summaryText, textBudget);
  }
  if (!content) {
    return undefined;
  }
  if (estimateTextTokens(content) > textBudget) {
    content = fitTextToTokenBudget(content, textBudget);
  }
  if (!content) {
    return undefined;
  }

  return {
    role: 'system',
    content,
  };
}

export function buildSummarizationMessages(
  existingSummary: string | undefined,
  messagesToCompress: MemoryEntry[],
  maxSummaryChars: number,
  pinnedConstraints?: readonly string[],
): LlmMessage[] {
  const transcript = messagesToCompress
    .map(entry => `${entry.role === 'user' ? 'User' : 'Assistant'}: ${entry.content}`)
    .join('\n');

  const userParts: string[] = [];
  if (existingSummary && existingSummary.trim()) {
    userParts.push(`【已有历史摘要】\n${existingSummary.trim()}`);
  }
  if (pinnedConstraints?.length) {
    userParts.push(`【必须保留的硬性约束】\n${pinnedConstraints.map(c => `- ${c}`).join('\n')}`);
  }
  userParts.push(`【待压缩的新增早期对话】\n${transcript}`);
  userParts.push(
    `请严格按以下三节输出更新后的精简摘要（总字数不超过 ${maxSummaryChars} 字符），确保约束段排在最前且一条不漏：\n`
    + '[约束与偏好] 用户明确提出的约束条件、格式要求、禁止项与偏好\n'
    + '[关键事实] 已确认的关键事实、编号/实体名称与决策结论\n'
    + '[待办事项] 尚未完成的待办或后续目标\n'
    + '只输出摘要正文，不要添加额外寒暄。',
  );

  return [
    {
      role: 'system',
      content: '你是一个高保真的对话记忆压缩器。你的职责是将早期多轮对话增量合并为紧凑摘要，绝对不能丢失用户的硬性约束、偏好和关键标识符。',
    },
    {
      role: 'user',
      content: userParts.join('\n\n'),
    },
  ];
}

export function buildCompactSummaryMessages(
  oversizedSummary: string,
  maxSummaryChars: number,
): LlmMessage[] {
  return [
    {
      role: 'system',
      content: '你是高保真摘要压缩器。请在不丢失任何用户硬性约束、禁止项、格式要求和关键标识符的前提下，精简给定摘要至字符上限内。',
    },
    {
      role: 'user',
      content: `请将以下摘要进一步精简至不超过 ${maxSummaryChars} 字符，优先完整保留 [约束与偏好] 中的所有硬性约束，仅压缩冗余措辞与次要细节：\n\n${oversizedSummary}`,
    },
  ];
}

export function deriveThreadTitle(userText: string, maxLength = 80): string | undefined {
  if (typeof userText !== 'string') {
    return undefined;
  }
  const normalized = userText.replace(/\s+/g, ' ').trim();
  if (!normalized) {
    return undefined;
  }
  if (normalized.length <= maxLength) {
    return normalized;
  }
  return `${normalized.slice(0, maxLength - 1)}…`;
}
