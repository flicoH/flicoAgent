import { Inject, Injectable, OnModuleDestroy, Optional } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { ConfigService } from '../../config/config.service';
import type { LlmMessage } from '../contracts';
import { GuardrailService } from '../guardrail/guardrail.service';
import { resolveGuardrailConfig } from '../guardrail/internal/load-guardrail-config';
import { redactText } from '../guardrail/internal/pii-redactor';
import { resolveLongTermMemoryConfig } from './internal/load-memory-config';
import {
  LONG_TERM_MEMORY_STORE,
  type LongTermMemoryConfigSummary,
  type LongTermMemoryStore,
  type LongTermMemoryUpdateResult,
  type ResolvedLongTermMemoryConfig,
  type UserMemoryCategory,
  type UserMemoryFact,
  type UserProfileRecord,
  type UserProfileSummary,
} from './long-term-memory.interface';
import {
  computeUserProfileKey,
  resolveLongTermMemoryStoreDriverName,
} from './long-term-memory.store';

export type LongTermFactExtractor = (
  messages: LlmMessage[],
  options: { model?: string; signal?: AbortSignal },
) => Promise<string>;

export interface ExtractedFactCandidate {
  category: UserMemoryCategory;
  content: string;
  confidence?: number;
}

const VALID_CATEGORIES = new Set<UserMemoryCategory>([
  'preference',
  'profile',
  'constraint',
  'fact',
  'goal',
]);

const HEURISTIC_RULES: Array<{
  category: UserMemoryCategory;
  pattern: RegExp;
  confidence: number;
}> = [
  {
    category: 'preference',
    pattern: /(?:我喜欢|我偏好|请优先|优先使用|以后请用|回答请用|i prefer|prefer to|always use|please respond in|please answer in)\s*([^。！？\n;；]{2,120})/gi,
    confidence: 0.85,
  },
  {
    category: 'constraint',
    pattern: /(?:不要使用|请勿|禁止|切记不要|never use|do not use|avoid using|must not)\s*([^。！？\n;；]{2,120})/gi,
    confidence: 0.88,
  },
  {
    category: 'profile',
    pattern: /(?:我是|我叫|我的角色是|我负责|我在.+工作|my name is|i am a|i work as|my role is)\s*([^。！？\n;；]{2,100})/gi,
    confidence: 0.82,
  },
  {
    category: 'goal',
    pattern: /(?:我的目标是|我正在做|长期目标|my goal is|i am working on|working on)\s*([^。！？\n;；]{2,120})/gi,
    confidence: 0.8,
  },
  {
    category: 'fact',
    pattern: /(?:记住|请记住|remember that|keep in mind that|note that)\s*[:：]?\s*([^。！？\n;；]{2,140})/gi,
    confidence: 0.9,
  },
];

function extractKeywords(text: string): string[] {
  const lowered = text.toLowerCase();
  const tokens = new Set<string>();
  // 英文/数字词元
  for (const match of lowered.matchAll(/[a-z0-9_-]{2,}/g)) {
    tokens.add(match[0]);
  }
  // 中文 2-gram 切词（零依赖支持中文检索匹配）
  const cjkRuns = lowered.match(/[\u4e00-\u9fff]{2,}/g) ?? [];
  for (const run of cjkRuns) {
    tokens.add(run);
    for (let i = 0; i < run.length - 1; i++) {
      tokens.add(run.slice(i, i + 2));
    }
  }
  return [...tokens].slice(0, 40);
}

function normalizeFactContent(text: string): string {
  return text.replace(/\s+/g, ' ').trim().slice(0, 300);
}

function jaccardSimilarity(a: readonly string[], b: readonly string[]): number {
  if (!a.length || !b.length) return 0;
  const setA = new Set(a);
  const setB = new Set(b);
  let intersect = 0;
  for (const token of setA) {
    if (setB.has(token)) intersect++;
  }
  const union = setA.size + setB.size - intersect;
  return union === 0 ? 0 : intersect / union;
}

export function extractFactsHeuristically(userText: string): ExtractedFactCandidate[] {
  if (!userText || typeof userText !== 'string') {
    return [];
  }
  const results: ExtractedFactCandidate[] = [];
  const seen = new Set<string>();

  for (const rule of HEURISTIC_RULES) {
    rule.pattern.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = rule.pattern.exec(userText)) !== null) {
      const full = normalizeFactContent(match[0]);
      if (full.length < 4) continue;
      const key = `${rule.category}:${full.toLowerCase()}`;
      if (seen.has(key)) continue;
      seen.add(key);
      results.push({
        category: rule.category,
        content: full,
        confidence: rule.confidence,
      });
    }
  }
  return results.slice(0, 8);
}

function parseLlmExtractedFacts(rawText: string): ExtractedFactCandidate[] {
  const trimmed = rawText.trim();
  const tryParse = (candidate: string): unknown => {
    try {
      return JSON.parse(candidate);
    } catch {
      return undefined;
    }
  };
  let parsed = tryParse(trimmed);
  if (!parsed) {
    const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)\s*```/i);
    if (fenced?.[1]) parsed = tryParse(fenced[1].trim());
  }
  if (!parsed) {
    const start = trimmed.indexOf('{');
    const end = trimmed.lastIndexOf('}');
    if (start !== -1 && end > start) parsed = tryParse(trimmed.slice(start, end + 1));
  }
  if (!parsed) {
    const start = trimmed.indexOf('[');
    const end = trimmed.lastIndexOf(']');
    if (start !== -1 && end > start) parsed = tryParse(trimmed.slice(start, end + 1));
  }

  const list = Array.isArray(parsed)
    ? parsed
    : (parsed && typeof parsed === 'object' && Array.isArray((parsed as { facts?: unknown }).facts)
      ? (parsed as { facts: unknown[] }).facts
      : []);

  const facts: ExtractedFactCandidate[] = [];
  for (const item of list) {
    if (!item || typeof item !== 'object') continue;
    const record = item as Record<string, unknown>;
    const rawCategory = typeof record.category === 'string' ? record.category.trim().toLowerCase() : 'fact';
    const category: UserMemoryCategory = VALID_CATEGORIES.has(rawCategory as UserMemoryCategory)
      ? (rawCategory as UserMemoryCategory)
      : 'fact';
    const content = typeof record.content === 'string' ? normalizeFactContent(record.content) : '';
    if (content.length < 3) continue;
    const confidence = typeof record.confidence === 'number' && Number.isFinite(record.confidence)
      ? Math.min(1, Math.max(0.1, record.confidence))
      : 0.8;
    facts.push({ category, content, confidence });
  }
  return facts.slice(0, 8);
}

function buildExtractionPrompt(
  userText: string,
  assistantOutput: string,
  existingFacts: readonly UserMemoryFact[],
): LlmMessage[] {
  const existingSummary = existingFacts.length
    ? existingFacts.slice(0, 20).map(f => `- [${f.category}] ${f.content}`).join('\n')
    : '(none)';

  return [
    {
      role: 'system',
      content: [
        'You extract durable, reusable user profile facts & preferences across sessions.',
        'Ignore transient one-off questions. Only extract stable user preferences, constraints, profile attributes, or long-term goals.',
        'Return ONLY valid JSON: {"facts":[{"category":"preference|profile|constraint|fact|goal","content":"...","confidence":0.9}]}',
        'If there are no durable facts to remember, return {"facts":[]}.',
      ].join('\n'),
    },
    {
      role: 'user',
      content: [
        `[Existing User Memory]\n${existingSummary}`,
        `[Current User Message]\n${userText.slice(0, 2000)}`,
        `[Assistant Response]\n${assistantOutput.slice(0, 1000)}`,
      ].join('\n\n'),
    },
  ];
}

const STORE_PROFILE_LOCKS = new WeakMap<LongTermMemoryStore, Map<string, Promise<unknown>>>();

function serializeStoreProfile<T>(
  store: LongTermMemoryStore,
  key: string,
  fn: () => Promise<T>,
): Promise<T> {
  let map = STORE_PROFILE_LOCKS.get(store);
  if (!map) {
    map = new Map<string, Promise<unknown>>();
    STORE_PROFILE_LOCKS.set(store, map);
  }
  const prev = map.get(key) ?? Promise.resolve();
  const next = prev.then(fn);
  const tracked = next.catch(() => undefined).finally(() => {
    if (map!.get(key) === tracked) {
      map!.delete(key);
    }
  });
  map.set(key, tracked);
  return next;
}

/**
 * 跨会话长期记忆服务 (LongTermMemoryService · User Profile)
 *
 * 按 (scope, userId) 严格隔离，支持：
 * - 检索用户长期偏好/画像并注入系统提示词；
 * - 运行完成后异步提取新事实、去重合并与 PII 脱敏落盘；
 * - 完整 CRUD 管理与优雅停机等待。
 */
function isProfileTombstone(record: UserProfileRecord | null | undefined): boolean {
  return Boolean(record && record.clearedAt !== undefined && record.facts.length === 0);
}

@Injectable()
export class LongTermMemoryService implements OnModuleDestroy {
  private readonly resolved: ResolvedLongTermMemoryConfig;
  private readonly pendingTasks = new Set<Promise<void>>();
  private readonly clearEpochs = new Map<string, number>();
  private readonly activeExtractions = new Map<string, Set<AbortController>>();

  constructor(
    private readonly config: ConfigService,
    @Inject(LONG_TERM_MEMORY_STORE) private readonly store: LongTermMemoryStore,
    @Optional() private readonly guardrail?: GuardrailService,
  ) {
    this.resolved = resolveLongTermMemoryConfig(this.config);
  }

  isEnabled(): boolean {
    return this.resolved.enabled;
  }

  shouldInjectInSystemPrompt(): boolean {
    return this.resolved.enabled && this.resolved.injectInSystemPrompt;
  }

  getPublicSummary(): LongTermMemoryConfigSummary {
    return {
      enabled: this.resolved.enabled,
      mode: this.resolved.mode,
      ...(this.resolved.model ? { model: this.resolved.model } : {}),
      topK: this.resolved.topK,
      maxFactsPerUser: this.resolved.maxFactsPerUser,
      asyncExtraction: this.resolved.asyncExtraction,
      storeDriver: resolveLongTermMemoryStoreDriverName(this.config),
    };
  }

  async getProfile(scope: string | undefined, userId: string): Promise<UserProfileRecord | null> {
    const key = computeUserProfileKey(scope, userId);
    const record = await this.store.load(key);
    if (record?.clearEpoch !== undefined) {
      const prev = this.clearEpochs.get(key) ?? 0;
      if (record.clearEpoch > prev) {
        this.clearEpochs.set(key, record.clearEpoch);
      }
    }
    return isProfileTombstone(record) ? null : record;
  }

  async listProfiles(scope?: string, offset = 0, limit = 50): Promise<UserProfileSummary[]> {
    if (!this.store.list) {
      return [];
    }
    const records = await this.store.list({ scope, offset, limit });
    return records
      .filter(record => !isProfileTombstone(record))
      .map(record => {
        const categories: Record<string, number> = {};
        for (const fact of record.facts) {
          categories[fact.category] = (categories[fact.category] ?? 0) + 1;
        }
        return {
          userId: record.userId,
          factCount: record.facts.length,
          categories,
          updatedAt: record.updatedAt,
        };
      });
  }

  async upsertFact(params: {
    scope?: string;
    userId: string;
    category: UserMemoryCategory;
    content: string;
    confidence?: number;
    sourceThreadId?: string;
    sourceRunId?: string;
  }): Promise<UserMemoryFact> {
    const [saved] = await this.mergeFacts(
      params.scope,
      params.userId,
      [{
        category: params.category,
        content: params.content,
        confidence: params.confidence ?? 0.9,
      }],
      { threadId: params.sourceThreadId, runId: params.sourceRunId },
    );
    return saved;
  }

  async deleteFact(scope: string | undefined, userId: string, factId: string): Promise<boolean> {
    const key = computeUserProfileKey(scope, userId);
    return this.mutateProfile(key, (existing) => {
      if (!existing) {
        return { result: false };
      }
      const before = existing.facts.length;
      const nextFacts = existing.facts.filter(f => f.id !== factId);
      if (nextFacts.length === before) {
        return { result: false };
      }
      // A single-fact deletion also invalidates extractors that saw the old profile.
      const nextEpoch = Math.max(existing.clearEpoch ?? 0, this.clearEpochs.get(key) ?? 0) + 1;
      this.clearEpochs.set(key, nextEpoch);
      for (const controller of this.activeExtractions.get(key) ?? []) {
        controller.abort(new Error('Long-term memory fact deleted'));
      }
      return {
        record: {
          ...existing,
          facts: nextFacts,
          clearEpoch: nextEpoch,
          updatedAt: Date.now(),
        },
        result: true,
      };
    });
  }

  async clearProfile(scope: string | undefined, userId: string): Promise<void> {
    const key = computeUserProfileKey(scope, userId);
    const bumpedLocalEpoch = (this.clearEpochs.get(key) ?? 0) + 1;
    this.clearEpochs.set(key, bumpedLocalEpoch);

    const inflight = this.activeExtractions.get(key);
    if (inflight) {
      const cancelError = new Error('Long-term memory profile cleared');
      cancelError.name = 'AbortError';
      for (const controller of inflight) {
        if (!controller.signal.aborted) {
          controller.abort(cancelError);
        }
      }
    }

    await this.mutateProfile(key, (existing) => {
      const now = Date.now();
      const nextEpoch = Math.max(
        this.clearEpochs.get(key) ?? bumpedLocalEpoch,
        (existing?.clearEpoch ?? 0) + 1,
      );
      this.clearEpochs.set(key, nextEpoch);
      const tombstone: UserProfileRecord = {
        key,
        ...(scope !== undefined ? { scope } : {}),
        userId: userId.trim(),
        facts: [],
        clearEpoch: nextEpoch,
        clearedAt: now,
        createdAt: existing?.createdAt ?? now,
        updatedAt: now,
      };
      return { record: tombstone, result: undefined };
    });
  }

  /**
   * 按当前问题与用户长期画像相关性 + 类别权重 + 置信度 + 新近度综合打分，返回 Top-K 记忆。
   */
  async retrieveRelevantFacts(
    scope: string | undefined,
    userId: string,
    queryText: string,
    topK = this.resolved.topK,
  ): Promise<UserMemoryFact[]> {
    if (!this.resolved.enabled || !userId.trim()) {
      return [];
    }
    const key = computeUserProfileKey(scope, userId);
    const profile = await this.store.load(key);
    if (!profile || isProfileTombstone(profile) || profile.facts.length === 0) {
      return [];
    }

    const queryTokens = extractKeywords(queryText);
    const now = Date.now();
    const scored = profile.facts.map((fact) => {
      const lexical = queryTokens.length ? jaccardSimilarity(queryTokens, fact.keywords) : 0;
      // preference 与 constraint 作为全局性偏好/红线默认具备基础召回权重
      const categoryBoost = fact.category === 'constraint'
        ? 0.35
        : (fact.category === 'preference' ? 0.3 : (fact.category === 'profile' ? 0.2 : 0.1));
      const ageDays = Math.max(0, (now - fact.updatedAt) / (1000 * 60 * 60 * 24));
      const recency = 1 / (1 + ageDays / 30);
      const score = lexical * 1.5 + categoryBoost + fact.confidence * 0.25 + recency * 0.15;
      return { fact, score };
    });

    scored.sort((a, b) => b.score - a.score || b.fact.updatedAt - a.fact.updatedAt);
    const selected = scored.slice(0, Math.max(1, topK)).map(item => item.fact);

    // 异步在原子锁内刷新最近命中时间与频次（不阻塞主流程，且不覆盖并发新增/删除的事实）
    const selectedIds = new Set(selected.map(f => f.id));
    const refreshTask = this.mutateProfile(key, (current) => {
      if (!current || isProfileTombstone(current) || current.facts.length === 0) {
        return { result: undefined };
      }
      let touched = false;
      for (const fact of current.facts) {
        if (selectedIds.has(fact.id)) {
          fact.lastAccessedAt = now;
          fact.accessCount = (fact.accessCount ?? 0) + 1;
          touched = true;
        }
      }
      return {
        record: touched ? current : undefined,
        result: undefined,
      };
    }).catch(() => undefined);
    this.pendingTasks.add(refreshTask);
    void refreshTask.finally(() => {
      this.pendingTasks.delete(refreshTask);
    });

    return selected;
  }

  buildMemorySystemMessage(facts: readonly UserMemoryFact[]): LlmMessage | undefined {
    if (!facts.length) {
      return undefined;
    }
    const lines = facts.map(f => `- [${f.category}] ${f.content}`);
    return {
      role: 'system',
      content: [
        '以下是该用户在跨会话中沉淀的长期画像与偏好记忆（请在不违背当前轮明确指令的前提下自动遵循）：',
        ...lines,
      ].join('\n'),
    };
  }

  /**
   * 调度长期记忆提取（默认异步非阻塞，asyncExtraction=false 时同步完成）
   */
  scheduleExtraction(params: {
    scope?: string;
    userId?: string;
    userText: string;
    assistantOutput: string;
    threadId?: string;
    runId?: string;
    extractor?: LongTermFactExtractor;
  }): Promise<void> | void {
    if (!this.resolved.enabled || !params.userId?.trim() || !params.userText.trim()) {
      return;
    }
    const trimmedUserId = params.userId.trim();
    const key = computeUserProfileKey(params.scope, trimmedUserId);
    const scheduledEpoch = this.clearEpochs.get(key) ?? 0;
    const controller = new AbortController();
    let bucket = this.activeExtractions.get(key);
    if (!bucket) {
      bucket = new Set();
      this.activeExtractions.set(key, bucket);
    }
    bucket.add(controller);

    const task = this.extractAndSave({
      ...params,
      userId: trimmedUserId,
      scheduledEpoch,
      signal: controller.signal,
    }).catch(() => undefined);

    this.pendingTasks.add(task);
    void task.finally(() => {
      this.pendingTasks.delete(task);
      const set = this.activeExtractions.get(key);
      if (set) {
        set.delete(controller);
        if (set.size === 0) {
          this.activeExtractions.delete(key);
        }
      }
    });

    if (!this.resolved.asyncExtraction) {
      return task;
    }
  }

  async flushPendingExtractions(): Promise<void> {
    if (!this.pendingTasks.size) {
      return;
    }
    await Promise.allSettled([...this.pendingTasks]);
  }

  async onModuleDestroy(): Promise<void> {
    await this.flushPendingExtractions();
  }

  private async extractAndSave(params: {
    scope?: string;
    userId: string;
    userText: string;
    assistantOutput: string;
    threadId?: string;
    runId?: string;
    extractor?: LongTermFactExtractor;
    scheduledEpoch: number;
    signal: AbortSignal;
  }): Promise<void> {
    const key = computeUserProfileKey(params.scope, params.userId);
    const stored = await this.store.load(key);
    const capturedEpoch = Math.max(params.scheduledEpoch, stored?.clearEpoch ?? 0);
    if (params.signal.aborted || (this.clearEpochs.get(key) ?? 0) > capturedEpoch) {
      return;
    }
    const existing = isProfileTombstone(stored) ? null : stored;
    let candidates: ExtractedFactCandidate[] = [];

    if ((this.resolved.mode === 'llm' || this.resolved.mode === 'hybrid') && typeof params.extractor === 'function') {
      try {
        const prompt = buildExtractionPrompt(params.userText, params.assistantOutput, existing?.facts ?? []);
        const raw = await params.extractor(prompt, { model: this.resolved.model, signal: params.signal });
        candidates = parseLlmExtractedFacts(raw);
      } catch {
        // 已因清空画像取消时立即退出，不得降级启发式写入
        if (params.signal.aborted || (this.clearEpochs.get(key) ?? 0) > capturedEpoch) {
          return;
        }
        // LLM 提取异常时若为 hybrid 模式则降级启发式提取
        candidates = [];
      }
    }

    if (params.signal.aborted || (this.clearEpochs.get(key) ?? 0) > capturedEpoch) {
      return;
    }

    if (candidates.length === 0 && (this.resolved.mode === 'heuristic' || this.resolved.mode === 'hybrid')) {
      candidates = extractFactsHeuristically(params.userText);
    }

    if (!candidates.length || params.signal.aborted || (this.clearEpochs.get(key) ?? 0) > capturedEpoch) {
      return;
    }

    await this.mergeFacts(params.scope, params.userId, candidates, {
      threadId: params.threadId,
      runId: params.runId,
      expectedClearEpoch: capturedEpoch,
      signal: params.signal,
    });
  }

  private mutateProfile<T>(
    key: string,
    updater: (
      current: UserProfileRecord | null,
    ) => Promise<LongTermMemoryUpdateResult<T>> | LongTermMemoryUpdateResult<T>,
  ): Promise<T> {
    if (typeof this.store.update === 'function') {
      return this.store.update(key, updater);
    }
    return serializeStoreProfile(this.store, key, async () => {
      const current = await this.store.load(key);
      const { record, result } = await updater(current);
      if (record === null) {
        await this.store.delete(key);
      } else if (record !== undefined) {
        await this.store.save(record);
      }
      return result;
    });
  }

  private async mergeFacts(
    scope: string | undefined,
    userId: string,
    candidates: readonly ExtractedFactCandidate[],
    source?: { threadId?: string; runId?: string; expectedClearEpoch?: number; signal?: AbortSignal },
  ): Promise<UserMemoryFact[]> {
    const key = computeUserProfileKey(scope, userId);
    const guardrailCfg = resolveGuardrailConfig(this.config);

    return this.mutateProfile(key, (existing) => {
      if (source?.signal?.aborted) {
        return { result: [] };
      }
      const currentEpoch = Math.max(this.clearEpochs.get(key) ?? 0, existing?.clearEpoch ?? 0);
      if (source?.expectedClearEpoch !== undefined && currentEpoch > source.expectedClearEpoch) {
        return { result: [] };
      }

      const now = Date.now();
      const baseRecord = isProfileTombstone(existing) ? null : existing;
      const profile: UserProfileRecord = baseRecord
        ? { ...baseRecord, facts: [...baseRecord.facts] }
        : {
          key,
          ...(scope !== undefined ? { scope } : {}),
          userId: userId.trim(),
          facts: [],
          ...(currentEpoch > 0 ? { clearEpoch: currentEpoch } : {}),
          createdAt: now,
          updatedAt: now,
        };
      delete profile.clearedAt;
      if (currentEpoch > 0) {
        profile.clearEpoch = currentEpoch;
      }

      const savedFacts: UserMemoryFact[] = [];

      for (const candidate of candidates) {
        let content = normalizeFactContent(candidate.content);
        if (!content) continue;

        if (guardrailCfg.pii.enabled) {
          content = redactText(content, guardrailCfg.pii).value;
        } else if (typeof this.guardrail?.inspectInput === 'function') {
          const inspected = this.guardrail.inspectInput(content);
          if (!inspected.safe) continue;
          content = inspected.value;
        }

        const keywords = extractKeywords(content);
        const duplicate = profile.facts.find(
          item => item.category === candidate.category
            && (item.content.toLowerCase() === content.toLowerCase()
              || jaccardSimilarity(item.keywords, keywords) >= 0.75),
        );

        if (duplicate) {
          duplicate.content = content;
          duplicate.keywords = keywords;
          duplicate.confidence = Math.max(duplicate.confidence, candidate.confidence ?? 0.8);
          duplicate.updatedAt = now;
          if (source?.threadId) duplicate.sourceThreadId = source.threadId;
          if (source?.runId) duplicate.sourceRunId = source.runId;
          savedFacts.push(duplicate);
        } else {
          const fact: UserMemoryFact = {
            id: randomUUID(),
            category: candidate.category,
            content,
            keywords,
            confidence: candidate.confidence ?? 0.8,
            ...(source?.threadId ? { sourceThreadId: source.threadId } : {}),
            ...(source?.runId ? { sourceRunId: source.runId } : {}),
            createdAt: now,
            updatedAt: now,
            accessCount: 0,
          };
          profile.facts.push(fact);
          savedFacts.push(fact);
        }
      }

      if (profile.facts.length > this.resolved.maxFactsPerUser) {
        // 按综合价值（置信度 + 访问频次 + 更新时间）淘汰低价值旧记忆
        profile.facts.sort((a, b) => {
          const scoreA = a.confidence * 2 + Math.min(1, (a.accessCount ?? 0) * 0.1) + a.updatedAt / 1e14;
          const scoreB = b.confidence * 2 + Math.min(1, (b.accessCount ?? 0) * 0.1) + b.updatedAt / 1e14;
          return scoreB - scoreA;
        });
        profile.facts = profile.facts.slice(0, this.resolved.maxFactsPerUser);
      }

      profile.updatedAt = now;
      return {
        record: profile,
        result: savedFacts,
      };
    });
  }
}
