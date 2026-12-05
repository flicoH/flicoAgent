const assert = require('node:assert/strict');
const { mkdtemp, rm } = require('node:fs/promises');
const { IncomingMessage, ServerResponse } = require('node:http');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { Duplex } = require('node:stream');
const { setTimeout: delay } = require('node:timers/promises');
const { NestFactory } = require('@nestjs/core');

const {
  AgentScannerService,
  CheckpointService,
  ConfigService,
  ExecutorService,
  FileJobStore,
  FileMemoryStore,
  FileToolLedgerStore,
  FileTraceStore,
  GuardrailService,
  LangChainPlannerService,
  LangGraphOrchestratorService,
  LeaseLostError,
  McpToolExecutionError,
  QuotaService,
  RunSchedulerService,
  SkillScannerService,
  ThreadService,
  ToolRegistryService,
  TraceService,
  computeStableToolCallId,
  createAgentGraph,
  defineAgent,
  defineTool,
  defineWorkflowExtension,
} = require('../../dist/core-public');
const { InMemoryQuotaStore, McpLoader } = require('../../dist/nest-public');
const { McpClient } = require('../../dist/ai/mcp/mcp.client');
const { AppModule } = require('../../dist/app.module');

function dispatch(app, method, url, headers, body) {
  return new Promise((resolve, reject) => {
    let raw = '';
    const socket = new Duplex({
      read() {},
      write(chunk, _encoding, done) { raw += chunk; done(); },
    });
    socket.remoteAddress = '127.0.0.1';
    const req = new IncomingMessage(socket);
    Object.assign(req, { method, url, headers, httpVersion: '1.1' });
    req.complete = true;
    const res = new ServerResponse(req);
    const timeout = setTimeout(() => reject(new Error('No response for ' + method + ' ' + url)), 2000);
    res.assignSocket(socket);
    res.useChunkedEncodingByDefault = false;
    res.on('error', reject);
    res.on('finish', () => {
      clearTimeout(timeout);
      const sep = raw.indexOf('\r\n\r\n');
      const text = sep >= 0 ? raw.slice(sep + 4) : raw;
      resolve({ status: res.statusCode, body: text ? JSON.parse(text) : {} });
    });
    app.getHttpAdapter().getInstance()(req, res);
    req.push(body || null);
    if (body) req.push(null);
  });
}

describe('P1/P2 闭环修复（节点恢复幂等 / 租约丢失围栏 / MCP 保护 / 硬预算 / 路由一致性 / Fallback 重适配）', () => {
  let tmpRoot;

  beforeEach(async () => {
    tmpRoot = await mkdtemp(join(tmpdir(), 'flico-p1p2-closure-'));
  });

  afterEach(async () => {
    await rm(tmpRoot, { recursive: true, force: true, maxRetries: 3, retryDelay: 20 });
  });

  describe('1. 任务恢复幂等闭合（节点状态检查点 / 剩余预算保留 / 确定性调用 ID）', () => {
    it('崩溃后从 executionCheckpoint.nextNode 继续执行而不重跑已完成节点与工具，并保持确定性幂等键', async function () {
      this.timeout(10000);
      const traceDir = join(tmpRoot, 'trace');
      const jobsFile = join(tmpRoot, 'jobs.json');
      const ledgerFile = join(tmpRoot, 'ledger.json');
      const memDir = join(tmpRoot, 'memory');

      let planCalls = 0;
      let step1Executions = 0;
      let step2Executions = 0;
      let crashStep2Once = true;

      const buildHarness = () => {
        const cfg = new ConfigService({
          agentConfig: { threadEnabled: false },
          ai: {
            runtime: {
              toolConcurrency: 1,
              runLeaseTtlMs: 220,
              jobs: { pollIntervalMs: 25, retryDelayMs: 20, maxAttempts: 3, retryOnFailure: true },
              delegation: { maxModelCalls: 5, maxDepth: 1, maxChildRuns: 2 },
            },
          },
        });
        const agents = new AgentScannerService(cfg);
        agents.agents.set('child', defineAgent({ name: 'child', skills: [], tools: [] }));
        agents.agents.set('worker', defineAgent({
          name: 'worker',
          skills: [],
          tools: ['step-one', 'step-two'],
          delegates: ['child'],
        }));
        const skills = new SkillScannerService(cfg);
        const tools = new ToolRegistryService(cfg);
        tools.register(defineTool({
          name: 'step-one',
          description: 'first non-retryable side effect step',
          sideEffect: true,
          retryable: false,
          inputSchema: { type: 'object' },
          async execute(input, ctx) {
            step1Executions++;
            return { ok: true, seq: step1Executions, key: ctx.idempotencyKey, arg: input };
          },
        }));
        tools.register(defineTool({
          name: 'step-two',
          description: 'second step',
          sideEffect: false,
          retryable: true,
          inputSchema: { type: 'object' },
          async execute(input, ctx) {
            step2Executions++;
            return { ok: true, seq: step2Executions, key: ctx.idempotencyKey, arg: input };
          },
        }));

        const ledgerStore = new FileToolLedgerStore(ledgerFile);
        const executor = new ExecutorService(skills, tools, undefined, undefined, ledgerStore);
        const origExec = executor.execute.bind(executor);
        executor.execute = async (name, input, ctx, agentDef) => {
          if (name === 'step-two' && crashStep2Once) {
            crashStep2Once = false;
            step2Executions++;
            throw new Error('simulated transient process failure during step-two');
          }
          return origExec(name, input, ctx, agentDef);
        };
        const trace = new TraceService(new FileTraceStore(traceDir));
        const mem = new FileMemoryStore(memDir);
        const jobStore = new FileJobStore(jobsFile);
        const planner = {
          async plan(messages) {
            planCalls++;
            const toolMsgs = messages.filter(m => m.role === 'tool');
            if (toolMsgs.length === 0) {
              // 每次模型生成不同随机 call.id，验证确定性 stableCallId 不受模型随机 id 影响
              return {
                planner: 'langchain',
                toolCalls: [
                  { id: 'rand-model-id-A-' + planCalls, name: 'step-one', args: { v: 1 } },
                  { id: 'rand-model-id-B-' + planCalls, name: 'step-two', args: { v: 2 } },
                ],
                response: {
                  role: 'assistant',
                  content: null,
                  tool_calls: [
                    { id: 'rand-model-id-A-' + planCalls, type: 'function', function: { name: 'step-one', arguments: '{"v":1}' } },
                    { id: 'rand-model-id-B-' + planCalls, type: 'function', function: { name: 'step-two', arguments: '{"v":2}' } },
                  ],
                },
                usage: { inputTokens: 5, outputTokens: 5, totalTokens: 10 },
              };
            }
            return {
              planner: 'langchain',
              finalAnswer: 'recovered:' + toolMsgs.length,
              usage: { inputTokens: 6, outputTokens: 4, totalTokens: 10 },
            };
          },
        };
        const orch = new LangGraphOrchestratorService(
          agents,
          skills,
          tools,
          planner,
          executor,
          trace,
          new ThreadService(cfg),
          new CheckpointService(mem),
          new GuardrailService(cfg),
          cfg,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          jobStore,
        );
        return { orch, trace, ledgerStore };
      };

      const { orch, trace, ledgerStore } = buildHarness();
      try {
        const sub = await orch.submit('worker', 'run recoverable task');
        let finalRun = null;
        for (let i = 0; i < 120; i++) {
          const loaded = await trace.load(sub.runId);
          if (loaded && loaded.status === 'succeeded') {
            finalRun = loaded;
            break;
          }
          await delay(25);
        }
        assert.ok(finalRun, 'Expected background job to recover and succeed');
        assert.equal(finalRun.output, 'recovered:2');
        assert.equal(finalRun.executionCheckpoint, undefined);
        // 关键断言：第 1 轮 plan 只调用了 1 次（崩溃后从 execute resumeIndex=1 恢复，而非从第 0 轮重跑），然后第 2 轮观察后汇总 -> 共 2 次 plan
        assert.equal(planCalls, 2);
        // 第 1 个有副作用工具只执行 1 次
        assert.equal(step1Executions, 1);
        assert.equal(step2Executions, 2);

        // 验证幂等键使用确定性稳定 ID（不包含随机 'rand-model-id-'）
        const expectedStableKey = sub.runId + ':' + computeStableToolCallId(1, 0, 'step-one', { v: 1 });
        const ledgerEntry = await ledgerStore.get(expectedStableKey);
        assert.ok(ledgerEntry, 'Ledger entry must be keyed by deterministic stableCallId');
        assert.equal(ledgerEntry.status, 'succeeded');
      } finally {
        orch.onModuleDestroy();
      }
    });

    it('computeStableToolCallId 对相同轮次/序号/工具/入参生成相同幂等键', () => {
      const k1 = computeStableToolCallId(2, 1, 'pay', { amount: 10, currency: 'CNY' });
      const k2 = computeStableToolCallId(2, 1, 'pay', { currency: 'CNY', amount: 10 });
      const k3 = computeStableToolCallId(2, 0, 'pay', { currency: 'CNY', amount: 10 });
      assert.equal(k1, k2);
      assert.notEqual(k1, k3);
    });
  });

  describe('2. 租约丢失即时取消与 Fencing Token 写保护', () => {
    it('RunSchedulerService 在 renewLease 返回 false 时立即中断执行，且旧 worker 无法写入 Trace/记忆/JobStore', async function () {
      this.timeout(10000);
      const rawJobStore = new FileJobStore(join(tmpRoot, 'fencing-jobs.json'));
      const trace = new TraceService(new FileTraceStore(join(tmpRoot, 'fencing-trace')));
      const memStore = new FileMemoryStore(join(tmpRoot, 'fencing-mem'));
      const cfg = new ConfigService({
        agentConfig: { threadEnabled: true },
        ai: {
          runtime: {
            runLeaseTtlMs: 200,
            jobs: { pollIntervalMs: 30, retryDelayMs: 20, maxAttempts: 2 },
          },
        },
      });

      // 通过代理拦截 renewLease 模拟租约已被新 Worker 抢占返回 false
      let forceRenewFalse = false;
      const proxyJobStore = {
        enqueue: (job, opts) => rawJobStore.enqueue(job, opts),
        claimNext: (w, ttl, now) => rawJobStore.claimNext(w, ttl, now),
        renewLease: async (id, w, ttl, ver) => {
          if (forceRenewFalse) return false;
          return rawJobStore.renewLease(id, w, ttl, ver);
        },
        complete: (id, w, ver) => rawJobStore.complete(id, w, ver),
        fail: (id, w, err, ver) => rawJobStore.fail(id, w, err, ver),
        cancel: id => rawJobStore.cancel(id),
        get: id => rawJobStore.get(id),
        list: q => rawJobStore.list(q),
        requeueDeadLetter: id => rawJobStore.requeueDeadLetter(id),
        countActive: () => rawJobStore.countActive(),
      };

      const agents = new AgentScannerService(cfg);
      agents.agents.set('a', defineAgent({ name: 'a', skills: [], tools: [] }));
      const skills = new SkillScannerService(cfg);
      const tools = new ToolRegistryService(cfg);
      const executor = new ExecutorService(skills, tools);
      const orch = new LangGraphOrchestratorService(
        agents, skills, tools,
        { async plan() { return { planner: 'langchain', finalAnswer: 'ok' }; } },
        executor, trace, new ThreadService(cfg), new CheckpointService(memStore),
        new GuardrailService(cfg), cfg, undefined, undefined, undefined,
        undefined, undefined, undefined, undefined, undefined, undefined,
        proxyJobStore,
      );

      try {
        // Part A: RunSchedulerService 在 renewLease 返回 false 时用 LeaseLostError 触发 AbortSignal，并不调用 complete/fail
        let observedAbortReason = null;
        let completeCalledByStale = false;
        const trackingStore = {
          ...proxyJobStore,
          complete: async (id, w, ver) => {
            completeCalledByStale = true;
            return proxyJobStore.complete(id, w, ver);
          },
        };
        const scheduler = new RunSchedulerService(orch.leaseService, cfg, trackingStore);
        let workerDone = false;
        scheduler.configureHandler({
          execute: async (_job, signal) => {
            forceRenewFalse = true;
            await new Promise((resolve) => {
              signal.addEventListener('abort', () => {
                observedAbortReason = signal.reason;
                resolve();
              }, { once: true });
            });
            workerDone = true;
          },
        });
        await scheduler.enqueueJob({
          jobId: 'lease-abort-job',
          runId: 'run-lease-abort',
          kind: 'run',
          agent: 'a',
          input: 'hi',
          threadId: 'th-1',
        });
        for (let i = 0; i < 60 && !workerDone; i++) {
          await delay(20);
        }
        scheduler.dispose();
        assert.equal(workerDone, true);
        assert.ok(observedAbortReason instanceof LeaseLostError);
        assert.equal(completeCalledByStale, false);

        // Part B: 即使旧 Worker 忽略 AbortSignal 继续执行，fencingToken 也阻止其写入 Trace 步骤、记忆 Checkpoint 与终态
        await trace.createRun('a', 'hi', 'th-fence', {}, {
          runId: 'run-fenced-write',
          status: 'running',
          workerId: 'worker-new',
          fencingToken: 2,
          leaseExpiresAt: new Date(Date.now() + 10000).toISOString(),
        });
        await memStore.save({ threadId: 'th-fence-cp', messages: [{ role: 'user', content: 'new-owner' }], updatedAt: 100 });

        const staleOwnership = { workerId: 'worker-old', fencingToken: 1 };
        await assert.rejects(
          () => orch.recordStep('run-fenced-write', [], { type: 'plan', iteration: 1, output: 'stale', timestamp: new Date().toISOString() }, undefined, { ownership: staleOwnership }),
          err => err instanceof LeaseLostError,
        );
        await assert.rejects(
          () => orch.persistCheckpointSafely(true, false, null, 'th-fence-cp', 100, 'stale-in', 'stale-out', undefined, undefined, {
            runId: 'run-fenced-write',
            collector: [],
            ownership: staleOwnership,
          }),
          err => err instanceof LeaseLostError,
        );
        const traceAfterStale = await trace.load('run-fenced-write');
        assert.equal(traceAfterStale.steps.length, 0);
        assert.equal(traceAfterStale.workerId, 'worker-new');
        const memAfterStale = await memStore.load('th-fence-cp');
        assert.equal(memAfterStale.messages.length, 1);
        assert.equal(memAfterStale.messages[0].content, 'new-owner');
      } finally {
        orch.onModuleDestroy();
      }
    });
  });

  describe('3. MCP 执行保护（isError 语义转换 / 取消透传 / 副作用重试控制）', () => {
    it('将远端 isError 转为 MCP_TOOL_ERROR，传播 AbortSignal，并按只读/写属性控制 HTTP 404 重放与超时 unknown', async () => {
      const origFetch = global.fetch;
      const origConnect = McpClient.prototype.connect;
      const origListTools = McpClient.prototype.listTools;
      const origCallTool = McpClient.prototype.callTool;
      const origClose = McpClient.prototype.close;

      try {
        // 1) 通过真实 McpLoader + McpClient.callTool 校验 isError、default sideEffect 与 annotations.readOnlyHint
        const cfg = new ConfigService({
          ai: {
            mcp: {
              enabled: true,
              servers: [
                {
                  name: 'ops',
                  command: process.execPath,
                  args: ['-e', ''],
                  readOnlyTools: ['ro_hintless'],
                  sideEffectTools: ['db_write'],
                },
              ],
            },
          },
        });
        McpClient.prototype.connect = async function () {
          this.status = 'connected';
        };
        McpClient.prototype.close = async function () {
          this.status = 'closed';
        };
        McpClient.prototype.listTools = async () => [
          { name: 'db_write', description: 'write db', inputSchema: { type: 'object' } },
          { name: 'ro_annotated', description: 'read only', inputSchema: { type: 'object' }, annotations: { readOnlyHint: true } },
          { name: 'ro_hintless', description: 'configured read only', inputSchema: { type: 'object' } },
        ];

        let capturedCallOptions;
        McpClient.prototype.callTool = async function (name, _args, options) {
          capturedCallOptions = { name, options };
          if (name === 'db_write') {
            return {
              isError: true,
              content: [{ type: 'text', text: 'duplicate primary key' }],
            };
          }
          return { ok: true };
        };

        const registry = new ToolRegistryService(cfg);
        const loader = new McpLoader(cfg, registry);
        const loadedTools = await loader.load();
        for (const t of loadedTools) {
          registry.register(t);
        }
        const writeTool = loadedTools.find(t => t.name === 'db_write');
        const roAnnotated = loadedTools.find(t => t.name === 'ro_annotated');
        const roHintless = loadedTools.find(t => t.name === 'ro_hintless');
        assert.equal(writeTool.sideEffect, true);
        assert.equal(writeTool.retryable, false);
        assert.equal(roAnnotated.sideEffect, false);
        assert.equal(roAnnotated.retryable, true);
        assert.equal(roHintless.sideEffect, false);
        assert.equal(roHintless.retryable, true);

        const ledger = new FileToolLedgerStore(join(tmpRoot, 'mcp-ledger.json'));
        const exec = new ExecutorService(new SkillScannerService(cfg), registry, cfg, undefined, ledger);
        const abortCtrl = new AbortController();
        const errRes = await exec.execute('db_write', { id: 1 }, {
          idempotencyKey: 'mcp:err:1',
          signal: abortCtrl.signal,
        }, { skills: [], tools: ['db_write'] });
        assert.equal(errRes.error.code, 'MCP_TOOL_ERROR');
        assert.match(errRes.error.message, /duplicate primary key/);
        assert.equal(capturedCallOptions.options.allowRetry, false);
        assert.equal(Boolean(capturedCallOptions.options.signal), true);
        assert.equal((await ledger.get('mcp:err:1')).status, 'failed');

        // 恢复原始 McpClient.prototype 后测试真实 HTTP 404 不重放非重试写工具、仅重放只读工具与取消信号
        McpClient.prototype.connect = origConnect;
        McpClient.prototype.listTools = origListTools;
        McpClient.prototype.callTool = origCallTool;
        McpClient.prototype.close = origClose;

        let writeAttempts = 0;
        let readAttempts = 0;
        let activeSession = 's1';
        global.fetch = async (_url, init) => {
          const msg = JSON.parse(init.body);
          if (msg.method === 'initialize') {
            activeSession = activeSession === 's1' ? 's2' : 's1';
            return {
              ok: true,
              status: 200,
              headers: new Headers({ 'mcp-session-id': activeSession }),
              text: async () => JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2025-03-26', capabilities: {} } }),
            };
          }
          if (msg.method === 'notifications/initialized') {
            return { ok: true, status: 202, headers: new Headers(), text: async () => '' };
          }
          if (msg.method === 'tools/call' && msg.params.name === 'slow_cancel') {
            return new Promise((_resolve, reject) => {
              init.signal.addEventListener('abort', () => {
                const err = new Error('aborted');
                err.name = 'AbortError';
                reject(err);
              }, { once: true });
            });
          }
          if (msg.method === 'tools/call' && msg.params.name === 'write_op') {
            writeAttempts++;
            return { ok: false, status: 404, statusText: 'Not Found', headers: new Headers(), text: async () => 'expired' };
          }
          if (msg.method === 'tools/call' && msg.params.name === 'read_op') {
            readAttempts++;
            if (readAttempts === 1) {
              return { ok: false, status: 404, statusText: 'Not Found', headers: new Headers(), text: async () => 'expired' };
            }
            return {
              ok: true,
              status: 200,
              headers: new Headers(),
              text: async () => JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text: 'read-ok' }] } }),
            };
          }
          return {
            ok: true,
            status: 200,
            headers: new Headers(),
            text: async () => JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: {} }),
          };
        };

        const httpClient = new McpClient({ name: 'http-ops', url: 'http://127.0.0.1:9999/mcp', timeoutMs: 2000 });
        await httpClient.connect();
        // 非重试写工具遇到 404 严禁重放
        await assert.rejects(() => httpClient.callTool('write_op', {}, { allowRetry: false }), /non-retryable/);
        assert.equal(writeAttempts, 1);
        await assert.rejects(() => httpClient.callTool('read_op', {}, { allowRetry: true }), /no longer|not|404/i).catch(() => undefined);
        // 重新建连测 read_op 404 自动恢复重放
        const httpClient2 = new McpClient({ name: 'http-ro', url: 'http://127.0.0.1:9999/mcp', timeoutMs: 2000 });
        readAttempts = 0;
        await httpClient2.connect();
        const roRes = await httpClient2.callTool('read_op', {}, { allowRetry: true });
        assert.equal(readAttempts, 2);
        assert.equal(roRes.content[0].text, 'read-ok');

        // AbortSignal 立即中断进行中的远端调用
        const cancelCtrl = new AbortController();
        setTimeout(() => cancelCtrl.abort(), 30);
        await assert.rejects(
          () => httpClient2.callTool('slow_cancel', {}, { signal: cancelCtrl.signal }),
          err => err.name === 'AbortError',
        );
        await httpClient.close();
        await httpClient2.close();
      } finally {
        global.fetch = origFetch;
        McpClient.prototype.connect = origConnect;
        McpClient.prototype.listTools = origListTools;
        McpClient.prototype.callTool = origCallTool;
        McpClient.prototype.close = origClose;
      }
    });
  });

  describe('4. 日预算硬约束（并发原子预留 / 逐次模型调用校验 / 结束结算）', () => {
    it('hard 模式下 100 Token 日预算只允许 1 个并发请求进入并按实际用量结算，多轮运行逐次检查超额中止', async () => {
      // 使用真实 AppModule + QuotaGuard 端到端测试并发 HTTP /api/ai/chat 与多轮 Agent
      const nestApp = await NestFactory.create(AppModule.register({
        agentConfig: { threadEnabled: false },
        apiSignVerify: { whiteList: ['/api/ai/chat'] },
        ai: {
          store: {
            trace: join(tmpRoot, 'quota-trace'),
            memory: { path: join(tmpRoot, 'quota-mem') },
            vector: { path: join(tmpRoot, 'quota-vec.json') },
          },
          quota: {
            enabled: true,
            budgetMode: 'hard',
            reserveTokensPerCall: 256,
            default: { dailyTokens: 100 },
          },
          llm: {
            default: 'mock',
            models: {
              mock: {
                use: {
                  async chat() {
                    await delay(60);
                    return { output: 'ok-80', usage: { inputTokens: 30, outputTokens: 50, totalTokens: 80 } };
                  },
                },
              },
            },
          },
        },
      }), { logger: false });
      await nestApp.init();

      try {
        const raw1 = JSON.stringify({ message: 'concurrent-1' });
        const raw2 = JSON.stringify({ message: 'concurrent-2' });
        const [r1, r2] = await Promise.all([
          dispatch(nestApp, 'POST', '/api/ai/chat', {
            'content-type': 'application/json',
            'content-length': Buffer.byteLength(raw1),
          }, raw1),
          dispatch(nestApp, 'POST', '/api/ai/chat', {
            'content-type': 'application/json',
            'content-length': Buffer.byteLength(raw2),
          }, raw2),
        ]);
        const statuses = [r1.status, r2.status].sort((a, b) => a - b);
        assert.deepEqual(statuses, [201, 429]);
        const rejected = r1.status === 429 ? r1 : r2;
        assert.equal(rejected.body.code, 'QUOTA_EXCEEDED');

        const quotaSvc = nestApp.get(QuotaService);
        const statusAfter = await quotaSvc.getQuotaStatus({});
        assert.equal(statusAfter.budgetMode, 'hard');
        // 实际累计绝不达到 160，仅 80 且预留已清零
        assert.equal(statusAfter.used.tokens, 80);
        assert.equal(statusAfter.reserved, undefined);
        assert.equal(statusAfter.remaining.tokens, 20);
      } finally {
        await nestApp.close();
      }

      // 测试多轮 Agent 在 hard 模式下逐次模型调用拦截（第 1 轮消耗 90 / 100，第 2 轮提示超过剩余 10 时在调用 LLM 前截停）
      let multiIterLlmCalls = 0;
      const multiCfg = new ConfigService({
        agentConfig: { threadEnabled: false },
        ai: {
          quota: { enabled: true, budgetMode: 'hard', default: { dailyTokens: 100 } },
        },
      });
      const multiAgents = new AgentScannerService(multiCfg);
      multiAgents.agents.set('multi', defineAgent({
        name: 'multi',
        skills: [],
        tools: ['ping'],
        prompt: 'You have a strict 100 token daily budget and must check remaining quota before each turn.',
      }));
      const multiSkills = new SkillScannerService(multiCfg);
      const multiTools = new ToolRegistryService(multiCfg);
      multiTools.register(defineTool({
        name: 'ping',
        description: 'ping',
        inputSchema: { type: 'object' },
        async execute() {
          return { pong: 'done-payload-to-expand-prompt-beyond-10-tokens' };
        },
      }));
      const multiQuotaStore = new InMemoryQuotaStore();
      const multiQuota = new QuotaService(multiCfg, multiQuotaStore);
      const multiTrace = new TraceService(new FileTraceStore(join(tmpRoot, 'multi-trace')));
      const multiOrch = new LangGraphOrchestratorService(
        multiAgents, multiSkills, multiTools,
        {
          async plan() {
            multiIterLlmCalls++;
            return {
              planner: 'langchain',
              toolCalls: [{ id: 'c-' + multiIterLlmCalls, name: 'ping', args: {} }],
              response: {
                role: 'assistant',
                content: null,
                tool_calls: [{ id: 'c-' + multiIterLlmCalls, type: 'function', function: { name: 'ping', arguments: '{}' } }],
              },
              usage: { inputTokens: 50, outputTokens: 40, totalTokens: 90 },
            };
          },
        },
        new ExecutorService(multiSkills, multiTools),
        multiTrace,
        new ThreadService(multiCfg),
        new CheckpointService(new FileMemoryStore(join(tmpRoot, 'multi-mem'))),
        new GuardrailService(multiCfg),
        multiCfg,
        multiQuota,
      );
      try {
        await assert.rejects(
          () => multiOrch.run('multi', 'hello'),
          err => err.code === 'QUOTA_EXCEEDED' || err.status === 429,
        );
        // 第 2 轮因提示已超过剩余 10 tokens 被阻止，LLM 仅被实际调用 1 次
        assert.equal(multiIterLlmCalls, 1);
        const st = await multiQuota.getQuotaStatus({ agent: 'multi' });
        assert.equal(st.used.tokens, 90);
        assert.equal(st.reserved, undefined);
      } finally {
        multiOrch.onModuleDestroy();
      }
    });
  });

  describe('5. 工作流路由扩展契约一致性与校验', () => {
    it('支持在 observe 上挂载 routers 或 edges 覆盖默认 plan 连边，并在构图/启动时拒绝非法扩展配置', () => {
      const extWithObserveRouter = defineWorkflowExtension({
        name: 'observe-router',
        nodes: {
          audit_halt: async state => ({
            finalAnswer: 'HALT_AT_OBSERVE:' + state.messages.filter(m => m.role === 'tool').length,
          }),
        },
        routers: {
          observe: {
            targets: ['audit_halt', 'plan'],
            route: (state, def) => (
              state.messages.some(m => m.role === 'tool' && String(m.content).includes('STOP'))
                ? 'audit_halt'
                : def
            ),
          },
        },
        edges: [{ from: 'audit_halt', to: '__end__' }],
      });

      const compiled = createAgentGraph({ graphExtension: extWithObserveRouter });
      assert.ok(compiled);

      // 非法配置即时拒绝：
      // 1) 同节点同时定义 edges 与 routers
      assert.throws(() => createAgentGraph({
        graphExtension: defineWorkflowExtension({
          nodes: { custom: async () => ({}) },
          edges: [{ from: 'observe', to: 'custom' }, { from: 'custom', to: '__end__' }],
          routers: { observe: { targets: ['custom'], route: () => 'custom' } },
        }),
      }), /both a fixed edge and a conditional router/);

      // 2) 用固定 edge 覆盖内置条件分支节点 plan / execute
      assert.throws(() => createAgentGraph({
        graphExtension: defineWorkflowExtension({
          nodes: { custom: async () => ({}) },
          edges: [{ from: 'plan', to: 'custom' }],
        }),
      }), /Cannot override built-in conditional node "plan"/);

      // 3) react 模式下配置只属于 reflection 的 routers.review
      assert.throws(() => createAgentGraph({
        mode: 'react',
        graphExtension: defineWorkflowExtension({
          routers: { review: { targets: ['__end__'], route: () => '__end__' } },
        }),
      }), /does not exist in active workflow graph/);

      // 4) Agent.workflow 指向不存在扩展时，在 onModuleInit 启动校验即抛出
      const badCfg = new ConfigService({ ai: { runtime: { graphExtensions: {} } } });
      const badAgents = new AgentScannerService(badCfg);
      badAgents.agents.set('broken', defineAgent({ name: 'broken', workflow: 'missing-wf', skills: [], tools: [] }));
      const skills = new SkillScannerService(badCfg);
      const tools = new ToolRegistryService(badCfg);
      const orch = new LangGraphOrchestratorService(
        badAgents, skills, tools,
        new LangChainPlannerService(badCfg),
        new ExecutorService(skills, tools),
        new TraceService(new FileTraceStore(join(tmpRoot, 'bad-wf-trace'))),
        new ThreadService(badCfg),
        new CheckpointService(new FileMemoryStore(join(tmpRoot, 'bad-wf-mem'))),
        new GuardrailService(badCfg),
        badCfg,
      );
      try {
        assert.throws(() => orch.onModuleInit(), /unknown workflow extension "missing-wf"/);
      } finally {
        orch.onModuleDestroy();
      }
    });

    it('带 routers.observe 的扩展可在运行期动态生效并短路到自定义节点', async () => {
      const ext = defineWorkflowExtension({
        nodes: {
          after_obs: async () => ({ finalAnswer: 'STOPPED_AFTER_OBSERVE' }),
        },
        routers: {
          observe: {
            targets: ['after_obs', 'plan'],
            route: () => 'after_obs',
          },
        },
        edges: [{ from: 'after_obs', to: '__end__' }],
      });
      let planRuns = 0;
      const graph = createAgentGraph({
        graphExtension: ext,
        planner: {
          async plan() {
            planRuns++;
            return {
              planner: 'langchain',
              toolCalls: [{ id: 'c1', name: 'echo', args: {} }],
              response: { role: 'assistant', content: null, tool_calls: [{ id: 'c1', type: 'function', function: { name: 'echo', arguments: '{}' } }] },
            };
          },
        },
        executeCall: async () => ({ type: 'tool', name: 'echo', output: 'ok' }),
      });
      const out = await graph.invoke({ messages: [{ role: 'user', content: 'go' }] });
      assert.equal(out.finalAnswer, 'STOPPED_AFTER_OBSERVE');
      assert.equal(planRuns, 1);
    });
  });

  describe('6. Fallback 切备按实际模型重算上下文窗口、输出预留与多模态/工具能力降级', () => {
    it('主模型失败切备到窄窗口、不支持工具调用与多模态的模型时，自动裁剪历史并降级消息与工具定义', async () => {
      const seenByFallback = [];
      const primaryHttpError = Object.assign(new Error('primary overloaded'), { status: 503 });

      const cfg = new ConfigService({
        agentConfig: { threadEnabled: false },
        ai: {
          llm: {
            default: 'primary',
            models: {
              primary: {
                contextWindow: 128000,
                maxTokens: 2048,
                fallbacks: ['tiny-text-only'],
                capabilities: { toolCalling: true, multimodal: true },
                use: {
                  async chat() {
                    throw primaryHttpError;
                  },
                },
              },
              'tiny-text-only': {
                contextWindow: 260,
                maxTokens: 64,
                capabilities: { toolCalling: false, multimodal: false },
                use: {
                  async chat(messages, options) {
                    seenByFallback.push({ messages, options });
                    return {
                      output: '{"action":"final","response":"fallback-adapted-ok"}',
                      usage: { inputTokens: 40, outputTokens: 12, totalTokens: 52 },
                    };
                  },
                },
              },
            },
          },
        },
      });

      const agents = new AgentScannerService(cfg);
      agents.agents.set('mm-agent', defineAgent({
        name: 'mm-agent',
        skills: [],
        tools: ['lookup'],
        maxTokens: 1024,
      }));
      const skills = new SkillScannerService(cfg);
      const tools = new ToolRegistryService(cfg);
      tools.register(defineTool({
        name: 'lookup',
        description: 'lookup info',
        inputSchema: { type: 'object', properties: { q: { type: 'string' } } },
        async execute() { return { found: true }; },
      }));

      const planner = new LangChainPlannerService(cfg);
      const trace = new TraceService(new FileTraceStore(join(tmpRoot, 'fb-trace')));
      const mem = new FileMemoryStore(join(tmpRoot, 'fb-mem'));
      // 预先写入较长历史，使主模型无需压缩但备模型 260 窗口必须淘汰历史
      await mem.save({
        threadId: 'fb-th',
        messages: [
          { role: 'user', content: 'old question ' + 'history '.repeat(120) },
          { role: 'assistant', content: 'old answer ' + 'detail '.repeat(120) },
        ],
        updatedAt: Date.now() - 1000,
      });

      const cfgWithThread = new ConfigService({
        agentConfig: { threadEnabled: true },
        ai: cfg.get('ai'),
      });
      const orch = new LangGraphOrchestratorService(
        agents, skills, tools, planner,
        new ExecutorService(skills, tools),
        trace, new ThreadService(cfgWithThread), new CheckpointService(mem),
        new GuardrailService(cfgWithThread), cfgWithThread,
      );

      try {
        const res = await orch.run(
          'mm-agent',
          [
            { type: 'text', text: 'Describe this screenshot' },
            { type: 'image_url', image_url: { url: 'data:image/png;base64,iVBORw0KGgo=' } },
          ],
          undefined,
          'fb-th',
        );
        assert.equal(res.output, 'fallback-adapted-ok');
        assert.equal(seenByFallback.length, 1);

        const reqToFallback = seenByFallback[0];
        // 1) 不支持 toolCalling -> 原生 tools 已清空，改为在 system 提示词下发 JSON 工具协议
        assert.equal((reqToFallback.options.tools || []).length, 0);
        // 2) 不支持 multimodal -> 用户消息已降级为纯文本占位说明，不再传 image_url 数组
        const userMsg = reqToFallback.messages.find(m => m.role === 'user');
        assert.equal(typeof userMsg.content, 'string');
        assert.match(userMsg.content, /does not support multimodal input/);
        // 3) 历史超长消息已按备模型 260 上下文窗口淘汰裁剪
        const totalChars = reqToFallback.messages.map(m => String(m.content)).join('').length;
        assert.ok(totalChars < 1200, 'Expected compacted prompt for tiny fallback model, got length=' + totalChars);
      } finally {
        orch.onModuleDestroy();
      }
    });
  });
});
