const assert = require('node:assert/strict');
const { createHmac, randomUUID } = require('node:crypto');
const { mkdtemp, rm } = require('node:fs/promises');
const { IncomingMessage, ServerResponse } = require('node:http');
const { Duplex } = require('node:stream');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const { NestFactory } = require('@nestjs/core');
const { AppModule } = require('../../dist/app.module');
const { agentRequestSignature } = require('../../dist/ai/access/request-signature');
const { AgentScannerService } = require('../../dist/ai/agent/agent-scanner.service');
const {
  TriggerService,
  buildJudgePrompt,
  diffReports,
  matchesCron,
  nextCronDate,
  parseCronExpression,
  parseJudgeResponse,
  parseSuite,
  runComparison,
  runSuite,
  validateCronExpression,
} = require('../../dist/nest-public');

function dispatch(app, method, url, headers = {}, body) {
  return new Promise((resolve, reject) => {
    const raw = body === undefined ? '' : (typeof body === 'string' ? body : JSON.stringify(body));
    const socket = new Duplex({ read() {}, write(_chunk, _enc, cb) { cb(); } });
    const req = new IncomingMessage(socket);
    req.method = method;
    req.url = url;
    req.headers = {
      host: 'localhost:8080',
      ...(raw ? { 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(raw)) } : {}),
      ...headers,
    };
    const chunks = [];
    const res = new ServerResponse(req);
    res.assignSocket(socket);
    const origWrite = res.write.bind(res);
    const origEnd = res.end.bind(res);
    res.write = (chunk, enc, cb) => {
      if (chunk) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, enc));
      return origWrite(chunk, enc, cb);
    };
    res.end = (chunk, enc, cb) => {
      if (chunk) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, enc));
      const ret = origEnd(chunk, enc, cb);
      resolve({ status: res.statusCode, headers: res.getHeaders(), body: Buffer.concat(chunks).toString('utf8') });
      return ret;
    };
    res.on('error', reject);
    const instance = app.getHttpAdapter().getInstance();
    instance(req, res);
    if (raw) req.push(raw);
    req.push(null);
  });
}

function signRequest(keyId, secret, method, path, body) {
  const raw = body === undefined ? '' : JSON.stringify(body);
  const timestamp = String(Date.now());
  const nonce = randomUUID();
  const sig = agentRequestSignature(secret, keyId, method, path, timestamp, nonce, raw).toString('hex');
  return {
    'x-agent-key-id': keyId,
    'x-agent-nonce': nonce,
    s_t: timestamp,
    s_sign: sig,
  };
}

describe('E14 LLM-as-a-Judge 评测、多模型对比与 Cron/Webhook 触发器', () => {
  describe('Eval 升级（Judge / 并发跑批 / A-B 对比 / 基线 Diff）', () => {
    it('解析 llmJudge 规范、执行语义评分并支持并发跑批（保持用例顺序与同用例串行）', async () => {
      const suite = parseSuite({
        cases: [
          {
            id: 'c1',
            agent: 'bot',
            turns: [
              {
                input: '什么是退货期限？',
                assert: {
                  outputMatchesRegex: '15\\s*天',
                  llmJudge: {
                    metrics: ['faithfulness', 'relevance'],
                    minScore: 0.75,
                    reference: '支持 15 天无理由退货',
                  },
                },
              },
            ],
          },
          {
            id: 'c2',
            agent: 'bot',
            turns: [
              { input: '第一轮', assert: { outputNotEmpty: true } },
              { input: '第二轮', assert: { llmJudge: { criteria: '必须回应第二轮', minScore: 0.8 } } },
            ],
          },
        ],
      });

      let active = 0;
      let maxActive = 0;
      const c2Threads = [];
      const transport = async (req) => {
        active++;
        maxActive = Math.max(maxActive, active);
        await delay(25);
        active--;
        if (req.input === '第一轮' || req.input === '第二轮') {
          c2Threads.push(req.threadId);
        }
        return {
          status: 200,
          body: {
            success: true,
            data: {
              runId: randomUUID(),
              output: req.input === '什么是退货期限？' ? '我们支持 15 天无理由退货。' : `reply:${req.input}`,
              steps: req.input === '什么是退货期限？'
                ? [{ type: 'tool', name: 'retrieve', output: { hits: [{ docId: 'policy.md', text: '15 天无理由退货' }] } }]
                : [],
            },
          },
        };
      };

      const judge = async (req) => {
        const prompt = buildJudgePrompt(req);
        if (req.input === '什么是退货期限？') {
          assert.match(prompt.user, /15 天无理由退货/);
          return parseJudgeResponse('```json\n{"score": 0.92, "metrics": {"faithfulness": 0.95, "relevance": 0.9}, "reasoning": "Accurate and faithful"}\n```', req.spec);
        }
        return parseJudgeResponse('{"score": 0.6, "metrics": {"relevance": 0.6}, "reasoning": "Too brief"}', req.spec);
      };

      const report = await runSuite(suite, transport, { concurrency: 2, judge });
      assert.equal(maxActive, 2);
      assert.equal(c2Threads[0], c2Threads[1]);
      assert.deepEqual(report.cases.map(c => c.id), ['c1', 'c2']);
      assert.equal(report.passed, 1);
      assert.equal(report.failed, 1);
      assert.equal(report.cases[0].turns[0].judge.score, 0.92);
      assert.equal(report.cases[1].turns[1].pass, false);
      assert.match(report.cases[1].turns[1].failures[0], /llmJudge score 0\.6 < 0\.8/);
      assert.equal(report.avgJudgeScore, 0.76);
    });

    it('支持多方案 A/B 对比（runComparison）与基线回归 Diff（diffReports）', async () => {
      const suite = parseSuite({
        cases: [
          { id: 'q1', agent: 'base', turns: [{ input: 'hi', assert: { llmJudge: { criteria: 'helpful', minScore: 0.7 } } }] },
          { id: 'q2', agent: 'base', turns: [{ input: 'math', assert: { outputContains: '42' } }] },
        ],
      });

      const makeTransport = (answer, scoreHint) => async () => ({
        status: 200,
        body: { success: true, data: { runId: 'r', output: `${answer}:${scoreHint}`, steps: [] } },
      });
      const judge = async (req) => ({
        score: req.output.includes('high') ? 0.95 : 0.72,
        metrics: { relevance: req.output.includes('high') ? 0.95 : 0.72 },
        reasoning: 'ok',
      });

      const comparison = await runComparison(suite, [
        { name: 'model-a', agent: 'agent-a', transport: makeTransport('42', 'low') },
        { name: 'model-b', agent: 'agent-b', transport: makeTransport('42', 'high') },
      ], { judge });

      assert.equal(comparison.variants.length, 2);
      assert.equal(comparison.variants[0].avgJudgeScore, 0.72);
      assert.equal(comparison.variants[1].avgJudgeScore, 0.95);
      assert.equal(comparison.cases[0].winner, 'model-b');

      // 基线 Diff：model-b 作为 baseline，model-a 作为 current -> q1 语义分下滑 0.23 (>=0.15) 触发回归
      const diff = diffReports(comparison.variants[1].report, comparison.variants[0].report);
      assert.equal(diff.regressions.length, 1);
      assert.equal(diff.regressions[0].id, 'q1');
      assert.equal(diff.regressions[0].scoreDelta, -0.23);
    });
  });

  describe('Cron 解析器与定时/Webhook 自动化触发器', () => {
    it('标准 5 段 Cron 解析、匹配与下一次执行时间计算', () => {
      assert.equal(validateCronExpression('*/15 9-17 * * 1-5').valid, true);
      assert.equal(validateCronExpression('@daily').valid, true);
      assert.equal(validateCronExpression('99 * * * *').valid, false);
      assert.equal(validateCronExpression('* * *').valid, false);

      const parsed = parseCronExpression('30 14 * * 1');
      // 2026-11-30 是星期一
      assert.equal(matchesCron(parsed, new Date(2026, 10, 30, 14, 30, 0)), true);
      assert.equal(matchesCron(parsed, new Date(2026, 10, 30, 14, 31, 0)), false);

      const next = nextCronDate('0 * * * *', new Date(2026, 10, 30, 10, 15, 0));
      assert.equal(next.getHours(), 11);
      assert.equal(next.getMinutes(), 0);
    });

    it('端到端验证 Cron 调度/手动触发、Webhook HMAC 验签、事件过滤与权限管理', async () => {
      const root = await mkdtemp(join(tmpdir(), 'flico-e14-'));
      let app;
      try {
        const seenInputs = [];
        const mockProvider = {
          async chat(messages) {
            seenInputs.push(messages.at(-1).content);
            return { output: `handled:${messages.at(-1).content}` };
          },
        };

        app = await NestFactory.create(AppModule.register({
          ai: {
            llm: { default: 'mock', models: { mock: { use: mockProvider } } },
            store: {
              trace: join(root, 'trace'),
              memory: join(root, 'memory'),
              vector: join(root, 'vector.json'),
            },
            access: {
              keys: {
                adminKey: { secret: 'admin-sec', scope: 'ops', admin: true, agents: ['ops-bot'] },
                viewerKey: { secret: 'view-sec', scope: 'ops', agents: ['ops-bot'] },
              },
            },
            triggers: {
              enabled: true,
              tickIntervalMs: 60_000,
              cron: [
                {
                  id: 'daily-check',
                  agent: 'ops-bot',
                  schedule: '0 9 * * *',
                  input: 'run daily patrol',
                  scope: 'ops',
                  async: false,
                },
              ],
              webhooks: [
                {
                  id: 'alert-hook',
                  agent: 'ops-bot',
                  secret: 'wh-secret-123',
                  eventHeader: 'x-alert-event',
                  allowedEvents: ['incident.created'],
                  inputTemplate: '[{{event}}] {{payload.title}} (sev={{payload.severity}})',
                  scope: 'ops',
                  async: false,
                },
              ],
            },
          },
        }), { logger: false, rawBody: true });
        await app.init();

        app.get(AgentScannerService).agents.set('ops-bot', { name: 'ops-bot', skills: [], tools: [] });
        const triggerService = app.get(TriggerService);

        // 1. Cron tick 精确触发（同分钟去重不重复触发）
        const matchTime = new Date(2026, 10, 30, 9, 0, 12);
        const firstTick = await triggerService.tick(matchTime);
        assert.equal(firstTick.length, 1);
        assert.equal(firstTick[0].status, 'succeeded');
        assert.ok(firstTick[0].runId);
        const dupTick = await triggerService.tick(new Date(2026, 10, 30, 9, 0, 45));
        assert.equal(dupTick.length, 0);

        // 2. Webhook 错误签名被 401 拒绝
        const whBody = { title: 'DB CPU 95%', severity: 'P1' };
        const badWh = await dispatch(app, 'POST', '/api/ai/triggers/webhooks/alert-hook', {
          'x-alert-event': 'incident.created',
          'x-webhook-signature': 'sha256=' + '0'.repeat(64),
        }, whBody);
        assert.equal(badWh.status, 401);

        // 3. Webhook 合法 HMAC 签名触发并渲染 inputTemplate
        const rawWh = JSON.stringify(whBody);
        const validSig = 'sha256=' + createHmac('sha256', 'wh-secret-123').update(rawWh).digest('hex');
        const okWh = await dispatch(app, 'POST', '/api/ai/triggers/webhooks/alert-hook', {
          'x-alert-event': 'incident.created',
          'x-webhook-signature': validSig,
        }, whBody);
        assert.equal(okWh.status, 202);
        const okWhData = JSON.parse(okWh.body);
        assert.equal(okWhData.data.status, 'succeeded');
        assert.equal(okWhData.output, 'handled:[incident.created] DB CPU 95% (sev=P1)');

        // 4. 非白名单事件被 skipped
        const skipWh = await dispatch(app, 'POST', '/api/ai/triggers/webhooks/alert-hook', {
          'x-alert-event': 'incident.resolved',
          'x-webhook-signature': validSig,
        }, whBody);
        assert.equal(skipWh.status, 202);
        assert.equal(JSON.parse(skipWh.body).data.status, 'skipped');

        // 5. 管理接口：脱敏不返回 secret；无 admin/ingest 权限创建动态触发器返回 403
        const listRes = await dispatch(app, 'GET', '/api/ai/triggers', signRequest('viewerKey', 'view-sec', 'GET', '/api/ai/triggers'));
        assert.equal(listRes.status, 200);
        const listed = JSON.parse(listRes.body).data;
        assert.equal(listed.webhooks[0].hasSecret, true);
        assert.equal(listed.webhooks[0].secret, undefined);

        const createPayload = { id: 'dyn-cron', agent: 'ops-bot', schedule: '*/5 * * * *', input: 'ping', async: false };
        const deniedCreate = await dispatch(app, 'POST', '/api/ai/triggers/cron', signRequest('viewerKey', 'view-sec', 'POST', '/api/ai/triggers/cron', createPayload), createPayload);
        assert.equal(deniedCreate.status, 403);

        const okCreate = await dispatch(app, 'POST', '/api/ai/triggers/cron', signRequest('adminKey', 'admin-sec', 'POST', '/api/ai/triggers/cron', createPayload), createPayload);
        assert.equal(okCreate.status, 201);

        const fireRes = await dispatch(app, 'POST', '/api/ai/triggers/cron/dyn-cron/fire', signRequest('adminKey', 'admin-sec', 'POST', '/api/ai/triggers/cron/dyn-cron/fire'));
        assert.equal(fireRes.status, 201);
        assert.equal(JSON.parse(fireRes.body).data.status, 'succeeded');

        const execRes = await dispatch(app, 'GET', '/api/ai/triggers/executions', signRequest('adminKey', 'admin-sec', 'GET', '/api/ai/triggers/executions'));
        assert.equal(execRes.status, 200);
        assert.ok(JSON.parse(execRes.body).data.length >= 4);
      } finally {
        await app?.close();
        await rm(root, { recursive: true, force: true });
      }
    });
  });
});
