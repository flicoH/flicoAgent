/**
 * 安全护栏规则配置契约 (GuardrailRuleSet)
 */
export interface GuardrailRuleSet {
  /** 违禁关键词黑名单，只要内容中包含任一关键词即判定违规 */
  blockedKeywords?: string[];
  /** 违禁正则表达式模式黑名单（支持字符串或 RegExp 实例），只要内容匹配任一模式即判定违规 */
  blockedPatterns?: Array<string | RegExp>;
}

export type PiiType = 'phone' | 'idCard' | 'email' | 'bankCard' | 'secret' | 'ip';

export type PiiRedactionMode = 'mask' | 'tag';

export type PiiScope = 'input' | 'output' | 'toolOutput';

export interface PiiCustomRule {
  /** 自定义规则名称（同时用于命中类型上报与默认占位标签） */
  name: string;
  /** 匹配正则表达式或正则字符串 */
  pattern: string | RegExp;
  /** 可选替换文本，缺省按 [REDACTED_<NAME>] 替换 */
  replacement?: string;
}

export interface PiiRedactionOptions {
  /** 是否启用 PII 敏感信息自动脱敏，默认 false */
  enabled?: boolean;
  /** 启用的内置敏感类型列表，默认 ['phone', 'idCard', 'email', 'bankCard', 'secret'] */
  types?: PiiType[];
  /** 脱敏风格：'mask'（局部打码，默认）或 'tag'（统一 [REDACTED_*] 标签） */
  mode?: PiiRedactionMode;
  /** 生效阶段范围，默认 ['output', 'toolOutput'] */
  scopes?: PiiScope[];
  /** 业务自定义脱敏规则 */
  custom?: PiiCustomRule[];
}

export type GuardrailStageAction = 'block' | 'redact';

export interface GuardrailStageOptions extends GuardrailRuleSet {
  /** 是否显式启用本阶段护栏（若配置了 blockedKeywords 或 blockedPatterns 且未显式设 false 则自动启用） */
  enabled?: boolean;
  /** 违规处置动作：'block'（阻断，默认）或 'redact'（对命中词/模式打码放行） */
  action?: GuardrailStageAction;
  /** 阻断时返回给调用方的安全兜底文案 */
  fallbackMessage?: string;
  /** action='redact' 时的替换掩码，默认 '[REDACTED]' */
  redactReplacement?: string;
}

/**
 * 完整安全护栏配置（ai.guardrail）
 */
export interface GuardrailConfig extends GuardrailRuleSet {
  /** 兼容旧版嵌套规则声明 */
  rules?: GuardrailRuleSet;
  /** 模型输出护栏配置 */
  output?: GuardrailStageOptions;
  /** 工具/技能输出护栏配置 */
  toolOutput?: GuardrailStageOptions;
  /** 工具/技能入参护栏配置 */
  toolInput?: GuardrailStageOptions;
  /** PII 敏感信息自动脱敏配置 */
  pii?: PiiRedactionOptions;
}

/**
 * 安全护栏检测结果契约 (GuardrailCheckResult)
 */
export interface GuardrailCheckResult {
  /** 是否安全通过：true 表示安全无违规，false 表示被拦截 */
  safe: boolean;
  /** 被拦截时的拒绝原因或触发规则描述 */
  reason?: string;
}

export interface PiiRedactionResult<T = string> {
  value: T;
  redacted: boolean;
  matchedTypes: string[];
  count: number;
}

export interface GuardrailInspectionResult<T = string> {
  /** 是否允许放行（false 表示触发 block 拦截） */
  safe: boolean;
  /** 拦截时的安全原因或兜底文案 */
  reason?: string;
  /** 放行后（可能已脱敏）的内容 */
  value: T;
  /** 是否发生了 PII 脱敏或 redact 掩码替换 */
  redacted: boolean;
  /** 触发脱敏的类型列表 */
  matchedTypes: string[];
}
