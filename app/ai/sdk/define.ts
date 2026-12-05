import type { AgentDefinition } from '../agent/agent.interface';
import type { AgentGraphExtension } from '../runtime/langgraph/agent.graph';
import type { SkillContext, SkillDefinition } from '../skill/skill.interface';
import type { ExecutionContext } from '../tool/execution-context';
import type { ToolDefinition } from '../tool/tool.interface';

/**
 * 强类型 Tool 定义助手：保留精确入参 `TInput`、出参 `TOutput` 与执行上下文类型检查。
 */
export function defineTool<
  TInput = unknown,
  TOutput = unknown,
  TContext extends ExecutionContext = ExecutionContext,
>(definition: ToolDefinition<TInput, TOutput, TContext>): ToolDefinition<TInput, TOutput, TContext> {
  return definition;
}

/**
 * 强类型 Skill 定义助手：保留精确入参 `TInput`、出参 `TOutput` 与 `SkillContext` 扩展上下文类型检查。
 */
export function defineSkill<
  TInput = unknown,
  TOutput = unknown,
  TContext extends SkillContext = SkillContext,
>(definition: SkillDefinition<TInput, TOutput, TContext>): SkillDefinition<TInput, TOutput, TContext> {
  return definition;
}

/**
 * 强类型 Agent 定义助手：支持声明结构化输出泛型、自定义工作流名或可插拔图扩展。
 */
export function defineAgent<TOutput = unknown>(
  definition: AgentDefinition<TOutput>,
): AgentDefinition<TOutput> {
  return definition;
}

/**
 * 定义可插拔 LangGraph 节点与条件路由策略扩展。
 */
export function defineWorkflowExtension(extension: AgentGraphExtension): AgentGraphExtension {
  return extension;
}
