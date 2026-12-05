import { spawn, ChildProcess } from 'node:child_process';
import { StringDecoder } from 'node:string_decoder';
import { normalizeMcpReconnectConfig } from './internal/load-mcp-config';
import {
  McpClientConnectionState,
  McpClientStatus,
  McpGetPromptResult,
  McpInitializeResult,
  McpPromptDescriptor,
  McpReadResourceResult,
  McpResourceDescriptor,
  McpResourceTemplateDescriptor,
  McpServerCapabilities,
  McpServerConfig,
  McpToolDescriptor,
  ResolvedMcpReconnectConfig,
} from './mcp.types';

export interface McpCallToolOptions {
  signal?: AbortSignal;
  timeoutMs?: number;
  allowRetry?: boolean;
}

export class McpToolExecutionError extends Error {
  readonly code = 'MCP_TOOL_ERROR';

  constructor(
    public readonly server: string,
    public readonly remoteTool: string,
    message: string,
    public readonly rawResult?: unknown,
  ) {
    super(message);
    this.name = 'McpToolExecutionError';
  }
}

function createMcpAbortError(message = 'MCP tool call aborted'): Error {
  const err = new Error(message);
  err.name = 'AbortError';
  return err;
}

/**
 * 待响应的 JSON-RPC 请求回调载体
 */
interface PendingRequest {
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
  cleanupAbort?: () => void;
}

const MAX_CURSOR_PAGES = 20;

/**
 * MCP 客户端 (McpClient)
 *
 * 【架构职责】
 * 统一承接与外部 MCP (Model Context Protocol) Server 的通信：
 * 1. 传输分流：
 *    - stdio (有 command)：通过 spawn 拉起子进程，按行分隔的 JSON-RPC 交互；
 *    - HTTP (有 url)：直接 POST 到远端 URL，支持 Streamable HTTP / SSE，不启动子进程；
 * 2. 完整协议支持（MCP 2025-03-26）：
 *    - 握手：initialize → notifications/initialized；
 *    - Tools：tools/list、tools/call；
 *    - Resources：resources/list、resources/templates/list、resources/read；
 *    - Prompts：prompts/list、prompts/get；
 *    - 诊断与事件：ping、onNotification、getStatus；
 * 3. 自动重连与会话恢复：
 *    - stdio 子进程异常崩溃时按指数退避后台自动拉起，并在下一次请求前并发去重恢复连接；
 *    - HTTP 遇到 404 会话过期时自动清空旧 session、重新握手并重试当前请求一次；
 *    - 所有重连/健康检查定时器均调用 .unref()，close() 时彻底清理无残留。
 */
export class McpClient {
  public readonly name: string;
  private readonly timeoutMs: number;
  private readonly reconnectPolicy: ResolvedMcpReconnectConfig;
  private nextId = 1;
  private isConnected = false;
  private isClosed = false;
  private hasEverConnected = false;
  private isShuttingDownChild = false;

  // 状态观测字段
  private status: McpClientConnectionState = 'idle';
  private protocolVersion?: string;
  private serverInfo?: { name: string; version?: string };
  private capabilities?: McpServerCapabilities;
  private instructions?: string;
  private reconnectAttempts = 0;
  private totalReconnects = 0;
  private lastConnectedAt?: string;
  private lastDisconnectedAt?: string;
  private lastError?: string;

  // stdio 传输状态
  private child?: ChildProcess;
  private stdoutDecoder = new StringDecoder('utf8');
  private stdoutBuffer = '';
  private readonly pendingRequests = new Map<number | string, PendingRequest>();

  // HTTP 传输状态
  private sessionId?: string;

  // 重连与心跳调度
  private reconnectTimer?: NodeJS.Timeout;
  private reconnectPromise?: Promise<void>;
  private healthCheckTimer?: NodeJS.Timeout;

  // 订阅回调
  private readonly notificationListeners = new Set<(method: string, params: unknown) => void>();
  private readonly reconnectListeners = new Set<() => void>();

  constructor(private readonly config: McpServerConfig) {
    this.name = config.name;
    this.timeoutMs = config.timeoutMs ?? 30000;
    this.reconnectPolicy = normalizeMcpReconnectConfig(config.reconnect);
  }

  /**
   * 获取当前 MCP Server 名称
   */
  getServerName(): string {
    return this.name;
  }

  /**
   * 获取当前 MCP Server 配置
   */
  getConfig(): McpServerConfig {
    return this.config;
  }

  /**
   * 获取服务端 initialize 声明的能力
   */
  getCapabilities(): McpServerCapabilities | undefined {
    return this.capabilities;
  }

  /**
   * 获取服务端基本信息
   */
  getServerInfo(): { name: string; version?: string } | undefined {
    return this.serverInfo;
  }

  /**
   * 获取服务端返回的使用说明
   */
  getInstructions(): string | undefined {
    return this.instructions;
  }

  /**
   * 获取客户端当前健康状态快照
   */
  getStatus(): McpClientStatus {
    return {
      name: this.name,
      transport: this.config.command ? 'stdio' : 'http',
      status: this.status,
      ...(this.child?.pid ? { pid: this.child.pid } : {}),
      ...(this.sessionId ? { sessionId: this.sessionId } : {}),
      ...(this.protocolVersion ? { protocolVersion: this.protocolVersion } : {}),
      ...(this.serverInfo ? { serverInfo: this.serverInfo } : {}),
      ...(this.capabilities ? { capabilities: this.capabilities } : {}),
      reconnectAttempts: this.reconnectAttempts,
      totalReconnects: this.totalReconnects,
      ...(this.lastConnectedAt ? { lastConnectedAt: this.lastConnectedAt } : {}),
      ...(this.lastDisconnectedAt ? { lastDisconnectedAt: this.lastDisconnectedAt } : {}),
      ...(this.lastError ? { lastError: this.lastError } : {}),
    };
  }

  /**
   * 订阅服务端推送的 JSON-RPC 通知
   */
  onNotification(handler: (method: string, params: unknown) => void): () => void {
    this.notificationListeners.add(handler);
    return () => {
      this.notificationListeners.delete(handler);
    };
  }

  /**
   * 订阅客户端自动/手动重连成功事件
   */
  onReconnect(handler: () => void): () => void {
    this.reconnectListeners.add(handler);
    return () => {
      this.reconnectListeners.delete(handler);
    };
  }

  /**
   * 建立与 MCP Server 的连接并完成标准协议握手
   *
   * 1. 传输层建立（stdio spawn 或 HTTP 初始化）
   * 2. 发送 initialize 请求（params.protocolVersion = '2025-03-26'）
   * 3. 接收 initialize 响应后，立即发送 notifications/initialized（无 id）
   */
  async connect(): Promise<void> {
    if (this.isClosed) {
      throw new Error(`MCP server "${this.name}" client is closed`);
    }

    this.status = 'connecting';
    try {
      await this.establishConnection();
      this.hasEverConnected = true;
      this.reconnectAttempts = 0;
      this.lastConnectedAt = new Date().toISOString();
      this.lastError = undefined;
      this.status = 'connected';
      this.isConnected = true;
      this.startHealthCheck();
    } catch (error) {
      this.isConnected = false;
      this.status = 'disconnected';
      this.lastError = error instanceof Error ? error.message : String(error);
      if (this.child) {
        await this.closeStdio().catch(() => undefined);
      }
      throw error;
    }
  }

  /**
   * 主动重新建立连接（重置退避计数，适用于运维手动重连或断链恢复）
   */
  async reconnect(): Promise<void> {
    if (this.isClosed) {
      throw new Error(`MCP server "${this.name}" client is closed`);
    }
    this.clearReconnectTimer();
    this.reconnectAttempts = 0;
    await this.performReconnect(true);
  }

  /**
   * 发送 MCP ping 心跳检测
   */
  async ping(): Promise<Record<string, unknown>> {
    const result = await this.sendRequest('ping', {});
    return (result && typeof result === 'object') ? result as Record<string, unknown> : {};
  }

  /**
   * 拉取该 MCP Server 提供的工具清单 (tools/list，支持 cursor 分页)
   */
  async listTools(): Promise<McpToolDescriptor[]> {
    const tools: McpToolDescriptor[] = [];
    let cursor: string | undefined;

    for (let page = 0; page < MAX_CURSOR_PAGES; page++) {
      const result = (await this.sendRequest('tools/list', cursor ? { cursor } : {})) as {
        tools?: McpToolDescriptor[];
        nextCursor?: string;
      };
      if (Array.isArray(result?.tools)) {
        tools.push(...result.tools);
      }
      if (typeof result?.nextCursor === 'string' && result.nextCursor) {
        cursor = result.nextCursor;
      } else {
        break;
      }
    }

    return tools;
  }

  /**
   * 调用该 MCP Server 上的指定工具 (tools/call)
   *
   * @param name 工具名称
   * @param args 工具入参
   * @param options 调用控制项（取消信号、覆盖超时、是否允许 404/重连重放）
   * @returns 工具调用结果
   */
  async callTool(name: string, args?: unknown, options?: McpCallToolOptions): Promise<unknown> {
    return this.sendRequest('tools/call', {
      name,
      arguments: args ?? {},
    }, options);
  }

  /**
   * 拉取该 MCP Server 暴露的资源列表 (resources/list，支持 cursor 分页)
   */
  async listResources(): Promise<McpResourceDescriptor[]> {
    const resources: McpResourceDescriptor[] = [];
    let cursor: string | undefined;

    for (let page = 0; page < MAX_CURSOR_PAGES; page++) {
      const result = (await this.sendRequest('resources/list', cursor ? { cursor } : {})) as {
        resources?: McpResourceDescriptor[];
        nextCursor?: string;
      };
      if (Array.isArray(result?.resources)) {
        resources.push(...result.resources);
      }
      if (typeof result?.nextCursor === 'string' && result.nextCursor) {
        cursor = result.nextCursor;
      } else {
        break;
      }
    }

    return resources;
  }

  /**
   * 拉取该 MCP Server 暴露的资源 URI 模板列表 (resources/templates/list)
   */
  async listResourceTemplates(): Promise<McpResourceTemplateDescriptor[]> {
    const templates: McpResourceTemplateDescriptor[] = [];
    let cursor: string | undefined;

    for (let page = 0; page < MAX_CURSOR_PAGES; page++) {
      const result = (await this.sendRequest('resources/templates/list', cursor ? { cursor } : {})) as {
        resourceTemplates?: McpResourceTemplateDescriptor[];
        nextCursor?: string;
      };
      if (Array.isArray(result?.resourceTemplates)) {
        templates.push(...result.resourceTemplates);
      }
      if (typeof result?.nextCursor === 'string' && result.nextCursor) {
        cursor = result.nextCursor;
      } else {
        break;
      }
    }

    return templates;
  }

  /**
   * 读取指定 URI 的资源内容 (resources/read)
   */
  async readResource(uri: string): Promise<McpReadResourceResult> {
    if (typeof uri !== 'string' || !uri.trim()) {
      throw new Error(`MCP server "${this.name}" readResource requires a non-empty uri`);
    }
    const result = (await this.sendRequest('resources/read', { uri: uri.trim() })) as {
      contents?: McpReadResourceResult['contents'];
    };
    return {
      contents: Array.isArray(result?.contents) ? result.contents : [],
    };
  }

  /**
   * 拉取该 MCP Server 暴露的提示词列表 (prompts/list，支持 cursor 分页)
   */
  async listPrompts(): Promise<McpPromptDescriptor[]> {
    const prompts: McpPromptDescriptor[] = [];
    let cursor: string | undefined;

    for (let page = 0; page < MAX_CURSOR_PAGES; page++) {
      const result = (await this.sendRequest('prompts/list', cursor ? { cursor } : {})) as {
        prompts?: McpPromptDescriptor[];
        nextCursor?: string;
      };
      if (Array.isArray(result?.prompts)) {
        prompts.push(...result.prompts);
      }
      if (typeof result?.nextCursor === 'string' && result.nextCursor) {
        cursor = result.nextCursor;
      } else {
        break;
      }
    }

    return prompts;
  }

  /**
   * 获取/渲染指定名称的提示词 (prompts/get)
   */
  async getPrompt(name: string, args?: Record<string, string>): Promise<McpGetPromptResult> {
    if (typeof name !== 'string' || !name.trim()) {
      throw new Error(`MCP server "${this.name}" getPrompt requires a non-empty prompt name`);
    }
    const params: Record<string, unknown> = { name: name.trim() };
    if (args && typeof args === 'object' && Object.keys(args).length > 0) {
      params.arguments = args;
    }
    const result = (await this.sendRequest('prompts/get', params)) as {
      description?: string;
      messages?: McpGetPromptResult['messages'];
    };
    return {
      ...(typeof result?.description === 'string' ? { description: result.description } : {}),
      messages: Array.isArray(result?.messages) ? result.messages : [],
    };
  }

  /**
   * 关闭连接并清理资源
   * - stdio：kill 子进程、停止重连/心跳定时器并清理 pending 请求；
   * - HTTP：断开连接与重置 session，禁止杀掉远端已有服务。
   */
  async close(): Promise<void> {
    this.isClosed = true;
    this.isConnected = false;
    this.status = 'closed';
    this.clearReconnectTimer();
    this.stopHealthCheck();

    if (this.child) {
      await this.closeStdio();
    }

    if (this.config.url) {
      await this.closeHttp();
    }
  }

  // ---------------------------------------------------------------------------
  // 连接建立、健康检查与自动重连调度
  // ---------------------------------------------------------------------------

  private async establishConnection(): Promise<void> {
    if (this.config.command) {
      await this.connectStdio();
    } else if (this.config.url) {
      await this.connectHttp();
    } else {
      throw new Error(`MCP server "${this.name}" must configure either command or url`);
    }

    // MCP initialize：params.protocolVersion = '2025-03-26'
    const initResult = (await this.sendRawRequest('initialize', {
      protocolVersion: '2025-03-26',
      capabilities: {},
      clientInfo: {
        name: 'elpis',
        version: '1.0.0',
      },
    })) as McpInitializeResult | undefined;

    if (initResult && typeof initResult === 'object') {
      if (typeof initResult.protocolVersion === 'string') {
        this.protocolVersion = initResult.protocolVersion;
      }
      if (initResult.serverInfo && typeof initResult.serverInfo === 'object') {
        this.serverInfo = initResult.serverInfo;
      }
      if (initResult.capabilities && typeof initResult.capabilities === 'object') {
        this.capabilities = initResult.capabilities;
      }
      if (typeof initResult.instructions === 'string') {
        this.instructions = initResult.instructions;
      }
    }

    // 收到 initialize 响应后发 notifications/initialized（无 id）
    await this.sendNotification('notifications/initialized', {});
  }

  private isTransportHealthy(): boolean {
    if (!this.isConnected) {
      return false;
    }
    if (this.config.command) {
      return Boolean(this.child && !this.child.killed && this.child.stdin && !this.child.stdin.destroyed);
    }
    return Boolean(this.config.url);
  }

  private async ensureConnected(): Promise<void> {
    if (this.isClosed) {
      throw new Error(`MCP server "${this.name}" client is closed`);
    }
    if (this.isTransportHealthy()) {
      return;
    }
    if (this.reconnectPromise) {
      await this.reconnectPromise;
      return;
    }
    if (this.hasEverConnected && this.reconnectPolicy.enabled && this.reconnectAttempts < this.reconnectPolicy.maxRetries) {
      this.clearReconnectTimer();
      await this.performReconnect(false);
    }
  }

  private scheduleReconnect(): void {
    if (this.isClosed || this.reconnectTimer || this.reconnectPromise) {
      return;
    }
    if (!this.reconnectPolicy.enabled || this.reconnectAttempts >= this.reconnectPolicy.maxRetries) {
      return;
    }

    const delayMs = Math.min(
      this.reconnectPolicy.maxDelayMs,
      Math.round(this.reconnectPolicy.initialDelayMs * Math.pow(this.reconnectPolicy.backoffFactor, this.reconnectAttempts)),
    );

    this.status = 'reconnecting';
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = undefined;
      void this.performReconnect(false).catch(() => {
        // 后台重连失败已记录在 lastError，且由 performReconnect 按上限决定是否继续调度
      });
    }, delayMs);
    this.reconnectTimer.unref();
  }

  private clearReconnectTimer(): void {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = undefined;
    }
  }

  private performReconnect(manual: boolean): Promise<void> {
    if (this.reconnectPromise) {
      return this.reconnectPromise;
    }
    if (this.isClosed) {
      return Promise.reject(new Error(`MCP server "${this.name}" client is closed`));
    }

    let taskRef: Promise<void> | undefined;
    const task = (async () => {
      // 确保外层同步赋值 this.reconnectPromise = task 完成后再进入 try/finally
      await Promise.resolve();
      let shouldReschedule = false;
      try {
        if (this.isClosed) {
          throw new Error(`MCP server "${this.name}" client is closed`);
        }
        this.stopHealthCheck();
        if (this.child) {
          await this.closeStdio();
        }
        if (this.config.url) {
          this.sessionId = undefined;
        }

        if (!manual) {
          this.reconnectAttempts += 1;
        }
        this.status = 'reconnecting';

        await this.establishConnection();
        this.hasEverConnected = true;
        this.isConnected = true;
        this.status = 'connected';
        this.reconnectAttempts = 0;
        this.totalReconnects += 1;
        this.lastConnectedAt = new Date().toISOString();
        this.lastError = undefined;
        this.startHealthCheck();
        for (const listener of this.reconnectListeners) {
          try {
            listener();
          } catch {}
        }
      } catch (error) {
        this.isConnected = false;
        this.status = 'disconnected';
        this.lastError = error instanceof Error ? error.message : String(error);
        if (this.child) {
          await this.closeStdio().catch(() => undefined);
        }
        if (
          !manual
          && !this.isClosed
          && this.reconnectPolicy.enabled
          && this.reconnectPolicy.autoReconnectOnExit
          && this.reconnectAttempts < this.reconnectPolicy.maxRetries
        ) {
          shouldReschedule = true;
        }
        throw error;
      } finally {
        if (this.reconnectPromise === taskRef) {
          this.reconnectPromise = undefined;
        }
        if (shouldReschedule) {
          this.scheduleReconnect();
        }
      }
    })();

    taskRef = task;
    this.reconnectPromise = task;
    return task;
  }

  private startHealthCheck(): void {
    this.stopHealthCheck();
    const interval = this.reconnectPolicy.healthCheckIntervalMs;
    if (!interval || interval <= 0 || this.isClosed) {
      return;
    }
    this.healthCheckTimer = setInterval(() => {
      if (this.isClosed || !this.isConnected) {
        return;
      }
      void this.ping().catch((error) => {
        this.lastError = error instanceof Error ? error.message : String(error);
        if (!this.isClosed && this.reconnectPolicy.enabled) {
          this.isConnected = false;
          this.status = 'disconnected';
          this.scheduleReconnect();
        }
      });
    }, interval);
    this.healthCheckTimer.unref();
  }

  private stopHealthCheck(): void {
    if (this.healthCheckTimer) {
      clearInterval(this.healthCheckTimer);
      this.healthCheckTimer = undefined;
    }
  }

  private emitNotification(method: string, params: unknown): void {
    for (const listener of this.notificationListeners) {
      try {
        listener(method, params);
      } catch {}
    }
  }

  // ---------------------------------------------------------------------------
  // 核心统一 JSON-RPC 通信层
  // ---------------------------------------------------------------------------

  /**
   * 发送带 id 的 JSON-RPC 请求（在请求前自动确保连接已就绪或已恢复）
   */
  private async sendRequest(method: string, params?: unknown, options?: McpCallToolOptions): Promise<unknown> {
    if (this.isClosed) {
      throw new Error(`MCP server "${this.name}" client is closed`);
    }
    if (options?.signal?.aborted) {
      throw createMcpAbortError(`MCP request "${method}" to server "${this.name}" was aborted`);
    }
    await this.ensureConnected();
    if (options?.signal?.aborted) {
      throw createMcpAbortError(`MCP request "${method}" to server "${this.name}" was aborted`);
    }
    return this.sendRawRequest(method, params, false, options);
  }

  /**
   * 底层 JSON-RPC 请求发送（不触发 ensureConnected，供握手流程内部使用）
   */
  private async sendRawRequest(
    method: string,
    params?: unknown,
    isRetry = false,
    options?: McpCallToolOptions,
  ): Promise<unknown> {
    if (this.isClosed) {
      throw new Error(`MCP server "${this.name}" client is closed`);
    }
    if (options?.signal?.aborted) {
      throw createMcpAbortError(`MCP request "${method}" to server "${this.name}" was aborted`);
    }

    const id = this.nextId++;

    if (this.config.command) {
      return this.sendStdioRequest(id, method, params, options);
    }
    if (this.config.url) {
      return this.sendHttpRequest(id, method, params, isRetry, options);
    }

    throw new Error(`MCP server "${this.name}" has no valid transport`);
  }

  /**
   * 发送无 id 的单向 JSON-RPC 通知
   */
  private async sendNotification(method: string, params?: unknown): Promise<void> {
    if (this.isClosed) {
      throw new Error(`MCP server "${this.name}" client is closed`);
    }

    if (this.config.command) {
      return this.sendStdioNotification(method, params);
    }
    if (this.config.url) {
      return this.sendHttpNotification(method, params);
    }
  }

  // ---------------------------------------------------------------------------
  // stdio 传输实现 (换行分隔 JSON-RPC，严禁 Content-Length 帧)
  // ---------------------------------------------------------------------------

  private async connectStdio(): Promise<void> {
    const cwd = this.config.cwd || process.cwd();
    this.stdoutDecoder = new StringDecoder('utf8');
    this.stdoutBuffer = '';

    return new Promise<void>((resolve, reject) => {
      let settled = false;
      let spawnedChild: ChildProcess;

      try {
        spawnedChild = spawn(this.config.command!, this.config.args ?? [], {
          cwd,
          env: { ...process.env, ...this.config.env },
          stdio: ['pipe', 'pipe', 'pipe'],
        });
        this.child = spawnedChild;
      } catch (err: any) {
        return reject(new Error(`Failed to spawn MCP server "${this.name}": ${err.message}`));
      }

      const onEarlyError = (err: Error) => {
        if (!settled) {
          settled = true;
          if (this.child === spawnedChild) {
            this.child = undefined;
          }
          reject(new Error(`Failed to start MCP server "${this.name}": ${err.message}`));
        }
      };

      const onEarlyExit = (code: number | null, signal: NodeJS.Signals | null) => {
        if (!settled) {
          settled = true;
          if (this.child === spawnedChild) {
            this.child = undefined;
          }
          reject(new Error(`MCP server "${this.name}" exited early (code=${code}, signal=${signal})`));
        }
      };

      spawnedChild.once('error', onEarlyError);
      spawnedChild.once('exit', onEarlyExit);

      // 管道数据块不保证与消息边界或 UTF-8 多字节字符边界对齐：通过 StringDecoder 保序解码，并保留末尾未完成的行。
      spawnedChild.stdout?.on('data', (chunk: Buffer | string) => {
        if (this.child !== spawnedChild) {
          return;
        }
        this.stdoutBuffer += typeof chunk === 'string' ? chunk : this.stdoutDecoder.write(chunk);
        let newlineIdx = this.stdoutBuffer.indexOf('\n');
        while (newlineIdx !== -1) {
          const line = this.stdoutBuffer.slice(0, newlineIdx).trim();
          this.stdoutBuffer = this.stdoutBuffer.slice(newlineIdx + 1);
          if (line) {
            this.handleJsonRpcLine(line);
          }
          newlineIdx = this.stdoutBuffer.indexOf('\n');
        }
      });

      spawnedChild.stdout?.on('end', () => {
        if (this.child !== spawnedChild) {
          return;
        }
        this.stdoutBuffer += this.stdoutDecoder.end();
        const trailing = this.stdoutBuffer.trim();
        this.stdoutBuffer = '';
        if (trailing) {
          this.handleJsonRpcLine(trailing);
        }
      });

      // stderr 只打日志，不参与协议
      spawnedChild.stderr?.on('data', (chunk: Buffer | string) => {
        const text = chunk.toString().trim();
        if (text) {
          console.error(`[MCP:${this.name}:stderr] ${text}`);
        }
      });

      // 长期错误与退出监听（严格比对子进程句柄，防止旧进程延迟退出事件污染新进程）
      spawnedChild.on('error', (err: Error) => {
        this.handleProcessTermination(
          new Error(`MCP server "${this.name}" process error: ${err.message}`),
          spawnedChild,
        );
      });

      spawnedChild.on('exit', (code, signal) => {
        this.handleProcessTermination(
          new Error(`MCP server "${this.name}" process exited (code=${code}, signal=${signal})`),
          spawnedChild,
        );
      });

      // 进入下一事件循环微任务，确保 spawn 无同步抛错后完成传输层准备
      setImmediate(() => {
        if (!settled) {
          settled = true;
          spawnedChild.removeListener('error', onEarlyError);
          spawnedChild.removeListener('exit', onEarlyExit);
          resolve();
        }
      });
    });
  }

  /** 通过 JSON-RPC id 找到等待中的请求，或分发服务端通知。 */
  private handleJsonRpcLine(line: string): void {
    try {
      const msg = JSON.parse(line);
      if (!msg || typeof msg !== 'object') {
        return;
      }
      if (msg.id !== undefined) {
        const pending = this.pendingRequests.get(msg.id);
        if (pending) {
          this.pendingRequests.delete(msg.id);
          clearTimeout(pending.timer);
          pending.cleanupAbort?.();
          if (msg.error) {
            const errText = msg.error.message || JSON.stringify(msg.error);
            pending.reject(new Error(`MCP server "${this.name}" error: ${errText}`));
          } else {
            pending.resolve(msg.result);
          }
        }
        return;
      }
      if (typeof msg.method === 'string') {
        this.emitNotification(msg.method, msg.params);
      }
    } catch {
      console.warn(`[MCP:${this.name}] unparseable stdout line: ${line}`);
    }
  }

  /** 子进程退出后统一拒绝所有尚未完成的请求，并在意外崩溃时触发自动拉起。 */
  private handleProcessTermination(err: Error, sourceChild?: ChildProcess): void {
    if (sourceChild && this.child !== sourceChild) {
      return;
    }

    this.isConnected = false;
    this.stdoutBuffer = '';
    this.stdoutDecoder = new StringDecoder('utf8');
    if (sourceChild) {
      this.child = undefined;
    }

    for (const [, req] of this.pendingRequests.entries()) {
      clearTimeout(req.timer);
      req.reject(err);
    }
    this.pendingRequests.clear();

    if (this.isClosed || this.isShuttingDownChild) {
      return;
    }

    this.status = 'disconnected';
    this.lastDisconnectedAt = new Date().toISOString();
    this.lastError = err.message;

    if (this.hasEverConnected && this.reconnectPolicy.enabled && this.reconnectPolicy.autoReconnectOnExit) {
      this.scheduleReconnect();
    }
  }

  private sendStdioRequest(
    id: number | string,
    method: string,
    params?: unknown,
    options?: McpCallToolOptions,
  ): Promise<unknown> {
    if (!this.child || !this.child.stdin || this.child.stdin.destroyed) {
      throw new Error(`MCP server "${this.name}" process is not running or stdin is closed`);
    }
    if (options?.signal?.aborted) {
      return Promise.reject(createMcpAbortError(`MCP request "${method}" to server "${this.name}" was aborted`));
    }

    const effectiveTimeoutMs = typeof options?.timeoutMs === 'number' && options.timeoutMs > 0
      ? options.timeoutMs
      : this.timeoutMs;

    return new Promise((resolve, reject) => {
      let settled = false;
      const cleanupAbort = () => {
        if (options?.signal && onAbort) {
          options.signal.removeEventListener('abort', onAbort);
        }
      };

      const onAbort = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.pendingRequests.delete(id);
        cleanupAbort();
        void this.sendStdioNotification('notifications/cancelled', {
          requestId: id,
          reason: options?.signal?.reason instanceof Error ? options.signal.reason.message : 'Caller aborted',
        }).catch(() => undefined);
        reject(createMcpAbortError(`MCP request "${method}" to server "${this.name}" was aborted`));
      };

      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        this.pendingRequests.delete(id);
        cleanupAbort();
        reject(new Error(`MCP request "${method}" to server "${this.name}" timed out after ${effectiveTimeoutMs}ms`));
      }, effectiveTimeoutMs);

      if (options?.signal) {
        options.signal.addEventListener('abort', onAbort, { once: true });
      }

      // 先登记回调再写入 stdin，避免响应先到而找不到等待者。
      this.pendingRequests.set(id, {
        resolve: (value) => {
          if (settled) return;
          settled = true;
          cleanupAbort();
          resolve(value);
        },
        reject: (err) => {
          if (settled) return;
          settled = true;
          cleanupAbort();
          reject(err);
        },
        timer,
        cleanupAbort,
      });

      // 换行分隔 JSON-RPC，write 末尾带 '\n'，严禁 Content-Length 帧
      const payload = JSON.stringify({
        jsonrpc: '2.0',
        id,
        method,
        params: params ?? {},
      }) + '\n';

      this.child!.stdin!.write(payload, (writeErr) => {
        if (writeErr && !settled) {
          settled = true;
          clearTimeout(timer);
          this.pendingRequests.delete(id);
          cleanupAbort();
          reject(new Error(`Failed to write to MCP server "${this.name}" stdin: ${writeErr.message}`));
        }
      });
    });
  }

  private sendStdioNotification(method: string, params?: unknown): Promise<void> {
    if (!this.child || !this.child.stdin || this.child.stdin.destroyed) {
      throw new Error(`MCP server "${this.name}" process is not running or stdin is closed`);
    }

    return new Promise((resolve, reject) => {
      const payload = JSON.stringify({
        jsonrpc: '2.0',
        method,
        params: params ?? {},
      }) + '\n';

      this.child!.stdin!.write(payload, (writeErr) => {
        if (writeErr) {
          reject(new Error(`Failed to write notification to MCP server "${this.name}": ${writeErr.message}`));
        } else {
          resolve();
        }
      });
    });
  }

  private async closeStdio(): Promise<void> {
    this.isShuttingDownChild = true;
    const target = this.child;
    this.child = undefined;
    try {
      this.handleProcessTermination(new Error(`MCP server "${this.name}" client closed`));
      if (!target || target.exitCode !== null || target.signalCode !== null) {
        return;
      }

      const graceMs = Math.max(50, this.config.shutdownTimeoutMs ?? 3000);
      await new Promise<void>((resolve) => {
        let settled = false;
        let forceTimer: NodeJS.Timeout | undefined;
        let killTimer: NodeJS.Timeout | undefined;

        const done = () => {
          if (settled) return;
          settled = true;
          if (forceTimer) clearTimeout(forceTimer);
          if (killTimer) clearTimeout(killTimer);
          target.removeListener('exit', done);
          target.removeListener('close', done);
          target.removeListener('error', done);
          resolve();
        };

        target.once('exit', done);
        target.once('close', done);
        target.once('error', done);

        try {
          target.stdin?.end();
        } catch {}
        try {
          target.kill('SIGTERM');
        } catch {
          done();
          return;
        }

        if (target.exitCode !== null || target.signalCode !== null) {
          done();
          return;
        }

        forceTimer = setTimeout(() => {
          if (settled) return;
          if (target.exitCode !== null || target.signalCode !== null) {
            done();
            return;
          }
          try {
            target.kill('SIGKILL');
          } catch {
            done();
            return;
          }
          killTimer = setTimeout(done, 1000);
          killTimer.unref?.();
        }, graceMs);
        forceTimer.unref?.();
      });
    } finally {
      this.isShuttingDownChild = false;
    }
  }

  // ---------------------------------------------------------------------------
  // HTTP 传输实现 (POST JSON-RPC / Streamable HTTP SSE，严禁 spawn)
  // ---------------------------------------------------------------------------

  private async connectHttp(): Promise<void> {
    // 纯远端 HTTP 模式，禁止 spawn 进程，仅做前置状态准备
    this.sessionId = undefined;
  }

  private async sendHttpRequest(
    id: number | string,
    method: string,
    params?: unknown,
    isRetry = false,
    options?: McpCallToolOptions,
  ): Promise<unknown> {
    if (options?.signal?.aborted) {
      throw createMcpAbortError(`MCP request "${method}" to server "${this.name}" was aborted`);
    }

    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      'Accept': 'application/json, text/event-stream',
      ...(this.config.headers ?? {}),
    };

    if (this.sessionId) {
      headers['mcp-session-id'] = this.sessionId;
    }

    const body = JSON.stringify({
      jsonrpc: '2.0',
      id,
      method,
      params: params ?? {},
    });

    const effectiveTimeoutMs = typeof options?.timeoutMs === 'number' && options.timeoutMs > 0
      ? options.timeoutMs
      : this.timeoutMs;
    const controller = new AbortController();
    let callerAborted = false;
    const onCallerAbort = () => {
      callerAborted = true;
      controller.abort(options?.signal?.reason ?? createMcpAbortError(`MCP request "${method}" to server "${this.name}" was aborted`));
    };
    if (options?.signal) {
      options.signal.addEventListener('abort', onCallerAbort, { once: true });
    }
    const timer = setTimeout(() => {
      controller.abort(new Error(`MCP request "${method}" to server "${this.name}" timed out after ${effectiveTimeoutMs}ms`));
    }, effectiveTimeoutMs);

    try {
      const res = await fetch(this.config.url!, {
        method: 'POST',
        headers,
        body,
        signal: controller.signal,
      });

      // Streamable HTTP 规范：已有 session 遇到 404 代表会话已失效，仅允许安全重试时重建会话并重放一次
      if (
        res.status === 404
        && this.sessionId
        && method !== 'initialize'
        && !isRetry
        && !this.isClosed
        && this.reconnectPolicy.enabled
      ) {
        clearTimeout(timer);
        this.sessionId = undefined;
        if (options?.allowRetry === false) {
          throw new Error(`MCP server "${this.name}" session expired (HTTP 404) for non-retryable request "${method}"`);
        }
        await this.establishConnection();
        this.totalReconnects += 1;
        this.lastConnectedAt = new Date().toISOString();
        this.status = 'connected';
        this.isConnected = true;
        return this.sendRawRequest(method, params, true, options);
      }

      // initialize 响应若有 mcp-session-id，后续请求回传该头
      const newSessionId = res.headers.get('mcp-session-id');
      if (newSessionId) {
        this.sessionId = newSessionId;
      }

      if (!res.ok) {
        let errBody = '';
        try {
          errBody = await res.text();
        } catch {}
        throw new Error(`MCP server "${this.name}" HTTP ${res.status}: ${errBody || res.statusText}`);
      }

      const text = await res.text();
      const responseMsg = this.parseHttpResponse(text, id);

      if (responseMsg.error) {
        const errText = responseMsg.error.message || JSON.stringify(responseMsg.error);
        throw new Error(`MCP server "${this.name}" error: ${errText}`);
      }

      return responseMsg.result;
    } catch (err: any) {
      if (callerAborted || options?.signal?.aborted) {
        throw createMcpAbortError(`MCP request "${method}" to server "${this.name}" was aborted`);
      }
      if (err.name === 'AbortError' || controller.signal.aborted) {
        throw new Error(`MCP request "${method}" to server "${this.name}" timed out after ${effectiveTimeoutMs}ms`);
      }
      if (typeof err?.message === 'string' && err.message.startsWith(`MCP request "${method}" to server "${this.name}"`)) {
        throw err;
      }
      throw new Error(`MCP request "${method}" to server "${this.name}" failed: ${err.message}`);
    } finally {
      clearTimeout(timer);
      if (options?.signal) {
        options.signal.removeEventListener('abort', onCallerAbort);
      }
    }
  }

  /** 通知没有 JSON-RPC 响应；网络失败只记录日志，HTTP 状态码也不会在此检查。 */
  private async sendHttpNotification(method: string, params?: unknown): Promise<void> {
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      'Accept': 'application/json, text/event-stream',
      ...(this.config.headers ?? {}),
    };

    if (this.sessionId) {
      headers['mcp-session-id'] = this.sessionId;
    }

    const body = JSON.stringify({
      jsonrpc: '2.0',
      method,
      params: params ?? {},
    });

    const controller = new AbortController();
    const timer = setTimeout(() => {
      controller.abort();
    }, this.timeoutMs);

    try {
      const res = await fetch(this.config.url!, {
        method: 'POST',
        headers,
        body,
        signal: controller.signal,
      });

      const newSessionId = res.headers.get('mcp-session-id');
      if (newSessionId) {
        this.sessionId = newSessionId;
      }
    } catch (err: any) {
      console.error(`[MCP:${this.name}] notification "${method}" failed:`, err.message);
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * 解析已完整读取的 HTTP 响应体：支持标准 JSON 与 SSE 的单行 data JSON。
   * JSON 直接返回；SSE 优先匹配请求 id，找不到时回退到第一个可解析的对象；期间捕获通知帧。
   */
  private parseHttpResponse(text: string, expectedId: number | string): any {
    const trimmed = text.trim();

    // 1. 尝试直接作为标准 JSON 解析
    if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
      try {
        return JSON.parse(trimmed);
      } catch {}
    }

    // 2. 尝试作为 Server-Sent Events (SSE) 流文本解析
    const lines = text.split('\n');
    let fallbackMsg: any;

    for (const line of lines) {
      const trimmedLine = line.trim();
      if (trimmedLine.startsWith('data:')) {
        const dataStr = trimmedLine.slice(5).trim();
        try {
          const parsed = JSON.parse(dataStr);
          if (parsed && typeof parsed === 'object') {
            if (parsed.id === undefined && typeof parsed.method === 'string') {
              this.emitNotification(parsed.method, parsed.params);
              continue;
            }
            if (parsed.id === expectedId) {
              return parsed;
            }
            fallbackMsg = fallbackMsg ?? parsed;
          }
        } catch {}
      }
    }

    if (fallbackMsg) {
      return fallbackMsg;
    }

    throw new Error(`MCP server "${this.name}" returned empty or unparseable response`);
  }

  private async closeHttp(): Promise<void> {
    // 关闭时只断开连接，不要试图杀掉远端已有服务进程
    this.sessionId = undefined;
  }
}
