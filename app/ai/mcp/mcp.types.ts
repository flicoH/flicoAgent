import type { AgentRunAccess } from '../contracts';
import type { ToolDefinition } from '../tool/tool.interface';

/**
 * MCP 客户端自动重连与健康检查策略
 */
export interface McpReconnectConfig {
  /** 是否启用自动重连（stdio 默认 true，HTTP 404 会话恢复默认 true） */
  enabled?: boolean;
  /** 连续重连最大尝试次数（默认 3；设为 0 禁用自动重连） */
  maxRetries?: number;
  /** 首次重连退避延迟毫秒数（默认 500） */
  initialDelayMs?: number;
  /** 最大重连退避延迟毫秒数（默认 10000） */
  maxDelayMs?: number;
  /** 指数退避倍率（默认 2） */
  backoffFactor?: number;
  /** stdio 子进程异常退出后是否在后台自动拉起（默认 true） */
  autoReconnectOnExit?: boolean;
  /** 可选周期 ping 心跳间隔毫秒数（默认 0 关闭） */
  healthCheckIntervalMs?: number;
}

/**
 * 归一化后的重连配置
 */
export interface ResolvedMcpReconnectConfig {
  enabled: boolean;
  maxRetries: number;
  initialDelayMs: number;
  maxDelayMs: number;
  backoffFactor: number;
  autoReconnectOnExit: boolean;
  healthCheckIntervalMs: number;
}

/**
 * 单个 MCP Server 的配置声明
 *
 * 【传输方式二选一】
 * - stdio：通过 command/args/env/cwd 由框架本地拉起子进程通信；
 * - http：通过 url/headers 连已运行的外部独立 MCP 服务，不拉起子进程。
 */
export interface McpServerConfig {
  /** Server 唯一标识名称 */
  name: string;
  /** 通信或调用超时时间（毫秒） */
  timeoutMs?: number;
  /** stdio 子进程优雅停机等待超时（毫秒，默认 3000；超时后升级 SIGKILL） */
  shutdownTimeoutMs?: number;

  // stdio 本地拉起（与 url 二选一）
  /** 启动命令（例如 node） */
  command?: string;
  /** 命令参数列表 */
  args?: string[];
  /** 环境变量 */
  env?: Record<string, string>;
  /** 子进程运行目录，缺省为 demo 项目根目录 */
  cwd?: string;

  // 远程已有服务（与 command 二选一）
  /** 远程已有服务 URL */
  url?: string;
  /** 传递给远程服务的自定义请求头 */
  headers?: Record<string, string>;
  /** 需要人工审批的工具名称列表 */
  approvalTools?: string[];
  /** 自动重连与健康检查配置（传 false 可显式禁用） */
  reconnect?: boolean | McpReconnectConfig;
  /** 为 true 时启动连接失败仅记录状态而不阻塞应用启动（默认 false） */
  optional?: boolean;
  /** 工具命名空间前缀：true 时自动用 `<server.name><sep><tool>`，字符串时使用自定义前缀 */
  namespace?: string | boolean;
  /** 命名空间分隔符，默认 `'__'` */
  toolNameSeparator?: string;
  /** 远端工具名 -> 本地注册别名的显式映射，避免跨 Server 重名冲突 */
  toolAliases?: Record<string, string>;
  /** 同名冲突处理策略：'error'（默认，严格报错）| 'namespace'（发现冲突时自动加 `<server.name><sep>` 前缀） */
  conflictPolicy?: 'error' | 'namespace';
  /** 重连或收到 `notifications/tools/list_changed` 后是否自动刷新并同步工具清单，默认 true */
  autoRefreshOnReconnect?: boolean;
  /** 该 Server 工具的默认副作用标记（缺省时根据 annotations 判定；未知工具按 true 保守防重放） */
  defaultSideEffect?: boolean;
  /** 该 Server 工具的默认可重试标记（缺省根据 annotations 与 !sideEffect 推导） */
  defaultRetryable?: boolean;
  /** 显式声明为只读（无副作用且可安全重试）的工具名列表 */
  readOnlyTools?: string[];
  /** 显式声明为有副作用的工具名列表 */
  sideEffectTools?: string[];
  /** 显式声明允许在失败/超时/404 时安全重试的工具名列表 */
  retryableTools?: string[];
  /** 显式声明禁止在失败/超时/404 时自动重试的工具名列表 */
  nonRetryableTools?: string[];
  /** 按远端或本地工具名精确配置执行保护策略 */
  toolPolicies?: Record<string, {
    sideEffect?: boolean;
    retryable?: boolean;
    timeoutMs?: number;
    approval?: 'required';
  }>;
}

export interface McpToolSyncSummary {
  added: string[];
  removed: string[];
  updated: string[];
  total: number;
}

export interface McpToolRefreshResult extends McpToolSyncSummary {
  server: string;
  tools: ToolDefinition[];
}

/**
 * 反向 MCP Server 自定义资源定义
 */
export interface McpCustomResource {
  uri: string;
  name: string;
  description?: string;
  mimeType?: string;
  /** 静态文本内容或动态读取函数 */
  text?: string;
  read?: (uri: string, access?: AgentRunAccess) => string | McpReadResourceResult | Promise<string | McpReadResourceResult>;
}

/**
 * 反向 MCP Server 自定义提示词定义
 */
export interface McpCustomPrompt {
  name: string;
  description?: string;
  arguments?: McpPromptArgument[];
  /** 支持 {{argName}} 占位符的模板文本 */
  template?: string;
  /** 动态渲染函数，优先级高于 template */
  render?: (args: Record<string, string>, access?: AgentRunAccess) => McpGetPromptResult | string | Promise<McpGetPromptResult | string>;
}

/**
 * 反向 MCP Server 工具名前缀配置
 */
export interface McpServerToolPrefixConfig {
  /** 暴露 Skill 的工具名前缀，默认 'skill_' */
  skill?: string;
  /** 暴露 Agent 的工具名前缀，默认 'agent_' */
  agent?: string;
  /** 暴露 Builtin Tool 的工具名前缀，默认 'tool_' */
  tool?: string;
}

/**
 * 反向 MCP Server 配置（将框架内 Skill / Agent / RAG / Prompt 暴露为标准 MCP Server）
 */
export interface McpServerExposeConfig {
  /** 是否启用反向 MCP Server（HTTP 端点 /api/ai/mcp 与默认能力暴露），默认 false */
  enabled?: boolean;
  /** MCP initialize 返回的 serverInfo.name，默认 'flicoh-agent' */
  name?: string;
  /** MCP initialize 返回的 serverInfo.version，默认 '1.0.0' */
  version?: string;
  /** 可选服务端说明（initialize.instructions） */
  instructions?: string;
  /** 是否暴露业务 Skill（true 为全部，string[] 为白名单，false 关闭），默认 true */
  exposeSkills?: boolean | string[];
  /** 是否暴露业务 Agent（true 为全部非 delegationOnly Agent，string[] 为白名单，false 关闭），默认 true */
  exposeAgents?: boolean | string[];
  /** 是否暴露框架内置工具（严禁二次暴露 source='mcp' 工具），默认 false */
  exposeTools?: boolean | string[];
  /** 是否通过 resources/* 暴露框架资源（Agent/Skill/Trace/RAG/Wiki），默认 true */
  exposeResources?: boolean;
  /** 是否通过 prompts/* 暴露 Agent 系统提示词与自定义提示词，默认 true */
  exposePrompts?: boolean;
  /** 工具名前缀配置，默认 { skill: 'skill_', agent: 'agent_', tool: 'tool_' } */
  toolPrefix?: McpServerToolPrefixConfig;
  /** 业务自定义 MCP 资源 */
  customResources?: McpCustomResource[];
  /** 业务自定义 MCP 提示词 */
  customPrompts?: McpCustomPrompt[];
  /** 面向标准 MCP HTTP 客户端（Cursor/Claude/McpClient）的静态 Bearer/Token 鉴权表（永不泄露到公开配置接口） */
  tokens?: Record<string, AgentRunAccess>;
  /** 仅本地开发使用：在未配置任何鉴权机制时是否允许无签直连 /api/ai/mcp，默认 false */
  allowUnauthenticated?: boolean;
  /** Streamable HTTP MCP Session 过期毫秒数，默认 30 分钟 */
  sessionTtlMs?: number;
}

/**
 * 全局 ai.mcp 配置结构
 */
export interface McpConfig {
  /** 是否启用 MCP 客户端加载与工具注册 */
  enabled?: boolean;
  /** 外部 MCP Server 客户端配置列表 */
  servers: McpServerConfig[];
  /** 反向 MCP Server 配置 */
  server?: McpServerExposeConfig;
}

/**
 * MCP initialize 返回的服务端能力集
 */
export interface McpServerCapabilities {
  tools?: { listChanged?: boolean; [key: string]: unknown };
  resources?: { subscribe?: boolean; listChanged?: boolean; [key: string]: unknown };
  prompts?: { listChanged?: boolean; [key: string]: unknown };
  logging?: Record<string, unknown>;
  [key: string]: unknown;
}

/**
 * MCP initialize 响应契约
 */
export interface McpInitializeResult {
  protocolVersion: string;
  capabilities?: McpServerCapabilities;
  serverInfo?: {
    name: string;
    version?: string;
  };
  instructions?: string;
}

export interface McpToolAnnotations {
  title?: string;
  readOnlyHint?: boolean;
  destructiveHint?: boolean;
  idempotentHint?: boolean;
  openWorldHint?: boolean;
}

/**
 * MCP tools/list 单项描述契约
 */
export interface McpToolDescriptor {
  /** 工具唯一标识名称 */
  name: string;
  /** 工具功能描述 */
  description?: string;
  /** 工具入参 Schema (JSON Schema) */
  inputSchema?: unknown;
  /** MCP 工具行为标注（只读、破坏性、幂等性等） */
  annotations?: McpToolAnnotations;
}

/**
 * MCP resources/list 单项资源描述契约
 */
export interface McpResourceDescriptor {
  uri: string;
  name: string;
  description?: string;
  mimeType?: string;
  size?: number;
  annotations?: Record<string, unknown>;
}

/**
 * MCP resources/templates/list 单项资源模板契约
 */
export interface McpResourceTemplateDescriptor {
  uriTemplate: string;
  name: string;
  description?: string;
  mimeType?: string;
  annotations?: Record<string, unknown>;
}

/**
 * MCP resources/read 单项资源内容契约
 */
export interface McpResourceContent {
  uri: string;
  mimeType?: string;
  text?: string;
  blob?: string;
}

/**
 * MCP resources/read 响应契约
 */
export interface McpReadResourceResult {
  contents: McpResourceContent[];
}

/**
 * MCP prompts/list 参数定义契约
 */
export interface McpPromptArgument {
  name: string;
  description?: string;
  required?: boolean;
}

/**
 * MCP prompts/list 单项提示词描述契约
 */
export interface McpPromptDescriptor {
  name: string;
  description?: string;
  arguments?: McpPromptArgument[];
}

/**
 * MCP prompts/get 消息内容契约
 */
export type McpPromptMessageContent =
  | { type: 'text'; text: string }
  | { type: 'image'; data: string; mimeType: string }
  | { type: 'resource'; resource: McpResourceContent }
  | Record<string, unknown>;

/**
 * MCP prompts/get 单条消息契约
 */
export interface McpPromptMessage {
  role: 'user' | 'assistant';
  content: McpPromptMessageContent;
}

/**
 * MCP prompts/get 响应契约
 */
export interface McpGetPromptResult {
  description?: string;
  messages: McpPromptMessage[];
}

/**
 * MCP 客户端运行状态枚举
 */
export type McpClientConnectionState =
  | 'idle'
  | 'connecting'
  | 'connected'
  | 'reconnecting'
  | 'disconnected'
  | 'closed';

/**
 * MCP 客户端健康状态快照
 */
export interface McpClientStatus {
  name: string;
  transport: 'stdio' | 'http';
  status: McpClientConnectionState;
  pid?: number;
  sessionId?: string;
  protocolVersion?: string;
  serverInfo?: { name: string; version?: string };
  capabilities?: McpServerCapabilities;
  reconnectAttempts: number;
  totalReconnects: number;
  lastConnectedAt?: string;
  lastDisconnectedAt?: string;
  lastError?: string;
  toolsCount?: number;
  refreshed?: McpToolSyncSummary;
}
