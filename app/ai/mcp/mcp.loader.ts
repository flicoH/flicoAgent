import { Injectable } from '@nestjs/common';
import { ConfigService } from '../../config/config.service';
import { ToolDefinition } from '../tool/tool.interface';
import { loadMcpConfig } from './internal/load-mcp-config';
import { McpClient } from './mcp.client';
import {
  McpClientStatus,
  McpGetPromptResult,
  McpPromptDescriptor,
  McpReadResourceResult,
  McpResourceDescriptor,
  McpResourceTemplateDescriptor,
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
@Injectable()
export class McpLoader {
  private readonly clients: McpClient[] = [];
  private readonly clientMap = new Map<string, McpClient>();
  private readonly serverToolMap = new Map<string, ToolDefinition[]>();

  constructor(private readonly configService: ConfigService) {}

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

    const allTools: ToolDefinition[] = [];
    this.serverToolMap.clear();

    for (const server of config.servers) {
      const client = new McpClient(server);
      this.clients.push(client);
      this.clientMap.set(server.name, client);

      try {
        // 连接并完成握手
        await client.connect();

        // 拉取工具清单
        const descriptors = await client.listTools();

        // 每个 MCP tool 适配为 ToolDefinition
        const approvalSet = new Set(Array.isArray(server.approvalTools) ? server.approvalTools : []);
        const serverTools: ToolDefinition[] = [];
        for (const desc of descriptors) {
          const toolDef: ToolDefinition = {
            name: desc.name,
            ...(approvalSet.has(desc.name) ? { approval: 'required' as const } : {}),
            description: desc.description ?? '',
            inputSchema: desc.inputSchema ?? {},
            source: 'mcp', // 必填，禁止默认 builtin
            execute: async (input: unknown) => {
              return client.callTool(desc.name, input);
            },
          };

          serverTools.push(toolDef);
          allTools.push(toolDef);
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
   * 手动触发指定 MCP Server 重连并返回最新健康状态
   */
  async reconnectServer(serverName: string): Promise<McpClientStatus> {
    const client = this.requireClient(serverName);
    await client.reconnect();
    return {
      ...client.getStatus(),
      toolsCount: this.serverToolMap.get(serverName)?.length ?? 0,
    };
  }

  /**
   * 关闭所有 MCP 客户端连接并释放资源
   */
  async closeAll(): Promise<void> {
    for (const client of this.clients) {
      try {
        await client.close();
      } catch (err: any) {
        console.error(`[McpLoader] error closing client "${client.getServerName()}":`, err.message);
      }
    }
    this.clients.length = 0;
    this.clientMap.clear();
    this.serverToolMap.clear();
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
