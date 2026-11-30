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
const { toLangChainMessages } = require('../../dist/ai/runtime/langchain/langchain-planner.service');
const {
  FileLongTermMemoryStore,
  LongTermMemoryService,
  RedisLongTermMemoryStore,
  estimateMessageTokens,
  extractFactsHeuristically,
  normalizeAgentInput,
  validateUserContent,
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

describe('E15 多模态输入与跨会话长期记忆（User Profile）', () => {
  describe('多模态内容校验、文档解析与 LangChain 转换', () => {
    it('校验图片协议并拒绝危险 URL，自动解析 Base64 文本/Markdown/CSV 附件', async () => {
      assert.throws(() => validateUserContent([
        { type: 'image_url', image_url: { url: 'javascript:alert(1)' } },
      ]), /http\(s\):\/\//);

      assert.throws(() => validateUserContent([
        { type: 'image_url', image_url: { url: 'file:///etc/passwd' } },
      ]), /http\(s\):\/\//);

      const mdBase64 = Buffer.from('# Q4 Report\nRevenue grew 35%.', 'utf8').toString('base64');
      const normalized = await normalizeAgentInput({
        text: '请总结这份附件并分析图片',
        attachments: [
          { type: 'image_url', image_url: { url: 'https://example.com/chart.png', detail: 'low' } },
          { type: 'file', file: { filename: 'report.md', mimeType: 'text/markdown', data: mdBase64 } },
        ],
      });

      assert.equal(normalized.isMultimodal, true);
      assert.equal(Array.isArray(normalized.content), true);
      assert.match(normalized.plainText, /Revenue grew 35%/);
      assert.match(normalized.checkpointText, /\[Image: https:\/\/example\.com\/chart\.png\]/);
      assert.match(normalized.checkpointText, /\[File: report\.md\]/);

      // LangChain HumanMessage 多模态转换
      const lcMessages = toLangChainMessages([{ role: 'user', content: normalized.content }]);
      assert.equal(Array.isArray(lcMessages[0].content), true);
      assert.equal(lcMessages[0].content[1].type, 'image_url');
      assert.match(lcMessages[0].content[2].text, /Revenue grew 35%/);

      // Token 估算包含图片低清基线 85 tokens
      const tokens = estimateMessageTokens({ role: 'user', content: normalized.content });
      assert.ok(tokens > 90);
    });

    it('普通 JSON 业务入参保持 100% 向后兼容', async () => {
      const normal = await normalizeAgentInput({ projKey: 'lab', action: 'inspect' });
      assert.equal(normal.isMultimodal, false);
      assert.equal(normal.content, '{"projKey":"lab","action":"inspect"}');
    });
  });

  describe('跨会话长期记忆存储、异步提取、检索注入与隔离管理 API', () => {
    it('启发式提取中英文偏好与约束，支持 File 与 Redis 存储驱动', async () => {
      const facts = extractFactsHeuristically('请记住我叫 Alice。以后请用简洁中文和列表回答，不要使用复杂术语。');
      assert.ok(facts.some(f => f.category === 'fact' && f.content.includes('Alice')));
      assert.ok(facts.some(f => f.category === 'preference' && f.content.includes('简洁中文')));
      assert.ok(facts.some(f => f.category === 'constraint' && f.content.includes('复杂术语')));

      const root = await mkdtemp(join(tmpdir(), 'flico-e15-store-'));
      try {
        const fileStore = new FileLongTermMemoryStore(root);
        await fileStore.save({
          key: 'k1',
          scope: 'tenant-1',
          userId: 'u1',
          facts: [{ id: 'f1', category: 'preference', content: 'prefer JSON', keywords: ['json'], confidence: 0.9, createdAt: 1, updatedAt: 1 }],
          createdAt: 1,
          updatedAt: 1,
        });
        const loaded = await fileStore.load('k1');
        assert.equal(loaded.userId, 'u1');
        assert.equal((await fileStore.list({ scope: 'tenant-1' })).length, 1);

        const kv = new Map();
        const zsets = new Map();
        const fakeRedis = {
          async get(k) { return kv.get(k) ?? null; },
          async set(k, v) { kv.set(k, v); return 'OK'; },
          async del(...keys) { keys.forEach(k => kv.delete(k)); return keys.length; },
          async zadd(k, score, m) {
            const z = zsets.get(k) ?? new Map();
            z.set(m, score);
            zsets.set(k, z);
            return 1;
          },
          async zrevrange(k, s, e) {
            const z = zsets.get(k);
            if (!z) return [];
            return [...z.entries()].sort((a, b) => b[1] - a[1]).map(([m]) => m).slice(s, e + 1);
          },
        };
        const redisStore = new RedisLongTermMemoryStore(fakeRedis);
        await redisStore.save(loaded);
        assert.equal((await redisStore.load('k1')).facts[0].content, 'prefer JSON');
        assert.equal((await redisStore.list({ scope: 'tenant-1' })).length, 1);
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    });

    it('全链路验证多模态 Chat/Agent + 跨线程异步提取长期记忆 + 新线程自动注入 + scope+userId 隔离', async () => {
      const root = await mkdtemp(join(tmpdir(), 'flico-e15-e2e-'));
      let app;
      try {
        const capturedCalls = [];
        const mockProvider = {
          async chat(messages) {
            capturedCalls.push(messages);
            // 长期记忆提取调用
            if (messages[0]?.role === 'system' && String(messages[0].content).includes('durable, reusable user profile')) {
              return {
                output: JSON.stringify({
                  facts: [
                    { category: 'preference', content: '用户偏好返回精简的 Markdown 要点', confidence: 0.92 },
                    { category: 'profile', content: '用户是后端架构师', confidence: 0.88 },
                  ],
                }),
              };
            }
            const lastUser = messages.at(-1);
            const hasImage = Array.isArray(lastUser?.content) && lastUser.content.some(p => p.type === 'image_url');
            const hasMemorySystem = messages.some(m => m.role === 'system' && String(m.content).includes('用户偏好返回精简的 Markdown 要点'));
            return {
              output: `ok|img=${hasImage}|mem=${hasMemorySystem}`,
            };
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
            guardrail: {
              blockedKeywords: ['forbidden-secret-phrase'],
              pii: { enabled: true, types: ['phone'], scopes: ['input'] },
            },
            memory: {
              longTerm: {
                enabled: true,
                mode: 'hybrid',
                asyncExtraction: true,
                topK: 5,
                store: { driver: 'file', path: join(root, 'user-memory') },
              },
            },
            access: {
              keys: {
                aliceKey: { secret: 'alice-sec', scope: 'team-a', userId: 'alice', agents: ['assistant'] },
                bobKey: { secret: 'bob-sec', scope: 'team-a', userId: 'bob', agents: ['assistant'] },
                otherTenantAlice: { secret: 'other-sec', scope: 'team-b', userId: 'alice', agents: ['assistant'] },
                adminKey: { secret: 'admin-sec', scope: 'team-a', admin: true, agents: ['assistant'] },
              },
            },
          },
        }), { logger: false, rawBody: true });
        await app.init();

        app.get(AgentScannerService).agents.set('assistant', { name: 'assistant', skills: [], tools: [] });
        const longTermService = app.get(LongTermMemoryService);

        // 1. 多模态 /api/ai/chat（含图片 + 文本附件，触发护栏检测与 PII 脱敏）
        const chatBody = {
          messages: [{
            role: 'user',
            content: [
              { type: 'text', text: '看下这张图，我的手机号是 13812345678' },
              { type: 'image_url', image_url: { url: 'https://example.com/arch.png' } },
            ],
          }],
        };
        const chatRes = await dispatch(app, 'POST', '/api/ai/chat', signRequest('aliceKey', 'alice-sec', 'POST', '/api/ai/chat', chatBody), chatBody);
        assert.equal(chatRes.status, 201);
        assert.equal(JSON.parse(chatRes.body).output, 'ok|img=true|mem=false');
        const sentChatUser = capturedCalls.at(-1).at(-1).content;
        assert.ok(!sentChatUser[0].text.includes('13812345678')); // 文本中手机号已脱敏
        assert.equal(sentChatUser[1].image_url.url, 'https://example.com/arch.png'); // 图片块保持完整

        // 2. 多模态文件附件中的违禁词会被护栏拦截
        const blockedFileBody = {
          agent: 'assistant',
          input: {
            text: '请读取附件',
            attachments: [{
              type: 'file',
              file: {
                filename: 'note.txt',
                mimeType: 'text/plain',
                data: Buffer.from('this has forbidden-secret-phrase inside', 'utf8').toString('base64'),
              },
            }],
          },
        };
        const blockedRes = await dispatch(app, 'POST', '/api/ai/agent/run', signRequest('aliceKey', 'alice-sec', 'POST', '/api/ai/agent/run', blockedFileBody), blockedFileBody);
        assert.equal(blockedRes.status, 201);
        assert.equal(JSON.parse(blockedRes.body).data.steps[0].type, 'guardrail');

        // 3. Alice 在 thread-1 中对话，触发异步长期记忆提取
        const turn1 = { agent: 'assistant', threadId: 'thread-1', input: '我是后端架构师，以后请用精简 Markdown 要点回答' };
        const res1 = await dispatch(app, 'POST', '/api/ai/agent/run', signRequest('aliceKey', 'alice-sec', 'POST', '/api/ai/agent/run', turn1), turn1);
        assert.equal(res1.status, 201);
        await longTermService.flushPendingExtractions();

        // 4. Alice 开启全新线程 thread-2，自动注入长期记忆！
        const turn2 = { agent: 'assistant', threadId: 'thread-2', input: '帮我规划系统架构' };
        const res2 = await dispatch(app, 'POST', '/api/ai/agent/run', signRequest('aliceKey', 'alice-sec', 'POST', '/api/ai/agent/run', turn2), turn2);
        assert.equal(res2.status, 201);
        assert.equal(JSON.parse(res2.body).data.output, 'ok|img=false|mem=true');

        // 5. Bob（同 scope 不同 userId）与 team-b 的 Alice（不同 scope 同 userId）均隔离，不会读到 team-a Alice 的记忆
        const bobRes = await dispatch(app, 'POST', '/api/ai/agent/run', signRequest('bobKey', 'bob-sec', 'POST', '/api/ai/agent/run', turn2), turn2);
        assert.equal(JSON.parse(bobRes.body).data.output, 'ok|img=false|mem=false');

        const otherAliceRes = await dispatch(app, 'POST', '/api/ai/agent/run', signRequest('otherTenantAlice', 'other-sec', 'POST', '/api/ai/agent/run', turn2), turn2);
        assert.equal(JSON.parse(otherAliceRes.body).data.output, 'ok|img=false|mem=false');

        // 6. Profile 管理 API：Alice 可查自身画像，不能查 Bob（403），admin 可列举全租户画像
        const aliceProfile = await dispatch(app, 'GET', '/api/ai/memory/profile', signRequest('aliceKey', 'alice-sec', 'GET', '/api/ai/memory/profile'));
        assert.equal(aliceProfile.status, 200);
        const facts = JSON.parse(aliceProfile.body).data.facts;
        assert.equal(facts.length, 2);

        const crossUserDenied = await dispatch(app, 'GET', '/api/ai/memory/profile?userId=bob', signRequest('aliceKey', 'alice-sec', 'GET', '/api/ai/memory/profile?userId=bob'));
        assert.equal(crossUserDenied.status, 403);

        const addFactBody = { category: 'goal', content: '今年完成高可用改造', confidence: 0.95 };
        const addFactRes = await dispatch(app, 'POST', '/api/ai/memory/profile/facts', signRequest('aliceKey', 'alice-sec', 'POST', '/api/ai/memory/profile/facts', addFactBody), addFactBody);
        assert.equal(addFactRes.status, 201);
        const addedId = JSON.parse(addFactRes.body).data.id;

        const delFactRes = await dispatch(app, 'DELETE', `/api/ai/memory/profile/facts/${addedId}`, signRequest('aliceKey', 'alice-sec', 'DELETE', `/api/ai/memory/profile/facts/${addedId}`));
        assert.equal(delFactRes.status, 200);

        const listProfilesRes = await dispatch(app, 'GET', '/api/ai/memory/profiles', signRequest('adminKey', 'admin-sec', 'GET', '/api/ai/memory/profiles'));
        assert.equal(listProfilesRes.status, 200);
        assert.ok(JSON.parse(listProfilesRes.body).data.some(p => p.userId === 'alice'));

        // /api/ai/agent/config 脱敏暴露 memory.longTerm
        const st = String(Date.now());
        const legacySign = createHash('md5').update(`klx05hb3n1c9ujp8uhxbs2ikkiowp212_${st}`).digest('hex');
        const cfgRes = await dispatch(app, 'GET', '/api/ai/agent/config', { s_t: st, s_sign: legacySign });
        const cfg = JSON.parse(cfgRes.body);
        assert.equal(cfg.memory.longTerm.enabled, true);
        assert.equal(cfg.memory.longTerm.storeDriver, 'file');
      } finally {
        await app?.close();
        await rm(root, { recursive: true, force: true });
      }
    });
  });
});
