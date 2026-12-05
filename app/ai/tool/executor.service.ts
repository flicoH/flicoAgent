import { Inject, Injectable, Optional } from '@nestjs/common';
import Ajv from 'ajv';
import { ConfigService } from '../../config/config.service';
import { ExecutionResult } from '../contracts';
import { GuardrailService } from '../guardrail/guardrail.service';
import type { SkillDefinition } from '../skill/skill.interface';
import { SkillScannerService } from '../skill/skill-scanner.service';
import { resolveToolGuardOptions } from './internal/load-tools-config';
import {
  CapabilityTimeoutError,
  executeWithTimeout,
  isCallerAbortError,
  truncateToolOutput,
} from './internal/tool-guard';
import type { ToolDefinition } from './tool.interface';
import { ToolRegistryService } from './tool-registry.service';
import {
  computeToolInputHash,
  InMemoryToolLedgerStore,
  resolveCapabilityIdempotencyPolicy,
  TOOL_LEDGER_STORE,
  type ToolLedgerRecord,
  type ToolLedgerStore,
} from './tool-ledger';

export { CapabilityTimeoutError } from './internal/tool-guard';

export class CapabilityApprovalRequired extends Error {
  readonly code = 'CAPABILITY_APPROVAL_REQUIRED';

  constructor(
    readonly kind: 'skill' | 'tool',
    readonly capabilityName: string,
    readonly input: unknown,
  ) {
    super(`Capability "${capabilityName}" requires approval before execution`);
    this.name = 'CapabilityApprovalRequired';
  }
}

export class CapabilityInputInvalid extends Error {
  readonly code = 'INVALID_CAPABILITY_INPUT';

  constructor(
    readonly capabilityName: string,
    message: string,
  ) {
    super(message);
    this.name = 'CapabilityInputInvalid';
  }
}

export class CapabilityOutputInvalid extends Error {
  readonly code = 'INVALID_CAPABILITY_OUTPUT';

  constructor(
    readonly capabilityName: string,
    message: string,
  ) {
    super(message);
    this.name = 'CapabilityOutputInvalid';
  }
}

export class CapabilityGuardrailBlocked extends Error {
  readonly code = 'GUARDRAIL_BLOCKED';

  constructor(
    readonly capabilityName: string,
    message: string,
  ) {
    super(message);
    this.name = 'CapabilityGuardrailBlocked';
  }
}

export interface ExecuteOptions {
  approved?: boolean;
  checkApproval?: boolean;
  timeoutMs?: number;
  maxOutputChars?: number;
}

/**
 * 能力执行器服务 (ExecutorService)
 *
 * 【调度执行中枢】
 * 1. 按 Agent 白名单匹配 Skill（优先）或 Tool；
 * 2. 执行前通过 ajv 校验 inputSchema，不合法时返回 INVALID_CAPABILITY_INPUT 观察错误；
 * 3. 对声明 approval: 'required' 的能力强制执行审批拦截（委派运行直接拒绝，主运行抛出 CapabilityApprovalRequired 供编排器挂起）；
 * 4. 统一提供工具级超时保护（TOOL_TIMEOUT）与超大输出截断保护（truncated: true）；
 * 5. 提供 invokeSkill 直调入口，禁止通过直调绕过审批、Schema 校验与超时守卫。
 */
@Injectable()
export class ExecutorService {
  private readonly ajv = new Ajv({ allErrors: true, coerceTypes: false });
  private readonly validatorCache = new WeakMap<object, Ajv.ValidateFunction>();
  private readonly schemaErrorCache = new WeakMap<object, string>();
  private readonly ledgerStore: ToolLedgerStore;

  constructor(
    private readonly skills: SkillScannerService,
    private readonly tools: ToolRegistryService,
    @Optional() private readonly config?: ConfigService,
    @Optional() private readonly guardrail?: GuardrailService,
    @Optional() @Inject(TOOL_LEDGER_STORE) ledgerStore?: ToolLedgerStore,
  ) {
    this.ledgerStore = ledgerStore ?? new InMemoryToolLedgerStore();
  }

  getLedgerStore(): ToolLedgerStore {
    return this.ledgerStore;
  }

  getLedgerRecord(idempotencyKey: string): Promise<ToolLedgerRecord | null> {
    return this.ledgerStore.get(idempotencyKey);
  }

  /**
   * 直接调用 Skill（供 HTTP 直调端点或业务层使用）。
   * 同步检查 approval === 'required'、入参 Schema 与工具护栏，避免任何调用方绕过安全门禁。
   */
  invokeSkill(
    skill: SkillDefinition,
    input: unknown,
    context: Record<string, unknown> = {},
  ): Promise<unknown> {
    if (skill.approval === 'required') {
      throw new CapabilityApprovalRequired('skill', skill.name, input);
    }
    const validationError = this.validateInput(skill.name, skill.inputSchema, input);
    if (validationError) {
      throw new CapabilityInputInvalid(skill.name, validationError);
    }
    if (this.guardrail?.inspectToolInput) {
      const inputCheck = this.guardrail.inspectToolInput(input);
      if (!inputCheck.safe) {
        throw new CapabilityGuardrailBlocked(skill.name, inputCheck.reason || 'Tool input blocked by guardrail');
      }
    }
    const policy = resolveToolGuardOptions(this.config, skill);
    const parentSignal = context.signal instanceof AbortSignal ? context.signal : undefined;
    return executeWithTimeout(
      skill.name,
      signal => Promise.resolve().then(() => skill.execute(input, {
        ...context,
        ...(signal ? { signal } : {}),
        ...(policy.timeoutMs ? { timeoutMs: policy.timeoutMs } : {}),
      })),
      { timeoutMs: policy.timeoutMs, signal: parentSignal },
    ).then((rawOutput) => {
      const outputValidationError = this.validateOutput(skill.name, skill.outputSchema, rawOutput);
      if (outputValidationError) {
        throw new CapabilityOutputInvalid(skill.name, outputValidationError);
      }
      let finalOutput: unknown = rawOutput;
      if (this.guardrail?.inspectToolOutput) {
        const outputCheck = this.guardrail.inspectToolOutput(rawOutput);
        if (!outputCheck.safe) {
          throw new CapabilityGuardrailBlocked(skill.name, outputCheck.reason || 'Tool output blocked by guardrail');
        }
        finalOutput = outputCheck.value;
      }
      return truncateToolOutput(finalOutput, policy.maxOutputChars).output;
    });
  }

  /**
   * 预检能力归属、白名单与审批声明
   */
  resolveCapability(
    name: string,
    permissions?: { skills: string[]; tools: string[] },
  ): { kind: 'skill'; definition: SkillDefinition } | { kind: 'tool'; definition: ToolDefinition } | null {
    const skillAllowed = !permissions || permissions.skills.includes(name);
    const toolAllowed = !permissions || permissions.tools.includes(name);
    const skill = skillAllowed ? this.skills.get(name) : undefined;
    if (skill) return { kind: 'skill', definition: skill };
    const tool = toolAllowed ? this.tools.get(name) : undefined;
    if (tool) return { kind: 'tool', definition: tool };
    return null;
  }

  /**
   * 同步判断某次调用在当前参数与权限下是否会触发审批挂起（供并行批次设置审批屏障）
   */
  willRequireApproval(
    name: string,
    input: unknown,
    permissions?: { skills: string[]; tools: string[] },
    delegated = false,
  ): boolean {
    if (delegated) {
      return false;
    }
    const resolved = this.resolveCapability(name, permissions);
    if (!resolved || resolved.definition.approval !== 'required') {
      return false;
    }
    // 入参不合法会直接返回 INVALID_CAPABILITY_INPUT，不会进入审批挂起
    return this.validateInput(name, resolved.definition.inputSchema, input) === null;
  }

  /**
   * 执行指定名称的能力（Skill 或 Tool）
   */
  async execute(
    name: string,
    input: unknown,
    context: Record<string, unknown>,
    permissions?: { skills: string[]; tools: string[] },
    delegated = false,
    options?: ExecuteOptions,
  ): Promise<ExecutionResult> {
    const skillAllowed = !permissions || permissions.skills.includes(name);
    const toolAllowed = !permissions || permissions.tools.includes(name);
    const parentSignal = context?.signal instanceof AbortSignal ? context.signal : undefined;

    const skill = skillAllowed ? this.skills.get(name) : undefined;
    if (skill) {
      return this.executeResolvedCapability('skill', name, skill, input, context, delegated, options, parentSignal);
    }

    const tool = toolAllowed ? this.tools.get(name) : undefined;
    if (tool) {
      return this.executeResolvedCapability('tool', name, tool, input, context, delegated, options, parentSignal);
    }

    return {
      type: 'observe',
      name,
      error: {
        code: skillAllowed || toolAllowed ? 'CAPABILITY_NOT_FOUND' : 'CAPABILITY_NOT_ALLOWED',
        message: skillAllowed || toolAllowed
          ? `Skill or tool "${name}" is not registered`
          : `Skill or tool "${name}" is unavailable to this Agent`,
      },
    };
  }

  private async executeResolvedCapability(
    kind: 'skill' | 'tool',
    name: string,
    capability: SkillDefinition | ToolDefinition,
    input: unknown,
    context: Record<string, unknown>,
    delegated: boolean,
    options?: ExecuteOptions,
    parentSignal?: AbortSignal,
  ): Promise<ExecutionResult> {
    const validationError = this.validateInput(name, capability.inputSchema, input);
    if (validationError) {
      return this.invalidInputError(name, validationError);
    }
    if (capability.approval === 'required') {
      if (delegated) {
        return this.delegatedApprovalError(name);
      }
      if (options?.checkApproval && !options.approved) {
        throw new CapabilityApprovalRequired(kind, name, input);
      }
    }
    const policy = resolveToolGuardOptions(this.config, capability, options);
    if (this.guardrail?.inspectToolInput) {
      const inputCheck = this.guardrail.inspectToolInput(input);
      if (!inputCheck.safe) {
        return this.guardrailBlockedError(name, inputCheck.reason || 'Tool input blocked by guardrail');
      }
    }

    const rawIdempotencyKey = typeof context?.idempotencyKey === 'string' && context.idempotencyKey.trim()
      ? context.idempotencyKey.trim()
      : undefined;
    const { sideEffect, retryable } = resolveCapabilityIdempotencyPolicy(capability, input);
    const inputHash = rawIdempotencyKey ? computeToolInputHash(input) : '';
    const source = kind === 'tool' ? ((capability as ToolDefinition).source ?? 'builtin') : undefined;

    if (rawIdempotencyKey) {
      const acquired = await this.acquireLedgerSlot({
        idempotencyKey: rawIdempotencyKey,
        runId: typeof context?.runId === 'string' ? context.runId : undefined,
        toolCallId: typeof context?.toolCallId === 'string' ? context.toolCallId : undefined,
        capabilityKind: kind,
        capabilityName: name,
        inputHash,
        sideEffect,
        retryable,
      });
      if ('replayedResult' in acquired) {
        return acquired.replayedResult;
      }
    }

    const buildSuccessResult = (rawOutput: unknown): ExecutionResult => {
      const outputError = this.validateOutput(name, capability.outputSchema, rawOutput);
      if (outputError) {
        return this.invalidOutputError(name, outputError);
      }
      const inspected = this.guardrail?.inspectToolOutput
        ? this.guardrail.inspectToolOutput(rawOutput)
        : { safe: true, value: rawOutput, redacted: false, matchedTypes: [] };
      if (!inspected.safe) {
        return this.guardrailBlockedError(name, inspected.reason || 'Tool output blocked by guardrail');
      }
      const { output, truncated } = truncateToolOutput(inspected.value, policy.maxOutputChars);
      return {
        type: kind,
        name,
        ...(source ? { source } : {}),
        ...(rawIdempotencyKey ? { idempotencyKey: rawIdempotencyKey } : {}),
        output,
        ...(truncated ? { truncated: true } : {}),
        ...(inspected.redacted ? { redacted: true } : {}),
      };
    };

    try {
      const rawOutput = await executeWithTimeout(
        name,
        signal => Promise.resolve().then(() => capability.execute(input, {
          ...context,
          ...(signal ? { signal } : {}),
          ...(policy.timeoutMs ? { timeoutMs: policy.timeoutMs } : {}),
        })),
        {
          timeoutMs: policy.timeoutMs,
          signal: parentSignal,
          onLateResolve: rawIdempotencyKey
            ? async (lateOutput) => {
              const built = buildSuccessResult(lateOutput);
              const nowIso = new Date().toISOString();
              await this.ledgerStore.update(rawIdempotencyKey, (record) => {
                record.lateCompleted = true;
                record.lateOutcome = built.error ? 'failed' : 'succeeded';
                record.result = built;
                if (built.error) {
                  record.error = built.error;
                }
                record.updatedAt = nowIso;
                record.completedAt = nowIso;
              });
            }
            : undefined,
          onLateReject: rawIdempotencyKey
            ? async (lateError) => {
              const nowIso = new Date().toISOString();
              await this.ledgerStore.update(rawIdempotencyKey, (record) => {
                record.lateCompleted = true;
                record.lateOutcome = 'failed';
                record.error = {
                  code: 'EXECUTION_FAILED',
                  message: lateError instanceof Error ? lateError.message : String(lateError),
                };
                record.updatedAt = nowIso;
                record.completedAt = nowIso;
              });
            }
            : undefined,
        },
      );

      const finalResult = buildSuccessResult(rawOutput);
      if (rawIdempotencyKey) {
        const nowIso = new Date().toISOString();
        await this.ledgerStore.update(rawIdempotencyKey, (record) => {
          record.status = finalResult.error ? 'failed' : 'succeeded';
          record.result = finalResult;
          if (finalResult.error) {
            record.error = finalResult.error;
          } else {
            delete record.error;
          }
          record.updatedAt = nowIso;
          record.completedAt = nowIso;
        });
      }
      return finalResult;
    } catch (error) {
      if (parentSignal?.aborted && isCallerAbortError(error, parentSignal)) {
        if (rawIdempotencyKey) {
          const nowIso = new Date().toISOString();
          await this.ledgerStore.update(rawIdempotencyKey, (record) => {
            record.status = sideEffect || !retryable ? 'unknown' : 'failed';
            record.error = { code: 'RUN_ABORTED', message: error instanceof Error ? error.message : String(error) };
            record.updatedAt = nowIso;
          }).catch(() => undefined);
        }
        throw error;
      }
      const errResult = this.executionError(name, error);
      const isTimeout = error instanceof CapabilityTimeoutError;
      const outcomeUnknown = isTimeout && (sideEffect || !retryable);
      if (rawIdempotencyKey) {
        const nowIso = new Date().toISOString();
        await this.ledgerStore.update(rawIdempotencyKey, (record) => {
          record.status = outcomeUnknown ? 'unknown' : 'failed';
          record.error = errResult.error;
          record.updatedAt = nowIso;
          if (!outcomeUnknown) {
            record.completedAt = nowIso;
          }
        }).catch(() => undefined);
      }
      return {
        ...errResult,
        ...(rawIdempotencyKey ? { idempotencyKey: rawIdempotencyKey } : {}),
        ...(outcomeUnknown ? { outcomeUnknown: true } : {}),
      };
    }
  }

  private async acquireLedgerSlot(params: {
    idempotencyKey: string;
    runId?: string;
    toolCallId?: string;
    capabilityKind: 'skill' | 'tool';
    capabilityName: string;
    inputHash: string;
    sideEffect: boolean;
    retryable: boolean;
  }): Promise<{ acquired: true } | { acquired: false; replayedResult: ExecutionResult }> {
    const now = new Date().toISOString();
    const initial: ToolLedgerRecord = {
      idempotencyKey: params.idempotencyKey,
      ...(params.runId ? { runId: params.runId } : {}),
      ...(params.toolCallId ? { toolCallId: params.toolCallId } : {}),
      capabilityKind: params.capabilityKind,
      capabilityName: params.capabilityName,
      inputHash: params.inputHash,
      sideEffect: params.sideEffect,
      retryable: params.retryable,
      status: 'running',
      attempts: 1,
      startedAt: now,
      updatedAt: now,
    };

    const { acquired, existing } = await this.ledgerStore.tryAcquire(initial);
    if (acquired || !existing) {
      return { acquired: true };
    }

    if (existing.inputHash !== params.inputHash || existing.capabilityName !== params.capabilityName) {
      return {
        acquired: false,
        replayedResult: {
          type: 'observe',
          name: params.capabilityName,
          idempotencyKey: params.idempotencyKey,
          error: {
            code: 'IDEMPOTENCY_CONFLICT',
            message: `Idempotency key "${params.idempotencyKey}" was already used with different tool or arguments`,
          },
        },
      };
    }

    if (existing.status === 'succeeded' && existing.result) {
      return {
        acquired: false,
        replayedResult: {
          ...existing.result,
          idempotencyKey: params.idempotencyKey,
          replayed: true,
        },
      };
    }

    if (existing.status === 'running') {
      return {
        acquired: false,
        replayedResult: {
          type: 'observe',
          name: params.capabilityName,
          idempotencyKey: params.idempotencyKey,
          error: {
            code: 'TOOL_EXECUTION_IN_PROGRESS',
            message: `Capability "${params.capabilityName}" with idempotencyKey "${params.idempotencyKey}" is currently executing`,
          },
        },
      };
    }

    if (existing.status === 'unknown') {
      if (!existing.retryable) {
        return {
          acquired: false,
          replayedResult: {
            type: 'observe',
            name: params.capabilityName,
            idempotencyKey: params.idempotencyKey,
            outcomeUnknown: true,
            error: {
              code: 'TOOL_OUTCOME_UNKNOWN',
              message: `Previous invocation of "${params.capabilityName}" timed out or aborted with unknown side-effect outcome; duplicate execution blocked`,
            },
          },
        };
      }
    } else if (existing.status === 'failed' && !existing.retryable) {
      return {
        acquired: false,
        replayedResult: {
          type: 'observe',
          name: params.capabilityName,
          idempotencyKey: params.idempotencyKey,
          error: existing.error ?? {
            code: 'EXECUTION_FAILED',
            message: `Non-retryable capability "${params.capabilityName}" previously failed`,
          },
        },
      };
    }

    let reclaimed = false;
    let latestRecord: ToolLedgerRecord | null = null;
    latestRecord = await this.ledgerStore.update(params.idempotencyKey, (record) => {
      if (record.status === 'failed' || (record.status === 'unknown' && record.retryable)) {
        reclaimed = true;
        record.status = 'running';
        record.attempts = (record.attempts ?? 1) + 1;
        record.updatedAt = new Date().toISOString();
        delete record.completedAt;
      }
    });

    if (reclaimed) {
      return { acquired: true };
    }
    if (latestRecord?.status === 'succeeded' && latestRecord.result) {
      return {
        acquired: false,
        replayedResult: {
          ...latestRecord.result,
          idempotencyKey: params.idempotencyKey,
          replayed: true,
        },
      };
    }
    return {
      acquired: false,
      replayedResult: {
        type: 'observe',
        name: params.capabilityName,
        idempotencyKey: params.idempotencyKey,
        ...(latestRecord?.status === 'unknown' ? { outcomeUnknown: true } : {}),
        error: latestRecord?.error ?? {
          code: 'TOOL_EXECUTION_IN_PROGRESS',
          message: `Capability "${params.capabilityName}" could not re-acquire idempotency slot`,
        },
      },
    };
  }

  validateInput(name: string, schema: unknown, input: unknown): string | null {
    return this.validateWithSchema(name, 'input', schema, input);
  }

  validateOutput(name: string, schema: unknown, output: unknown): string | null {
    return this.validateWithSchema(name, 'output', schema, output);
  }

  private validateWithSchema(
    name: string,
    direction: 'input' | 'output',
    schema: unknown,
    value: unknown,
  ): string | null {
    if (schema === undefined || schema === null || schema === true) {
      return null;
    }
    if (schema === false) {
      return `Invalid ${direction} for "${name}": ${direction} is rejected by schema`;
    }
    if (typeof schema !== 'object' || Array.isArray(schema)) {
      return `Invalid ${direction} schema for "${name}": schema must be a JSON Schema object or boolean`;
    }
    const schemaObj = schema as Record<string, unknown>;
    if (Object.keys(schemaObj).length === 0) {
      return null;
    }
    const cachedError = this.schemaErrorCache.get(schemaObj);
    if (cachedError) {
      return `Invalid ${direction} schema for "${name}": ${cachedError}`;
    }
    let validator = this.validatorCache.get(schemaObj);
    if (!validator) {
      try {
        validator = this.ajv.compile(schemaObj);
        this.validatorCache.set(schemaObj, validator);
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        this.schemaErrorCache.set(schemaObj, detail);
        return `Invalid ${direction} schema for "${name}": ${detail}`;
      }
    }
    try {
      const valid = validator(value);
      if (valid) {
        return null;
      }
      const detail = this.ajv.errorsText(validator.errors);
      return `Invalid ${direction} for "${name}": ${detail}`;
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      return `Invalid ${direction} for "${name}": schema validation failed (${detail})`;
    }
  }

  private invalidInputError(name: string, message: string): ExecutionResult {
    return {
      type: 'observe',
      name,
      error: { code: 'INVALID_CAPABILITY_INPUT', message },
    };
  }

  private invalidOutputError(name: string, message: string): ExecutionResult {
    return {
      type: 'observe',
      name,
      error: { code: 'INVALID_CAPABILITY_OUTPUT', message },
    };
  }

  private guardrailBlockedError(name: string, message: string): ExecutionResult {
    return {
      type: 'observe',
      name,
      error: { code: 'GUARDRAIL_BLOCKED', message },
    };
  }

  private delegatedApprovalError(name: string): ExecutionResult {
    return {
      type: 'observe',
      name,
      error: { code: 'DELEGATE_APPROVAL_REQUIRED', message: 'Delegated runs cannot request approval' },
    };
  }

  private executionError(name: string, error: unknown): ExecutionResult {
    if (error instanceof CapabilityTimeoutError) {
      return {
        type: 'observe',
        name,
        error: {
          code: 'TOOL_TIMEOUT',
          message: error.message,
        },
      };
    }
    if (error && typeof error === 'object' && (error as { code?: unknown }).code === 'MCP_TOOL_ERROR') {
      return {
        type: 'observe',
        name,
        error: {
          code: 'MCP_TOOL_ERROR',
          message: error instanceof Error ? error.message : String(error),
        },
      };
    }
    return {
      type: 'observe',
      name,
      error: {
        code: 'EXECUTION_FAILED',
        message: error instanceof Error ? error.message : String(error),
      },
    };
  }
}
