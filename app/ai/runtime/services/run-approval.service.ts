import { ConflictException, HttpStatus, Injectable, Optional } from '@nestjs/common';
import { ConfigService } from '../../../config/config.service';
import type { AgentDefinition } from '../../agent/agent.interface';
import type {
  AgentDefinitionSnapshot,
  ApprovalResumeAuditEntry,
  RunContinuation,
  Step,
  TraceRun,
} from '../../contracts';
import { SkillScannerService } from '../../skill/skill-scanner.service';
import { ExecutorService } from '../../tool/executor.service';
import { ToolRegistryService } from '../../tool/tool-registry.service';
import { TraceService } from '../../trace/trace.service';
import {
  type ApprovalResumePolicy,
  captureAgentDefinitionSnapshot,
  resolveApprovalResumePolicy,
  toDefinitionVersionInfo,
  validateApprovalResumeCompatibility,
} from '../internal/definition-version';

/** 允许单次审批恢复覆盖全局定义版本策略。 */
export interface ClaimApprovalOptions {
  versionPolicy?: ApprovalResumePolicy;
}

/** 审批原子领取后的运行、续执行上下文及定义校验结果。 */
export interface ClaimedApprovalDecision {
  updated: TraceRun;
  continuation: RunContinuation;
  approvalStep: Step;
  effectiveAgent: AgentDefinition;
  policy: ApprovalResumePolicy;
  pinnedDigest?: string;
  currentDigest: string;
  drift: Record<string, boolean>;
}

/** 负责审批恢复前的定义兼容性校验和审批决定的原子领取。 */
@Injectable()
export class RunApprovalService {
  constructor(
    private readonly skills: SkillScannerService,
    private readonly tools: ToolRegistryService,
    private readonly executor: ExecutorService,
    private readonly trace: TraceService,
    @Optional() private readonly config?: ConfigService,
  ) {}

  /** 结合当前技能、工具和运行配置生成可持久化定义快照。 */
  captureSnapshot(agent: AgentDefinition, resolvedPrompt?: string): AgentDefinitionSnapshot {
    return captureAgentDefinitionSnapshot({
      agent,
      skills: this.skills,
      tools: this.tools,
      config: this.config,
      resolvedPrompt,
    });
  }

  /** 将完整定义快照转换为可公开的版本摘要。 */
  toVersionInfo(snapshot?: AgentDefinitionSnapshot) {
    return toDefinitionVersionInfo(snapshot);
  }

  /** 先验证恢复兼容性，再在 Trace 原子更新内消费审批；重复或已失效的审批返回冲突。 */
  async claimApprovalDecision(params: {
    runId: string;
    approvalId: string;
    approved: boolean;
    existing: TraceRun;
    currentAgent: AgentDefinition;
    workerId: string;
    leaseExpiresAt: string;
    options?: ClaimApprovalOptions;
  }): Promise<ClaimedApprovalDecision> {
    const {
      runId,
      approvalId,
      approved,
      existing,
      currentAgent,
      workerId,
      leaseExpiresAt,
      options,
    } = params;

    const existingContinuation = existing.continuation!;
    const pinnedSnapshot = existingContinuation.definitionSnapshot ?? existing.definitionSnapshot;
    const currentSnapshot = this.captureSnapshot(currentAgent);
    const policy = resolveApprovalResumePolicy(this.config, options?.versionPolicy);

    const compat = validateApprovalResumeCompatibility({
      snapshot: pinnedSnapshot,
      currentAgent,
      currentSnapshot,
      pendingToolCalls: existingContinuation.toolCalls ?? [],
      pendingIndex: existingContinuation.pendingIndex ?? 0,
      policy,
      validateInput: (name, schema, input) => this.executor.validateInput(name, schema, input),
      resolveCapability: (name, perms) => this.executor.resolveCapability(name, perms),
    });

    if (!compat.compatible) {
      throw Object.assign(
        new ConflictException({
          code: compat.code,
          message: compat.message,
          pinnedDigest: compat.pinnedDigest,
          currentDigest: compat.currentDigest,
          drift: compat.drift,
        }),
        { status: HttpStatus.CONFLICT },
      );
    }

    const driftMap: Record<string, boolean> = { ...compat.drift };
    let claimedContinuation: RunContinuation | undefined;
    let claimedStep: Step | undefined;

    const updated = await this.trace.updateRun(runId, (record) => {
      if (record.status !== 'waiting_approval' || !record.approval || record.approval.id !== approvalId || !record.continuation) {
        throw Object.assign(new ConflictException('Approval ID is invalid or already decided'), { status: HttpStatus.CONFLICT });
      }
      const pendingApproval = record.approval;
      const continuation = record.continuation;
      const resumedAt = new Date().toISOString();
      const approvalStep: Step = {
        type: 'approval',
        iteration: continuation.iteration,
        name: pendingApproval.name,
        input: pendingApproval.input,
        output: {
          approvalId,
          approved,
          versionPolicy: policy,
          ...(compat.pinnedDigest ? { pinnedDigest: compat.pinnedDigest } : {}),
          currentDigest: compat.currentDigest,
          ...(compat.drift.anyChanged ? { drift: driftMap } : {}),
        },
        toolCallId: continuation.pendingCallId,
        timestamp: resumedAt,
      };
      const auditEntry: ApprovalResumeAuditEntry = {
        approvalId,
        approved,
        policy,
        ...(compat.pinnedDigest ? { pinnedDigest: compat.pinnedDigest } : {}),
        currentDigest: compat.currentDigest,
        drift: driftMap,
        resumedAt,
      };
      claimedContinuation = continuation;
      claimedStep = approvalStep;
      record.steps.push(approvalStep);
      record.resumeAudit = [...(record.resumeAudit ?? []), auditEntry];
      record.status = 'queued';
      record.workerId = workerId;
      record.leaseExpiresAt = leaseExpiresAt;
      delete record.approval;
    });

    return {
      updated,
      continuation: claimedContinuation ?? existingContinuation,
      approvalStep: claimedStep!,
      effectiveAgent: compat.effectiveAgent,
      policy,
      pinnedDigest: compat.pinnedDigest,
      currentDigest: compat.currentDigest,
      drift: driftMap,
    };
  }
}
