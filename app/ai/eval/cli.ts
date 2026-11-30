#!/usr/bin/env node
import { randomUUID } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { parseArgs } from 'node:util';
import { agentRequestSignature } from '../access/request-signature';
import {
  createOpenAiJudge,
  createServerChatJudge,
  type EvalJudge,
} from './judge';
import {
  parseSuite,
  runComparison,
  runSuite,
  type EvalReport,
  type EvalTransport,
  type EvalVariant,
} from './run-suite';

const EXIT_CODE = {
  success: 0,
  evaluationFailed: 10,
  invalidSetup: 20,
  reportWriteFailed: 30,
} as const;

const usage = `Usage: flico-agent-eval --suite <file> --url <base-url> [options]

  --suite               JSON suite file
  --url                 Agent service base URL
  --out                 JSON report file (default: stdout)
  --timeout-ms          Per-request timeout (default: 60000)
  --concurrency         Max concurrent test cases (default: 1)
  --baseline            Previous JSON EvalReport for regression diff
  --fail-on-regression  Exit 10 if baseline diff contains regressions
  --compare             Comma-separated A/B variants: name=agent[,name2=agent2]
  --judge-url           OpenAI-compatible base URL for LLM-as-a-Judge
  --judge-model         Model name for LLM-as-a-Judge
  --judge-api-key       API key for LLM-as-a-Judge (or env AGENT_EVAL_JUDGE_API_KEY)
  --judge-via-server    Use target service /api/ai/chat as LLM-as-a-Judge
  --help, -h            Show this help

Set AGENT_EVAL_KEY_ID and AGENT_EVAL_SECRET for request signing.
Exit codes:
  ${EXIT_CODE.success}   All cases passed or help displayed
  ${EXIT_CODE.evaluationFailed}  One or more cases failed (or regression detected)
  ${EXIT_CODE.invalidSetup}  Invalid arguments, credentials configuration or suite file
  ${EXIT_CODE.reportWriteFailed}  Could not write the JSON report
`;

function agentEndpoint(baseUrl: string): URL {
  const url = URL.parse(baseUrl);
  if (!url || !['http:', 'https:'].includes(url.protocol)
    || url.username || url.password || url.search || url.hash) {
    throw new Error('--url must be an HTTP(S) base URL without credentials, a query or a fragment');
  }
  url.pathname = `${url.pathname.replace(/\/+$/, '')}/api/ai/agent/run`;
  return url;
}

function signedTransport(url: URL, keyId: string, secret: string, timeout: number): EvalTransport {
  return async request => {
    const body = JSON.stringify(request);
    const timestamp = String(Date.now());
    const nonce = randomUUID();
    const signature = agentRequestSignature(secret, keyId, 'POST', url.pathname, timestamp, nonce, body);
    const response = await fetch(url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-agent-key-id': keyId,
        'x-agent-nonce': nonce,
        s_t: timestamp,
        s_sign: signature.toString('hex'),
      },
      body,
      redirect: 'manual',
      signal: AbortSignal.timeout(timeout),
    });
    if (!response.ok) {
      await response.body?.cancel();
      return { status: response.status, body: undefined };
    }
    const raw = await response.text();
    try {
      return { status: response.status, body: JSON.parse(raw) };
    } catch {
      return { status: response.status, body: undefined };
    }
  };
}

async function writeReport(json: string, path?: string): Promise<void> {
  if (path) {
    await writeFile(path, json, 'utf8');
    return;
  }

  const stdout = process.stdout;
  await new Promise<void>((resolve, reject) => {
    stdout.once('error', reject);
    stdout.write(json, error => {
      if (error) {
        reject(error);
        return;
      }
      stdout.off('error', reject);
      resolve();
    });
  });
}

function parseCompareVariants(raw: string, transport: EvalTransport): EvalVariant[] {
  const parts = raw.split(',').map(p => p.trim()).filter(Boolean);
  if (parts.length < 2) {
    throw new Error('--compare requires at least two comma-separated variants (e.g. a=agentA,b=agentB)');
  }
  const names = new Set<string>();
  return parts.map((item) => {
    const eq = item.indexOf('=');
    const name = (eq === -1 ? item : item.slice(0, eq)).trim();
    const agent = (eq === -1 ? item : item.slice(eq + 1)).trim();
    if (!name || !agent) {
      throw new Error(`Invalid --compare variant "${item}"`);
    }
    if (names.has(name)) {
      throw new Error(`Duplicate --compare variant name "${name}"`);
    }
    names.add(name);
    return { name, agent, transport };
  });
}

async function main(): Promise<number> {
  const { values } = parseArgs({ options: {
    suite: { type: 'string' },
    url: { type: 'string' },
    out: { type: 'string' },
    'timeout-ms': { type: 'string', default: '60000' },
    concurrency: { type: 'string', default: '1' },
    baseline: { type: 'string' },
    'fail-on-regression': { type: 'boolean', default: false },
    compare: { type: 'string' },
    'judge-url': { type: 'string' },
    'judge-model': { type: 'string' },
    'judge-api-key': { type: 'string' },
    'judge-via-server': { type: 'boolean', default: false },
    help: { type: 'boolean', short: 'h' },
  } });
  if (values.help) {
    process.stdout.write(usage);
    return EXIT_CODE.success;
  }
  if (!values.suite || !values.url || values.out === '') {
    throw new Error('--suite and --url are required, and --out requires a file path');
  }
  const url = agentEndpoint(values.url);
  const timeout = Number(values['timeout-ms']);
  if (!Number.isInteger(timeout) || timeout < 1 || timeout > 2_147_483_647) {
    throw new Error('--timeout-ms must be an integer between 1 and 2147483647');
  }
  const concurrency = Number(values.concurrency);
  if (!Number.isInteger(concurrency) || concurrency < 1 || concurrency > 32) {
    throw new Error('--concurrency must be an integer between 1 and 32');
  }
  const keyId = process.env.AGENT_EVAL_KEY_ID;
  const secret = process.env.AGENT_EVAL_SECRET;
  if (!keyId || !/^[\x21-\x7e]+$/.test(keyId) || !secret?.trim()) {
    throw new Error('Set AGENT_EVAL_KEY_ID and AGENT_EVAL_SECRET to valid signing credentials');
  }

  const rawSuite = await readFile(values.suite, 'utf8');
  let suite: unknown;
  try {
    suite = JSON.parse(rawSuite);
  } catch {
    throw new Error('The suite file contains invalid JSON');
  }
  const parsedSuite = parseSuite(suite);
  const transport = signedTransport(url, keyId, secret, timeout);

  let judge: EvalJudge | undefined;
  const judgeUrl = values['judge-url'] ?? process.env.AGENT_EVAL_JUDGE_URL;
  const judgeModel = values['judge-model'] ?? process.env.AGENT_EVAL_JUDGE_MODEL;
  const judgeApiKey = values['judge-api-key'] ?? process.env.AGENT_EVAL_JUDGE_API_KEY;
  if (values['judge-via-server']) {
    judge = createServerChatJudge({
      baseUrl: values.url,
      keyId,
      secret,
      model: judgeModel,
      timeoutMs: timeout,
    });
  } else if (judgeUrl) {
    if (!judgeModel || !judgeApiKey) {
      throw new Error('--judge-url requires --judge-model and --judge-api-key (or AGENT_EVAL_JUDGE_* env)');
    }
    judge = createOpenAiJudge({
      baseURL: judgeUrl,
      model: judgeModel,
      apiKey: judgeApiKey,
      timeoutMs: timeout,
    });
  }

  let outputPayload: unknown;
  let failed = false;

  if (values.compare) {
    const variants = parseCompareVariants(values.compare, transport);
    const comparison = await runComparison(parsedSuite, variants, { concurrency, judge });
    outputPayload = comparison;
    failed = comparison.variants.some(v => v.failed > 0);
  } else {
    let baseline: EvalReport | undefined;
    if (values.baseline) {
      const rawBaseline = await readFile(values.baseline, 'utf8');
      try {
        baseline = JSON.parse(rawBaseline) as EvalReport;
      } catch {
        throw new Error('The baseline report file contains invalid JSON');
      }
      if (!baseline || typeof baseline !== 'object' || !Array.isArray(baseline.cases)) {
        throw new Error('Invalid baseline report structure');
      }
    }
    const report = await runSuite(parsedSuite, transport, { concurrency, judge, baseline });
    outputPayload = report;
    failed = report.failed > 0 || (Boolean(values['fail-on-regression']) && Boolean(report.diff?.regressions.length));
  }

  const json = `${JSON.stringify(outputPayload, null, 2)}\n`;
  try {
    await writeReport(json, values.out);
  } catch (error) {
    console.error(`flico-agent-eval: Could not write the JSON report: ${error instanceof Error ? error.message : error}`);
    return EXIT_CODE.reportWriteFailed;
  }
  return failed ? EXIT_CODE.evaluationFailed : EXIT_CODE.success;
}

main().then(code => { process.exitCode = code; }).catch(error => {
  console.error(`flico-agent-eval: ${error.message}`);
  process.exitCode = EXIT_CODE.invalidSetup;
});
