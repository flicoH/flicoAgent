const assert = require('node:assert/strict');
const { createHash, createHmac } = require('node:crypto');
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
  });
});
