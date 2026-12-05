import { Inject, Injectable, OnModuleDestroy, Optional } from '@nestjs/common';
import { ConfigService } from '../../config/config.service';
import type { CostEstimate, ModelCallPurpose, RunStatus, Step, TokenUsage, TraceRun } from '../contracts';
import { TRACE_STORE, type TraceStore } from '../store/store.interface';
import { resolveObservabilityConfig } from './load-observability-config';
import type {
  AgentObservabilityMetrics,
  LatencySummary,
  ObservabilityConfigSummary,
  ObservabilityMetricsSnapshot,
  OtelAttributeValue,
  OtelSpan,
  OtelSpanExporter,
  OtelTraceContext,
  ResolvedObservabilityConfig,
} from './observability.interface';
import {
  buildStepSpan,
  generateSpanId,
  generateTraceId,
  msToUnixNano,
} from './otel-span';
import { OtlpHttpSpanExporter } from './otlp-exporter';

const MAX_LATENCY_SAMPLES = 500;
const GLOBAL_SCOPE_KEY = '__global__';

interface ScopedBuckets {
  runsTotal: number;
  runsSucceeded: number;
  runsFailed: number;
  runsCancelled: number;
  runsWaitingApproval: number;
  guardrailBlocked: number;
  stepsTotal: number;
  stepsByType: Map<string, number>;
  toolErrors: number;
  fallbacks: number;
  delegations: number;
  ragRetrievals: number;
  tokensInput: number;
  tokensOutput: number;
  tokensTotal: number;
  costTotal: number;
  costByCurrency: Map<string, number>;
  runDurations: number[];
  modelDurations: number[];
  byAgent: Map<string, AgentBucket>;
}

interface AgentBucket {
  runsTotal: number;
  runsSucceeded: number;
  runsFailed: number;
  runsCancelled: number;
  runsWaitingApproval: number;
  tokensInput: number;
  tokensOutput: number;
  tokensTotal: number;
  costTotal: number;
  runDurations: number[];
  modelDurations: number[];
}

function createScopedBuckets(): ScopedBuckets {
  return {
    runsTotal: 0,
    runsSucceeded: 0,
    runsFailed: 0,
    runsCancelled: 0,
    runsWaitingApproval: 0,
    guardrailBlocked: 0,
    stepsTotal: 0,
    stepsByType: new Map(),
    toolErrors: 0,
    fallbacks: 0,
    delegations: 0,
    ragRetrievals: 0,
    tokensInput: 0,
    tokensOutput: 0,
    tokensTotal: 0,
    costTotal: 0,
    costByCurrency: new Map(),
    runDurations: [],
    modelDurations: [],
    byAgent: new Map(),
  };
}

function createAgentBucket(): AgentBucket {
  return {
    runsTotal: 0,
    runsSucceeded: 0,
    runsFailed: 0,
    runsCancelled: 0,
    runsWaitingApproval: 0,
    tokensInput: 0,
    tokensOutput: 0,
    tokensTotal: 0,
    costTotal: 0,
    runDurations: [],
    modelDurations: [],
  };
}

function pushSample(samples: number[], value: number): void {
  if (!Number.isFinite(value) || value < 0) return;
  if (samples.length >= MAX_LATENCY_SAMPLES) {
    samples.shift();
  }
  samples.push(Math.round(value));
}

function summarizeLatency(samples: readonly number[]): LatencySummary {
  if (!samples.length) {
    return { count: 0, avgMs: 0, p50Ms: 0, p95Ms: 0, p99Ms: 0, maxMs: 0 };
  }
  const sorted = [...samples].sort((a, b) => a - b);
  const sum = sorted.reduce((acc, v) => acc + v, 0);
  const percentile = (p: number) => {
    const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
    return sorted[idx];
  };
  return {
    count: sorted.length,
    avgMs: Math.round(sum / sorted.length),
    p50Ms: percentile(50),
    p95Ms: percentile(95),
    p99Ms: percentile(99),
    maxMs: sorted[sorted.length - 1],
  };
}

function escapePromLabel(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n');
}

function roundCost(value: number): number {
  return Number(value.toFixed(6));
}

export interface StartRunSpanParams {
  runId: string;
  agent: string;
  threadId: string;
  scope?: string;
  parentContext?: OtelTraceContext;
  parentSpanId?: string;
  delegationDepth?: number;
  /** 审批恢复延续的既有 Trace 上下文与已记账 Token 基线 */
  resumeFrom?: {
    traceId: string;
    rootSpanId: string;
    sampled: boolean;
    startedAtMs: number;
    reportedUsage?: TokenUsage;
  };
}

export interface FinishRunSpanParams {
  status: RunStatus;
  approvalId?: string;
  usage?: TokenUsage;
  cost?: CostEstimate;
  modelDurationMs?: number;
  errorCode?: string;
  errorMessage?: string;
  inputPreview?: string;
  outputPreview?: string;
  delegationDepth?: number;
}

export interface RecordChatSpanParams {
  model: string;
  purpose?: ModelCallPurpose;
  scope?: string;
  parentContext?: OtelTraceContext;
  /** 若该辅助调用的 Token/Cost 已计入对应 Run 汇总中，则避免重复计入全局 Token/Cost 聚合桶 */
  accountedInRun?: boolean;
  startedAtMs: number;
  endedAtMs: number;
  usage?: TokenUsage;
  cost?: CostEstimate;
  stream?: boolean;
  errorMessage?: string;
  inputPreview?: string;
  outputPreview?: string;
}

export interface SpanListQuery {
  scope?: string;
  traceId?: string;
  runId?: string;
  limit?: number;
}

interface WaitingRunEntry {
  agent: string;
  scope?: string;
  approvalId?: string;
}

const WAITING_RUN_OWNERS = new Map<string, Set<TelemetryService>>();

function registerWaitingOwner(runId: string, owner: TelemetryService): void {
  let owners = WAITING_RUN_OWNERS.get(runId);
  if (!owners) {
    owners = new Set();
    WAITING_RUN_OWNERS.set(runId, owners);
  }
  owners.add(owner);
}

function unregisterWaitingOwner(runId: string, owner: TelemetryService): void {
  const owners = WAITING_RUN_OWNERS.get(runId);
  if (!owners) return;
  owners.delete(owner);
  if (owners.size === 0) {
    WAITING_RUN_OWNERS.delete(runId);
  }
}

/**
 * OpenTelemetry（GenAI 规范）可观测性与聚合统计服务 (TelemetryService)
 */
@Injectable()
export class TelemetryService implements OnModuleDestroy {
  private readonly resolved: ResolvedObservabilityConfig;
  private readonly otlpExporter?: OtlpHttpSpanExporter;
  private readonly customExporter?: OtelSpanExporter;
  private readonly recentSpans: OtelSpan[] = [];
  private readonly bucketsByScope = new Map<string, ScopedBuckets>();
  private readonly waitingRuns = new Map<string, WaitingRunEntry>();
  private traceLoader?: (runId: string) => Promise<TraceRun | null>;
  private readonly startedAt = new Date().toISOString();
  private updatedAt = this.startedAt;

  constructor(
    private readonly config: ConfigService,
    @Optional() @Inject(TRACE_STORE) traceStore?: TraceStore,
  ) {
    this.resolved = resolveObservabilityConfig(this.config);
    if (traceStore && typeof traceStore.load === 'function') {
      this.traceLoader = runId => traceStore.load(runId);
    }
    if (this.resolved.enabled && this.resolved.otlp) {
      this.otlpExporter = new OtlpHttpSpanExporter(this.resolved.otlp, {
        serviceName: this.resolved.serviceName,
        serviceVersion: this.resolved.serviceVersion,
        environment: this.resolved.environment,
      });
    }
    if (this.resolved.enabled && this.resolved.exporter) {
      this.customExporter = this.resolved.exporter;
    }
  }

  /**
   * 绑定共享 Trace 读取器，供跨进程/跨副本场景校准已转移的 waiting_approval 计数。
   */
  bindTraceLoader(loader: (runId: string) => Promise<TraceRun | null>): void {
    if (typeof loader === 'function') {
      this.traceLoader = loader;
    }
  }

  isEnabled(): boolean {
    return this.resolved.enabled;
  }

  getPublicSummary(): ObservabilityConfigSummary {
    return {
      enabled: this.resolved.enabled,
      serviceName: this.resolved.serviceName,
      sampleRate: this.resolved.sampleRate,
      captureContent: this.resolved.captureContent,
      otlpEnabled: Boolean(this.otlpExporter),
      prometheusEnabled: this.resolved.prometheus.enabled,
      hasCustomExporter: Boolean(this.customExporter),
    };
  }

  startRunContext(params: StartRunSpanParams): OtelTraceContext | undefined {
    if (!this.resolved.enabled) {
      return undefined;
    }
    const now = Date.now();
    if (params.resumeFrom) {
      this.releaseOtherWaitingOwners(params.runId);
      return {
        traceId: params.resumeFrom.traceId,
        spanId: generateSpanId(),
        parentSpanId: params.resumeFrom.rootSpanId,
        sampled: params.resumeFrom.sampled,
        runId: params.runId,
        agent: params.agent,
        threadId: params.threadId,
        scope: params.scope,
        startedAtMs: now,
        lastStepEndedAtMs: now,
        resumed: true,
        ...(params.resumeFrom.reportedUsage ? { reportedUsage: { ...params.resumeFrom.reportedUsage } } : {}),
      };
    }
    const sampled = params.parentContext
      ? params.parentContext.sampled
      : (this.resolved.sampleRate >= 1 || Math.random() < this.resolved.sampleRate);
    return {
      traceId: params.parentContext?.traceId ?? generateTraceId(),
      spanId: generateSpanId(),
      parentSpanId: params.parentSpanId ?? params.parentContext?.spanId,
      sampled,
      runId: params.runId,
      agent: params.agent,
      threadId: params.threadId,
      scope: params.scope,
      startedAtMs: now,
      lastStepEndedAtMs: now,
    };
  }

  /**
   * 通知审批已被当前副本领取：立即释放其他同进程副本上的待审批归属计数，避免跨副本重复或滞留。
   */
  notifyApprovalClaimed(runId: string): void {
    if (!this.resolved.enabled || !runId) {
      return;
    }
    this.releaseOtherWaitingOwners(runId);
  }

  /**
   * 根据从共享存储观测到的最新运行快照，同步清除本副本已转移至其他副本的 waiting_approval 计数。
   */
  syncObservedRun(run: Pick<TraceRun, 'runId' | 'status' | 'approval'> | null | undefined): void {
    if (!this.resolved.enabled || !run?.runId) {
      return;
    }
    const entry = this.waitingRuns.get(run.runId);
    if (!entry) {
      return;
    }
    if (run.status !== 'waiting_approval' || (entry.approvalId && run.approval?.id !== entry.approvalId)) {
      this.releaseTransferredWaitingRun(run.runId);
    }
  }

  /**
   * 通过共享 TraceStore 对账本副本所有处于 waiting_approval 的运行，
   * 清除已在其他进程/副本被审批恢复或取消的待审批计数。
   */
  async reconcileWaitingRuns(): Promise<void> {
    if (!this.resolved.enabled || this.waitingRuns.size === 0 || !this.traceLoader) {
      return;
    }
    const entries = [...this.waitingRuns.entries()];
    await Promise.all(entries.map(async ([runId, entry]) => {
      try {
        const latest = await this.traceLoader!(runId);
        if (!latest || latest.status !== 'waiting_approval' || (entry.approvalId && latest.approval?.id !== entry.approvalId)) {
          this.releaseTransferredWaitingRun(runId);
        }
      } catch {
        // 忽略单次共享存储查询抖动，保留当前观测值待下次对账
      }
    }));
  }

  /**
   * 当处于 waiting_approval 的运行被取消时，将等待中计数平滑迁移为 cancelled（跨副本取消时补齐本副本运行总数并释放原暂停副本的待批计数）。
   */
  recordWaitingRunCancelled(params: { runId?: string; agent: string; scope?: string }): void {
    if (!this.resolved.enabled) {
      return;
    }
    this.updatedAt = new Date().toISOString();
    let ownedWaiting = false;
    if (params.runId) {
      if (this.waitingRuns.has(params.runId)) {
        ownedWaiting = true;
        this.waitingRuns.delete(params.runId);
        unregisterWaitingOwner(params.runId, this);
      } else {
        this.releaseOtherWaitingOwners(params.runId);
      }
    }

    for (const bucket of this.getOrCreateBuckets(params.scope)) {
      const agentBucket = bucket.byAgent.get(params.agent) ?? createAgentBucket();
      bucket.byAgent.set(params.agent, agentBucket);

      if (ownedWaiting) {
        if (bucket.runsWaitingApproval > 0) bucket.runsWaitingApproval--;
        if (agentBucket.runsWaitingApproval > 0) agentBucket.runsWaitingApproval--;
      } else if (params.runId) {
        bucket.runsTotal++;
        agentBucket.runsTotal++;
      } else {
        if (bucket.runsWaitingApproval > 0) bucket.runsWaitingApproval--;
        else bucket.runsTotal++;
        if (agentBucket.runsWaitingApproval > 0) agentBucket.runsWaitingApproval--;
        else agentBucket.runsTotal++;
      }
      bucket.runsCancelled++;
      agentBucket.runsCancelled++;
    }
  }

  /**
   * 为委派子调用预先生成稳定的父 Span ID，保证子 Agent 根 Span 的 parentSpanId 精准指向委派步骤 Span。
   */
  allocateSpanId(): string {
    return generateSpanId();
  }

  recordStepSpan(
    context: OtelTraceContext | undefined,
    step: Step,
    options?: { retrieveToolName?: string; spanId?: string; startTimeMs?: number },
  ): OtelSpan | undefined {
    if (!this.resolved.enabled || !context) {
      return undefined;
    }
    const now = Date.now();
    const stepTimeMs = Date.parse(step.timestamp);
    const endTimeMs = Number.isFinite(stepTimeMs) && stepTimeMs >= context.startedAtMs ? stepTimeMs : now;
    const derivedStart = options?.startTimeMs
      ?? (typeof step.modelDurationMs === 'number' && step.modelDurationMs > 0
        ? Math.max(context.startedAtMs, endTimeMs - step.modelDurationMs)
        : context.lastStepEndedAtMs);
    context.lastStepEndedAtMs = Math.max(context.lastStepEndedAtMs, endTimeMs);

    this.updateStepMetrics(context.scope, step, options?.retrieveToolName ?? 'retrieve');

    if (!context.sampled) {
      return undefined;
    }

    const span = buildStepSpan({
      traceId: context.traceId,
      parentSpanId: context.spanId,
      spanId: options?.spanId,
      runId: context.runId,
      agent: context.agent,
      scope: context.scope,
      step,
      startTimeMs: derivedStart,
      endTimeMs,
      retrieveToolName: options?.retrieveToolName,
      captureContent: this.resolved.captureContent,
    });
    this.emitSpan(span);
    return span;
  }

  finishRunContext(
    context: OtelTraceContext | undefined,
    params: FinishRunSpanParams,
  ): OtelSpan | undefined {
    if (!this.resolved.enabled || !context) {
      return undefined;
    }
    const endedAtMs = Date.now();
    const durationMs = Math.max(0, Math.round(endedAtMs - context.startedAtMs));
    this.updateRunMetrics(context, params, durationMs);

    if (!context.sampled) {
      return undefined;
    }

    const attributes: Record<string, OtelAttributeValue> = {
      'gen_ai.operation.name': 'invoke_agent',
      'gen_ai.agent.name': context.agent,
      'gen_ai.conversation.id': context.threadId,
      'flico.run.id': context.runId,
      'flico.run.status': params.status,
      ...(context.resumed ? { 'flico.run.resumed': true } : {}),
      ...(context.scope ? { 'flico.scope': context.scope } : {}),
      ...(typeof params.delegationDepth === 'number' ? { 'flico.delegation.depth': params.delegationDepth } : {}),
      ...(typeof params.modelDurationMs === 'number' ? { 'flico.run.model_duration_ms': params.modelDurationMs } : {}),
    };

    if (params.usage) {
      attributes['gen_ai.usage.input_tokens'] = params.usage.inputTokens;
      attributes['gen_ai.usage.output_tokens'] = params.usage.outputTokens;
      attributes['flico.usage.total_tokens'] = params.usage.totalTokens;
    }
    if (params.cost) {
      attributes['flico.cost.total'] = params.cost.totalCost;
      attributes['flico.cost.currency'] = params.cost.currency;
    }
    if (params.errorCode) {
      attributes['error.type'] = params.errorCode;
    }
    if (this.resolved.captureContent) {
      if (params.inputPreview) attributes['gen_ai.prompt'] = params.inputPreview.slice(0, 2048);
      if (params.outputPreview) attributes['gen_ai.completion'] = params.outputPreview.slice(0, 2048);
    }

    const isError = params.status === 'failed' || params.status === 'interrupted';
    const span: OtelSpan = {
      traceId: context.traceId,
      spanId: context.spanId,
      ...(context.parentSpanId ? { parentSpanId: context.parentSpanId } : {}),
      name: `invoke_agent ${context.agent}`,
      kind: context.parentSpanId ? 'INTERNAL' : 'SERVER',
      startTimeUnixNano: msToUnixNano(context.startedAtMs),
      endTimeUnixNano: msToUnixNano(endedAtMs),
      durationMs,
      attributes,
      status: {
        code: isError ? 'ERROR' : 'OK',
        ...(isError && params.errorMessage ? { message: params.errorMessage } : {}),
      },
      ...(context.scope ? { scope: context.scope } : {}),
    };

    this.emitSpan(span);
    return span;
  }

  recordChatSpan(params: RecordChatSpanParams): OtelSpan | undefined {
    if (!this.resolved.enabled) {
      return undefined;
    }
    const durationMs = Math.max(0, Math.round(params.endedAtMs - params.startedAtMs));
    if (!params.accountedInRun) {
      this.updateChatMetrics(params, durationMs);
    }

    const shouldSample = params.parentContext
      ? params.parentContext.sampled
      : (this.resolved.sampleRate >= 1 || Math.random() < this.resolved.sampleRate);
    if (!shouldSample) {
      return undefined;
    }

    const attributes: Record<string, OtelAttributeValue> = {
      'gen_ai.operation.name': 'chat',
      'gen_ai.system': 'openai',
      'gen_ai.request.model': params.model,
      'gen_ai.response.model': params.model,
      ...(params.purpose ? { 'flico.model.purpose': params.purpose } : {}),
      ...(params.stream ? { 'flico.chat.stream': true } : {}),
      ...(params.scope ? { 'flico.scope': params.scope } : {}),
      ...(params.parentContext?.runId ? { 'flico.run.id': params.parentContext.runId } : {}),
    };
    if (params.usage) {
      attributes['gen_ai.usage.input_tokens'] = params.usage.inputTokens;
      attributes['gen_ai.usage.output_tokens'] = params.usage.outputTokens;
      attributes['flico.usage.total_tokens'] = params.usage.totalTokens;
    }
    if (params.cost) {
      attributes['flico.cost.total'] = params.cost.totalCost;
      attributes['flico.cost.currency'] = params.cost.currency;
    }
    if (this.resolved.captureContent) {
      if (params.inputPreview) attributes['gen_ai.prompt'] = params.inputPreview.slice(0, 2048);
      if (params.outputPreview) attributes['gen_ai.completion'] = params.outputPreview.slice(0, 2048);
    }

    const span: OtelSpan = {
      traceId: params.parentContext?.traceId ?? generateTraceId(),
      spanId: generateSpanId(),
      ...(params.parentContext?.spanId ? { parentSpanId: params.parentContext.spanId } : {}),
      name: params.purpose ? `chat.${params.purpose} ${params.model}` : `chat ${params.model}`,
      kind: 'CLIENT',
      startTimeUnixNano: msToUnixNano(params.startedAtMs),
      endTimeUnixNano: msToUnixNano(params.endedAtMs),
      durationMs,
      attributes,
      status: params.errorMessage
        ? { code: 'ERROR', message: params.errorMessage }
        : { code: 'OK' },
      ...(params.scope ? { scope: params.scope } : {}),
    };

    this.emitSpan(span);
    return span;
  }

  getMetrics(scope?: string): ObservabilityMetricsSnapshot {
    const key = scope ?? GLOBAL_SCOPE_KEY;
    const bucket = this.bucketsByScope.get(key) ?? createScopedBuckets();
    const byType: Record<string, number> = {};
    for (const [type, count] of bucket.stepsByType.entries()) {
      byType[type] = count;
    }
    const byCurrency: Record<string, number> = {};
    for (const [currency, amount] of bucket.costByCurrency.entries()) {
      byCurrency[currency] = roundCost(amount);
    }
    const byAgent: AgentObservabilityMetrics[] = [...bucket.byAgent.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([agent, stats]) => ({
        agent,
        runsTotal: stats.runsTotal,
        runsSucceeded: stats.runsSucceeded,
        runsFailed: stats.runsFailed,
        runsCancelled: stats.runsCancelled,
        runsWaitingApproval: stats.runsWaitingApproval,
        tokensInput: stats.tokensInput,
        tokensOutput: stats.tokensOutput,
        tokensTotal: stats.tokensTotal,
        costTotal: roundCost(stats.costTotal),
        runDuration: summarizeLatency(stats.runDurations),
        modelDuration: summarizeLatency(stats.modelDurations),
      }));

    return {
      enabled: this.resolved.enabled,
      serviceName: this.resolved.serviceName,
      startedAt: this.startedAt,
      updatedAt: this.updatedAt,
      runs: {
        total: bucket.runsTotal,
        succeeded: bucket.runsSucceeded,
        failed: bucket.runsFailed,
        cancelled: bucket.runsCancelled,
        waitingApproval: bucket.runsWaitingApproval,
        guardrailBlocked: bucket.guardrailBlocked,
      },
      steps: {
        total: bucket.stepsTotal,
        byType,
        toolErrors: bucket.toolErrors,
        fallbacks: bucket.fallbacks,
        delegations: bucket.delegations,
        ragRetrievals: bucket.ragRetrievals,
      },
      tokens: {
        input: bucket.tokensInput,
        output: bucket.tokensOutput,
        total: bucket.tokensTotal,
      },
      cost: {
        total: roundCost(bucket.costTotal),
        byCurrency,
      },
      latency: {
        runDuration: summarizeLatency(bucket.runDurations),
        modelDuration: summarizeLatency(bucket.modelDurations),
      },
      byAgent,
      ...(this.otlpExporter ? { exporter: this.otlpExporter.getStats() } : {}),
    };
  }

  renderPrometheus(scope?: string): string {
    const metrics = this.getMetrics(scope);
    const p = this.resolved.prometheus.prefix;
    const lines: string[] = [];

    lines.push(`# HELP ${p}_runs_total Total number of Agent runs by status.`);
    lines.push(`# TYPE ${p}_runs_total counter`);
    lines.push(`${p}_runs_total{status="succeeded"} ${metrics.runs.succeeded}`);
    lines.push(`${p}_runs_total{status="failed"} ${metrics.runs.failed}`);
    lines.push(`${p}_runs_total{status="cancelled"} ${metrics.runs.cancelled}`);
    lines.push(`${p}_runs_total{status="waiting_approval"} ${metrics.runs.waitingApproval}`);

    lines.push(`# HELP ${p}_guardrail_blocked_total Total number of guardrail interceptions.`);
    lines.push(`# TYPE ${p}_guardrail_blocked_total counter`);
    lines.push(`${p}_guardrail_blocked_total ${metrics.runs.guardrailBlocked}`);

    lines.push(`# HELP ${p}_tokens_total Total LLM tokens consumed by direction.`);
    lines.push(`# TYPE ${p}_tokens_total counter`);
    lines.push(`${p}_tokens_total{direction="input"} ${metrics.tokens.input}`);
    lines.push(`${p}_tokens_total{direction="output"} ${metrics.tokens.output}`);
    lines.push(`${p}_tokens_total{direction="total"} ${metrics.tokens.total}`);

    lines.push(`# HELP ${p}_cost_total Estimated cumulative LLM cost by currency.`);
    lines.push(`# TYPE ${p}_cost_total counter`);
    const currencies = Object.entries(metrics.cost.byCurrency);
    if (currencies.length === 0) {
      lines.push(`${p}_cost_total{currency="USD"} 0`);
    } else {
      for (const [currency, amount] of currencies) {
        lines.push(`${p}_cost_total{currency="${escapePromLabel(currency)}"} ${amount}`);
      }
    }

    lines.push(`# HELP ${p}_steps_total Total execution steps recorded by type.`);
    lines.push(`# TYPE ${p}_steps_total counter`);
    for (const [type, count] of Object.entries(metrics.steps.byType)) {
      lines.push(`${p}_steps_total{type="${escapePromLabel(type)}"} ${count}`);
    }
    lines.push(`${p}_tool_errors_total ${metrics.steps.toolErrors}`);
    lines.push(`${p}_fallbacks_total ${metrics.steps.fallbacks}`);
    lines.push(`${p}_delegations_total ${metrics.steps.delegations}`);
    lines.push(`${p}_rag_retrievals_total ${metrics.steps.ragRetrievals}`);

    lines.push(`# HELP ${p}_run_duration_ms Agent run duration percentiles in milliseconds.`);
    lines.push(`# TYPE ${p}_run_duration_ms gauge`);
    lines.push(`${p}_run_duration_ms{quantile="0.5"} ${metrics.latency.runDuration.p50Ms}`);
    lines.push(`${p}_run_duration_ms{quantile="0.95"} ${metrics.latency.runDuration.p95Ms}`);
    lines.push(`${p}_run_duration_ms{quantile="0.99"} ${metrics.latency.runDuration.p99Ms}`);

    lines.push(`# HELP ${p}_agent_runs_total Per-agent run count.`);
    lines.push(`# TYPE ${p}_agent_runs_total counter`);
    for (const item of metrics.byAgent) {
      const label = escapePromLabel(item.agent);
      lines.push(`${p}_agent_runs_total{agent="${label}",status="succeeded"} ${item.runsSucceeded}`);
      lines.push(`${p}_agent_runs_total{agent="${label}",status="failed"} ${item.runsFailed}`);
    }

    if (metrics.exporter) {
      lines.push(`# HELP ${p}_otlp_exported_spans_total Total spans exported via OTLP.`);
      lines.push(`# TYPE ${p}_otlp_exported_spans_total counter`);
      lines.push(`${p}_otlp_exported_spans_total ${metrics.exporter.exportedSpans}`);
      lines.push(`${p}_otlp_export_errors_total ${metrics.exporter.exportErrors}`);
    }

    return `${lines.join('\n')}\n`;
  }

  listRecentSpans(query: SpanListQuery = {}): OtelSpan[] {
    const limit = Math.min(Math.max(1, query.limit ?? 50), this.resolved.maxRecentSpans);
    const filtered: OtelSpan[] = [];
    for (let i = this.recentSpans.length - 1; i >= 0 && filtered.length < limit; i--) {
      const span = this.recentSpans[i];
      if (query.scope !== undefined && span.scope !== query.scope) {
        continue;
      }
      if (query.traceId && span.traceId !== query.traceId) {
        continue;
      }
      if (query.runId && span.attributes['flico.run.id'] !== query.runId) {
        continue;
      }
      filtered.push(span);
    }
    return filtered;
  }

  async flush(): Promise<void> {
    const tasks: Promise<unknown>[] = [];
    if (this.otlpExporter) {
      tasks.push(this.otlpExporter.flush());
    }
    if (this.customExporter?.flush) {
      tasks.push(Promise.resolve(this.customExporter.flush()));
    }
    await Promise.allSettled(tasks);
  }

  async onModuleDestroy(): Promise<void> {
    for (const runId of this.waitingRuns.keys()) {
      unregisterWaitingOwner(runId, this);
    }
    this.waitingRuns.clear();
    const tasks: Promise<unknown>[] = [];
    if (this.otlpExporter) {
      tasks.push(this.otlpExporter.shutdown());
    }
    if (this.customExporter?.shutdown) {
      tasks.push(Promise.resolve(this.customExporter.shutdown()));
    } else if (this.customExporter?.flush) {
      tasks.push(Promise.resolve(this.customExporter.flush()));
    }
    await Promise.allSettled(tasks);
  }

  private emitSpan(span: OtelSpan): void {
    if (this.recentSpans.length >= this.resolved.maxRecentSpans) {
      this.recentSpans.shift();
    }
    this.recentSpans.push(span);
    this.updatedAt = new Date().toISOString();

    if (this.otlpExporter) {
      this.otlpExporter.export([span]);
    }
    if (this.customExporter) {
      try {
        const res = this.customExporter.export([span]);
        if (res && typeof (res as Promise<void>).catch === 'function') {
          void (res as Promise<void>).catch(() => undefined);
        }
      } catch {
        // 自定义导出器异常不中断主运行
      }
    }
  }

  private getOrCreateBuckets(scope?: string): ScopedBuckets[] {
    const targets: ScopedBuckets[] = [];
    const globalBucket = this.bucketsByScope.get(GLOBAL_SCOPE_KEY) ?? createScopedBuckets();
    this.bucketsByScope.set(GLOBAL_SCOPE_KEY, globalBucket);
    targets.push(globalBucket);

    if (scope !== undefined) {
      const scoped = this.bucketsByScope.get(scope) ?? createScopedBuckets();
      this.bucketsByScope.set(scope, scoped);
      targets.push(scoped);
    }
    return targets;
  }

  private updateStepMetrics(scope: string | undefined, step: Step, retrieveToolName: string): void {
    this.updatedAt = new Date().toISOString();
    for (const bucket of this.getOrCreateBuckets(scope)) {
      bucket.stepsTotal++;
      bucket.stepsByType.set(step.type, (bucket.stepsByType.get(step.type) ?? 0) + 1);
      if (step.type === 'guardrail') {
        bucket.guardrailBlocked++;
      } else if (step.type === 'fallback') {
        bucket.fallbacks++;
      } else if (step.type === 'tool' || step.type === 'skill' || step.type === 'observe') {
        if (step.error) bucket.toolErrors++;
        if (step.type === 'tool' && step.name === 'agent-delegate') bucket.delegations++;
        if (step.type === 'tool' && step.name === retrieveToolName) bucket.ragRetrievals++;
      }
    }
  }

  private releaseOtherWaitingOwners(runId: string): void {
    const owners = WAITING_RUN_OWNERS.get(runId);
    if (!owners) return;
    for (const owner of [...owners]) {
      if (owner !== this) {
        owner.releaseTransferredWaitingRun(runId);
      }
    }
  }

  private releaseTransferredWaitingRun(runId: string): void {
    const entry = this.waitingRuns.get(runId);
    if (!entry) return;
    this.waitingRuns.delete(runId);
    unregisterWaitingOwner(runId, this);
    this.updatedAt = new Date().toISOString();
    for (const bucket of this.getOrCreateBuckets(entry.scope)) {
      if (bucket.runsWaitingApproval > 0) bucket.runsWaitingApproval--;
      if (bucket.runsTotal > 0) bucket.runsTotal--;
      const agentBucket = bucket.byAgent.get(entry.agent);
      if (agentBucket) {
        if (agentBucket.runsWaitingApproval > 0) agentBucket.runsWaitingApproval--;
        if (agentBucket.runsTotal > 0) agentBucket.runsTotal--;
      }
    }
  }

  private updateRunMetrics(
    context: OtelTraceContext,
    params: FinishRunSpanParams,
    durationMs: number,
  ): void {
    this.updatedAt = new Date().toISOString();
    const isResumed = Boolean(context.resumed);
    const ownedWaiting = this.waitingRuns.has(context.runId);
    if (ownedWaiting) {
      this.waitingRuns.delete(context.runId);
      unregisterWaitingOwner(context.runId, this);
    } else if (isResumed) {
      this.releaseOtherWaitingOwners(context.runId);
    }

    const deltaUsage: TokenUsage | undefined = params.usage
      ? (context.reportedUsage
        ? {
          inputTokens: Math.max(0, params.usage.inputTokens - context.reportedUsage.inputTokens),
          outputTokens: Math.max(0, params.usage.outputTokens - context.reportedUsage.outputTokens),
          totalTokens: Math.max(0, params.usage.totalTokens - context.reportedUsage.totalTokens),
        }
        : params.usage)
      : undefined;

    for (const bucket of this.getOrCreateBuckets(context.scope)) {
      const agentBucket = bucket.byAgent.get(context.agent) ?? createAgentBucket();
      bucket.byAgent.set(context.agent, agentBucket);

      if (ownedWaiting) {
        if (bucket.runsWaitingApproval > 0) bucket.runsWaitingApproval--;
        if (agentBucket.runsWaitingApproval > 0) agentBucket.runsWaitingApproval--;
      } else {
        bucket.runsTotal++;
        agentBucket.runsTotal++;
      }

      if (params.status === 'succeeded') {
        bucket.runsSucceeded++;
        agentBucket.runsSucceeded++;
      } else if (params.status === 'failed' || params.status === 'interrupted') {
        bucket.runsFailed++;
        agentBucket.runsFailed++;
      } else if (params.status === 'cancelled') {
        bucket.runsCancelled++;
        agentBucket.runsCancelled++;
      } else if (params.status === 'waiting_approval') {
        bucket.runsWaitingApproval++;
        agentBucket.runsWaitingApproval++;
      }

      if (deltaUsage && (deltaUsage.inputTokens || deltaUsage.outputTokens || deltaUsage.totalTokens)) {
        bucket.tokensInput += deltaUsage.inputTokens;
        bucket.tokensOutput += deltaUsage.outputTokens;
        bucket.tokensTotal += deltaUsage.totalTokens;
        agentBucket.tokensInput += deltaUsage.inputTokens;
        agentBucket.tokensOutput += deltaUsage.outputTokens;
        agentBucket.tokensTotal += deltaUsage.totalTokens;
      }

      if (params.cost) {
        bucket.costTotal += params.cost.totalCost;
        agentBucket.costTotal += params.cost.totalCost;
        bucket.costByCurrency.set(
          params.cost.currency,
          (bucket.costByCurrency.get(params.cost.currency) ?? 0) + params.cost.totalCost,
        );
      }

      pushSample(bucket.runDurations, durationMs);
      pushSample(agentBucket.runDurations, durationMs);
      if (typeof params.modelDurationMs === 'number') {
        pushSample(bucket.modelDurations, params.modelDurationMs);
        pushSample(agentBucket.modelDurations, params.modelDurationMs);
      }
    }

    if (params.status === 'waiting_approval') {
      this.waitingRuns.set(context.runId, {
        agent: context.agent,
        scope: context.scope,
        ...(params.approvalId ? { approvalId: params.approvalId } : {}),
      });
      registerWaitingOwner(context.runId, this);
    }
  }

  private updateChatMetrics(params: RecordChatSpanParams, durationMs: number): void {
    this.updatedAt = new Date().toISOString();
    for (const bucket of this.getOrCreateBuckets(params.scope)) {
      if (params.usage) {
        bucket.tokensInput += params.usage.inputTokens;
        bucket.tokensOutput += params.usage.outputTokens;
        bucket.tokensTotal += params.usage.totalTokens;
      }
      if (params.cost) {
        bucket.costTotal += params.cost.totalCost;
        bucket.costByCurrency.set(
          params.cost.currency,
          (bucket.costByCurrency.get(params.cost.currency) ?? 0) + params.cost.totalCost,
        );
      }
      pushSample(bucket.modelDurations, durationMs);
    }
  }
}
