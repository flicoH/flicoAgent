import type { AccessPolicyStore } from '../ai/access/access-policy.interface';
import type { NonceStoreOptions } from '../ai/access/nonce-store';
import type { AgentRunAccess, BusinessIdentity, EmbeddingProvider, LlmProvider } from '../ai/contracts';
import type { GuardrailConfig } from '../ai/guardrail/guardrail.interface';
import type { McpConfig } from '../ai/mcp/mcp.types';
import type { LongTermMemoryOptions } from '../ai/memory/long-term-memory.interface';
import type { ObservabilityOptions } from '../ai/observability/observability.interface';
import type { RagOptions } from '../ai/rag/rag.interface';
import type { RedisLikeClient } from '../ai/store/reference/redis-store';
import type { MemoryStore, TraceStore, VectorStore } from '../ai/store/store.interface';
import type { TriggersOptions } from '../ai/trigger/trigger.interface';
import type { ConfigService } from './config.service';

export interface LlmGenerationOptions {
  /** 采样温度，默认 0 */
  temperature?: number;
  /** 单次生成最大输出 token 数 */
  maxTokens?: number;
  /** 核采样概率阈值 (0, 1] */
  topP?: number;
  /** 单次模型请求超时时间（毫秒） */
  timeoutMs?: number;
  /** timeoutMs 的别名 */
  timeout?: number;
  /** 单模型 SDK 内部最大重试次数；无 fallbacks 时默认 2，有 fallbacks 时默认 0 */
  maxRetries?: number;
}

export interface LlmCircuitBreakerOptions {
  /** 是否启用模型级熔断器 */
  enabled?: boolean;
  /** 触发熔断的连续可重试失败次数阈值，默认 3 */
  failureThreshold?: number;
  /** 熔断打开后的冷却时间（毫秒），默认 30000 */
  cooldownMs?: number;
  /** 半开状态允许并发探测的请求数，默认 1 */
  halfOpenMaxCalls?: number;
}

export interface LlmModelPricing {
  /** 每百万输入 Token 单价（优先于 inputPer1k） */
  inputPerMillion?: number;
  /** 每百万输出 Token 单价（优先于 outputPer1k） */
  outputPerMillion?: number;
  /** 每千输入 Token 单价别名 */
  inputPer1k?: number;
  /** 每千输出 Token 单价别名 */
  outputPer1k?: number;
  /** 货币单位，默认 'USD'（如 'CNY' / 'USD'） */
  currency?: string;
}

export interface LlmModelOptions extends LlmGenerationOptions {
  provider?: string;
  baseURL?: string;
  model?: string;
  apiKey?: string;
  /** 模型级备用模型注册名链（按顺序切备） */
  fallbacks?: string[];
  /** 流式调用时是否向 OpenAI-compatible 网关请求 usage 统计（默认 true） */
  streamUsage?: boolean;
  /** 模型单价配置（用于自动折算运行费用） */
  pricing?: LlmModelPricing;
  use?: LlmProvider | (new (config: LlmModelOptions) => LlmProvider);
}

export interface LlmOptions extends LlmGenerationOptions {
  default?: string;
  /** 全局默认备用模型注册名链 */
  fallbacks?: string[];
  /** 模型级熔断器配置 */
  circuitBreaker?: LlmCircuitBreakerOptions;
  /** 按模型注册名或底层模型名映射的单价表 */
  pricing?: Record<string, LlmModelPricing>;
  models?: Record<string, LlmModelOptions>;
}

export interface EmbeddingModelOptions {
  provider?: string;
  baseURL?: string;
  model?: string;
  apiKey?: string;
  batchSize?: number;
  maxRetries?: number;
  use?: EmbeddingProvider | (new (config: EmbeddingModelOptions) => EmbeddingProvider);
}

export interface EmbeddingOptions extends EmbeddingModelOptions {
  default?: string;
  models?: Record<string, EmbeddingModelOptions>;
}

export type VectorStoreDriver = 'file' | 'mysql' | 'qdrant';
export type TraceStoreDriver = 'file' | 'mysql' | 'redis';
export type MemoryStoreDriver = 'file' | 'mysql' | 'postgres' | 'pgsql' | 'postgresql' | 'redis';

export interface TraceStoreOptions {
  driver?: TraceStoreDriver;
  path?: string;
  namespace?: string;
  prefix?: string;
  ttlMs?: number;
  lockTtlMs?: number;
  lockRenewIntervalMs?: number;
  lockTimeoutMs?: number;
  lockTimeoutSeconds?: number;
  client?: RedisLikeClient;
  use?: TraceStore | ((config: ConfigService) => TraceStore | Promise<TraceStore>);
}

export interface VectorStoreOptions {
  driver?: VectorStoreDriver;
  path?: string;
  fixturesPath?: string;
  namespace?: string;
  url?: string;
  apiKey?: string;
  dimensions?: number;
  use?: VectorStore | ((config: ConfigService) => VectorStore | Promise<VectorStore>);
}

export interface MemorySummarizationOptions {
  /** 是否启用超长会话自动摘要压缩，默认 false */
  enabled?: boolean;
  /** 摘要压缩使用的模型注册名（对应 ai.llm.models 中的 key），缺省沿用 ai.llm.default */
  model?: string;
  /** 触发摘要压缩的估算 Token 阈值；未配置时优先取 maxContextTokens，否则默认 4000 */
  triggerTokens?: number;
  /** 压缩时原样保留的最新消息条数，默认 6（最小 2） */
  keepRecentMessages?: number;
  /** 单份历史摘要最大字符数，默认 2000 */
  maxSummaryChars?: number;
}

export interface MemoryStoreOptions {
  driver?: MemoryStoreDriver;
  path?: string;
  namespace?: string;
  prefix?: string;
  ttlMs?: number;
  lockTtlMs?: number;
  /** Redis 线程锁自动续租周期（毫秒），默认约为 lockTtlMs / 3 */
  lockRenewIntervalMs?: number;
  lockTimeoutMs?: number;
  lockTimeoutSeconds?: number;
  client?: RedisLikeClient;
  /** 可选独立 Knex 数据库连接（用于 MySQL/PostgreSQL 与业务主库分离场景） */
  connection?: unknown;
  maxTurns?: number;
  /** 历史上下文最大估算 Token 预算（正整数，配置后自动按预算裁剪近期消息） */
  maxContextTokens?: number;
  /** 历史对话自动摘要压缩配置 */
  summarization?: MemorySummarizationOptions;
  /** 跨会话长期记忆（User Profile）配置 */
  longTerm?: LongTermMemoryOptions;
  threadEnabled?: boolean;
  use?: MemoryStore | ((config: ConfigService) => MemoryStore | Promise<MemoryStore>);
}

export interface AiStoreOptions {
  trace?: string | TraceStoreOptions;
  vector?: string | VectorStoreOptions;
  memory?: string | MemoryStoreOptions;
}

export type AccessPolicyStoreDriver = 'file' | 'memory' | 'mysql' | 'redis';

export interface AccessPolicyStoreOptions {
  /** 动态访问策略存储后端：'file'（默认）、'memory'、'mysql'、'redis' */
  driver?: AccessPolicyStoreDriver;
  /** file 驱动落盘路径，默认 'data/access-policies.json' */
  path?: string;
  /** mysql / redis 命名空间隔离键，默认 'default' */
  namespace?: string;
  /** redis 键前缀，默认 'flico' */
  prefix?: string;
  /** redis 客户端实例 */
  client?: RedisLikeClient;
  /** 业务自定义 AccessPolicyStore 实例或工厂 */
  use?: AccessPolicyStore | ((config: ConfigService) => AccessPolicyStore | Promise<AccessPolicyStore>);
}

export interface AccessManagementOptions {
  /** 是否启用 /api/ai/access/* 动态管理接口，默认 true */
  enabled?: boolean;
  /** 未配置任何静态鉴权且尚无动态管理员时，是否允许本地开发模式通过 Legacy Session 签名访问管理接口，默认 true */
  allowLocalAdmin?: boolean;
}

export interface AgentAccessOptions {
  authorize?: (request: any) => AgentRunAccess | null | Promise<AgentRunAccess | null>;
  /** 模式 B 业务身份解析回调：返回当前登录用户的 userId / roles / department / scope，由框架自动匹配动态绑定与配额 */
  resolveIdentity?: (request: any) => BusinessIdentity | null | Promise<BusinessIdentity | null>;
  keys?: Record<string, AgentRunAccess & { secret: string }>;
  nonceStore?: NonceStoreOptions;
  /** 动态租户/API Key/业务账号绑定持久化存储配置 */
  store?: string | AccessPolicyStoreOptions;
  /** 动态 API Key Secret 落盘加密主密钥（AES-256-GCM，缺省尝试读取 FLICO_ACCESS_ENCRYPTION_KEY） */
  encryptionKey?: string;
  /** 管理接口开关与本地引导选项 */
  management?: AccessManagementOptions;
}

export interface HttpToolOptions {
  /** 是否需要人工审批 */
  approval?: 'required';
  /** 允许访问的域名白名单（未配置或为空时默认拒绝所有请求；支持精确域名与 *.example.com 通配） */
  allowedHosts?: string[];
  /** 允许的 HTTP 方法，默认 ['GET', 'HEAD'] */
  allowedMethods?: string[];
  /** 是否允许访问私网/回环地址（默认 false，开启防 SSRF） */
  allowPrivateNetworks?: boolean;
  /** 单次请求超时时间（毫秒），默认 10000 */
  timeoutMs?: number;
  /** 单次响应最大读取字节数，默认 262144 (256KB) */
  maxResponseBytes?: number;
  /** 允许模型传入的自定义请求头白名单（小写匹配，默认禁止 host/cookie/authorization 等敏感头） */
  allowedHeaders?: string[];
  /** 服务端默认附加请求头（模型不可覆盖） */
  defaultHeaders?: Record<string, string>;
  /** 最大重定向跳数，默认 3（每跳均重新校验协议、Host 白名单与私网策略） */
  maxRedirects?: number;
}

export interface SqlToolOptions {
  /** 是否显式启用只读 SQL 查询工具，默认 false */
  enabled?: boolean;
  /** 是否需要人工审批 */
  approval?: 'required';
  /** 允许查询的表名白名单（配置后仅允许访问列出的物理表） */
  allowedTables?: string[];
  /** 禁止查询的敏感表名黑名单 */
  deniedTables?: string[];
  /** 单次最多返回行数，默认 100，上限 1000 */
  maxRows?: number;
  /** 单次查询超时时间（毫秒），默认 10000 */
  timeoutMs?: number;
  /** 可选自定义只读查询执行器（未指定时默认复用容器内的 DatabaseProvider.knex） */
  executor?: (sql: string, params: unknown[], signal?: AbortSignal) => Promise<unknown[]>;
}

export interface AiToolsOptions {
  serviceInvoke?: Record<string, string[]>;
  serviceInvokeApproval?: boolean;
  /** 全局默认单次工具/技能执行超时时间（毫秒），默认 30000 */
  timeoutMs?: number;
  /** 全局默认单次工具/技能输出最大字符数，默认 16000 */
  maxOutputChars?: number;
  /** 内置 http-request 工具配置 */
  http?: HttpToolOptions;
  /** 内置 sql-query 工具配置 */
  sql?: SqlToolOptions;
}

export interface AiRuntimeOptions {
  maxIterations?: number;
  /** 同轮多 tool_calls 的受控并发上限，默认 4（设为 1 时退化为严格串行） */
  toolConcurrency?: number;
  /** 异步/运行态任务的分布式租约时长（毫秒），默认 30000；执行副本定期续租，超期才判定孤儿中断 */
  runLeaseTtlMs?: number;
  /** 跨副本 SSE 订阅增量同步轮询间隔（毫秒），默认 250 */
  remoteSubscribePollMs?: number;
  delegation?: {
    maxModelCalls?: number;
    maxDepth?: number;
    maxChildRuns?: number;
  };
}

export interface AgentConfigOptions {
  threadEnabled?: boolean;
  [key: string]: unknown;
}

export interface ApiSignVerifyOptions {
  whiteList?: string[];
}

export interface QuotaLimits {
  /** 每秒允许最大请求数 (QPS) */
  qps?: number;
  /** 每分钟允许最大请求数 (RPM) */
  rpm?: number;
  /** 每日（UTC 自然日）最大 Token 预算 */
  dailyTokens?: number;
  /** 每日（UTC 自然日）最大费用预算 */
  dailyCost?: number;
}

export interface AiQuotaStoreOptions {
  /** 限流与配额计数存储后端：'memory'（默认）或 'redis' */
  driver?: 'memory' | 'redis';
  /** Redis 键前缀，默认 'flico' */
  prefix?: string;
  /** 可选 Redis 客户端（复用 ioredis / node-redis 兼容接口） */
  client?: RedisLikeClient;
}

export interface AiQuotaOptions {
  /** 是否启用限流与配额控制；配置了任意规则且未显式设 false 时自动启用 */
  enabled?: boolean;
  /** 全局默认限流/配额规则 */
  default?: QuotaLimits;
  /** 按 scope 覆盖的限流/配额规则 */
  scopes?: Record<string, QuotaLimits>;
  /** 按 keyId 覆盖的限流/配额规则 */
  keys?: Record<string, QuotaLimits>;
  /** 按目标 Agent 名称覆盖的限流/配额规则 */
  agents?: Record<string, QuotaLimits>;
  /** 计数存储后端配置 */
  store?: AiQuotaStoreOptions;
}

export interface AiOptions {
  llm?: LlmOptions;
  embedding?: EmbeddingOptions;
  rag?: RagOptions;
  store?: AiStoreOptions;
  memory?: Pick<MemoryStoreOptions, 'path' | 'maxTurns' | 'maxContextTokens' | 'summarization' | 'longTerm' | 'threadEnabled'>;
  tools?: AiToolsOptions;
  mcp?: Partial<McpConfig>;
  guardrail?: GuardrailConfig;
  quota?: AiQuotaOptions;
  runtime?: AiRuntimeOptions;
  access?: AgentAccessOptions;
  observability?: ObservabilityOptions;
  triggers?: TriggersOptions;
  agentConfig?: AgentConfigOptions;
}

export interface BootstrapOptions {
  name?: string;
  homePage?: string;
  port?: number;
  host?: string;
  shutdownHooks?: boolean;
  /** HTTP JSON 请求体大小上限（支持多格式 Base64 文档上传），默认 '20mb' */
  bodyLimit?: string;
  /** 可显式暴露给前端模板 window.options 的公开 UI 配置（禁止放任何密钥/凭据） */
  publicOptions?: Record<string, unknown>;
  db?: unknown;
  apiSignVerify?: ApiSignVerifyOptions;
  agentConfig?: AgentConfigOptions;
  ai?: AiOptions;
  [key: string]: unknown;
}

export const BOOTSTRAP_OPTIONS = Symbol('BOOTSTRAP_OPTIONS');
