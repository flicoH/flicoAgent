import { Inject, Injectable, Optional } from '@nestjs/common';
import type { StructuredTool } from '@langchain/core/tools';
import { ConfigService } from '../../../config/config.service';
import type {
  AgentRunAccess,
  ExecutionResult,
  LlmMessage,
  PendingApproval,
  RunResult,
  TokenUsage,
} from '../../contracts';
import type { ContextBudgetBreakdown } from '../internal/context-budget';
import type { LangChainToolCall } from '../langchain/langchain-planner.service';

export const RUNTIME_HOOKS = Symbol('RUNTIME_HOOKS');

/** 运行开始前的输入与授权上下文，可供接入方执行准入检查。 */
export interface BeforeRunHookContext {
  runId: string;
  agent: string;
  threadId: string;
  input: unknown;
  access?: AgentRunAccess;
}

/** 运行结束后的结果和耗时，供观测或业务后处理使用。 */
export interface AfterRunHookContext {
  runId: string;
  agent: string;
  threadId: string;
  result: RunResult;
  durationMs: number;
}

/** 执行失败的异常上下文；aborted 区分主动取消与普通失败。 */
export interface RunErrorHookContext {
  runId: string;
  agent: string;
  threadId: string;
  error: unknown;
  aborted: boolean;
}

/** 模型调用前的消息、工具和预算明细；stage 标明规划或其他调用阶段。 */
export interface BeforeModelCallHookContext {
  runId: string;
  agent: string;
  stage: string;
  iteration: number;
  messages: LlmMessage[];
  tools: StructuredTool[];
  model?: string;
  breakdown?: ContextBudgetBreakdown;
}

/** 模型返回后的用量与耗时；供应商未报告用量时 usage 可为空。 */
export interface AfterModelCallHookContext {
  runId: string;
  agent: string;
  stage: string;
  iteration: number;
  model?: string;
  usage?: TokenUsage | null;
  durationMs: number;
  hasToolCalls: boolean;
}

/** 工具执行前的调用信息，供自定义业务拦截使用。 */
export interface BeforeToolCallHookContext {
  runId: string;
  agent: string;
  iteration: number;
  call: LangChainToolCall;
}

/** 工具执行后的结构化结果与耗时。 */
export interface AfterToolCallHookContext {
  runId: string;
  agent: string;
  iteration: number;
  call: LangChainToolCall;
  result: ExecutionResult;
  durationMs: number;
}

/** 运行暂停前的待审批调用信息。 */
export interface BeforeApprovalPauseHookContext {
  runId: string;
  agent: string;
  approval: PendingApproval;
}

/** 恢复审批时的决定、版本策略和漂移审计信息。 */
export interface BeforeApprovalResumeHookContext {
  runId: string;
  agent: string;
  approvalId: string;
  approved: boolean;
  policy: string;
  pinnedDigest?: string;
  currentDigest: string;
  drift: Record<string, boolean>;
}

/**
 * 运行时统一生命周期扩展钩子 (RuntimeLifecycleHooks)
 */
export interface RuntimeLifecycleHooks {
  beforeRun?(ctx: BeforeRunHookContext): void | Promise<void>;
  afterRun?(ctx: AfterRunHookContext): void | Promise<void>;
  onRunError?(ctx: RunErrorHookContext): void | Promise<void>;
  beforeModelCall?(ctx: BeforeModelCallHookContext): void | Promise<void>;
  afterModelCall?(ctx: AfterModelCallHookContext): void | Promise<void>;
  beforeToolCall?(ctx: BeforeToolCallHookContext): void | Promise<void>;
  afterToolCall?(ctx: AfterToolCallHookContext): void | Promise<void>;
  beforeApprovalPause?(ctx: BeforeApprovalPauseHookContext): void | Promise<void>;
  beforeApprovalResume?(ctx: BeforeApprovalResumeHookContext): void | Promise<void>;
}

type HookName = keyof RuntimeLifecycleHooks;

const PROPAGATING_HOOKS = new Set<HookName>([
  'beforeRun',
  'beforeModelCall',
  'beforeToolCall',
  'beforeApprovalResume',
]);

/** 合并配置与依赖注入提供的钩子，并按注册顺序调用。 */
@Injectable()
export class RuntimeHookRegistry {
  private readonly hooks: RuntimeLifecycleHooks[] = [];

  constructor(
    @Optional() private readonly config?: ConfigService,
    @Optional() @Inject(RUNTIME_HOOKS) injectedHooks?: RuntimeLifecycleHooks | RuntimeLifecycleHooks[],
  ) {
    const configured = this.config?.get<unknown>('ai.runtime.hooks');
    if (Array.isArray(configured)) {
      for (const item of configured) {
        if (item && typeof item === 'object') {
          this.hooks.push(item as RuntimeLifecycleHooks);
        }
      }
    }
    if (Array.isArray(injectedHooks)) {
      for (const item of injectedHooks) {
        if (item && typeof item === 'object') {
          this.hooks.push(item);
        }
      }
    } else if (injectedHooks && typeof injectedHooks === 'object') {
      this.hooks.push(injectedHooks);
    }
  }

  /** 追加生命周期钩子并返回注销函数，便于接入方控制扩展生命周期。 */
  register(hook: RuntimeLifecycleHooks): () => void {
    this.hooks.push(hook);
    return () => {
      const idx = this.hooks.indexOf(hook);
      if (idx !== -1) {
        this.hooks.splice(idx, 1);
      }
    };
  }

  /** 判断是否存在已注册扩展，供调用方跳过无意义的上下文构造。 */
  hasHooks(): boolean {
    return this.hooks.length > 0;
  }

  /** 按顺序等待钩子完成；准入类钩子允许抛错拦截，其余观测钩子隔离异常。 */
  async emit<K extends HookName>(
    hookName: K,
    ctx: Parameters<NonNullable<RuntimeLifecycleHooks[K]>>[0],
  ): Promise<void> {
    if (this.hooks.length === 0) {
      return;
    }
    const propagate = PROPAGATING_HOOKS.has(hookName);
    for (const hook of [...this.hooks]) {
      const fn = hook[hookName] as ((arg: unknown) => void | Promise<void>) | undefined;
      if (typeof fn !== 'function') continue;
      if (propagate) {
        await fn.call(hook, ctx);
      } else {
        try {
          await fn.call(hook, ctx);
        } catch {
          // 非拦截型观测钩子异常隔离，避免影响主运行链路
        }
      }
    }
  }
}
