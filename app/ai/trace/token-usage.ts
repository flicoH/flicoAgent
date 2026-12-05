import type { ConfigService } from '../../config/config.service';
import type { LlmModelOptions, LlmModelPricing, LlmOptions } from '../../config/bootstrap-options';
import type { AuxiliaryModelCallRecord, CostEstimate, Step, TokenUsage } from '../contracts';

function isNonNegativeSafeInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function isNonNegativeFinite(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

function roundCost(value: number): number {
  return Number(value.toFixed(6));
}

export function isTokenUsage(usage: Partial<TokenUsage> | null | undefined): usage is TokenUsage {
  if (!usage || typeof usage !== 'object') {
    return false;
  }
  if (!isNonNegativeSafeInt(usage.totalTokens)) {
    return false;
  }
  if (usage.inputTokens !== undefined && !isNonNegativeSafeInt(usage.inputTokens)) {
    return false;
  }
  if (usage.outputTokens !== undefined && !isNonNegativeSafeInt(usage.outputTokens)) {
    return false;
  }
  return true;
}

/** 仅累加有效的上报值（包含主循环步骤与辅助模型调用）。没有有效数据时返回 undefined，实际零用量仍保留为 0。 */
export function summarizeTokenUsage(
  steps: readonly Step[],
  auxiliaryCalls?: readonly AuxiliaryModelCallRecord[],
): TokenUsage | undefined {
  let total: TokenUsage | undefined;
  const addUsage = (usage: Partial<TokenUsage> | null | undefined) => {
    if (!isTokenUsage(usage)) {
      return;
    }
    total ??= { inputTokens: 0, outputTokens: 0, totalTokens: 0 };
    total.inputTokens += usage.inputTokens ?? 0;
    total.outputTokens += usage.outputTokens ?? 0;
    total.totalTokens += usage.totalTokens;
  };
  for (const { usage } of steps) {
    addUsage(usage);
  }
  if (Array.isArray(auxiliaryCalls)) {
    for (const call of auxiliaryCalls) {
      addUsage(call.usage);
    }
  }
  return total;
}

/**
 * 按模型调用用途（plan / make_plan / review / synthesize / output_repair / summary / memory_extraction 等）拆分用量。
 */
export function summarizeTokenUsageByPurpose(
  steps: readonly Step[],
  auxiliaryCalls?: readonly AuxiliaryModelCallRecord[],
): Record<string, TokenUsage> | undefined {
  const byPurpose: Record<string, TokenUsage> = {};
  const add = (purpose: string, usage: Partial<TokenUsage> | null | undefined) => {
    if (!isTokenUsage(usage)) return;
    const key = purpose.trim() || 'auxiliary';
    const bucket = byPurpose[key] ?? { inputTokens: 0, outputTokens: 0, totalTokens: 0 };
    bucket.inputTokens += usage.inputTokens ?? 0;
    bucket.outputTokens += usage.outputTokens ?? 0;
    bucket.totalTokens += usage.totalTokens;
    byPurpose[key] = bucket;
  };

  for (const step of steps) {
    if (!isTokenUsage(step.usage)) continue;
    const purpose = step.purpose ?? (step.type === 'plan' ? 'plan' : step.type);
    add(purpose, step.usage);
  }
  if (Array.isArray(auxiliaryCalls)) {
    for (const call of auxiliaryCalls) {
      add(call.purpose, call.usage);
    }
  }

  return Object.keys(byPurpose).length > 0 ? byPurpose : undefined;
}

export interface NormalizedModelPricing {
  inputPerMillion: number;
  outputPerMillion: number;
  currency: string;
}

/**
 * 规范化单价配置（兼容 PerMillion 与 Per1k，优先 PerMillion）
 */
export function normalizeModelPricing(pricing?: LlmModelPricing | null): NormalizedModelPricing | undefined {
  if (!pricing || typeof pricing !== 'object') {
    return undefined;
  }
  const hasInput = isNonNegativeFinite(pricing.inputPerMillion) || isNonNegativeFinite(pricing.inputPer1k);
  const hasOutput = isNonNegativeFinite(pricing.outputPerMillion) || isNonNegativeFinite(pricing.outputPer1k);
  if (!hasInput && !hasOutput) {
    return undefined;
  }
  const inputPerMillion = isNonNegativeFinite(pricing.inputPerMillion)
    ? pricing.inputPerMillion
    : (isNonNegativeFinite(pricing.inputPer1k) ? pricing.inputPer1k * 1000 : 0);
  const outputPerMillion = isNonNegativeFinite(pricing.outputPerMillion)
    ? pricing.outputPerMillion
    : (isNonNegativeFinite(pricing.outputPer1k) ? pricing.outputPer1k * 1000 : 0);
  const currency = typeof pricing.currency === 'string' && pricing.currency.trim()
    ? pricing.currency.trim().toUpperCase()
    : 'USD';

  return { inputPerMillion, outputPerMillion, currency };
}

/**
 * 从全局配置中解析指定模型名称的单价：
 * 1. ai.llm.models[modelName].pricing
 * 2. ai.llm.pricing[modelName]
 * 3. ai.llm.pricing[ai.llm.models[modelName].model]
 */
export function resolveModelPricing(
  config: Pick<ConfigService, 'get'> | undefined,
  modelName?: string,
): NormalizedModelPricing | undefined {
  if (!config) return undefined;
  const ai = config.get<{ llm?: LlmOptions }>('ai');
  const llm = ai?.llm ?? config.get<LlmOptions>('ai.llm');
  if (!llm || typeof llm !== 'object') return undefined;

  const targetName = (typeof modelName === 'string' && modelName.trim())
    ? modelName.trim()
    : (typeof llm.default === 'string' && llm.default.trim() ? llm.default.trim() : undefined);

  if (!targetName) return undefined;

  const modelEntry: LlmModelOptions | undefined = llm.models?.[targetName];
  const direct = normalizeModelPricing(modelEntry?.pricing);
  if (direct) return direct;

  const byKey = normalizeModelPricing(llm.pricing?.[targetName]);
  if (byKey) return byKey;

  if (typeof modelEntry?.model === 'string' && modelEntry.model.trim()) {
    const byModelId = normalizeModelPricing(llm.pricing?.[modelEntry.model.trim()]);
    if (byModelId) return byModelId;
  }

  return undefined;
}

/**
 * 列出已配置单价的模型名称（用于脱敏配置展示）
 */
export function listConfiguredPricingModels(config: Pick<ConfigService, 'get'> | undefined): string[] {
  if (!config) return [];
  const ai = config.get<{ llm?: LlmOptions }>('ai');
  const llm = ai?.llm ?? config.get<LlmOptions>('ai.llm');
  if (!llm || typeof llm !== 'object') return [];

  const names = new Set<string>();
  if (llm.models && typeof llm.models === 'object') {
    for (const [key, entry] of Object.entries(llm.models)) {
      if (normalizeModelPricing(entry?.pricing)) {
        names.add(key);
      }
    }
  }
  if (llm.pricing && typeof llm.pricing === 'object') {
    for (const [key, pricing] of Object.entries(llm.pricing)) {
      if (normalizeModelPricing(pricing)) {
        names.add(key);
      }
    }
  }
  return [...names];
}

/**
 * 依据 TokenUsage 与单价折算费用（保留 6 位小数精度）
 */
export function calculateUsageCost(
  usage: TokenUsage,
  pricing: LlmModelPricing | NormalizedModelPricing,
): CostEstimate | undefined {
  if (!isTokenUsage(usage)) return undefined;
  const normalized = normalizeModelPricing(pricing);
  if (!normalized) return undefined;

  const inputCost = roundCost(((usage.inputTokens ?? 0) * normalized.inputPerMillion) / 1_000_000);
  const outputCost = roundCost(((usage.outputTokens ?? 0) * normalized.outputPerMillion) / 1_000_000);
  const totalCost = roundCost(inputCost + outputCost);

  return {
    inputCost,
    outputCost,
    totalCost,
    currency: normalized.currency,
  };
}

/**
 * 按每一步及辅助调用实际命中的 model 分别算费并累加（支持主备模型与独立摘要/记忆模型不同单价场景）。
 * 若没有任何可计费条目，返回 undefined（不污染未配单价时的返回契约）。
 */
export function summarizeRunCost(
  steps: readonly Step[],
  pricingLookup: (modelName?: string) => LlmModelPricing | NormalizedModelPricing | undefined,
  fallbackModel?: string,
  auxiliaryCalls?: readonly AuxiliaryModelCallRecord[],
): CostEstimate | undefined {
  let inputSum = 0;
  let outputSum = 0;
  let currency: string | undefined;
  let hasCost = false;

  const accumulate = (usage: Partial<TokenUsage> | null | undefined, modelName?: string, precomputedCost?: CostEstimate) => {
    if (precomputedCost) {
      if (currency && precomputedCost.currency !== currency) return;
      currency ??= precomputedCost.currency;
      inputSum += precomputedCost.inputCost;
      outputSum += precomputedCost.outputCost;
      hasCost = true;
      return;
    }
    if (!isTokenUsage(usage)) return;
    const pricing = pricingLookup(modelName ?? fallbackModel);
    if (!pricing) return;
    const estimated = calculateUsageCost(usage, pricing);
    if (!estimated) return;

    // 多步骤混用不同货币时以首条为准（避免无意义跨币种相加）
    if (currency && estimated.currency !== currency) return;
    currency ??= estimated.currency;
    inputSum += estimated.inputCost;
    outputSum += estimated.outputCost;
    hasCost = true;
  };

  for (const step of steps) {
    accumulate(step.usage, step.model);
  }
  if (Array.isArray(auxiliaryCalls)) {
    for (const call of auxiliaryCalls) {
      accumulate(call.usage, call.model, call.cost);
    }
  }

  if (!hasCost || !currency) {
    return undefined;
  }

  const inputCost = roundCost(inputSum);
  const outputCost = roundCost(outputSum);
  return {
    inputCost,
    outputCost,
    totalCost: roundCost(inputCost + outputCost),
    currency,
  };
}
