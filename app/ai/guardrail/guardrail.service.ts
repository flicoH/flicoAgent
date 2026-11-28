import { Injectable } from '@nestjs/common';
import { ConfigService } from '../../config/config.service';
import type {
  GuardrailCheckResult,
  GuardrailInspectionResult,
  GuardrailRuleSet,
} from './guardrail.interface';
import {
  resolveGuardrailConfig,
  resolveGuardrailRuleSet,
  type ResolvedGuardrailStageOptions,
} from './internal/load-guardrail-config';
import { redactText, redactValue } from './internal/pii-redactor';

function matchRuleSet(text: string, rules: GuardrailRuleSet): GuardrailCheckResult {
  if (typeof text !== 'string') {
    return { safe: true };
  }

  const { blockedKeywords = [], blockedPatterns = [] } = rules;

  for (const keyword of blockedKeywords) {
    if (keyword && text.includes(keyword)) {
      return {
        safe: false,
        reason: `触发安全规则：包含违禁关键词「${keyword}」`,
      };
    }
  }

  for (const pattern of blockedPatterns) {
    if (pattern) {
      try {
        const regex = pattern instanceof RegExp
          ? new RegExp(pattern.source, pattern.flags.replace(/[gy]/g, ''))
          : new RegExp(pattern, 'i');
        if (regex.test(text)) {
          return {
            safe: false,
            reason: `触发安全规则：匹配违禁模式「${pattern instanceof RegExp ? pattern.source : pattern}」`,
          };
        }
      } catch {
        // 忽略非法正则表达式，保障主流程高可用
      }
    }
  }

  return { safe: true };
}

function escapeRegExp(literal: string): string {
  return literal.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function redactByStageRules(
  text: string,
  stage: ResolvedGuardrailStageOptions,
): { text: string; redacted: boolean } {
  let result = text;
  let redacted = false;

  for (const keyword of stage.blockedKeywords) {
    if (keyword && result.includes(keyword)) {
      result = result.replace(new RegExp(escapeRegExp(keyword), 'g'), stage.redactReplacement);
      redacted = true;
    }
  }

  for (const pattern of stage.blockedPatterns) {
    if (!pattern) continue;
    try {
      const regex = pattern instanceof RegExp
        ? new RegExp(pattern.source, (pattern.flags.includes('g') ? pattern.flags : `${pattern.flags}g`).replace(/y/g, ''))
        : new RegExp(pattern, 'gi');
      const next = result.replace(regex, stage.redactReplacement);
      if (next !== result) {
        result = next;
        redacted = true;
      }
    } catch {
      // 忽略非法正则
    }
  }

  return { text: result, redacted };
}

function redactValueByStageRules<T>(
  value: T,
  stage: ResolvedGuardrailStageOptions,
  maxDepth = 12,
): { value: T; redacted: boolean } {
  let redacted = false;
  const seen = new WeakSet<object>();

  const walk = (node: unknown, depth: number): unknown => {
    if (typeof node === 'string') {
      const res = redactByStageRules(node, stage);
      if (res.redacted) redacted = true;
      return res.text;
    }
    if (node === null || typeof node !== 'object' || depth >= maxDepth || seen.has(node)) {
      return node;
    }
    seen.add(node);
    if (Array.isArray(node)) {
      let changed = false;
      const next = node.map((item) => {
        const processed = walk(item, depth + 1);
        if (processed !== item) changed = true;
        return processed;
      });
      return changed ? next : node;
    }
    let changed = false;
    const nextObj: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(node as Record<string, unknown>)) {
      const processed = walk(v, depth + 1);
      if (processed !== v) changed = true;
      nextObj[k] = processed;
    }
    return changed ? nextObj : node;
  };

  return { value: walk(value, 0) as T, redacted };
}

function stringifyForInspection(value: unknown): string {
  if (typeof value === 'string') return value;
  try {
    return JSON.stringify(value) ?? '';
  } catch {
    return String(value ?? '');
  }
}

/**
 * 全链路安全护栏与 PII 脱敏守卫服务 (GuardrailService)
 *
 * 【架构职责】
 * 1. 输入护栏（check / inspectInput）：关键词/正则拦截 + 可选输入 PII 自动脱敏；
 * 2. 工具入参护栏（inspectToolInput）：工具执行前参数安全拦截；
 * 3. 工具出参护栏（inspectToolOutput）：阻断或脱敏工具返回中的敏感词、模式与 PII；
 * 4. 输出护栏（inspectOutput）：阻断或脱敏模型最终回答中的敏感内容与 PII；
 * 5. 框架本身不 hardcode 任何违禁词表，所有规则均由业务配置注入。
 */
@Injectable()
export class GuardrailService {
  constructor(private readonly config: ConfigService) {}

  /**
   * 兼容既有输入安全检测入口
   */
  check(input: string): GuardrailCheckResult {
    return matchRuleSet(input, resolveGuardrailRuleSet(this.config));
  }

  /**
   * 是否需要在流式返回前缓冲模型输出（仅在输出护栏或输出 PII 脱敏开启时为 true）
   */
  requiresOutputBuffering(): boolean {
    const cfg = resolveGuardrailConfig(this.config);
    return cfg.output.enabled || (cfg.pii.enabled && cfg.pii.scopes.includes('output'));
  }

  /**
   * 检测并按需脱敏用户输入文本
   */
  inspectInput(input: string): GuardrailInspectionResult<string> {
    const checkResult = this.check(input);
    if (!checkResult.safe) {
      return {
        safe: false,
        reason: checkResult.reason,
        value: input,
        redacted: false,
        matchedTypes: [],
      };
    }

    const cfg = resolveGuardrailConfig(this.config);
    if (cfg.pii.enabled && cfg.pii.scopes.includes('input') && typeof input === 'string') {
      const piiRes = redactText(input, cfg.pii);
      return {
        safe: true,
        value: piiRes.value,
        redacted: piiRes.redacted,
        matchedTypes: piiRes.matchedTypes,
      };
    }

    return {
      safe: true,
      value: input,
      redacted: false,
      matchedTypes: [],
    };
  }

  /**
   * 检测并按需脱敏模型输出文本
   */
  inspectOutput(output: string): GuardrailInspectionResult<string> {
    if (typeof output !== 'string') {
      return { safe: true, value: output, redacted: false, matchedTypes: [] };
    }
    const cfg = resolveGuardrailConfig(this.config);
    let current = output;
    let redacted = false;
    const matchedTypes = new Set<string>();

    // 1. 先检查输出规则（block 直接拦截；redact 打码放行）
    if (cfg.output.enabled) {
      if (cfg.output.action === 'block') {
        const res = matchRuleSet(current, cfg.output);
        if (!res.safe) {
          return {
            safe: false,
            reason: cfg.output.fallbackMessage,
            value: cfg.output.fallbackMessage,
            redacted: false,
            matchedTypes: ['output_rule'],
          };
        }
      } else {
        const masked = redactByStageRules(current, cfg.output);
        if (masked.redacted) {
          current = masked.text;
          redacted = true;
          matchedTypes.add('output_rule');
        }
      }
    }

    // 2. 执行输出 PII 自动脱敏
    if (cfg.pii.enabled && cfg.pii.scopes.includes('output')) {
      const piiRes = redactText(current, cfg.pii);
      if (piiRes.redacted) {
        current = piiRes.value;
        redacted = true;
        for (const t of piiRes.matchedTypes) matchedTypes.add(t);
      }
    }

    return {
      safe: true,
      value: current,
      redacted,
      matchedTypes: [...matchedTypes],
    };
  }

  /**
   * 检测工具/技能调用入参
   */
  inspectToolInput(input: unknown): GuardrailCheckResult {
    const cfg = resolveGuardrailConfig(this.config);
    if (!cfg.toolInput.enabled) {
      return { safe: true };
    }
    const text = stringifyForInspection(input);
    const res = matchRuleSet(text, cfg.toolInput);
    if (!res.safe) {
      return {
        safe: false,
        reason: cfg.toolInput.fallbackMessage,
      };
    }
    return { safe: true };
  }

  /**
   * 检测并按需脱敏工具/技能输出（支持字符串及任意结构化 JSON 对象）
   */
  inspectToolOutput<T>(output: T): GuardrailInspectionResult<T> {
    const cfg = resolveGuardrailConfig(this.config);
    const applyPii = cfg.pii.enabled && cfg.pii.scopes.includes('toolOutput');
    if (!cfg.toolOutput.enabled && !applyPii) {
      return { safe: true, value: output, redacted: false, matchedTypes: [] };
    }

    let current: T = output;
    let redacted = false;
    const matchedTypes = new Set<string>();

    if (cfg.toolOutput.enabled) {
      if (cfg.toolOutput.action === 'block') {
        const res = matchRuleSet(stringifyForInspection(current), cfg.toolOutput);
        if (!res.safe) {
          return {
            safe: false,
            reason: cfg.toolOutput.fallbackMessage,
            value: current,
            redacted: false,
            matchedTypes: ['tool_output_rule'],
          };
        }
      } else {
        const masked = redactValueByStageRules(current, cfg.toolOutput);
        if (masked.redacted) {
          current = masked.value;
          redacted = true;
          matchedTypes.add('tool_output_rule');
        }
      }
    }

    if (applyPii) {
      const piiRes = redactValue(current, cfg.pii);
      if (piiRes.redacted) {
        current = piiRes.value;
        redacted = true;
        for (const t of piiRes.matchedTypes) matchedTypes.add(t);
      }
    }

    return {
      safe: true,
      value: current,
      redacted,
      matchedTypes: [...matchedTypes],
    };
  }
}
