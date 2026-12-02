import { Injectable, Optional } from '@nestjs/common';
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

  constructor(
    private readonly skills: SkillScannerService,
    private readonly tools: ToolRegistryService,
    @Optional() private readonly config?: ConfigService,
    @Optional() private readonly guardrail?: GuardrailService,
  ) {}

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
      const validationError = this.validateInput(name, skill.inputSchema, input);
      if (validationError) {
        return this.invalidInputError(name, validationError);
      }
      if (skill.approval === 'required') {
        if (delegated) {
          return this.delegatedApprovalError(name);
        }
        if (options?.checkApproval && !options.approved) {
          throw new CapabilityApprovalRequired('skill', name, input);
        }
      }
      const policy = resolveToolGuardOptions(this.config, skill, options);
      if (this.guardrail?.inspectToolInput) {
        const inputCheck = this.guardrail.inspectToolInput(input);
        if (!inputCheck.safe) {
          return this.guardrailBlockedError(name, inputCheck.reason || 'Tool input blocked by guardrail');
        }
      }
      try {
        const rawOutput = await executeWithTimeout(
          name,
          signal => Promise.resolve().then(() => skill.execute(input, {
            ...context,
            ...(signal ? { signal } : {}),
            ...(policy.timeoutMs ? { timeoutMs: policy.timeoutMs } : {}),
          })),
          { timeoutMs: policy.timeoutMs, signal: parentSignal },
        );
        const inspected = this.guardrail?.inspectToolOutput
          ? this.guardrail.inspectToolOutput(rawOutput)
          : { safe: true, value: rawOutput, redacted: false, matchedTypes: [] };
        if (!inspected.safe) {
          return this.guardrailBlockedError(name, inspected.reason || 'Tool output blocked by guardrail');
        }
        const { output, truncated } = truncateToolOutput(inspected.value, policy.maxOutputChars);
        return {
          type: 'skill',
          name,
          output,
          ...(truncated ? { truncated: true } : {}),
          ...(inspected.redacted ? { redacted: true } : {}),
        };
      } catch (error) {
        if (parentSignal?.aborted && isCallerAbortError(error, parentSignal)) {
          throw error;
        }
        return this.executionError(name, error);
      }
    }

    const tool = toolAllowed ? this.tools.get(name) : undefined;
    if (tool) {
      const validationError = this.validateInput(name, tool.inputSchema, input);
      if (validationError) {
        return this.invalidInputError(name, validationError);
      }
      if (tool.approval === 'required') {
        if (delegated) {
          return this.delegatedApprovalError(name);
        }
        if (options?.checkApproval && !options.approved) {
          throw new CapabilityApprovalRequired('tool', name, input);
        }
      }
      const policy = resolveToolGuardOptions(this.config, tool, options);
      if (this.guardrail?.inspectToolInput) {
        const inputCheck = this.guardrail.inspectToolInput(input);
        if (!inputCheck.safe) {
          return this.guardrailBlockedError(name, inputCheck.reason || 'Tool input blocked by guardrail');
        }
      }
      try {
        const rawOutput = await executeWithTimeout(
          name,
          signal => Promise.resolve().then(() => tool.execute(input, {
            ...context,
            ...(signal ? { signal } : {}),
            ...(policy.timeoutMs ? { timeoutMs: policy.timeoutMs } : {}),
          })),
          { timeoutMs: policy.timeoutMs, signal: parentSignal },
        );
        const inspected = this.guardrail?.inspectToolOutput
          ? this.guardrail.inspectToolOutput(rawOutput)
          : { safe: true, value: rawOutput, redacted: false, matchedTypes: [] };
        if (!inspected.safe) {
          return this.guardrailBlockedError(name, inspected.reason || 'Tool output blocked by guardrail');
        }
        const { output, truncated } = truncateToolOutput(inspected.value, policy.maxOutputChars);
        return {
          type: 'tool',
          name,
          source: tool.source ?? 'builtin',
          output,
          ...(truncated ? { truncated: true } : {}),
          ...(inspected.redacted ? { redacted: true } : {}),
        };
      } catch (error) {
        if (parentSignal?.aborted && isCallerAbortError(error, parentSignal)) {
          throw error;
        }
        return this.executionError(name, error);
      }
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

  validateInput(name: string, schema: unknown, input: unknown): string | null {
    if (schema === undefined || schema === null || schema === true) {
      return null;
    }
    if (schema === false) {
      return `Invalid input for "${name}": input is rejected by schema`;
    }
    if (typeof schema !== 'object' || Array.isArray(schema)) {
      return `Invalid input schema for "${name}": schema must be a JSON Schema object or boolean`;
    }
    const schemaObj = schema as Record<string, unknown>;
    if (Object.keys(schemaObj).length === 0) {
      return null;
    }
    const cachedError = this.schemaErrorCache.get(schemaObj);
    if (cachedError) {
      return `Invalid input schema for "${name}": ${cachedError}`;
    }
    let validator = this.validatorCache.get(schemaObj);
    if (!validator) {
      try {
        validator = this.ajv.compile(schemaObj);
        this.validatorCache.set(schemaObj, validator);
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        this.schemaErrorCache.set(schemaObj, detail);
        return `Invalid input schema for "${name}": ${detail}`;
      }
    }
    try {
      const valid = validator(input);
      if (valid) {
        return null;
      }
      const detail = this.ajv.errorsText(validator.errors);
      return `Invalid input for "${name}": ${detail}`;
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      return `Invalid input for "${name}": schema validation failed (${detail})`;
    }
  }

  private invalidInputError(name: string, message: string): ExecutionResult {
    return {
      type: 'observe',
      name,
      error: { code: 'INVALID_CAPABILITY_INPUT', message },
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
