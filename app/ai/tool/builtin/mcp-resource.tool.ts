import type { BuiltinToolFactory } from '../tool.interface';
import { McpLoader } from '../../mcp/mcp.loader';

interface McpResourceToolInput {
  action?: unknown;
  server?: unknown;
  uri?: unknown;
}

/**
 * 框架内置工具：外部 MCP 资源查询与读取 (mcp-resource)
 *
 * 允许在 Agent `tools` 白名单中显式声明 `'mcp-resource'` 后，
 * 发现外部 MCP Server 暴露的 Resources/Templates 并按 URI 读取内容。
 */
const mcpResourceTool: BuiltinToolFactory = ({ moduleRef }) => {
  return {
    name: 'mcp-resource',
    description: '列出或读取已连接 MCP Server 暴露的资源（resources/list、resources/templates/list 与 resources/read）。',
    source: 'builtin',
    sideEffect: false,
    retryable: true,
    inputSchema: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['list', 'read'],
          description: '操作类型：list 列出可用资源，read 按 URI 读取资源内容',
        },
        server: {
          type: 'string',
          description: '目标 MCP Server 名称（read 必填；list 可选，不填时聚合所有 Server）',
        },
        uri: {
          type: 'string',
          description: '待读取的资源 URI（action=read 时必填）',
        },
      },
      required: ['action'],
      additionalProperties: false,
    },
    async execute(rawInput: unknown): Promise<unknown> {
      const input = (rawInput && typeof rawInput === 'object' ? rawInput : {}) as McpResourceToolInput;
      const loader = moduleRef.get(McpLoader, { strict: false });
      if (!loader) {
        throw new Error('McpLoader is not available in moduleRef');
      }

      const action = typeof input.action === 'string' ? input.action.trim() : '';
      const server = typeof input.server === 'string' && input.server.trim() ? input.server.trim() : undefined;

      if (action === 'list') {
        const [resources, templates] = await Promise.all([
          loader.listResources(server),
          loader.listResourceTemplates(server),
        ]);
        return { resources, templates };
      }

      if (action === 'read') {
        if (!server) {
          throw new Error('mcp-resource action "read" requires a non-empty server');
        }
        const uri = typeof input.uri === 'string' ? input.uri.trim() : '';
        if (!uri) {
          throw new Error('mcp-resource action "read" requires a non-empty uri');
        }
        const result = await loader.readResource(server, uri);
        return { server, uri, ...result };
      }

      throw new Error(`Unsupported mcp-resource action "${action}"`);
    },
  };
};

export default mcpResourceTool;
