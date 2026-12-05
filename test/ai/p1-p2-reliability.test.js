const assert = require('node:assert/strict');
const { createHash, createHmac, randomUUID } = require('node:crypto');
const { mkdtemp, rm } = require('node:fs/promises');
const { IncomingMessage, ServerResponse } = require('node:http');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { Duplex, Writable } = require('node:stream');
const { setTimeout: delay } = require('node:timers/promises');
const { NestFactory } = require('@nestjs/core');
const { AppModule } = require('../../dist/app.module');
const { AgentScannerService } = require('../../dist/ai/agent/agent-scanner.service');
const { SkillScannerService } = require('../../dist/ai/skill/skill-scanner.service');
const { ToolRegistryService } = require('../../dist/ai/tool/tool-registry.service');
const { ExecutorService } = require('../../dist/ai/tool/executor.service');
const { TraceService } = require('../../dist/ai/trace/trace.service');
const { ThreadService } = require('../../dist/ai/memory/thread.service');
const { CheckpointService } = require('../../dist/ai/memory/checkpoint.service');
const { QuotaService } = require('../../dist/ai/governance/quota.service');
const { InMemoryQuotaStore } = require('../../dist/ai/governance/quota-store');
const { TelemetryService } = require('../../dist/ai/observability/telemetry.service');
const { LongTermMemoryService } = require('../../dist/ai/memory/long-term-memory.service');
const { InMemoryLongTermMemoryStore } = require('../../dist/ai/memory/long-term-memory.store');
const { FileTraceStore } = require('../../dist/ai/store/reference/file-trace.store');
const {
  LangGraphOrchestratorService,
  FileJobStore,
  RedisJobStore,
  MysqlJobStore,
  FileTriggerStore,
  RedisTriggerStore,
  MysqlTriggerStore,
  TriggerService,
  FileToolLedgerStore,
  RedisToolLedgerStore,
  MysqlToolLedgerStore,
  fitMessagesToContextBudget,
  estimateToolsSchemaTokens,
  SseStreamWriter,
  parseSseResumeCursor,
} = require('../../dist/core-public');

function dispatch(app, method, url, headers = {}, body = '') {
  return new Promise((resolve, reject) => {
    let raw = '';
    const socket = new Duplex({
      read() {},
      write(chunk, _encoding, done) { raw += chunk; done(); },
    });
    socket.remoteAddress = '127.0.0.1';
    const req = new IncomingMessage(socket);
    const payload = typeof body === 'string' ? body : JSON.stringify(body);
    Object.assign(req, { method, url, headers, httpVersion: '1.1' });
    req.complete = true;
    const res = new ServerResponse(req);
    const timeout = setTimeout(() => reject(new Error('No response for ' + method + ' ' + url)), 4000);
    res.assignSocket(socket);
    res.useChunkedEncodingByDefault = false;
    res.on('error', reject);
    res.on('finish', () => {
      clearTimeout(timeout);
      resolve({
        status: res.statusCode,
        headers: res.getHeaders(),
        body: raw.slice(raw.indexOf('\r\n\r\n') + 4),
      });
    });
    app.getHttpAdapter().getInstance()(req, res);
    req.push(payload || null);
    if (payload) req.push(null);
  });
}

function createFakeRedis() {
  const kv = new Map();
  const isExpired = entry => entry && entry.expiresAt !== undefined && Date.now() > entry.expiresAt;
  const getEntry = (key) => {
    const entry = kv.get(key);
    if (!entry) return null;
    if (isExpired(entry)) {
      kv.delete(key);
      return null;
    }
    return entry;
  };
  return {
    async get(key) {
      return getEntry(key)?.value ?? null;
    },
    async set(key, value, ...args) {
      let ttlMs;
      let nx = false;
      for (let i = 0; i < args.length; i++) {
        if (args[i] === 'PX') ttlMs = Number(args[++i]);
        if (args[i] === 'NX') nx = true;
      }
      const existing = getEntry(key);
      if (nx && existing) return null;
      kv.set(key, { value, expiresAt: ttlMs ? Date.now() + ttlMs : undefined });
      return 'OK';
    },
    async del(...keys) {
      let removed = 0;
      for (const k of keys) if (kv.delete(k)) removed++;
      return removed;
    },
    async eval(_script, _numKeys, key, token) {
      const entry = getEntry(key);
      if (!entry || entry.value !== token) return 0;
      kv.delete(key);
      return 1;
    },
  };
}

describe('P1 & P2 运行时可靠性、持久化、预算、计费、版本化、拆核与 SSE 背压', () => {
  let tmpRoot;
  beforeEach(async () => {
    tmpRoot = await mkdtemp(join(tmpdir(), 'p1-p2-'));
  });
  afterEach(async () => {
    await delay(80);
    await rm(tmpRoot, { recursive: true, force: true, maxRetries: 3, retryDelay: 30 });
  });

  describe('P1-1: 持久化 JobStore 与 TriggerStore（领取/租约/重试/死信/Cron 共享去重）', () => {
    it('FileJobStore 支持进程崩溃租约过期后由新实例自动接管完成，超出重试次数转入死信并支持重放', async () => {
      const traceDir = join(tmpRoot, 'trace');
      const jobPath = join(tmpRoot, 'jobs.json');
      const traceStore = new FileTraceStore(traceDir);
      const trace = new TraceService(traceStore);
      const jobStoreA = new FileJobStore(jobPath);
      const jobStoreB = new FileJobStore(jobPath);

      const agents = { get: name => (name === 'worker' ? { name: 'worker', skills: [], tools: [] } : undefined) };
      const skills = { get: () => undefined };
      const tools = { get: () => undefined };
      const config = {
        get: (key) => {
          if (key === 'agentConfig.threadEnabled') return false;
          if (key === 'ai.runtime.runLeaseTtlMs') return 200;
          if (key === 'ai.runtime.jobs') return { pollIntervalMs: 25, maxAttempts: 2, retryDelayMs: 10, retryOnFailure: true };
          return undefined;
        },
      };

      const makeOrch = (jobStore, plannerFn) => new LangGraphOrchestratorService(
        agents,
        skills,
        tools,
        { plan: plannerFn },
        new ExecutorService(skills, tools, config),
        trace,
        new ThreadService(config),
        new CheckpointService({ async load() { return null; }, async save() {} }),
        { check: () => ({ safe: true }) },
        config,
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

      // 1. Worker A 领取任务后模拟进程退出（dispose 但未完成任务）
      const orchA = makeOrch(jobStoreA, async () => {
        await delay(500);
        return { finalAnswer: 'from-A' };
      });
      const submitted = await orchA.submit('worker', 'takeover-me', undefined, { scope: 's1' });
      await delay(60);
      orchA.onModuleDestroy(); // 模拟 A 进程退出

      // 2. 等待租约过期后，Worker B 启动并自动接管完成该后台任务
      await delay(220);
      const orchB = makeOrch(jobStoreB, async () => ({ finalAnswer: 'recovered-by-B' }));
      try {
        let finalRun;
        for (let i = 0; i < 60; i++) {
          finalRun = await orchB.find(submitted.runId, { scope: 's1' });
          if (finalRun?.status === 'succeeded') break;
          await delay(20);
        }
        assert.equal(finalRun.status, 'succeeded');
        assert.equal(finalRun.output, 'recovered-by-B');
      } finally {
        orchB.onModuleDestroy();
      }

      // 3. 持续失败超过 maxAttempts 后进入 dead_letter，且支持 replayDeadLetter 恢复
      let failCount = 0;
      const orchFail = makeOrch(jobStoreB, async () => {
        failCount++;
        if (failCount <= 2) {
          throw new Error('transient downstream outage');
        }
        return { finalAnswer: 'replayed-ok' };
      });
      try {
        const doomed = await orchFail.submit('worker', 'fail-twice', undefined, { scope: 's1' });
        let deadLetters = [];
        for (let i = 0; i < 60; i++) {
          deadLetters = await orchFail.listDeadLetters({ scope: 's1' });
          if (deadLetters.some(j => j.runId === doomed.runId)) break;
          await delay(25);
        }
        const dlqEntry = deadLetters.find(j => j.runId === doomed.runId);
        assert.ok(dlqEntry, 'Job should move to dead_letter after exhausting maxAttempts');
        assert.equal((await orchFail.find(doomed.runId, { scope: 's1' })).status, 'failed');

        await orchFail.replayDeadLetter(dlqEntry.jobId);
        let replayedRun;
        for (let i = 0; i < 60; i++) {
          replayedRun = await orchFail.find(doomed.runId, { scope: 's1' });
          if (replayedRun?.status === 'succeeded') break;
          await delay(25);
        }
        assert.equal(replayedRun.status, 'succeeded');
        assert.equal(replayedRun.output, 'replayed-ok');
      } finally {
        orchFail.onModuleDestroy();
      }
    });

    it('RedisJobStore 与 FileTriggerStore / RedisTriggerStore 支持跨实例持久化、触发历史保留与 Cron 共享去重', async () => {
      const redis = createFakeRedis();
      const rJobs = new RedisJobStore(redis, { namespace: 'test-jobs' });
      const now = new Date().toISOString();
      await rJobs.enqueue({
        jobId: 'j1',
        runId: 'r1',
        kind: 'run',
        agent: 'a',
        input: 'hi',
        threadId: 't1',
        status: 'queued',
        attempts: 0,
        maxAttempts: 2,
        retryDelayMs: 50,
        createdAt: now,
        updatedAt: now,
      });
      const c1 = await rJobs.claimNext('w1', 50);
      assert.equal(c1.claimed?.jobId, 'j1');
      assert.equal((await rJobs.claimNext('w2', 50)).claimed, null);
      await delay(70);
      const c2 = await rJobs.claimNext('w2', 500);
      assert.equal(c2.claimed?.jobId, 'j1');
      assert.equal(c2.claimed?.workerId, 'w2');
      assert.equal(c2.claimed?.attempts, 2);

      // FileTriggerStore + 多实例 Cron 并发去重与重启恢复
      const triggerFile = join(tmpRoot, 'triggers.json');
      const firedInputs = [];
      const mockOrch = {
        async run(agent, input) {
          firedInputs.push({ agent, input });
          return { runId: randomUUID(), output: 'ok', steps: [], threadId: 't' };
        },
        async submit(agent, input) {
          firedInputs.push({ agent, input });
          return { runId: randomUUID(), agent, threadId: 't', status: 'queued', createdAt: now, updatedAt: now };
        },
      };
      const cfg = {
        get: (key) => (key === 'ai.triggers' ? { enabled: false, tickIntervalMs: 60_000, maxHistory: 50 } : undefined),
      };

      const tStoreA = new FileTriggerStore(triggerFile);
      const tStoreB = new FileTriggerStore(triggerFile);
      const svcA = new TriggerService(cfg, mockOrch, tStoreA);
      const svcB = new TriggerService(cfg, mockOrch, tStoreB);

      await svcA.upsertCronTrigger({
        id: 'shared-cron',
        agent: 'ops',
        schedule: '0 9 * * *',
        input: 'patrol',
        async: false,
      });
      await svcA.flushPersistence();

      // 重启/新实例从共享持久化存储恢复动态触发器
      await svcB.syncFromStore();
      assert.equal(svcB.listTriggers().cron.length, 1);

      // 两个实例同时在 09:00:05 触发 tick()，共享唯一槽位保证仅执行 1 次
      const matchDate = new Date(2026, 10, 30, 9, 0, 5);
      const [resA, resB] = await Promise.all([svcA.tick(matchDate), svcB.tick(matchDate)]);
      assert.equal(resA.length + resB.length, 1);
      assert.equal(firedInputs.length, 1);

      await svcA.flushPersistence();
      await svcB.flushPersistence();
      const svcRestarted = new TriggerService(cfg, mockOrch, new FileTriggerStore(triggerFile));
      await svcRestarted.syncFromStore();
      assert.equal(svcRestarted.listExecutions().length, 1);

      // RedisTriggerStore 原子槽位去重
      const rTrig = new RedisTriggerStore(redis, { namespace: 'trig-ns' });
      assert.equal(await rTrig.claimCronSlot('c1', '2026-12-04T09:00', 60_000), true);
      assert.equal(await rTrig.claimCronSlot('c1', '2026-12-04T09:00', 60_000), false);
    });
  });

  describe('P1-2: 工具调用幂等账本与超时未知结果拦截', () => {
    it('幂等重放直接返回账本结果；有副作用工具超时标记 unknown 且迟到完成后记录，禁止重复写入', async () => {
      const ledgerPath = join(tmpRoot, 'tool-ledger.json');
      const ledgerStore = new FileToolLedgerStore(ledgerPath);
      let writeExecutions = 0;
      let readExecutions = 0;
      let releaseLateWrite;

      const skills = {
        get: (name) => {
          if (name === 'charge-card') {
            return {
              name: 'charge-card',
              sideEffect: true,
              retryable: false,
              timeoutMs: 35,
              description: 'charge',
              inputSchema: { type: 'object', properties: { amount: { type: 'number' } }, required: ['amount'] },
              execute: async (input) => {
                writeExecutions++;
                // 故意忽略 AbortSignal，模拟超时后仍在外部系统完成写入
                await new Promise(resolve => { releaseLateWrite = resolve; });
                return { charged: input.amount, txId: 'tx-1' };
              },
            };
          }
          if (name === 'read-cache') {
            return {
              name: 'read-cache',
              sideEffect: false,
              retryable: true,
              timeoutMs: 35,
              description: 'read',
              inputSchema: { type: 'object', properties: { key: { type: 'string' } } },
              execute: async (input) => {
                readExecutions++;
                if (readExecutions === 1) {
                  await delay(80);
                }
                return { value: `val:${input.key}` };
              },
            };
          }
          return undefined;
        },
      };
      const tools = { get: () => undefined };
      const executor = new ExecutorService(skills, tools, undefined, undefined, ledgerStore);

      // 1. 有副作用工具超时 -> 返回 TOOL_TIMEOUT + outcomeUnknown=true，账本记录 status='unknown'
      const firstTimeout = await executor.execute(
        'charge-card',
        { amount: 100 },
        { runId: 'run-1', idempotencyKey: 'run-1:call-charge' },
      );
      assert.equal(firstTimeout.type, 'observe');
      assert.equal(firstTimeout.error.code, 'TOOL_TIMEOUT');
      assert.equal(firstTimeout.outcomeUnknown, true);
      assert.equal(writeExecutions, 1);

      const unknownRec = await executor.getLedgerRecord('run-1:call-charge');
      assert.equal(unknownRec.status, 'unknown');
      assert.equal(unknownRec.sideEffect, true);
      assert.equal(unknownRec.retryable, false);

      // 2. 重试同一 idempotencyKey 必须被账本拦截为 TOOL_OUTCOME_UNKNOWN，绝不二次写入
      const retryBlocked = await executor.execute(
        'charge-card',
        { amount: 100 },
        { runId: 'run-1', idempotencyKey: 'run-1:call-charge' },
      );
      assert.equal(retryBlocked.error.code, 'TOOL_OUTCOME_UNKNOWN');
      assert.equal(retryBlocked.outcomeUnknown, true);
      assert.equal(writeExecutions, 1);

      // 3. 底层迟到完成时，账本异步记录 lateCompleted=true 与结果
      releaseLateWrite();
      await delay(30);
      const afterLate = await executor.getLedgerRecord('run-1:call-charge');
      assert.equal(afterLate.lateCompleted, true);
      assert.equal(afterLate.lateOutcome, 'succeeded');
      assert.deepEqual(afterLate.result.output, { charged: 100, txId: 'tx-1' });

      // 4. 声明 sideEffect:false, retryable:true 的工具超时后，允许安全重试并支持成功结果幂等重放
      const readTimeout = await executor.execute(
        'read-cache',
        { key: 'k1' },
        { runId: 'run-1', idempotencyKey: 'run-1:call-read' },
      );
      assert.equal(readTimeout.error.code, 'TOOL_TIMEOUT');
      assert.equal(readTimeout.outcomeUnknown, undefined);

      const readRetry = await executor.execute(
        'read-cache',
        { key: 'k1' },
        { runId: 'run-1', idempotencyKey: 'run-1:call-read' },
      );
      assert.equal(readRetry.type, 'skill');
      assert.deepEqual(readRetry.output, { value: 'val:k1' });
      assert.equal(readExecutions, 2);

      // 5. 跨新 ExecutorService 实例（读取持久化 FileToolLedgerStore）重放已成功调用，不重复执行
      const restartedExecutor = new ExecutorService(skills, tools, undefined, undefined, new FileToolLedgerStore(ledgerPath));
      const replayed = await restartedExecutor.execute(
        'read-cache',
        { key: 'k1' },
        { runId: 'run-1', idempotencyKey: 'run-1:call-read' },
      );
      assert.equal(replayed.replayed, true);
      assert.deepEqual(replayed.output, { value: 'val:k1' });
      assert.equal(readExecutions, 2);

      // 6. RedisToolLedgerStore 幂等互斥
      const rLedger = new RedisToolLedgerStore(createFakeRedis(), { namespace: 'led' });
      const acq = await rLedger.tryAcquire({
        idempotencyKey: 'rk-1',
        capabilityKind: 'tool',
        capabilityName: 'http-request',
        inputHash: 'abc',
        sideEffect: true,
        retryable: false,
        status: 'running',
        attempts: 1,
        startedAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      });
      assert.equal(acq.acquired, true);
      const dup = await rLedger.tryAcquire({
        idempotencyKey: 'rk-1',
        capabilityKind: 'tool',
        capabilityName: 'http-request',
        inputHash: 'abc',
        sideEffect: true,
        retryable: false,
        status: 'running',
        attempts: 1,
        startedAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      });
      assert.equal(dup.acquired, false);
    });
  });

  describe('P2-3: 模型调用前统一上下文预算（含工具 Schema / 输出预留与工具配对完整性）', () => {
    it('计入系统提示、工具 Schema、当前输入、多轮工具观察和输出预留，压缩时严格保留完整工具调用配对', () => {
      const tools = [
        {
          name: 'big_search',
          description: 'Search enterprise docs with rich metadata filtering and snippets.',
          schema: {
            type: 'object',
            properties: {
              query: { type: 'string', description: 'Search query text' },
              filters: { type: 'object', description: 'Nested filter payload' },
            },
            required: ['query'],
          },
        },
      ];
      const schemaTokens = estimateToolsSchemaTokens(tools);
      assert.ok(schemaTokens > 10);

      const messages = [
        { role: 'system', content: 'You are a concise assistant.' },
        { role: 'user', content: 'Old question 1 ' + 'a'.repeat(300) },
        {
          role: 'assistant',
          content: null,
          tool_calls: [{ id: 'tc-old-1', type: 'function', function: { name: 'big_search', arguments: '{"query":"old"}' } }],
        },
        { role: 'tool', tool_call_id: 'tc-old-1', content: JSON.stringify({ output: 'OLD_RESULT_' + 'x'.repeat(800) }) },
        { role: 'assistant', content: 'Old answer 1' },
        { role: 'user', content: 'Current question: summarize latest docs' },
        {
          role: 'assistant',
          content: null,
          tool_calls: [
            { id: 'tc-cur-1', type: 'function', function: { name: 'big_search', arguments: '{"query":"cur1"}' } },
            { id: 'tc-cur-2', type: 'function', function: { name: 'big_search', arguments: '{"query":"cur2"}' } },
          ],
        },
        { role: 'tool', tool_call_id: 'tc-cur-1', content: JSON.stringify({ output: 'CUR1_' + 'y'.repeat(1200) }) },
        { role: 'tool', tool_call_id: 'tc-cur-2', content: JSON.stringify({ output: 'CUR2_' + 'z'.repeat(1200) }) },
      ];

      const budget = fitMessagesToContextBudget(messages, tools, {
        maxContextTokens: 420,
        outputReserveTokens: 100,
        maxToolResultTokens: 90,
      });

      assert.equal(budget.compacted, true);
      assert.ok(
        budget.breakdown.totalPromptTokens + budget.breakdown.toolSchemaTokens + budget.breakdown.outputReserveTokens <= 420,
        `Expected total <= 420, got ${JSON.stringify(budget.breakdown)}`,
      );

      // 校验不存在任何孤立的 tool 消息或丢失配对 tool 消息的 assistant(tool_calls)
      for (let i = 0; i < budget.messages.length; i++) {
        const msg = budget.messages[i];
        if (msg.role === 'tool') {
          assert.ok(i > 0, 'tool message cannot appear at index 0');
          // 向上回溯最近的非 tool 消息必须是包含此 tool_call_id 的 assistant
          let k = i - 1;
          while (k >= 0 && budget.messages[k].role === 'tool') k--;
          assert.ok(k >= 0 && budget.messages[k].role === 'assistant');
          const ids = (budget.messages[k].tool_calls ?? []).map(tc => tc.id);
          assert.ok(ids.includes(msg.tool_call_id), `Orphan tool_call_id ${msg.tool_call_id}`);
        }
        if (msg.role === 'assistant' && msg.tool_calls?.length) {
          const expectedIds = msg.tool_calls.map(tc => tc.id);
          const followingToolIds = [];
          let k = i + 1;
          while (k < budget.messages.length && budget.messages[k].role === 'tool') {
            followingToolIds.push(budget.messages[k].tool_call_id);
            k++;
          }
          assert.deepEqual(followingToolIds, expectedIds, 'assistant tool_calls must keep complete paired tool messages');
        }
      }
      // 当前轮 user 输入必须保留
      assert.ok(budget.messages.some(m => m.role === 'user' && m.content === 'Current question: summarize latest docs'));
    });
  });

  describe('P2-4: 辅助模型调用统一计费（摘要与长期记忆提取纳入 Run 账单、配额与遥测）', () => {
    it('汇总 plan、summary 与 memory_extraction 用量至 usage / usageByPurpose / cost / QuotaService / TelemetryService', async () => {
      const app = await NestFactory.create(AppModule.register({
        agentConfig: { threadEnabled: true },
        ai: {
          store: {
            trace: join(tmpRoot, 'trace'),
            memory: {
              path: join(tmpRoot, 'memory'),
              maxTurns: 20,
              summarization: {
                enabled: true,
                model: 'aux-model',
                triggerTokens: 20,
                keepRecentMessages: 2,
              },
              longTerm: {
                enabled: true,
                mode: 'llm',
                model: 'aux-model',
                asyncExtraction: false,
              },
            },
            vector: join(tmpRoot, 'vector.json'),
          },
          quota: {
            enabled: true,
            default: { dailyTokens: 10_000 },
          },
          observability: {
            enabled: true,
            sampleRate: 1,
          },
          llm: {
            default: 'main-model',
            models: {
              'main-model': {
                pricing: { inputPerMillion: 1000, outputPerMillion: 2000, currency: 'USD' },
                use: {
                  async chat() {
                    return {
                      output: 'main-answer',
                      usage: { inputTokens: 100, outputTokens: 50, totalTokens: 150 },
                    };
                  },
                },
              },
              'aux-model': {
                pricing: { inputPerMillion: 500, outputPerMillion: 1000, currency: 'USD' },
                use: {
                  async chat(messages) {
                    const sys = messages[0]?.content ?? '';
                    if (String(sys).includes('记忆压缩')) {
                      return {
                        output: '[关键事实] 用户代号 X1',
                        usage: { inputTokens: 40, outputTokens: 20, totalTokens: 60 },
                      };
                    }
                    return {
                      output: '{"facts":[{"category":"preference","content":"喜欢简明中文回复","confidence":0.95}]}',
                      usage: { inputTokens: 30, outputTokens: 10, totalTokens: 40 },
                    };
                  },
                },
              },
            },
          },
        },
      }), { logger: false });

      try {
        await app.init();
        app.get(AgentScannerService).agents.set('assistant', { name: 'assistant', skills: [], tools: [] });
        const orch = app.get(LangGraphOrchestratorService);
        const quota = app.get(QuotaService);
        const telemetry = app.get(TelemetryService);

        const access = { scope: 'billing-scope', userId: 'u-bill-1' };
        // 先写入第一轮，使第二轮触发摘要压缩，并触发同步长期记忆提取
        await orch.run('assistant', '第一句：请记住我叫小明，以后请用中文回答。' + '补齐长度'.repeat(12), undefined, 'th-bill', access);
        const res2 = await orch.run('assistant', '第二句：我喜欢简明回答。', undefined, 'th-bill', access);

        // main(150) + summary(60) + memory_extraction(40) = 250 tokens
        assert.equal(res2.usage.totalTokens, 250);
        assert.equal(res2.usageByPurpose.plan.totalTokens, 150);
        assert.equal(res2.usageByPurpose.summary.totalTokens, 60);
        assert.equal(res2.usageByPurpose.memory_extraction.totalTokens, 40);
        assert.ok(res2.cost.totalCost > 0);

        const status = await quota.getQuotaStatus({ scope: 'billing-scope', userId: 'u-bill-1', agent: 'assistant' });
        // Turn 1: 150 + 40 = 190; Turn 2: 150 + 60 + 40 = 250 -> total 440
        assert.equal(status.used.tokens, 440);

        const metrics = telemetry.getMetrics('billing-scope');
        assert.equal(metrics.tokens.total, 440);
        const spans = telemetry.listRecentSpans({ scope: 'billing-scope', runId: res2.runId });
        assert.ok(spans.some(s => s.attributes['flico.model.purpose'] === 'summary'));
        assert.ok(spans.some(s => s.attributes['flico.model.purpose'] === 'memory_extraction'));
      } finally {
        await app.close();
      }
    });
  });

  describe('P2-5: 审批恢复定义版本快照、兼容性校验与审计回放', () => {
    it('审批暂停后 Agent 变更：pinned 使用冻结旧版本恢复，strict 返回 409，工具 Schema 不兼容返回 409', async () => {
      const trace = new TraceService(new FileTraceStore(join(tmpRoot, 'trace-ver')));
      const seenPrompts = [];
      let currentAgent = {
        name: 'deploy-bot',
        version: 'v1',
        prompt: 'PROMPT_V1',
        skills: ['deploy'],
        tools: [],
      };
      let currentDeploySchema = {
        type: 'object',
        properties: { env: { type: 'string' } },
        required: ['env'],
      };
      const deploySkill = {
        name: 'deploy',
        approval: 'required',
        description: 'deploy app',
        get inputSchema() { return currentDeploySchema; },
        execute: async input => ({ deployed: input }),
      };

      const skills = { get: name => (name === 'deploy' ? deploySkill : undefined) };
      const tools = { get: () => undefined };
      const agents = { get: name => (name === 'deploy-bot' ? currentAgent : undefined) };
      const config = { get: key => (key === 'agentConfig.threadEnabled' ? false : undefined) };
      const planner = {
        async plan(messages) {
          const sys = messages.find(m => m.role === 'system')?.content;
          if (sys) seenPrompts.push(sys);
          if (messages.some(m => m.role === 'tool')) {
            return { finalAnswer: `resumed-with:${sys}` };
          }
          return { toolCalls: [{ id: 'tc-ver', name: 'deploy', args: { env: 'prod' } }] };
        },
      };

      const orch = new LangGraphOrchestratorService(
        agents,
        skills,
        tools,
        planner,
        new ExecutorService(skills, tools, config),
        trace,
        new ThreadService(config),
        new CheckpointService({ async load() { return null; }, async save() {} }),
        { check: () => ({ safe: true }) },
        config,
      );

      try {
        // 1. 暂停运行，锁定 v1 快照
        const paused = await orch.run('deploy-bot', 'go', undefined, undefined, { scope: 'v-scope' });
        assert.equal(paused.status, 'waiting_approval');
        assert.equal(paused.definitionVersion.agentVersion, 'v1');

        // 2. 部署升级 Agent 至 v2（变更 prompt）
        currentAgent = { ...currentAgent, version: 'v2', prompt: 'PROMPT_V2' };

        // 3. strict 模式必须拒绝恢复（409 DEFINITION_VERSION_MISMATCH）
        await assert.rejects(
          orch.decide(paused.runId, paused.approval.id, true, { scope: 'v-scope', approve: true }, { versionPolicy: 'strict' }),
          (err) => err.status === 409 && err.response?.code === 'DEFINITION_VERSION_MISMATCH',
        );

        // 4. 默认 pinned 模式使用冻结的 PROMPT_V1 恢复并记录 resumeAudit
        await orch.decide(paused.runId, paused.approval.id, true, { scope: 'v-scope', approve: true });
        let finished;
        for (let i = 0; i < 60; i++) {
          finished = await orch.find(paused.runId, { scope: 'v-scope' });
          if (finished?.status === 'succeeded') break;
          await delay(15);
        }
        assert.equal(finished.status, 'succeeded');
        assert.equal(finished.output, 'resumed-with:PROMPT_V1');
        assert.equal(finished.resumeAudit.length, 1);
        assert.equal(finished.resumeAudit[0].policy, 'pinned');
        assert.equal(finished.resumeAudit[0].drift.promptChanged, true);

        // 5. 若工具 Schema 发生不兼容变更（新增必填字段），即使 pinned 也必须拒绝恢复
        currentAgent = { ...currentAgent, version: 'v1', prompt: 'PROMPT_V1' };
        const paused2 = await orch.run('deploy-bot', 'go2', undefined, undefined, { scope: 'v-scope' });
        currentDeploySchema = {
          type: 'object',
          properties: { env: { type: 'string' }, region: { type: 'string' } },
          required: ['env', 'region'],
        };
        await assert.rejects(
          orch.decide(paused2.runId, paused2.approval.id, true, { scope: 'v-scope', approve: true }),
          (err) => err.status === 409 && err.response?.code === 'DEFINITION_VERSION_INCOMPATIBLE',
        );
      } finally {
        orch.onModuleDestroy();
      }
    });
  });

  describe('P2-6: 核/应用解耦（包入口懒加载 Vite、Core/Nest/Studio 入口与生命周期钩子）', () => {
    it('引入包入口 index.js 与 core-public 不加载 Vite 构建器，且生命周期钩子按序触发', async () => {
      const viteDevPath = require.resolve('../../app/vite/dev.js');
      const viteProdPath = require.resolve('../../app/vite/prod.js');
      delete require.cache[viteDevPath];
      delete require.cache[viteProdPath];

      const pkg = require('../../index');
      const core = require('../../dist/core-public');
      const studio = require('../../studio');

      assert.equal(require.cache[viteDevPath], undefined, 'index.js must not eagerly load Vite dev builder');
      assert.equal(require.cache[viteProdPath], undefined, 'index.js must not eagerly load Vite prod builder');
      assert.equal(typeof core.LangGraphOrchestratorService, 'function');
      assert.equal(typeof core.RunSchedulerService, 'function');
      assert.equal(typeof core.RunBillingService, 'function');
      assert.equal(typeof studio.frontendBuild, 'function');
      assert.equal(typeof pkg.serverStart, 'function');

      const hookOrder = [];
      const trace = new TraceService(new FileTraceStore(join(tmpRoot, 'trace-hooks')));
      const config = { get: key => (key === 'agentConfig.threadEnabled' ? false : undefined) };
      const skills = {
        get: name => (name === 'ping' ? {
          name: 'ping',
          description: 'ping',
          inputSchema: { type: 'object' },
          execute: async () => ({ pong: true }),
        } : undefined),
      };
      const tools = { get: () => undefined };
      const agents = { get: name => (name === 'hookbot' ? { name: 'hookbot', skills: ['ping'], tools: [] } : undefined) };
      const planner = {
        async plan(messages) {
          if (messages.some(m => m.role === 'tool')) {
            return { finalAnswer: 'hooked-done', usage: { inputTokens: 5, outputTokens: 5, totalTokens: 10 } };
          }
          return { toolCalls: [{ id: 'tc-h', name: 'ping', args: {} }], usage: { inputTokens: 5, outputTokens: 5, totalTokens: 10 } };
        },
      };
      const orch = new LangGraphOrchestratorService(
        agents,
        skills,
        tools,
        planner,
        new ExecutorService(skills, tools, config),
        trace,
        new ThreadService(config),
        new CheckpointService({ async load() { return null; }, async save() {} }),
        { check: () => ({ safe: true }) },
        config,
      );

      orch.registerHook({
        beforeRun: () => { hookOrder.push('beforeRun'); },
        beforeModelCall: (ctx) => { hookOrder.push(`beforeModel:${ctx.iteration}`); },
        afterModelCall: (ctx) => { hookOrder.push(`afterModel:${ctx.iteration}`); },
        beforeToolCall: (ctx) => { hookOrder.push(`beforeTool:${ctx.call.name}`); },
        afterToolCall: (ctx) => { hookOrder.push(`afterTool:${ctx.call.name}`); },
        afterRun: () => { hookOrder.push('afterRun'); },
      });

      const res = await orch.run('hookbot', 'hi');
      assert.equal(res.output, 'hooked-done');
      assert.deepEqual(hookOrder, [
        'beforeRun',
        'beforeModel:1',
        'afterModel:1',
        'beforeTool:ping',
        'afterTool:ping',
        'beforeModel:2',
        'afterModel:2',
        'afterRun',
      ]);
      orch.onModuleDestroy();
    });
  });

  describe('P2-7: SSE 背压处理、标准事件游标 id、Last-Event-ID 续传与慢客户端清理', () => {
    it('SseStreamWriter 在写缓冲满时等待 drain，超出缓冲阈值或 drain 超时自动清理慢客户端', async () => {
      // 1. drain 背压等待验证
      const written = [];
      let allowWrite = false;
      const listeners = new Map();
      const mockRes = {
        writableEnded: false,
        destroyed: false,
        setHeader() {},
        flushHeaders() {},
        on(ev, fn) {
          const set = listeners.get(ev) ?? new Set();
          set.add(fn);
          listeners.set(ev, set);
        },
        once(ev, fn) {
          const wrapper = (...args) => {
            this.off(ev, wrapper);
            fn(...args);
          };
          this.on(ev, wrapper);
        },
        off(ev, fn) { listeners.get(ev)?.delete(fn); },
        emit(ev) {
          for (const fn of [...(listeners.get(ev) ?? [])]) fn();
        },
        write(chunk) {
          written.push(chunk);
          return allowWrite;
        },
        end() { this.writableEnded = true; },
        destroy() { this.destroyed = true; this.writableEnded = true; },
      };

      const writer = new SseStreamWriter(mockRes, { maxBufferedEvents: 10, drainTimeoutMs: 500 });
      writer.init();
      const p1 = writer.writeEvent('delta', { n: 1 });
      const p2 = writer.writeEvent('delta', { n: 2 });
      await delay(15);
      // 第一条 write 返回 false 后，第二条在 drain 前不会提前写入底层 socket
      assert.equal(written.length, 1);
      assert.match(written[0], /^id: 1\nevent: delta\n/);

      allowWrite = true;
      mockRes.emit('drain');
      assert.equal(await p1, true);
      assert.equal(await p2, true);
      assert.equal(written.length, 2);
      assert.match(written[1], /^id: 2\nevent: delta\n/);
      await writer.flushAndEnd();

      // 2. 慢客户端缓冲溢出与 drain 超时清理验证
      const closeReasons = [];
      const slowRes = {
        writableEnded: false,
        destroyed: false,
        setHeader() {},
        flushHeaders() {},
        on() {},
        once() {},
        off() {},
        write() { return false; },
        end() { this.writableEnded = true; },
        destroy() { this.destroyed = true; this.writableEnded = true; },
      };
      const slowWriter = new SseStreamWriter(slowRes, {
        maxBufferedEvents: 2,
        drainTimeoutMs: 40,
        onClose: reason => closeReasons.push(reason),
      });
      slowWriter.init();
      assert.equal(slowWriter.enqueueEvent('delta', { c: 1 }), true);
      assert.equal(slowWriter.enqueueEvent('delta', { c: 2 }), true);
      assert.equal(slowWriter.enqueueEvent('delta', { c: 3 }), true);
      assert.equal(slowWriter.enqueueEvent('delta', { c: 4 }), false);
      assert.equal(slowRes.destroyed, true);
      assert.deepEqual(closeReasons, ['slow_client']);
    });

    it('端到端 GET /api/ai/agent/runs/:runId/events 输出标准 SSE id 并支持 Last-Event-ID 断线续传', async () => {
      assert.deepEqual(parseSseResumeCursor('2', 0), { after: 2 });
      assert.deepEqual(parseSseResumeCursor('3:status:waiting_approval', 0), { after: 3, lastStatus: 'waiting_approval' });

      const app = await NestFactory.create(AppModule.register({
        agentConfig: { threadEnabled: false },
        ai: {
          access: {
            keys: {
              sseKey: {
                secret: 'sse-secret',
                scope: 'sse-scope',
                agents: ['sse-bot'],
              },
            },
          },
          store: {
            trace: join(tmpRoot, 'trace-sse'),
            memory: join(tmpRoot, 'mem-sse'),
            vector: join(tmpRoot, 'vec-sse.json'),
          },
          llm: {
            default: 'mock',
            models: {
              mock: {
                use: {
                  async chat(messages) {
                    if (messages.some(m => m.role === 'tool')) {
                      return { output: 'sse-finished' };
                    }
                    return {
                      output: '',
                      message: {
                        role: 'assistant',
                        content: null,
                        tool_calls: [{ id: 'tc-s1', type: 'function', function: { name: 'echo-tool', arguments: '{}' } }],
                      },
                    };
                  },
                },
              },
            },
          },
        },
      }), { logger: false, rawBody: true });

      const signSseRequest = (method, url, body = '', extra = {}) => {
        const time = String(Date.now());
        const nonce = randomUUID();
        const digest = createHash('sha256').update(body).digest('hex');
        const sig = createHmac('sha256', 'sse-secret')
          .update(['sseKey', method.toUpperCase(), url, time, nonce, digest].join('\n'))
          .digest('hex');
        return {
          'x-agent-key-id': 'sseKey',
          'x-agent-nonce': nonce,
          s_t: time,
          s_sign: sig,
          ...(body ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) } : {}),
          ...extra,
        };
      };

      try {
        await app.init();
        app.get(ToolRegistryService).register({
          name: 'echo-tool',
          description: 'echo',
          source: 'builtin',
          inputSchema: { type: 'object' },
          execute: async () => ({ ok: true }),
        });
        app.get(AgentScannerService).agents.set('sse-bot', { name: 'sse-bot', skills: [], tools: ['echo-tool'] });

        const runBody = JSON.stringify({ agent: 'sse-bot', input: 'run' });
        const runRes = await dispatch(
          app,
          'POST',
          '/api/ai/agent/run',
          signSseRequest('POST', '/api/ai/agent/run', runBody),
          runBody,
        );
        assert.equal(runRes.status, 201);
        const runId = JSON.parse(runRes.body).data.runId;

        const eventsUrl = `/api/ai/agent/runs/${runId}/events`;
        const fullEvents = await dispatch(app, 'GET', eventsUrl, signSseRequest('GET', eventsUrl));
        assert.equal(fullEvents.status, 200);
        assert.match(fullEvents.body, /id: 0:start\nevent: start/);
        assert.match(fullEvents.body, /id: 1\nevent: step/);
        assert.match(fullEvents.body, /id: 4\nevent: step/);
        assert.match(fullEvents.body, /id: 5\nevent: step/);
        assert.match(fullEvents.body, /id: 5:done\nevent: done/);

        // 传入 Last-Event-ID: 2 断线重连：只接收 sequence > 2 的步骤（3、4、5），不重发 1 和 2
        const resumedEvents = await dispatch(
          app,
          'GET',
          eventsUrl,
          signSseRequest('GET', eventsUrl, '', { 'last-event-id': '2' }),
        );
        assert.equal(resumedEvents.status, 200);
        assert.doesNotMatch(resumedEvents.body, /\nid: 1\n/);
        assert.doesNotMatch(resumedEvents.body, /\nid: 2\n/);
        assert.match(resumedEvents.body, /id: 3\nevent: step/);
        assert.match(resumedEvents.body, /id: 4\nevent: step/);
        assert.match(resumedEvents.body, /id: 5\nevent: step/);
        assert.match(resumedEvents.body, /id: 5:done\nevent: done/);
      } finally {
        await app.close();
      }
    });
  });
});
