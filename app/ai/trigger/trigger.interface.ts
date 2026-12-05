import type { QuotaLimits } from '../../config/bootstrap-options';
import type { AgentRunAccess } from '../contracts';
import type { RagFilter } from '../rag/rag.interface';

export type TriggerKind = 'cron' | 'webhook';

export interface CronTriggerConfig {
  /** 唯一触发器 ID（字母、数字、下划线、连字符） */
  id: string;
  /** 可选展示名称 */
  name?: string;
  /** 目标 Agent 名称 */
  agent: string;
  /** 标准 5 段 Cron 表达式（分 时 日 月 周），支持 @hourly / @daily / @weekly / @every_minute */
  schedule: string;
  /** 触发时传给 Agent 的静态输入或动态工厂 */
  input: unknown | (() => unknown | Promise<unknown>);
  /** 可选固定会话线程 ID */
  threadId?: string;
  /** 是否启用，默认 true */
  enabled?: boolean;
  /** 归属租户 scope */
  scope?: string;
  /** 允许的 Agent 白名单覆盖 */
  agents?: string[];
  /** 允许的 Skill 白名单覆盖 */
  skills?: string[];
  /** 归属调用方 keyId（用于配额、限流与计费归属） */
  keyId?: string;
  /** 归属调用方 userId（用于配额、长期记忆与追踪归属） */
  userId?: string;
  /** 归属调用方角色列表 */
  roles?: string[];
  /** 归属调用方部门 */
  department?: string;
  /** 强制叠加的 RAG 元数据/ACL 过滤条件 */
  ragFilter?: RagFilter;
  /** 归属调用方专属限流与日配额覆盖 */
  quota?: QuotaLimits;
  /** 是否以异步后台队列（orchestrator.submit）执行，默认 true */
  async?: boolean;
  /** 同触发器最大并发在途执行数，默认 1（防止慢任务重叠堆积） */
  maxConcurrentRuns?: number;
}

export interface WebhookTriggerConfig {
  /** 唯一 Webhook ID（对应 POST /api/ai/triggers/webhooks/:id） */
  id: string;
  /** 可选展示名称 */
  name?: string;
  /** 目标 Agent 名称 */
  agent: string;
  /** HMAC-SHA256 验签密钥（对外查询接口永不回显） */
  secret?: string;
  /** 签名请求头名（默认自动检测 x-webhook-signature / x-hub-signature-256） */
  headerName?: string;
  /** 签名前缀（如 'sha256='，默认兼容有无前缀） */
  signaturePrefix?: string;
  /** 未配置 secret 时是否显式允许无鉴权调用（仅限本地/内网受控场景），默认 false */
  allowUnauthenticated?: boolean;
  /** 可选事件类型头名（如 'x-github-event' / 'x-webhook-event'） */
  eventHeader?: string;
  /** 允许触发的事件类型白名单 */
  allowedEvents?: string[];
  /** 可选文本模板，支持 {{event}}、{{payload.foo.bar}}、{{body}} 占位符 */
  inputTemplate?: string;
  /** 可选自定义入参映射函数（仅代码配置） */
  inputMapper?: (payload: unknown, headers: Record<string, string | undefined>) => unknown | Promise<unknown>;
  /** 可选从 payload 路径提取 threadId（如 'issue.id'） */
  threadIdPath?: string;
  /** 可选固定会话线程 ID */
  threadId?: string;
  /** 是否启用，默认 true */
  enabled?: boolean;
  /** 归属租户 scope */
  scope?: string;
  /** 允许的 Agent 白名单覆盖 */
  agents?: string[];
  /** 允许的 Skill 白名单覆盖 */
  skills?: string[];
  /** 归属调用方 keyId（用于配额、限流与计费归属） */
  keyId?: string;
  /** 归属调用方 userId（用于配额、长期记忆与追踪归属） */
  userId?: string;
  /** 归属调用方角色列表 */
  roles?: string[];
  /** 归属调用方部门 */
  department?: string;
  /** 强制叠加的 RAG 元数据/ACL 过滤条件 */
  ragFilter?: RagFilter;
  /** 归属调用方专属限流与日配额覆盖 */
  quota?: QuotaLimits;
  /** 是否以异步后台队列（orchestrator.submit）执行，默认 true */
  async?: boolean;
  /** 可选防重放时间戳窗口（毫秒），配合 x-webhook-timestamp 使用 */
  replayWindowMs?: number;
}

export type TriggerStoreDriver = 'memory' | 'file' | 'mysql' | 'redis';

export interface TriggerStoreOptions {
  driver?: TriggerStoreDriver;
  path?: string;
  namespace?: string;
  prefix?: string;
  ttlMs?: number;
  lockTtlMs?: number;
  lockTimeoutMs?: number;
  lockTimeoutSeconds?: number;
  client?: unknown;
  use?: unknown;
}

export interface TriggersOptions {
  /** 是否启用定时与 Webhook 触发器；配置了任意 cron / webhooks 时默认自动启用 */
  enabled?: boolean;
  /** Cron 轮询检查间隔（毫秒），默认 30000 */
  tickIntervalMs?: number;
  /** 内存保留的最近触发执行审计记录数，默认 200 */
  maxHistory?: number;
  /** 触发器与 Cron 去重槽持久化存储配置 */
  store?: string | TriggerStoreOptions;
  /** 静态 Cron 触发器列表 */
  cron?: CronTriggerConfig[];
  /** 静态 Webhook 触发器列表 */
  webhooks?: WebhookTriggerConfig[];
}

export interface PublicCronTrigger {
  id: string;
  name?: string;
  agent: string;
  schedule: string;
  input: unknown;
  threadId?: string;
  enabled: boolean;
  async: boolean;
  maxConcurrentRuns: number;
  source: 'static' | 'dynamic';
  nextRunAt?: string;
  lastTriggeredAt?: string;
  activeRuns: number;
}

export interface PublicWebhookTrigger {
  id: string;
  name?: string;
  agent: string;
  hasSecret: boolean;
  headerName?: string;
  eventHeader?: string;
  allowedEvents?: string[];
  inputTemplate?: string;
  threadIdPath?: string;
  threadId?: string;
  enabled: boolean;
  async: boolean;
  allowUnauthenticated: boolean;
  source: 'static' | 'dynamic';
  endpoint: string;
  lastTriggeredAt?: string;
}

export type TriggerExecutionStatus = 'submitted' | 'succeeded' | 'failed' | 'skipped';

export interface TriggerExecutionRecord {
  executionId: string;
  triggerId: string;
  kind: TriggerKind;
  agent: string;
  scope?: string;
  runId?: string;
  status: TriggerExecutionStatus;
  reason?: string;
  event?: string;
  startedAt: string;
  finishedAt: string;
  durationMs: number;
}

export interface TriggerConfigSummary {
  enabled: boolean;
  cronCount: number;
  webhookCount: number;
}

export type TriggerRuntimeAccess = AgentRunAccess;
