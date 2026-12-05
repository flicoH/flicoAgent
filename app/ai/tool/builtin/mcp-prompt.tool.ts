import type { BuiltinToolFactory } from '../tool.interface';
import { McpLoader } from '../../mcp/mcp.loader';

interface McpPromptToolInput {
  action?: unknown;
  server?: unknown;
  name?: unknown;
  arguments?: unknown;
}

/**
 * 框架内置工具：外部 MCP 提示词发现与渲染 (mcp-prompt)
 *
 * 允许在 Agent `tools` 白名单中显式声明 `'mcp-prompt'` 后，
 * 列出外部 MCP Server 暴露的 Prompts 并按参数渲染返回消息模板。
 */
const mcpPromptTool: BuiltinToolFactory = ({ moduleRef }) => {
  return {
    name: 'mcp-prompt',
    description: '列出或获取已连接 MCP Server 暴露的提示词模板（prompts/list 与 prompts/get）。',
    source: 'builtin',
    sideEffect: false,
    retryable: true,
    inputSchema: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['list', 'get'],
          description: '操作类型：list 列出可用提示词，get 按名称与参数渲染提示词',
        },
        server: {
          type: 'string',
          description: '目标 MCP Server 名称（get 必填；list 可选，不填时聚合所有 Server）',
        },
        name: {
          type: 'string',
          description: '待获取的提示词名称（action=get 时必填）',
        },
        arguments: {
          type: 'object',
          additionalProperties: { type: 'string' },
          description: '传递给 prompts/get 的键值参数字典（可选）',
        },
      },
      required: ['action'],
      additionalProperties: false,
    },
    async execute(rawInput: unknown): Promise<unknown> {
      const input = (rawInput && typeof rawInput === 'object' ? rawInput : {}) as McpPromptToolInput;
      const loader = moduleRef.get(McpLoader, { strict: false });
      if (!loader) {
        throw new Error('McpLoader is not available in moduleRef');
      }

      const action = typeof input.action === 'string' ? input.action.trim() : '';
      const server = typeof input.server === 'string' && input.server.trim() ? input.server.trim() : undefined;

      if (action === 'list') {
        const prompts = await loader.listPrompts(server);
        return { prompts };
      }

      if (action === 'get') {
        if (!server) {
          throw new Error('mcp-prompt action "get" requires a non-empty server');
        }
        const name = typeof input.name === 'string' ? input.name.trim() : '';
        if (!name) {
          throw new Error('mcp-prompt action "get" requires a non-empty name');
        }
        let args: Record<string, string> | undefined;
        if (input.arguments !== undefined) {
          if (!input.arguments || typeof input.arguments !== 'object' || Array.isArray(input.arguments)) {
            throw new Error('mcp-prompt arguments must be a string dictionary');
          }
          args = {};
          for (const [key, value] of Object.entries(input.arguments as Record<string, unknown>)) {
            args[key] = typeof value === 'string' ? value : String(value ?? '');
          }
        }
        const result = await loader.getPrompt(server, name, args);
        return { server, name, ...result };
      }

      throw new Error(`Unsupported mcp-prompt action "${action}"`);
    },
  };
};

export default mcpPromptTool;
