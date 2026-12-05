import type { ConfigService } from '../../../config/config.service';
import type { LlmAssistantMessage, LlmMessage, LlmToolMessage } from '../../contracts';
import {
  MESSAGE_OVERHEAD_TOKENS,
  estimateMessageTokens,
  estimateTextTokens,
  fitTextToTokenBudget,
} from '../../memory/internal/token-budget';
import { resolveMemoryMaxContextTokens } from '../../memory/internal/load-memory-config';

/** 预算估算所需的最小工具描述结构，兼容 LangChain 与框架原生 Schema。 */
export interface ToolSchemaLike {
  name?: string;
  description?: string;
  schema?: unknown;
  inputSchema?: unknown;
}

/** 上下文裁剪配置，包含模型窗口、输出预留和单条工具结果上限。 */
export interface ContextBudgetOptions {
  enabled?: boolean;
  maxInputTokens?: number;
  maxContextTokens?: number;
  outputReserveTokens?: number;
  maxToolResultTokens?: number;
}

/** 合并运行时与候选模型配置后的有效预算。 */
export interface ResolvedContextBudgetPolicy {
  enabled: boolean;
  maxContextTokens: number;
  outputReserveTokens: number;
  maxToolResultTokens?: number;
}

/** 输入消息、工具 Schema 与输出预留的估算明细，不等同于供应商实际计费用量。 */
export interface ContextBudgetBreakdown {
  budgetTokens: number;
  outputReserveTokens: number;
  toolSchemaTokens: number;
  systemTokens: number;
  historyTokens: number;
  currentInputTokens: number;
  toolMessagesTokens: number;
  totalPromptTokens: number;
}

/** 上下文适配后的消息与估算明细，用于调用和审计。 */
export interface ContextBudgetResult {
  messages: LlmMessage[];
  compacted: boolean;
  droppedUnits: number;
  compactedToolMessages: number;
  breakdown: ContextBudgetBreakdown;
}

const TOOL_CALL_OVERHEAD_TOKENS = 6;
const TOOL_SCHEMA_OVERHEAD_TOKENS = 8;

function parsePositiveInt(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isSafeInteger(value) && value > 0) {
    return value;
  }
  if (typeof value === 'string' && value.trim()) {
    const parsed = Number(value.trim());
    if (Number.isSafeInteger(parsed) && parsed > 0) {
      return parsed;
    }
  }
  return undefined;
}

/** 将工具描述或结果转换为估算文本；无法 JSON 序列化时退化为字符串。 */
function safeSerialize(value: unknown): string {
  if (typeof value === 'string') return value;
  try {
    return JSON.stringify(value) ?? String(value);
  } catch {
    return String(value);
  }
}

/** 将工具名称、说明、Schema 和固定协议开销一起计入估算。 */
export function estimateToolSchemaTokens(tool: ToolSchemaLike): number {
  const name = typeof tool?.name === 'string' ? tool.name : '';
  const description = typeof tool?.description === 'string' ? tool.description : '';
  const schema = tool?.schema ?? tool?.inputSchema;
  const schemaText = schema !== undefined ? safeSerialize(schema) : '';
  return (
    TOOL_SCHEMA_OVERHEAD_TOKENS
    + estimateTextTokens(name)
    + estimateTextTokens(description)
    + estimateTextTokens(schemaText)
  );
}

/** 汇总当前模型实际暴露的全部工具 Schema 开销。 */
export function estimateToolsSchemaTokens(tools: ReadonlyArray<ToolSchemaLike>): number {
  if (!Array.isArray(tools) || tools.length === 0) {
    return 0;
  }
  let total = 0;
  for (const tool of tools) {
    total += estimateToolSchemaTokens(tool);
  }
  return total;
}

/** 在基础消息开销上补计工具调用名称、参数及关联 ID。 */
export function estimateLlmMessageTokens(message: LlmMessage): number {
  let tokens = estimateMessageTokens(message);
  if (message.role === 'assistant' && Array.isArray(message.tool_calls) && message.tool_calls.length > 0) {
    for (const tc of message.tool_calls) {
      tokens += TOOL_CALL_OVERHEAD_TOKENS
        + estimateTextTokens(tc.function?.name ?? '')
        + estimateTextTokens(tc.function?.arguments ?? '');
    }
  } else if (message.role === 'tool') {
    tokens += estimateTextTokens(message.tool_call_id ?? '');
  }
  return tokens;
}

/** 按当前候选模型窗口约束输入预算，并为输出预留空间；模型切换后需重新解析。 */
export function resolveContextBudgetOptions(
  config?: ConfigService,
  agent?: { maxTokens?: number; model?: string },
  modelKeyOverride?: string,
): ResolvedContextBudgetPolicy {
  if (!config) {
    return {
      enabled: false,
      maxContextTokens: 0,
      outputReserveTokens: 0,
    };
  }

  const runtimeBudget = config.get<ContextBudgetOptions>('ai.runtime.contextBudget');
  if (runtimeBudget?.enabled === false) {
    return {
      enabled: false,
      maxContextTokens: 0,
      outputReserveTokens: 0,
    };
  }

  const llmConfig = config.get<{
    default?: string;
    maxTokens?: number;
    models?: Record<string, { contextWindow?: number; maxTokens?: number }>;
  }>('ai.llm');
  const modelKey = modelKeyOverride?.trim() || agent?.model?.trim() || llmConfig?.default?.trim();
  const modelConfig = modelKey ? llmConfig?.models?.[modelKey] : undefined;
  const modelContextWindow = parsePositiveInt(modelConfig?.contextWindow);
  const runtimeConfiguredLimit = parsePositiveInt(runtimeBudget?.maxContextTokens)
    ?? parsePositiveInt(runtimeBudget?.maxInputTokens);

  // 当候选模型自身声明了 contextWindow 时，预算绝不允许超过该模型实际窗口上限
  const configuredBudget = (runtimeConfiguredLimit && modelContextWindow)
    ? Math.min(runtimeConfiguredLimit, modelContextWindow)
    : (modelKeyOverride
      ? (modelContextWindow ?? runtimeConfiguredLimit ?? resolveMemoryMaxContextTokens(config))
      : (runtimeConfiguredLimit ?? modelContextWindow ?? resolveMemoryMaxContextTokens(config)));

  if (!configuredBudget) {
    return {
      enabled: false,
      maxContextTokens: 0,
      outputReserveTokens: 0,
    };
  }

  const rawReserve = parsePositiveInt(runtimeBudget?.outputReserveTokens)
    ?? parsePositiveInt(modelConfig?.maxTokens)
    ?? parsePositiveInt(agent?.maxTokens)
    ?? parsePositiveInt(llmConfig?.maxTokens)
    ?? Math.min(1024, Math.max(64, Math.floor(configuredBudget * 0.2)));
  const outputReserveTokens = runtimeBudget?.maxInputTokens && !runtimeBudget?.maxContextTokens && !modelContextWindow
    ? (parsePositiveInt(runtimeBudget?.outputReserveTokens) ?? 0)
    : Math.min(rawReserve, Math.max(0, configuredBudget - 32));

  const maxToolResultTokens = parsePositiveInt(runtimeBudget?.maxToolResultTokens);

  return {
    enabled: true,
    maxContextTokens: configuredBudget,
    outputReserveTokens,
    ...(maxToolResultTokens !== undefined ? { maxToolResultTokens } : {}),
  };
}

/** 裁剪时不可随意拆散的对话单元；工具调用与其结果应成组处理。 */
interface ConversationUnit {
  kind: 'message' | 'tool_group';
  messages: LlmMessage[];
  protected: boolean;
}

/** 压缩工具结果时保留关联 ID、原始长度和可读预览，以提示内容已截断。 */
function buildCompactToolPayload(toolCallId: string, originalContent: string, targetTokens: number): string {
  const originalChars = originalContent.length;
  const overheadTokens = MESSAGE_OVERHEAD_TOKENS + estimateTextTokens(toolCallId) + 28;
  const previewBudget = Math.max(4, targetTokens - overheadTokens);
  const preview = fitTextToTokenBudget(originalContent, previewBudget);
  return JSON.stringify({
    compacted: true,
    toolCallId,
    originalChars,
    preview,
  });
}

/** 将消息分成系统前缀和对话单元，保护最近用户输入并保持工具调用与结果关联。 */
function partitionUnits(messages: readonly LlmMessage[]): {
  systemMessages: LlmMessage[];
  units: ConversationUnit[];
} {
  const systemMessages: LlmMessage[] = [];
  const rest: LlmMessage[] = [];
  for (const msg of messages) {
    if (msg.role === 'system' && rest.length === 0) {
      systemMessages.push(msg);
    } else {
      rest.push(msg);
    }
  }

  let lastUserIndex = -1;
  for (let i = rest.length - 1; i >= 0; i--) {
    if (rest[i].role === 'user') {
      lastUserIndex = i;
      break;
    }
  }

  const units: ConversationUnit[] = [];
  let i = 0;
  while (i < rest.length) {
    const current = rest[i];
    if (current.role === 'assistant' && Array.isArray(current.tool_calls) && current.tool_calls.length > 0) {
      const expectedIds = new Set(current.tool_calls.map(tc => tc.id).filter(Boolean));
      const groupMsgs: LlmMessage[] = [current];
      let j = i + 1;
      while (j < rest.length && rest[j].role === 'tool') {
        const toolMsg = rest[j] as LlmToolMessage;
        if (expectedIds.size === 0 || expectedIds.has(toolMsg.tool_call_id)) {
          groupMsgs.push(toolMsg);
          j++;
        } else {
          break;
        }
      }
      const touchesLatestTurn = lastUserIndex >= 0 && i >= lastUserIndex;
      units.push({
        kind: 'tool_group',
        messages: groupMsgs,
        protected: touchesLatestTurn,
      });
      i = j;
      continue;
    }

    if (current.role === 'tool') {
      // 孤立的历史 tool 消息不应保留在无配对 assistant 的上下文中，直接作为可清理单元标记
      units.push({
        kind: 'message',
        messages: [current],
        protected: false,
      });
      i++;
      continue;
    }

    const isLatestUser = i === lastUserIndex;
    units.push({
      kind: 'message',
      messages: [current],
      protected: isLatestUser,
    });
    i++;
  }

  return { systemMessages, units };
}

/** 汇总适配后消息和工具的估算开销，判断是否超过有效窗口。 */
function computeBreakdown(
  systemMessages: readonly LlmMessage[],
  units: readonly ConversationUnit[],
  budgetTokens: number,
  outputReserveTokens: number,
  toolSchemaTokens: number,
): ContextBudgetBreakdown {
  let systemTokens = 0;
  for (const msg of systemMessages) {
    systemTokens += estimateLlmMessageTokens(msg);
  }

  let historyTokens = 0;
  let currentInputTokens = 0;
  let toolMessagesTokens = 0;

  for (const unit of units) {
    for (const msg of unit.messages) {
      const tok = estimateLlmMessageTokens(msg);
      if (msg.role === 'tool' || (msg.role === 'assistant' && (msg as LlmAssistantMessage).tool_calls?.length)) {
        toolMessagesTokens += tok;
      } else if (unit.protected && msg.role === 'user') {
        currentInputTokens += tok;
      } else {
        historyTokens += tok;
      }
    }
  }

  return {
    budgetTokens,
    outputReserveTokens,
    toolSchemaTokens,
    systemTokens,
    historyTokens,
    currentInputTokens,
    toolMessagesTokens,
    totalPromptTokens: systemTokens + historyTokens + currentInputTokens + toolMessagesTokens,
  };
}

/**
 * 每次模型调用前的统一上下文预算器：
 * 1. 统一计入系统提示、历史会话、当前输入、工具 Schema 定义、当前运行工具调用/结果及输出预留；
 * 2. 先按 maxToolResultTokens 压缩超长工具观察载荷（保留有效 JSON 与完整 tool_call_id 配对）；
 * 3. 超出输入窗口时，按完整单元淘汰最早的非保护对话（assistant(tool_calls) + 全部对应 tool 作为原子单元整体保留或整体淘汰，绝不产生孤立 tool 消息）；
 * 4. 若仍超预算，进一步压缩工具返回载荷正文与次要系统摘要/记忆消息，确保最终请求符合上下文上限。
 */
export function fitMessagesToContextBudget(
  messages: readonly LlmMessage[],
  tools: ReadonlyArray<ToolSchemaLike>,
  options: {
    maxContextTokens: number;
    outputReserveTokens?: number;
    maxToolResultTokens?: number;
  },
): ContextBudgetResult {
  const budgetTokens = Math.max(32, Math.floor(options.maxContextTokens));
  const outputReserveTokens = Math.max(0, Math.floor(options.outputReserveTokens ?? 0));
  const toolSchemaTokens = estimateToolsSchemaTokens(tools);
  const availableInputTokens = Math.max(16, budgetTokens - outputReserveTokens - toolSchemaTokens);

  const clonedMessages = messages.map(msg => structuredClone(msg));
  const { systemMessages, units } = partitionUnits(clonedMessages);
  let compacted = false;
  let droppedUnits = 0;
  let compactedToolMessages = 0;

  // 清除无前置配对 assistant(tool_calls) 的孤立 tool 消息
  for (let idx = units.length - 1; idx >= 0; idx--) {
    const unit = units[idx];
    if (unit.kind === 'message' && unit.messages[0]?.role === 'tool') {
      units.splice(idx, 1);
      droppedUnits++;
      compacted = true;
    }
  }

  const currentPromptTokens = () => computeBreakdown(
    systemMessages,
    units,
    budgetTokens,
    outputReserveTokens,
    toolSchemaTokens,
  ).totalPromptTokens;

  // 阶段 1：若设置了单条工具观察上限（或总预算紧张），压缩工具观察载荷正文，保持完整配对
  if (typeof options.maxToolResultTokens === 'number' && options.maxToolResultTokens > 0) {
    const cap = Math.max(24, Math.floor(options.maxToolResultTokens));
    for (const unit of units) {
      if (unit.kind !== 'tool_group') continue;
      for (let i = 1; i < unit.messages.length; i++) {
        const toolMsg = unit.messages[i] as LlmToolMessage;
        if (estimateLlmMessageTokens(toolMsg) > cap) {
          toolMsg.content = buildCompactToolPayload(toolMsg.tool_call_id, toolMsg.content, cap);
          compactedToolMessages++;
          compacted = true;
        }
      }
    }
  }

  // 阶段 2：优先压缩非保护历史 tool_group 中的超长 tool 结果（保留最近当前轮工具结果原样）
  if (currentPromptTokens() > availableInputTokens) {
    for (const unit of units) {
      if (currentPromptTokens() <= availableInputTokens) break;
      if (unit.kind !== 'tool_group' || unit.protected) continue;
      for (let i = 1; i < unit.messages.length; i++) {
        const toolMsg = unit.messages[i] as LlmToolMessage;
        if (estimateLlmMessageTokens(toolMsg) > 80) {
          toolMsg.content = buildCompactToolPayload(toolMsg.tool_call_id, toolMsg.content, 64);
          compactedToolMessages++;
          compacted = true;
        }
      }
    }
  }

  // 阶段 3：按原子单元从早到晚淘汰非保护历史消息/工具调用组（绝不拆散 assistant(tool_calls)+tool）
  while (currentPromptTokens() > availableInputTokens) {
    const dropIdx = units.findIndex(u => !u.protected);
    if (dropIdx === -1) break;
    units.splice(dropIdx, 1);
    droppedUnits++;
    compacted = true;
  }

  // 阶段 4：若仅剩系统消息 + 当前轮仍超预算，压缩当前轮工具结果载荷与次要系统摘要/记忆消息
  if (currentPromptTokens() > availableInputTokens) {
    for (const unit of units) {
      if (currentPromptTokens() <= availableInputTokens) break;
      if (unit.kind !== 'tool_group') continue;
      const toolCount = Math.max(1, unit.messages.length - 1);
      const excess = currentPromptTokens() - availableInputTokens;
      const perToolFloor = 48;
      for (let i = 1; i < unit.messages.length; i++) {
        const toolMsg = unit.messages[i] as LlmToolMessage;
        const currentTok = estimateLlmMessageTokens(toolMsg);
        const targetTok = Math.max(perToolFloor, currentTok - Math.ceil(excess / toolCount));
        if (currentTok > targetTok) {
          toolMsg.content = buildCompactToolPayload(toolMsg.tool_call_id, toolMsg.content, targetTok);
          compactedToolMessages++;
          compacted = true;
        }
      }
    }
  }

  if (currentPromptTokens() > availableInputTokens && systemMessages.length > 1) {
    // 保留索引 0 的主 Agent 系统提示，先压缩或移除附加的摘要/长期记忆系统消息
    for (let s = systemMessages.length - 1; s >= 1 && currentPromptTokens() > availableInputTokens; s--) {
      const sys = systemMessages[s];
      if (sys.role !== 'system') continue;
      const excess = currentPromptTokens() - availableInputTokens;
      const sysTokens = estimateLlmMessageTokens(sys);
      if (sysTokens <= excess + MESSAGE_OVERHEAD_TOKENS + 8) {
        systemMessages.splice(s, 1);
        compacted = true;
      } else {
        const fitted = fitTextToTokenBudget(sys.content, sysTokens - excess - MESSAGE_OVERHEAD_TOKENS);
        if (fitted) {
          sys.content = fitted;
        } else {
          systemMessages.splice(s, 1);
        }
        compacted = true;
      }
    }
  }

  // 阶段 5：极端窄窗口下若仍然超限，按剩余预算压缩当前轮工具结果至最小可用包
  if (currentPromptTokens() > availableInputTokens) {
    for (const unit of units) {
      if (unit.kind !== 'tool_group') continue;
      for (let i = 1; i < unit.messages.length && currentPromptTokens() > availableInputTokens; i++) {
        const toolMsg = unit.messages[i] as LlmToolMessage;
        const next = JSON.stringify({ compacted: true, toolCallId: toolMsg.tool_call_id, originalChars: toolMsg.content.length });
        if (next !== toolMsg.content) {
          toolMsg.content = next;
          compactedToolMessages++;
          compacted = true;
        }
      }
    }
  }

  const finalMessages: LlmMessage[] = [
    ...systemMessages,
    ...units.flatMap(u => u.messages),
  ];

  const breakdown = computeBreakdown(
    systemMessages,
    units,
    budgetTokens,
    outputReserveTokens,
    toolSchemaTokens,
  );

  return {
    messages: finalMessages,
    compacted,
    droppedUnits,
    compactedToolMessages,
    breakdown,
  };
}

/** 针对某一候选模型能力和窗口适配后的调用输入。 */
export interface ModelAdaptationResult<TTool extends ToolSchemaLike = ToolSchemaLike> {
  messages: LlmMessage[];
  tools: TTool[];
  compacted: boolean;
  multimodalDegraded: boolean;
  toolCallingDegraded: boolean;
  droppedUnits: number;
  compactedToolMessages: number;
  breakdown?: ContextBudgetBreakdown;
}

/** 为不支持多模态的候选模型生成文本形式的可处理消息。 */
function degradeMultimodalMessage(msg: LlmMessage): { message: LlmMessage; degraded: boolean } {
  if (msg.role !== 'user' || !Array.isArray(msg.content)) {
    return { message: structuredClone(msg), degraded: false };
  }
  const chunks: string[] = [];
  let degraded = false;
  for (const part of msg.content) {
    if (!part || typeof part !== 'object') continue;
    if (part.type === 'text' && typeof part.text === 'string') {
      chunks.push(part.text);
    } else if (part.type === 'image_url') {
      degraded = true;
      chunks.push('[Image omitted: fallback model does not support multimodal input]');
    } else if (part.type === 'file') {
      degraded = true;
      const label = part.file?.filename ? ` (${part.file.filename})` : '';
      chunks.push(`[File omitted${label}: fallback model does not support multimodal file input]`);
    }
  }
  return {
    message: { role: 'user', content: chunks.join('\n') || '[Multimodal content omitted]' },
    degraded,
  };
}

/**
 * 按当前候选（主/备）模型的实际窗口、输出预留、工具调用能力与多模态支持重新适配请求消息与工具定义。
 */
export function adaptInputForModel<TTool extends ToolSchemaLike>(
  messages: readonly LlmMessage[],
  tools: readonly TTool[],
  options: {
    policy?: ResolvedContextBudgetPolicy;
    capabilities?: { toolCalling?: boolean; multimodal?: boolean };
  } = {},
): ModelAdaptationResult<TTool> {
  let multimodalDegraded = false;
  let toolCallingDegraded = false;
  let workingMessages: LlmMessage[] = [];

  for (const msg of messages) {
    if (options.capabilities?.multimodal === false) {
      const degraded = degradeMultimodalMessage(msg);
      if (degraded.degraded) multimodalDegraded = true;
      workingMessages.push(degraded.message);
    } else {
      workingMessages.push(structuredClone(msg));
    }
  }

  let effectiveTools: TTool[] = [...tools];
  if (options.capabilities?.toolCalling === false) {
    if (effectiveTools.length > 0) {
      toolCallingDegraded = true;
      const toolSummary = effectiveTools
        .map(t => `- ${t.name ?? 'tool'}: ${t.description ?? ''} schema=${safeSerialize(t.schema ?? t.inputSchema ?? {})}`)
        .join('\n');
      const fallbackInstruction =
        'Native tool calling is disabled for this model. Available tools:\n'
        + `${toolSummary}\n`
        + 'If you need to call a tool, respond ONLY with JSON: {"action":"call","name":"<tool>","input":{...}}. '
        + 'Otherwise respond with plain text or {"action":"final","response":"..."}.';
      if (workingMessages[0]?.role === 'system') {
        workingMessages[0] = {
          role: 'system',
          content: `${workingMessages[0].content}\n\n${fallbackInstruction}`,
        };
      } else {
        workingMessages.unshift({ role: 'system', content: fallbackInstruction });
      }
      effectiveTools = [];
    }

    // 转换历史 assistant(tool_calls) 与 tool 消息，避免不支持 tool role 的模型报错
    const converted: LlmMessage[] = [];
    for (const msg of workingMessages) {
      if (msg.role === 'assistant' && Array.isArray(msg.tool_calls) && msg.tool_calls.length > 0) {
        toolCallingDegraded = true;
        const callSummary = msg.tool_calls
          .map(tc => `${tc.function.name}(${tc.function.arguments})`)
          .join(', ');
        const text = [msg.content, `Called tools: ${callSummary}`].filter(Boolean).join('\n');
        converted.push({ role: 'assistant', content: text });
      } else if (msg.role === 'tool') {
        toolCallingDegraded = true;
        converted.push({ role: 'user', content: `[Tool result ${msg.tool_call_id}]: ${msg.content}` });
      } else {
        converted.push(msg);
      }
    }
    workingMessages = converted;
  }

  const policy = options.policy;
  if (policy?.enabled && policy.maxContextTokens > 0) {
    const fitted = fitMessagesToContextBudget(workingMessages, effectiveTools, {
      maxContextTokens: policy.maxContextTokens,
      outputReserveTokens: policy.outputReserveTokens,
      maxToolResultTokens: policy.maxToolResultTokens,
    });
    return {
      messages: fitted.messages,
      tools: effectiveTools,
      compacted: fitted.compacted,
      multimodalDegraded,
      toolCallingDegraded,
      droppedUnits: fitted.droppedUnits,
      compactedToolMessages: fitted.compactedToolMessages,
      breakdown: fitted.breakdown,
    };
  }

  return {
    messages: workingMessages,
    tools: effectiveTools,
    compacted: false,
    multimodalDegraded,
    toolCallingDegraded,
    droppedUnits: 0,
    compactedToolMessages: 0,
  };
}
