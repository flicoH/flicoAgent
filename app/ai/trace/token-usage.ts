import type { ConfigService } from '../../config/config.service';
import type { LlmModelOptions, LlmModelPricing, LlmOptions } from '../../config/bootstrap-options';
import type { CostEstimate, Step, TokenUsage } from '../contracts';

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

/** 仅累加有效的上报值。没有有效数据时返回 undefined，实际零用量仍保留为 0。 */
export function summarizeTokenUsage(steps: readonly Step[]): TokenUsage | undefined {
  let total: TokenUsage | undefined;
  for (const { usage } of steps) {
    if (!isTokenUsage(usage)) {
      continue;
    }
    total ??= { inputTokens: 0, outputTokens: 0, totalTokens: 0 };
    total.inputTokens += usage.inputTokens ?? 0;
    total.outputTokens += usage.outputTokens ?? 0;
    total.totalTokens += usage.totalTokens;
  }
  return total;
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
 * 按每一步实际命中的 step.model 分别算费并累加（支持主备模型不同单价场景）。
 * 若没有任何可计费步骤，返回 undefined（不污染未配单价时的返回契约）。
 */
export function summarizeRunCost(
  steps: readonly Step[],
  pricingLookup: (modelName?: string) => LlmModelPricing | NormalizedModelPricing | undefined,
  fallbackModel?: string,
): CostEstimate | undefined {
  let inputSum = 0;
  let outputSum = 0;
  let currency: string | undefined;
  let hasCost = false;

  for (const step of steps) {
    if (!isTokenUsage(step.usage)) continue;
    const pricing = pricingLookup(step.model ?? fallbackModel);
    if (!pricing) continue;
    const estimated = calculateUsageCost(step.usage, pricing);
    if (!estimated) continue;

    // 多步骤混用不同货币时以首条为准（避免无意义跨币种相加）
    if (currency && estimated.currency !== currency) continue;
    currency ??= estimated.currency;
    inputSum += estimated.inputCost;
    outputSum += estimated.outputCost;
    hasCost = true;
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
