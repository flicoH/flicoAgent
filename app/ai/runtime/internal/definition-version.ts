import { createHash } from 'node:crypto';
import type { ConfigService } from '../../../config/config.service';
import type { AgentDefinition } from '../../agent/agent.interface';
import type {
  AgentDefinitionSnapshot,
  AgentDefinitionVersionInfo,
  ToolSchemaSnapshotEntry,
} from '../../contracts';
import type { SkillScannerService } from '../../skill/skill-scanner.service';
import type { ToolRegistryService } from '../../tool/tool-registry.service';

/** 审批恢复策略：pinned 沿用快照配置，strict 拒绝定义漂移，latest 使用当前定义。 */
export type ApprovalResumePolicy = 'pinned' | 'strict' | 'latest';

/** 按版本、提示词、模型与工具 Schema 分解定义漂移，供恢复校验和审计使用。 */
export interface DefinitionDriftReport {
  anyChanged: boolean;
  versionChanged: boolean;
  promptChanged: boolean;
  modelChanged: boolean;
  toolSchemasChanged: boolean;
}

export type ApprovalResumeCompatibilityResult =
  | {
    compatible: true;
    effectiveAgent: AgentDefinition;
    drift: DefinitionDriftReport;
    pinnedDigest?: string;
    currentDigest: string;
  }
  | {
    compatible: false;
    code: 'DEFINITION_VERSION_MISMATCH' | 'DEFINITION_VERSION_INCOMPATIBLE';
    message: string;
    drift: DefinitionDriftReport;
    pinnedDigest?: string;
    currentDigest: string;
  };

/** 递归排序对象键以稳定摘要；函数仅记录源码，无法捕获闭包外部状态。 */
function normalizeValue(value: unknown): unknown {
  if (value === null || typeof value !== 'object') {
    if (typeof value === 'function') {
      return Function.prototype.toString.call(value);
    }
    return value;
  }
  if (Array.isArray(value)) {
    return value.map(item => normalizeValue(item));
  }
  const obj = value as Record<string, unknown>;
  const sorted: Record<string, unknown> = {};
  for (const key of Object.keys(obj).sort()) {
    const val = obj[key];
    if (val !== undefined) {
      sorted[key] = normalizeValue(val);
    }
  }
  return sorted;
}

/** 生成与对象属性插入顺序无关的 JSON，用于定义摘要和 Schema 比较。 */
export function canonicalJson(value: unknown): string {
  return JSON.stringify(normalizeValue(value)) ?? 'null';
}

function sha256Hex(value: unknown): string {
  const input = typeof value === 'string' ? value : canonicalJson(value);
  return createHash('sha256').update(input).digest('hex');
}

/** 优先采用调用方覆盖值，其次读取配置；无有效配置时使用 pinned。 */
export function resolveApprovalResumePolicy(
  config?: Pick<ConfigService, 'get'>,
  override?: ApprovalResumePolicy,
): ApprovalResumePolicy {
  const candidate = override ?? config?.get<unknown>('ai.runtime.approvalResumePolicy');
  if (candidate === 'strict' || candidate === 'latest' || candidate === 'pinned') {
    return candidate;
  }
  return 'pinned';
}

/** 只拷贝可持久化的 Agent 配置；内联图函数在摘要验证通过后复用当前实现。 */
function cloneSerializableAgent(agent: AgentDefinition): Record<string, unknown> {
  return structuredClone({
    name: agent.name,
    ...(agent.workflow ? { workflow: agent.workflow } : {}),
    ...(agent.version !== undefined ? { version: agent.version } : {}),
    skills: [...(agent.skills ?? [])],
    tools: [...(agent.tools ?? [])],
    ...(agent.prompt !== undefined ? { prompt: agent.prompt } : {}),
    ...(agent.promptFile !== undefined ? { promptFile: agent.promptFile } : {}),
    ...(agent.model !== undefined ? { model: agent.model } : {}),
    ...(agent.fallbacks !== undefined ? { fallbacks: [...agent.fallbacks] } : {}),
    ...(agent.temperature !== undefined ? { temperature: agent.temperature } : {}),
    ...(agent.maxTokens !== undefined ? { maxTokens: agent.maxTokens } : {}),
    ...(agent.topP !== undefined ? { topP: agent.topP } : {}),
    ...(agent.timeoutMs !== undefined ? { timeoutMs: agent.timeoutMs } : {}),
    ...(agent.timeout !== undefined ? { timeout: agent.timeout } : {}),
    ...(agent.outputSchema !== undefined ? { outputSchema: agent.outputSchema } : {}),
    ...(agent.maxOutputRetries !== undefined ? { maxOutputRetries: agent.maxOutputRetries } : {}),
    ...(agent.toolConcurrency !== undefined ? { toolConcurrency: agent.toolConcurrency } : {}),
    ...(agent.ragFilter !== undefined ? { ragFilter: agent.ragFilter } : {}),
    ...(agent.delegates !== undefined ? { delegates: [...agent.delegates] } : {}),
    ...(agent.delegationOnly !== undefined ? { delegationOnly: agent.delegationOnly } : {}),
    ...(agent.mode !== undefined ? { mode: agent.mode } : {}),
    ...(agent.maxReflectionRevisions !== undefined ? { maxReflectionRevisions: agent.maxReflectionRevisions } : {}),
  });
}

/** 捕获审批暂停时的配置及能力 Schema 摘要；工作流闭包依赖变化需由 Agent version 显式标识。 */
export function captureAgentDefinitionSnapshot(params: {
  agent: AgentDefinition;
  skills?: Pick<SkillScannerService, 'get'>;
  tools?: Pick<ToolRegistryService, 'get'>;
  config?: Pick<ConfigService, 'get'>;
  resolvedPrompt?: string;
}): AgentDefinitionSnapshot {
  const { agent, skills, tools, config, resolvedPrompt } = params;
  const promptText = resolvedPrompt ?? agent.prompt ?? '';
  const promptDigest = sha256Hex(promptText);

  const modelConfig = {
    model: agent.model ?? config?.get<string>('ai.llm.default') ?? null,
    fallbacks: agent.fallbacks ?? config?.get<string[]>('ai.llm.fallbacks') ?? [],
    temperature: agent.temperature ?? null,
    maxTokens: agent.maxTokens ?? null,
    topP: agent.topP ?? null,
    timeoutMs: agent.timeoutMs ?? agent.timeout ?? null,
    outputSchema: agent.outputSchema ?? null,
    maxOutputRetries: agent.maxOutputRetries ?? null,
    mode: agent.mode ?? 'react',
    maxReflectionRevisions: agent.maxReflectionRevisions ?? null,
  };
  const modelConfigDigest = sha256Hex(modelConfig);

  const toolSchemas: Record<string, ToolSchemaSnapshotEntry> = {};
  for (const skillName of agent.skills ?? []) {
    const skill = skills?.get(skillName);
    if (skill) {
      toolSchemas[skillName] = {
        kind: 'skill',
        description: skill.description ?? '',
        inputSchema: normalizeValue(skill.inputSchema ?? {}),
        ...(skill.approval ? { approval: skill.approval } : {}),
        ...(typeof skill.sideEffect === 'boolean' ? { sideEffect: skill.sideEffect } : {}),
        ...(typeof skill.retryable === 'boolean' ? { retryable: skill.retryable } : {}),
      };
    }
  }
  for (const toolName of agent.tools ?? []) {
    if (toolSchemas[toolName]) continue;
    const tool = tools?.get(toolName);
    if (tool) {
      toolSchemas[toolName] = {
        kind: 'tool',
        description: tool.description ?? '',
        inputSchema: normalizeValue(tool.inputSchema ?? {}),
        ...(tool.approval ? { approval: tool.approval } : {}),
        ...(typeof tool.sideEffect === 'boolean' ? { sideEffect: tool.sideEffect } : {}),
        ...(typeof tool.retryable === 'boolean' ? { retryable: tool.retryable } : {}),
      };
    }
  }

  const workflowDigest = sha256Hex({ workflow: agent.workflow ?? null, extension: agent.graphExtension ?? (agent.workflow ? config?.get<Record<string, unknown>>('ai.runtime.graphExtensions')?.[agent.workflow] : null) });
  const toolSchemasDigest = sha256Hex(toolSchemas);
  const digest = sha256Hex({
    name: agent.name,
    version: agent.version ?? null,
    promptDigest,
    toolSchemasDigest,
    modelConfigDigest,
    skills: agent.skills ?? [],
    tools: agent.tools ?? [],
    delegates: agent.delegates ?? [],
    ragFilter: agent.ragFilter ?? null,
    toolConcurrency: agent.toolConcurrency ?? null,
    workflowDigest,
  });

  return {
    ...(agent.version ? { agentVersion: agent.version } : {}),
    digest,
    promptDigest,
    toolSchemasDigest,
    modelConfigDigest,
    workflowDigest,
    capturedAt: new Date().toISOString(),
    agentDefinition: cloneSerializableAgent(agent),
    toolSchemas,
  };
}

/** 提取可公开的版本摘要，避免把完整提示词和工具定义带入版本展示数据。 */
export function toDefinitionVersionInfo(
  snapshot?: AgentDefinitionSnapshot | AgentDefinitionVersionInfo | null,
): AgentDefinitionVersionInfo | undefined {
  if (!snapshot) return undefined;
  return {
    ...(snapshot.agentVersion ? { agentVersion: snapshot.agentVersion } : {}),
    digest: snapshot.digest,
    promptDigest: snapshot.promptDigest,
    toolSchemasDigest: snapshot.toolSchemasDigest,
    modelConfigDigest: snapshot.modelConfigDigest,
    ...(snapshot.capturedAt ? { capturedAt: snapshot.capturedAt } : {}),
  };
}

/** 恢复前校验定义漂移与待执行调用的 Schema；无法安全复用的 pinned 工作流直接拒绝恢复。 */
export function validateApprovalResumeCompatibility(params: {
  snapshot?: AgentDefinitionSnapshot;
  currentAgent: AgentDefinition;
  currentSnapshot: AgentDefinitionSnapshot;
  pendingToolCalls: ReadonlyArray<{ id: string; name: string; args: unknown }>;
  pendingIndex: number;
  policy: ApprovalResumePolicy;
  delegateToolName?: string;
  validateInput: (name: string, schema: unknown, input: unknown) => string | null;
  resolveCapability: (
    name: string,
    permissions?: { skills: string[]; tools: string[] },
  ) => { kind: 'skill' | 'tool'; definition: { inputSchema: unknown } } | null;
}): ApprovalResumeCompatibilityResult {
  const {
    snapshot,
    currentAgent,
    currentSnapshot,
    pendingToolCalls,
    pendingIndex,
    policy,
    delegateToolName = 'agent-delegate',
    validateInput,
    resolveCapability,
  } = params;

  if (!snapshot) {
    return {
      compatible: true,
      effectiveAgent: currentAgent,
      drift: {
        anyChanged: false,
        versionChanged: false,
        promptChanged: false,
        modelChanged: false,
        toolSchemasChanged: false,
      },
      currentDigest: currentSnapshot.digest,
    };
  }

  const versionChanged = (snapshot.agentVersion ?? null) !== (currentSnapshot.agentVersion ?? null);
  const promptChanged = snapshot.promptDigest !== currentSnapshot.promptDigest;
  const modelChanged = snapshot.modelConfigDigest !== currentSnapshot.modelConfigDigest;
  const toolSchemasChanged = snapshot.toolSchemasDigest !== currentSnapshot.toolSchemasDigest;
  const anyChanged = snapshot.digest !== currentSnapshot.digest
    || versionChanged
    || promptChanged
    || modelChanged
    || toolSchemasChanged;

  const drift: DefinitionDriftReport = {
    anyChanged,
    versionChanged,
    promptChanged,
    modelChanged,
    toolSchemasChanged,
  };

  const missingWorkflowSnapshot = snapshot.workflowDigest === undefined && Boolean(currentAgent.workflow || currentAgent.graphExtension);
  const workflowChanged = snapshot.workflowDigest !== undefined && snapshot.workflowDigest !== currentSnapshot.workflowDigest;
  if ((policy === 'strict' && (anyChanged || missingWorkflowSnapshot)) || (policy === 'pinned' && (workflowChanged || missingWorkflowSnapshot))) {
    return {
      compatible: false,
      code: 'DEFINITION_VERSION_MISMATCH',
      message: `Agent "${currentAgent.name}" definition changed since pause (pinned=${snapshot.digest.slice(0, 12)}, current=${currentSnapshot.digest.slice(0, 12)})`,
      drift,
      pinnedDigest: snapshot.digest,
      currentDigest: currentSnapshot.digest,
    };
  }

  // 校验尚未执行的待决工具调用在当前实现中是否依然存在且参数 Schema 兼容
  const pinnedAgent = snapshot.agentDefinition as unknown as AgentDefinition;
  const effectivePermissions = policy === 'pinned'
    ? { skills: pinnedAgent.skills ?? [], tools: pinnedAgent.tools ?? [] }
    : { skills: currentAgent.skills ?? [], tools: currentAgent.tools ?? [] };

  for (let i = Math.max(0, pendingIndex); i < pendingToolCalls.length; i++) {
    const call = pendingToolCalls[i];
    if (!call || call.name === delegateToolName) continue;
    const capability = resolveCapability(call.name, effectivePermissions);
    if (!capability) {
      return {
        compatible: false,
        code: 'DEFINITION_VERSION_INCOMPATIBLE',
        message: `Capability "${call.name}" required by paused run is no longer available`,
        drift,
        pinnedDigest: snapshot.digest,
        currentDigest: currentSnapshot.digest,
      };
    }

    const pinnedSchema = snapshot.toolSchemas[call.name]?.inputSchema;
    const currentSchema = normalizeValue(capability.definition.inputSchema ?? {});
    if (canonicalJson(pinnedSchema ?? {}) !== canonicalJson(currentSchema)) {
      const schemaError = validateInput(call.name, capability.definition.inputSchema, call.args);
      if (schemaError) {
        return {
          compatible: false,
          code: 'DEFINITION_VERSION_INCOMPATIBLE',
          message: `Capability "${call.name}" schema changed incompatibly for paused call: ${schemaError}`,
          drift,
          pinnedDigest: snapshot.digest,
          currentDigest: currentSnapshot.digest,
        };
      }
    }
  }

  return {
    compatible: true,
    effectiveAgent: policy === 'pinned' ? { ...pinnedAgent, ...(currentAgent.graphExtension ? { graphExtension: currentAgent.graphExtension } : {}) } : currentAgent,
    drift,
    pinnedDigest: snapshot.digest,
    currentDigest: currentSnapshot.digest,
  };
}
