import { randomUUID } from 'node:crypto';
import { runAssertions, type AssertSpec } from './assertions';
import {
  isValidLlmJudgeSpec,
  normalizeJudgeScore,
  type EvalJudge,
  type JudgeResult,
  type LlmJudgeSpec,
} from './judge';

export {
  buildJudgePrompt,
  createOpenAiJudge,
  createServerChatJudge,
  extractContextFromSteps,
  parseJudgeResponse,
  type EvalJudge,
  type JudgeMetric,
  type JudgeRequest,
  type JudgeResult,
  type LlmJudgeSpec,
} from './judge';

type JsonAssertions = Omit<AssertSpec, 'custom' | 'outputMatchesRegex'> & {
  toolsUsed?: string[];
  citationDocIds?: string[];
  outputMatchesRegex?: string;
  maxLatencyMs?: number;
  llmJudge?: LlmJudgeSpec;
};

export interface EvalTurn {
  input: unknown;
  expectStatus?: number;
  assert?: JsonAssertions;
}

export interface EvalSuite {
  cases: { id: string; agent: string; turns: EvalTurn[] }[];
}

export interface EvalRequest {
  agent: string;
  input: unknown;
  threadId: string;
}

export type EvalTransport = (request: EvalRequest) => Promise<{ status: number; body: unknown }>;

export interface TurnResult {
  turn: number;
  pass: boolean;
  durationMs: number;
  httpStatus?: number;
  runId?: string;
  judge?: JudgeResult;
  failures: string[];
}

export interface EvalDiffCaseEntry {
  id: string;
  status: 'regression' | 'improvement' | 'unchanged' | 'added' | 'removed';
  baselinePass?: boolean;
  currentPass?: boolean;
  baselineScore?: number;
  currentScore?: number;
  scoreDelta?: number;
  reason?: string;
}

export interface EvalDiffReport {
  baselineTotal: number;
  currentTotal: number;
  passRateDelta: number;
  durationMsDelta: number;
  avgJudgeScoreDelta?: number;
  regressions: EvalDiffCaseEntry[];
  improvements: EvalDiffCaseEntry[];
  added: string[];
  removed: string[];
  unchanged: number;
}

export interface EvalReport {
  total: number;
  passed: number;
  failed: number;
  durationMs: number;
  avgJudgeScore?: number;
  cases: { id: string; pass: boolean; turns: TurnResult[] }[];
  diff?: EvalDiffReport;
}

export interface RunSuiteOptions {
  /** 用例并发工作数，默认 1（保持顺序执行）；单个用例内多轮始终严格串行 */
  concurrency?: number;
  /** 可选 LLM-as-a-Judge 语义评审函数 */
  judge?: EvalJudge;
  /** 可选覆盖全部用例的目标 Agent 名称（用于多方案 A/B 对比） */
  agentOverride?: string;
  /** 可选基线报告（传入时自动计算并附加 report.diff） */
  baseline?: EvalReport;
  /** Judge 语义分下滑判定为回归的阈值，默认 0.15 */
  scoreDropThreshold?: number;
}

export interface EvalVariant {
  name: string;
  agent?: string;
  transport: EvalTransport;
}

export interface EvalComparisonCaseRow {
  id: string;
  results: Record<string, { pass: boolean; durationMs: number; avgJudgeScore?: number }>;
  winner?: string;
}

export interface EvalComparisonReport {
  durationMs: number;
  variants: Array<{
    name: string;
    total: number;
    passed: number;
    failed: number;
    passRate: number;
    durationMs: number;
    avgJudgeScore?: number;
    report: EvalReport;
  }>;
  cases: EvalComparisonCaseRow[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function nonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function stringList(value: unknown): value is string[] {
  return Array.isArray(value) && value.length > 0 && value.every(nonEmptyString);
}

function isValidRegexString(value: unknown): boolean {
  if (!nonEmptyString(value)) return false;
  try {
    new RegExp(value);
    return true;
  } catch {
    return false;
  }
}

function validateKeys(value: Record<string, unknown>, keys: string[], path: string): void {
  const unknownKey = Object.keys(value).find(key => !keys.includes(key));
  if (unknownKey !== undefined) {
    throw new Error(`${path}.${unknownKey} is unsupported`);
  }
}

const assertionValidators = new Map<string, (value: unknown) => boolean>([
  ['outputNotEmpty', value => typeof value === 'boolean'],
  ['guardrailBlocked', value => typeof value === 'boolean'],
  ['blocked', value => typeof value === 'boolean'],
  ['stepsContain', value => nonEmptyString(value) || stringList(value)],
  ['outputContains', value => nonEmptyString(value) || stringList(value)],
  ['outputContainsAny', stringList],
  ['outputMatchesRegex', isValidRegexString],
  ['maxLatencyMs', value => typeof value === 'number' && Number.isFinite(value) && value > 0],
  ['toolsUsed', stringList],
  ['citationDocIds', stringList],
  ['llmJudge', isValidLlmJudgeSpec],
]);

function parseTurn(value: unknown, path: string): EvalTurn {
  if (!isRecord(value) || !Object.hasOwn(value, 'input') || value.input === undefined) {
    throw new Error(`${path}.input is required`);
  }
  validateKeys(value, ['input', 'expectStatus', 'assert'], path);
  const { input, expectStatus, assert } = value;
  if (expectStatus !== undefined && (typeof expectStatus !== 'number'
    || !Number.isInteger(expectStatus) || expectStatus < 200 || expectStatus > 599)) {
    throw new Error(`${path}.expectStatus must be an HTTP status between 200 and 599`);
  }
  if (assert !== undefined) {
    if (!isRecord(assert) || !Object.keys(assert).length) {
      throw new Error(`${path}.assert must be a non-empty object`);
    }
    if (typeof expectStatus === 'number' && expectStatus >= 300) {
      throw new Error(`${path}.assert requires a successful HTTP response`);
    }
    for (const [key, item] of Object.entries(assert)) {
      if (!assertionValidators.get(key)?.(item)) {
        throw new Error(`${path}.assert.${key} is invalid or unsupported`);
      }
    }
  }
  return { input, expectStatus, assert: assert as JsonAssertions | undefined };
}

export function parseSuite(value: unknown): EvalSuite {
  if (!isRecord(value) || !Array.isArray(value.cases) || value.cases.length === 0) {
    throw new Error('suite.cases must be a non-empty array');
  }
  validateKeys(value, ['cases'], 'suite');
  const ids = new Set<string>();
  const cases = value.cases.map((item: unknown, index: number) => {
    const path = `cases[${index}]`;
    if (!isRecord(item) || !nonEmptyString(item.id) || !nonEmptyString(item.agent)
      || !Array.isArray(item.turns) || item.turns.length === 0) {
      throw new Error(`${path} requires an id, an agent and a non-empty turns array`);
    }
    validateKeys(item, ['id', 'agent', 'turns'], path);
    const id = item.id.trim();
    if (ids.has(id)) {
      throw new Error(`${path}.id must be unique`);
    }
    ids.add(id);
    const turns = item.turns.map(
      (turn: unknown, turnIndex: number) => parseTurn(turn, `${path}.turns[${turnIndex}]`),
    );
    return { id, agent: item.agent.trim(), turns };
  });
  return { cases };
}

function evaluateSyncAssertions(
  output: string,
  steps: Record<string, unknown>[],
  citations: unknown,
  durationMs: number,
  assertions: JsonAssertions = {},
): string[] {
  const { toolsUsed, citationDocIds, guardrailBlocked, blocked, llmJudge: _judge, ...shared } = assertions;
  const failures = Object.entries(shared).filter(([name, value]) =>
    !runAssertions({ output, steps, durationMs }, { [name]: value }).pass,
  ).map(([name]) => `Assertion failed: ${name}`);

  const expectedBlock = guardrailBlocked ?? blocked;
  if (expectedBlock !== undefined && steps.some(step => step.type === 'guardrail') !== expectedBlock) {
    failures.push('Assertion failed: guardrailBlocked');
  }
  if (toolsUsed && !toolsUsed.every(name => steps.some(step =>
    (step.type === 'tool' || step.type === 'skill') && step.name === name && !step.error,
  ))) {
    failures.push('Assertion failed: toolsUsed');
  }
  if (citationDocIds && (!Array.isArray(citations) || !citationDocIds.every(docId => citations.some(
    item => isRecord(item) && item.docId === docId && nonEmptyString(item.chunkId),
  )))) {
    failures.push('Assertion failed: citationDocIds');
  }
  return failures;
}

async function evaluateTurn(
  turn: EvalTurn,
  request: EvalRequest,
  transport: EvalTransport,
  judge?: EvalJudge,
): Promise<Omit<TurnResult, 'turn' | 'pass'>> {
  const turnStartedAt = performance.now();
  let response: Awaited<ReturnType<EvalTransport>>;
  try {
    response = await transport(request);
  } catch (error) {
    return {
      durationMs: Math.round(performance.now() - turnStartedAt),
      failures: [error instanceof Error && error.name === 'TimeoutError'
        ? 'Agent request timed out' : 'Agent request failed'],
    };
  }
  const durationMs = Math.round(performance.now() - turnStartedAt);

  const { status: httpStatus, body } = response;
  const isSuccess = httpStatus >= 200 && httpStatus < 300;
  if (turn.expectStatus === undefined ? !isSuccess : httpStatus !== turn.expectStatus) {
    return { httpStatus, durationMs, failures: [`Expected HTTP ${turn.expectStatus ?? '2xx'}, received ${httpStatus}`] };
  }
  if (!isSuccess) {
    return { httpStatus, durationMs, failures: [] };
  }

  const data = isRecord(body) && body.success === true ? body.data : undefined;
  if (!isRecord(data) || !nonEmptyString(data.runId) || typeof data.output !== 'string'
    || !Array.isArray(data.steps) || !data.steps.every(isRecord)) {
    return { httpStatus, durationMs, failures: ['Invalid Agent response'] };
  }
  const { runId, output, steps, status, citations } = data;
  const lastStep = steps.at(-1);
  if ((status !== undefined && status !== 'succeeded') || (lastStep?.type === 'final' && lastStep.error)) {
    return {
      httpStatus,
      runId,
      durationMs,
      failures: [status === 'waiting_approval'
        ? 'Agent run is waiting for approval' : 'Agent run did not succeed'],
    };
  }

  const failures = evaluateSyncAssertions(output, steps, citations, durationMs, turn.assert);
  let judgeResult: JudgeResult | undefined;

  if (turn.assert?.llmJudge) {
    if (!judge) {
      failures.push('Assertion failed: llmJudge requires a configured judge');
    } else {
      try {
        const raw = await judge({
          input: turn.input,
          output,
          spec: turn.assert.llmJudge,
          steps,
          citations: Array.isArray(citations) ? citations : undefined,
        });
        const minScore = normalizeJudgeScore(turn.assert.llmJudge.minScore ?? 0.7);
        const score = normalizeJudgeScore(raw.score);
        const pass = typeof raw.pass === 'boolean' ? raw.pass && score >= minScore : score >= minScore;
        judgeResult = {
          score,
          metrics: raw.metrics ?? {},
          pass,
          reasoning: typeof raw.reasoning === 'string' ? raw.reasoning : '',
        };
        if (!judgeResult.pass) {
          failures.push(`Assertion failed: llmJudge score ${score} < ${minScore}`);
        }
      } catch (error) {
        failures.push(`Assertion failed: llmJudge error (${error instanceof Error ? error.message : String(error)})`);
      }
    }
  }

  return {
    httpStatus,
    runId,
    durationMs,
    ...(judgeResult ? { judge: judgeResult } : {}),
    failures,
  };
}

function computeCaseAvgJudgeScore(turns: readonly TurnResult[]): number | undefined {
  const scores = turns
    .map(t => t.judge?.score)
    .filter((s): s is number => typeof s === 'number' && Number.isFinite(s));
  if (!scores.length) return undefined;
  return Number((scores.reduce((acc, s) => acc + s, 0) / scores.length).toFixed(4));
}

function computeReportAvgJudgeScore(cases: EvalReport['cases']): number | undefined {
  const scores: number[] = [];
  for (const item of cases) {
    for (const turn of item.turns) {
      if (typeof turn.judge?.score === 'number' && Number.isFinite(turn.judge.score)) {
        scores.push(turn.judge.score);
      }
    }
  }
  if (!scores.length) return undefined;
  return Number((scores.reduce((acc, s) => acc + s, 0) / scores.length).toFixed(4));
}

/**
 * 对比基线与当前评测报告，识别通过状态倒退、语义评分下滑与改进项。
 */
export function diffReports(
  baseline: EvalReport,
  current: EvalReport,
  options: { scoreDropThreshold?: number } = {},
): EvalDiffReport {
  const dropThreshold = options.scoreDropThreshold ?? 0.15;
  const baselineMap = new Map(baseline.cases.map(item => [item.id, item]));
  const currentMap = new Map(current.cases.map(item => [item.id, item]));

  const regressions: EvalDiffCaseEntry[] = [];
  const improvements: EvalDiffCaseEntry[] = [];
  const added: string[] = [];
  const removed: string[] = [];
  let unchanged = 0;

  for (const [id, curr] of currentMap.entries()) {
    const base = baselineMap.get(id);
    if (!base) {
      added.push(id);
      continue;
    }
    const baseScore = computeCaseAvgJudgeScore(base.turns);
    const currScore = computeCaseAvgJudgeScore(curr.turns);
    const scoreDelta = baseScore !== undefined && currScore !== undefined
      ? Number((currScore - baseScore).toFixed(4))
      : undefined;

    if (base.pass && !curr.pass) {
      regressions.push({
        id,
        status: 'regression',
        baselinePass: true,
        currentPass: false,
        ...(baseScore !== undefined ? { baselineScore: baseScore } : {}),
        ...(currScore !== undefined ? { currentScore: currScore } : {}),
        ...(scoreDelta !== undefined ? { scoreDelta } : {}),
        reason: 'Case regressed from pass to fail',
      });
    } else if (!base.pass && curr.pass) {
      improvements.push({
        id,
        status: 'improvement',
        baselinePass: false,
        currentPass: true,
        ...(baseScore !== undefined ? { baselineScore: baseScore } : {}),
        ...(currScore !== undefined ? { currentScore: currScore } : {}),
        ...(scoreDelta !== undefined ? { scoreDelta } : {}),
        reason: 'Case improved from fail to pass',
      });
    } else if (scoreDelta !== undefined && scoreDelta <= -dropThreshold) {
      regressions.push({
        id,
        status: 'regression',
        baselinePass: base.pass,
        currentPass: curr.pass,
        baselineScore: baseScore,
        currentScore: currScore,
        scoreDelta,
        reason: `Judge score dropped by ${Math.abs(scoreDelta)} (>= ${dropThreshold})`,
      });
    } else if (scoreDelta !== undefined && scoreDelta >= dropThreshold) {
      improvements.push({
        id,
        status: 'improvement',
        baselinePass: base.pass,
        currentPass: curr.pass,
        baselineScore: baseScore,
        currentScore: currScore,
        scoreDelta,
        reason: `Judge score improved by ${scoreDelta}`,
      });
    } else {
      unchanged++;
    }
  }

  for (const id of baselineMap.keys()) {
    if (!currentMap.has(id)) {
      removed.push(id);
    }
  }

  const baseRate = baseline.total > 0 ? baseline.passed / baseline.total : 0;
  const currRate = current.total > 0 ? current.passed / current.total : 0;
  const baseAvg = baseline.avgJudgeScore ?? computeReportAvgJudgeScore(baseline.cases);
  const currAvg = current.avgJudgeScore ?? computeReportAvgJudgeScore(current.cases);

  return {
    baselineTotal: baseline.total,
    currentTotal: current.total,
    passRateDelta: Number((currRate - baseRate).toFixed(4)),
    durationMsDelta: current.durationMs - baseline.durationMs,
    ...(baseAvg !== undefined && currAvg !== undefined
      ? { avgJudgeScoreDelta: Number((currAvg - baseAvg).toFixed(4)) }
      : {}),
    regressions,
    improvements,
    added,
    removed,
    unchanged,
  };
}

export async function runSuite(
  suite: EvalSuite,
  transport: EvalTransport,
  options: RunSuiteOptions = {},
): Promise<EvalReport> {
  const startedAt = performance.now();
  const rawConcurrency = options.concurrency ?? 1;
  const concurrency = Math.max(1, Math.min(32, Math.floor(Number.isFinite(rawConcurrency) ? rawConcurrency : 1)));

  const results: EvalReport['cases'] = new Array(suite.cases.length);
  let nextIndex = 0;

  const runWorker = async () => {
    while (nextIndex < suite.cases.length) {
      const idx = nextIndex++;
      const testCase = suite.cases[idx];
      const threadId = randomUUID();
      const agent = options.agentOverride ?? testCase.agent;
      const turns: TurnResult[] = [];
      for (const [turnIdx, turn] of testCase.turns.entries()) {
        const result = await evaluateTurn(turn, { agent, input: turn.input, threadId }, transport, options.judge);
        turns.push({
          ...result,
          turn: turnIdx + 1,
          pass: result.failures.length === 0,
        });
      }
      results[idx] = { id: testCase.id, pass: turns.every(turn => turn.pass), turns };
    }
  };

  const workerCount = Math.min(concurrency, suite.cases.length);
  await Promise.all(Array.from({ length: workerCount }, () => runWorker()));

  const passed = results.filter(testCase => testCase.pass).length;
  const avgJudgeScore = computeReportAvgJudgeScore(results);
  const report: EvalReport = {
    total: results.length,
    passed,
    failed: results.length - passed,
    durationMs: Math.round(performance.now() - startedAt),
    ...(avgJudgeScore !== undefined ? { avgJudgeScore } : {}),
    cases: results,
  };

  if (options.baseline) {
    report.diff = diffReports(options.baseline, report, {
      scoreDropThreshold: options.scoreDropThreshold,
    });
  }

  return report;
}

/**
 * 多模型 / 多 Agent 方案 A/B 对比评测
 */
export async function runComparison(
  suite: EvalSuite,
  variants: readonly EvalVariant[],
  options: Omit<RunSuiteOptions, 'agentOverride' | 'baseline'> = {},
): Promise<EvalComparisonReport> {
  if (!variants.length) {
    throw new Error('At least one variant is required for comparison');
  }
  const startedAt = performance.now();
  const variantSummaries: EvalComparisonReport['variants'] = [];

  for (const variant of variants) {
    const report = await runSuite(suite, variant.transport, {
      ...options,
      ...(variant.agent ? { agentOverride: variant.agent } : {}),
    });
    variantSummaries.push({
      name: variant.name,
      total: report.total,
      passed: report.passed,
      failed: report.failed,
      passRate: report.total > 0 ? Number((report.passed / report.total).toFixed(4)) : 0,
      durationMs: report.durationMs,
      ...(report.avgJudgeScore !== undefined ? { avgJudgeScore: report.avgJudgeScore } : {}),
      report,
    });
  }

  const cases: EvalComparisonCaseRow[] = suite.cases.map((testCase, index) => {
    const rowResults: EvalComparisonCaseRow['results'] = {};
    let bestName: string | undefined;
    let bestPass = false;
    let bestScore = -1;
    let bestDuration = Number.POSITIVE_INFINITY;
    let tie = false;

    for (const v of variantSummaries) {
      const c = v.report.cases[index];
      const durationMs = c.turns.reduce((acc, t) => acc + t.durationMs, 0);
      const avgScore = computeCaseAvgJudgeScore(c.turns);
      rowResults[v.name] = {
        pass: c.pass,
        durationMs,
        ...(avgScore !== undefined ? { avgJudgeScore: avgScore } : {}),
      };

      const scoreVal = avgScore ?? (c.pass ? 1 : 0);
      if (bestName === undefined) {
        bestName = v.name;
        bestPass = c.pass;
        bestScore = scoreVal;
        bestDuration = durationMs;
        tie = false;
      } else if (c.pass !== bestPass) {
        if (c.pass) {
          bestName = v.name;
          bestPass = true;
          bestScore = scoreVal;
          bestDuration = durationMs;
          tie = false;
        }
      } else if (scoreVal !== bestScore) {
        if (scoreVal > bestScore) {
          bestName = v.name;
          bestScore = scoreVal;
          bestDuration = durationMs;
          tie = false;
        }
      } else if (Math.abs(durationMs - bestDuration) <= 5) {
        tie = true;
      } else if (durationMs < bestDuration) {
        bestName = v.name;
        bestDuration = durationMs;
        tie = false;
      }
    }

    return {
      id: testCase.id,
      results: rowResults,
      ...(bestName && !tie ? { winner: bestName } : {}),
    };
  });

  return {
    durationMs: Math.round(performance.now() - startedAt),
    variants: variantSummaries,
    cases,
  };
}
