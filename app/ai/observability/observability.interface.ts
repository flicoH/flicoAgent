export type OtelAttributeScalar = string | number | boolean;
export type OtelAttributeValue =
  | OtelAttributeScalar
  | readonly string[]
  | readonly number[]
  | readonly boolean[];

export type OtelSpanKind = 'INTERNAL' | 'SERVER' | 'CLIENT';
export type OtelSpanStatusCode = 'UNSET' | 'OK' | 'ERROR';

export interface OtelSpanEvent {
  name: string;
  timeUnixNano: string;
  attributes?: Record<string, OtelAttributeValue>;
}

/**
 * OpenTelemetry Span 数据结构（遵循 GenAI Semantic Conventions）
 */
export interface OtelSpan {
  traceId: string;
  spanId: string;
  parentSpanId?: string;
  name: string;
  kind: OtelSpanKind;
  startTimeUnixNano: string;
  endTimeUnixNano: string;
  durationMs: number;
  attributes: Record<string, OtelAttributeValue>;
  status: {
    code: OtelSpanStatusCode;
    message?: string;
  };
  events?: OtelSpanEvent[];
  /** 内部租户隔离作用域（OTLP 导出时仅作为脱敏属性，不跨租户泄露） */
  scope?: string;
}

/**
 * 业务自定义或测试用 Span 导出器契约
 */
export interface OtelSpanExporter {
  export(spans: readonly OtelSpan[]): Promise<void> | void;
  flush?(): Promise<void> | void;
  shutdown?(): Promise<void> | void;
}

export type OtelSpanExporterInput =
  | OtelSpanExporter
  | ((spans: readonly OtelSpan[]) => Promise<void> | void);

export interface OtlpExporterOptions {
  /** OTLP/HTTP JSON Traces 端点（如 http://localhost:4318/v1/traces 或 Langfuse /api/public/otel/v1/traces） */
  endpoint: string;
  /** 附加 HTTP 请求头（如 Authorization），对外配置摘要中永不回显 */
  headers?: Record<string, string>;
  /** 单次导出 HTTP 超时时间（毫秒），默认 10000 */
  timeoutMs?: number;
  /** 单批最大导出 Span 数，默认 32 */
  batchSize?: number;
  /** 定时批刷新间隔（毫秒），默认 5000 */
  flushIntervalMs?: number;
  /** 内存待发队列上限，超出丢弃最旧 Span，默认 1000 */
  maxQueueSize?: number;
  /** 遇到临时故障（5xx / 429 / 408 / 网络超时）时的最大重试次数，默认 3 */
  maxRetries?: number;
  /** 指数退避初始间隔（毫秒），默认 500 */
  retryDelayMs?: number;
  /** 指数退避最大间隔（毫秒），默认 10000 */
  maxRetryDelayMs?: number;
  /** 可选持久化导出缓冲文件路径（JSON），临时故障重试耗尽或停机时落盘，下次 flush/重启自动重放 */
  spoolPath?: string;
}

export interface PrometheusOptions {
  /** 是否开启 Prometheus 指标文本端点，默认与 observability.enabled 同步 */
  enabled?: boolean;
  /** 指标名称前缀，默认 'flico_agent' */
  prefix?: string;
}

export interface ObservabilityOptions {
  /** 是否启用可观测性采集；配置了 otlp.endpoint / exporter / prometheus.enabled 时默认自动启用 */
  enabled?: boolean;
  /** OTel resource service.name，默认 'flico-agent' */
  serviceName?: string;
  /** OTel resource service.version */
  serviceVersion?: string;
  /** OTel resource deployment.environment */
  environment?: string;
  /** 是否采集输入/输出正文内容到 Span 属性，默认 false（隐私优先） */
  captureContent?: boolean;
  /** Trace 采样率 [0, 1]，默认 1 */
  sampleRate?: number;
  /** 内存环形缓冲保留的最近 Span 数量，默认 200 */
  maxRecentSpans?: number;
  /** OTLP/HTTP JSON 导出器配置 */
  otlp?: OtlpExporterOptions;
  /** Prometheus 文本格式指标配置 */
  prometheus?: PrometheusOptions;
  /** 自定义 Span 导出器或回调函数 */
  exporter?: OtelSpanExporterInput;
}

export interface ResolvedObservabilityConfig {
  enabled: boolean;
  serviceName: string;
  serviceVersion: string;
  environment?: string;
  captureContent: boolean;
  sampleRate: number;
  maxRecentSpans: number;
  otlp?: {
    endpoint: string;
    headers: Record<string, string>;
    timeoutMs: number;
    batchSize: number;
    flushIntervalMs: number;
    maxQueueSize: number;
    maxRetries: number;
    retryDelayMs: number;
    maxRetryDelayMs: number;
    spoolPath?: string;
  };
  prometheus: {
    enabled: boolean;
    prefix: string;
  };
  exporter?: OtelSpanExporter;
}

export interface OtelTraceContext {
  traceId: string;
  spanId: string;
  parentSpanId?: string;
  sampled: boolean;
  runId: string;
  agent: string;
  threadId: string;
  scope?: string;
  startedAtMs: number;
  lastStepEndedAtMs: number;
  /** 审批恢复段标记：沿用同一 traceId 且避免重复累加 runsTotal 与历史段 Token */
  resumed?: boolean;
  /** 审批暂停前已记入聚合指标的累计 Token，恢复完成后仅累加增量部分 */
  reportedUsage?: {
    inputTokens: number;
    outputTokens: number;
    totalTokens: number;
  };
}

export interface LatencySummary {
  count: number;
  avgMs: number;
  p50Ms: number;
  p95Ms: number;
  p99Ms: number;
  maxMs: number;
}

export interface AgentObservabilityMetrics {
  agent: string;
  runsTotal: number;
  runsSucceeded: number;
  runsFailed: number;
  runsCancelled: number;
  runsWaitingApproval: number;
  tokensInput: number;
  tokensOutput: number;
  tokensTotal: number;
  costTotal: number;
  runDuration: LatencySummary;
  modelDuration: LatencySummary;
}

export interface OtlpExporterStats {
  exportedSpans: number;
  droppedSpans: number;
  exportErrors: number;
  pendingSpans: number;
  retriedBatches?: number;
  spooledSpans?: number;
  lastExportAt?: string;
  lastError?: string;
}

export interface ObservabilityMetricsSnapshot {
  enabled: boolean;
  serviceName: string;
  startedAt: string;
  updatedAt: string;
  runs: {
    total: number;
    succeeded: number;
    failed: number;
    cancelled: number;
    waitingApproval: number;
    guardrailBlocked: number;
  };
  steps: {
    total: number;
    byType: Record<string, number>;
    toolErrors: number;
    fallbacks: number;
    delegations: number;
    ragRetrievals: number;
  };
  tokens: {
    input: number;
    output: number;
    total: number;
  };
  cost: {
    total: number;
    byCurrency: Record<string, number>;
  };
  latency: {
    runDuration: LatencySummary;
    modelDuration: LatencySummary;
  };
  byAgent: AgentObservabilityMetrics[];
  exporter?: OtlpExporterStats;
}

export interface ObservabilityConfigSummary {
  enabled: boolean;
  serviceName: string;
  sampleRate: number;
  captureContent: boolean;
  otlpEnabled: boolean;
  prometheusEnabled: boolean;
  hasCustomExporter: boolean;
}
