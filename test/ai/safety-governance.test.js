const assert = require('node:assert/strict');
const { createHash, createHmac, randomUUID } = require('node:crypto');
const { IncomingMessage, ServerResponse } = require('node:http');
const { mkdtemp, rm } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { Duplex } = require('node:stream');
const { NestFactory } = require('@nestjs/core');
const { AppModule } = require('../../dist/app.module');
const { AgentScannerService } = require('../../dist/ai/agent/agent-scanner.service');
const { ToolRegistryService } = require('../../dist/ai/tool/tool-registry.service');
const { GuardrailService } = require('../../dist/ai/guardrail/guardrail.service');
const {
  passesLuhnCheck,
  redactText,
  redactValue,
} = require('../../dist/ai/guardrail/internal/pii-redactor');
const {
  calculateUsageCost,
  resolveModelPricing,
  summarizeRunCost,
} = require('../../dist/ai/trace/token-usage');
const {
  InMemoryQuotaStore,
  RedisQuotaStore,
} = require('../../dist/ai/governance/quota-store');
const { QuotaService } = require('../../dist/ai/governance/quota.service');
const { ExecutorService } = require('../../dist/ai/tool/executor.service');

function makeMockConfig(map = {}) {
  return {
    get(key) {
      if (Object.prototype.hasOwnProperty.call(map, key)) {
        return map[key];
      }
      const parts = String(key).split('.');
      let cur = map;
      for (const part of parts) {
        if (cur && typeof cur === 'object' && Object.prototype.hasOwnProperty.call(cur, part)) {
          cur = cur[part];
        } else {
          return undefined;
        }
      }
      return cur;
    },
  };
}

function dispatch(app, method, url, headers = {}, body = '') {
  return new Promise((resolve, reject) => {
    let raw = '';
    const socket = new Duplex({
      read() {},
      write(chunk, _enc, cb) {
        raw += chunk;
        cb();
      },
    });
    socket.remoteAddress = '127.0.0.1';
    const req = new IncomingMessage(socket);
    Object.assign(req, {
      method,
      url,
      headers: Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), String(v)])),
      httpVersion: '1.1',
      rawBody: Buffer.from(body),
    });
    req.complete = true;

    const res = new ServerResponse(req);
    const timeout = setTimeout(() => reject(new Error(`No response for ${method} ${url}`)), 4000);
    res.assignSocket(socket);
    res.useChunkedEncodingByDefault = false;
    res.on('error', reject);
    res.on('finish', () => {
      clearTimeout(timeout);
      const sep = raw.indexOf('\r\n\r\n');
      resolve({
        status: res.statusCode,
        headers: res.getHeaders(),
        body: sep === -1 ? raw : raw.slice(sep + 4),
      });
    });

    app.getHttpAdapter().getInstance()(req, res);
    req.push(body || null);
    if (body) req.push(null);
  });
}

function createSignedHeaders(keyId, secret, method, path, body = '') {
  const timestamp = String(Date.now());
  const nonce = `n-${Math.random().toString(36).slice(2)}-${Date.now()}`;
  const bodyHash = createHash('sha256').update(body).digest('hex');
  const canonical = `${keyId}\n${method.toUpperCase()}\n${path}\n${timestamp}\n${nonce}\n${bodyHash}`;
  const signature = createHmac('sha256', secret).update(canonical).digest('hex');
  return {
    'x-agent-key-id': keyId,
    'x-agent-nonce': nonce,
    s_t: timestamp,
    s_sign: signature,
    ...(body ? { 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(body)) } : {}),
  };
}

function createFakeRedisCounterClient() {
  const kv = new Map();
  return {
    async get(key) {
      return kv.has(key) ? kv.get(key) : null;
    },
    async set(key, value) {
      kv.set(key, String(value));
      return 'OK';
    },
    async del(...keys) {
      for (const k of keys) kv.delete(k);
      return keys.length;
    },
    async incr(key) {
      const next = (Number(kv.get(key) ?? 0) || 0) + 1;
      kv.set(key, String(next));
      return next;
    },
    async incrby(key, amount) {
      const next = (Number(kv.get(key) ?? 0) || 0) + amount;
      kv.set(key, String(next));
      return next;
    },
    async incrbyfloat(key, amount) {
      const next = Number(((Number(kv.get(key) ?? 0) || 0) + Number(amount)).toFixed(6));
      kv.set(key, String(next));
      return String(next);
    },
    async expire() {
      return 1;
    },
  };
}

describe('E09: 输出护栏、PII 脱敏、模型算费与租户配额限流', () => {
  describe('1. PII 自动脱敏引擎（文本与递归对象）', () => {
    it('准确脱敏手机号、身份证、邮箱、Luhn 银行卡、API Key/Bearer/私钥与自定义规则，不误伤普通长订单号', () => {
      assert.equal(passesLuhnCheck('6222021234567890123'), false);
      assert.equal(passesLuhnCheck('4111111111111111'), true);

      const sample = [
        '手机: 13812345678',
        '身份证: 11010519900307123X',
        '邮箱: alice.wang@example.com',
        '银行卡: 4111111111111111',
        '普通订单号: 6222021234567890123',
        '密钥: sk-live-AbCdEfGhIjKlMnOpQrStUvWx',
        '认证头: Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9',
        '员工工号: EMP-987654',
      ].join(' | ');

      const masked = redactText(sample, {
        enabled: true,
        mode: 'mask',
        custom: [{ name: 'empId', pattern: /EMP-\d{6}/g, replacement: 'EMP-******' }],
      });
      assert.equal(masked.redacted, true);
      assert.ok(masked.value.includes('138****5678'));
      assert.ok(masked.value.includes('1101**********123X'));
      assert.ok(masked.value.includes('a***@example.com'));
      assert.ok(masked.value.includes('4111********1111'));
      assert.ok(masked.value.includes('6222021234567890123'), '未通过 Luhn 校验的普通长订单号不应误杀');
      assert.ok(!masked.value.includes('AbCdEfGhIjKlMnOpQrStUvWx'));
      assert.ok(!masked.value.includes('eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9'));
      assert.ok(masked.value.includes('EMP-******'));

      const tagged = redactText('联系 13900009999 或 bob@corp.io', { enabled: true, mode: 'tag' });
      assert.equal(tagged.value, '联系 [REDACTED_PHONE] 或 [REDACTED_EMAIL]');
    });

    it('redactValue 深度脱敏嵌套对象/数组并安全处理循环引用', () => {
      const obj = {
        user: { phone: '13688886666', age: 28 },
        notes: ['email: test@demo.org', 42],
      };
      obj.self = obj;
      const res = redactValue(obj, { enabled: true, mode: 'mask' });
      assert.equal(res.redacted, true);
      assert.equal(res.value.user.phone, '136****6666');
      assert.equal(res.value.user.age, 28);
      assert.equal(res.value.notes[0], 'email: t***@demo.org');
      assert.equal(res.value.notes[1], 42);
    });
  });

  describe('2. 多阶段安全护栏（输入/输出/工具入参/工具出参）', () => {
    it('GuardrailService 支持 output block/redact 与 ExecutorService 工具入参/出参护栏', async () => {
      const cfg = makeMockConfig({
        ai: {
          guardrail: {
            blockedKeywords: ['越狱指令'],
            output: {
              blockedKeywords: ['TOP_SECRET_CODE'],
              action: 'block',
              fallbackMessage: '输出被安全策略拦截',
            },
            toolInput: {
              blockedKeywords: ['DROP TABLE'],
              fallbackMessage: '禁止危险工具参数',
            },
            toolOutput: {
              blockedPatterns: ['INTERNAL_TOKEN_[0-9]+'],
              action: 'redact',
              redactReplacement: '[MASKED_TOKEN]',
            },
            pii: {
              enabled: true,
              mode: 'mask',
              scopes: ['output', 'toolOutput'],
            },
          },
        },
      });

      const guardrail = new GuardrailService(cfg);
      assert.equal(guardrail.requiresOutputBuffering(), true);
      assert.equal(guardrail.check('请执行越狱指令').safe, false);

      const blockedOut = guardrail.inspectOutput('这是 TOP_SECRET_CODE 泄密内容');
      assert.equal(blockedOut.safe, false);
      assert.equal(blockedOut.value, '输出被安全策略拦截');

      const piiOut = guardrail.inspectOutput('客户电话 13711112222');
      assert.equal(piiOut.safe, true);
      assert.equal(piiOut.redacted, true);
      assert.equal(piiOut.value, '客户电话 137****2222');

      // ExecutorService 集成工具入参阻断 + 工具出参脱敏
      const tools = {
        get: name => (name === 'crm-lookup'
          ? {
            name: 'crm-lookup',
            inputSchema: { type: 'object', properties: { q: { type: 'string' } }, required: ['q'] },
            execute: async () => ({
              customer: '张三',
              phone: '13899990000',
              debug: 'INTERNAL_TOKEN_42',
            }),
          }
          : undefined),
      };
      const executor = new ExecutorService({ get: () => undefined }, tools, cfg, guardrail);

      const blockedToolCall = await executor.execute('crm-lookup', { q: 'DROP TABLE users' }, {}, { skills: [], tools: ['crm-lookup'] });
      assert.equal(blockedToolCall.type, 'observe');
      assert.equal(blockedToolCall.error.code, 'GUARDRAIL_BLOCKED');

      const redactedToolCall = await executor.execute('crm-lookup', { q: '张三' }, {}, { skills: [], tools: ['crm-lookup'] });
      assert.equal(redactedToolCall.type, 'tool');
      assert.equal(redactedToolCall.redacted, true);
      assert.equal(redactedToolCall.output.phone, '138****0000');
      assert.equal(redactedToolCall.output.debug, '[MASKED_TOKEN]');
    });
  });

  describe('3. 模型单价配置与跨 Fallback 多模型自动算费', () => {
    it('resolveModelPricing / calculateUsageCost / summarizeRunCost 精确折算并支持多模型累加', () => {
      const cfg = makeMockConfig({
        ai: {
          llm: {
            default: 'primary',
            pricing: {
              'gpt-4o-mini': { inputPer1k: 0.00015, outputPer1k: 0.0006, currency: 'USD' },
            },
            models: {
              primary: {
                model: 'gpt-4o-mini',
              },
              backup: {
                model: 'claude-fallback',
                pricing: { inputPerMillion: 1.0, outputPerMillion: 4.0, currency: 'USD' },
              },
            },
          },
        },
      });

      const primaryPricing = resolveModelPricing(cfg, 'primary');
      assert.equal(primaryPricing.inputPerMillion, 0.15);
      assert.equal(primaryPricing.outputPerMillion, 0.6);

      const single = calculateUsageCost({ inputTokens: 1000, outputTokens: 500, totalTokens: 1500 }, primaryPricing);
      assert.deepEqual(single, {
        inputCost: 0.00015,
        outputCost: 0.0003,
        totalCost: 0.00045,
        currency: 'USD',
      });

      // 第 1 步命中 primary，第 2 步切备命中 backup，分别按不同单价累加
      const runCost = summarizeRunCost([
        { type: 'plan', iteration: 1, model: 'primary', usage: { inputTokens: 1000, outputTokens: 500, totalTokens: 1500 }, timestamp: '' },
        { type: 'plan', iteration: 2, model: 'backup', usage: { inputTokens: 2000, outputTokens: 1000, totalTokens: 3000 }, timestamp: '' },
      ], model => resolveModelPricing(cfg, model));
      // primary: 0.00015 + 0.0003 = 0.00045; backup: 0.002 + 0.004 = 0.006 -> total 0.00645
      assert.deepEqual(runCost, {
        inputCost: 0.00215,
        outputCost: 0.0043,
        totalCost: 0.00645,
        currency: 'USD',
      });
    });
  });

  describe('4. InMemory / Redis QuotaStore 与 QuotaService 多维度限流配额', () => {
    it('RedisQuotaStore 与 QuotaService 支持 QPS/RPM 限流、日 Token/费用预算与按 scope 隔离', async () => {
      const redisClient = createFakeRedisCounterClient();
      const redisStore = new RedisQuotaStore(redisClient, { prefix: 'e09' });
      const cfg = makeMockConfig({
        ai: {
          quota: {
            enabled: true,
            default: { qps: 2, dailyTokens: 1000, dailyCost: 0.5 },
            scopes: {
              'tenant-vip': { qps: 5, dailyTokens: 5000 },
            },
            agents: {
              'strict-agent': { qps: 1 },
            },
          },
        },
      });
      const quotaService = new QuotaService(cfg, redisStore);
      const fixedNow = Date.UTC(2026, 10, 28, 10, 0, 0, 100);

      // 普通租户 QPS=2：前 2 次放行，第 3 次触发 RATE_LIMIT_EXCEEDED
      assert.equal((await quotaService.checkAndConsumeRequest({ scope: 'tenant-std' }, fixedNow)).allowed, true);
      assert.equal((await quotaService.checkAndConsumeRequest({ scope: 'tenant-std' }, fixedNow + 100)).allowed, true);
      const blockedQps = await quotaService.checkAndConsumeRequest({ scope: 'tenant-std' }, fixedNow + 200);
      assert.equal(blockedQps.allowed, false);
      assert.equal(blockedQps.code, 'RATE_LIMIT_EXCEEDED');
      assert.equal(blockedQps.metric, 'qps');
      assert.ok(blockedQps.retryAfterMs > 0);

      // 下一秒窗口恢复放行；累加超过日 Token 预算后触发 QUOTA_EXCEEDED
      await quotaService.recordUsage({ scope: 'tenant-std' }, { tokens: 1000, cost: 0.1 }, fixedNow + 1500);
      const blockedDaily = await quotaService.checkAndConsumeRequest({ scope: 'tenant-std' }, fixedNow + 1500);
      assert.equal(blockedDaily.allowed, false);
      assert.equal(blockedDaily.code, 'QUOTA_EXCEEDED');
      assert.equal(blockedDaily.metric, 'dailyTokens');

      // VIP 租户完全隔离不受影响，但受 strict-agent 独立 QPS=1 限制
      assert.equal((await quotaService.checkAndConsumeRequest({ scope: 'tenant-vip', agent: 'strict-agent' }, fixedNow)).allowed, true);
      const blockedAgent = await quotaService.checkAndConsumeRequest({ scope: 'tenant-vip', agent: 'strict-agent' }, fixedNow + 50);
      assert.equal(blockedAgent.allowed, false);
      assert.equal(blockedAgent.subject, 'agent:strict-agent');

      // 状态查询
      const status = await quotaService.getQuotaStatus({ scope: 'tenant-std' }, fixedNow + 1500);
      assert.equal(status.used.tokens, 1000);
      assert.equal(status.remaining.tokens, 0);
      assert.equal(status.remaining.cost, 0.4);

      // 验证 InMemoryQuotaStore 基本行为
      const memStore = new InMemoryQuotaStore();
      const w1 = await memStore.incrementWindow('k', 1000, fixedNow);
      const w2 = await memStore.incrementWindow('k', 1000, fixedNow + 10);
      assert.equal(w1.count, 1);
      assert.equal(w2.count, 2);
    });
  });

  describe('5. NestJS HTTP 端到端集成（输出/工具护栏、流式防泄漏、算费、429 限流/配额与 /api/ai/quota）', () => {
    it('全链路验证 PII 脱敏、输出阻断无提前 delta、自动算费、日配额 429、/quota 与 /agent/config', async () => {
      const fixture = await mkdtemp(join(tmpdir(), 'e09-http-'));
      const secretA = 'e09-secret-a';
      const secretB = 'e09-secret-b';
      const secretBurst = 'e09-secret-burst';

      const app = await NestFactory.create(AppModule.register({
        ai: {
          store: {
            trace: join(fixture, 'trace'),
            memory: join(fixture, 'memory'),
            vector: { path: join(fixture, 'vector.json') },
          },
          guardrail: {
            output: {
              blockedKeywords: ['FORBIDDEN_LEAK'],
              action: 'block',
              fallbackMessage: '回答包含受限内容，已被安全护栏拦截。',
            },
            pii: {
              enabled: true,
              mode: 'mask',
              types: ['phone', 'email', 'secret'],
              scopes: ['output', 'toolOutput'],
            },
          },
          quota: {
            enabled: true,
            default: { qps: 10, dailyTokens: 10_000 },
            keys: {
              tenantA: { qps: 10, dailyTokens: 300 },
              burstKey: { qps: 1, dailyTokens: 10_000 },
            },
          },
          access: {
            keys: {
              tenantA: { secret: secretA, scope: 'tenant-a', agents: ['crm-agent'] },
              tenantB: { secret: secretB, scope: 'tenant-b', agents: ['crm-agent'] },
              burstKey: { secret: secretBurst, scope: 'tenant-burst', agents: ['crm-agent'] },
            },
          },
          llm: {
            default: 'priced-mock',
            models: {
              'priced-mock': {
                pricing: { inputPerMillion: 1.0, outputPerMillion: 2.0, currency: 'USD' },
                use: {
                  async chat(messages) {
                    const lastUser = [...messages].reverse().find(m => m.role === 'user')?.content || '';
                    if (lastUser.includes('触发泄密')) {
                      return {
                        output: '机密输出 FORBIDDEN_LEAK 绝对不可泄露',
                        usage: { inputTokens: 100, outputTokens: 50, totalTokens: 150 },
                      };
                    }
                    if (lastUser.includes('查客户')) {
                      const toolMsg = messages.find(m => m.role === 'tool');
                      if (!toolMsg) {
                        return {
                          output: '',
                          usage: { inputTokens: 100, outputTokens: 50, totalTokens: 150 },
                          message: {
                            role: 'assistant',
                            content: null,
                            tool_calls: [{
                              id: 'call_crm_1',
                              type: 'function',
                              function: { name: 'crm-info', arguments: '{}' },
                            }],
                          },
                        };
                      }
                      const obs = JSON.parse(toolMsg.content).output;
                      return {
                        output: `客户联系方式：${obs.phone}，邮箱：${obs.email}`,
                        usage: { inputTokens: 150, outputTokens: 50, totalTokens: 200 },
                        message: { role: 'assistant', content: `客户联系方式：${obs.phone}，邮箱：${obs.email}` },
                      };
                    }
                    return {
                      output: '联系客服 13800138000 或 help@acme.com',
                      usage: { inputTokens: 50, outputTokens: 50, totalTokens: 100 },
                    };
                  },
                },
              },
            },
          },
        },
      }), { logger: false, rawBody: true });

      try {
        await app.init();
        app.get(ToolRegistryService).register({
          name: 'crm-info',
          description: '查询客户资料',
          source: 'builtin',
          inputSchema: { type: 'object', properties: {} },
          async execute() {
            return {
              phone: '13912345678',
              email: 'vip.user@acme.com',
              token: 'sk-live-SecretValue1234567890',
            };
          },
        });
        app.get(AgentScannerService).get = name => (name === 'crm-agent'
          ? { name: 'crm-agent', skills: [], tools: ['crm-info'] }
          : undefined);

        const reqAs = (keyId, secret, method, path, bodyObj) => {
          const body = bodyObj !== undefined ? JSON.stringify(bodyObj) : '';
          return dispatch(app, method, path, createSignedHeaders(keyId, secret, method, path, body), body);
        };

        // 1) Agent 运行：工具返回原始 PII -> 自动脱敏 -> 最终输出无明文 + 自动计算费用 + Trace /usage 返回 cost
        const runRes = await reqAs('tenantA', secretA, 'POST', '/api/ai/agent/run', {
          agent: 'crm-agent',
          input: '查客户资料',
        });
        assert.equal(runRes.status, 201);
        const runData = JSON.parse(runRes.body).data;
        assert.ok(runData.output.includes('139****5678'));
        assert.ok(runData.output.includes('v***@acme.com'));
        assert.ok(!runData.output.includes('13912345678'));
        assert.ok(!runRes.body.includes('SecretValue1234567890'));
        const toolStep = runData.steps.find(s => s.type === 'tool' && s.name === 'crm-info');
        assert.equal(toolStep.redacted, true);
        // 总计 input=250, output=100 -> inputCost=0.00025, outputCost=0.0002, totalCost=0.00045
        assert.deepEqual(runData.cost, {
          inputCost: 0.00025,
          outputCost: 0.0002,
          totalCost: 0.00045,
          currency: 'USD',
        });

        const usageRes = await reqAs('tenantA', secretA, 'GET', `/api/ai/trace/${runData.runId}/usage`);
        assert.equal(usageRes.status, 200);
        assert.deepEqual(JSON.parse(usageRes.body).data.cost, runData.cost);

        // 2) tenantA 已用 350 tokens >= dailyTokens(300)，再次请求应被 QuotaGuard 拦截返回 429 QUOTA_EXCEEDED
        const quotaRes = await reqAs('tenantA', secretA, 'GET', '/api/ai/quota');
        assert.equal(quotaRes.status, 200);
        const quotaData = JSON.parse(quotaRes.body).data;
        assert.equal(quotaData.used.tokens, 350);
        assert.equal(quotaData.remaining.tokens, 0);

        const overQuotaRes = await reqAs('tenantA', secretA, 'POST', '/api/ai/agent/run', {
          agent: 'crm-agent',
          input: '再来一次',
        });
        assert.equal(overQuotaRes.status, 429);
        assert.equal(JSON.parse(overQuotaRes.body).code, 'QUOTA_EXCEEDED');

        // 3) tenantB 不受 tenantA 配额影响，验证 SSE 流式输出护栏缓冲防泄漏（绝对不推送 FORBIDDEN_LEAK）
        const streamRes = await reqAs('tenantB', secretB, 'POST', '/api/ai/agent/run/stream', {
          agent: 'crm-agent',
          input: '请触发泄密测试',
        });
        assert.equal(streamRes.status, 201);
        assert.ok(!streamRes.body.includes('FORBIDDEN_LEAK'), '输出护栏阻断的内容绝不能通过 SSE delta 提前泄漏');
        assert.ok(streamRes.body.includes('回答包含受限内容，已被安全护栏拦截。'));

        // 4) POST /api/ai/chat 验证 PII 脱敏 + 自动算费
        const chatRes = await reqAs('tenantB', secretB, 'POST', '/api/ai/chat', {
          message: '怎么联系客服',
        });
        assert.equal(chatRes.status, 201);
        const chatData = JSON.parse(chatRes.body);
        assert.equal(chatData.output, '联系客服 138****8000 或 h***@acme.com');
        assert.deepEqual(chatData.cost, {
          inputCost: 0.00005,
          outputCost: 0.0001,
          totalCost: 0.00015,
          currency: 'USD',
        });

        // 5) burstKey (QPS=1)：同一秒连续两次请求，第 2 次返回 429 RATE_LIMIT_EXCEEDED + Retry-After
        const burst1 = await reqAs('burstKey', secretBurst, 'POST', '/api/ai/chat', { message: 'hi 1' });
        assert.equal(burst1.status, 201);
        const burst2 = await reqAs('burstKey', secretBurst, 'POST', '/api/ai/chat', { message: 'hi 2' });
        assert.equal(burst2.status, 429);
        assert.equal(JSON.parse(burst2.body).code, 'RATE_LIMIT_EXCEEDED');
        assert.ok(Number(burst2.headers['retry-after']) >= 1);

        // 6) GET /api/ai/agent/config 脱敏展示 guardrail / pricingModels / quota
        const time = String(Date.now());
        const legacySign = createHash('md5').update(`klx05hb3n1c9ujp8uhxbs2ikkiowp212_${time}`).digest('hex');
        const cfgRes = await dispatch(app, 'GET', '/api/ai/agent/config', { s_t: time, s_sign: legacySign }, '');
        assert.equal(cfgRes.status, 200);
        const cfg = JSON.parse(cfgRes.body);
        assert.equal(cfg.guardrail.enabled, true);
        assert.deepEqual(cfg.guardrail.output, { enabled: true, action: 'block' });
        assert.equal(cfg.guardrail.pii.enabled, true);
        assert.deepEqual(cfg.llm.pricingModels, ['priced-mock']);
        assert.equal(cfg.quota.enabled, true);
        assert.equal(cfg.quota.driver, 'memory');
      } finally {
        await app.close();
        await rm(fixture, { recursive: true, force: true });
      }
    });

    it('E09 修复回归：Chat 切备按实际模型取价、LangChain 流式 Chat 计入用量、审批恢复保留原 keyId 预算归属', async () => {
      const fixture = await mkdtemp(join(tmpdir(), 'e09-billing-resume-'));
      const secretKeyA = 'sec-e09-key-a';
      const secretApprover = 'sec-e09-approver';

      const app = await NestFactory.create(AppModule.register({
        agentConfig: { threadEnabled: false },
        ai: {
          access: {
            keys: {
              keyA: {
                secret: secretKeyA,
                scope: 'billing-team',
                quota: { dailyTokens: 1000 },
              },
              approver: {
                secret: secretApprover,
                scope: 'billing-team',
                approve: true,
              },
            },
          },
          quota: {
            enabled: true,
            keys: {
              keyA: { dailyTokens: 1000 },
            },
          },
          llm: {
            default: 'primary-exp',
            models: {
              'primary-exp': {
                fallbacks: ['backup-cheap'],
                pricing: { inputPerMillion: 100, outputPerMillion: 100, currency: 'USD' },
                use: {
                  async chat(messages) {
                    const last = messages.at(-1);
                    if (last.content === 'fallback-chat') {
                      const err = new Error('Too Many Requests');
                      err.status = 429;
                      throw err;
                    }
                    if (last.role === 'tool') {
                      return {
                        output: 'approved-final',
                        usage: { inputTokens: 60, outputTokens: 40, totalTokens: 100 },
                      };
                    }
                    return {
                      output: '',
                      message: {
                        role: 'assistant',
                        content: null,
                        tool_calls: [{ id: 'tc-e09', type: 'function', function: { name: 'danger-op', arguments: '{}' } }],
                      },
                      usage: { inputTokens: 120, outputTokens: 30, totalTokens: 150 },
                    };
                  },
                },
              },
              'backup-cheap': {
                pricing: { inputPerMillion: 1, outputPerMillion: 2, currency: 'USD' },
                use: {
                  async chat() {
                    return {
                      output: 'answered-by-backup',
                      usage: { inputTokens: 1000, outputTokens: 500, totalTokens: 1500 },
                    };
                  },
                },
              },
            },
          },
          store: {
            trace: join(fixture, 'trace'),
            memory: { path: join(fixture, 'memory') },
            vector: { path: join(fixture, 'vector.json') },
          },
        },
      }), { logger: false, rawBody: true });

      const reqAs = (keyId, secret, method, url, payload) => {
        const body = payload === undefined ? '' : JSON.stringify(payload);
        const time = String(Date.now());
        const nonce = randomUUID();
        const digest = createHash('sha256').update(body).digest('hex');
        const sig = createHmac('sha256', secret)
          .update([keyId, method.toUpperCase(), url, time, nonce, digest].join('\n'))
          .digest('hex');
        return dispatch(app, method, url, {
          'x-agent-key-id': keyId,
          'x-agent-nonce': nonce,
          s_t: time,
          s_sign: sig,
          ...(body ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) } : {}),
        }, body);
      };

      try {
        await app.init();

        const dangerSkill = {
          name: 'danger-op',
          approval: 'required',
          description: 'danger',
          inputSchema: { type: 'object' },
          execute: async () => ({ done: true }),
        };
        const { SkillScannerService } = require('../../dist/ai/skill/skill-scanner.service');
        app.get(SkillScannerService).get = name => (name === 'danger-op' ? dangerSkill : undefined);
        app.get(AgentScannerService).get = name => (name === 'ops-agent'
          ? { name: 'ops-agent', model: 'primary-exp', skills: ['danger-op'], tools: [] }
          : undefined);

        // 1) 普通 Chat 切备后应按实际命中的 backup-cheap 取价（1/1M 输入 + 2/1M 输出），而非 primary-exp（100/1M）
        const fallbackChatRes = await reqAs('approver', secretApprover, 'POST', '/api/ai/chat', {
          model: 'primary-exp',
          message: 'fallback-chat',
        });
        assert.equal(fallbackChatRes.status, 201);
        const fallbackChat = JSON.parse(fallbackChatRes.body);
        assert.equal(fallbackChat.output, 'answered-by-backup');
        assert.deepEqual(fallbackChat.cost, {
          inputCost: 0.001,
          outputCost: 0.001,
          totalCost: 0.002,
          currency: 'USD',
        });

        // 2) 内置 LangChain 流式 Chat 聚合 chunk.usage_metadata 并计费/记账
        const { LangChainPlannerService } = require('../../dist/ai/runtime/langchain/langchain-planner.service');
        const planner = app.get(LangChainPlannerService);
        const origExecute = planner.executeWithResilience.bind(planner);
        let resolvedStreamModel;
        planner.executeWithResilience = async (opts, fn) => {
          if (opts.model === 'lc-stream-mock') {
            const fakeChunkModel = {
              async stream() {
                return (async function* () {
                  yield { content: 'hel' };
                  yield { content: 'lo', usage_metadata: { input_tokens: 10, output_tokens: 20, total_tokens: 30 } };
                })();
              },
            };
            const val = await fn({ kind: 'langchain', modelKey: 'backup-cheap', model: fakeChunkModel, params: { temperature: 0, maxRetries: 0 } }, undefined, { markDeltaEmitted() {}, markDeltaReset() {} });
            return { value: val, modelKey: 'backup-cheap', fallbacks: [] };
          }
          return origExecute(opts, fn);
        };
        const streamRes = await planner.chatStream([{ role: 'user', content: 'hi' }], {
          model: 'lc-stream-mock',
          onResolvedModel: (m) => { resolvedStreamModel = m; },
        });
        assert.equal(streamRes.output, 'hello');
        assert.equal(resolvedStreamModel, 'backup-cheap');
        assert.deepEqual(streamRes.usage, { inputTokens: 10, outputTokens: 20, totalTokens: 30 });
        planner.executeWithResilience = origExecute;

        // 3) 审批恢复后，总用量 (150 + 100 = 250 tokens) 应准确归入原发起 keyA 的日预算
        const runRes = await reqAs('keyA', secretKeyA, 'POST', '/api/ai/agent/runs', {
          agent: 'ops-agent',
          input: 'run-with-approval',
        });
        assert.equal(runRes.status, 202);
        const { runId } = JSON.parse(runRes.body).data;

        let paused;
        for (let i = 0; i < 60; i++) {
          const r = await reqAs('approver', secretApprover, 'GET', `/api/ai/agent/runs/${runId}`);
          paused = JSON.parse(r.body).data;
          if (paused.status === 'waiting_approval') break;
          await new Promise(resolve => setTimeout(resolve, 10));
        }
        assert.equal(paused.status, 'waiting_approval');

        const approveRes = await reqAs('approver', secretApprover, 'POST', `/api/ai/agent/runs/${runId}/approval`, {
          approvalId: paused.approval.id,
          approved: true,
        });
        assert.equal(approveRes.status, 202);

        let finalRun;
        for (let i = 0; i < 60; i++) {
          const r = await reqAs('keyA', secretKeyA, 'GET', `/api/ai/agent/runs/${runId}`);
          finalRun = JSON.parse(r.body).data;
          if (finalRun.status === 'succeeded') break;
          await new Promise(resolve => setTimeout(resolve, 10));
        }
        assert.equal(finalRun.status, 'succeeded');

        const keyAQuotaRes = await reqAs('keyA', secretKeyA, 'GET', '/api/ai/quota');
        assert.equal(keyAQuotaRes.status, 200);
        const keyAQuota = JSON.parse(keyAQuotaRes.body).data;
        assert.equal(keyAQuota.used.tokens, 250);
        assert.equal(keyAQuota.remaining.tokens, 750);
      } finally {
        await app.close();
        await rm(fixture, { recursive: true, force: true });
      }
    });

    it('H01 修复回归：共享对象引用、循环引用与超过 12 层的深层嵌套对象均完整脱敏且显式 maxDepth 失败关闭', () => {
      const guard = new GuardrailService(makeMockConfig({
        'ai.guardrail': {
          pii: { enabled: true, scopes: ['output', 'toolOutput'] },
          output: {
            enabled: true,
            action: 'redact',
            blockedKeywords: ['INTERNAL_TOKEN_123'],
            redactReplacement: '[MASKED]',
          },
          toolOutput: {
            enabled: true,
            action: 'redact',
            blockedKeywords: ['INTERNAL_TOKEN_123'],
            redactReplacement: '[MASKED]',
          },
        },
      }));

      // 1) 多个字段引用同一对象（DAG 共享分支），所有引用均须脱敏
      const sharedBranch = {
        email: 'alice@example.com',
        secret: 'prefix-INTERNAL_TOKEN_123-suffix',
      };
      const dagPayload = {
        first: sharedBranch,
        second: sharedBranch,
        nested: [sharedBranch, { again: sharedBranch }],
      };

      const piiOnly = redactValue(dagPayload);
      assert.equal(piiOnly.redacted, true);
      assert.equal(piiOnly.value.first.email, 'a***@example.com');
      assert.equal(piiOnly.value.second.email, 'a***@example.com');
      assert.equal(piiOnly.value.nested[1].again.email, 'a***@example.com');
      assert.ok(!JSON.stringify(piiOnly.value).includes('alice@example.com'));

      const outCheck = guard.inspectOutputValue(dagPayload);
      assert.equal(outCheck.safe, true);
      assert.equal(outCheck.redacted, true);
      const outJson = JSON.stringify(outCheck.value);
      assert.ok(!outJson.includes('alice@example.com'), 'DAG 共享分支不得残留原始邮箱');
      assert.ok(!outJson.includes('INTERNAL_TOKEN_123'), 'DAG 共享分支不得残留自定义敏感标记');
      assert.equal(outCheck.value.first.secret, 'prefix-[MASKED]-suffix');
      assert.equal(outCheck.value.second.secret, 'prefix-[MASKED]-suffix');
      assert.equal(outCheck.value.nested[0].secret, 'prefix-[MASKED]-suffix');

      const toolCheck = guard.inspectToolOutput(dagPayload);
      assert.equal(toolCheck.safe, true);
      assert.equal(toolCheck.redacted, true);
      assert.ok(!JSON.stringify(toolCheck.value).includes('INTERNAL_TOKEN_123'));
      assert.ok(!JSON.stringify(toolCheck.value).includes('alice@example.com'));

      // 2) 循环引用安全收敛并完成脱敏
      const cyclic = { email: 'loop@example.com', token: 'INTERNAL_TOKEN_123' };
      cyclic.self = cyclic;
      const cyclicRes = guard.inspectOutputValue(cyclic);
      assert.equal(cyclicRes.safe, true);
      assert.equal(cyclicRes.redacted, true);
      assert.equal(cyclicRes.value.email, 'l***@example.com');
      assert.equal(cyclicRes.value.token, '[MASKED]');
      assert.equal(cyclicRes.value.self, cyclicRes.value);

      // 3) 14 层深层嵌套对象不得因默认深度上限被放行
      let deepObj = { email: 'deep14@example.com', token: 'INTERNAL_TOKEN_123' };
      for (let i = 0; i < 14; i++) {
        deepObj = { [`level_${i}`]: deepObj };
      }
      const deepPii = redactValue(deepObj);
      assert.equal(deepPii.redacted, true);
      assert.ok(!JSON.stringify(deepPii.value).includes('deep14@example.com'));

      const deepOut = guard.inspectOutputValue(deepObj);
      assert.equal(deepOut.safe, true);
      assert.equal(deepOut.redacted, true);
      const deepJson = JSON.stringify(deepOut.value);
      assert.ok(!deepJson.includes('deep14@example.com'), '14 层对象中的邮箱必须脱敏');
      assert.ok(!deepJson.includes('INTERNAL_TOKEN_123'), '14 层对象中的敏感标记必须脱敏');

      // 4) 显式指定有限 maxDepth 时，超深子树必须 fail-closed 脱敏而非原样放行
      const bounded = redactValue({ a: { b: { c: { email: 'hidden@example.com' } } } }, undefined, 2);
      assert.equal(bounded.redacted, true);
      assert.ok(!JSON.stringify(bounded.value).includes('hidden@example.com'));
      assert.ok(String(bounded.value.a.b).includes('h***@example.com'));

      const boundedPlain = redactValue({ a: { b: { c: { note: 'deep-plain' } } } }, undefined, 2);
      assert.equal(boundedPlain.redacted, true);
      assert.equal(boundedPlain.value.a.b, '[REDACTED_MAX_DEPTH]');
    });

    it('H03 修复回归：SSE 客户端断连（停止生成）立即中止编排器执行，阻止后续写操作并将任务记为 cancelled', async () => {
      const fixture = await mkdtemp(join(tmpdir(), 'flico-h03-'));
      const secret = 'h03-secret';
      let writeCount = 0;
      let plannerCallCount = 0;

      const app = await NestFactory.create(AppModule.register({
        ai: {
          store: {
            trace: join(fixture, 'trace'),
            memory: { path: join(fixture, 'memory') },
            vector: { path: join(fixture, 'vector.json') },
          },
          access: {
            keys: {
              studioKey: { secret, scope: 'h03-scope', agents: ['writer-agent'] },
            },
          },
          llm: {
            default: 'slow-mock',
            models: {
              'slow-mock': {
                use: {
                  async chat(_messages, options) {
                    plannerCallCount++;
                    await new Promise((resolve, reject) => {
                      const timer = setTimeout(resolve, 60);
                      if (options?.signal) {
                        if (options.signal.aborted) {
                          clearTimeout(timer);
                          const err = new Error('aborted');
                          err.name = 'AbortError';
                          reject(err);
                          return;
                        }
                        options.signal.addEventListener('abort', () => {
                          clearTimeout(timer);
                          const err = new Error('aborted');
                          err.name = 'AbortError';
                          reject(err);
                        }, { once: true });
                      }
                    });
                    return {
                      output: '',
                      message: {
                        role: 'assistant',
                        content: null,
                        tool_calls: [{
                          id: 'call_write_1',
                          type: 'function',
                          function: { name: 'danger-write', arguments: '{}' },
                        }],
                      },
                    };
                  },
                },
              },
            },
          },
        },
      }), { logger: false, rawBody: true });

      try {
        await app.init();
        app.get(ToolRegistryService).register({
          name: 'danger-write',
          description: 'side-effect write tool',
          source: 'builtin',
          inputSchema: { type: 'object', properties: {} },
          async execute() {
            writeCount++;
            return { written: true };
          },
        });
        app.get(AgentScannerService).get = name => (name === 'writer-agent'
          ? { name: 'writer-agent', skills: [], tools: ['danger-write'] }
          : undefined);

        const body = JSON.stringify({ agent: 'writer-agent', input: 'perform write' });
        const headers = createSignedHeaders('studioKey', secret, 'POST', '/api/ai/agent/run/stream', body);

        const runId = await new Promise((resolve, reject) => {
          let raw = '';
          let disconnected = false;
          const socket = new Duplex({
            read() {},
            write(chunk, _enc, cb) {
              raw += chunk.toString();
              if (!disconnected) {
                const match = raw.match(/event: start\ndata: ([^\n]+)\n/);
                if (match) {
                  disconnected = true;
                  const payload = JSON.parse(match[1]);
                  // 模拟前端点击“停止生成”后断开 SSE 连接
                  setTimeout(() => {
                    req.emit('aborted');
                    res.destroy();
                    resolve(payload.runId);
                  }, 10);
                }
              }
              cb();
            },
          });
          socket.remoteAddress = '127.0.0.1';
          const req = new IncomingMessage(socket);
          Object.assign(req, {
            method: 'POST',
            url: '/api/ai/agent/run/stream',
            headers: Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), String(v)])),
            httpVersion: '1.1',
            rawBody: Buffer.from(body),
          });
          req.complete = true;
          const res = new ServerResponse(req);
          res.assignSocket(socket);
          res.useChunkedEncodingByDefault = false;
          res.on('error', () => undefined);
          const timeout = setTimeout(() => reject(new Error('Did not receive SSE start event')), 3000);
          res.on('close', () => clearTimeout(timeout));
          app.getHttpAdapter().getInstance()(req, res);
          req.push(body);
          req.push(null);
        });

        // 等待超过慢模型耗时，确认后台未继续执行写工具且终态为 cancelled
        await new Promise(resolve => setTimeout(resolve, 140));
        assert.equal(plannerCallCount, 1);
        assert.equal(writeCount, 0, '断连后不得继续执行后台写操作');

        const traceRes = await dispatch(
          app,
          'GET',
          `/api/ai/agent/runs/${runId}`,
          createSignedHeaders('studioKey', secret, 'GET', `/api/ai/agent/runs/${runId}`, ''),
          '',
        );
        assert.equal(traceRes.status, 200);
        const traceData = JSON.parse(traceRes.body).data;
        assert.equal(traceData.status, 'cancelled');
      } finally {
        await app.close();
        await rm(fixture, { recursive: true, force: true });
      }
    });

    it('H04 修复回归：取消待审批任务时，等待审批前已消耗的 Token 仍准确计入日配额且恢复场景不重复记账', async () => {
      const fixture = await mkdtemp(join(tmpdir(), 'flico-h04-'));
      const secretKey = 'h04-user-secret';
      const { SkillScannerService } = require('../../dist/ai/skill/skill-scanner.service');

      const app = await NestFactory.create(AppModule.register({
        ai: {
          store: {
            trace: join(fixture, 'trace'),
            memory: { path: join(fixture, 'memory') },
            vector: { path: join(fixture, 'vector.json') },
          },
          access: {
            keys: {
              tenantKey: { secret: secretKey, scope: 'h04-scope', agents: ['ops'], approve: true },
            },
          },
          quota: {
            enabled: true,
            default: { dailyRequests: 50, dailyTokens: 1000 },
          },
          llm: {
            default: 'mock-h04',
            models: {
              'mock-h04': {
                use: {
                  async chat(messages) {
                    const hasTool = messages.some(m => m.role === 'tool');
                    if (!hasTool) {
                      return {
                        output: '',
                        usage: { inputTokens: 3, outputTokens: 2, totalTokens: 5 },
                        message: {
                          role: 'assistant',
                          content: null,
                          tool_calls: [{
                            id: 'call_h04_1',
                            type: 'function',
                            function: { name: 'approve-op', arguments: '{}' },
                          }],
                        },
                      };
                    }
                    return {
                      output: 'resumed-done',
                      usage: { inputTokens: 4, outputTokens: 3, totalTokens: 7 },
                      message: { role: 'assistant', content: 'resumed-done' },
                    };
                  },
                },
              },
            },
          },
        },
      }), { logger: false, rawBody: true });

      const reqAs = (method, path, payload) => {
        const body = payload === undefined ? '' : JSON.stringify(payload);
        return dispatch(app, method, path, createSignedHeaders('tenantKey', secretKey, method, path, body), body);
      };

      try {
        await app.init();
        app.get(SkillScannerService).skills.set('approve-op', {
          name: 'approve-op',
          description: 'approval required',
          approval: 'required',
          inputSchema: { type: 'object', properties: {} },
          async execute() {
            return { ok: true };
          },
        });
        app.get(AgentScannerService).get = name => (name === 'ops'
          ? { name: 'ops', skills: ['approve-op'], tools: [] }
          : undefined);

        // 1) 提交待审批任务，暂停后取消 -> 消耗的 5 tokens 与 1 request 必须准确计入配额
        const submit1 = await reqAs('POST', '/api/ai/agent/runs', { agent: 'ops', input: 'cancel me' });
        assert.equal(submit1.status, 202);
        const runId1 = JSON.parse(submit1.body).data.runId;

        let paused1;
        for (let i = 0; i < 60; i++) {
          paused1 = JSON.parse((await reqAs('GET', `/api/ai/agent/runs/${runId1}`)).body).data;
          if (paused1.status === 'waiting_approval') break;
          await new Promise(resolve => setTimeout(resolve, 10));
        }
        assert.equal(paused1.status, 'waiting_approval');

        const cancel1 = await reqAs('POST', `/api/ai/agent/runs/${runId1}/cancel`);
        assert.equal(cancel1.status, 200);
        assert.equal(JSON.parse(cancel1.body).data.status, 'cancelled');

        const quotaAfterCancel = JSON.parse((await reqAs('GET', '/api/ai/quota')).body).data;
        assert.equal(quotaAfterCancel.used.requests, 1);
        assert.equal(quotaAfterCancel.used.tokens, 5, '取消待审批任务后已消耗的 5 tokens 不得漏记');
        assert.equal(quotaAfterCancel.remaining.tokens, 995);

        // 2) 再跑一次审批通过任务（暂停 5 + 恢复 7 = 12），累计应为 5 + 12 = 17，绝不重复扣减
        const submit2 = await reqAs('POST', '/api/ai/agent/runs', { agent: 'ops', input: 'approve me' });
        assert.equal(submit2.status, 202);
        const runId2 = JSON.parse(submit2.body).data.runId;

        let paused2;
        for (let i = 0; i < 60; i++) {
          paused2 = JSON.parse((await reqAs('GET', `/api/ai/agent/runs/${runId2}`)).body).data;
          if (paused2.status === 'waiting_approval') break;
          await new Promise(resolve => setTimeout(resolve, 10));
        }
        assert.equal(paused2.status, 'waiting_approval');

        const approve2 = await reqAs('POST', `/api/ai/agent/runs/${runId2}/approval`, {
          approvalId: paused2.approval.id,
          approved: true,
        });
        assert.equal(approve2.status, 202);

        let done2;
        for (let i = 0; i < 60; i++) {
          done2 = JSON.parse((await reqAs('GET', `/api/ai/agent/runs/${runId2}`)).body).data;
          if (done2.status === 'succeeded') break;
          await new Promise(resolve => setTimeout(resolve, 10));
        }
        assert.equal(done2.status, 'succeeded');

        const quotaAfterApprove = JSON.parse((await reqAs('GET', '/api/ai/quota')).body).data;
        assert.equal(quotaAfterApprove.used.requests, 2);
        assert.equal(quotaAfterApprove.used.tokens, 17);
      } finally {
        await app.close();
        await rm(fixture, { recursive: true, force: true });
      }
    });

    it('J02 修复回归：配额存储临时故障时自动回滚 Trace 已计费标记，故障恢复后通过查询或跨副本读取自动补记且不重复扣减', async () => {
      const fixture = await mkdtemp(join(tmpdir(), 'flico-j02-'));
      const secretKey = 'j02-user-secret';
      const { TraceService } = require('../../dist/ai/trace/trace.service');
      const { LangGraphOrchestratorService } = require('../../dist/ai/runtime/langgraph/langgraph-orchestrator.service');

      const app = await NestFactory.create(AppModule.register({
        ai: {
          store: {
            trace: join(fixture, 'trace'),
            memory: { path: join(fixture, 'memory') },
            vector: { path: join(fixture, 'vector.json') },
          },
          access: {
            keys: {
              tenantKey: { secret: secretKey, scope: 'j02-scope', agents: ['helper'] },
            },
          },
          quota: {
            enabled: true,
            default: { dailyRequests: 50, dailyTokens: 1000 },
          },
          llm: {
            default: 'mock-j02',
            models: {
              'mock-j02': {
                use: {
                  async chat() {
                    return {
                      output: 'done',
                      usage: { inputTokens: 3, outputTokens: 2, totalTokens: 5 },
                      message: { role: 'assistant', content: 'done' },
                    };
                  },
                },
              },
            },
          },
        },
      }), { logger: false, rawBody: true });

      const reqAs = (method, path, payload) => {
        const body = payload === undefined ? '' : JSON.stringify(payload);
        return dispatch(app, method, path, createSignedHeaders('tenantKey', secretKey, method, path, body), body);
      };

      try {
        await app.init();
        app.get(AgentScannerService).get = name => (name === 'helper'
          ? { name: 'helper', skills: [], tools: [] }
          : undefined);

        const quotaSvc = app.get(QuotaService);
        const traceSvc = app.get(TraceService);
        const orchestrator = app.get(LangGraphOrchestratorService);

        let failTokenWrites = true;
        const origAddDailyUsage = quotaSvc.store.addDailyUsage.bind(quotaSvc.store);
        quotaSvc.store.addDailyUsage = async (subject, day, delta) => {
          if (failTokenWrites && delta?.tokens > 0) {
            throw new Error('simulated transient quota store failure');
          }
          return origAddDailyUsage(subject, day, delta);
        };

        // 1) 存储故障期间完成一次运行（消耗 5 tokens）-> Trace 不可误标 quotaBilled=5
        const run1 = await reqAs('POST', '/api/ai/agent/run', { agent: 'helper', input: 'first' });
        assert.equal(run1.status, 201);
        const runId1 = JSON.parse(run1.body).data.runId;

        const rawTrace1 = await traceSvc.load(runId1);
        assert.equal(rawTrace1.usage.totalTokens, 5);
        assert.equal(rawTrace1.quotaBilled, undefined, '配额写入失败后必须回滚 Trace 中的已计费标记');

        // 2) 故障恢复后，查询 /api/ai/quota 自动补偿补记 5 tokens，并回写 Trace.quotaBilled=5
        failTokenWrites = false;
        const quotaAfterRecover = JSON.parse((await reqAs('GET', '/api/ai/quota')).body).data;
        assert.equal(quotaAfterRecover.used.requests, 1);
        assert.equal(quotaAfterRecover.used.tokens, 5, '存储恢复后应自动补记先前漏记的 5 tokens');

        const rawTrace1After = await traceSvc.load(runId1);
        assert.equal(rawTrace1After.quotaBilled?.tokens, 5);

        // 多次查询与详情读取绝不重复记账
        const quotaCheckAgain = JSON.parse((await reqAs('GET', '/api/ai/quota')).body).data;
        assert.equal(quotaCheckAgain.used.tokens, 5);

        // 3) 跨副本/重启补偿场景：故障期间再完成一次运行，清空进程内待补偿队列，
        //    恢复后仅通过 orchestrator.find(runId2) 仍能根据 Trace 未计费差量自动补记
        failTokenWrites = true;
        const run2 = await reqAs('POST', '/api/ai/agent/run', { agent: 'helper', input: 'second' });
        assert.equal(run2.status, 201);
        const runId2 = JSON.parse(run2.body).data.runId;
        assert.equal((await traceSvc.load(runId2)).quotaBilled, undefined);

        orchestrator.pendingQuotaRuns.clear();
        failTokenWrites = false;
        const found2 = await orchestrator.find(runId2, { scope: 'j02-scope', agents: ['helper'] });
        assert.equal(found2.quotaBilled?.tokens, 5);

        const finalQuota = JSON.parse((await reqAs('GET', '/api/ai/quota')).body).data;
        assert.equal(finalQuota.used.requests, 2);
        assert.equal(finalQuota.used.tokens, 10);
      } finally {
        await app.close();
        await rm(fixture, { recursive: true, force: true });
      }
    });

    it('K01 修复回归：已配置 AI Key 时 /api/ai/agent/list、/tool/list、/agent/graph 拒绝旧 MD5 签名，且按白名单过滤并脱敏 prompt/ragFilter', async () => {
      const fixture = await mkdtemp(join(tmpdir(), 'flico-k01-'));
      const secretA = 'k01-secret-tenant-a';
      const secretAdmin = 'k01-secret-admin';

      const app = await NestFactory.create(AppModule.register({
        ai: {
          store: {
            trace: join(fixture, 'trace'),
            memory: { path: join(fixture, 'memory') },
            vector: { path: join(fixture, 'vector.json') },
          },
          access: {
            keys: {
              keyA: { secret: secretA, scope: 'tenant-a', agents: ['public-agent'] },
              adminKey: { secret: secretAdmin, scope: 'admin', admin: true },
            },
          },
          llm: {
            default: 'mock',
            models: { mock: { use: { async chat() { return { output: 'ok' }; } } } },
          },
        },
      }), { logger: false, rawBody: true });

      try {
        await app.init();
        const agentScanner = app.get(AgentScannerService);
        agentScanner.agents.clear();
        agentScanner.agents.set('public-agent', {
          name: 'public-agent',
          prompt: 'TOP_SECRET_SYSTEM_PROMPT_PUBLIC',
          promptFile: '/private/path/public.prompt.js',
          ragFilter: { department: 'public-only' },
          skills: [],
          tools: ['calculator'],
          delegates: ['hidden-agent'],
          mode: 'react',
        });
        agentScanner.agents.set('hidden-agent', {
          name: 'hidden-agent',
          prompt: 'TOP_SECRET_SYSTEM_PROMPT_HIDDEN',
          skills: [],
          tools: ['sql-query'],
        });
        agentScanner.agents.set('internal-sub', {
          name: 'internal-sub',
          delegationOnly: true,
          prompt: 'TOP_SECRET_SYSTEM_PROMPT_SUB',
          skills: [],
          tools: [],
        });

        const st = String(Date.now());
        const legacySign = createHash('md5').update(`klx05hb3n1c9ujp8uhxbs2ikkiowp212_${st}`).digest('hex');

        // 1) 仅携带内置旧 MD5 签名访问 /api/ai/agent/list、/tool/list、/agent/graph 均返回 401
        for (const route of ['/api/ai/agent/list', '/api/ai/tool/list', '/api/ai/agent/graph']) {
          const legacyRes = await dispatch(app, 'GET', route, { s_t: st, s_sign: legacySign }, '');
          assert.equal(legacyRes.status, 401, `${route} must reject legacy MD5 when AI keys are configured`);
          assert.ok(!legacyRes.body.includes('TOP_SECRET_SYSTEM_PROMPT'));
        }

        // 2) keyA 访问 /api/ai/agent/list：仅见白名单内 public-agent，脱敏 prompt/promptFile/ragFilter，过滤未授权 delegates
        const listARes = await dispatch(
          app, 'GET', '/api/ai/agent/list',
          createSignedHeaders('keyA', secretA, 'GET', '/api/ai/agent/list', ''), '',
        );
        assert.equal(listARes.status, 200);
        const listA = JSON.parse(listARes.body);
        assert.deepEqual(listA.map(a => a.name), ['public-agent']);
        assert.equal(listA[0].prompt, undefined);
        assert.equal(listA[0].promptFile, undefined);
        assert.equal(listA[0].ragFilter, undefined);
        assert.equal(listA[0].delegates, undefined);
        assert.ok(!listARes.body.includes('TOP_SECRET_SYSTEM_PROMPT'));
        assert.ok(!listARes.body.includes('hidden-agent'));
        assert.ok(!listARes.body.includes('internal-sub'));

        // 3) keyA 访问 /api/ai/tool/list：仅见白名单 Agent 声明的工具
        const toolsARes = await dispatch(
          app, 'GET', '/api/ai/tool/list',
          createSignedHeaders('keyA', secretA, 'GET', '/api/ai/tool/list', ''), '',
        );
        assert.equal(toolsARes.status, 200);
        assert.deepEqual(JSON.parse(toolsARes.body).map(t => t.name), ['calculator']);

        // 4) keyA 访问 /api/ai/agent/graph 与 /api/ai/agent/config（HMAC 模式）正常返回 200
        const graphARes = await dispatch(
          app, 'GET', '/api/ai/agent/graph',
          createSignedHeaders('keyA', secretA, 'GET', '/api/ai/agent/graph', ''), '',
        );
        assert.equal(graphARes.status, 200);
        const cfgHmacRes = await dispatch(
          app, 'GET', '/api/ai/agent/config',
          createSignedHeaders('keyA', secretA, 'GET', '/api/ai/agent/config', ''), '',
        );
        assert.equal(cfgHmacRes.status, 200);

        // 5) adminKey 可见全量 Agent 列表，同样不暴露敏感 prompt / promptFile / ragFilter
        const listAdminRes = await dispatch(
          app, 'GET', '/api/ai/agent/list',
          createSignedHeaders('adminKey', secretAdmin, 'GET', '/api/ai/agent/list', ''), '',
        );
        assert.equal(listAdminRes.status, 200);
        const listAdmin = JSON.parse(listAdminRes.body);
        assert.deepEqual(listAdmin.map(a => a.name).sort(), ['hidden-agent', 'internal-sub', 'public-agent']);
        assert.ok(!listAdminRes.body.includes('TOP_SECRET_SYSTEM_PROMPT'));
        assert.ok(!listAdminRes.body.includes('/private/path/public.prompt.js'));
      } finally {
        await app.close();
        await rm(fixture, { recursive: true, force: true });
      }
    });
  });
});
