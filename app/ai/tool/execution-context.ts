import type { RagFilter } from '../rag/rag.interface';

/**
 * 工具与技能统一执行上下文契约 (ExecutionContext)
 *
 * 运行时由 Orchestrator / ExecutorService 自动构造并透传给 Tool / Skill 的 `execute(input, ctx)`，
 * 业务扩展也可通过泛型或附加字段传入自定义上下文。
 */
export interface ExecutionContext {
  /** 当前运行唯一标识 */
  runId?: string;
  /** 所属 Agent 注册名 */
  agent?: string;
  /** 会话线程标识 */
  threadId?: string;
  /** 租户/调用方隔离作用域 */
  scope?: string;
  /** 调用方业务用户标识 */
  userId?: string;
  /** 调用方 API Key 标识 */
  keyId?: string;
  /** 当前模型生成的 tool_call ID */
  toolCallId?: string;
  /** 运行框架自动注入或透传的幂等键 */
  idempotencyKey?: string;
  /** 运行取消信号（含单次工具超时及客户端断连/取消） */
  signal?: AbortSignal;
  /** 生效的单次工具执行超时时间（毫秒） */
  timeoutMs?: number;
  /** 调用方/Agent 合成的 RAG 过滤条件 */
  ragFilter?: RagFilter | readonly RagFilter[];
  /** 可选业务透传元数据 */
  metadata?: Record<string, unknown>;
  /** 允许向后兼容任意自定义扩展字段 */
  [key: string]: unknown;
}
