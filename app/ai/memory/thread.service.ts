import { Injectable } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { ConfigService } from '../../config/config.service';
import type { LlmMessage, ThreadDetail, ThreadSummary } from '../contracts';
import type { MemoryEntry, ThreadCheckpoint } from '../store/store.interface';
import {
  resolveMemoryMaxContextTokens,
  resolveMemoryMaxTurns,
  resolveMemorySummarizationOptions,
  resolveThreadEnabled,
} from './internal/load-memory-config';
import {
  MESSAGE_OVERHEAD_TOKENS,
  buildSummarizationMessages,
  buildSummarySystemMessage,
  deriveThreadTitle,
  estimateMessageTokens,
  estimateMessagesTokens,
  extractConstraintsFromMessages,
  extractConstraintsFromSummary,
  fitSummarySystemMessageToTokenBudget,
  fitTextToTokenBudget,
  trimMessagesToTokenBudget,
  truncateSummaryPreservingConstraints,
} from './internal/token-budget';

export type MemorySummarizer = (
  messages: LlmMessage[],
  options: { model?: string },
) => Promise<string>;

export interface AppendTurnMetadata {
  publicThreadId?: string;
  scope?: string;
  agent?: string;
  title?: string;
}

/**
 * 会话线程服务 (ThreadService)
 *
 * 【多轮上下文、Token 预算与摘要压缩管理】
 * 1. threadId 维护：支持创建新线程 (createThread) 与安全检查保证 (ensureThread)；
 * 2. 消息构建：从 Checkpoint 提取摘要系统消息与 user/assistant 对话 turns，并按可选 maxContextTokens 预算裁剪；
 * 3. 滑动窗口截断：按 maxTurns（消息条数，非轮数）进行滑动截断（messages.slice(-N)）；
 * 4. 自动摘要压缩：超长会话将较早对话增量压缩为 summary，保留早期约束而不丢上下文；
 * 5. 视图脱敏：提供 toThreadSummary / toThreadDetail 对外安全展示线程元数据与历史。
 */
@Injectable()
export class ThreadService {
  constructor(private readonly config: ConfigService) {}

  /**
   * 当前运行环境是否启用多轮会话上下文保持
   */
  isThreadEnabled(): boolean {
    return resolveThreadEnabled(this.config);
  }

  /**
   * 创建全新的会话线程 ID (UUID)
   */
  createThread(): string {
    return randomUUID();
  }

  /**
   * 确保存在合法的 threadId
   * 有传入则安全返回原值，无传入则自动创建新线程 ID（禁止覆盖已有 ID）
   */
  ensureThread(threadId?: string): string {
    if (typeof threadId === 'string' && threadId.trim().length > 0) {
      return threadId.trim();
    }
    return this.createThread();
  }

  /**
   * 从 ThreadCheckpoint 中提取模型上下文 (LlmMessage[])
   * - 若存在历史摘要 checkpoint.summary 或常驻硬性约束 pinnedConstraints，前置注入为系统摘要消息；
   * - 仅取 user 与 assistant 的 turns，剔除任何中间状态；
   * - 若配置了 maxContextTokens，严格保证最终上下文总估算 Token（含系统摘要/固定约束 + 近期消息）不超过 maxContextTokens，
   *   并在预算紧张时按“硬性约束 > 近期消息 > 非约束摘要背景”的优先级收敛。
   */
  buildContextMessages(
    checkpoint: ThreadCheckpoint | null | undefined,
    options?: { maxContextTokens?: number },
  ): LlmMessage[] {
    if (!checkpoint) {
      return [];
    }

    const summaryText = typeof checkpoint.summary === 'string' ? checkpoint.summary.trim() : '';
    const pinnedConstraints = Array.isArray(checkpoint.pinnedConstraints)
      ? checkpoint.pinnedConstraints.filter((c): c is string => typeof c === 'string' && c.trim().length > 0)
      : [];
    const rawMessages: MemoryEntry[] = Array.isArray(checkpoint.messages)
      ? checkpoint.messages
        .filter(msg => msg && (msg.role === 'user' || msg.role === 'assistant') && typeof msg.content === 'string')
        .map(msg => ({ role: msg.role, content: msg.content }))
      : [];

    if (!summaryText && pinnedConstraints.length === 0 && rawMessages.length === 0) {
      return [];
    }

    const maxContextTokens = options?.maxContextTokens ?? resolveMemoryMaxContextTokens(this.config);
    if (maxContextTokens === undefined) {
      const result: LlmMessage[] = [];
      if (summaryText || pinnedConstraints.length > 0) {
        result.push(buildSummarySystemMessage(summaryText, pinnedConstraints));
      }
      for (const msg of rawMessages) {
        result.push({
          role: msg.role,
          content: msg.content,
        });
      }
      return result;
    }

    const budget = Math.max(1, Math.floor(maxContextTokens));
    if (budget <= MESSAGE_OVERHEAD_TOKENS) {
      return [];
    }

    const hasSummarySource = Boolean(summaryText || pinnedConstraints.length > 0);
    if (hasSummarySource) {
      const fullSummary = buildSummarySystemMessage(summaryText, pinnedConstraints);
      const fullSummaryTokens = estimateMessageTokens(fullSummary);
      if (fullSummaryTokens <= budget) {
        const remaining = budget - fullSummaryTokens;
        const trimmed = remaining > MESSAGE_OVERHEAD_TOKENS && rawMessages.length > 0
          ? trimMessagesToTokenBudget(rawMessages, remaining, { minRecentMessages: 0 })
          : { kept: [] as MemoryEntry[], dropped: rawMessages, estimatedTokens: 0 };
        const augmentedPinned = trimmed.dropped.length > 0
          ? extractConstraintsFromMessages(trimmed.dropped, pinnedConstraints)
          : pinnedConstraints;
        const hasNewDroppedConstraints = augmentedPinned.length > pinnedConstraints.length;
        if (!hasNewDroppedConstraints && (trimmed.kept.length > 0 || rawMessages.length === 0)) {
          return [
            fullSummary,
            ...trimmed.kept.map(msg => ({ role: msg.role, content: msg.content })),
          ];
        }
      }
    } else {
      const trimmed = trimMessagesToTokenBudget(rawMessages, budget, { minRecentMessages: 0 });
      const droppedConstraints = trimmed.dropped.length > 0
        ? extractConstraintsFromMessages(trimmed.dropped)
        : [];
      if (droppedConstraints.length === 0) {
        if (trimmed.kept.length > 0) {
          return trimmed.kept.map(msg => ({ role: msg.role, content: msg.content }));
        }
        const newest = rawMessages[rawMessages.length - 1];
        if (!newest) {
          return [];
        }
        const fitted = fitTextToTokenBudget(newest.content, budget - MESSAGE_OVERHEAD_TOKENS);
        return fitted ? [{ role: newest.role, content: fitted }] : [];
      }
    }

    const summaryConstraints = extractConstraintsFromSummary(summaryText);
    const mergeMandatory = (pinned: readonly string[]): string[] => {
      const merged = [...pinned];
      const seen = new Set(pinned.map(c => c.toLowerCase()));
      for (const sc of summaryConstraints) {
        const lower = sc.toLowerCase();
        if (seen.has(lower)) continue;
        if (merged.some(existing => existing.toLowerCase().includes(lower) || lower.includes(existing.toLowerCase()))) {
          continue;
        }
        seen.add(lower);
        merged.push(sc);
      }
      return merged;
    };

    let effectivePinned = [...pinnedConstraints];
    let selectedMessages: MemoryEntry[] = [];

    for (let pass = 0; pass < 2; pass++) {
      const mandatoryConstraints = mergeMandatory(effectivePinned);
      const constraintsFloor = mandatoryConstraints.length > 0
        ? fitSummarySystemMessageToTokenBudget('', mandatoryConstraints, budget)
        : undefined;
      const constraintsTokens = constraintsFloor ? estimateMessageTokens(constraintsFloor) : 0;
      const remainingForMessages = budget - constraintsTokens;
      const trimmed = remainingForMessages > MESSAGE_OVERHEAD_TOKENS && rawMessages.length > 0
        ? trimMessagesToTokenBudget(rawMessages, remainingForMessages, { minRecentMessages: 0 })
        : { kept: [] as MemoryEntry[], dropped: rawMessages, estimatedTokens: 0 };

      selectedMessages = trimmed.kept;
      const nextPinned = trimmed.dropped.length > 0
        ? extractConstraintsFromMessages(trimmed.dropped, effectivePinned)
        : effectivePinned;
      if (nextPinned.length === effectivePinned.length) {
        break;
      }
      effectivePinned = nextPinned;
    }

    const selectedTokens = estimateMessagesTokens(selectedMessages);
    const summaryBudget = budget - selectedTokens;
    const fittedSummary = (summaryText || effectivePinned.length > 0)
      ? fitSummarySystemMessageToTokenBudget(summaryText, effectivePinned, summaryBudget)
      : undefined;

    const result: LlmMessage[] = [];
    if (fittedSummary) {
      result.push(fittedSummary);
    }
    for (const msg of selectedMessages) {
      result.push({
        role: msg.role,
        content: msg.content,
      });
    }

    if (result.length === 0 && rawMessages.length > 0) {
      const newest = rawMessages[rawMessages.length - 1];
      const fitted = fitTextToTokenBudget(newest.content, budget - MESSAGE_OVERHEAD_TOKENS);
      if (fitted) {
        result.push({ role: newest.role, content: fitted });
      }
    }

    return result;
  }

  /**
   * 滑动窗口截断：截取最近 N 条消息记录 messages.slice(-N)
   */
  truncate(messages: MemoryEntry[], maxTurns?: number): MemoryEntry[] {
    if (!Array.isArray(messages) || messages.length === 0) {
      return [];
    }

    const n = (typeof maxTurns === 'number' && Number.isFinite(maxTurns) && maxTurns > 0)
      ? Math.floor(maxTurns)
      : resolveMemoryMaxTurns(this.config);

    if (messages.length <= n) {
      return [...messages];
    }

    return messages.slice(-n);
  }

  /**
   * 将当前轮的用户提问与最终回答追加到检查点中，同时保留并更新摘要与元数据
   */
  appendTurn(
    checkpoint: ThreadCheckpoint | null | undefined,
    user: string,
    assistant: string,
    fallbackThreadId?: string,
    metadata?: AppendTurnMetadata,
  ): ThreadCheckpoint {
    const threadId = checkpoint?.threadId ?? fallbackThreadId ?? this.createThread();
    const existing = Array.isArray(checkpoint?.messages) ? checkpoint.messages : [];
    const now = Date.now();

    const newMessages: MemoryEntry[] = [
      ...existing,
      { role: 'user', content: user },
      { role: 'assistant', content: assistant },
    ];

    const publicThreadId = checkpoint?.publicThreadId ?? metadata?.publicThreadId;
    const scope = checkpoint?.scope ?? metadata?.scope;
    const agent = metadata?.agent ?? checkpoint?.agent;
    const mergedAgents = Array.from(new Set([
      ...(Array.isArray(checkpoint?.agents) ? checkpoint.agents : []),
      ...(checkpoint?.agent ? [checkpoint.agent] : []),
      ...(agent ? [agent] : []),
    ].filter((name): name is string => typeof name === 'string' && name.trim().length > 0)));
    const title = checkpoint?.title ?? metadata?.title ?? (metadata ? deriveThreadTitle(user) : undefined);
    const createdAt = checkpoint?.createdAt ?? (metadata ? now : undefined);

    return {
      threadId,
      ...(publicThreadId !== undefined ? { publicThreadId } : {}),
      ...(scope !== undefined ? { scope } : {}),
      ...(title !== undefined ? { title } : {}),
      ...(agent !== undefined ? { agent } : {}),
      ...(mergedAgents.length > 1 ? { agents: mergedAgents } : {}),
      messages: newMessages,
      ...(checkpoint?.version !== undefined ? { version: checkpoint.version } : {}),
      ...(checkpoint?.summary !== undefined ? { summary: checkpoint.summary } : {}),
      ...(checkpoint?.pinnedConstraints?.length ? { pinnedConstraints: [...checkpoint.pinnedConstraints] } : {}),
      ...(checkpoint?.summarizedCount !== undefined ? { summarizedCount: checkpoint.summarizedCount } : {}),
      ...(createdAt !== undefined ? { createdAt } : {}),
      updatedAt: now,
    };
  }

  /**
   * 对超长检查点执行自动历史摘要压缩与窗口收敛。
   * - 若未开启 summarization，仅按 maxTurns 截断；
   * - 若开启 summarization 且消息数超过 keepRecentMessages，且触发 maxTurns 或 triggerTokens 阈值，
   *   调用 summarizer 增量合并较早对话为 summary，保留最近 keepRecentMessages 条原文；
   * - 若摘要调用异常或返回空文本，优雅降级为标准 truncate，不破坏主流程。
   */
  async compressCheckpoint(
    checkpoint: ThreadCheckpoint,
    summarizer?: MemorySummarizer,
  ): Promise<ThreadCheckpoint> {
    const maxTurns = resolveMemoryMaxTurns(this.config);
    const summarization = resolveMemorySummarizationOptions(this.config);
    const messages = Array.isArray(checkpoint.messages) ? [...checkpoint.messages] : [];

    const existingPinned = Array.isArray(checkpoint.pinnedConstraints) ? checkpoint.pinnedConstraints : [];
    const estimatedTokens = estimateMessagesTokens(messages)
      + ((checkpoint.summary || existingPinned.length > 0)
        ? estimateMessageTokens(buildSummarySystemMessage(checkpoint.summary, existingPinned))
        : 0);

    const shouldSummarize = summarization.enabled
      && typeof summarizer === 'function'
      && messages.length > summarization.keepRecentMessages
      && (messages.length > maxTurns || estimatedTokens > summarization.triggerTokens);

    if (!shouldSummarize) {
      const truncated = this.truncate(messages, maxTurns);
      const dropped = messages.length > truncated.length
        ? messages.slice(0, messages.length - truncated.length)
        : [];
      const nextPinned = dropped.length > 0
        ? extractConstraintsFromMessages(dropped, existingPinned)
        : existingPinned;
      return {
        ...checkpoint,
        messages: truncated,
        ...(nextPinned.length > 0 ? { pinnedConstraints: nextPinned } : {}),
      };
    }

    let splitAt = messages.length - summarization.keepRecentMessages;
    // 避免在奇数 keepRecentMessages 下把一组 user/assistant 对话从中截断导致近期窗口以孤立 assistant 开头
    if (splitAt > 0 && messages[splitAt]?.role === 'assistant' && messages.length - splitAt > 1) {
      splitAt += 1;
    }
    const toCompress = messages.slice(0, splitAt);
    const keptRecent = messages.slice(splitAt);
    const pinnedAfterCompress = extractConstraintsFromMessages(toCompress, existingPinned);

    const fallbackWithPreservedConstraints = (): ThreadCheckpoint => {
      const truncated = this.truncate(messages, maxTurns);
      const dropped = messages.length > truncated.length
        ? messages.slice(0, messages.length - truncated.length)
        : [];
      const fallbackPinned = extractConstraintsFromMessages(dropped, existingPinned);
      return {
        ...checkpoint,
        messages: truncated,
        ...(fallbackPinned.length > 0 ? { pinnedConstraints: fallbackPinned } : {}),
      };
    };

    try {
      const promptMessages = buildSummarizationMessages(
        checkpoint.summary,
        toCompress,
        summarization.maxSummaryChars,
        pinnedAfterCompress,
      );
      let cleaned = '';
      for (let attempt = 0; attempt < 2; attempt++) {
        const rawSummary = await summarizer(promptMessages, { model: summarization.model });
        cleaned = typeof rawSummary === 'string' ? rawSummary.trim() : '';
        if (cleaned) break;
      }
      if (!cleaned) {
        return fallbackWithPreservedConstraints();
      }

      const boundedSummary = cleaned.length > summarization.maxSummaryChars
        ? truncateSummaryPreservingConstraints(cleaned, summarization.maxSummaryChars)
        : cleaned;

      const truncatedRecent = this.truncate(keptRecent, maxTurns);
      const droppedRecent = keptRecent.length > truncatedRecent.length
        ? keptRecent.slice(0, keptRecent.length - truncatedRecent.length)
        : [];
      const finalPinned = droppedRecent.length > 0
        ? extractConstraintsFromMessages(droppedRecent, pinnedAfterCompress)
        : pinnedAfterCompress;

      return {
        ...checkpoint,
        messages: truncatedRecent,
        summary: boundedSummary,
        ...(finalPinned.length > 0 ? { pinnedConstraints: finalPinned } : {}),
        summarizedCount: (checkpoint.summarizedCount ?? 0) + toCompress.length,
      };
    } catch {
      // 摘要模型调用失败时优雅降级：保留旧摘要并把滑出窗口的硬性约束写入 pinnedConstraints，避免约束丢失
      return fallbackWithPreservedConstraints();
    }
  }

  /**
   * 估算检查点当前上下文（摘要 + 常驻约束 + 近期消息）的 Token 消耗
   */
  estimateCheckpointTokens(checkpoint: ThreadCheckpoint): number {
    const pinned = Array.isArray(checkpoint.pinnedConstraints) ? checkpoint.pinnedConstraints : [];
    const summaryTokens = (checkpoint.summary || pinned.length > 0)
      ? estimateMessageTokens(buildSummarySystemMessage(checkpoint.summary, pinned))
      : 0;
    const msgTokens = Array.isArray(checkpoint.messages)
      ? estimateMessagesTokens(checkpoint.messages)
      : 0;
    return summaryTokens + msgTokens;
  }

  /**
   * 构造对外脱敏的线程摘要视图（绝不暴露内部 scope 或 hash 存储键）
   */
  toThreadSummary(checkpoint: ThreadCheckpoint): ThreadSummary {
    const messages = Array.isArray(checkpoint.messages) ? checkpoint.messages : [];
    const summary = typeof checkpoint.summary === 'string' && checkpoint.summary.trim()
      ? checkpoint.summary.trim()
      : undefined;

    return {
      threadId: checkpoint.publicThreadId ?? checkpoint.threadId,
      ...(checkpoint.title ? { title: checkpoint.title } : {}),
      ...(checkpoint.agent ? { agent: checkpoint.agent } : {}),
      messageCount: messages.length,
      summarizedCount: checkpoint.summarizedCount ?? 0,
      hasSummary: Boolean(summary),
      estimatedTokens: this.estimateCheckpointTokens(checkpoint),
      ...(checkpoint.createdAt !== undefined ? { createdAt: checkpoint.createdAt } : {}),
      updatedAt: checkpoint.updatedAt,
    };
  }

  /**
   * 构造对外脱敏的线程详情视图
   */
  toThreadDetail(checkpoint: ThreadCheckpoint): ThreadDetail {
    const summaryText = typeof checkpoint.summary === 'string' && checkpoint.summary.trim()
      ? checkpoint.summary.trim()
      : undefined;
    const messages = Array.isArray(checkpoint.messages)
      ? checkpoint.messages.map(m => ({ role: m.role, content: m.content }))
      : [];

    return {
      ...this.toThreadSummary(checkpoint),
      ...(summaryText ? { summary: summaryText } : {}),
      messages,
    };
  }
}
