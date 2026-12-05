import { Injectable, Optional } from '@nestjs/common';
import { ConfigService } from '../../config/config.service';
import type { ExecutionContext } from '../tool/execution-context';
import { ToolDefinition } from '../tool/tool.interface';
import { ToolRegistryService } from '../tool/tool-registry.service';
import { loadMcpConfig } from './internal/load-mcp-config';
import { McpClient, McpToolExecutionError } from './mcp.client';
import {
  McpClientStatus,
  McpGetPromptResult,
  McpPromptDescriptor,
  McpReadResourceResult,
  McpResourceDescriptor,
  McpResourceTemplateDescriptor,
  McpServerConfig,
  McpToolDescriptor,
  McpToolRefreshResult,
} from './mcp.types';

export interface ServerResourceItem {
  server: string;
  resource: McpResourceDescriptor;
}

export interface ServerResourceTemplateItem {
  server: string;
  template: McpResourceTemplateDescriptor;
}

export interface ServerPromptItem {
  server: string;
  prompt: McpPromptDescriptor;
}

export interface McpPingResult {
  server: string;
  ok: boolean;
  latencyMs: number;
  status: McpClientStatus;
}

/**
 * MCP 加载器服务 (McpLoader)
 *
 * 【架构职责】
 * 负责解析配置并自动加载/连接指定的外部 MCP Server：
 * 1. 从 ConfigService 中读取合并后的 ai.mcp 配置；
 * 2. enabled=false 或 servers 为空时安全短路，返回空数组；
 * 3. 对每个合法 Server 实例化 McpClient，触发 connect 握手与 listTools 发现（支持 optional 降级）；
 * 4. 将发现的 MCP 工具按规范适配为框架统一的 ToolDefinition (source: 'mcp')；
 * 5. 提供跨 Server 的状态观测、健康检查（ping）、重连、Resources 读取与 Prompts 渲染代理。
 */
function resolveMcpToolPolicy(
  server: McpServerConfig,
  desc: McpToolDescriptor,
  registeredName: string,
  approvalSet: ReadonlySet<string>,
): { sideEffect: boolean; retryable: boolean; timeoutMs?: number; approval?: 'required' } {
  const policyOverride = server.toolPolicies?.[desc.name] ?? server.toolPolicies?.[registeredName];
  const readOnlySet = new Set(Array.isArray(server.readOnlyTools) ? server.readOnlyTools : []);
  const sideEffectSet = new Set(Array.isArray(server.sideEffectTools) ? server.sideEffectTools : []);
  const retryableSet = new Set(Array.isArray(server.retryableTools) ? server.retryableTools : []);
  const nonRetryableSet = new Set(Array.isArray(server.nonRetryableTools) ? server.nonRetryableTools : []);

  const hasName = (set: ReadonlySet<string>) => set.has(desc.name) || set.has(registeredName);
  const needsApproval = policyOverride?.approval === 'required' || hasName(approvalSet);

  let sideEffect: boolean;
  if (typeof policyOverride?.sideEffect === 'boolean') {
    sideEffect = policyOverride.sideEffect;
  } else if (hasName(sideEffectSet)) {
    sideEffect = true;
  } else if (hasName(readOnlySet)) {
    sideEffect = false;
  } else if (needsApproval) {
    sideEffect = true;
  } else if (desc.annotations?.readOnlyHint === true) {
    sideEffect = false;
  } else if (desc.annotations?.destructiveHint === true) {
    sideEffect = true;
  } else if (typeof server.defaultSideEffect === 'boolean') {
    sideEffect = server.defaultSideEffect;
  } else {
    // 远端 MCP 工具默认按潜在有副作用保守对待，除非显式声明 readOnlyHint / readOnlyTools
    sideEffect = true;
  }

  let retryable: boolean;
  if (typeof policyOverride?.retryable === 'boolean') {
    retryable = policyOverride.retryable;
  } else if (hasName(nonRetryableSet)) {
    retryable = false;
  } else if (hasName(retryableSet)) {
    retryable = true;
  } else if (desc.annotations?.idempotentHint === true || desc.annotations?.readOnlyHint === true) {
    retryable = true;
  } else if (typeof server.defaultRetryable === 'boolean') {
    retryable = server.defaultRetryable;
  } else {
    retryable = !sideEffect;
  }

  const timeoutMs = typeof policyOverride?.timeoutMs === 'number' && policyOverride.timeoutMs > 0
    ? policyOverride.timeoutMs
    : server.timeoutMs;

  return {
    sideEffect,
    retryable,
    ...(timeoutMs !== undefined ? { timeoutMs } : {}),
    ...(needsApproval ? { approval: 'required' as const } : {}),
  };
}

function extractMcpToolErrorMessage(result: Record<string, unknown>, serverName: string, toolName: string): string {
  if (Array.isArray(result.content)) {
    const texts = result.content
      .map((item) => {
        if (item && typeof item === 'object' && typeof (item as { text?: unknown }).text === 'string') {
          return ((item as { text: string }).text).trim();
        }
        return '';
      })
      .filter(Boolean);
    if (texts.length > 0) {
      return texts.join('\n');
    }
  }
  if (typeof result.message === 'string' && result.message.trim()) {
    return result.message.trim();
  }
  if (typeof result.error === 'string' && result.error.trim()) {
    return result.error.trim();
  }
  return `MCP tool "${toolName}" on server "${serverName}" returned an error result`;
}

function toolSignature(tool: ToolDefinition): string {
  return JSON.stringify({
    description: tool.description ?? '',
    inputSchema: tool.inputSchema ?? null,
    approval: tool.approval ?? null,
    sideEffect: tool.sideEffect ?? null,
    retryable: tool.retryable ?? null,
    timeoutMs: tool.timeoutMs ?? null,
    mcpRemoteName: tool.mcpRemoteName ?? tool.name,
  });
}

function resolveRegisteredToolName(
  server: McpServerConfig,
  remoteName: string,
  otherServerToolNames: ReadonlySet<string>,
): string {
  const alias = server.toolAliases?.[remoteName];
  if (typeof alias === 'string' && alias.trim()) {
    return alias.trim();
  }
  const sep = typeof server.toolNameSeparator === 'string' && server.toolNameSeparator
    ? server.toolNameSeparator
    : '__';
  if (server.namespace === true) {
    return `${server.name}${sep}${remoteName}`;
  }
  if (typeof server.namespace === 'string' && server.namespace.trim()) {
    return `${server.namespace.trim()}${sep}${remoteName}`;
  }
  if (server.conflictPolicy === 'namespace' && otherServerToolNames.has(remoteName)) {
    return `${server.name}${sep}${remoteName}`;
  }
  return remoteName;
}

@Injectable()
export class McpLoader {
  private readonly clients: McpClient[] = [];
  private readonly clientMap = new Map<string, McpClient>();
  private readonly serverConfigMap = new Map<string, McpServerConfig>();
  private readonly serverToolMap = new Map<string, ToolDefinition[]>();
  private readonly cleanupListeners: Array<() => void> = [];
  private readonly inFlightRefreshes = new Map<string, Promise<McpToolRefreshResult>>();
  private boundToolRegistry?: ToolRegistryService;

  constructor(
    private readonly configService: ConfigService,
    @Optional() toolRegistry?: ToolRegistryService,
  ) {
    this.boundToolRegistry = toolRegistry;
  }

  bindToolRegistry(toolRegistry: ToolRegistryService): void {
    this.boundToolRegistry = toolRegistry;
  }

  /**
   * 获取所有活跃的 MCP 客户端列表
   */
  getClients(): McpClient[] {
    return [...this.clients];
  }

  /**
   * 按名称获取单个 MCP 客户端实例
   */
  getClient(serverName: string): McpClient | undefined {
    return this.clientMap.get(serverName);
  }

  /**
   * 获取按 Server 分组的工具映射表
   */
  getServerToolMap(): Map<string, ToolDefinition[]> {
    return this.serverToolMap;
  }

  /**
   * 列出所有已加载外部 MCP Server 的实时状态快照
   */
  listServers(): McpClientStatus[] {
    return this.clients.map((client) => ({
      ...client.getStatus(),
      toolsCount: this.serverToolMap.get(client.getServerName())?.length ?? 0,
    }));
  }

  /**
   * 执行 MCP Server 配置加载、连接握手与 Tool 适配
   *
   * @returns 适配包装后的全量 ToolDefinition 列表
   */
  async load(): Promise<ToolDefinition[]> {
    const config = loadMcpConfig(this.configService);

    // enabled=false 或 servers 空 → 返回 []
    if (!config.enabled || !config.servers || config.servers.length === 0) {
      return [];
    }

    for (const cleanup of this.cleanupListeners) {
      cleanup();
    }
    this.cleanupListeners.length = 0;

    const allTools: ToolDefinition[] = [];
    this.serverToolMap.clear();
    this.serverConfigMap.clear();
    const otherServerToolNames = new Set<string>(this.boundToolRegistry?.listNames() ?? []);

    for (const server of config.servers) {
      const client = new McpClient(server);
      this.clients.push(client);
      this.clientMap.set(server.name, client);
      this.serverConfigMap.set(server.name, server);

      this.attachClientDiscoveryListeners(client, server);

      try {
        // 连接并完成握手
        await client.connect();

        // 拉取工具清单并适配为统一 ToolDefinition（含命名空间/别名解析）
        const descriptors = await client.listTools();
        const serverTools = this.adaptServerTools(client, server, descriptors, otherServerToolNames);
        for (const tool of serverTools) {
          otherServerToolNames.add(tool.name);
          allTools.push(tool);
        }

        this.serverToolMap.set(server.name, serverTools);
      } catch (error) {
        if (server.optional) {
          const message = error instanceof Error ? error.message : String(error);
          console.warn(`[McpLoader] optional MCP server "${server.name}" failed to load: ${message}`);
          this.serverToolMap.set(server.name, []);
          continue;
        }
        throw error;
      }
    }

    return allTools;
  }

  private collectOtherServerToolNames(excludeServerName: string): Set<string> {
    const taken = new Set<string>();
    if (this.boundToolRegistry) {
      for (const tool of this.boundToolRegistry.list()) {
        if (!tool.mcpServer || tool.mcpServer !== excludeServerName) {
          taken.add(tool.name);
        }
      }
    }
    for (const [serverName, tools] of this.serverToolMap.entries()) {
      if (serverName === excludeServerName) continue;
      for (const tool of tools) {
        taken.add(tool.name);
      }
    }
    return taken;
  }

  private adaptServerTools(
    client: McpClient,
    server: McpServerConfig,
    descriptors: McpToolDescriptor[],
    otherServerToolNames: ReadonlySet<string>,
  ): ToolDefinition[] {
    const approvalSet = new Set(Array.isArray(server.approvalTools) ? server.approvalTools : []);
    const seenInServer = new Set<string>();
    const serverTools: ToolDefinition[] = [];
    for (const desc of descriptors) {
      const registeredName = resolveRegisteredToolName(server, desc.name, otherServerToolNames);
      if (seenInServer.has(registeredName)) {
        throw new Error(`Duplicate resolved tool name "${registeredName}" within MCP server "${server.name}"`);
      }
      seenInServer.add(registeredName);
      const policy = resolveMcpToolPolicy(server, desc, registeredName, approvalSet);
      const toolDef: ToolDefinition = {
        name: registeredName,
        ...(policy.approval ? { approval: policy.approval } : {}),
        description: desc.description ?? '',
        inputSchema: desc.inputSchema ?? {},
        sideEffect: policy.sideEffect,
        retryable: policy.retryable,
        ...(policy.timeoutMs !== undefined ? { timeoutMs: policy.timeoutMs } : {}),
        source: 'mcp',
        mcpServer: server.name,
        mcpRemoteName: desc.name,
        execute: async (input: unknown, context?: ExecutionContext) => {
          const result = await client.callTool(desc.name, input, {
            signal: context?.signal,
            timeoutMs: context?.timeoutMs ?? policy.timeoutMs,
            allowRetry: policy.retryable,
          });
          if (result && typeof result === 'object' && (result as { isError?: unknown }).isError === true) {
            throw new McpToolExecutionError(
              server.name,
              desc.name,
              extractMcpToolErrorMessage(result as Record<string, unknown>, server.name, desc.name),
              result,
            );
          }
          return result;
        },
      };
      serverTools.push(toolDef);
    }
    return serverTools;
  }

  private attachClientDiscoveryListeners(client: McpClient, server: McpServerConfig): void {
    const autoRefresh = server.autoRefreshOnReconnect !== false;
    if (autoRefresh && typeof client.onReconnect === 'function') {
      const unsub = client.onReconnect(() => {
        void this.refreshServerTools(server.name).catch((error) => {
          const message = error instanceof Error ? error.message : String(error);
          console.warn(`[McpLoader] auto-refresh after reconnect failed for "${server.name}": ${message}`);
        });
      });
      this.cleanupListeners.push(unsub);
    }
    if (typeof client.onNotification === 'function') {
      const unsub = client.onNotification((method) => {
        if (method === 'notifications/tools/list_changed') {
          void this.refreshServerTools(server.name).catch((error) => {
            const message = error instanceof Error ? error.message : String(error);
            console.warn(`[McpLoader] tools/list_changed refresh failed for "${server.name}": ${message}`);
          });
        }
      });
      this.cleanupListeners.push(unsub);
    }
  }

  /**
   * 重新从指定 MCP Server 拉取最新工具清单，计算新增/移除/Schema 变更并同步到 ToolRegistryService。
   */
  refreshServerTools(serverName: string): Promise<McpToolRefreshResult> {
    const cleanName = typeof serverName === 'string' ? serverName.trim() : '';
    const existing = cleanName ? this.inFlightRefreshes.get(cleanName) : undefined;
    if (existing) {
      return existing;
    }

    const task = (async (): Promise<McpToolRefreshResult> => {
      const client = this.requireClient(cleanName);
      const server = this.serverConfigMap.get(cleanName) ?? { name: cleanName };
      const descriptors = await client.listTools();
      const otherNames = this.collectOtherServerToolNames(cleanName);
      const nextTools = this.adaptServerTools(client, server, descriptors, otherNames);
      const previousTools = this.serverToolMap.get(cleanName) ?? [];

      const prevByName = new Map(previousTools.map(tool => [tool.name, tool]));
      const nextByName = new Map(nextTools.map(tool => [tool.name, tool]));
      const removed = previousTools.filter(tool => !nextByName.has(tool.name)).map(tool => tool.name);
      const added = nextTools.filter(tool => !prevByName.has(tool.name)).map(tool => tool.name);
      const updated = nextTools
        .filter((tool) => {
          const prev = prevByName.get(tool.name);
          return Boolean(prev && toolSignature(prev) !== toolSignature(tool));
        })
        .map(tool => tool.name);

      this.serverToolMap.set(cleanName, nextTools);
      if (this.boundToolRegistry) {
        this.boundToolRegistry.syncServerTools(cleanName, nextTools, previousTools.map(tool => tool.name));
      }

      return {
        server: cleanName,
        added,
        removed,
        updated,
        total: nextTools.length,
        tools: nextTools,
      };
    })().finally(() => {
      if (cleanName) {
        this.inFlightRefreshes.delete(cleanName);
      }
    });

    if (cleanName) {
      this.inFlightRefreshes.set(cleanName, task);
    }
    return task;
  }

  /**
   * 聚合查询指定或全部 MCP Server 的资源清单 (resources/list)
   */
  async listResources(serverName?: string): Promise<ServerResourceItem[]> {
    if (serverName) {
      const client = this.requireClient(serverName);
      const resources = await client.listResources();
      return resources.map(resource => ({ server: serverName, resource }));
    }

    const items: ServerResourceItem[] = [];
    for (const client of this.clients) {
      try {
        const resources = await client.listResources();
        for (const resource of resources) {
          items.push({ server: client.getServerName(), resource });
        }
      } catch {
        // 部分 MCP Server 未实现 resources 能力或暂未就绪，聚合列表时安全跳过
      }
    }
    return items;
  }

  /**
   * 聚合查询指定或全部 MCP Server 的资源 URI 模板 (resources/templates/list)
   */
  async listResourceTemplates(serverName?: string): Promise<ServerResourceTemplateItem[]> {
    if (serverName) {
      const client = this.requireClient(serverName);
      const templates = await client.listResourceTemplates();
      return templates.map(template => ({ server: serverName, template }));
    }

    const items: ServerResourceTemplateItem[] = [];
    for (const client of this.clients) {
      try {
        const templates = await client.listResourceTemplates();
        for (const template of templates) {
          items.push({ server: client.getServerName(), template });
        }
      } catch {
        // 聚合场景安全跳过不支持 templates 的 Server
      }
    }
    return items;
  }

  /**
   * 读取指定 MCP Server 上的资源内容 (resources/read)
   */
  async readResource(serverName: string, uri: string): Promise<McpReadResourceResult> {
    const client = this.requireClient(serverName);
    return client.readResource(uri);
  }

  /**
   * 聚合查询指定或全部 MCP Server 的提示词列表 (prompts/list)
   */
  async listPrompts(serverName?: string): Promise<ServerPromptItem[]> {
    if (serverName) {
      const client = this.requireClient(serverName);
      const prompts = await client.listPrompts();
      return prompts.map(prompt => ({ server: serverName, prompt }));
    }

    const items: ServerPromptItem[] = [];
    for (const client of this.clients) {
      try {
        const prompts = await client.listPrompts();
        for (const prompt of prompts) {
          items.push({ server: client.getServerName(), prompt });
        }
      } catch {
        // 聚合场景安全跳过不支持 prompts 的 Server
      }
    }
    return items;
  }

  /**
   * 从指定 MCP Server 获取/渲染提示词 (prompts/get)
   */
  async getPrompt(
    serverName: string,
    promptName: string,
    args?: Record<string, string>,
  ): Promise<McpGetPromptResult> {
    const client = this.requireClient(serverName);
    return client.getPrompt(promptName, args);
  }

  /**
   * 对指定 MCP Server 执行 ping 健康检查
   */
  async pingServer(serverName: string): Promise<McpPingResult> {
    const client = this.requireClient(serverName);
    const start = Date.now();
    await client.ping();
    return {
      server: serverName,
      ok: true,
      latencyMs: Date.now() - start,
      status: {
        ...client.getStatus(),
        toolsCount: this.serverToolMap.get(serverName)?.length ?? 0,
      },
    };
  }

  /**
   * 手动触发指定 MCP Server 重连，并在开启 autoRefreshOnReconnect 时重新发现并同步最新工具清单
   */
  async reconnectServer(serverName: string): Promise<McpClientStatus> {
    const client = this.requireClient(serverName);
    await client.reconnect();
    const serverCfg = this.serverConfigMap.get(serverName);
    let refreshedSummary: McpClientStatus['refreshed'];
    if (serverCfg?.autoRefreshOnReconnect !== false) {
      const refreshed = await this.refreshServerTools(serverName);
      refreshedSummary = {
        added: refreshed.added,
        removed: refreshed.removed,
        updated: refreshed.updated,
        total: refreshed.total,
      };
    }
    return {
      ...client.getStatus(),
      toolsCount: this.serverToolMap.get(serverName)?.length ?? 0,
      ...(refreshedSummary ? { refreshed: refreshedSummary } : {}),
    };
  }

  /**
   * 关闭所有 MCP 客户端连接并释放资源
   */
  async closeAll(): Promise<void> {
    for (const cleanup of this.cleanupListeners) {
      cleanup();
    }
    this.cleanupListeners.length = 0;
    for (const client of this.clients) {
      try {
        await client.close();
      } catch (err: any) {
        console.error(`[McpLoader] error closing client "${client.getServerName()}":`, err.message);
      }
    }
    this.clients.length = 0;
    this.clientMap.clear();
    this.serverConfigMap.clear();
    this.serverToolMap.clear();
    this.inFlightRefreshes.clear();
  }

  private requireClient(serverName: string): McpClient {
    const trimmed = typeof serverName === 'string' ? serverName.trim() : '';
    const client = trimmed ? this.clientMap.get(trimmed) : undefined;
    if (!client) {
      throw new Error(`MCP server "${serverName}" is not registered`);
    }
    return client;
  }
}
