import { randomUUID } from 'node:crypto';
import { agentRequestSignature } from '../access/request-signature';

export const JUDGE_METRICS = [
  'faithfulness',
  'relevance',
  'correctness',
  'conciseness',
  'safety',
] as const;

export type JudgeMetric = typeof JUDGE_METRICS[number];

export interface LlmJudgeSpec {
  /** 自定义自然语言评审标准 */
  criteria?: string;
  /** 语义评分维度，默认 ['relevance']（提供上下文时自动包含 'faithfulness'） */
  metrics?: JudgeMetric[];
  /** 通过最低分（归一化至 [0, 1]），默认 0.7 */
  minScore?: number;
  /** 可选参考标准答案（用于 correctness 评估） */
  reference?: string;
  /** 可选显式事实依据上下文（未提供时自动从 retrieve/tool 步骤提取） */
  context?: string;
}

export interface JudgeRequest {
  input: unknown;
  output: string;
  spec: LlmJudgeSpec;
  steps?: Record<string, unknown>[];
  citations?: unknown[];
  context?: string;
}

export interface JudgeResult {
  score: number;
  metrics: Record<string, number>;
  pass: boolean;
  reasoning: string;
}

export type EvalJudge = (
  request: JudgeRequest,
) => Promise<Omit<JudgeResult, 'pass'> & { pass?: boolean }>;

export function isJudgeMetric(value: unknown): value is JudgeMetric {
  return typeof value === 'string' && (JUDGE_METRICS as readonly string[]).includes(value);
}

export function normalizeJudgeScore(raw: unknown): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) {
    return 0;
  }
  // 兼容 1~5 分制打分自动归一化至 [0, 1]
  const normalized = raw > 1 && raw <= 5 ? raw / 5 : raw;
  return Number(Math.min(1, Math.max(0, normalized)).toFixed(4));
}

export function isValidLlmJudgeSpec(value: unknown): value is LlmJudgeSpec {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return false;
  }
  const obj = value as Record<string, unknown>;
  const allowed = new Set(['criteria', 'metrics', 'minScore', 'reference', 'context']);
  for (const key of Object.keys(obj)) {
    if (!allowed.has(key)) return false;
  }
  if (obj.criteria !== undefined && (typeof obj.criteria !== 'string' || !obj.criteria.trim())) {
    return false;
  }
  if (obj.reference !== undefined && typeof obj.reference !== 'string') {
    return false;
  }
  if (obj.context !== undefined && typeof obj.context !== 'string') {
    return false;
  }
  if (obj.minScore !== undefined) {
    if (typeof obj.minScore !== 'number' || !Number.isFinite(obj.minScore) || obj.minScore < 0 || obj.minScore > 5) {
      return false;
    }
  }
  if (obj.metrics !== undefined) {
    if (!Array.isArray(obj.metrics) || obj.metrics.length === 0 || !obj.metrics.every(isJudgeMetric)) {
      return false;
    }
  }
  return Boolean(obj.criteria || obj.metrics || obj.reference);
}

/**
 * 从执行步骤（retrieve / tool / skill）中自动抽取客观依据上下文，支撑忠实度（faithfulness）评估。
 */
export function extractContextFromSteps(steps?: Record<string, unknown>[]): string {
  if (!Array.isArray(steps) || steps.length === 0) {
    return '';
  }
  const snippets: string[] = [];
  for (const step of steps) {
    if (!step || typeof step !== 'object') continue;
    if (step.type !== 'tool' && step.type !== 'skill') continue;
    if (step.error) continue;
    const output = step.output;
    if (!output) continue;
    if (typeof output === 'object' && Array.isArray((output as { hits?: unknown }).hits)) {
      for (const hit of (output as { hits: Array<{ docId?: string; text?: string }> }).hits) {
        if (hit && typeof hit.text === 'string' && hit.text.trim()) {
          snippets.push(`[${hit.docId ?? 'doc'}] ${hit.text.trim()}`);
        }
      }
      continue;
    }
    const text = typeof output === 'string' ? output : JSON.stringify(output);
    if (text && text.trim()) {
      snippets.push(`[${String(step.name ?? step.type)}] ${text.slice(0, 800)}`);
    }
  }
  return snippets.join('\n').slice(0, 6000);
}

export function buildJudgePrompt(request: JudgeRequest): { system: string; user: string } {
  const { input, output, spec } = request;
  const context = (spec.context ?? request.context ?? extractContextFromSteps(request.steps)).trim();
  const defaultMetrics: JudgeMetric[] = context
    ? ['relevance', 'faithfulness']
    : (spec.reference ? ['relevance', 'correctness'] : ['relevance']);
  const metrics = spec.metrics?.length ? spec.metrics : defaultMetrics;

  const system = [
    'You are an impartial, strict LLM evaluation judge.',
    'Score the candidate answer on each requested metric in the range [0.0, 1.0] (1.0 is best).',
    'Output ONLY a valid JSON object matching this exact schema:',
    '{"score": <overall number 0.0-1.0>, "metrics": {"<metric>": <number 0.0-1.0>}, "reasoning": "<concise justification>"}',
    'Do not include markdown prose outside the JSON object.',
  ].join('\n');

  const inputText = typeof input === 'string' ? input : JSON.stringify(input);
  const parts: string[] = [
    `[User Input]\n${inputText}`,
    `[Candidate Output]\n${output}`,
    `[Metrics to Evaluate]\n${metrics.join(', ')}`,
  ];
  if (context) {
    parts.push(`[Retrieved / Tool Context]\n${context}`);
  }
  if (spec.reference) {
    parts.push(`[Reference Answer]\n${spec.reference}`);
  }
  if (spec.criteria) {
    parts.push(`[Additional Criteria]\n${spec.criteria}`);
  }

  return { system, user: parts.join('\n\n') };
}

function extractJsonObject(text: string): Record<string, unknown> | null {
  const trimmed = text.trim();
  try {
    const parsed = JSON.parse(trimmed);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {}
  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)\s*```/i);
  if (fenced?.[1]) {
    try {
      const parsed = JSON.parse(fenced[1].trim());
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {}
  }
  const start = trimmed.indexOf('{');
  const end = trimmed.lastIndexOf('}');
  if (start !== -1 && end > start) {
    try {
      const parsed = JSON.parse(trimmed.slice(start, end + 1));
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {}
  }
  return null;
}

export function parseJudgeResponse(rawText: string, spec: LlmJudgeSpec): JudgeResult {
  const parsed = extractJsonObject(rawText);
  if (!parsed) {
    throw new Error('LLM Judge returned unparseable JSON response');
  }

  const metrics: Record<string, number> = {};
  if (parsed.metrics && typeof parsed.metrics === 'object' && !Array.isArray(parsed.metrics)) {
    for (const [key, val] of Object.entries(parsed.metrics as Record<string, unknown>)) {
      if (typeof val === 'number' && Number.isFinite(val)) {
        metrics[key] = normalizeJudgeScore(val);
      }
    }
  }

  let score: number;
  if (typeof parsed.score === 'number' && Number.isFinite(parsed.score)) {
    score = normalizeJudgeScore(parsed.score);
  } else {
    const values = Object.values(metrics);
    if (!values.length) {
      throw new Error('LLM Judge response is missing numeric score');
    }
    score = Number((values.reduce((acc, v) => acc + v, 0) / values.length).toFixed(4));
  }

  const minScore = normalizeJudgeScore(spec.minScore ?? 0.7);
  const reasoning = typeof parsed.reasoning === 'string' ? parsed.reasoning.trim().slice(0, 1000) : '';
  return {
    score,
    metrics,
    pass: score >= minScore,
    reasoning,
  };
}

export interface OpenAiJudgeOptions {
  baseURL: string;
  apiKey: string;
  model: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}

/**
 * 零依赖 OpenAI-compatible LLM-as-a-Judge 工厂
 */
export function createOpenAiJudge(options: OpenAiJudgeOptions): EvalJudge {
  const endpoint = `${options.baseURL.replace(/\/+$/, '')}/chat/completions`;
  const timeoutMs = options.timeoutMs ?? 30_000;
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;

  return async (request: JudgeRequest) => {
    const prompt = buildJudgePrompt(request);
    const response = await fetchImpl(endpoint, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${options.apiKey}`,
      },
      body: JSON.stringify({
        model: options.model,
        temperature: 0,
        messages: [
          { role: 'system', content: prompt.system },
          { role: 'user', content: prompt.user },
        ],
      }),
      signal: AbortSignal.timeout(timeoutMs),
    });

    if (!response.ok) {
      await response.body?.cancel?.().catch(() => undefined);
      throw new Error(`LLM Judge HTTP ${response.status}`);
    }
    const body = await response.json() as {
      choices?: Array<{ message?: { content?: string } }>;
    };
    const content = body?.choices?.[0]?.message?.content;
    if (typeof content !== 'string' || !content.trim()) {
      throw new Error('LLM Judge returned empty completion');
    }
    return parseJudgeResponse(content, request.spec);
  };
}

export interface ServerChatJudgeOptions {
  baseUrl: string;
  keyId: string;
  secret: string;
  model?: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}

/**
 * 复用目标 flicoAgent 服务 `/api/ai/chat` 与 HMAC 签名的 LLM-as-a-Judge 工厂
 */
export function createServerChatJudge(options: ServerChatJudgeOptions): EvalJudge {
  const url = new URL(options.baseUrl);
  url.pathname = `${url.pathname.replace(/\/+$/, '')}/api/ai/chat`;
  const timeoutMs = options.timeoutMs ?? 30_000;
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;

  return async (request: JudgeRequest) => {
    const prompt = buildJudgePrompt(request);
    const body = JSON.stringify({
      ...(options.model ? { model: options.model } : {}),
      messages: [
        { role: 'system', content: prompt.system },
        { role: 'user', content: prompt.user },
      ],
    });
    const timestamp = String(Date.now());
    const nonce = randomUUID();
    const signature = agentRequestSignature(
      options.secret,
      options.keyId,
      'POST',
      url.pathname,
      timestamp,
      nonce,
      body,
    );

    const response = await fetchImpl(url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-agent-key-id': options.keyId,
        'x-agent-nonce': nonce,
        s_t: timestamp,
        s_sign: signature.toString('hex'),
      },
      body,
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!response.ok) {
      await response.body?.cancel?.().catch(() => undefined);
      throw new Error(`Server Judge HTTP ${response.status}`);
    }
    const payload = await response.json() as { output?: string; data?: { output?: string } };
    const content = typeof payload?.output === 'string'
      ? payload.output
      : (typeof payload?.data?.output === 'string' ? payload.data.output : '');
    if (!content.trim()) {
      throw new Error('Server Judge returned empty output');
    }
    return parseJudgeResponse(content, request.spec);
  };
}
