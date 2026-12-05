import type { ExecutionContext } from '../tool/execution-context';

/**
 * 技能执行上下文 (SkillContext)
 *
 * 【设计说明】
 * 在运行时由框架构造并传递给 `SkillDefinition.execute` 方法，继承标准 ExecutionContext，
 * 可用于在技能执行期间访问 runId、agent、scope、userId、signal、idempotencyKey 等运行上下文。
 */
export interface SkillContext extends ExecutionContext {}

/**
 * 业务技能契约定义 (SkillDefinition)
 *
 * 【职责划分】
 * Skill 代表业务方自主声明和实现的业务能力（例如“查询项目列表”、“根据ID获取详情”等）。
 * 框架不硬编码任何具体业务语义，仅规范 Skill 的声明与执行契约：
 * 1. 提供名称与人类/模型可读的能力描述；
 * 2. 提供符合 JSON Schema 规范的输入（及可选输出）参数约束；
 * 3. 实现无副作用或有业务语义的异步执行逻辑。
 */
export interface SkillDefinition<
  TInput = unknown,
  TOutput = unknown,
  TContext extends SkillContext = SkillContext,
> {
  /**
   * 技能的唯一注册名称
   * 同时作为大模型 Function Calling (Tools) 中的函数名，禁止重名
   */
  name: string;

  /** 此能力需要人工批准。 */
  approval?: 'required';

  /** 单次执行超时时间（毫秒），优先级高于全局 ai.tools.timeoutMs */
  timeoutMs?: number;

  /** 单次输出最大字符数，优先级高于全局 ai.tools.maxOutputChars */
  maxOutputChars?: number;

  /** 是否存在外部副作用（布尔值或按入参动态判断函数）；未显式声明时，approval='required' 默认视为有副作用 */
  sideEffect?: boolean | ((input: TInput) => boolean);

  /** 超时或失败后是否允许按相同 idempotencyKey 安全重试；未显式声明时默认仅无副作用工具可安全重试 */
  retryable?: boolean;

  /**
   * 技能的简明描述
   * 面向模型规划器与调用方，清晰说明此技能的作用、触发时机与预期结果
   */
  description: string;

  /**
   * 描述输入参数的 JSON Schema
   * 供大模型理解需要生成哪些参数结构，并在调用层进行 Schema 校验
   */
  inputSchema: unknown;

  /**
   * 可选技能输出 JSON Schema 约束；声明后在返回给模型/调用方前自动校验
   */
  outputSchema?: Record<string, unknown>;

  /**
   * 执行该技能的核心业务逻辑
   *
   * @param input 模型传入并经过反序列化的参数对象
   * @param ctx 框架传递的标准执行上下文环境
   * @returns 业务执行结果（需为可序列化的 JSON 兼容值）
   */
  execute(input: TInput, ctx: TContext): Promise<TOutput>;
}
