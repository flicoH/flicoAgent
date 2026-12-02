const assert = require('node:assert/strict');
const { createHash, createHmac } = require('node:crypto');
const http = require('node:http');
const { IncomingMessage, ServerResponse } = http;
const { mkdtemp, mkdir, rm, writeFile } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { Duplex } = require('node:stream');
const { NestFactory } = require('@nestjs/core');
const { AppModule } = require('../../dist/app.module');
const { AgentScannerService } = require('../../dist/ai/agent/agent-scanner.service');
const { chunkMarkdown, resolveChunker } = require('../../dist/ai/rag/chunker');
const { extractDocumentFrontmatter } = require('../../dist/ai/rag/internal/frontmatter');
const { resolveRagOptions } = require('../../dist/ai/rag/internal/load-rag-config');
const {
  ACL_DENY_ALL,
  buildAclFilter,
  isValidRagFilter,
  matchesRagFilters,
  validateRagFilter,
} = require('../../dist/ai/rag/internal/metadata-filter');
const {
  applyRerank,
  HttpReranker,
  LexicalReranker,
} = require('../../dist/ai/rag/internal/reranker');
const { RetrieverService } = require('../../dist/ai/rag/retriever.service');
const { FileVectorStore } = require('../../dist/ai/store/reference/file-vector.store');
const { MysqlVectorStore } = require('../../dist/ai/store/reference/mysql-vector.store');
const { QdrantVectorStore } = require('../../dist/ai/store/reference/qdrant-vector.store');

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
      resolve({ status: res.statusCode, body: sep === -1 ? raw : raw.slice(sep + 4) });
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

async function withMockFetch(handler, fn) {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    const rawHeaders = init.headers || {};
    const headers = Object.fromEntries(
      Object.entries(rawHeaders).map(([k, v]) => [k.toLowerCase(), String(v)]),
    );
    const body = typeof init.body === 'string' && init.body ? JSON.parse(init.body) : undefined;
    const reply = await handler({
      method: (init.method || 'GET').toUpperCase(),
      url: String(url),
      headers,
      body,
    });
    const status = reply.status ?? 200;
    const payload = reply.body ?? {};
    return {
      ok: status >= 200 && status < 300,
      status,
      json: async () => payload,
      body: { cancel: async () => undefined },
    };
  };
  try {
    return await fn();
  } finally {
    globalThis.fetch = originalFetch;
  }
}

describe('E08: RAG 结构感知切分、Reranker 与元数据 ACL 过滤', () => {
  describe('1. Frontmatter 解析与 Markdown 结构感知切分', () => {
    it('extractDocumentFrontmatter 解析标量、行内列表与多行列表并拦截系统保留键与原型污染', () => {
      const doc = [
        '---',
        'scope: tenant-a',
        'department: finance',
        'priority: 3',
        'public: false',
        'tags: [billing, "refund-policy"]',
        'regions:',
        '  - cn',
        '  - sg',
        'docId: hacked.md',
        '__proto__: polluted',
        'kind: wiki',
        '---',
        '# 退款政策',
        '',
        '支持 30 天内申请退款。',
      ].join('\n');

      const parsed = extractDocumentFrontmatter(doc);
      assert.equal(parsed.hasFrontmatter, true);
      assert.equal(parsed.metadata.scope, 'tenant-a');
      assert.equal(parsed.metadata.department, 'finance');
      assert.equal(parsed.metadata.priority, 3);
      assert.equal(parsed.metadata.public, false);
      assert.deepEqual(parsed.metadata.tags, ['billing', 'refund-policy']);
      assert.deepEqual(parsed.metadata.regions, ['cn', 'sg']);
      assert.equal(parsed.metadata.docId, undefined);
      assert.equal(parsed.metadata.kind, undefined);
      assert.equal(Object.prototype.hasOwnProperty.call(parsed.metadata, '__proto__'), false);
      assert.ok(doc.slice(parsed.bodyOffset).startsWith('# 退款政策'));
    });

    it('chunkMarkdown 按标题层级切分、保护代码块与表格完整，并保持精确 UTF-16 偏移定位', () => {
      const doc = [
        '---',
        'scope: tenant-a',
        '---',
        '# 服务指南',
        '',
        '总览介绍段。',
        '',
        '## 接口示例',
        '',
        '```bash',
        '# 这是代码块里的注释，不应识别为标题',
        'curl -X POST https://api.example.com/refund',
        '```',
        '',
        '## 费率表',
        '',
        '| 渠道 | 费率 |',
        '| --- | --- |',
        '| 支付宝 | 0.6% |',
        '| 微信 | 0.6% |',
      ].join('\n');

      const chunks = chunkMarkdown(doc, { size: 180, overlap: 20 });
      assert.equal(chunks.length, 3);

      // 标题层级栈精确追踪
      assert.deepEqual(chunks[0].meta.headingPath, ['服务指南']);
      assert.equal(chunks[0].meta.sectionLevel, 1);
      assert.deepEqual(chunks[1].meta.headingPath, ['服务指南', '接口示例']);
      assert.equal(chunks[1].meta.heading, '接口示例');
      assert.equal(chunks[1].meta.sectionLevel, 2);
      assert.deepEqual(chunks[2].meta.headingPath, ['服务指南', '费率表']);

      // 代码块与表格未被切断，且不暴露 Frontmatter
      assert.ok(!chunks[0].text.includes('scope: tenant-a'));
      assert.ok(chunks[1].text.includes('# 这是代码块里的注释'));
      assert.ok(chunks[1].text.includes('curl -X POST'));
      assert.ok(chunks[2].text.includes('| 微信 | 0.6% |'));

      // 每个切片的 [start, end) 精确对齐原始全文
      for (const c of chunks) {
        assert.equal(doc.slice(c.meta.start, c.meta.end), c.text);
      }

      // prependHeading=true 时附加标题面包屑
      const withBreadcrumb = chunkMarkdown(doc, { size: 80, overlap: 0, prependHeading: true });
      const codeChunk = withBreadcrumb.find(c => c.text.includes('curl -X POST'));
      assert.ok(codeChunk.text.startsWith('服务指南 > 接口示例\n\n'));

      // resolveChunker 对 .json 自动保持固定窗口切分
      const mdChunker = resolveChunker({ chunk: { strategy: 'markdown', size: 20, overlap: 0 } });
      const jsonChunks = mdChunker.chunk('{"key":"value","nested":[1,2,3,4,5]}', { docId: 'data.json' });
      assert.equal(jsonChunks.length, 2);
      assert.equal(jsonChunks[0].meta.headingPath, undefined);
    });
  });

  describe('2. 元数据与 ACL 过滤器校验与匹配', () => {
    it('validateRagFilter 拒绝原型污染键、非法字段与非法操作符', () => {
      assert.equal(isValidRagFilter({ scope: 'tenant-a', department: ['finance', 'ops'], tags: ['policy'] }), true);
      assert.equal(isValidRagFilter({ metadata: { level: { in: ['public', 'internal'] }, score: { gte: 10 } } }), true);

      assert.throws(() => validateRagFilter('not-an-object'), /plain object/);
      assert.throws(() => validateRagFilter(JSON.parse('{"__proto__":{"x":1}}')), /Invalid filter field/);
      assert.throws(() => validateRagFilter({ unknownField: 'x' }), /Invalid filter field/);
      assert.throws(() => validateRagFilter({ metadata: { a: { regex: '.*' } } }), /Invalid filter operator/);
      assert.throws(() => validateRagFilter({ effectiveAt: 'not-a-date' }), /Invalid filter\.effectiveAt/);
    });

    it('matchesRagFilters 支持多层 AND 交集、时间生效窗口与 buildAclFilter fail-closed', () => {
      const record = {
        docId: 'finance/2026/refund.md',
        meta: {
          scope: 'tenant-a',
          department: 'finance',
          tags: ['billing', 'refund'],
          effectiveFrom: '2026-01-01T00:00:00Z',
          effectiveTo: '2026-12-31T23:59:59Z',
          level: 2,
        },
      };

      assert.equal(matchesRagFilters(record, [
        { scope: 'tenant-a' },
        { docIdPrefix: 'finance/', department: ['finance', 'legal'], tags: ['refund'] },
        { effectiveAt: '2026-06-15T00:00:00Z', metadata: { level: { gte: 1, lte: 3 }, tags: { containsAll: ['billing', 'refund'] } } },
      ]), true);

      // 超过生效期应被排除
      assert.equal(matchesRagFilters(record, { effectiveAt: '2027-01-02T00:00:00Z' }), false);
      // 跨租户交集（即使请求 filter 想看 tenant-a，服务端强制 tenant-b 依然拒绝）
      assert.equal(matchesRagFilters(record, [{ scope: 'tenant-b' }, { scope: 'tenant-a' }]), false);

      // buildAclFilter: enforceScope + publicScopeValue + denyUnscoped
      const acl = { enforceScope: true, scopeField: 'scope', publicScopeValue: 'public', denyUnscoped: true };
      const scopedFilter = buildAclFilter(acl, 'tenant-a');
      assert.equal(matchesRagFilters(record, scopedFilter), true);
      assert.equal(matchesRagFilters({ docId: 'pub.md', meta: { scope: 'public' } }, scopedFilter), true);
      assert.equal(matchesRagFilters({ docId: 'other.md', meta: { scope: 'tenant-b' } }, scopedFilter), false);

      const strictAcl = { enforceScope: true, scopeField: 'scope', denyUnscoped: true };
      assert.equal(buildAclFilter(strictAcl, undefined), ACL_DENY_ALL);
    });
  });

  describe('3. Reranker（Lexical、HTTP 与优雅降级）', () => {
    it('LexicalReranker 结合中英文词法与标题命中提升高相关性文档排位', async () => {
      const reranker = new LexicalReranker();
      const candidates = [
        { id: 'c1', docId: 'general.md', text: '通用办公流程与行政规范简介。', score: 0.92, meta: { heading: '行政规范' } },
        { id: 'c2', docId: 'refund.md', text: '国际订单退款审批需在 15 个工作日内提交发票凭证。', score: 0.80, meta: { headingPath: ['退款政策', '国际订单退款'] } },
      ];
      const ranked = await reranker.rerank('国际订单退款需要多久提交凭证', candidates, { topN: 2 });
      assert.equal(ranked[0].index, 1);
      assert.ok(ranked[0].relevanceScore > ranked[1].relevanceScore);
    });

    it('HttpReranker 兼容标准 /rerank 与 DashScope 响应格式，并支持 minScore 与故障降级', async () => {
      let mode = 'standard';
      let lastAuth = '';
      await withMockFetch(async ({ headers, body }) => {
        lastAuth = headers.authorization || '';
        if (mode === 'error') {
          return { status: 503, body: { error: 'upstream overloaded' } };
        }
        if (mode === 'dashscope') {
          return {
            status: 200,
            body: {
              output: {
                results: [
                  { index: 1, relevance_score: 0.91 },
                  { index: 0, relevance_score: 0.12 },
                ],
              },
            },
          };
        }
        assert.equal(body.model, 'bge-reranker-v2');
        assert.equal(body.documents.length, 2);
        return {
          status: 200,
          body: {
            results: [
              { index: 1, relevance_score: 0.88 },
              { index: 0, relevance_score: 0.20 },
            ],
          },
        };
      }, async () => {
        const candidates = [
          { id: 'c0', docId: 'a.md', text: 'irrelevant doc', score: 0.95 },
          { id: 'c1', docId: 'b.md', text: 'exact target doc', score: 0.70 },
        ];
        const baseOpts = {
          enabled: true,
          provider: 'http',
          url: 'https://rerank.example.test/v1/rerank',
          apiKey: 'rerank-secret-key',
          model: 'bge-reranker-v2',
          minScore: 0.5,
          timeoutMs: 5000,
          fallbackOnError: true,
        };

        // 标准格式 + minScore 过滤掉低分项
        const res1 = await applyRerank('target', candidates, 2, baseOpts);
        assert.equal(lastAuth, 'Bearer rerank-secret-key');
        assert.equal(res1.length, 1);
        assert.equal(res1[0].id, 'c1');
        assert.equal(res1[0].score, 0.88);

        // DashScope 响应格式
        mode = 'dashscope';
        const dashReranker = new HttpReranker(baseOpts);
        const res2 = await dashReranker.rerank('target', candidates, { topN: 2 });
        assert.equal(res2[0].index, 1);
        assert.equal(res2[0].relevanceScore, 0.91);

        // 故障优雅降级 (fallbackOnError: true)
        mode = 'error';
        const degraded = await applyRerank('target', candidates, 2, baseOpts);
        assert.deepEqual(degraded.map(h => h.id), ['c0', 'c1']);

        // 故障严格抛错 (fallbackOnError: false)
        await assert.rejects(
          () => applyRerank('target', candidates, 2, { ...baseOpts, fallbackOnError: false }),
          /status 503/,
        );
      });
    });
  });

  describe('4. File / MySQL / Qdrant 三驱动 Pre-TopK 过滤', () => {
    it('FileVectorStore 与 MysqlVectorStore 在 TopK 截断前执行过滤，不因高分越权切片挤占名额', async () => {
      const dir = await mkdtemp(join(tmpdir(), 'e08-vec-'));
      try {
        const records = [
          { id: 'b-high', docId: 'b.md', root: dir, text: 'tenant B secret', embedding: [1, 0], meta: { scope: 'tenant-b' } },
          { id: 'a-mid', docId: 'a.md', root: dir, text: 'tenant A doc', embedding: [0.8, 0.6], meta: { scope: 'tenant-a' } },
        ];

        // FileVectorStore
        const fileStore = new FileVectorStore(join(dir, 'vec.json'));
        await fileStore.upsert(records);
        const fileHits = await fileStore.query([1, 0], 1, dir, 'rag', { scope: 'tenant-a' });
        assert.equal(fileHits.length, 1);
        assert.equal(fileHits[0].id, 'a-mid');

        // MysqlVectorStore (mock Knex)
        const rows = records.map(r => ({
          chunk_id: r.id,
          doc_id: r.docId,
          content: r.text,
          metadata: JSON.stringify(r.meta),
          embedding: JSON.stringify(r.embedding),
        }));
        const mockKnex = () => ({
          where() { return this; },
          whereRaw() { return this; },
          select() { return this; },
          async orderBy() { return rows; },
        });
        const mysqlStore = new MysqlVectorStore(mockKnex, 'ns');
        const mysqlHits = await mysqlStore.query([1, 0], 1, dir, 'rag', { scope: 'tenant-a' });
        assert.equal(mysqlHits.length, 1);
        assert.equal(mysqlHits[0].id, 'a-mid');
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    });

    it('QdrantVectorStore 下推原生 Filter 并在严格模式 HTTP 400 时平滑回退应用层过滤', async () => {
      const recordedQueries = [];
      let rejectCustomFilter = false;
      const points = [
        { id: 'p-b', score: 0.99, payload: { id: 'b-high', docId: 'b.md', text: 'tenant B', meta: { scope: 'tenant-b', custom: 'x' } } },
        { id: 'p-a', score: 0.82, payload: { id: 'a-mid', docId: 'a.md', text: 'tenant A', meta: { scope: 'tenant-a', custom: 'ok' } } },
      ];

      await withMockFetch(async ({ method, url, body }) => {
        if (method === 'POST' && url.endsWith('/points/query')) {
          recordedQueries.push(body);
          if (rejectCustomFilter && JSON.stringify(body.filter || {}).includes('meta.custom')) {
            return { status: 400, body: { status: { error: 'Index required for meta.custom' } } };
          }
          return { status: 200, body: { result: { points } } };
        }
        return { status: 200, body: { result: { payload_schema: { 'meta.kind': {} } } } };
      }, async () => {
        const store = new QdrantVectorStore('https://qdrant.example.test', 'e08-test', 2);

        // 1) 原生下推 Filter + 精确过滤
        const hits1 = await store.query([1, 0], 1, '/root', 'rag', { scope: 'tenant-a' });
        assert.equal(hits1.length, 1);
        assert.equal(hits1[0].id, 'a-mid');
        assert.ok(JSON.stringify(recordedQueries[0].filter).includes('meta.scope'));

        // 2) 严格模式无自定义字段索引返回 400 时，自动降级查询并精确过滤
        rejectCustomFilter = true;
        const hits2 = await store.query([1, 0], 1, '/root', 'rag', { metadata: { custom: 'ok' } });
        assert.equal(hits2.length, 1);
        assert.equal(hits2[0].id, 'a-mid');
      });
    });
  });

  describe('5. NestJS HTTP、Wiki ACL 透传与 Agent retrieve 端到端集成', () => {
    it('Markdown 切分 + Frontmatter ACL + Lexical Rerank + 防提权 + Wiki 隔离 + Agent 引用全链路通过', async () => {
      const fixture = await mkdtemp(join(tmpdir(), 'e08-e2e-'));
      const docsDir = join(fixture, 'docs');
      await mkdir(docsDir, { recursive: true });

      await writeFile(join(docsDir, 'tenant-a-finance.md'), [
        '---',
        'scope: tenant-a',
        'department: finance',
        'tags: [refund, policy]',
        'effectiveFrom: 2026-01-01T00:00:00Z',
        'effectiveTo: 2026-12-31T23:59:59Z',
        '---',
        '# 财务退款政策',
        '',
        '## 退款时效',
        '',
        '租户A财务部规定：VIP 客户退款需在 7 个工作日内原路退回。',
      ].join('\n'));

      await writeFile(join(docsDir, 'tenant-a-hr.md'), [
        '---',
        'scope: tenant-a',
        'department: hr',
        'tags: [leave]',
        '---',
        '# 休假制度',
        '',
        '租户A人事部规定：员工年假为 15 天。',
      ].join('\n'));

      await writeFile(join(docsDir, 'tenant-b-secret.md'), [
        '---',
        'scope: tenant-b',
        'department: finance',
        'tags: [refund, secret]',
        '---',
        '# 租户B机密退款规则',
        '',
        '租户B专属机密口令：SECRET-TENANT-B-999，退款时效为 1 天。',
      ].join('\n'));

      await writeFile(join(docsDir, 'public-faq.md'), [
        '---',
        'scope: public',
        'department: finance',
        'tags: [faq, refund]',
        '---',
        '# 公共常见问题',
        '',
        '公共说明：所有退款均支持在线查询进度。',
      ].join('\n'));

      const secretAdmin = 'e08-secret-admin';
      const secretFinA = 'e08-secret-fina';
      const secretB = 'e08-secret-b';

      // 故意让所有文档向量一致，从而同时验证 Pre-TopK ACL 与 Lexical Reranker 精排效果
      const uniformEmbedder = {
        async embed(texts) {
          return texts.map(() => [1, 0, 0]);
        },
      };

      const app = await NestFactory.create(AppModule.register({
        ai: {
          store: {
            trace: join(fixture, 'trace'),
            memory: join(fixture, 'memory'),
            vector: { path: join(fixture, 'vector.json'), fixturesPath: docsDir },
          },
          embedding: {
            default: 'mock-embed',
            models: { mock: { use: uniformEmbedder } },
            use: uniformEmbedder,
          },
          rag: {
            mode: 'hybrid',
            topK: 3,
            chunk: {
              strategy: 'markdown',
              size: 400,
              overlap: 40,
            },
            rerank: {
              enabled: true,
              provider: 'lexical',
              candidateTopK: 10,
              fallbackOnError: true,
            },
            acl: {
              enforceScope: true,
              scopeField: 'scope',
              publicScopeValue: 'public',
              denyUnscoped: true,
            },
          },
          access: {
            keys: {
              admin: { secret: secretAdmin, scope: 'tenant-a', ingest: true, ragRead: true, agents: ['fin-agent'] },
              finA: {
                secret: secretFinA,
                scope: 'tenant-a',
                ragRead: true,
                ragFilter: { department: 'finance' },
                agents: ['fin-agent'],
              },
              userB: { secret: secretB, scope: 'tenant-b', ragRead: true, agents: ['fin-agent'] },
            },
          },
          llm: {
            default: 'mock-llm',
            models: {
              'mock-llm': {
                use: {
                  async chat(messages) {
                    const sys = messages[0]?.content || '';
                    // Wiki 编译请求
                    if (sys.includes('durable Markdown knowledge wiki')) {
                      const payload = JSON.parse(messages[1].content);
                      const firstChunk = payload.chunks[0];
                      const slug = firstChunk.docId.replace(/[^a-z0-9]+/gi, '-').replace(/^-|-$/g, '').toLowerCase();
                      return {
                        output: JSON.stringify({
                          sections: [{
                            pageId: slug,
                            title: `Wiki ${slug}`,
                            heading: '核心条款',
                            markdown: `整理自原文：${firstChunk.text.slice(0, 80)}`,
                            chunkIds: [firstChunk.id],
                            links: [],
                          }],
                        }),
                      };
                    }
                    // Agent ReAct 规划：第一轮调用 retrieve，第二轮引用返回的 citation
                    const toolMsg = messages.find(m => m.role === 'tool');
                    if (!toolMsg) {
                      return {
                        output: '',
                        message: {
                          role: 'assistant',
                          content: null,
                          tool_calls: [{
                            id: 'call_rag_1',
                            type: 'function',
                            function: { name: 'retrieve', arguments: JSON.stringify({ query: 'VIP 客户退款时效' }) },
                          }],
                        },
                      };
                    }
                    const retrieved = JSON.parse(toolMsg.content);
                    const hits = (retrieved.output || retrieved).hits;
                    const topHit = hits[0];
                    return {
                      output: `根据知识库：${topHit.text} ${topHit.citation}`,
                      message: { role: 'assistant', content: `根据知识库：${topHit.text} ${topHit.citation}` },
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
        app.get(AgentScannerService).get = name => (name === 'fin-agent'
          ? {
            name: 'fin-agent',
            skills: [],
            tools: ['retrieve'],
            ragFilter: { tags: ['refund'] },
          }
          : undefined);

        const reqAs = (keyId, secret, method, path, bodyObj) => {
          const body = bodyObj !== undefined ? JSON.stringify(bodyObj) : '';
          return dispatch(app, method, path, createSignedHeaders(keyId, secret, method, path, body), body);
        };

        // 1) 重建 Hybrid (RAG + Wiki) 索引
        const rebuildRes = await reqAs('admin', secretAdmin, 'POST', '/api/ai/rag/rebuild');
        assert.equal(rebuildRes.status, 201);
        const rebuildData = JSON.parse(rebuildRes.body).data;
        assert.equal(rebuildData.ingested, 4);
        assert.equal(rebuildData.wiki.pages, 4);

        // 2) finA 预览：只能看到 tenant-a (finance) + public (finance)，绝不能看到 tenant-a-hr 或 tenant-b-secret
        const previewA = await reqAs('finA', secretFinA, 'POST', '/api/ai/rag/preview', {
          query: 'VIP 客户退款时效 7 个工作日',
          topK: 5,
          filter: { effectiveAt: '2026-06-01T00:00:00Z' },
        });
        assert.equal(previewA.status, 201);
        const hitsA = JSON.parse(previewA.body).data.hits;
        assert.ok(hitsA.length >= 2);
        assert.ok(hitsA.every(h => !h.docId.includes('tenant-b') && !h.docId.includes('hr')));
        // Lexical rerank 应将精确匹配 VIP 退款时效的文档排在第一
        assert.ok(hitsA[0].text.includes('7 个工作日'));

        // 3) 防提权：finA 试图通过请求 filter.scope = 'tenant-b' 或 department = 'hr' 越权召回，必须返回空数组
        const escalateRes = await reqAs('finA', secretFinA, 'POST', '/api/ai/rag/preview', {
          query: 'SECRET-TENANT-B-999',
          filter: { scope: 'tenant-b' },
        });
        assert.equal(escalateRes.status, 201);
        assert.deepEqual(JSON.parse(escalateRes.body).data.hits, []);

        const badFilterRes = await reqAs('finA', secretFinA, 'POST', '/api/ai/rag/preview', {
          query: 'refund',
          filter: { badField: 'oops' },
        });
        assert.equal(badFilterRes.status, 400);

        // 4) userB 预览能定位到 tenant-b 切片，但 finA 直接用该 chunkId 查 GET /rag/chunk 必须返回 404
        const previewB = await reqAs('userB', secretB, 'POST', '/api/ai/rag/preview', {
          query: 'SECRET-TENANT-B-999',
          topK: 5,
        });
        const secretChunk = JSON.parse(previewB.body).data.hits.find(h => h.docId === 'tenant-b-secret.md');
        assert.ok(secretChunk);
        const crossChunk = await reqAs('finA', secretFinA, 'GET', `/api/ai/rag/chunk?id=${encodeURIComponent(secretChunk.id)}`);
        assert.equal(crossChunk.status, 404);

        // 5) Wiki 页面列表与详情同样受 ACL 严格隔离
        const wikiPagesFinA = await reqAs('finA', secretFinA, 'GET', '/api/ai/rag/wiki/pages');
        assert.equal(wikiPagesFinA.status, 200);
        const pageIdsA = JSON.parse(wikiPagesFinA.body).data.map(p => p.id);
        assert.ok(pageIdsA.includes('tenant-a-finance-md'));
        assert.ok(pageIdsA.includes('public-faq-md'));
        assert.ok(!pageIdsA.includes('tenant-b-secret-md'));
        assert.ok(!pageIdsA.includes('tenant-a-hr-md'));

        const crossWikiPage = await reqAs('finA', secretFinA, 'GET', '/api/ai/rag/wiki/page?id=tenant-b-secret-md');
        assert.equal(crossWikiPage.status, 404);

        // 6) Agent 运行内置 retrieve 工具：自动继承调用方 scope + access.ragFilter + agent.ragFilter，并完整产出 citations
        const runRes = await reqAs('finA', secretFinA, 'POST', '/api/ai/agent/run', {
          agent: 'fin-agent',
          input: '请问 VIP 退款时效是多久？',
        });
        assert.equal(runRes.status, 201, `Unexpected status ${runRes.status}: ${runRes.body}`);
        const runData = JSON.parse(runRes.body).data;
        assert.ok(runData.output.includes('7 个工作日'));
        assert.ok(!runData.output.includes('SECRET-TENANT-B-999'));
        assert.ok(Array.isArray(runData.citations) && runData.citations.length === 1);

        // 7) GET /api/ai/agent/config 脱敏展示 strategy / rerank / acl
        const time = String(Date.now());
        const legacySign = createHash('md5').update(`klx05hb3n1c9ujp8uhxbs2ikkiowp212_${time}`).digest('hex');
        const cfgRes = await dispatch(app, 'GET', '/api/ai/agent/config', { s_t: time, s_sign: legacySign }, '');
        assert.equal(cfgRes.status, 200);
        const cfg = JSON.parse(cfgRes.body);
        assert.equal(cfg.rag.chunk.strategy, 'markdown');
        assert.deepEqual(cfg.rag.rerank, {
          enabled: true,
          provider: 'lexical',
          candidateTopK: 10,
          fallbackOnError: true,
        });
        assert.deepEqual(cfg.rag.acl, {
          enforceScope: true,
          scopeField: 'scope',
          publicScopeValue: 'public',
          denyUnscoped: true,
        });
      } finally {
        await app.close();
        await rm(fixture, { recursive: true, force: true });
      }
    });

    it('E08 修复回归：父 Agent 委派子 Agent 时一并继承父 Agent 自身的 ragFilter（与调用方过滤条件叠加）', async () => {
      const { LangGraphOrchestratorService } = require('../../dist/ai/runtime/langgraph/langgraph-orchestrator.service');
      const { ThreadService } = require('../../dist/ai/memory/thread.service');
      const { CheckpointService } = require('../../dist/ai/memory/checkpoint.service');
      const { ExecutorService } = require('../../dist/ai/tool/executor.service');
      const { TraceService } = require('../../dist/ai/trace/trace.service');
      const { FileTraceStore } = require('../../dist/ai/store/reference/file-trace.store');

      const fixture = await mkdtemp(join(tmpdir(), 'e08-delegate-rag-filter-'));
      try {
        const capturedFilters = [];
        const retrieveTool = {
          name: 'retrieve',
          description: 'mock retrieve',
          inputSchema: { type: 'object', properties: { query: { type: 'string' } } },
          async execute(_input, ctx) {
            capturedFilters.push({ agent: ctx?.agent, ragFilter: ctx?.ragFilter });
            return { hits: [] };
          },
        };

        const agents = {
          parent: {
            name: 'parent',
            skills: [],
            tools: [],
            delegates: ['child'],
            ragFilter: { tags: ['finance-only'] },
            prompt: 'PARENT',
          },
          child: {
            name: 'child',
            skills: [],
            tools: ['retrieve'],
            ragFilter: { department: 'audit' },
            prompt: 'CHILD',
          },
        };

        const planner = {
          async plan(messages) {
            const sys = messages[0]?.content || '';
            const hasTool = messages.some(m => m.role === 'tool');
            if (sys.includes('PARENT')) {
              if (!hasTool) {
                return {
                  planner: 'langchain',
                  toolCalls: [{ id: 'del-1', name: 'agent-delegate', args: { agent: 'child', input: 'lookup policy' } }],
                };
              }
              return { planner: 'langchain', finalAnswer: 'parent done' };
            }
            if (!hasTool) {
              return {
                planner: 'langchain',
                toolCalls: [{ id: 'ret-1', name: 'retrieve', args: { query: 'policy' } }],
              };
            }
            return { planner: 'langchain', finalAnswer: 'child done' };
          },
        };

        const config = makeMockConfig({ 'agentConfig.threadEnabled': false });
        const orch = new LangGraphOrchestratorService(
          { get: n => agents[n] },
          { get: () => undefined },
          { get: n => (n === 'retrieve' ? retrieveTool : undefined) },
          planner,
          new ExecutorService({ get: () => undefined }, { get: n => (n === 'retrieve' ? retrieveTool : undefined) }),
          new TraceService(new FileTraceStore(join(fixture, 'trace'))),
          new ThreadService(config),
          new CheckpointService({ async load() { return null; }, async save() {} }),
          { check: () => ({ safe: true }) },
          config,
        );

        const res = await orch.run('parent', 'query docs', undefined, undefined, {
          scope: 'tenant-a',
          ragFilter: { tenant: 'acme' },
        });
        assert.equal(res.status, 'succeeded');
        assert.equal(capturedFilters.length, 1);
        assert.equal(capturedFilters[0].agent, 'child');
        // 子 Agent 的有效过滤链必须同时包含：调用方(tenant=acme) + 父 Agent(tags=[finance-only]) + 子 Agent(department=audit)
        assert.deepEqual(capturedFilters[0].ragFilter, [
          { tenant: 'acme' },
          { tags: ['finance-only'] },
          { department: 'audit' },
        ]);
      } finally {
        await rm(fixture, { recursive: true, force: true });
      }
    });
  });

  describe('6. resolveRagOptions 默认配置向后兼容', () => {
    it('未配置 E08 选项时 rerank 与 acl 默认关闭且 chunk 不附加多余字段', () => {
      const opts = resolveRagOptions(makeMockConfig({}));
      assert.equal(opts.rerank.enabled, false);
      assert.equal(opts.acl.enforceScope, false);
      assert.equal(opts.chunk.strategy, undefined);
    });
  });
});
