import { randomBytes } from 'node:crypto';
import type { Step } from '../contracts';
import type {
  OtelAttributeValue,
  OtelSpan,
  OtelSpanKind,
  OtelSpanStatusCode,
} from './observability.interface';

const MAX_CONTENT_ATTR_CHARS = 2048;

export function generateTraceId(): string {
  return randomBytes(16).toString('hex');
}

export function generateSpanId(): string {
  return randomBytes(8).toString('hex');
}

export function msToUnixNano(ms: number): string {
  const safeMs = Number.isFinite(ms) ? Math.max(0, Math.round(ms)) : Date.now();
  return (BigInt(safeMs) * 1_000_000n).toString();
}

function truncateContent(value: unknown, maxChars = MAX_CONTENT_ATTR_CHARS): string {
  let text: string;
  if (typeof value === 'string') {
    text = value;
  } else {
    try {
      text = JSON.stringify(value) ?? String(value);
    } catch {
      text = String(value);
    }
  }
  return text.length > maxChars ? `${text.slice(0, maxChars)}…` : text;
}

const SPAN_KIND_NUM: Record<OtelSpanKind, number> = {
  INTERNAL: 1,
  SERVER: 2,
  CLIENT: 3,
};

const SPAN_STATUS_NUM: Record<OtelSpanStatusCode, number> = {
  UNSET: 0,
  OK: 1,
  ERROR: 2,
};

interface OtlpAnyValue {
  stringValue?: string;
  intValue?: string;
  doubleValue?: number;
  boolValue?: boolean;
  arrayValue?: { values: OtlpAnyValue[] };
}

interface OtlpKeyValue {
  key: string;
  value: OtlpAnyValue;
}

function toOtlpAnyValue(value: OtelAttributeValue): OtlpAnyValue {
  if (typeof value === 'string') {
    return { stringValue: value };
  }
  if (typeof value === 'boolean') {
    return { boolValue: value };
  }
  if (typeof value === 'number') {
    if (Number.isInteger(value) && Number.isSafeInteger(value)) {
      return { intValue: String(value) };
    }
    return { doubleValue: value };
  }
  if (Array.isArray(value)) {
    return {
      arrayValue: {
        values: value.map(item => toOtlpAnyValue(item)),
      },
    };
  }
  return { stringValue: String(value) };
}

function toOtlpAttributes(attributes: Record<string, OtelAttributeValue>): OtlpKeyValue[] {
  const result: OtlpKeyValue[] = [];
  for (const [key, value] of Object.entries(attributes)) {
    if (value === undefined || value === null) continue;
    result.push({ key, value: toOtlpAnyValue(value) });
  }
  return result;
}

export interface OtlpResourceInfo {
  serviceName: string;
  serviceVersion: string;
  environment?: string;
}

/**
 * 将内部 OtelSpan 数组序列化为标准 OTLP/HTTP JSON (ExportTraceServiceRequest)
 * 原生兼容 Jaeger、OpenTelemetry Collector、Langfuse (/api/public/otel/v1/traces) 与 Arize Phoenix。
 */
export function toOtlpExportRequest(
  spans: readonly OtelSpan[],
  resource: OtlpResourceInfo,
): Record<string, unknown> {
  const resourceAttrs: Record<string, OtelAttributeValue> = {
    'service.name': resource.serviceName,
    'service.version': resource.serviceVersion,
    'telemetry.sdk.name': '@flicoh/agent',
    'telemetry.sdk.language': 'nodejs',
    'telemetry.sdk.version': resource.serviceVersion,
    ...(resource.environment ? { 'deployment.environment': resource.environment } : {}),
  };

  return {
    resourceSpans: [
      {
        resource: {
          attributes: toOtlpAttributes(resourceAttrs),
        },
        scopeSpans: [
          {
            scope: {
              name: '@flicoh/agent',
              version: resource.serviceVersion,
            },
            spans: spans.map(span => ({
              traceId: span.traceId,
              spanId: span.spanId,
              ...(span.parentSpanId ? { parentSpanId: span.parentSpanId } : {}),
              name: span.name,
              kind: SPAN_KIND_NUM[span.kind] ?? 1,
              startTimeUnixNano: span.startTimeUnixNano,
              endTimeUnixNano: span.endTimeUnixNano,
              attributes: toOtlpAttributes(span.attributes),
              status: {
                code: SPAN_STATUS_NUM[span.status.code] ?? 0,
                ...(span.status.message ? { message: span.status.message } : {}),
              },
              ...(span.events?.length ? {
                events: span.events.map(ev => ({
                  name: ev.name,
                  timeUnixNano: ev.timeUnixNano,
                  ...(ev.attributes ? { attributes: toOtlpAttributes(ev.attributes) } : {}),
                })),
              } : {}),
            })),
          },
        ],
      },
    ],
  };
}

export interface BuildStepSpanInput {
  traceId: string;
  parentSpanId: string;
  spanId?: string;
  runId: string;
  agent: string;
  scope?: string;
  step: Step;
  startTimeMs: number;
  endTimeMs: number;
  retrieveToolName?: string;
  captureContent: boolean;
}

/**
 * 将框架执行 Step 映射为遵循 OpenTelemetry GenAI Semantic Conventions 的 OtelSpan
 */
export function buildStepSpan(params: BuildStepSpanInput): OtelSpan {
  const {
    traceId,
    parentSpanId,
    runId,
    agent,
    scope,
    step,
    startTimeMs,
    endTimeMs,
    retrieveToolName = 'retrieve',
    captureContent,
  } = params;

  const spanId = params.spanId ?? generateSpanId();
  const safeStart = Math.min(startTimeMs, endTimeMs);
  const durationMs = Math.max(0, Math.round(endTimeMs - safeStart));
  const attributes: Record<string, OtelAttributeValue> = {
    'gen_ai.agent.name': agent,
    'flico.run.id': runId,
    'flico.step.type': step.type,
    'flico.step.iteration': step.iteration,
    ...(scope ? { 'flico.scope': scope } : {}),
  };

  let name = `step ${step.type}`;
  let kind: OtelSpanKind = 'INTERNAL';
  let statusCode: OtelSpanStatusCode = step.error ? 'ERROR' : 'OK';
  let statusMessage = step.error?.message;

  if (step.type === 'plan' || step.type === 'final') {
    const model = step.model ?? 'default';
    name = step.type === 'plan' ? `chat ${model}` : `final ${agent}`;
    kind = step.type === 'plan' ? 'CLIENT' : 'INTERNAL';
    attributes['gen_ai.operation.name'] = step.type === 'plan' ? 'chat' : 'invoke_agent_final';
    if (step.type === 'plan') {
      attributes['gen_ai.system'] = 'openai';
      attributes['gen_ai.request.model'] = model;
      attributes['gen_ai.response.model'] = model;
      if (step.purpose) {
        attributes['flico.model.purpose'] = step.purpose;
      }
    }
    if (step.usage) {
      attributes['gen_ai.usage.input_tokens'] = step.usage.inputTokens;
      attributes['gen_ai.usage.output_tokens'] = step.usage.outputTokens;
      attributes['flico.usage.total_tokens'] = step.usage.totalTokens;
    }
    if (typeof step.modelDurationMs === 'number') {
      attributes['flico.step.model_duration_ms'] = step.modelDurationMs;
    }
    if (step.citations?.length) {
      attributes['flico.rag.citation_count'] = step.citations.length;
      attributes['flico.rag.citation_doc_ids'] = [...new Set(step.citations.map(c => c.docId))];
    }
    if (step.redacted) {
      attributes['flico.guardrail.redacted'] = true;
    }
    if (captureContent && step.output !== undefined) {
      attributes['gen_ai.completion'] = truncateContent(step.output);
    }
  } else if (step.type === 'tool' || step.type === 'skill' || step.type === 'observe') {
    const toolName = step.name ?? 'unknown';
    const isDelegate = toolName === 'agent-delegate';
    const isRag = toolName === retrieveToolName;

    if (isDelegate) {
      const targetAgent = (step.input && typeof step.input === 'object' && typeof (step.input as { agent?: unknown }).agent === 'string')
        ? (step.input as { agent: string }).agent
        : 'unknown';
      name = `delegate_agent ${targetAgent}`;
      attributes['gen_ai.operation.name'] = 'delegate_agent';
      attributes['flico.delegate.target_agent'] = targetAgent;
      if (step.childRunId) {
        attributes['flico.delegate.child_run_id'] = step.childRunId;
      }
    } else if (isRag) {
      name = `retrieve ${toolName}`;
      attributes['gen_ai.operation.name'] = 'retrieve';
      attributes['gen_ai.tool.name'] = toolName;
      const ragOut = step.output as { hits?: Array<{ docId?: string; score?: number }> } | undefined;
      if (Array.isArray(ragOut?.hits)) {
        attributes['flico.rag.hit_count'] = ragOut.hits.length;
        const docIds = [...new Set(ragOut.hits.map(h => h.docId).filter((v): v is string => typeof v === 'string'))];
        if (docIds.length) attributes['flico.rag.doc_ids'] = docIds;
        const topScore = ragOut.hits[0]?.score;
        if (typeof topScore === 'number' && Number.isFinite(topScore)) {
          attributes['flico.rag.top_score'] = topScore;
        }
      }
    } else {
      name = `execute_tool ${toolName}`;
      kind = step.source === 'mcp' ? 'CLIENT' : 'INTERNAL';
      attributes['gen_ai.operation.name'] = 'execute_tool';
      attributes['gen_ai.tool.name'] = toolName;
    }

    attributes['flico.tool.kind'] = step.type;
    if (step.source) attributes['flico.tool.source'] = step.source;
    if (step.toolCallId) attributes['gen_ai.tool.call.id'] = step.toolCallId;
    if (step.truncated) attributes['flico.tool.truncated'] = true;
    if (step.redacted) attributes['flico.tool.redacted'] = true;
    if (captureContent) {
      if (step.input !== undefined) attributes['flico.tool.input'] = truncateContent(step.input);
      if (step.output !== undefined) attributes['flico.tool.output'] = truncateContent(step.output);
    }
  } else if (step.type === 'fallback') {
    const out = step.output as { fromModel?: string; toModel?: string; reason?: string; code?: string } | undefined;
    name = `llm_fallback ${out?.fromModel ?? 'unknown'}->${out?.toModel ?? 'unknown'}`;
    attributes['gen_ai.operation.name'] = 'llm_fallback';
    if (out?.fromModel) attributes['flico.fallback.from_model'] = out.fromModel;
    if (out?.toModel) attributes['flico.fallback.to_model'] = out.toModel;
    if (out?.reason) attributes['flico.fallback.reason'] = out.reason;
    if (out?.code) attributes['flico.fallback.code'] = out.code;
  } else if (step.type === 'guardrail') {
    name = 'guardrail_block';
    attributes['gen_ai.operation.name'] = 'guardrail';
    attributes['flico.guardrail.blocked'] = true;
    statusCode = 'ERROR';
    statusMessage = typeof step.output === 'string' ? step.output : 'Blocked by guardrail';
  } else if (step.type === 'approval') {
    const out = step.output as { approvalId?: string; approved?: boolean } | undefined;
    name = `approval ${step.name ?? 'capability'}`;
    attributes['gen_ai.operation.name'] = 'human_approval';
    if (step.name) attributes['gen_ai.tool.name'] = step.name;
    if (out?.approvalId) attributes['flico.approval.id'] = out.approvalId;
    if (typeof out?.approved === 'boolean') attributes['flico.approval.approved'] = out.approved;
  }

  if (step.error) {
    attributes['error.type'] = step.error.code;
    attributes['error.message'] = step.error.message;
  }

  return {
    traceId,
    spanId,
    parentSpanId,
    name,
    kind,
    startTimeUnixNano: msToUnixNano(safeStart),
    endTimeUnixNano: msToUnixNano(endTimeMs),
    durationMs,
    attributes,
    status: {
      code: statusCode,
      ...(statusMessage ? { message: statusMessage } : {}),
    },
    ...(scope ? { scope } : {}),
  };
}
