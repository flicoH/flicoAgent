import { Logger } from '@nestjs/common';
import type { VectorQueryResult } from '../../store/store.interface';
import type {
  RerankDocument,
  RerankResultItem,
  RerankerProvider,
} from '../rag.interface';
import type { ResolvedRagRerankOptions } from './load-rag-config';

const logger = new Logger('RagReranker');
const CJK_SEQ_PATTERN = /[\u3400-\u9fff\uf900-\ufaff]+/g;
const ASCII_TOKEN_PATTERN = /[a-z0-9_]+/g;

function tokenizeForLexical(text: string): string[] {
  if (!text || typeof text !== 'string') return [];
  const lower = text.toLowerCase();
  const tokens: string[] = [];

  for (const match of lower.matchAll(ASCII_TOKEN_PATTERN)) {
    tokens.push(match[0]);
  }
  for (const match of lower.matchAll(CJK_SEQ_PATTERN)) {
    const seq = match[0];
    for (let i = 0; i < seq.length; i++) {
      tokens.push(seq[i]);
      if (i + 1 < seq.length) {
        tokens.push(seq.slice(i, i + 2));
      }
    }
  }
  return tokens;
}

/**
 * 内置零依赖中英文混合词法（BM25-like）+ 向量融合重排器 (LexicalReranker)
 */
export class LexicalReranker implements RerankerProvider {
  async rerank(
    query: string,
    documents: RerankDocument[],
    options?: { topN?: number },
  ): Promise<RerankResultItem[]> {
    if (documents.length === 0) return [];
    const queryTokens = [...new Set(tokenizeForLexical(query))];

    const docTokenLists = documents.map((doc) => {
      const heading = Array.isArray(doc.meta?.headingPath)
        ? (doc.meta?.headingPath as unknown[]).filter(item => typeof item === 'string').join(' ')
        : (typeof doc.meta?.heading === 'string' ? doc.meta.heading : '');
      const bodyTokens = tokenizeForLexical(doc.text);
      const headingTokens = heading ? tokenizeForLexical(heading) : [];
      // 标题命中加权（等价出现 2 次）
      return bodyTokens.concat(headingTokens, headingTokens);
    });

    const totalDocs = documents.length;
    const avgLen = Math.max(
      1,
      docTokenLists.reduce((sum, list) => sum + list.length, 0) / totalDocs,
    );

    const docFreq = new Map<string, number>();
    for (const token of queryTokens) {
      let df = 0;
      for (const tokens of docTokenLists) {
        if (tokens.includes(token)) df++;
      }
      docFreq.set(token, df);
    }

    const k1 = 1.2;
    const b = 0.75;
    const rawBm25: number[] = [];
    for (let i = 0; i < totalDocs; i++) {
      const tokens = docTokenLists[i];
      const len = tokens.length || 1;
      const tfMap = new Map<string, number>();
      for (const token of tokens) {
        tfMap.set(token, (tfMap.get(token) ?? 0) + 1);
      }

      let score = 0;
      for (const qt of queryTokens) {
        const tf = tfMap.get(qt) ?? 0;
        if (tf === 0) continue;
        const df = docFreq.get(qt) ?? 0;
        const idf = Math.log(1 + (totalDocs - df + 0.5) / (df + 0.5));
        score += idf * ((tf * (k1 + 1)) / (tf + k1 * (1 - b + (b * len) / avgLen)));
      }
      rawBm25.push(score);
    }

    const maxBm25 = Math.max(...rawBm25, 0);
    const vectorScores = documents.map(doc => (Number.isFinite(doc.score) ? doc.score : 0));
    const minVec = Math.min(...vectorScores);
    const maxVec = Math.max(...vectorScores);
    const vecSpan = maxVec - minVec;

    const scored: RerankResultItem[] = documents.map((doc, index) => {
      const normLex = maxBm25 > 0 ? rawBm25[index] / maxBm25 : 0;
      const normVec = vecSpan > 1e-9
        ? (vectorScores[index] - minVec) / vecSpan
        : Math.max(0, Math.min(1, vectorScores[index]));
      const relevanceScore = maxBm25 > 0
        ? Number((0.65 * normLex + 0.35 * normVec).toFixed(6))
        : Number(vectorScores[index].toFixed(6));
      return { index, relevanceScore };
    });

    scored.sort((a, bItem) => bItem.relevanceScore - a.relevanceScore || a.index - bItem.index);
    const topN = options?.topN && options.topN > 0 ? options.topN : scored.length;
    return scored.slice(0, topN);
  }
}

function parseHttpRerankPayload(payload: unknown, documentCount: number): RerankResultItem[] {
  let rawList: unknown;
  if (Array.isArray(payload)) {
    rawList = payload;
  } else if (payload && typeof payload === 'object') {
    const obj = payload as { results?: unknown; data?: unknown; output?: { results?: unknown } };
    rawList = obj.results ?? obj.output?.results ?? obj.data;
  }

  if (!Array.isArray(rawList)) {
    throw new Error('Invalid reranker HTTP response: missing results array');
  }

  const parsed: RerankResultItem[] = [];
  for (const item of rawList) {
    if (!item || typeof item !== 'object') continue;
    const record = item as { index?: unknown; relevance_score?: unknown; relevanceScore?: unknown; score?: unknown };
    const idx = record.index;
    const score = record.relevance_score ?? record.relevanceScore ?? record.score;
    if (
      typeof idx === 'number'
      && Number.isInteger(idx)
      && idx >= 0
      && idx < documentCount
      && typeof score === 'number'
      && Number.isFinite(score)
    ) {
      parsed.push({ index: idx, relevanceScore: score });
    }
  }
  return parsed;
}

/**
 * 标准 HTTP Rerank 提供者（兼容 Cohere / Jina / SiliconFlow / vLLM / TEI / DashScope `/rerank` 接口）
 */
export class HttpReranker implements RerankerProvider {
  private readonly endpoint: string;

  constructor(private readonly options: ResolvedRagRerankOptions) {
    if (!options.url) {
      throw new Error('HTTP reranker requires ai.rag.rerank.url');
    }
    const parsed = new URL(options.url);
    if (!['http:', 'https:'].includes(parsed.protocol)) {
      throw new Error('Invalid ai.rag.rerank.url protocol');
    }
    this.endpoint = parsed.href;
  }

  async rerank(
    query: string,
    documents: RerankDocument[],
    options?: { topN?: number; model?: string; signal?: AbortSignal },
  ): Promise<RerankResultItem[]> {
    if (documents.length === 0) return [];
    const model = options?.model ?? this.options.model;
    const topN = options?.topN && options.topN > 0 ? Math.min(options.topN, documents.length) : documents.length;

    const timeoutSignal = AbortSignal.timeout(this.options.timeoutMs);
    const signal = options?.signal
      ? AbortSignal.any([options.signal, timeoutSignal])
      : timeoutSignal;

    const headers: Record<string, string> = {
      'content-type': 'application/json',
      ...(this.options.headers ?? {}),
      ...(this.options.apiKey ? { authorization: `Bearer ${this.options.apiKey}` } : {}),
    };

    const body: Record<string, unknown> = {
      query,
      documents: documents.map(doc => doc.text),
      top_n: topN,
      ...(model ? { model } : {}),
    };

    const response = await fetch(this.endpoint, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      signal,
    });

    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      throw new Error(`Reranker HTTP request failed (status ${response.status})`);
    }

    const json = await response.json();
    return parseHttpRerankPayload(json, documents.length);
  }
}

export function resolveReranker(options: ResolvedRagRerankOptions): RerankerProvider | null {
  if (!options.enabled) {
    return null;
  }
  if (options.use) {
    const custom = options.use;
    if (typeof custom === 'function') {
      try {
        return new (custom as new (opts?: unknown) => RerankerProvider)(options);
      } catch {
        return (custom as (opts?: unknown) => RerankerProvider)(options);
      }
    }
    return custom;
  }
  if (options.provider === 'http') {
    return new HttpReranker(options);
  }
  return new LexicalReranker();
}

/**
 * 对粗排候选执行重排、可选 minScore 过滤与失败优雅降级。
 */
export async function applyRerank(
  query: string,
  candidates: VectorQueryResult[],
  topK: number,
  options: ResolvedRagRerankOptions,
  signal?: AbortSignal,
): Promise<VectorQueryResult[]> {
  const limit = Math.max(1, topK);
  if (!options.enabled || candidates.length === 0) {
    return candidates.slice(0, limit);
  }

  let reranker: RerankerProvider | null;
  try {
    reranker = resolveReranker(options);
  } catch (error) {
    if (options.fallbackOnError) {
      logger.warn(`Reranker initialization failed, falling back to vector ranking: ${error instanceof Error ? error.message : String(error)}`);
      return candidates.slice(0, limit);
    }
    throw error;
  }

  if (!reranker) {
    return candidates.slice(0, limit);
  }

  try {
    const items = await reranker.rerank(query, candidates, {
      topN: candidates.length,
      model: options.model,
      signal,
    });
    if (!Array.isArray(items) || items.length === 0) {
      return options.minScore !== undefined ? [] : candidates.slice(0, limit);
    }

    const bestByIndex = new Map<number, number>();
    for (const item of items) {
      if (
        !item
        || typeof item.index !== 'number'
        || !Number.isInteger(item.index)
        || item.index < 0
        || item.index >= candidates.length
        || typeof item.relevanceScore !== 'number'
        || !Number.isFinite(item.relevanceScore)
      ) {
        continue;
      }
      const prev = bestByIndex.get(item.index);
      if (prev === undefined || item.relevanceScore > prev) {
        bestByIndex.set(item.index, item.relevanceScore);
      }
    }

    const reranked: Array<{ hit: VectorQueryResult; originalScore: number }> = [];
    for (const [index, relevanceScore] of bestByIndex.entries()) {
      if (options.minScore !== undefined && relevanceScore < options.minScore) {
        continue;
      }
      const base = candidates[index];
      reranked.push({
        hit: { ...base, score: relevanceScore },
        originalScore: base.score,
      });
    }

    reranked.sort((a, b) =>
      b.hit.score - a.hit.score
      || b.originalScore - a.originalScore
      || a.hit.id.localeCompare(b.hit.id));

    return reranked.slice(0, limit).map(entry => entry.hit);
  } catch (error) {
    if (options.fallbackOnError) {
      logger.warn(`Reranker failed, falling back to vector ranking: ${error instanceof Error ? error.message : String(error)}`);
      return candidates.slice(0, limit);
    }
    throw error;
  }
}
