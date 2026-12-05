import { ConfigService } from '../../../config/config.service';
import {
  McpConfig,
  McpReconnectConfig,
  McpServerConfig,
  McpServerExposeConfig,
  ResolvedMcpReconnectConfig,
} from '../mcp.types';

/**
 * 根配置中与 AI 相关的节点定义
 */
interface AiConfig {
  mcp?: Partial<McpConfig>;
}

const DEFAULT_RECONNECT: ResolvedMcpReconnectConfig = {
  enabled: true,
  maxRetries: 3,
  initialDelayMs: 500,
  maxDelayMs: 10000,
  backoffFactor: 2,
  autoReconnectOnExit: true,
  healthCheckIntervalMs: 0,
};

function positiveIntOr(value: unknown, fallback: number, min = 0): number {
  if (typeof value === 'number' && Number.isFinite(value) && value >= min) {
    return Math.floor(value);
  }
  return fallback;
}

/**
 * 归一化单个 MCP Server 的重连与健康检查配置
 */
export function normalizeMcpReconnectConfig(
  reconnect?: boolean | McpReconnectConfig,
): ResolvedMcpReconnectConfig {
  if (reconnect === false) {
    return {
      ...DEFAULT_RECONNECT,
      enabled: false,
      maxRetries: 0,
      autoReconnectOnExit: false,
    };
  }
  if (!reconnect || reconnect === true) {
    return { ...DEFAULT_RECONNECT };
  }
  const enabled = reconnect.enabled !== false;
  const maxRetries = enabled ? positiveIntOr(reconnect.maxRetries, DEFAULT_RECONNECT.maxRetries, 0) : 0;
  const initialDelayMs = positiveIntOr(reconnect.initialDelayMs, DEFAULT_RECONNECT.initialDelayMs, 10);
  const maxDelayMs = Math.max(
    initialDelayMs,
    positiveIntOr(reconnect.maxDelayMs, DEFAULT_RECONNECT.maxDelayMs, 10),
  );
  const backoffFactor = typeof reconnect.backoffFactor === 'number'
    && Number.isFinite(reconnect.backoffFactor)
    && reconnect.backoffFactor >= 1
    ? reconnect.backoffFactor
    : DEFAULT_RECONNECT.backoffFactor;
  const healthCheckIntervalMs = positiveIntOr(reconnect.healthCheckIntervalMs, 0, 0);

  return {
    enabled: enabled && maxRetries > 0,
    maxRetries,
    initialDelayMs,
    maxDelayMs,
    backoffFactor,
    autoReconnectOnExit: enabled && maxRetries > 0 && reconnect.autoReconnectOnExit !== false,
    healthCheckIntervalMs,
  };
}

/**
 * 读取并校验 ai.mcp 配置
 *
 * 【同构设计与校验规则】
 * 1. 与 load-llm-config 保持同构，通过 ConfigService 读取合并后的全局配置 ai.mcp；
 * 2. 缺省或未配置时，默认返回 { enabled: false, servers: [] }；
 * 3. 校验每个 server 条目：
 *    - 每个 server 必须有 command 或 url 之一；
 *    - 两个都有 → 抛出明确 Error（报错不要猜）；
 *    - 两个都空 → 丢弃该条目；
 *    - 缺少合法 name → 丢弃该条目；
 *    - 保留 name + (command 或 url) 的合法条目（不硬性要求必须有 command）。
 *
 * @param configService 全局配置服务
 * @returns 规范化的 McpConfig
 * @throws 当某个 server 同时配置了 command 和 url 时抛出 Error
 */
export function loadMcpConfig(configService: ConfigService): McpConfig {
  const mcp = configService.get<AiConfig>('ai')?.mcp ?? configService.get<Partial<McpConfig>>('ai.mcp');

  if (!mcp) {
    return { enabled: false, servers: [] };
  }

  const enabled = Boolean(mcp.enabled);
  const rawServers = Array.isArray(mcp.servers) ? mcp.servers : [];

  const validServers: McpServerConfig[] = [];

  for (const server of rawServers) {
    if (!server || typeof server !== 'object') {
      continue;
    }

    const name = typeof server.name === 'string' ? server.name.trim() : '';
    if (!name) {
      continue;
    }

    const hasCommand = typeof server.command === 'string' && server.command.trim().length > 0;
    const hasUrl = typeof server.url === 'string' && server.url.trim().length > 0;

    // 两个都有 → 报错不要猜
    if (hasCommand && hasUrl) {
      throw new Error(`MCP server "${name}" cannot configure both "command" and "url"`);
    }

    // 两个都空 → 丢掉
    if (!hasCommand && !hasUrl) {
      continue;
    }

    // 保留 name + (command 或 url) 的合法条目
    const rawAliases = server.toolAliases;
    let toolAliases: Record<string, string> | undefined;
    if (rawAliases && typeof rawAliases === 'object' && !Array.isArray(rawAliases)) {
      toolAliases = {};
      for (const [remoteName, alias] of Object.entries(rawAliases as Record<string, unknown>)) {
        if (typeof alias === 'string' && alias.trim()) {
          toolAliases[remoteName] = alias.trim();
        }
      }
    }
    validServers.push({
      ...server,
      name,
      ...(server.conflictPolicy === 'namespace' || server.conflictPolicy === 'error'
        ? { conflictPolicy: server.conflictPolicy }
        : {}),
      ...(toolAliases ? { toolAliases } : {}),
      ...(typeof server.toolNameSeparator === 'string' && server.toolNameSeparator
        ? { toolNameSeparator: server.toolNameSeparator }
        : {}),
      ...(typeof server.autoRefreshOnReconnect === 'boolean'
        ? { autoRefreshOnReconnect: server.autoRefreshOnReconnect }
        : {}),
      ...(typeof server.defaultSideEffect === 'boolean'
        ? { defaultSideEffect: server.defaultSideEffect }
        : {}),
      ...(typeof server.defaultRetryable === 'boolean'
        ? { defaultRetryable: server.defaultRetryable }
        : {}),
      ...(Array.isArray(server.readOnlyTools) ? { readOnlyTools: server.readOnlyTools.filter((v): v is string => typeof v === 'string') } : {}),
      ...(Array.isArray(server.sideEffectTools) ? { sideEffectTools: server.sideEffectTools.filter((v): v is string => typeof v === 'string') } : {}),
      ...(Array.isArray(server.retryableTools) ? { retryableTools: server.retryableTools.filter((v): v is string => typeof v === 'string') } : {}),
      ...(Array.isArray(server.nonRetryableTools) ? { nonRetryableTools: server.nonRetryableTools.filter((v): v is string => typeof v === 'string') } : {}),
      ...(server.toolPolicies && typeof server.toolPolicies === 'object' && !Array.isArray(server.toolPolicies)
        ? { toolPolicies: server.toolPolicies }
        : {}),
    });
  }

  return {
    enabled,
    servers: validServers,
    ...(mcp.server && typeof mcp.server === 'object' ? { server: mcp.server } : {}),
  };
}

/**
 * 归一化后的反向 MCP Server 配置
 */
export interface ResolvedMcpServerExposeConfig {
  enabled: boolean;
  name: string;
  version: string;
  instructions?: string;
  exposeSkills: boolean | string[];
  exposeAgents: boolean | string[];
  exposeTools: boolean | string[];
  exposeResources: boolean;
  exposePrompts: boolean;
  toolPrefix: {
    skill: string;
    agent: string;
    tool: string;
  };
  customResources: NonNullable<McpServerExposeConfig['customResources']>;
  customPrompts: NonNullable<McpServerExposeConfig['customPrompts']>;
  tokens: Record<string, import('../../contracts').AgentRunAccess>;
  allowUnauthenticated: boolean;
  sessionTtlMs: number;
}

function normalizeExposeFilter(value: unknown, defaultValue: boolean): boolean | string[] {
  if (Array.isArray(value)) {
    return value.filter((item): item is string => typeof item === 'string' && Boolean(item.trim())).map(item => item.trim());
  }
  if (typeof value === 'boolean') {
    return value;
  }
  return defaultValue;
}

/**
 * 读取并归一化反向 MCP Server 配置 (ai.mcp.server)
 */
export function loadMcpServerConfig(configService?: ConfigService): ResolvedMcpServerExposeConfig {
  const mcp = configService?.get<AiConfig>('ai')?.mcp ?? configService?.get<Partial<McpConfig>>('ai.mcp');
  const raw = mcp?.server && typeof mcp.server === 'object' ? mcp.server : undefined;

  const skillPrefix = typeof raw?.toolPrefix?.skill === 'string' ? raw.toolPrefix.skill : 'skill_';
  const agentPrefix = typeof raw?.toolPrefix?.agent === 'string' ? raw.toolPrefix.agent : 'agent_';
  const toolPrefix = typeof raw?.toolPrefix?.tool === 'string' ? raw.toolPrefix.tool : 'tool_';
  const sessionTtlMs = positiveIntOr(raw?.sessionTtlMs, 30 * 60 * 1000, 1000);

  return {
    enabled: Boolean(raw?.enabled),
    name: typeof raw?.name === 'string' && raw.name.trim() ? raw.name.trim() : 'flicoh-agent',
    version: typeof raw?.version === 'string' && raw.version.trim() ? raw.version.trim() : '1.0.0',
    ...(typeof raw?.instructions === 'string' && raw.instructions.trim()
      ? { instructions: raw.instructions.trim() }
      : {}),
    exposeSkills: normalizeExposeFilter(raw?.exposeSkills, true),
    exposeAgents: normalizeExposeFilter(raw?.exposeAgents, true),
    exposeTools: normalizeExposeFilter(raw?.exposeTools, false),
    exposeResources: raw?.exposeResources !== false,
    exposePrompts: raw?.exposePrompts !== false,
    toolPrefix: {
      skill: skillPrefix,
      agent: agentPrefix,
      tool: toolPrefix,
    },
    customResources: Array.isArray(raw?.customResources) ? raw.customResources : [],
    customPrompts: Array.isArray(raw?.customPrompts) ? raw.customPrompts : [],
    tokens: raw?.tokens && typeof raw.tokens === 'object' ? raw.tokens : {},
    allowUnauthenticated: raw?.allowUnauthenticated === true,
    sessionTtlMs,
  };
}
