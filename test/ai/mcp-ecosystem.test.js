const assert = require('node:assert/strict');
const { execFile } = require('node:child_process');
const { createHash, createHmac, randomUUID } = require('node:crypto');
const { mkdtemp, readFile, rm, writeFile } = require('node:fs/promises');
const { IncomingMessage, ServerResponse } = require('node:http');
const { tmpdir } = require('node:os');
const { join, resolve } = require('node:path');
const { Duplex, PassThrough } = require('node:stream');
const { setTimeout: delay } = require('node:timers/promises');
const { promisify } = require('node:util');
const { NestFactory } = require('@nestjs/core');

const { AppModule } = require('../../dist/app.module');
const {
  ConfigService,
  McpClient,
  McpLoader,
  McpServerService,
  McpStdioServer,
  loadMcpServerConfig,
  normalizeMcpReconnectConfig,
} = require('../../dist/nest-public');
const { AgentScannerService } = require('../../dist/ai/agent/agent-scanner.service');
const { SkillScannerService } = require('../../dist/ai/skill/skill-scanner.service');
const { ExecutorService } = require('../../dist/ai/tool/executor.service');
const { ToolRegistryService } = require('../../dist/ai/tool/tool-registry.service');
const { agentRequestSignature } = require('../../dist/ai/access/request-signature');

const execFileAsync = promisify(execFile);

function dispatch(app, method, url, headers = {}, body = '') {
  return new Promise((resolvePromise, rejectPromise) => {
    const rawBody = typeof body === 'string' ? body : JSON.stringify(body);
    let raw = '';
    const socket = new Duplex({
      read() {},
      write(chunk, _encoding, callback) {
        raw += chunk.toString();
        callback();
      },
    });
    const req = new IncomingMessage(socket);
    const normalizedHeaders = {};
    for (const [k, v] of Object.entries(headers)) {
      normalizedHeaders[k.toLowerCase()] = v;
    }
    if (rawBody) {
      normalizedHeaders['content-type'] = normalizedHeaders['content-type'] || 'application/json';
      normalizedHeaders['content-length'] = String(Buffer.byteLength(rawBody));
    }
    Object.assign(req, {
      method: method.toUpperCase(),
      url,
      httpVersion: '1.1',
      headers: normalizedHeaders,
    });
    req.complete = true;

    const res = new ServerResponse(req);
    res.assignSocket(socket);
    res.on('error', rejectPromise);
    res.on('finish', () => {
      const splitIdx = raw.indexOf('\r\n\r\n');
      const headerBlock = splitIdx >= 0 ? raw.slice(0, splitIdx) : '';
      const responseBody = splitIdx >= 0 ? raw.slice(splitIdx + 4) : raw;
      const resHeaders = new Headers();
      for (const line of headerBlock.split('\r\n').slice(1)) {
        const colon = line.indexOf(':');
        if (colon > 0) {
          resHeaders.append(line.slice(0, colon).trim(), line.slice(colon + 1).trim());
        }
      }
      resolvePromise({
        status: res.statusCode,
        headers: resHeaders,
        body: responseBody,
      });
    });

    app.getHttpAdapter().getInstance()(req, res);
    if (rawBody) req.push(rawBody);
    req.push(null);
  });
}

function signHeaders(keyId, secret, method, path, body = '') {
  const rawBody = typeof body === 'string' ? body : JSON.stringify(body);
  const timestamp = String(Date.now());
  const nonce = randomUUID();
  const sig = agentRequestSignature(secret, keyId, method, path, timestamp, nonce, rawBody).toString('hex');
  return {
    'x-agent-key-id': keyId,
    'x-agent-nonce': nonce,
    s_t: timestamp,
    s_sign: sig,
  };
}

function fullMockStdioScript(stateFile) {
  return `
    const fs = require('node:fs');
    const readline = require('node:readline');
    const stateFile = ${JSON.stringify(stateFile || '')};
    let bootCount = 1;
    if (stateFile) {
      try {
        const prev = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
        bootCount = (prev.bootCount || 0) + 1;
      } catch {}
      fs.writeFileSync(stateFile, JSON.stringify({ bootCount, pid: process.pid }), 'utf8');
    }

    const rl = readline.createInterface({ input: process.stdin });
    rl.on('line', (line) => {
      if (!line.trim()) return;
      const msg = JSON.parse(line);
      const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');

      if (msg.method === 'initialize') {
        send({
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            protocolVersion: '2025-03-26',
            capabilities: { tools: {}, resources: { subscribe: false }, prompts: {} },
            serverInfo: { name: 'mock-full-mcp', version: '2.0.0' },
            instructions: 'Mock full MCP server for E12'
          }
        });
      } else if (msg.method === 'notifications/initialized') {
        send({ jsonrpc: '2.0', method: 'notifications/resources/list_changed', params: { bootCount } });
      } else if (msg.method === 'ping') {
        send({ jsonrpc: '2.0', id: msg.id, result: { pong: true, pid: process.pid, bootCount } });
      } else if (msg.method === 'tools/list') {
        if (!msg.params?.cursor) {
          send({
            jsonrpc: '2.0',
            id: msg.id,
            result: {
              tools: [
                { name: 'echo_pid', description: 'Return current pid and input', inputSchema: { type: 'object' } }
              ],
              nextCursor: 'page-2'
            }
          });
        } else {
          send({
            jsonrpc: '2.0',
            id: msg.id,
            result: {
              tools: [
                { name: 'crash_now', description: 'Simulate server crash', inputSchema: { type: 'object' } }
              ]
            }
          });
        }
      } else if (msg.method === 'tools/call') {
        if (msg.params.name === 'crash_now') {
          process.exit(1);
        }
        send({
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            pid: process.pid,
            bootCount,
            echo: msg.params.arguments?.text ?? ''
          }
        });
      } else if (msg.method === 'resources/list') {
        if (!msg.params?.cursor) {
          send({
            jsonrpc: '2.0',
            id: msg.id,
            result: {
              resources: [
                { uri: 'memo://alpha', name: 'Alpha Memo', mimeType: 'text/plain' }
              ],
              nextCursor: 'r2'
            }
          });
        } else {
          send({
            jsonrpc: '2.0',
            id: msg.id,
            result: {
              resources: [
                { uri: 'memo://beta', name: 'Beta Memo', mimeType: 'application/json' }
              ]
            }
          });
        }
      } else if (msg.method === 'resources/templates/list') {
        send({
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            resourceTemplates: [
              { uriTemplate: 'memo://{id}', name: 'Memo by ID', mimeType: 'text/plain' }
            ]
          }
        });
      } else if (msg.method === 'resources/read') {
        send({
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            contents: [
              { uri: msg.params.uri, mimeType: 'text/plain', text: 'content-of-' + msg.params.uri + '-boot-' + bootCount }
            ]
          }
        });
      } else if (msg.method === 'prompts/list') {
        send({
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            prompts: [
              {
                name: 'summarize',
                description: 'Summarize a topic',
                arguments: [{ name: 'topic', required: true }]
              }
            ]
          }
        });
      } else if (msg.method === 'prompts/get') {
        send({
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            description: 'Summarize prompt',
            messages: [
              { role: 'user', content: { type: 'text', text: 'Please summarize: ' + (msg.params.arguments?.topic || 'none') } }
            ]
          }
        });
      }
    });
  `;
}

describe('E12: 完整 MCP 协议（Resources/Prompts/重连）与反向 MCP Server', () => {
  describe('1. 配置解析与重连策略归一化', () => {
    it('正确归一化 reconnect 布尔值、参数边界与反向 MCP Server 默认值', () => {
      const disabled = normalizeMcpReconnectConfig(false);
      assert.equal(disabled.enabled, false);
      assert.equal(disabled.maxRetries, 0);
      assert.equal(disabled.autoReconnectOnExit, false);

      const defaults = normalizeMcpReconnectConfig(undefined);
      assert.equal(defaults.enabled, true);
      assert.equal(defaults.maxRetries, 3);
      assert.equal(defaults.initialDelayMs, 500);

      const custom = normalizeMcpReconnectConfig({
        maxRetries: 5,
        initialDelayMs: 50,
        maxDelayMs: 30, // 自动 clamp >= initialDelayMs
        backoffFactor: 1.5,
        healthCheckIntervalMs: 1000,
      });
      assert.equal(custom.maxRetries, 5);
      assert.equal(custom.initialDelayMs, 50);
      assert.equal(custom.maxDelayMs, 50);
      assert.equal(custom.backoffFactor, 1.5);
      assert.equal(custom.healthCheckIntervalMs, 1000);

      const serverDefaults = loadMcpServerConfig({ get: () => undefined });
      assert.equal(serverDefaults.enabled, false);
      assert.equal(serverDefaults.exposeSkills, true);
      assert.equal(serverDefaults.exposeAgents, true);
      assert.equal(serverDefaults.exposeTools, false);
      assert.deepEqual(serverDefaults.toolPrefix, { skill: 'skill_', agent: 'agent_', tool: 'tool_' });
    });
  });

  describe('2. McpClient 完整协议与子进程崩溃自动拉起', () => {
    let tempDir;

    beforeEach(async () => {
      tempDir = await mkdtemp(join(tmpdir(), 'flico-e12-mcp-'));
    });

    afterEach(async () => {
      await rm(tempDir, { recursive: true, force: true });
    });

    it('支持分页 tools/resources/templates/prompts、ping、通知订阅，以及崩溃后自动拉起与透明恢复', async () => {
      const stateFile = join(tempDir, 'state.json');
      const notifications = [];
      let reconnectEvents = 0;

      const client = new McpClient({
        name: 'full-stdio',
        command: process.execPath,
        args: ['-e', fullMockStdioScript(stateFile)],
        timeoutMs: 5000,
        reconnect: {
          enabled: true,
          maxRetries: 3,
          initialDelayMs: 40,
          maxDelayMs: 200,
          backoffFactor: 2,
          autoReconnectOnExit: true,
        },
      });

      const unsubNotify = client.onNotification((method, params) => {
        notifications.push({ method, params });
      });
      const unsubReconnect = client.onReconnect(() => {
        reconnectEvents += 1;
      });

      try {
        await client.connect();
        const status1 = client.getStatus();
        assert.equal(status1.status, 'connected');
        assert.equal(status1.transport, 'stdio');
        assert.equal(status1.serverInfo.name, 'mock-full-mcp');
        assert.equal(client.getInstructions(), 'Mock full MCP server for E12');
        assert.ok(status1.pid);

        // 分页 tools/list
        const tools = await client.listTools();
        assert.deepEqual(tools.map(t => t.name), ['echo_pid', 'crash_now']);

        // 分页 resources/list + templates + read
        const resources = await client.listResources();
        assert.deepEqual(resources.map(r => r.uri), ['memo://alpha', 'memo://beta']);

        const templates = await client.listResourceTemplates();
        assert.equal(templates.length, 1);
        assert.equal(templates[0].uriTemplate, 'memo://{id}');

        const readRes = await client.readResource('memo://alpha');
        assert.equal(readRes.contents[0].text, 'content-of-memo://alpha-boot-1');

        // prompts/list + prompts/get
        const prompts = await client.listPrompts();
        assert.equal(prompts[0].name, 'summarize');
        const rendered = await client.getPrompt('summarize', { topic: 'MCP E12' });
        assert.equal(rendered.messages[0].content.text, 'Please summarize: MCP E12');

        // ping
        const pingRes = await client.ping();
        assert.equal(pingRes.pong, true);
        const firstPid = pingRes.pid;

        // 验证收到了服务端主动推送的通知
        assert.ok(notifications.some(n => n.method === 'notifications/resources/list_changed'));

        // 触发子进程崩溃：在途调用安全报错，绝不盲目重放副作用
        await assert.rejects(
          () => client.callTool('crash_now', {}),
          /process exited/,
        );

        // 等待后台自动拉起完成
        let recovered = false;
        for (let i = 0; i < 40; i++) {
          if (client.getStatus().status === 'connected' && client.getStatus().totalReconnects >= 1) {
            recovered = true;
            break;
          }
          await delay(30);
        }
        assert.equal(recovered, true, 'Expected stdio client to auto-reconnect after crash');
        assert.ok(reconnectEvents >= 1);

        // 后续请求在新进程上无缝成功
        const afterCrash = await client.callTool('echo_pid', { text: 'alive' });
        assert.notEqual(afterCrash.pid, firstPid);
        assert.equal(afterCrash.bootCount, 2);
        assert.equal(afterCrash.echo, 'alive');

        const readAfter = await client.readResource('memo://beta');
        assert.equal(readAfter.contents[0].text, 'content-of-memo://beta-boot-2');
      } finally {
        unsubNotify();
        unsubReconnect();
        await client.close();
        assert.equal(client.getStatus().status, 'closed');
      }
    });

    it('reconnect=false 时子进程崩溃不自动拉起，后续调用返回断连错误', async () => {
      const stateFile = join(tempDir, 'state-no-reconnect.json');
      const client = new McpClient({
        name: 'no-reconnect',
        command: process.execPath,
        args: ['-e', fullMockStdioScript(stateFile)],
        timeoutMs: 3000,
        reconnect: false,
      });

      try {
        await client.connect();
        await assert.rejects(() => client.callTool('crash_now', {}), /process exited/);
        await delay(80);
        assert.equal(client.getStatus().status, 'disconnected');
        assert.equal(client.getStatus().totalReconnects, 0);
        await assert.rejects(() => client.callTool('echo_pid', {}), /not running|closed/);
        const state = JSON.parse(await readFile(stateFile, 'utf8'));
        assert.equal(state.bootCount, 1);
      } finally {
        await client.close();
      }
    });

    it('E12 修复回归：重连握手连续失败时严格按 maxRetries 重试并恢复，且产生 0 次 unhandledRejection', async () => {
      const unhandled = [];
      const onUnhandled = (reason) => { unhandled.push(reason); };
      process.on('unhandledRejection', onUnhandled);

      // 编写一个按启动次数决定行为的 stdio MCP 脚本：第 1 次正常握手并支持 crash，第 2/3 次握手报错，第 4 次握手恢复
      const flakyScript = (stateFile, failBoots) => `
const fs = require('node:fs');
const readline = require('node:readline');
const stateFile = ${JSON.stringify(stateFile)};
const failBoots = new Set(${JSON.stringify(failBoots)});
let state = { bootCount: 0 };
try { state = JSON.parse(fs.readFileSync(stateFile, 'utf8')); } catch {}
state.bootCount += 1;
fs.writeFileSync(stateFile, JSON.stringify(state));

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
function send(obj) { process.stdout.write(JSON.stringify(obj) + '\\n'); }
rl.on('line', (line) => {
  if (!line.trim()) return;
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  if (msg.id === undefined) return;
  if (msg.method === 'initialize') {
    if (failBoots.has(state.bootCount)) {
      send({ jsonrpc: '2.0', id: msg.id, error: { code: -32000, message: 'handshake rejected on boot ' + state.bootCount } });
      setTimeout(() => process.exit(1), 5);
      return;
    }
    return send({
      jsonrpc: '2.0',
      id: msg.id,
      result: { protocolVersion: '2025-03-26', capabilities: { tools: {} }, serverInfo: { name: 'flaky', version: '1.0' } },
    });
  }
  if (msg.method === 'tools/call' && msg.params?.name === 'crash_now') {
    process.exit(1);
    return;
  }
  if (msg.method === 'ping') {
    return send({ jsonrpc: '2.0', id: msg.id, result: { boot: state.bootCount } });
  }
  send({ jsonrpc: '2.0', id: msg.id, result: {} });
});
`;

      try {
        // 场景 A：maxRetries=3，第 1 次重连（boot 2）和第 2 次重连（boot 3）握手失败，第 3 次（boot 4）恢复成功
        const stateRecover = join(tempDir, 'state-flaky-recover.json');
        const clientA = new McpClient({
          name: 'flaky-recover',
          command: process.execPath,
          args: ['-e', flakyScript(stateRecover, [2, 3])],
          timeoutMs: 2000,
          reconnect: {
            enabled: true,
            maxRetries: 3,
            initialDelayMs: 20,
            maxDelayMs: 40,
            backoffFactor: 1.5,
            autoReconnectOnExit: true,
          },
        });
        try {
          await clientA.connect();
          await assert.rejects(() => clientA.callTool('crash_now', {}), /process exited/);

          for (let i = 0; i < 80; i++) {
            if (clientA.getStatus().status === 'connected' && clientA.getStatus().totalReconnects >= 1) break;
            await delay(25);
          }
          const statusA = clientA.getStatus();
          assert.equal(statusA.status, 'connected');
          assert.equal(statusA.totalReconnects, 1);
          assert.equal(statusA.reconnectAttempts, 0);
          const pingRes = await clientA.ping();
          assert.equal(pingRes.boot, 4);
        } finally {
          await clientA.close();
        }

        // 场景 B：maxRetries=3 且 3 次重连全部握手失败 -> 精确尝试 3 次后停止在 disconnected
        const stateExhaust = join(tempDir, 'state-flaky-exhaust.json');
        const clientB = new McpClient({
          name: 'flaky-exhaust',
          command: process.execPath,
          args: ['-e', flakyScript(stateExhaust, [2, 3, 4, 5])],
          timeoutMs: 2000,
          reconnect: {
            enabled: true,
            maxRetries: 3,
            initialDelayMs: 20,
            maxDelayMs: 30,
            backoffFactor: 1.2,
            autoReconnectOnExit: true,
          },
        });
        try {
          await clientB.connect();
          await assert.rejects(() => clientB.callTool('crash_now', {}), /process exited/);

          for (let i = 0; i < 80; i++) {
            const st = clientB.getStatus();
            if (st.status === 'disconnected' && st.reconnectAttempts === 3) break;
            await delay(25);
          }
          await delay(60);
          const statusB = clientB.getStatus();
          assert.equal(statusB.status, 'disconnected');
          assert.equal(statusB.reconnectAttempts, 3);
          const finalState = JSON.parse(await readFile(stateExhaust, 'utf8'));
          assert.equal(finalState.bootCount, 4); // 初次 1 次 + 恰好 3 次重连
        } finally {
          await clientB.close();
        }

        assert.equal(unhandled.length, 0, `Expected 0 unhandledRejection, got ${unhandled.length}: ${unhandled[0]}`);
      } finally {
        process.off('unhandledRejection', onUnhandled);
      }
    });

    it('E02 修复回归：McpClient.close() 等待子进程优雅退出，忽略 SIGTERM 时超时升级 SIGKILL', async () => {
      const isPidAlive = (pid) => {
        try {
          process.kill(pid, 0);
          return true;
        } catch {
          return false;
        }
      };

      // 1) 优雅退出：收到 SIGTERM 后延迟 120ms 才退出，close() 必须等到子进程真正退出后才返回
      const gracefulScript = `
const readline = require('node:readline');
process.on('SIGTERM', () => { setTimeout(() => process.exit(0), 120); });
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.id === undefined) return;
  if (msg.method === 'initialize') {
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0', id: msg.id,
      result: { protocolVersion: '2025-03-26', capabilities: {}, serverInfo: { name: 'graceful', version: '1.0' } },
    }) + '\\n');
  }
});
`;
      const gracefulClient = new McpClient({
        name: 'graceful-shutdown',
        command: process.execPath,
        args: ['-e', gracefulScript],
        timeoutMs: 2000,
        shutdownTimeoutMs: 1000,
        reconnect: false,
      });
      await gracefulClient.connect();
      const gracefulPid = gracefulClient.getStatus().pid;
      assert.ok(gracefulPid && isPidAlive(gracefulPid));
      const t0 = Date.now();
      await gracefulClient.close();
      assert.ok(Date.now() - t0 >= 90, 'close() should wait for child process exit rather than returning immediately');
      assert.equal(isPidAlive(gracefulPid), false, 'graceful child process must have exited before close() resolves');

      // 2) 顽固子进程：忽略 SIGTERM，超过 shutdownTimeoutMs 后自动升级 SIGKILL 清理
      const stubbornScript = `
const readline = require('node:readline');
process.on('SIGTERM', () => { /* ignore SIGTERM intentionally */ });
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.id === undefined) return;
  if (msg.method === 'initialize') {
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0', id: msg.id,
      result: { protocolVersion: '2025-03-26', capabilities: {}, serverInfo: { name: 'stubborn', version: '1.0' } },
    }) + '\\n');
  }
});
setInterval(() => {}, 10000);
`;
      const stubbornClient = new McpClient({
        name: 'stubborn-shutdown',
        command: process.execPath,
        args: ['-e', stubbornScript],
        timeoutMs: 2000,
        shutdownTimeoutMs: 150,
        reconnect: false,
      });
      await stubbornClient.connect();
      const stubbornPid = stubbornClient.getStatus().pid;
      assert.ok(stubbornPid && isPidAlive(stubbornPid));
      await stubbornClient.close();
      assert.equal(isPidAlive(stubbornPid), false, 'stubborn child process must be killed via SIGKILL');
    });
  });

  describe('3. McpClient Streamable HTTP 404 会话过期自动重建', () => {
    let originalFetch;

    beforeEach(() => {
      originalFetch = global.fetch;
    });

    afterEach(() => {
      global.fetch = originalFetch;
    });

    it('遇到 404 会话失效时自动清空旧 session、重新握手并重试当前请求', async () => {
      let sessionCounter = 0;
      let activeSession = null;
      let expiredOnce = false;

      global.fetch = async (_url, options) => {
        const msg = JSON.parse(options.body);
        const sentSession = options.headers['mcp-session-id'];

        if (msg.method === 'initialize') {
          sessionCounter += 1;
          activeSession = `sess-${sessionCounter}`;
          return {
            ok: true,
            status: 200,
            headers: new Headers({ 'Content-Type': 'application/json', 'mcp-session-id': activeSession }),
            text: async () => JSON.stringify({
              jsonrpc: '2.0',
              id: msg.id,
              result: { protocolVersion: '2025-03-26', capabilities: { resources: {}, prompts: {} } },
            }),
          };
        }

        if (msg.method === 'notifications/initialized') {
          return { ok: true, status: 202, headers: new Headers(), text: async () => '' };
        }

        if (!expiredOnce && sentSession === 'sess-1') {
          expiredOnce = true;
          return {
            ok: false,
            status: 404,
            statusText: 'Not Found',
            headers: new Headers(),
            text: async () => 'Session expired',
          };
        }

        assert.equal(sentSession, 'sess-2');
        return {
          ok: true,
          status: 200,
          headers: new Headers({ 'Content-Type': 'application/json', 'mcp-session-id': activeSession }),
          text: async () => JSON.stringify({
            jsonrpc: '2.0',
            id: msg.id,
            result: { contents: [{ uri: msg.params.uri, text: 'recovered-over-http' }] },
          }),
        };
      };

      const client = new McpClient({
        name: 'http-recover',
        url: 'http://127.0.0.1:9999/api/ai/mcp',
        timeoutMs: 3000,
      });

      await client.connect();
      assert.equal(client.getStatus().sessionId, 'sess-1');

      const res = await client.readResource('flico://agents');
      assert.equal(res.contents[0].text, 'recovered-over-http');
      assert.equal(client.getStatus().sessionId, 'sess-2');
      assert.equal(client.getStatus().totalReconnects, 1);

      await client.close();
    });
  });

  describe('4. McpLoader 可选降级与内置 mcp-resource / mcp-prompt 工具', () => {
    it('optional=true 失败不中断启动；Agent 可通过 mcp-resource 与 mcp-prompt 消费外部 MCP 能力', async () => {
      const mockConfig = {
        get: (key) => {
          if (key === 'ai') {
            return {
              mcp: {
                enabled: true,
                servers: [
                  { name: 'broken-optional', command: 'nonexistent-binary-e12-xyz', optional: true, timeoutMs: 1000 },
                  { name: 'good-srv', command: process.execPath, args: ['-e', fullMockStdioScript('')], timeoutMs: 5000 },
                ],
              },
            };
          }
          return undefined;
        },
      };

      const loader = new McpLoader(mockConfig);
      try {
        const tools = await loader.load();
        assert.equal(tools.length, 2);

        const servers = loader.listServers();
        assert.equal(servers.length, 2);
        assert.equal(servers.find(s => s.name === 'broken-optional').status, 'disconnected');
        assert.equal(servers.find(s => s.name === 'good-srv').status, 'connected');
        assert.equal(servers.find(s => s.name === 'good-srv').toolsCount, 2);

        const moduleRef = {
          get: (token) => {
            if (token === McpLoader) return loader;
            if (token === ConfigService) return mockConfig;
            return undefined;
          },
        };
        const toolRegistry = new ToolRegistryService(moduleRef);
        toolRegistry.onModuleInit();

        assert.ok(toolRegistry.get('mcp-resource'));
        assert.ok(toolRegistry.get('mcp-prompt'));

        const executor = new ExecutorService({ get: () => undefined }, toolRegistry);

        const listRes = await executor.execute('mcp-resource', { action: 'list', server: 'good-srv' }, {});
        assert.equal(listRes.type, 'tool');
        assert.equal(listRes.output.resources.length, 2);
        assert.equal(listRes.output.templates.length, 1);

        const readRes = await executor.execute('mcp-resource', { action: 'read', server: 'good-srv', uri: 'memo://alpha' }, {});
        assert.equal(readRes.type, 'tool');
        assert.match(readRes.output.contents[0].text, /content-of-memo:\/\/alpha/);

        const listPrompts = await executor.execute('mcp-prompt', { action: 'list', server: 'good-srv' }, {});
        assert.equal(listPrompts.type, 'tool');
        assert.equal(listPrompts.output.prompts[0].prompt.name, 'summarize');

        const getPrompt = await executor.execute(
          'mcp-prompt',
          { action: 'get', server: 'good-srv', name: 'summarize', arguments: { topic: 'NestJS' } },
          {},
        );
        assert.equal(getPrompt.type, 'tool');
        assert.equal(getPrompt.output.messages[0].content.text, 'Please summarize: NestJS');
      } finally {
        await loader.closeAll();
      }
    });
  });

  describe('5. 反向 MCP Server（McpServerService + McpStdioServer 权限/安全闭环）', () => {
    it('按权限隔离暴露 Skill/Agent/Resources/Prompts，过滤 delegationOnly/approval/mcp 工具，并支持 Stdio 帧收发', async () => {
      const configService = {
        get: (key) => {
          if (key === 'ai') {
            return {
              mcp: {
                server: {
                  enabled: true,
                  name: 'unit-mcp-srv',
                  version: '1.2.3',
                  exposeSkills: true,
                  exposeAgents: true,
                  exposeTools: ['calculator', 'ext_mcp_tool'],
                  customResources: [
                    { uri: 'custom://about', name: 'About', mimeType: 'text/plain', text: 'flico-e12-custom' },
                  ],
                  customPrompts: [
                    {
                      name: 'review_code',
                      description: 'Review snippet',
                      arguments: [{ name: 'lang', required: true }],
                      template: 'Review this {{lang}} code carefully.',
                    },
                  ],
                },
              },
            };
          }
          return undefined;
        },
      };

      const safeSkill = {
        name: 'greet',
        description: 'Greet user',
        inputSchema: { type: 'object', properties: { name: { type: 'string' } }, required: ['name'] },
        execute: async ({ name }) => ({ greeting: `Hi ${name}` }),
      };
      const approvalSkill = {
        name: 'danger',
        description: 'Requires approval',
        approval: 'required',
        inputSchema: { type: 'object' },
        execute: async () => ({ wiped: true }),
      };

      const skills = {
        list: () => [safeSkill, approvalSkill],
        get: (n) => (n === 'greet' ? safeSkill : n === 'danger' ? approvalSkill : undefined),
        toToolsPayload: () => [],
      };
      const agents = {
        list: () => [
          { name: 'helper', skills: ['greet'], tools: [], prompt: 'You are helper.' },
          { name: 'sub-only', skills: [], tools: [], delegationOnly: true, prompt: 'Internal only.' },
        ],
        get: (n) => agents.list().find(a => a.name === n),
      };
      const toolRegistry = {
        list: () => [
          { name: 'calculator', description: 'Math', source: 'builtin', inputSchema: { type: 'object' }, execute: async () => 42 },
          { name: 'ext_mcp_tool', description: 'External MCP', source: 'mcp', inputSchema: { type: 'object' }, execute: async () => 'loop' },
        ],
        get: (n) => toolRegistry.list().find(t => t.name === n),
      };
      const executor = new ExecutorService(skills, toolRegistry);
      const orchestrator = {
        run: async (agentName, input, _emit, threadId, access) => ({
          runId: 'run-100',
          status: 'succeeded',
          output: `agent:${agentName}:${String(input)}:${access?.scope || 'none'}`,
          threadId: threadId || 'th-1',
          steps: [],
        }),
      };
      const trace = {
        load: async (id) => (id === 'run-100'
          ? { runId: 'run-100', agent: 'helper', scope: 'tenant-a', input: 'hi', output: 'ok', steps: [], threadId: 'th-1', createdAt: '', updatedAt: '' }
          : null),
      };

      const serverService = new McpServerService(configService, skills, agents, toolRegistry, executor, orchestrator, undefined, trace);

      // Stdio 适配器测试（含非法 JSON -> -32700、批量请求、纯通知无回包）
      const input = new PassThrough();
      const output = new PassThrough();
      const lines = [];
      output.on('data', (chunk) => {
        for (const line of chunk.toString().split('\n')) {
          if (line.trim()) lines.push(JSON.parse(line));
        }
      });

      const stdio = new McpStdioServer(serverService, {
        input,
        output,
        access: { scope: 'tenant-a', agents: ['helper'], skills: ['greet'] },
      });
      stdio.start();

      input.write('not-json\n');
      input.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized', params: {} }) + '\n');
      input.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26' } }) + '\n');
      input.write(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }) + '\n');
      input.write(JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'skill_greet', arguments: { name: 'Flico' } } }) + '\n');
      input.write(JSON.stringify({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'agent_helper', arguments: { input: 'hello', threadId: 't1' } } }) + '\n');
      input.write(JSON.stringify({ jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'skill_danger', arguments: {} } }) + '\n');
      input.write(JSON.stringify({ jsonrpc: '2.0', id: 6, method: 'resources/read', params: { uri: 'flico://trace/run-100' } }) + '\n');
      input.write(JSON.stringify({ jsonrpc: '2.0', id: 7, method: 'resources/read', params: { uri: 'custom://about' } }) + '\n');
      input.write(JSON.stringify({ jsonrpc: '2.0', id: 8, method: 'prompts/get', params: { name: 'review_code', arguments: { lang: 'TypeScript' } } }) + '\n');

      await delay(80);
      stdio.stop();

      assert.equal(lines.find(m => m.error?.code === -32700)?.error?.code, -32700);
      assert.equal(lines.find(m => m.id === 1).result.serverInfo.name, 'unit-mcp-srv');

      const toolNames = lines.find(m => m.id === 2).result.tools.map(t => t.name);
      assert.deepEqual(toolNames, ['skill_greet', 'agent_helper', 'tool_calculator']);
      assert.ok(!toolNames.includes('skill_danger'), 'approval-required skill must be excluded');
      assert.ok(!toolNames.includes('agent_sub-only'), 'delegationOnly agent must be excluded');
      assert.ok(!toolNames.includes('tool_ext_mcp_tool'), 'mcp-sourced tool must never be re-exposed');

      const skillCall = lines.find(m => m.id === 3).result;
      assert.deepEqual(skillCall.structuredContent, { greeting: 'Hi Flico' });

      const agentCall = lines.find(m => m.id === 4).result;
      assert.equal(agentCall.structuredContent.output, 'agent:helper:hello:tenant-a');

      assert.equal(lines.find(m => m.id === 5).error.code, -32602);
      assert.equal(JSON.parse(lines.find(m => m.id === 6).result.contents[0].text).runId, 'run-100');
      assert.equal(lines.find(m => m.id === 7).result.contents[0].text, 'flico-e12-custom');
      assert.equal(lines.find(m => m.id === 8).result.messages[0].content.text, 'Review this TypeScript code carefully.');

      // 跨租户读取 trace 被拒绝 (-32002)
      const crossTenant = await serverService.handleMessage(
        { jsonrpc: '2.0', id: 9, method: 'resources/read', params: { uri: 'flico://trace/run-100' } },
        { scope: 'tenant-b', agents: ['helper'] },
      );
      assert.equal(crossTenant.error.code, -32002);
    });
  });

  describe('6. NestJS HTTP 端到端：Streamable HTTP 反向 Server、客户端运维 API 与鉴权隔离', () => {
    let originalFetch;

    beforeEach(() => {
      originalFetch = global.fetch;
    });

    afterEach(() => {
      global.fetch = originalFetch;
    });

    it('McpClient 通过 Streamable HTTP + Bearer Token 连接 flicoHAgent 反向 MCP Server，并完成 Session 过期自动恢复与运维端点测试', async () => {
      const fixture = await mkdtemp(join(tmpdir(), 'flico-e12-http-'));
      const docsDir = join(fixture, 'docs');
      await rm(docsDir, { recursive: true, force: true });
      const { mkdir } = require('node:fs/promises');
      await mkdir(docsDir, { recursive: true });
      await writeFile(join(docsDir, 'guide.md'), '# E12 Guide\nMCP reverse server works cleanly.\n', 'utf8');

      const app = await NestFactory.create(AppModule.register({
        ai: {
          access: {
            keys: {
              adminKey: { secret: 'secret-admin-e12', scope: 'alpha', admin: true, ragRead: true, ingest: true },
              viewerKey: { secret: 'secret-viewer-e12', scope: 'alpha', agents: ['helper'] },
            },
          },
          store: {
            trace: join(fixture, 'trace'),
            memory: { path: join(fixture, 'memory') },
            vector: { path: join(fixture, 'vectors.json'), fixturesPath: docsDir },
          },
          embedding: { use: { embed: async texts => texts.map(() => [1, 0]) } },
          llm: {
            default: 'stub',
            models: {
              stub: {
                use: {
                  async chat(messages) {
                    const last = messages.at(-1)?.content ?? '';
                    return { output: `stub-reply:${last}`, usage: { inputTokens: 2, outputTokens: 3, totalTokens: 5 } };
                  },
                },
              },
            },
          },
          mcp: {
            enabled: true,
            servers: [
              {
                name: 'ext-stdio',
                command: process.execPath,
                args: ['-e', fullMockStdioScript('')],
                timeoutMs: 5000,
              },
            ],
            server: {
              enabled: true,
              name: 'flico-http-mcp',
              version: '1.0.6',
              tokens: {
                'mcp-tok-alpha': { scope: 'alpha', agents: ['helper'], skills: ['greet'], ragRead: true },
                'mcp-tok-beta': { scope: 'beta', agents: [], skills: [] },
              },
            },
          },
        },
      }), { logger: false, rawBody: true });

      try {
        await app.init();

        // 注入内存测试 Skill 与 Agent
        const skillScanner = app.get(SkillScannerService);
        skillScanner.skills.set('greet', {
          name: 'greet',
          description: 'Say hello',
          inputSchema: { type: 'object', properties: { who: { type: 'string' } }, required: ['who'] },
          execute: async ({ who }) => ({ message: `Hello ${who}!` }),
        });
        const agentScanner = app.get(AgentScannerService);
        agentScanner.agents.set('helper', {
          name: 'helper',
          skills: ['greet'],
          tools: [],
          prompt: 'You are the E12 helper agent.',
        });

        // 1) 未带凭据 / 错误 Token 均返回 401
        const unauth = await dispatch(app, 'POST', '/api/ai/mcp', {}, { jsonrpc: '2.0', id: 1, method: 'ping' });
        assert.equal(unauth.status, 401);
        const badTok = await dispatch(
          app, 'POST', '/api/ai/mcp',
          { Authorization: 'Bearer wrong-token' },
          { jsonrpc: '2.0', id: 1, method: 'ping' },
        );
        assert.equal(badTok.status, 401);

        // 2) GET /api/ai/agent/config 返回脱敏反向 Server 摘要，绝不泄露 tokens
        const legacySt = String(Date.now());
        const legacySign = createHash('md5').update(`klx05hb3n1c9ujp8uhxbs2ikkiowp212_${legacySt}`).digest('hex');
        const cfgRes = await dispatch(
          app, 'GET', '/api/ai/agent/config',
          { s_t: legacySt, s_sign: legacySign },
        );
        assert.equal(cfgRes.status, 200);
        assert.ok(!cfgRes.body.includes('mcp-tok-alpha'));
        const cfg = JSON.parse(cfgRes.body);
        assert.equal(cfg.mcp.server.enabled, true);
        assert.equal(cfg.mcp.server.name, 'flico-http-mcp');
        assert.equal(cfg.mcp.server.hasTokens, true);

        // 3) 用真实 McpClient（经内存 dispatch 桥接 fetch）直连反向 Streamable HTTP MCP Server
        global.fetch = async (url, options = {}) => {
          const parsedUrl = new URL(url);
          const dispatched = await dispatch(
            app,
            options.method || 'POST',
            parsedUrl.pathname + parsedUrl.search,
            options.headers || {},
            options.body || '',
          );
          return {
            ok: dispatched.status >= 200 && dispatched.status < 300,
            status: dispatched.status,
            statusText: String(dispatched.status),
            headers: dispatched.headers,
            text: async () => dispatched.body,
          };
        };

        const alphaClient = new McpClient({
          name: 'reverse-http-alpha',
          url: 'http://127.0.0.1/api/ai/mcp',
          headers: { Authorization: 'Bearer mcp-tok-alpha' },
          timeoutMs: 5000,
        });

        await alphaClient.connect();
        const firstSessionId = alphaClient.getStatus().sessionId;
        assert.ok(firstSessionId, 'Expected server to assign mcp-session-id');

        const tools = await alphaClient.listTools();
        assert.deepEqual(tools.map(t => t.name), ['skill_greet', 'agent_helper']);

        const skillRes = await alphaClient.callTool('skill_greet', { who: 'MCP' });
        assert.deepEqual(skillRes.structuredContent, { message: 'Hello MCP!' });

        const agentRes = await alphaClient.callTool('agent_helper', { input: 'ping-e12' });
        assert.equal(agentRes.structuredContent.status, 'succeeded');
        assert.equal(agentRes.structuredContent.output, 'stub-reply:ping-e12');

        // 通过 MCP Resource 读取刚生成的 Trace
        const traceResource = await alphaClient.readResource(`flico://trace/${agentRes.structuredContent.runId}`);
        const traceData = JSON.parse(traceResource.contents[0].text);
        assert.equal(traceData.runId, agentRes.structuredContent.runId);
        assert.equal(traceData.agent, 'helper');

        // 读取 Agent Prompt
        const promptList = await alphaClient.listPrompts();
        assert.ok(promptList.some(p => p.name === 'agent_helper'));
        const promptRendered = await alphaClient.getPrompt('agent_helper', { input: 'check status' });
        assert.match(promptRendered.messages[0].content.text, /You are the E12 helper agent/);
        assert.match(promptRendered.messages[0].content.text, /check status/);

        // 4) 跨租户 Token 无法复用 alpha 的 mcp-session-id（返回 404）且看不到 alpha 工具
        const hijackRes = await dispatch(
          app, 'POST', '/api/ai/mcp',
          { Authorization: 'Bearer mcp-tok-beta', 'mcp-session-id': firstSessionId },
          { jsonrpc: '2.0', id: 99, method: 'tools/list', params: {} },
        );
        assert.equal(hijackRes.status, 404);

        const betaClient = new McpClient({
          name: 'reverse-http-beta',
          url: 'http://127.0.0.1/api/ai/mcp',
          headers: { Authorization: 'Bearer mcp-tok-beta' },
          timeoutMs: 5000,
        });
        await betaClient.connect();
        assert.deepEqual(await betaClient.listTools(), []);
        await betaClient.close();

        // 5) DELETE /api/ai/mcp 销毁会话后，alphaClient 下一次调用自动触发 HTTP 404 重连恢复
        const delRes = await dispatch(
          app, 'DELETE', '/api/ai/mcp',
          { Authorization: 'Bearer mcp-tok-alpha', 'mcp-session-id': firstSessionId },
        );
        assert.equal(delRes.status, 204);

        const pingAfterDelete = await alphaClient.ping();
        assert.deepEqual(pingAfterDelete, {});
        assert.notEqual(alphaClient.getStatus().sessionId, firstSessionId);
        assert.equal(alphaClient.getStatus().totalReconnects, 1);
        await alphaClient.close();

        // 6) MCP 客户端管理 REST 端点（servers / ping / reconnect / resources / prompts）
        const listSrvRes = await dispatch(
          app, 'GET', '/api/ai/mcp/servers',
          signHeaders('viewerKey', 'secret-viewer-e12', 'GET', '/api/ai/mcp/servers'),
        );
        assert.equal(listSrvRes.status, 200);
        const srvList = JSON.parse(listSrvRes.body).data;
        assert.equal(srvList[0].name, 'ext-stdio');
        assert.equal(srvList[0].status, 'connected');

        const pingSrvRes = await dispatch(
          app, 'POST', '/api/ai/mcp/servers/ext-stdio/ping',
          signHeaders('viewerKey', 'secret-viewer-e12', 'POST', '/api/ai/mcp/servers/ext-stdio/ping'),
        );
        assert.equal(pingSrvRes.status, 200);
        assert.equal(JSON.parse(pingSrvRes.body).data.ok, true);

        // viewer 无 admin/ingest 权限 -> reconnect 403
        const deniedReconnect = await dispatch(
          app, 'POST', '/api/ai/mcp/servers/ext-stdio/reconnect',
          signHeaders('viewerKey', 'secret-viewer-e12', 'POST', '/api/ai/mcp/servers/ext-stdio/reconnect'),
        );
        assert.equal(deniedReconnect.status, 403);

        // admin -> reconnect 200
        const okReconnect = await dispatch(
          app, 'POST', '/api/ai/mcp/servers/ext-stdio/reconnect',
          signHeaders('adminKey', 'secret-admin-e12', 'POST', '/api/ai/mcp/servers/ext-stdio/reconnect'),
        );
        assert.equal(okReconnect.status, 200);
        assert.equal(JSON.parse(okReconnect.body).data.totalReconnects, 1);

        const resourcesApi = await dispatch(
          app, 'GET', '/api/ai/mcp/resources?server=ext-stdio',
          signHeaders('viewerKey', 'secret-viewer-e12', 'GET', '/api/ai/mcp/resources?server=ext-stdio'),
        );
        assert.equal(resourcesApi.status, 200);
        assert.equal(JSON.parse(resourcesApi.body).data.resources.length, 2);

        const readBody = JSON.stringify({ server: 'ext-stdio', uri: 'memo://alpha' });
        const readApi = await dispatch(
          app, 'POST', '/api/ai/mcp/resources/read',
          signHeaders('viewerKey', 'secret-viewer-e12', 'POST', '/api/ai/mcp/resources/read', readBody),
          readBody,
        );
        assert.equal(readApi.status, 200);
        assert.match(JSON.parse(readApi.body).data.contents[0].text, /content-of-memo:\/\/alpha/);

        const promptsApi = await dispatch(
          app, 'GET', '/api/ai/mcp/prompts?server=ext-stdio',
          signHeaders('viewerKey', 'secret-viewer-e12', 'GET', '/api/ai/mcp/prompts?server=ext-stdio'),
        );
        assert.equal(promptsApi.status, 200);
        assert.equal(JSON.parse(promptsApi.body).data[0].prompt.name, 'summarize');

        const getPromptBody = JSON.stringify({ server: 'ext-stdio', name: 'summarize', arguments: { topic: 'REST' } });
        const getPromptApi = await dispatch(
          app, 'POST', '/api/ai/mcp/prompts/get',
          signHeaders('viewerKey', 'secret-viewer-e12', 'POST', '/api/ai/mcp/prompts/get', getPromptBody),
          getPromptBody,
        );
        assert.equal(getPromptApi.status, 200);
        assert.equal(JSON.parse(getPromptApi.body).data.messages[0].content.text, 'Please summarize: REST');
      } finally {
        await app.close();
        await rm(fixture, { recursive: true, force: true });
      }
    });
  });

  describe('7. 独立 flico-mcp-server Stdio CLI 进程验证', () => {
    it('支持 --help 且可被真实 McpClient 通过 stdio 拉起并完成握手与资源读取', async function () {
      this.timeout(15000);
      const cliPath = resolve(__dirname, '../../dist/ai/mcp/cli.js');
      const { stdout } = await execFileAsync(process.execPath, [cliPath, '--help']);
      assert.match(stdout, /Usage: flico-mcp-server/);

      const client = new McpClient({
        name: 'flico-cli-stdio',
        command: process.execPath,
        args: [cliPath, '--no-client-mcp', '--scope', 'cli-test'],
        timeoutMs: 10000,
        reconnect: false,
      });

      try {
        await client.connect();
        assert.equal(client.getServerInfo().name, 'flicoh-agent');
        assert.deepEqual(await client.ping(), {});
        const resources = await client.listResources();
        assert.ok(resources.some(r => r.uri === 'flico://agents'));
        const agentsDoc = await client.readResource('flico://agents');
        assert.ok(Array.isArray(JSON.parse(agentsDoc.contents[0].text)));
      } finally {
        await client.close();
      }
    });
  });

  describe('8. G04 + G09 回归：MCP 配额准入与 Stdio 跨块 UTF-8 解码', () => {
    it('G04 修复回归：日 Token 预算耗尽后，MCP HTTP/Stdio tools/call 与编排器入口均返回 QUOTA_EXCEEDED 且不再调用模型，正常调用不重复扣减 QPS', async () => {
      const fixture = await mkdtemp(join(tmpdir(), 'flico-g04-mcp-quota-'));
      let llmCalls = 0;

      const app = await NestFactory.create(AppModule.register({
        ai: {
          access: {
            keys: {
              tenantKey: { secret: 'g04-secret-tenant', scope: 'quota-scope', agents: ['helper'] },
              burstKey: { secret: 'g04-secret-burst', scope: 'burst-scope', agents: ['helper'] },
            },
          },
          quota: {
            enabled: true,
            default: { dailyTokens: 10_000 },
            scopes: {
              'quota-scope': { dailyTokens: 100 },
              'burst-scope': { qps: 1, dailyTokens: 10_000 },
              'mcp-burst-scope': { qps: 1, dailyTokens: 10_000 },
            },
          },
          store: {
            trace: join(fixture, 'trace'),
            memory: { path: join(fixture, 'memory') },
            vector: { path: join(fixture, 'vector.json') },
          },
          llm: {
            default: 'mock',
            models: {
              mock: {
                use: {
                  async chat(messages) {
                    llmCalls += 1;
                    return {
                      output: `reply:${messages.at(-1)?.content ?? ''}`,
                      usage: { inputTokens: 60, outputTokens: 60, totalTokens: 120 },
                    };
                  },
                },
              },
            },
          },
          mcp: {
            enabled: false,
            server: {
              enabled: true,
              name: 'g04-mcp',
              tokens: {
                'mcp-tok-quota': { scope: 'quota-scope', agents: ['helper'], skills: ['greet'] },
                'mcp-tok-burst': { scope: 'mcp-burst-scope', agents: ['helper'] },
              },
            },
          },
        },
      }), { logger: false, rawBody: true });

      try {
        await app.init();
        const { LangGraphOrchestratorService } = require('../../dist/ai/runtime/langgraph/langgraph-orchestrator.service');
        app.get(SkillScannerService).skills.set('greet', {
          name: 'greet',
          description: 'greet',
          inputSchema: { type: 'object', properties: { who: { type: 'string' } } },
          execute: async ({ who }) => ({ hi: who }),
        });
        app.get(AgentScannerService).agents.set('helper', {
          name: 'helper',
          skills: ['greet'],
          tools: [],
        });

        // 1) 普通运行耗尽 quota-scope 的 100 token 日预算（消耗 120 tokens）
        const runBody = { agent: 'helper', input: 'first-call' };
        const firstRun = await dispatch(
          app, 'POST', '/api/ai/agent/run',
          signHeaders('tenantKey', 'g04-secret-tenant', 'POST', '/api/ai/agent/run', runBody),
          runBody,
        );
        assert.equal(firstRun.status, 201);
        assert.equal(llmCalls, 1);

        // 2) 普通入口再次调用返回 429 QUOTA_EXCEEDED
        const secondRun = await dispatch(
          app, 'POST', '/api/ai/agent/run',
          signHeaders('tenantKey', 'g04-secret-tenant', 'POST', '/api/ai/agent/run', runBody),
          runBody,
        );
        assert.equal(secondRun.status, 429);
        assert.equal(JSON.parse(secondRun.body).code, 'QUOTA_EXCEEDED');
        assert.equal(llmCalls, 1);

        // 3) 非计量 MCP 请求（tools/list）依然可正常返回 200
        const listToolsRes = await dispatch(
          app, 'POST', '/api/ai/mcp',
          { Authorization: 'Bearer mcp-tok-quota' },
          { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} },
        );
        assert.equal(listToolsRes.status, 200);

        // 4) MCP HTTP tools/call 被配额守卫拦截返回 429 QUOTA_EXCEEDED，严禁调用模型
        const mcpHttpBlocked = await dispatch(
          app, 'POST', '/api/ai/mcp',
          { Authorization: 'Bearer mcp-tok-quota' },
          { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'agent_helper', arguments: { input: 'bypass' } } },
        );
        assert.equal(mcpHttpBlocked.status, 429);
        assert.equal(JSON.parse(mcpHttpBlocked.body).code, 'QUOTA_EXCEEDED');
        assert.equal(llmCalls, 1);

        // 5) 直接调用 McpServerService（覆盖 Stdio 路径）同样返回 -32029 QUOTA_EXCEEDED，不调用模型
        const mcpServer = app.get(McpServerService);
        const mcpDirectBlocked = await mcpServer.handleMessage(
          { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'agent_helper', arguments: { input: 'stdio-bypass' } } },
          { scope: 'quota-scope', agents: ['helper'] },
        );
        assert.equal(mcpDirectBlocked.error.code, -32029);
        assert.match(mcpDirectBlocked.error.message, /QUOTA_EXCEEDED/);
        assert.equal(mcpDirectBlocked.error.data.code, 'QUOTA_EXCEEDED');
        assert.equal(llmCalls, 1);

        // 6) 编排器直接入口同样执行统一配额准入检查
        const orchestrator = app.get(LangGraphOrchestratorService);
        await assert.rejects(
          () => orchestrator.run('helper', 'direct-bypass', undefined, undefined, { scope: 'quota-scope', agents: ['helper'] }),
          (err) => err?.status === 429 && err?.getResponse?.()?.code === 'QUOTA_EXCEEDED',
        );
        assert.equal(llmCalls, 1);

        // 7) 回归校验：正常 HTTP 调用不会在 QuotaGuard 与 Orchestrator/McpServer 之间被重复扣减（qps=1 首次必须放行，第二次限流）
        const burstOk = await dispatch(
          app, 'POST', '/api/ai/agent/run',
          signHeaders('burstKey', 'g04-secret-burst', 'POST', '/api/ai/agent/run', runBody),
          runBody,
        );
        assert.equal(burstOk.status, 201);
        const burstDenied = await dispatch(
          app, 'POST', '/api/ai/agent/run',
          signHeaders('burstKey', 'g04-secret-burst', 'POST', '/api/ai/agent/run', runBody),
          runBody,
        );
        assert.equal(burstDenied.status, 429);
        assert.equal(JSON.parse(burstDenied.body).code, 'RATE_LIMIT_EXCEEDED');

        const mcpBurstOk = await dispatch(
          app, 'POST', '/api/ai/mcp',
          { Authorization: 'Bearer mcp-tok-burst' },
          { jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'agent_helper', arguments: { input: 'ok-1' } } },
        );
        assert.equal(mcpBurstOk.status, 200);
        const mcpBurstDenied = await dispatch(
          app, 'POST', '/api/ai/mcp',
          { Authorization: 'Bearer mcp-tok-burst' },
          { jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'agent_helper', arguments: { input: 'denied-2' } } },
        );
        assert.equal(mcpBurstDenied.status, 429);
        assert.equal(JSON.parse(mcpBurstDenied.body).code, 'RATE_LIMIT_EXCEEDED');
      } finally {
        await app.close();
        await rm(fixture, { recursive: true, force: true });
      }
    });

    it('G09 修复回归：McpStdioServer 与 McpClient 跨 Buffer 拆包多字节 UTF-8 中文/Emoji 不产生乱码', async () => {
      let receivedArg = '';
      const serverService = new McpServerService(
        { get: () => ({ server: { enabled: true, name: 'utf8-srv' } }) },
        {
          list: () => [{
            name: 'echo_cn',
            description: 'echo utf8 text',
            inputSchema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] },
            execute: async ({ text }) => {
              receivedArg = text;
              return { echoed: text };
            },
          }],
        },
        { list: () => [] },
        { list: () => [] },
        {
          invokeSkill: async (skill, args) => skill.execute(args),
        },
      );

      const input = new PassThrough();
      const output = new PassThrough();
      const responses = [];
      let outBuf = '';
      output.on('data', (chunk) => {
        outBuf += chunk.toString('utf8');
        let idx = outBuf.indexOf('\n');
        while (idx !== -1) {
          const line = outBuf.slice(0, idx).trim();
          outBuf = outBuf.slice(idx + 1);
          if (line) responses.push(JSON.parse(line));
          idx = outBuf.indexOf('\n');
        }
      });

      const stdio = new McpStdioServer(serverService, { input, output });
      stdio.start();

      // 将 "中文测试😀" 序列化后的原始 UTF-8 Buffer 在 "中"(0xE4 0xB8 0xAD) 与 "😀"(4 字节) 字节中间强行拆包发送
      const rawLine = Buffer.from(
        JSON.stringify({
          jsonrpc: '2.0',
          id: 99,
          method: 'tools/call',
          params: { name: 'skill_echo_cn', arguments: { text: '中文测试😀' } },
        }) + '\n',
        'utf8',
      );
      const zhongIdx = rawLine.indexOf(Buffer.from('中', 'utf8'));
      const emojiIdx = rawLine.indexOf(Buffer.from('😀', 'utf8'));
      assert.ok(zhongIdx > 0 && emojiIdx > zhongIdx);

      // 拆成多块，特意把 3 字节 "中" 和 4 字节 "😀" 截断在不同 Buffer 中
      input.write(rawLine.subarray(0, zhongIdx + 1));
      input.write(rawLine.subarray(zhongIdx + 1, zhongIdx + 2));
      input.write(rawLine.subarray(zhongIdx + 2, emojiIdx + 2));
      input.write(rawLine.subarray(emojiIdx + 2));
      input.end();

      await delay(50);
      stdio.stop();

      assert.equal(receivedArg, '中文测试😀');
      assert.equal(responses.length, 1);
      assert.equal(responses[0].id, 99);
      assert.deepEqual(responses[0].result.structuredContent, { echoed: '中文测试😀' });

      // 同时验证 McpClient stdio 接收端跨 Buffer 拆分中文响应不乱码
      const splitReplyScript = `
        const readline = require('node:readline');
        const rl = readline.createInterface({ input: process.stdin });
        rl.on('line', (line) => {
          if (!line.trim()) return;
          const msg = JSON.parse(line);
          if (msg.method === 'initialize') {
            process.stdout.write(JSON.stringify({
              jsonrpc: '2.0',
              id: msg.id,
              result: { protocolVersion: '2025-03-26', capabilities: { tools: {} }, serverInfo: { name: 'split-utf8', version: '1.0.0' } },
            }) + '\\n');
          } else if (msg.method === 'tools/call') {
            const payload = Buffer.from(JSON.stringify({
              jsonrpc: '2.0',
              id: msg.id,
              result: { message: '中文响应成功😀' },
            }) + '\\n', 'utf8');
            const cut = payload.indexOf(Buffer.from('中', 'utf8')) + 1;
            process.stdout.write(payload.subarray(0, cut));
            setTimeout(() => process.stdout.write(payload.subarray(cut)), 15);
          }
        });
      `;
      const client = new McpClient({
        name: 'split-utf8-client',
        command: process.execPath,
        args: ['-e', splitReplyScript],
        timeoutMs: 5000,
        reconnect: false,
      });
      try {
        await client.connect();
        const res = await client.callTool('echo_cn', {});
        assert.equal(res.message, '中文响应成功😀');
      } finally {
        await client.close();
      }
    });
  });
});
