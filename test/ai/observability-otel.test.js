const assert = require('node:assert/strict');
const { createHash, randomUUID } = require('node:crypto');
const { mkdtemp, rm } = require('node:fs/promises');
const { IncomingMessage, ServerResponse } = require('node:http');
const { Duplex } = require('node:stream');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { NestFactory } = require('@nestjs/core');
const { AppModule } = require('../../dist/app.module');
const { agentRequestSignature } = require('../../dist/ai/access/request-signature');
const { AgentScannerService } = require('../../dist/ai/agent/agent-scanner.service');
const { ToolRegistryService } = require('../../dist/ai/tool/tool-registry.service');
const {
  OtlpHttpSpanExporter,
  TelemetryService,
  buildStepSpan,
  generateSpanId,
  generateTraceId,
  toOtlpExportRequest,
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

describe('E13 OpenTelemetry GenAI 可观测性与聚合统计', () => {
  it('构建 GenAI Semantic Conventions Span 并序列化为标准 OTLP/HTTP JSON', () => {
    const traceId = generateTraceId();
    const parentSpanId = generateSpanId();
    assert.match(traceId, /^[0-9a-f]{32}$/);
    assert.match(parentSpanId, /^[0-9a-f]{16}$/);

    const ragSpan = buildStepSpan({
      traceId,
      parentSpanId,
      runId: 'run-1',
      agent: 'support',
      scope: 'tenant-a',
      step: {
        type: 'tool',
        iteration: 1,
        name: 'retrieve',
        source: 'builtin',
        toolCallId: 'call-1',
        output: { hits: [{ docId: 'guide.md', score: 0.91 }] },
        timestamp: new Date().toISOString(),
      },
      startTimeMs: 1700000000000,
      endTimeMs: 1700000000120,
      retrieveToolName: 'retrieve',
      captureContent: false,
    });

    assert.equal(ragSpan.name, 'retrieve retrieve');
    assert.equal(ragSpan.attributes['gen_ai.operation.name'], 'retrieve');
    assert.equal(ragSpan.attributes['flico.rag.hit_count'], 1);
    assert.deepEqual(ragSpan.attributes['flico.rag.doc_ids'], ['guide.md']);
    assert.equal(ragSpan.attributes['flico.tool.output'], undefined);

    const otlp = toOtlpExportRequest([ragSpan], {
      serviceName: 'flico-test',
      serviceVersion: '1.0.6',
      environment: 'test',
    });
    assert.equal(otlp.resourceSpans.length, 1);
    const scopeSpan = otlp.resourceSpans[0].scopeSpans[0].spans[0];
    assert.equal(scopeSpan.traceId, traceId);
    assert.equal(scopeSpan.parentSpanId, parentSpanId);
    assert.equal(scopeSpan.status.code, 1);
    const hitAttr = scopeSpan.attributes.find(a => a.key === 'flico.rag.hit_count');
    assert.deepEqual(hitAttr, { key: 'flico.rag.hit_count', value: { intValue: '1' } });
  });

  it('OtlpHttpSpanExporter 批处理导出、自定义 Header 与错误降级', async () => {
    const received = [];
    const exporter = new OtlpHttpSpanExporter(
      {
        endpoint: 'http://otel-collector.local/v1/traces',
        headers: { Authorization: 'Bearer secret-token' },
        batchSize: 2,
        flushIntervalMs: 60_000,
      },
      { serviceName: 'flico-agent', serviceVersion: '1.0.6' },
      async (url, init) => {
        received.push({ url, headers: init.headers, body: JSON.parse(init.body) });
        return new Response('', { status: 200 });
      },
    );

    const makeSpan = (name) => ({
      traceId: generateTraceId(),
      spanId: generateSpanId(),
      name,
      kind: 'INTERNAL',
      startTimeUnixNano: '1000000',
      endTimeUnixNano: '2000000',
      durationMs: 1,
      attributes: { 'gen_ai.operation.name': 'chat' },
      status: { code: 'OK' },
    });

    exporter.export([makeSpan('s1'), makeSpan('s2'), makeSpan('s3')]);
    await exporter.flush();
    assert.equal(received.length, 2);
    assert.equal(received[0].headers.Authorization, 'Bearer secret-token');
    assert.equal(received[0].body.resourceSpans[0].scopeSpans[0].spans.length, 2);
    assert.equal(received[1].body.resourceSpans[0].scopeSpans[0].spans.length, 1);
    assert.equal(exporter.getStats().exportedSpans, 3);
    assert.equal(exporter.getStats().exportErrors, 0);
    await exporter.shutdown();
  });

  it('全链路 Agent 运行与多 Agent 委派共享 traceId、串联 parentSpanId，并按 scope 隔离指标与 Prometheus 输出', async () => {
    const root = await mkdtemp(join(tmpdir(), 'flico-e13-'));
    const exportedSpans = [];
    let app;
    try {
      const mockProvider = {
        async chat(messages) {
          const last = messages.at(-1);
          const sys = messages[0]?.content ?? '';
          if (sys.includes('CHILD_AGENT')) {
            return {
              output: 'child done',
              usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
            };
          }
          if (last.role === 'tool') {
            return {
              output: 'parent final after delegate',
              usage: { inputTokens: 20, outputTokens: 10, totalTokens: 30 },
            };
          }
          if (String(last.content).includes('delegate-now')) {
            return {
              output: '',
              message: {
                role: 'assistant',
                content: null,
                tool_calls: [{
                  id: 'call-del-1',
                  type: 'function',
                  function: {
                    name: 'agent-delegate',
                    arguments: JSON.stringify({ agent: 'worker', input: 'do sub work' }),
                  },
                }],
              },
              usage: { inputTokens: 15, outputTokens: 8, totalTokens: 23 },
            };
          }
          return {
            output: 'simple reply',
            usage: { inputTokens: 12, outputTokens: 6, totalTokens: 18 },
          };
        },
      };

      app = await NestFactory.create(AppModule.register({
        ai: {
          llm: {
            default: 'mock',
            models: {
              mock: {
                use: mockProvider,
                pricing: { inputPerMillion: 10, outputPerMillion: 20, currency: 'USD' },
              },
            },
          },
          store: {
            trace: join(root, 'trace'),
            memory: join(root, 'memory'),
            vector: join(root, 'vector.json'),
          },
          access: {
            keys: {
              keyA: { secret: 'secret-a', scope: 'scope-a', agents: ['leader', 'worker'] },
              keyB: { secret: 'secret-b', scope: 'scope-b', agents: ['leader', 'worker'] },
              adminKey: { secret: 'secret-admin', scope: 'ops', admin: true, agents: ['leader', 'worker'] },
            },
          },
          observability: {
            enabled: true,
            serviceName: 'flico-e13-demo',
            prometheus: { enabled: true, prefix: 'flico_test' },
            exporter: spans => { exportedSpans.push(...spans); },
          },
        },
      }), { logger: false, rawBody: true });
      await app.init();

      const agents = app.get(AgentScannerService);
      agents.agents.set('leader', { name: 'leader', skills: [], tools: [], delegates: ['worker'], prompt: 'LEADER_AGENT' });
      agents.agents.set('worker', { name: 'worker', skills: [], tools: [], prompt: 'CHILD_AGENT' });

      // scope-a 执行带委派的运行
      const bodyA = { agent: 'leader', input: 'delegate-now' };
      const resA = await dispatch(app, 'POST', '/api/ai/agent/run', signRequest('keyA', 'secret-a', 'POST', '/api/ai/agent/run', bodyA), bodyA);
      assert.equal(resA.status, 201);
      const runA = JSON.parse(resA.body).data;
      assert.equal(runA.output, 'parent final after delegate');

      // scope-b 执行普通运行
      const bodyB = { agent: 'leader', input: 'hello b' };
      const resB = await dispatch(app, 'POST', '/api/ai/agent/run', signRequest('keyB', 'secret-b', 'POST', '/api/ai/agent/run', bodyB), bodyB);
      assert.equal(resB.status, 201);

      // 校验父子委派共享 traceId 且 child invoke_agent.parentSpanId === delegate_agent.spanId
      const parentRoot = exportedSpans.find(s => s.name === 'invoke_agent leader' && s.attributes['flico.run.id'] === runA.runId);
      const delegateSpan = exportedSpans.find(s => s.name === 'delegate_agent worker');
      const childRoot = exportedSpans.find(s => s.name === 'invoke_agent worker');
      assert.ok(parentRoot && delegateSpan && childRoot);
      assert.equal(delegateSpan.traceId, parentRoot.traceId);
      assert.equal(delegateSpan.parentSpanId, parentRoot.spanId);
      assert.equal(childRoot.traceId, parentRoot.traceId);
      assert.equal(childRoot.parentSpanId, delegateSpan.spanId);

      // scope-a 查询指标仅看到自身数据
      const metricsA = await dispatch(app, 'GET', '/api/ai/observability/metrics', signRequest('keyA', 'secret-a', 'GET', '/api/ai/observability/metrics'));
      assert.equal(metricsA.status, 200);
      const mA = JSON.parse(metricsA.body).data;
      assert.equal(mA.runs.total, 2); // leader + delegated worker in scope-a
      assert.equal(mA.steps.delegations, 1);
      assert.ok(mA.tokens.total > 0);
      assert.ok(mA.cost.total > 0);

      // scope-b 仅看到自己的 1 次运行
      const metricsB = await dispatch(app, 'GET', '/api/ai/observability/metrics', signRequest('keyB', 'secret-b', 'GET', '/api/ai/observability/metrics'));
      assert.equal(JSON.parse(metricsB.body).data.runs.total, 1);

      // Prometheus 文本格式
      const prom = await dispatch(app, 'GET', '/api/ai/observability/prometheus', signRequest('adminKey', 'secret-admin', 'GET', '/api/ai/observability/prometheus'));
      assert.equal(prom.status, 200);
      assert.match(prom.body, /flico_test_runs_total\{status="succeeded"\} 3/);
      assert.match(prom.body, /flico_test_delegations_total 1/);

      // 非 admin 调用 flush 返回 403，admin 调用返回 201
      const flushDenied = await dispatch(app, 'POST', '/api/ai/observability/flush', signRequest('keyA', 'secret-a', 'POST', '/api/ai/observability/flush'));
      assert.equal(flushDenied.status, 403);
      const flushOk = await dispatch(app, 'POST', '/api/ai/observability/flush', signRequest('adminKey', 'secret-admin', 'POST', '/api/ai/observability/flush'));
      assert.equal(flushOk.status, 201);

      // /api/ai/agent/config 脱敏展示 observability
      const st = String(Date.now());
      const legacySign = createHash('md5').update(`klx05hb3n1c9ujp8uhxbs2ikkiowp212_${st}`).digest('hex');
      const cfgRes = await dispatch(app, 'GET', '/api/ai/agent/config', { s_t: st, s_sign: legacySign });
      const cfg = JSON.parse(cfgRes.body);
      assert.equal(cfg.observability.enabled, true);
      assert.equal(cfg.observability.serviceName, 'flico-e13-demo');
      assert.equal(cfg.observability.hasCustomExporter, true);
    } finally {
      await app?.close();
      await rm(root, { recursive: true, force: true });
    }
  });

  it('E13 修复回归：审批恢复运行保持单 Trace ID，聚合精确记录 1 次运行与实际 Token（不重复累加）', async () => {
    const root = await mkdtemp(join(tmpdir(), 'otel-approval-resume-'));
    const exportedSpans = [];
    let app;
    try {
      const { SkillScannerService } = require('../../dist/ai/skill/skill-scanner.service');
      app = await NestFactory.create(AppModule.register({
        agentConfig: { threadEnabled: false },
        ai: {
          access: {
            keys: {
              ops: { secret: 'sec-e13-ops', scope: 'e13-team', approve: true },
            },
          },
          llm: {
            default: 'mock',
            models: {
              mock: {
                use: {
                  async chat(messages) {
                    const last = messages.at(-1);
                    if (last.role === 'tool') {
                      return {
                        output: 'resumed-complete',
                        usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
                      };
                    }
                    return {
                      output: '',
                      message: {
                        role: 'assistant',
                        content: null,
                        tool_calls: [{ id: 'tc-e13', type: 'function', function: { name: 'approve-skill', arguments: '{}' } }],
                      },
                      usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
                    };
                  },
                },
              },
            },
          },
          store: {
            trace: join(root, 'trace'),
            memory: { path: join(root, 'memory') },
            vector: { path: join(root, 'vector.json') },
          },
          observability: {
            enabled: true,
            serviceName: 'flico-e13-resume',
            exporter: spans => { exportedSpans.push(...spans); },
          },
        },
      }), { logger: false, rawBody: true });
      await app.init();

      const skill = {
        name: 'approve-skill',
        approval: 'required',
        description: 'requires approval',
        inputSchema: { type: 'object' },
        execute: async () => ({ ok: true }),
      };
      app.get(SkillScannerService).get = name => (name === 'approve-skill' ? skill : undefined);
      app.get(AgentScannerService).agents.set('approver-agent', {
        name: 'approver-agent',
        skills: ['approve-skill'],
        tools: [],
      });

      const submitBody = { agent: 'approver-agent', input: 'trigger approval' };
      const submitRes = await dispatch(
        app, 'POST', '/api/ai/agent/runs',
        signRequest('ops', 'sec-e13-ops', 'POST', '/api/ai/agent/runs', submitBody),
        submitBody,
      );
      assert.equal(submitRes.status, 202);
      const { runId } = JSON.parse(submitRes.body).data;

      let paused;
      for (let i = 0; i < 60; i++) {
        const res = await dispatch(app, 'GET', `/api/ai/agent/runs/${runId}`, signRequest('ops', 'sec-e13-ops', 'GET', `/api/ai/agent/runs/${runId}`));
        paused = JSON.parse(res.body).data;
        if (paused.status === 'waiting_approval') break;
        await new Promise(resolve => setTimeout(resolve, 10));
      }
      assert.equal(paused.status, 'waiting_approval');

      const approveBody = { approvalId: paused.approval.id, approved: true };
      const approveRes = await dispatch(
        app, 'POST', `/api/ai/agent/runs/${runId}/approval`,
        signRequest('ops', 'sec-e13-ops', 'POST', `/api/ai/agent/runs/${runId}/approval`, approveBody),
        approveBody,
      );
      assert.equal(approveRes.status, 202);

      let finalRun;
      for (let i = 0; i < 60; i++) {
        const res = await dispatch(app, 'GET', `/api/ai/agent/runs/${runId}`, signRequest('ops', 'sec-e13-ops', 'GET', `/api/ai/agent/runs/${runId}`));
        finalRun = JSON.parse(res.body).data;
        if (finalRun.status === 'succeeded') break;
        await new Promise(resolve => setTimeout(resolve, 10));
      }
      assert.equal(finalRun.status, 'succeeded');
      assert.equal(finalRun.usage.totalTokens, 4);

      const metricsRes = await dispatch(
        app, 'GET', '/api/ai/observability/metrics',
        signRequest('ops', 'sec-e13-ops', 'GET', '/api/ai/observability/metrics'),
      );
      const metrics = JSON.parse(metricsRes.body).data;
      assert.equal(metrics.runs.total, 1);
      assert.equal(metrics.runs.succeeded, 1);
      assert.equal(metrics.runs.waitingApproval, 0);
      assert.equal(metrics.tokens.total, 4);
      assert.equal(metrics.tokens.input, 2);
      assert.equal(metrics.tokens.output, 2);

      const runSpans = exportedSpans.filter(s => s.attributes['flico.run.id'] === runId);
      const uniqueTraceIds = new Set(runSpans.map(s => s.traceId));
      assert.equal(uniqueTraceIds.size, 1, `Expected 1 traceId for resumed run, got ${uniqueTraceIds.size}`);
    } finally {
      await app?.close();
      await rm(root, { recursive: true, force: true });
    }
  });

  it('回归(P2-5): 跨副本审批恢复与跨副本取消后，A/B 运行总数、待审批与成功率指标保持一致且支持共享存储对账', async () => {
    const root = await mkdtemp(join(tmpdir(), 'otel-cross-replica-'));
    const { SkillScannerService } = require('../../dist/ai/skill/skill-scanner.service');
    const { LangGraphOrchestratorService } = require('../../dist/ai/runtime/langgraph/langgraph-orchestrator.service');

    const sharedTraces = new Map();
    const sharedTraceStore = {
      async save(run) { sharedTraces.set(run.runId, structuredClone(run)); },
      async load(id) { return sharedTraces.has(id) ? structuredClone(sharedTraces.get(id)) : null; },
      async list(query) {
        return [...sharedTraces.values()].filter(r => r.scope === query.scope).slice(query.offset, query.offset + query.limit);
      },
    };

    const exportedSpans = [];
    const createPod = async (podName) => {
      const app = await NestFactory.create(AppModule.register({
        agentConfig: { threadEnabled: false },
        ai: {
          access: {
            keys: {
              ops: { secret: 'sec-cross-ops', scope: 'cross-team', approve: true },
            },
          },
          llm: {
            default: 'mock',
            models: {
              mock: {
                use: {
                  async chat(messages) {
                    const last = messages.at(-1);
                    if (last.role === 'tool') {
                      return {
                        output: `done-on-${podName}`,
                        usage: { inputTokens: 2, outputTokens: 1, totalTokens: 3 },
                      };
                    }
                    return {
                      output: '',
                      message: {
                        role: 'assistant',
                        content: null,
                        tool_calls: [{ id: 'tc-cross', type: 'function', function: { name: 'gate-op', arguments: '{}' } }],
                      },
                      usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
                    };
                  },
                },
              },
            },
          },
          store: {
            trace: { use: sharedTraceStore },
            memory: { path: join(root, `${podName}-memory`) },
            vector: { path: join(root, `${podName}-vector.json`) },
          },
          observability: {
            enabled: true,
            serviceName: `flico-${podName}`,
            exporter: spans => { exportedSpans.push(...spans); },
          },
        },
      }), { logger: false, rawBody: true });
      await app.init();
      const skill = {
        name: 'gate-op',
        approval: 'required',
        description: 'gate',
        inputSchema: { type: 'object' },
        execute: async () => ({ ok: true }),
      };
      app.get(SkillScannerService).get = name => (name === 'gate-op' ? skill : undefined);
      app.get(AgentScannerService).agents.set('cross-agent', {
        name: 'cross-agent',
        skills: ['gate-op'],
        tools: [],
      });
      return app;
    };

    const podA = await createPod('podA');
    const podB = await createPod('podB');
    try {
      const orchA = podA.get(LangGraphOrchestratorService);
      const orchB = podB.get(LangGraphOrchestratorService);
      const telA = podA.get(TelemetryService);
      const telB = podB.get(TelemetryService);
      const access = { scope: 'cross-team', approve: true };

      // 1) A 暂停审批，此时 A 记 total=1, waitingApproval=1，B 记 total=0
      const paused = await orchA.run('cross-agent', 'start-on-a', undefined, undefined, access);
      assert.equal(paused.status, 'waiting_approval');
      const midA = telA.getMetrics('cross-team');
      assert.equal(midA.runs.total, 1);
      assert.equal(midA.runs.waitingApproval, 1);

      // 2) B 批准并恢复完成
      await orchB.decide(paused.runId, paused.approval.id, true, access);
      let completed;
      for (let i = 0; i < 60; i++) {
        completed = await orchB.find(paused.runId, access);
        if (completed?.status === 'succeeded') break;
        await new Promise(resolve => setTimeout(resolve, 10));
      }
      assert.equal(completed.status, 'succeeded');

      const mA = JSON.parse((await dispatch(
        podA, 'GET', '/api/ai/observability/metrics',
        signRequest('ops', 'sec-cross-ops', 'GET', '/api/ai/observability/metrics'),
      )).body).data;
      const mB = JSON.parse((await dispatch(
        podB, 'GET', '/api/ai/observability/metrics',
        signRequest('ops', 'sec-cross-ops', 'GET', '/api/ai/observability/metrics'),
      )).body).data;

      // A 的待审批计数已清除且不残留孤立总数；B 完整记为总数 1、成功 1
      assert.equal(mA.runs.total, 0);
      assert.equal(mA.runs.waitingApproval, 0);
      assert.equal(mA.runs.succeeded, 0);

      assert.equal(mB.runs.total, 1);
      assert.equal(mB.runs.waitingApproval, 0);
      assert.equal(mB.runs.succeeded, 1);
      assert.equal(mB.byAgent[0].runsTotal, 1);
      assert.equal(mB.byAgent[0].runsSucceeded, 1);
      assert.equal(mB.byAgent[0].runsWaitingApproval, 0);

      // 集群聚合口径：总数 1、成功 1、待批 0、Token 2 + 3 = 5（不重复累加）
      assert.equal(mA.runs.total + mB.runs.total, 1);
      assert.equal(mA.runs.succeeded + mB.runs.succeeded, 1);
      assert.equal(mA.runs.waitingApproval + mB.runs.waitingApproval, 0);
      assert.equal(mA.tokens.total + mB.tokens.total, 5);

      // 同一 runId 在 A 与 B 导出的 Span 仍共享同一个 traceId
      const spansForRun = exportedSpans.filter(s => s.attributes['flico.run.id'] === paused.runId);
      assert.equal(new Set(spansForRun.map(s => s.traceId)).size, 1);

      // 3) 跨副本取消：A 暂停，B 取消 -> A 清除等待审批，B 记 total+1, cancelled+1
      const paused2 = await orchA.run('cross-agent', 'cancel-cross', undefined, undefined, access);
      assert.equal(paused2.status, 'waiting_approval');
      assert.equal(telA.getMetrics('cross-team').runs.waitingApproval, 1);
      await orchB.cancel(paused2.runId, access);
      assert.equal(telA.getMetrics('cross-team').runs.waitingApproval, 0);
      assert.equal(telA.getMetrics('cross-team').runs.total, 0);
      assert.equal(telB.getMetrics('cross-team').runs.total, 2);
      assert.equal(telB.getMetrics('cross-team').runs.cancelled, 1);

      // 4) 跨进程对账模拟：直接修改共享 TraceStore 状态（绕过同进程事件），调用 reconcileWaitingRuns() 精准清除过期待批计数
      const isolatedTel = new TelemetryService(
        { get: key => (key === 'ai.observability' || key === 'ai' ? (key === 'ai' ? { observability: { enabled: true } } : { enabled: true }) : undefined) },
        sharedTraceStore,
      );
      const fakeRunId = 'cross-proc-run-' + randomUUID();
      await sharedTraceStore.save({
        runId: fakeRunId,
        agent: 'cross-agent',
        input: 'x',
        output: '',
        steps: [],
        threadId: 't-proc',
        scope: 'proc-scope',
        status: 'waiting_approval',
        approval: { id: 'appr-proc-1', kind: 'skill', name: 'gate-op', input: {} },
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      });
      const ctx = isolatedTel.startRunContext({ runId: fakeRunId, agent: 'cross-agent', threadId: 't-proc', scope: 'proc-scope' });
      isolatedTel.finishRunContext(ctx, { status: 'waiting_approval', approvalId: 'appr-proc-1' });
      assert.equal(isolatedTel.getMetrics('proc-scope').runs.total, 1);
      assert.equal(isolatedTel.getMetrics('proc-scope').runs.waitingApproval, 1);

      // 模拟另一独立 OS 进程完成了该审批
      const stored = await sharedTraceStore.load(fakeRunId);
      stored.status = 'succeeded';
      delete stored.approval;
      await sharedTraceStore.save(stored);

      await isolatedTel.reconcileWaitingRuns();
      assert.equal(isolatedTel.getMetrics('proc-scope').runs.waitingApproval, 0);
      assert.equal(isolatedTel.getMetrics('proc-scope').runs.total, 0);
      await isolatedTel.onModuleDestroy();
    } finally {
      await podA.close();
      await podB.close();
      await rm(root, { recursive: true, force: true });
    }
  });
});
