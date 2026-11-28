import { ConfigService } from '../../../config/config.service';
import type {
  GuardrailConfig,
  GuardrailRuleSet,
  GuardrailStageAction,
  GuardrailStageOptions,
} from '../guardrail.interface';
import { normalizePiiOptions, type ResolvedPiiRedactionOptions } from './pii-redactor';

export interface ResolvedGuardrailStageOptions {
  enabled: boolean;
  blockedKeywords: string[];
  blockedPatterns: Array<string | RegExp>;
  action: GuardrailStageAction;
  fallbackMessage: string;
  redactReplacement: string;
}

export interface ResolvedGuardrailConfig {
  input: GuardrailRuleSet;
  output: ResolvedGuardrailStageOptions;
  toolOutput: ResolvedGuardrailStageOptions;
  toolInput: ResolvedGuardrailStageOptions;
  pii: ResolvedPiiRedactionOptions;
}

function extractStringArray(value: unknown): string[] {
  if (Array.isArray(value)) {
    return value.filter((item): item is string => typeof item === 'string' && item.trim().length > 0);
  }
  if (typeof value === 'string' && value.trim()) {
    return [value.trim()];
  }
  return [];
}

function extractPatternArray(value: unknown): Array<string | RegExp> {
  const items = Array.isArray(value) ? value : [value];
  const results: Array<string | RegExp> = [];
  for (const item of items) {
    if (item instanceof RegExp) {
      results.push(item);
    } else if (typeof item === 'string' && item.trim().length > 0) {
      results.push(item.trim());
    }
  }
  return results;
}

function deduplicatePatterns(patterns: Array<string | RegExp>): Array<string | RegExp> {
  const seen = new Set<string>();
  return patterns.filter((pattern) => {
    const key = pattern instanceof RegExp ? `/${pattern.source}/${pattern.flags}` : `s:${pattern}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function resolveStage(
  raw: GuardrailStageOptions | undefined,
  defaultFallbackMessage: string,
): ResolvedGuardrailStageOptions {
  if (!raw || typeof raw !== 'object') {
    return {
      enabled: false,
      blockedKeywords: [],
      blockedPatterns: [],
      action: 'block',
      fallbackMessage: defaultFallbackMessage,
      redactReplacement: '[REDACTED]',
    };
  }
  const blockedKeywords = Array.from(new Set(extractStringArray(raw.blockedKeywords)));
  const blockedPatterns = deduplicatePatterns(extractPatternArray(raw.blockedPatterns));
  const hasRules = blockedKeywords.length > 0 || blockedPatterns.length > 0;
  const enabled = raw.enabled === undefined ? hasRules : raw.enabled === true;
  const action: GuardrailStageAction = raw.action === 'redact' ? 'redact' : 'block';
  const fallbackMessage = typeof raw.fallbackMessage === 'string' && raw.fallbackMessage.trim()
    ? raw.fallbackMessage.trim()
    : defaultFallbackMessage;
  const redactReplacement = typeof raw.redactReplacement === 'string' && raw.redactReplacement.length > 0
    ? raw.redactReplacement
    : '[REDACTED]';

  return {
    enabled,
    blockedKeywords,
    blockedPatterns,
    action,
    fallbackMessage,
    redactReplacement,
  };
}

/**
 * 从全局统一配置服务 (ConfigService) 解析输入安全护栏规则配置（保持既有契约 100% 兼容）
 */
export function resolveGuardrailRuleSet(config: ConfigService): GuardrailRuleSet {
  const guardrailConfig = config.get<GuardrailConfig>('ai.guardrail');
  if (!guardrailConfig || typeof guardrailConfig !== 'object') {
    return {
      blockedKeywords: [],
      blockedPatterns: [],
    };
  }

  // 兼容直接配置在 ai.guardrail 或 ai.guardrail.rules 下的形式
  const rawRules = guardrailConfig.rules && typeof guardrailConfig.rules === 'object'
    ? guardrailConfig.rules
    : guardrailConfig;

  const blockedKeywords = [
    ...extractStringArray(rawRules.blockedKeywords),
    ...extractStringArray(guardrailConfig.blockedKeywords),
  ];

  const blockedPatterns = [
    ...extractPatternArray(rawRules.blockedPatterns),
    ...extractPatternArray(guardrailConfig.blockedPatterns),
  ];

  return {
    blockedKeywords: Array.from(new Set(blockedKeywords)),
    blockedPatterns: deduplicatePatterns(blockedPatterns),
  };
}

/**
 * 解析完整多阶段护栏与 PII 自动脱敏配置
 */
export function resolveGuardrailConfig(config: ConfigService): ResolvedGuardrailConfig {
  const raw = config.get<GuardrailConfig>('ai.guardrail');
  const input = resolveGuardrailRuleSet(config);

  return {
    input,
    output: resolveStage(raw?.output, '模型输出触发安全护栏规则，已被拦截。'),
    toolOutput: resolveStage(raw?.toolOutput, '工具返回结果触发安全护栏规则，已被拦截。'),
    toolInput: resolveStage(raw?.toolInput, '工具调用参数触发安全护栏规则，已被拦截。'),
    pii: normalizePiiOptions(raw?.pii),
  };
}
