import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  HttpException,
  HttpStatus,
  Injectable,
  NotFoundException,
  OnModuleDestroy,
  Optional,
} from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import type { QuotaLimits } from '../../../config/bootstrap-options';
import { ConfigService } from '../../../config/config.service';
import type { AgentDefinition, AgentLoopMode } from '../../agent/agent.interface';
import { AgentScannerService } from '../../agent/agent-scanner.service';
import {
  AgentRunAccess,
  Citation,
  ExecutionResult,
  LlmMessage,
  LlmUserContent,
  PendingApproval,
  RunContinuation,
  RunFailure,
  RunResult,
  RunStatus,
  RunSummary,
  RuntimeEvent,
  Step,
  TraceRun,
} from '../../contracts';
import {
  createQuotaExceededException,
  isQuotaAdmitted,
} from '../../governance/quota.guard';
import { QuotaService } from '../../governance/quota.service';
import { GuardrailService } from '../../guardrail/guardrail.service';
import { redactValueGraph } from '../../guardrail/internal/pii-redactor';
import { CheckpointService } from '../../memory/checkpoint.service';
import {
  computeScopedCheckpointId,
  extractConstraintsFromMessages,
  isScopedCheckpointKey,
} from '../../memory/internal/token-budget';
import { LongTermMemoryService, type LongTermFactExtractor } from '../../memory/long-term-memory.service';
import { ThreadService, type MemorySummarizer } from '../../memory/thread.service';
import type { OtelTraceContext } from '../../observability/observability.interface';
import { TelemetryService } from '../../observability/telemetry.service';
import { collectCitations } from '../../rag/citations';
import { resolveRagOptions } from '../../rag/internal/load-rag-config';
import { normalizeRagFilters } from '../../rag/internal/metadata-filter';
import type { RagFilter } from '../../rag/rag.interface';
import { SkillScannerService } from '../../skill/skill-scanner.service';
import { ThreadCheckpoint, TraceListQuery } from '../../store/store.interface';
import { ExecutorService } from '../../tool/executor.service';
import { ToolRegistryService } from '../../tool/tool-registry.service';
import {
  resolveModelPricing,
  summarizeRunCost,
  summarizeTokenUsage,
} from '../../trace/token-usage';
import { TraceService } from '../../trace/trace.service';
import { resolveMaxIterations, resolveToolConcurrency } from '../internal/load-runtime-config';
import {
  mapTextParts,
  normalizeAgentInput,
  summarizeContentForCheckpoint,
} from '../internal/multimodal';
import {
  buildStructuredOutputInstruction,
  validateStructuredOutput,
} from '../internal/structured-output';
import { LangChainPlannerService } from '../langchain/langchain-planner.service';
import { AdaptedStructuredTool, SkillToolAdapter } from '../langchain/skill-tool.adapter';
import { createAgentGraph, defaultAgentGraph } from './agent.graph';
import type { GraphStep } from './agent.state';

const DELEGATE_TOOL = 'agent-delegate';
const MAX_CONCURRENT_RUNS = 4;
const MAX_QUEUED_RUNS = 100;
const DEFAULT_RUN_LEASE_TTL_MS = 30_000;
const MIN_RUN_LEASE_TTL_MS = 200;
const DEFAULT_REMOTE_SUBSCRIBE_POLL_MS = 250;
const MIN_REMOTE_SUBSCRIBE_POLL_MS = 20;

const TERMINAL_STATUSES = new Set<RunStatus>(['succeeded', 'failed', 'cancelled', 'interrupted']);

interface DelegationBudget {
  remainingModelCalls: number;
  maxDepth: number;
  remainingChildRuns: number;
  allowedAgents?: string[];
}

interface BackgroundJob {
  runId: string;
  execute: (signal: AbortSignal) => Promise<void>;
}

export interface RunSubscriptionEvent {
  event: 'start' | 'step' | 'status' | 'done';
  data: unknown;
}

interface RunSubscriber {
  dispatch: (event: RunSubscriptionEvent) => void;
  ensurePolling: () => void;
}

interface ReservedQuotaDelta {
  tokens: number;
  cost: number;
  quotaAccess?: {
    keyId?: string;
    userId?: string;
    accessQuota?: QuotaLimits;
  };
}

function serializeObservation(value: unknown): string {
  if (typeof value === 'string') {
    return value;
  }
  const serialized = JSON.stringify(value);
  return serialized === undefined ? String(value) : serialized;
}

function withStatus<T extends HttpException>(error: T, status: number): T & { status: number } {
  return Object.assign(error, { status });
}

function isAbortError(error: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted) return true;
  return error instanceof Error && (error.name === 'AbortError' || (error as { code?: string }).code === 'ABORT_ERR');
}

function summarizeModelDuration(steps: Step[]): number {
  let total = 0;
  for (const step of steps) {
    if (typeof step.modelDurationMs === 'number' && Number.isFinite(step.modelDurationMs) && step.modelDurationMs >= 0) {
      total += Math.round(step.modelDurationMs);
    }
  }
  return total;
}

export function toRunSummary(run: TraceRun): RunSummary {
  return {
    runId: run.runId,
    agent: run.agent,
    threadId: run.threadId,
    status: run.status ?? 'succeeded',
    createdAt: run.createdAt,
    updatedAt: run.updatedAt,
    ...(run.usage ? { usage: run.usage } : {}),
    ...(run.cost ? { cost: run.cost } : {}),
    ...(typeof run.modelDurationMs === 'number' ? { modelDurationMs: run.modelDurationMs } : {}),
    ...(run.failure ? { failure: run.failure } : {}),
    ...(run.approval ? { approval: run.approval } : {}),
    ...(run.parentRunId ? { parentRunId: run.parentRunId } : {}),
    ...(run.rootRunId ? { rootRunId: run.rootRunId } : {}),
  };
}

export function toPublicRunDetail(run: TraceRun): RunResult & RunSummary {
  const {
    scope: _scope,
    workerId: _workerId,
    leaseExpiresAt: _lease,
    quotaContext: _quotaContext,
    quotaBilled: _quotaBilled,
    continuation: _continuation,
    ...rest
  } = run;
  return {
    ...rest,
    status: rest.status ?? 'succeeded',
  };
}

@Injectable()
export class LangGraphOrchestratorService implements OnModuleDestroy {
  private readonly adapter: SkillToolAdapter;
  private readonly workerId = randomUUID();
  private readonly activeControllers = new Map<string, AbortController>();
  private readonly leaseTimers = new Map<string, NodeJS.Timeout>();
  private readonly subscriptionTimers = new Set<NodeJS.Timeout>();
  private readonly queuedJobs: BackgroundJob[] = [];
  private readonly subscribers = new Map<string, Set<RunSubscriber>>();
  private readonly pendingQuotaRuns = new Set<string>();
  private unregisterQuotaFlusher?: () => void;
  private runningCount = 0;
  private reservedCount = 0;

  constructor(
    private readonly agents: AgentScannerService,
    private readonly skills: SkillScannerService,
    private readonly tools: ToolRegistryService,
    private readonly planner: LangChainPlannerService,
    private readonly executor: ExecutorService,
    private readonly trace: TraceService,
    private readonly threadService: ThreadService,
    private readonly checkpointService: CheckpointService,
    private readonly guardrail: GuardrailService,
    private readonly config: ConfigService,
    @Optional() private readonly quotaService?: QuotaService,
    @Optional() private readonly telemetry?: TelemetryService,
    @Optional() private readonly longTermMemory?: LongTermMemoryService,
  ) {
    this.adapter = new SkillToolAdapter(this.skills, this.tools);
    if (typeof this.trace?.load === 'function') {
      this.telemetry?.bindTraceLoader?.(runId => this.trace.load(runId));
    }
    if (typeof this.quotaService?.registerPendingUsageFlusher === 'function') {
      this.unregisterQuotaFlusher = this.quotaService.registerPendingUsageFlusher(
        () => this.flushPendingQuotaRuns(),
      );
    }
  }

  async run(
    agentName: string,
    input: unknown,
    emitOrThreadId?: ((event: RuntimeEvent) => void | Promise<void>) | string,
    rawThreadId?: string,
    access?: AgentRunAccess,
    externalSignal?: AbortSignal,
  ): Promise<RunResult> {
    if (externalSignal?.aborted) {
      const abortErr = new Error('Agent execution aborted');
      abortErr.name = 'AbortError';
      throw abortErr;
    }
    const { emit, requestedThreadId } = this.resolveRunParams(emitOrThreadId, rawThreadId);
    const { agent, threadId } = this.prepareAgentAccess(agentName, requestedThreadId, access);
    const threadEnabled = this.threadService.isThreadEnabled();
    const checkpointId = this.computeCheckpointId(access?.scope, threadId);
    if (requestedThreadId && threadEnabled) {
      await this.assertThreadAccessById(checkpointId, access?.scope, access?.agents);
    }
    await this.assertQuotaAdmission(agentName, access);
    const hasQuotaAccess = Boolean(
      access && (access.keyId !== undefined || access.userId !== undefined || access.quota !== undefined),
    );
    const quotaAccess = hasQuotaAccess
      ? { keyId: access!.keyId, userId: access!.userId, accessQuota: access!.quota }
      : undefined;
    const run = await this.trace.createRun(agentName, input, threadId, { scope: access?.scope }, {
      status: 'running',
      workerId: this.workerId,
      leaseExpiresAt: this.nextLeaseExpiresAt(),
      ...(quotaAccess ? { quotaContext: quotaAccess } : {}),
    });

    const budget = this.createDelegationBudget(agent, access);
    const controller = new AbortController();
    const onExternalAbort = () => {
      controller.abort(externalSignal?.reason);
    };
    if (externalSignal) {
      if (externalSignal.aborted) {
        controller.abort(externalSignal.reason);
      } else {
        externalSignal.addEventListener('abort', onExternalAbort, { once: true });
      }
    }
    this.activeControllers.set(run.runId, controller);
    this.startRunLease(run.runId);
    try {
      await emit?.({ type: 'start', runId: run.runId });
      const execute = () => this.executeRun(
        agent,
        run,
        budget,
        [agentName],
        emit,
        controller.signal,
        access?.ragFilter,
        quotaAccess,
        undefined,
        access?.agents,
      );
      return threadEnabled && typeof this.checkpointService?.runTurn === 'function'
        ? await this.checkpointService.runTurn(checkpointId, execute)
        : await execute();
    } catch (error) {
      await this.finalizeRunError(run.runId, error, controller.signal, emit).catch(() => undefined);
      throw error;
    } finally {
      if (externalSignal) {
        externalSignal.removeEventListener('abort', onExternalAbort);
      }
      this.stopRunLease(run.runId);
      this.activeControllers.delete(run.runId);
      this.ensureSubscribersPolling(run.runId);
    }
  }

  async submit(
    agentName: string,
    input: unknown,
    threadId?: string,
    access?: AgentRunAccess,
  ): Promise<RunSummary> {
    const { agent, threadId: resolvedThreadId } = this.prepareAgentAccess(agentName, threadId, access);
    const threadEnabled = this.threadService.isThreadEnabled();
    const checkpointId = this.computeCheckpointId(access?.scope, resolvedThreadId);
    if (threadId && threadEnabled) {
      await this.assertThreadAccessById(checkpointId, access?.scope, access?.agents);
    }
    await this.assertQuotaAdmission(agentName, access);
    this.reserveQueueSlot();

    const hasQuotaAccess = Boolean(
      access && (access.keyId !== undefined || access.userId !== undefined || access.quota !== undefined),
    );
    const quotaAccess = hasQuotaAccess
      ? { keyId: access!.keyId, userId: access!.userId, accessQuota: access!.quota }
      : undefined;

    let run: TraceRun;
    try {
      run = await this.trace.createRun(agentName, input, resolvedThreadId, { scope: access?.scope }, {
        status: 'queued',
        workerId: this.workerId,
        leaseExpiresAt: this.nextLeaseExpiresAt(),
        ...(quotaAccess ? { quotaContext: quotaAccess } : {}),
      });
    } catch (error) {
      this.releaseReservedSlot();
      throw error;
    }

    this.startRunLease(run.runId);
    const budget = this.createDelegationBudget(agent, access);
    this.enqueueReservedJob({
      runId: run.runId,
      execute: async (signal) => {
        const started = await this.markRunning(run.runId);
        if (!started) {
          return;
        }
        const task = () => this.executeRun(
          agent,
          started,
          budget,
          [agentName],
          undefined,
          signal,
          access?.ragFilter,
          quotaAccess,
          undefined,
          access?.agents,
        );
        if (threadEnabled) {
          await this.checkpointService.runTurn(checkpointId, task);
        } else {
          await task();
        }
      },
    });

    return toRunSummary(run);
  }

  async find(runId: string, access?: AgentRunAccess): Promise<TraceRun | null> {
    const loaded = await this.trace.load(runId);
    if (!loaded) {
      return null;
    }
    if (access && !this.canAccessRun(loaded, access)) {
      return null;
    }
    const reconciled = await this.reconcileOrphanStatus(loaded);
    const settled = await this.reconcileUnbilledQuotaIfNeeded(reconciled);
    this.telemetry?.syncObservedRun?.(settled);
    return settled;
  }

  async list(query: TraceListQuery): Promise<TraceRun[]> {
    const runs = await this.trace.list(query);
    const reconciled: TraceRun[] = [];
    for (const run of runs) {
      const latest = await this.reconcileOrphanStatus(run);
      const settled = await this.reconcileUnbilledQuotaIfNeeded(latest);
      this.telemetry?.syncObservedRun?.(settled);
      reconciled.push(settled);
    }
    return reconciled;
  }

  async cancel(runId: string, access?: AgentRunAccess): Promise<RunSummary> {
    const existing = await this.find(runId, access);
    if (!existing) {
      throw withStatus(new NotFoundException(`Run "${runId}" does not exist`), HttpStatus.NOT_FOUND);
    }
    const status = existing.status ?? 'succeeded';
    if (TERMINAL_STATUSES.has(status)) {
      throw withStatus(new ConflictException(`Run "${runId}" is already in terminal status "${status}"`), HttpStatus.CONFLICT);
    }

    const queueIndex = this.queuedJobs.findIndex(job => job.runId === runId);
    if (queueIndex !== -1) {
      this.queuedJobs.splice(queueIndex, 1);
      this.releaseReservedSlot();
    }

    const controller = this.activeControllers.get(runId);
    controller?.abort();
    this.stopRunLease(runId);

    let previousStatus: RunStatus = status;
    let hadContinuation = Boolean(existing.continuation);
    let reservedQuota: ReservedQuotaDelta | null = null;
    const agentModel = this.agents.get(existing.agent)?.model;
    const updated = await this.trace.updateRun(runId, (record) => {
      previousStatus = record.status ?? 'succeeded';
      hadContinuation = Boolean(record.continuation);
      if (TERMINAL_STATUSES.has(previousStatus)) {
        throw withStatus(
          new ConflictException(`Run "${runId}" is already in terminal status "${previousStatus}"`),
          HttpStatus.CONFLICT,
        );
      }
      reservedQuota = this.reserveUnbilledQuotaDelta(record, agentModel);
      record.status = 'cancelled';
      delete record.approval;
      delete record.continuation;
      delete record.leaseExpiresAt;
    });
    await this.flushReservedQuotaDelta(updated, reservedQuota);
    if (previousStatus === 'waiting_approval' || (previousStatus === 'queued' && hadContinuation)) {
      this.telemetry?.recordWaitingRunCancelled({
        runId: existing.runId,
        agent: existing.agent,
        scope: existing.scope,
      });
    }
    this.notifySubscribers(runId, { event: 'status', data: { status: 'cancelled' } });
    this.notifySubscribers(runId, { event: 'done', data: { success: true, data: toPublicRunDetail(updated) } });
    return toRunSummary(updated);
  }

  async decide(
    runId: string,
    approvalId: string,
    approved: boolean,
    access?: AgentRunAccess,
  ): Promise<RunSummary> {
    if (access && access.approve !== true) {
      throw withStatus(new ForbiddenException('Caller is not permitted to approve runs'), HttpStatus.FORBIDDEN);
    }

    const existing = await this.find(runId, access);
    if (!existing) {
      throw withStatus(new NotFoundException(`Run "${runId}" does not exist`), HttpStatus.NOT_FOUND);
    }
    if (existing.status !== 'waiting_approval' || !existing.approval || !existing.continuation) {
      throw withStatus(new ConflictException(`Run "${runId}" is not waiting for approval`), HttpStatus.CONFLICT);
    }
    if (existing.approval.id !== approvalId) {
      throw withStatus(new ConflictException('Approval ID is invalid or already decided'), HttpStatus.CONFLICT);
    }

    const agent = this.agents.get(existing.agent);
    if (!agent) {
      throw withStatus(new ConflictException(`Agent "${existing.agent}" is no longer registered`), HttpStatus.CONFLICT);
    }
    if (access?.agents && !access.agents.includes(agent.name)) {
      throw withStatus(new ForbiddenException(`Agent "${agent.name}" is unavailable to this caller`), HttpStatus.FORBIDDEN);
    }

    this.reserveQueueSlot();

    let updated: TraceRun;
    let claimedContinuation: RunContinuation | undefined;
    let claimedStep: Step | undefined;

    try {
      updated = await this.trace.updateRun(runId, (record) => {
        if (record.status !== 'waiting_approval' || !record.approval || record.approval.id !== approvalId || !record.continuation) {
          throw withStatus(new ConflictException('Approval ID is invalid or already decided'), HttpStatus.CONFLICT);
        }
        const pendingApproval = record.approval;
        const continuation = record.continuation;
        const approvalStep: Step = {
          type: 'approval',
          iteration: continuation.iteration,
          name: pendingApproval.name,
          input: pendingApproval.input,
          output: { approvalId, approved },
          toolCallId: continuation.pendingCallId,
          timestamp: new Date().toISOString(),
        };
        claimedContinuation = continuation;
        claimedStep = approvalStep;
        record.steps.push(approvalStep);
        record.status = 'queued';
        record.workerId = this.workerId;
        record.leaseExpiresAt = this.nextLeaseExpiresAt();
        delete record.approval;
      });
    } catch (error) {
      this.releaseReservedSlot();
      throw error;
    }

    const continuation = claimedContinuation ?? existing.continuation;
    const approvalStep = claimedStep!;
    this.telemetry?.notifyApprovalClaimed?.(runId);
    this.startRunLease(runId);
    this.notifySubscribers(runId, {
      event: 'step',
      data: { sequence: updated.steps.length, step: approvalStep },
    });
    this.notifySubscribers(runId, { event: 'status', data: { status: 'queued' } });

    this.enqueueReservedJob({
      runId,
      execute: async (signal) => {
        const started = await this.markRunning(runId);
        if (!started) {
          return;
        }
        await this.resumeFromContinuation(agent, started, continuation, approved, signal);
      },
    });

    return toRunSummary(updated);
  }

  async subscribe(
    runId: string,
    after: number,
    access: AgentRunAccess | undefined,
    listener: (event: RunSubscriptionEvent) => void,
  ): Promise<() => void> {
    const run = await this.find(runId, access);
    if (!run) {
      throw withStatus(new NotFoundException(`Run "${runId}" does not exist`), HttpStatus.NOT_FOUND);
    }

    const status = run.status ?? 'succeeded';
    let sentStepCount = Math.max(0, after);
    let lastStatus: RunStatus = status;
    let lastApprovalId: string | undefined = run.approval?.id;
    let closed = false;
    let pollTimer: NodeJS.Timeout | undefined;
    let polling = false;

    const isLocallyActive = (): boolean => (
      this.activeControllers.has(runId) || this.queuedJobs.some(job => job.runId === runId)
    );

    const stopPolling = () => {
      if (pollTimer) {
        clearInterval(pollTimer);
        this.subscriptionTimers.delete(pollTimer);
        pollTimer = undefined;
      }
    };

    const cleanup = () => {
      if (closed) return;
      closed = true;
      stopPolling();
      const listeners = this.subscribers.get(runId);
      listeners?.delete(subscriber);
      if (listeners && listeners.size === 0) {
        this.subscribers.delete(runId);
      }
    };

    const startPolling = () => {
      if (closed || pollTimer) return;
      const pollMs = this.resolveRemoteSubscribePollMs();
      pollTimer = setInterval(() => {
        if (closed || polling) return;
        if (isLocallyActive() && lastStatus !== 'waiting_approval') {
          return;
        }
        polling = true;
        void (async () => {
          try {
            const latest = await this.find(runId, access);
            if (!latest || closed) {
              cleanup();
              return;
            }
            for (let index = sentStepCount; index < latest.steps.length; index++) {
              dispatch({ event: 'step', data: { sequence: index + 1, step: latest.steps[index] } });
            }
            const latestStatus = latest.status ?? 'succeeded';
            if (latestStatus !== lastStatus || latest.approval?.id !== lastApprovalId) {
              dispatch({
                event: 'status',
                data: {
                  status: latestStatus,
                  ...(latest.approval ? { approval: latest.approval } : {}),
                  ...(latest.failure ? { failure: latest.failure } : {}),
                },
              });
            }
            if (TERMINAL_STATUSES.has(latestStatus)) {
              dispatch({ event: 'done', data: { success: true, data: toPublicRunDetail(latest) } });
            }
          } catch {
            // 忽略单次共享存储轮询瞬时错误，下个周期重试
          } finally {
            polling = false;
          }
        })();
      }, pollMs);
      pollTimer.unref?.();
      this.subscriptionTimers.add(pollTimer);
    };

    const dispatch = (event: RunSubscriptionEvent) => {
      if (closed) return;
      if (event.event === 'step') {
        const payload = event.data as { sequence?: number } | undefined;
        const seq = typeof payload?.sequence === 'number' ? payload.sequence : sentStepCount + 1;
        if (seq <= sentStepCount) return;
        sentStepCount = seq;
      } else if (event.event === 'status') {
        const payload = event.data as { status?: RunStatus; approval?: PendingApproval } | undefined;
        const nextStatus = payload?.status;
        const nextApprovalId = payload?.approval?.id;
        if (nextStatus && nextStatus === lastStatus && nextApprovalId === lastApprovalId) {
          if (nextStatus === 'waiting_approval') {
            startPolling();
          }
          return;
        }
        if (nextStatus) {
          lastStatus = nextStatus;
          lastApprovalId = nextApprovalId;
          if (nextStatus === 'waiting_approval') {
            startPolling();
          } else if (nextStatus === 'queued' || nextStatus === 'running') {
            if (isLocallyActive()) {
              stopPolling();
            } else {
              startPolling();
            }
          }
        }
      } else if (event.event === 'done') {
        listener(event);
        cleanup();
        return;
      }
      listener(event);
    };

    const subscriber: RunSubscriber = {
      dispatch,
      ensurePolling: () => {
        if (!closed && (!isLocallyActive() || lastStatus === 'waiting_approval')) {
          startPolling();
        }
      },
    };

    listener({ event: 'start', data: { runId: run.runId, status } });

    for (let index = 0; index < run.steps.length; index++) {
      const sequence = index + 1;
      if (sequence > after) {
        sentStepCount = sequence;
        listener({ event: 'step', data: { sequence, step: run.steps[index] } });
      }
    }

    if (TERMINAL_STATUSES.has(status)) {
      listener({ event: 'done', data: { success: true, data: toPublicRunDetail(run) } });
      return () => undefined;
    }

    if (status === 'waiting_approval' && run.approval) {
      listener({ event: 'status', data: { status, approval: run.approval } });
    }

    let set = this.subscribers.get(runId);
    if (!set) {
      set = new Set();
      this.subscribers.set(runId, set);
    }
    set.add(subscriber);

    // 当运行位于其他副本执行、或处于等待审批态（可能由任意副本批准恢复）时，立即启用共享存储轮询；
    // 若订阅时运行在本地执行，后续进入 waiting_approval 或本地执行退出后也会动态切换为共享存储轮询。
    if (!isLocallyActive() || run.workerId !== this.workerId || status === 'waiting_approval') {
      startPolling();
    }

    return cleanup;
  }

  onModuleDestroy(): void {
    this.unregisterQuotaFlusher?.();
    this.unregisterQuotaFlusher = undefined;
    for (const timer of this.leaseTimers.values()) {
      clearInterval(timer);
    }
    this.leaseTimers.clear();
    for (const timer of this.subscriptionTimers) {
      clearInterval(timer);
    }
    this.subscriptionTimers.clear();
    for (const controller of this.activeControllers.values()) {
      controller.abort();
    }
    this.queuedJobs.length = 0;
  }

  private prepareAgentAccess(
    agentName: string,
    requestedThreadId?: string,
    access?: AgentRunAccess,
  ): { agent: AgentDefinition; threadId: string } {
    const agent = this.agents.get(agentName);
    if (!agent) {
      throw withStatus(new NotFoundException(`Agent "${agentName}" is not registered`), HttpStatus.NOT_FOUND);
    }
    if (agent.delegationOnly || (access?.agents && !access.agents.includes(agentName))) {
      throw withStatus(new ForbiddenException(`Agent "${agentName}" cannot be run directly by this caller`), HttpStatus.FORBIDDEN);
    }

    const threadId = this.threadService.ensureThread(requestedThreadId);
    if (access?.scope === undefined && this.threadService.isThreadEnabled()) {
      if (isScopedCheckpointKey(threadId)) {
        throw new BadRequestException('Invalid threadId');
      }
    }
    return { agent, threadId };
  }

  private createDelegationBudget(agent: AgentDefinition, access?: AgentRunAccess): DelegationBudget | undefined {
    if (!agent.delegates?.length) {
      return undefined;
    }
    return {
      remainingModelCalls: this.delegationLimit('maxModelCalls', resolveMaxIterations(this.config) + 10, 1),
      maxDepth: this.delegationLimit('maxDepth', 2, 0),
      remainingChildRuns: this.delegationLimit('maxChildRuns', 4, 0),
      allowedAgents: access?.agents?.slice(),
    };
  }

  private computeCheckpointId(scope: string | undefined, threadId: string): string {
    return computeScopedCheckpointId(scope, threadId);
  }

  private canAccessRun(run: TraceRun, access: AgentRunAccess): boolean {
    if (run.scope !== access.scope) {
      return false;
    }
    if (access.agents && !access.agents.includes(run.agent)) {
      return false;
    }
    return true;
  }

  private resolveRunLeaseTtlMs(): number {
    const configured = this.config?.get<number>('ai.runtime.runLeaseTtlMs');
    return typeof configured === 'number' && Number.isFinite(configured) && configured >= MIN_RUN_LEASE_TTL_MS
      ? Math.floor(configured)
      : DEFAULT_RUN_LEASE_TTL_MS;
  }

  private resolveRemoteSubscribePollMs(): number {
    const configured = this.config?.get<number>('ai.runtime.remoteSubscribePollMs');
    return typeof configured === 'number' && Number.isFinite(configured) && configured >= MIN_REMOTE_SUBSCRIBE_POLL_MS
      ? Math.floor(configured)
      : DEFAULT_REMOTE_SUBSCRIBE_POLL_MS;
  }

  private nextLeaseExpiresAt(): string {
    return new Date(Date.now() + this.resolveRunLeaseTtlMs()).toISOString();
  }

  private startRunLease(runId: string): void {
    this.stopRunLease(runId);
    if (typeof this.trace?.load !== 'function' || typeof this.trace?.updateRun !== 'function') {
      return;
    }
    const ttlMs = this.resolveRunLeaseTtlMs();
    const intervalMs = Math.max(50, Math.floor(ttlMs / 3));
    let inFlight = false;

    const timer = setInterval(() => {
      if (inFlight) return;
      inFlight = true;
      void (async () => {
        try {
          const latest = await this.trace.load(runId);
          if (!latest) {
            this.stopRunLease(runId);
            return;
          }
          const latestStatus = latest.status ?? 'succeeded';
          if (latestStatus === 'cancelled') {
            const queueIdx = this.queuedJobs.findIndex(job => job.runId === runId);
            if (queueIdx !== -1) {
              this.queuedJobs.splice(queueIdx, 1);
              this.releaseReservedSlot();
            }
            this.activeControllers.get(runId)?.abort();
            this.stopRunLease(runId);
            return;
          }
          if (TERMINAL_STATUSES.has(latestStatus) || latestStatus === 'waiting_approval' || latest.workerId !== this.workerId) {
            this.stopRunLease(runId);
            return;
          }
          await this.trace.updateRun(runId, (record) => {
            if (record.workerId === this.workerId && (record.status === 'queued' || record.status === 'running')) {
              record.leaseExpiresAt = this.nextLeaseExpiresAt();
            }
          });
        } catch {
          // 忽略单次心跳抖动，下个周期重试续租
        } finally {
          inFlight = false;
        }
      })();
    }, intervalMs);
    timer.unref?.();
    this.leaseTimers.set(runId, timer);
  }

  private stopRunLease(runId: string): void {
    const timer = this.leaseTimers.get(runId);
    if (timer) {
      clearInterval(timer);
      this.leaseTimers.delete(runId);
    }
  }

  private async assertQuotaAdmission(agentName: string, access?: AgentRunAccess): Promise<void> {
    if (!this.quotaService || isQuotaAdmitted(access)) {
      return;
    }
    const decision = await this.quotaService.checkAndConsumeRequest({
      scope: access?.scope,
      keyId: access?.keyId,
      userId: access?.userId,
      agent: agentName,
      accessQuota: access?.quota,
    });
    if (!decision.allowed) {
      throw withStatus(createQuotaExceededException(decision), HttpStatus.TOO_MANY_REQUESTS);
    }
  }

  private reserveUnbilledQuotaDelta(
    record: TraceRun,
    agentModel?: string,
    fallbackQuotaAccess?: { keyId?: string; userId?: string; accessQuota?: QuotaLimits },
  ): ReservedQuotaDelta | null {
    const usage = summarizeTokenUsage(record.steps);
    const cost = summarizeRunCost(
      record.steps,
      model => resolveModelPricing(this.config, model),
      agentModel ?? this.agents.get(record.agent)?.model,
    );
    if (usage) record.usage = usage;
    if (cost) record.cost = cost;
    if (!this.quotaService || record.parentRunId) {
      return null;
    }
    const totalTokens = usage?.totalTokens ?? 0;
    const totalCost = cost?.totalCost ?? 0;
    const billedTokens = record.quotaBilled?.tokens ?? 0;
    const billedCost = record.quotaBilled?.cost ?? 0;
    const deltaTokens = Math.max(0, totalTokens - billedTokens);
    const deltaCost = Math.max(0, Number((totalCost - billedCost).toFixed(6)));
    if (deltaTokens === 0 && deltaCost === 0) {
      return null;
    }
    record.quotaBilled = {
      tokens: billedTokens + deltaTokens,
      cost: Number((billedCost + deltaCost).toFixed(6)),
    };
    const quotaAccess = record.quotaContext ?? record.continuation?.quotaAccess ?? fallbackQuotaAccess;
    return {
      tokens: deltaTokens,
      cost: deltaCost,
      ...(quotaAccess ? { quotaAccess: { ...quotaAccess } } : {}),
    };
  }

  private async rollbackReservedQuotaDelta(runId: string, delta: ReservedQuotaDelta): Promise<void> {
    if (typeof this.trace?.updateRun !== 'function') {
      return;
    }
    await this.trace.updateRun(runId, (record) => {
      const currentTokens = record.quotaBilled?.tokens ?? 0;
      const currentCost = record.quotaBilled?.cost ?? 0;
      const nextTokens = Math.max(0, currentTokens - delta.tokens);
      const nextCost = Math.max(0, Number((currentCost - delta.cost).toFixed(6)));
      if (nextTokens === 0 && nextCost === 0) {
        delete record.quotaBilled;
      } else {
        record.quotaBilled = {
          tokens: nextTokens,
          cost: nextCost,
        };
      }
    }).catch(() => undefined);
  }

  private async flushReservedQuotaDelta(
    run: Pick<TraceRun, 'runId' | 'scope' | 'agent'>,
    delta: ReservedQuotaDelta | null,
  ): Promise<boolean> {
    if (!delta || (delta.tokens <= 0 && delta.cost <= 0) || !this.quotaService) {
      return true;
    }
    try {
      await this.quotaService.recordUsage(
        {
          scope: run.scope,
          keyId: delta.quotaAccess?.keyId,
          userId: delta.quotaAccess?.userId,
          agent: run.agent,
          accessQuota: delta.quotaAccess?.accessQuota,
        },
        {
          ...(delta.tokens > 0 ? { tokens: delta.tokens } : {}),
          ...(delta.cost > 0 ? { cost: delta.cost } : {}),
        },
      );
      return true;
    } catch {
      // J02：配额写入失败时立即回滚 Trace 中的已计费预留标记并加入补偿集合，
      // 防止未入账用量被永久标为“已计费”而漏记。
      await this.rollbackReservedQuotaDelta(run.runId, delta);
      this.pendingQuotaRuns.add(run.runId);
      return false;
    }
  }

  async reconcilePendingQuota(runId?: string): Promise<void> {
    if (runId) {
      await this.reconcileSingleRunQuota(runId);
      return;
    }
    await this.flushPendingQuotaRuns();
  }

  private async flushPendingQuotaRuns(): Promise<void> {
    if (!this.quotaService || this.pendingQuotaRuns.size === 0) {
      return;
    }
    const runIds = [...this.pendingQuotaRuns];
    for (const runId of runIds) {
      await this.reconcileSingleRunQuota(runId);
    }
  }

  private async reconcileSingleRunQuota(runId: string): Promise<TraceRun | null> {
    if (!this.quotaService || typeof this.trace?.updateRun !== 'function') {
      this.pendingQuotaRuns.delete(runId);
      return null;
    }
    let delta: ReservedQuotaDelta | null = null;
    const updated = await this.trace.updateRun(runId, (record) => {
      const status = record.status ?? 'succeeded';
      if (!TERMINAL_STATUSES.has(status) && status !== 'waiting_approval') {
        return;
      }
      delta = this.reserveUnbilledQuotaDelta(record);
    }).catch(() => null);
    if (!updated) {
      return null;
    }
    if (!delta) {
      this.pendingQuotaRuns.delete(runId);
      return updated;
    }
    const flushed = await this.flushReservedQuotaDelta(updated, delta);
    if (flushed) {
      this.pendingQuotaRuns.delete(runId);
      return updated;
    }
    return (await this.trace.load(runId).catch(() => updated)) ?? updated;
  }

  private async reconcileUnbilledQuotaIfNeeded(run: TraceRun): Promise<TraceRun> {
    if (!this.quotaService || run.parentRunId) {
      return run;
    }
    const status = run.status ?? 'succeeded';
    if (!TERMINAL_STATUSES.has(status) && status !== 'waiting_approval') {
      return run;
    }
    const totalTokens = run.usage?.totalTokens ?? 0;
    const totalCost = run.cost?.totalCost ?? 0;
    const billedTokens = run.quotaBilled?.tokens ?? 0;
    const billedCost = run.quotaBilled?.cost ?? 0;
    if (totalTokens <= billedTokens && totalCost <= billedCost) {
      return run;
    }
    return (await this.reconcileSingleRunQuota(run.runId)) ?? run;
  }

  private async finalizeRunError(
    runId: string,
    error: unknown,
    signal: AbortSignal,
    emit?: (event: RuntimeEvent) => void | Promise<void>,
  ): Promise<void> {
    if (typeof this.trace?.updateRun !== 'function') {
      return;
    }
    if (isAbortError(error, signal)) {
      let transitioned = false;
      let reservedQuota: ReservedQuotaDelta | null = null;
      const cancelled = await this.trace.updateRun(runId, (record) => {
        reservedQuota = this.reserveUnbilledQuotaDelta(record);
        if (TERMINAL_STATUSES.has(record.status ?? 'running')) {
          return;
        }
        record.status = 'cancelled';
        delete record.approval;
        delete record.continuation;
        delete record.leaseExpiresAt;
        transitioned = true;
      });
      await this.flushReservedQuotaDelta(cancelled, reservedQuota);
      if (transitioned) {
        await Promise.resolve(emit?.({ type: 'status', status: 'cancelled' })).catch(() => undefined);
        this.notifySubscribers(runId, { event: 'status', data: { status: 'cancelled' } });
        this.notifySubscribers(runId, { event: 'done', data: { success: true, data: toPublicRunDetail(cancelled) } });
      }
      return;
    }

    const failure: RunFailure = error instanceof ForbiddenException
      ? { code: 'FORBIDDEN', message: error.message }
      : { code: 'MODEL_FAILED', message: 'Agent execution failed' };
    let transitionedToFailed = false;
    let reservedQuota: ReservedQuotaDelta | null = null;
    const updated = await this.trace.updateRun(runId, (record) => {
      reservedQuota = this.reserveUnbilledQuotaDelta(record);
      if (TERMINAL_STATUSES.has(record.status ?? 'running')) {
        return;
      }
      record.status = 'failed';
      record.failure = failure;
      delete record.approval;
      delete record.continuation;
      delete record.leaseExpiresAt;
      transitionedToFailed = true;
    });
    await this.flushReservedQuotaDelta(updated, reservedQuota);
    if (transitionedToFailed) {
      await Promise.resolve(emit?.({ type: 'status', status: 'failed', failure })).catch(() => undefined);
      this.notifySubscribers(runId, { event: 'status', data: { status: 'failed', failure } });
      this.notifySubscribers(runId, { event: 'done', data: { success: true, data: toPublicRunDetail(updated) } });
    } else if (updated.status === 'cancelled') {
      this.notifySubscribers(runId, { event: 'status', data: { status: 'cancelled' } });
      this.notifySubscribers(runId, { event: 'done', data: { success: true, data: toPublicRunDetail(updated) } });
    }
  }

  private async reconcileOrphanStatus(run: TraceRun): Promise<TraceRun> {
    const isOrphanForeign = Boolean(run.workerId && run.workerId !== this.workerId);
    const isOrphanLocal = Boolean(
      run.workerId === this.workerId
      && !this.activeControllers.has(run.runId)
      && !this.queuedJobs.some(job => job.runId === run.runId),
    );
    if ((run.status === 'queued' || run.status === 'running') && (isOrphanForeign || isOrphanLocal)) {
      const leaseExpiryMs = typeof run.leaseExpiresAt === 'string' ? Date.parse(run.leaseExpiresAt) : Number.NaN;
      // 另一副本持有未过期租约时，属于正常多副本并发执行，严禁误判为孤儿中断
      if (Number.isFinite(leaseExpiryMs) && leaseExpiryMs > Date.now()) {
        return run;
      }
      let orphanQuotaDelta: ReservedQuotaDelta | null = null;
      const updated = await this.trace.updateRun(run.runId, (record) => {
        const currentLeaseMs = typeof record.leaseExpiresAt === 'string' ? Date.parse(record.leaseExpiresAt) : Number.NaN;
        const stillOrphan = Boolean(
          record.workerId
          && (
            record.workerId !== this.workerId
            || (!this.activeControllers.has(record.runId) && !this.queuedJobs.some(job => job.runId === record.runId))
          ),
        );
        if (
          (record.status === 'queued' || record.status === 'running')
          && stillOrphan
          && (!Number.isFinite(currentLeaseMs) || currentLeaseMs <= Date.now())
        ) {
          orphanQuotaDelta = this.reserveUnbilledQuotaDelta(record);
          record.status = 'interrupted';
          record.failure = {
            code: 'RUN_INTERRUPTED',
            message: 'Run was interrupted before completion',
          };
          delete record.leaseExpiresAt;
          delete record.continuation;
        }
      });
      await this.flushReservedQuotaDelta(updated, orphanQuotaDelta);
      return updated;
    }
    return run;
  }

  private reserveQueueSlot(): void {
    if (this.runningCount + this.reservedCount >= MAX_QUEUED_RUNS) {
      throw withStatus(
        new HttpException('Background run queue is full, retry later', HttpStatus.TOO_MANY_REQUESTS),
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }
    this.reservedCount++;
  }

  private releaseReservedSlot(): void {
    if (this.reservedCount > 0) {
      this.reservedCount--;
    }
  }

  private enqueueReservedJob(job: BackgroundJob): void {
    this.queuedJobs.push(job);
    this.drainQueue();
  }

  private drainQueue(): void {
    while (this.runningCount < MAX_CONCURRENT_RUNS && this.queuedJobs.length > 0) {
      const job = this.queuedJobs.shift()!;
      this.releaseReservedSlot();
      this.runningCount++;
      const controller = new AbortController();
      this.activeControllers.set(job.runId, controller);

      void (async () => {
        try {
          await job.execute(controller.signal);
        } catch (error) {
          await this.finalizeRunError(job.runId, error, controller.signal);
        } finally {
          this.stopRunLease(job.runId);
          this.activeControllers.delete(job.runId);
          this.ensureSubscribersPolling(job.runId);
          this.runningCount--;
          this.drainQueue();
        }
      })();
    }
  }

  private async markRunning(runId: string): Promise<TraceRun | null> {
    let claimed = false;
    const updated = await this.trace.updateRun(runId, (record) => {
      if (record.status === 'queued' && (!record.workerId || record.workerId === this.workerId)) {
        record.status = 'running';
        record.workerId = this.workerId;
        record.leaseExpiresAt = this.nextLeaseExpiresAt();
        claimed = true;
      }
    });
    if (!claimed || updated.status !== 'running') {
      return null;
    }
    this.notifySubscribers(runId, { event: 'status', data: { status: 'running' } });
    return updated;
  }

  private ensureSubscribersPolling(runId: string): void {
    const listeners = this.subscribers.get(runId);
    if (!listeners?.size) {
      return;
    }
    for (const subscriber of [...listeners]) {
      try {
        subscriber.ensurePolling();
      } catch {
        // 忽略单个监听方异常
      }
    }
  }

  private notifySubscribers(runId: string, event: RunSubscriptionEvent): void {
    const listeners = this.subscribers.get(runId);
    if (!listeners?.size) {
      return;
    }
    for (const subscriber of [...listeners]) {
      try {
        subscriber.dispatch(event);
      } catch {
        // 忽略单个监听方写入异常
      }
    }
  }

  private async executeRun(
    agent: AgentDefinition,
    run: TraceRun,
    budget: DelegationBudget | undefined,
    ancestry: string[],
    emit?: (event: RuntimeEvent) => void | Promise<void>,
    signal?: AbortSignal,
    accessRagFilter?: RagFilter | readonly RagFilter[],
    quotaAccess?: { keyId?: string; userId?: string; accessQuota?: QuotaLimits },
    parentOtel?: { context?: OtelTraceContext; parentSpanId?: string },
    allowedAgents?: readonly string[],
  ): Promise<RunResult> {
    const { input, threadId } = run;
    const agentName = agent.name;
    const isDelegated = Boolean(run.parentRunId);
    const threadEnabled = !isDelegated && this.threadService.isThreadEnabled();
    const otelContext = this.telemetry?.startRunContext({
      runId: run.runId,
      agent: agentName,
      threadId,
      scope: run.scope,
      parentContext: parentOtel?.context,
      parentSpanId: parentOtel?.parentSpanId,
      delegationDepth: run.delegationDepth,
    });

    const normalizedInput = await normalizeAgentInput(input);
    const guardrailRejection = await this.handleGuardrail(run, emit, normalizedInput.plainText, otelContext);
    if (guardrailRejection) {
      this.telemetry?.finishRunContext(otelContext, {
        status: 'succeeded',
        inputPreview: normalizedInput.plainText,
        outputPreview: guardrailRejection.output,
        delegationDepth: run.delegationDepth,
      });
      if (typeof this.trace.updateRun === 'function') {
        const done = await this.trace.updateRun(run.runId, (record) => {
          if (record.status === 'cancelled') {
            return;
          }
          record.status = 'succeeded';
          delete record.continuation;
          delete record.approval;
          delete record.leaseExpiresAt;
        });
        this.stopRunLease(run.runId);
        this.notifySubscribers(run.runId, { event: 'status', data: { status: done.status ?? 'succeeded' } });
        this.notifySubscribers(run.runId, { event: 'done', data: { success: true, data: toPublicRunDetail(done) } });
      }
      return { ...guardrailRejection, status: 'succeeded' };
    }

    const checkpointId = this.computeCheckpointId(run.scope, threadId);
    const { checkpoint, contextMessages } = await this.loadHistoricalContext(
      threadEnabled,
      checkpointId,
      run.scope,
      allowedAgents,
    );

    let userMessageContent: LlmUserContent = normalizedInput.content;
    let userPlainText = normalizedInput.plainText;
    let userCheckpointText = normalizedInput.checkpointText;
    if (typeof this.guardrail?.inspectInput === 'function') {
      if (typeof userMessageContent === 'string') {
        const inspectedInput = this.guardrail.inspectInput(userMessageContent);
        if (inspectedInput.safe && inspectedInput.redacted) {
          userMessageContent = inspectedInput.value;
          userPlainText = inspectedInput.value;
          userCheckpointText = inspectedInput.value;
        }
      } else {
        userMessageContent = mapTextParts(userMessageContent, (text) => {
          const inspected = this.guardrail.inspectInput(text);
          return inspected.safe && inspected.redacted ? inspected.value : text;
        });
        const inspectedPlain = this.guardrail.inspectInput(userPlainText);
        if (inspectedPlain.safe && inspectedPlain.redacted) {
          userPlainText = inspectedPlain.value;
        }
        userCheckpointText = summarizeContentForCheckpoint(userMessageContent);
      }
    }

    const memoryMessages: LlmMessage[] = [];
    const effectiveUserId = quotaAccess?.userId;
    if (!isDelegated && effectiveUserId && this.longTermMemory?.shouldInjectInSystemPrompt()) {
      const relevantFacts = await this.longTermMemory
        .retrieveRelevantFacts(run.scope, effectiveUserId, userPlainText)
        .catch(() => []);
      const memorySystemMsg = this.longTermMemory.buildMemorySystemMessage(relevantFacts);
      if (memorySystemMsg) {
        memoryMessages.push(memorySystemMsg);
      }
    }

    const retrieveTool = resolveRagOptions(this.config).tool.name || 'retrieve';
    const citationInstructions = '使用知识库片段作为依据时，在对应的正文陈述后原样插入该片段的 citation 标记。只引用本轮检索且用于回答的证据。';
    const promptParts: string[] = [];
    if (agent.prompt) promptParts.push(agent.prompt);
    if (agent.tools.includes(retrieveTool)) promptParts.push(citationInstructions);
    if (agent.outputSchema) promptParts.push(buildStructuredOutputInstruction(agent.outputSchema));
    const prompt = promptParts.length ? promptParts.join('\n\n') : undefined;
    const messages = this.buildInitialMessages(
      prompt,
      [...memoryMessages, ...contextMessages],
      userMessageContent,
    );
    const maxIterations = resolveMaxIterations(this.config);

    return this.runGraphLifecycle({
      agent,
      run,
      steps: [...run.steps],
      initialState: {
        messages,
        iteration: 0,
        maxIterations,
        steps: [],
      },
      startFromExecute: false,
      budget,
      ancestry,
      threadEnabled,
      checkpointId,
      checkpoint,
      checkpointUpdatedAt: checkpoint?.updatedAt ?? 0,
      userInputText: userCheckpointText,
      userPlainText,
      retrieveTool,
      accessRagFilter,
      quotaAccess,
      allowedAgents,
      otelContext,
      emit,
      signal,
    });
  }

  private async resumeFromContinuation(
    agent: AgentDefinition,
    run: TraceRun,
    continuation: RunContinuation,
    approved: boolean,
    signal?: AbortSignal,
  ): Promise<RunResult> {
    const retrieveTool = resolveRagOptions(this.config).tool.name || 'retrieve';
    const budget: DelegationBudget | undefined = continuation.budget
      ? { ...continuation.budget }
      : undefined;
    const ancestry = continuation.ancestry?.length ? [...continuation.ancestry] : [agent.name];

    const otelContext = this.telemetry?.startRunContext({
      runId: run.runId,
      agent: agent.name,
      threadId: run.threadId,
      scope: run.scope,
      delegationDepth: run.delegationDepth,
      ...(continuation.otel ? { resumeFrom: continuation.otel } : {}),
    });
    const resumedInputText = continuation.userInputText ?? this.normalizeInputText(run.input);
    const resumedPlainText = continuation.userPlainText ?? resumedInputText;

    return this.runGraphLifecycle({
      agent,
      run,
      steps: [...run.steps],
      initialState: {
        messages: continuation.messages,
        iteration: continuation.iteration,
        maxIterations: continuation.maxIterations,
        toolCalls: continuation.toolCalls,
        executionResults: continuation.executionResults,
        resumeIndex: continuation.pendingIndex,
        approvedCallId: approved ? continuation.pendingCallId : undefined,
        rejectedCallId: approved ? undefined : continuation.pendingCallId,
        taskPlan: continuation.taskPlan ?? [],
        taskIndex: continuation.taskIndex ?? 0,
        previousDraft: continuation.previousDraft,
        reflectionRevisions: continuation.reflectionRevisions ?? 0,
        steps: [],
      },
      startFromExecute: true,
      budget,
      ancestry,
      threadEnabled: Boolean(continuation.threadEnabled),
      checkpointId: continuation.checkpointId ?? this.computeCheckpointId(run.scope, run.threadId),
      checkpoint: null,
      checkpointUpdatedAt: continuation.checkpointUpdatedAt ?? 0,
      userInputText: resumedInputText,
      userPlainText: resumedPlainText,
      retrieveTool,
      accessRagFilter: continuation.ragFilter,
      quotaAccess: continuation.quotaAccess,
      otelContext,
      emit: undefined,
      signal,
    });
  }

  private async runGraphLifecycle(params: {
    agent: AgentDefinition;
    run: TraceRun;
    steps: Step[];
    initialState: Record<string, unknown>;
    startFromExecute: boolean;
    budget: DelegationBudget | undefined;
    ancestry: string[];
    threadEnabled: boolean;
    checkpointId: string;
    checkpoint: ThreadCheckpoint | null;
    checkpointUpdatedAt: number;
    userInputText: string;
    userPlainText: string;
    retrieveTool: string;
    accessRagFilter?: RagFilter | readonly RagFilter[];
    quotaAccess?: { keyId?: string; userId?: string; accessQuota?: QuotaLimits };
    allowedAgents?: readonly string[];
    otelContext?: OtelTraceContext;
    emit?: (event: RuntimeEvent) => void | Promise<void>;
    signal?: AbortSignal;
  }): Promise<RunResult> {
    const {
      agent, run, steps, initialState, startFromExecute, budget, ancestry,
      threadEnabled, checkpointId, checkpoint, checkpointUpdatedAt, userInputText, userPlainText,
      retrieveTool, accessRagFilter, quotaAccess, otelContext, emit, signal,
    } = params;
    const agentName = agent.name;
    const isDelegated = Boolean(run.parentRunId);
    const inheritedRagFilters = normalizeRagFilters(accessRagFilter);
    const effectiveRagFilters = normalizeRagFilters([...inheritedRagFilters, agent.ragFilter]);
    const delegateSpanMeta = new Map<string, { spanId: string; startTimeMs: number }>();

    const structuredTools = this.adapter.adaptForAgent(
      agent.skills.filter(name => name !== DELEGATE_TOOL),
      agent.tools.filter(name => name !== DELEGATE_TOOL),
      { runId: run.runId, agent: agentName },
    );

    const targets = [...new Set(agent.delegates)].filter(name => !ancestry.includes(name)
      && (!budget?.allowedAgents || budget.allowedAgents.includes(name)));
    if (budget && budget.remainingChildRuns > 0 && targets.length && ancestry.length <= budget.maxDepth) {
      structuredTools.push(new AdaptedStructuredTool(
        DELEGATE_TOOL,
        'Delegate a text task to a declared sub-agent and wait for its result.',
        {
          type: 'object',
          properties: { agent: { type: 'string', enum: targets }, input: { type: 'string' } },
          required: ['agent', 'input'],
          additionalProperties: false,
        },
        args => this.delegate(agent, run, budget, ancestry, args, signal, effectiveRagFilters, otelContext, delegateSpanMeta),
      ));
    }

    const bufferOutputForGuardrail = typeof this.guardrail?.requiresOutputBuffering === 'function'
      && this.guardrail.requiresOutputBuffering();
    let streamedFinalDelta = false;
    const onDelta = emit && !bufferOutputForGuardrail ? async (content: string) => {
      streamedFinalDelta = true;
      await emit({ type: 'delta', content });
    } : undefined;
    const resetDelta = emit && !bufferOutputForGuardrail ? async () => {
      streamedFinalDelta = false;
      await emit({ type: 'delta_reset' });
    } : undefined;

    const agentLlmOptions = {
      ...(agent.temperature !== undefined ? { temperature: agent.temperature } : {}),
      ...(agent.maxTokens !== undefined ? { maxTokens: agent.maxTokens } : {}),
      ...(agent.topP !== undefined ? { topP: agent.topP } : {}),
      ...(agent.timeoutMs !== undefined ? { timeoutMs: agent.timeoutMs } : {}),
      ...(agent.timeout !== undefined ? { timeout: agent.timeout } : {}),
    };

    const toolConcurrency = agent.toolConcurrency ?? resolveToolConcurrency(this.config);

    const graph = createAgentGraph({
      planner: this.planner,
      executor: this.executor,
      allowed: { skills: agent.skills, tools: agent.tools },
      toolConcurrency,
      requiresApproval: (call) => {
        if (call.name === DELEGATE_TOOL) {
          return false;
        }
        return this.executor.willRequireApproval(call.name, call.args, agent, isDelegated);
      },
      runId: run.runId,
      agentName,
      agentModel: agent.model,
      agentFallbacks: agent.fallbacks,
      ...(Object.keys(agentLlmOptions).length ? { agentLlmOptions } : {}),
      ...(agent.outputSchema ? { outputSchema: agent.outputSchema } : {}),
      ...(agent.maxOutputRetries !== undefined ? { maxOutputRetries: agent.maxOutputRetries } : {}),
      mode: agent.mode,
      maxReflectionRevisions: agent.maxReflectionRevisions,
      signal,
      startFromExecute,
      onDelta,
      resetDelta,
      takeModelCall: budget ? () => {
        if (budget.remainingModelCalls <= 0) {
          return false;
        }
        budget.remainingModelCalls--;
        return true;
      } : undefined,
      executeCall: (call, options) => {
        if (call.name === DELEGATE_TOOL) {
          return this.delegate(agent, run, budget, ancestry, call.args, signal, effectiveRagFilters, otelContext, delegateSpanMeta);
        }
        const idempotencyKey = `${run.runId}:${call.id}`;
        return this.executor.execute(
          call.name,
          call.args,
          {
            runId: run.runId,
            agent: agentName,
            parentRunId: run.parentRunId,
            scope: run.scope,
            ...(effectiveRagFilters.length ? { ragFilter: effectiveRagFilters } : {}),
            signal,
            idempotencyKey,
          },
          agent,
          isDelegated,
          { approved: options?.approved, checkApproval: !isDelegated },
        );
      },
      recordStep: async (step: GraphStep) => {
        if (
          bufferOutputForGuardrail
          && (step.type === 'plan' || step.type === 'final')
          && typeof this.guardrail?.inspectOutput === 'function'
        ) {
          if (typeof step.output === 'string') {
            const inspected = this.guardrail.inspectOutput(step.output);
            if (!inspected.safe || inspected.redacted) {
              step = {
                ...step,
                output: inspected.value,
                ...(inspected.redacted ? { redacted: true } : {}),
              };
            }
          } else if (step.output && typeof step.output === 'object') {
            const outObj = step.output as { type?: unknown; output?: unknown };
            if (outObj.type === 'final' && typeof outObj.output === 'string') {
              const inspected = this.guardrail.inspectOutput(outObj.output);
              if (!inspected.safe || inspected.redacted) {
                step = {
                  ...step,
                  output: { ...outObj, output: inspected.value },
                  ...(inspected.redacted ? { redacted: true } : {}),
                };
              }
            }
          }
        }
        if (step.type === 'final' && typeof step.output === 'string') {
          const citations = collectCitations(step.output, steps, retrieveTool);
          if (citations.length) step = { ...step, citations };
        }
        const delegateMeta = step.name === DELEGATE_TOOL && step.childRunId
          ? delegateSpanMeta.get(step.childRunId)
          : undefined;
        await this.recordStep(run.runId, steps, step, emit, {
          otelContext,
          retrieveToolName: retrieveTool,
          spanId: delegateMeta?.spanId,
          startTimeMs: delegateMeta?.startTimeMs,
        });
      },
    });

    const maxIterations = Number(initialState.maxIterations ?? resolveMaxIterations(this.config));
    let finalState: Awaited<ReturnType<typeof graph.invoke>>;
    try {
      finalState = await graph.invoke(
        {
          ...initialState,
          tools: structuredTools,
        },
        {
          recursionLimit: Math.max(100, (maxIterations + 1) * 10),
        },
      );
    } catch (error) {
      this.telemetry?.finishRunContext(otelContext, {
        status: isAbortError(error, signal) ? 'cancelled' : 'failed',
        usage: summarizeTokenUsage(steps),
        modelDurationMs: summarizeModelDuration(steps),
        errorCode: isAbortError(error, signal) ? 'RUN_CANCELLED' : 'MODEL_FAILED',
        errorMessage: error instanceof Error ? error.message : String(error),
        inputPreview: userPlainText,
        delegationDepth: run.delegationDepth,
      });
      throw error;
    }

    if (finalState.pendingApproval) {
      const pending = finalState.pendingApproval;
      const approval: PendingApproval = {
        id: pending.id,
        kind: pending.kind,
        name: pending.name,
        input: pending.input,
      };
      const usage = summarizeTokenUsage(steps);
      const modelDurationMs = summarizeModelDuration(steps);
      const continuation: RunContinuation = {
        iteration: finalState.iteration,
        maxIterations: finalState.maxIterations,
        messages: finalState.messages,
        toolCalls: (finalState.toolCalls ?? []).map(call => ({ id: call.id, name: call.name, args: call.args })),
        executionResults: finalState.executionResults ?? [],
        pendingIndex: pending.index,
        pendingKind: pending.kind,
        pendingCallId: pending.callId,
        taskPlan: finalState.taskPlan,
        taskIndex: finalState.taskIndex,
        previousDraft: finalState.previousDraft,
        reflectionRevisions: finalState.reflectionRevisions,
        checkpointUpdatedAt,
        checkpointId,
        threadEnabled,
        userInputText,
        userPlainText,
        ...(quotaAccess ? { quotaAccess: { ...quotaAccess } } : {}),
        ...(otelContext ? {
          otel: {
            traceId: otelContext.traceId,
            rootSpanId: otelContext.resumed && otelContext.parentSpanId ? otelContext.parentSpanId : otelContext.spanId,
            sampled: otelContext.sampled,
            startedAtMs: otelContext.startedAtMs,
            ...(usage ? { reportedUsage: { ...usage } } : {}),
          },
        } : {}),
        ...(budget ? { budget: { ...budget } } : {}),
        ancestry,
        ...(inheritedRagFilters.length === 1
          ? { ragFilter: inheritedRagFilters[0] }
          : (inheritedRagFilters.length > 1 ? { ragFilter: inheritedRagFilters } : {})),
      };

      let pausedQuotaDelta: ReservedQuotaDelta | null = null;
      const pausedRecord = await this.trace.updateRun(run.runId, (record) => {
        if (quotaAccess && !record.quotaContext) {
          record.quotaContext = { ...quotaAccess };
        }
        pausedQuotaDelta = this.reserveUnbilledQuotaDelta(record, agent.model, quotaAccess);
        if (record.status === 'cancelled') {
          return;
        }
        record.status = 'waiting_approval';
        record.approval = approval;
        record.continuation = continuation;
        record.modelDurationMs = modelDurationMs;
        if (usage) record.usage = usage;
        delete record.leaseExpiresAt;
      });
      await this.flushReservedQuotaDelta(pausedRecord, pausedQuotaDelta);
      this.stopRunLease(run.runId);
      if (pausedRecord.status === 'cancelled') {
        this.notifySubscribers(run.runId, { event: 'status', data: { status: 'cancelled' } });
        this.notifySubscribers(run.runId, { event: 'done', data: { success: true, data: toPublicRunDetail(pausedRecord) } });
        return toPublicRunDetail(pausedRecord);
      }
      await emit?.({ type: 'status', status: 'waiting_approval', approval });
      this.notifySubscribers(run.runId, { event: 'status', data: { status: 'waiting_approval', approval } });
      this.telemetry?.finishRunContext(otelContext, {
        status: 'waiting_approval',
        approvalId: approval.id,
        usage,
        modelDurationMs,
        inputPreview: userPlainText,
        delegationDepth: run.delegationDepth,
      });

      return {
        runId: run.runId,
        status: 'waiting_approval',
        approval,
        output: '',
        steps,
        threadId: run.threadId,
        ...(usage ? { usage } : {}),
        modelDurationMs,
      };
    }

    let finalOutput = finalState.finalAnswer ?? '';
    let structuredOutput = finalState.structuredOutput;
    let outputFailure: RunFailure | undefined = finalState.outputValidationError;
    let outputBlockedByGuardrail = false;
    let outputRedactedByGuardrail = false;

    if (typeof this.guardrail?.inspectOutput === 'function') {
      const inspectedOutput = this.guardrail.inspectOutput(finalOutput);
      if (!inspectedOutput.safe) {
        outputBlockedByGuardrail = true;
        finalOutput = inspectedOutput.value;
        structuredOutput = undefined;
        outputFailure = undefined;
      } else if (inspectedOutput.redacted) {
        outputRedactedByGuardrail = true;
        if (structuredOutput !== undefined) {
          let blockedStructuredReason: string | undefined;
          let redactedJson: string | undefined;

          if (typeof this.guardrail.inspectOutputValue === 'function') {
            const inspectedStructured = this.guardrail.inspectOutputValue(structuredOutput);
            if (!inspectedStructured.safe) {
              blockedStructuredReason = inspectedStructured.reason ?? inspectedOutput.value;
            } else if (inspectedStructured.redacted) {
              redactedJson = JSON.stringify(inspectedStructured.value);
            } else {
              // 规则跨 JSON 结构边界命中时，退回已脱敏字符串进行二次校验，避免绕过
              redactedJson = inspectedOutput.value;
            }
          } else {
            const fallbackRedacted = this.redactStructuredWithInspectOutput(structuredOutput);
            if (!fallbackRedacted.safe) {
              blockedStructuredReason = fallbackRedacted.reason ?? inspectedOutput.value;
            } else if (fallbackRedacted.redacted) {
              redactedJson = JSON.stringify(fallbackRedacted.value);
            } else {
              redactedJson = inspectedOutput.value;
            }
          }

          if (blockedStructuredReason !== undefined) {
            outputBlockedByGuardrail = true;
            outputRedactedByGuardrail = false;
            finalOutput = blockedStructuredReason;
            structuredOutput = undefined;
            outputFailure = undefined;
          } else {
            const candidateJson = redactedJson ?? inspectedOutput.value;
            const recheck = agent.outputSchema
              ? validateStructuredOutput(agent.outputSchema, candidateJson)
              : (() => {
                try {
                  const parsed = JSON.parse(candidateJson);
                  return { valid: true as const, value: parsed, serialized: JSON.stringify(parsed) };
                } catch (err) {
                  return { valid: false as const, reason: err instanceof Error ? err.message : 'invalid JSON' };
                }
              })();
            if (recheck.valid) {
              structuredOutput = recheck.value;
              finalOutput = recheck.serialized;
            } else {
              structuredOutput = undefined;
              finalOutput = candidateJson;
              outputFailure = {
                code: 'INVALID_STRUCTURED_OUTPUT',
                message: `Structured output failed outputSchema validation after guardrail redaction: ${recheck.reason}`,
              };
            }
          }
        } else {
          finalOutput = inspectedOutput.value;
        }
      }
    }

    const lastStep = steps.at(-1);
    let citations: Citation[] = [];
    if (outputBlockedByGuardrail) {
      const guardStep: Step = {
        type: 'guardrail',
        iteration: Math.max(1, finalState.iteration || 1),
        output: finalOutput,
        timestamp: new Date().toISOString(),
      };
      await this.recordStep(run.runId, steps, guardStep, emit, { otelContext, retrieveToolName: retrieveTool });
    } else {
      citations = lastStep?.type === 'final' && !outputRedactedByGuardrail
        ? lastStep.citations ?? []
        : collectCitations(finalOutput, steps, retrieveTool);
      if (lastStep?.type !== 'final') {
        await this.recordFinalStep(
          run.runId,
          steps,
          finalState.iteration,
          finalOutput,
          citations,
          emit,
          otelContext,
          retrieveTool,
          outputFailure,
          outputRedactedByGuardrail,
        );
      } else if (outputRedactedByGuardrail || (outputFailure && !lastStep.error)) {
        lastStep.output = finalOutput;
        if (outputRedactedByGuardrail) lastStep.redacted = true;
        if (outputFailure && !lastStep.error) lastStep.error = outputFailure;
        if (citations.length) lastStep.citations = citations;
        else delete lastStep.citations;
      }
    }

    if (!streamedFinalDelta) {
      await this.emitOutput(finalOutput, emit);
    }

    const finalStatus: RunStatus = outputFailure ? 'failed' : 'succeeded';

    if (!outputFailure) {
      await this.persistCheckpointSafely(
        threadEnabled,
        startFromExecute,
        checkpoint,
        checkpointId,
        checkpointUpdatedAt,
        userInputText,
        finalOutput,
        {
          publicThreadId: run.threadId,
          scope: run.scope,
          agent: agentName,
        },
        params.allowedAgents,
      );
    }

    const usage = summarizeTokenUsage(steps);
    const cost = summarizeRunCost(steps, model => resolveModelPricing(this.config, model), agent.model);
    const modelDurationMs = summarizeModelDuration(steps);
    const hasStructuredOutput = structuredOutput !== undefined;
    let completionQuotaDelta: ReservedQuotaDelta | null = null;
    const saved = await this.trace.updateRun(run.runId, (record) => {
      if (quotaAccess && !record.quotaContext) {
        record.quotaContext = { ...quotaAccess };
      }
      completionQuotaDelta = this.reserveUnbilledQuotaDelta(record, agent.model, quotaAccess);
      if (record.status === 'cancelled') {
        return;
      }
      record.status = finalStatus;
      record.output = finalOutput;
      if (outputRedactedByGuardrail || outputFailure) {
        const lastSavedStep = record.steps.at(-1);
        if (lastSavedStep?.type === 'final') {
          lastSavedStep.output = finalOutput;
          if (outputRedactedByGuardrail) lastSavedStep.redacted = true;
          if (outputFailure && !lastSavedStep.error) lastSavedStep.error = outputFailure;
        }
      }
      if (hasStructuredOutput) record.structuredOutput = structuredOutput;
      else delete record.structuredOutput;
      record.modelDurationMs = modelDurationMs;
      if (usage) record.usage = usage;
      if (cost) record.cost = cost;
      else delete record.cost;
      if (citations.length) record.citations = citations;
      else delete record.citations;
      delete record.approval;
      delete record.continuation;
      if (outputFailure) record.failure = outputFailure;
      else delete record.failure;
      delete record.leaseExpiresAt;
    });
    await this.flushReservedQuotaDelta(saved, completionQuotaDelta);
    this.stopRunLease(run.runId);
    if (saved.status === 'cancelled') {
      this.telemetry?.finishRunContext(otelContext, {
        status: 'cancelled',
        usage,
        cost,
        modelDurationMs,
        errorCode: 'RUN_CANCELLED',
        inputPreview: userPlainText,
        delegationDepth: run.delegationDepth,
      });
      this.notifySubscribers(run.runId, { event: 'status', data: { status: 'cancelled' } });
      this.notifySubscribers(run.runId, { event: 'done', data: { success: true, data: toPublicRunDetail(saved) } });
      return toPublicRunDetail(saved);
    }

    if (!isDelegated && !outputBlockedByGuardrail && !outputFailure && quotaAccess?.userId && this.longTermMemory?.isEnabled()) {
      const extractor: LongTermFactExtractor | undefined = typeof this.planner?.chat === 'function'
        ? async (extractMessages, opts) => (await this.planner.chat(extractMessages, { model: opts.model })).output
        : undefined;
      await this.longTermMemory.scheduleExtraction({
        scope: run.scope,
        userId: quotaAccess.userId,
        userText: userPlainText,
        assistantOutput: finalOutput,
        threadId: run.threadId,
        runId: run.runId,
        extractor,
      });
    }

    this.telemetry?.finishRunContext(otelContext, {
      status: finalStatus,
      usage,
      cost,
      modelDurationMs,
      ...(outputFailure ? { errorCode: outputFailure.code, errorMessage: outputFailure.message } : {}),
      inputPreview: userPlainText,
      outputPreview: finalOutput,
      delegationDepth: run.delegationDepth,
    });

    if (outputFailure) {
      await emit?.({ type: 'status', status: 'failed', failure: outputFailure });
    }
    this.notifySubscribers(run.runId, {
      event: 'status',
      data: {
        status: finalStatus,
        ...(outputFailure ? { failure: outputFailure } : {}),
      },
    });
    this.notifySubscribers(run.runId, { event: 'done', data: { success: true, data: toPublicRunDetail(saved) } });

    return {
      runId: run.runId,
      status: finalStatus,
      ...(outputFailure ? { failure: outputFailure } : {}),
      output: finalOutput,
      ...(hasStructuredOutput ? { structuredOutput } : {}),
      steps,
      threadId: run.threadId,
      ...(usage ? { usage } : {}),
      ...(cost ? { cost } : {}),
      modelDurationMs,
      ...(citations.length ? { citations } : {}),
    };
  }

  private delegationLimit(key: string, fallback: number, minimum: number): number {
    const value = this.config.get<number>(`ai.runtime.delegation.${key}`);
    return typeof value === 'number' && Number.isSafeInteger(value) && value >= minimum ? value : fallback;
  }

  private async delegate(
    parent: AgentDefinition,
    run: TraceRun,
    budget: DelegationBudget | undefined,
    ancestry: string[],
    args: unknown,
    signal?: AbortSignal,
    accessRagFilter?: RagFilter | readonly RagFilter[],
    parentOtelContext?: OtelTraceContext,
    delegateSpanMeta?: Map<string, { spanId: string; startTimeMs: number }>,
  ): Promise<ExecutionResult> {
    const failure = (code: string, message: string, childRunId?: string): ExecutionResult => ({
      type: 'tool',
      name: DELEGATE_TOOL,
      ...(childRunId ? { childRunId } : {}),
      error: { code, message },
    });
    const request = args as { agent?: unknown; input?: unknown } | null;
    if (typeof request?.agent !== 'string' || typeof request.input !== 'string' || !request.input.trim()) {
      return failure('DELEGATE_INVALID_INPUT', 'Delegation requires an agent name and non-empty text input');
    }
    const child = this.agents.get(request.agent);
    if (!budget || !child || !parent.delegates?.includes(child.name)
      || (budget.allowedAgents && !budget.allowedAgents.includes(child.name))) {
      return failure('DELEGATE_NOT_ALLOWED', 'The requested sub-agent is unavailable to this Agent');
    }
    if (ancestry.includes(child.name)) {
      return failure('DELEGATE_CYCLE', 'Delegation would revisit an ancestor');
    }
    if (ancestry.length > budget.maxDepth) {
      return failure('DELEGATE_DEPTH_EXCEEDED', 'Delegation depth limit reached');
    }
    if (budget.remainingModelCalls <= 0) {
      return failure('DELEGATE_BUDGET_EXCEEDED', 'Agent tree reached its model call budget');
    }
    if (budget.remainingChildRuns <= 0) {
      return failure('DELEGATE_BUDGET_EXCEEDED', 'Agent tree reached its child run budget');
    }
    budget.remainingChildRuns--;

    const childRun = await this.trace.createRun(child.name, request.input, this.threadService.createThread(), {
      scope: run.scope,
      parentRunId: run.runId,
      rootRunId: run.rootRunId ?? run.runId,
      delegationDepth: ancestry.length,
    }, {
      status: 'running',
      workerId: this.workerId,
      leaseExpiresAt: this.nextLeaseExpiresAt(),
    });
    this.startRunLease(childRun.runId);
    const delegateSpanId = parentOtelContext ? this.telemetry?.allocateSpanId() : undefined;
    if (delegateSpanId && delegateSpanMeta) {
      delegateSpanMeta.set(childRun.runId, { spanId: delegateSpanId, startTimeMs: Date.now() });
    }
    try {
      const result = await this.executeRun(
        child,
        childRun,
        budget,
        [...ancestry, child.name],
        undefined,
        signal,
        accessRagFilter,
        undefined,
        parentOtelContext ? { context: parentOtelContext, parentSpanId: delegateSpanId } : undefined,
      );
      const lastStep = result.steps.at(-1);
      if (lastStep?.error || lastStep?.type === 'guardrail') {
        return failure(
          lastStep.error?.code ?? 'DELEGATE_GUARDRAIL',
          lastStep.error?.message ?? result.output,
          childRun.runId,
        );
      }
      return {
        type: 'tool',
        name: DELEGATE_TOOL,
        childRunId: childRun.runId,
        output: { agent: child.name, runId: childRun.runId, output: result.output },
      };
    } catch {
      await this.trace.addStep(childRun.runId, {
        type: 'final',
        iteration: 1,
        output: 'Sub-agent execution failed',
        error: { code: 'DELEGATE_FAILED', message: 'Sub-agent execution failed' },
        timestamp: new Date().toISOString(),
      });
      await this.trace.updateRun(childRun.runId, (record) => {
        record.status = 'failed';
        record.failure = { code: 'DELEGATE_FAILED', message: 'Sub-agent execution failed' };
        delete record.leaseExpiresAt;
      });
      return failure('DELEGATE_FAILED', 'Sub-agent execution failed', childRun.runId);
    } finally {
      this.stopRunLease(childRun.runId);
    }
  }

  async *runStream(
    agentName: string,
    input: unknown,
    threadId?: string,
    access?: AgentRunAccess,
    signal?: AbortSignal,
  ): AsyncIterable<RuntimeEvent> {
    const queue: RuntimeEvent[] = [];
    let resolveNext: (() => void) | null = null;
    let finished = false;
    let error: unknown = null;

    const emit = (event: RuntimeEvent) => {
      queue.push(event);
      if (resolveNext) {
        resolveNext();
        resolveNext = null;
      }
    };

    const task = this.run(agentName, input, emit, threadId, access, signal)
      .then(() => {
        finished = true;
        if (resolveNext) {
          resolveNext();
          resolveNext = null;
        }
      })
      .catch((err) => {
        error = err;
        finished = true;
        if (resolveNext) {
          resolveNext();
          resolveNext = null;
        }
      });

    while (!finished || queue.length > 0) {
      if (queue.length === 0) {
        await new Promise<void>((resolve) => {
          resolveNext = resolve;
        });
      }
      while (queue.length > 0) {
        yield queue.shift()!;
      }
    }

    await task;
    if (error) {
      throw error;
    }
  }

  getGraph(mode: AgentLoopMode = 'react'): {
    nodes: Array<{ id: string; name: string }>;
    edges: Array<{ source: string; target: string; conditional: boolean }>;
  } {
    const drawable = (mode === 'react' ? defaultAgentGraph : createAgentGraph({ mode })).getGraph();
    const nodes = Object.keys(drawable.nodes).map((id) => ({
      id,
      name: drawable.nodes[id]?.name || id,
    }));
    const edges = drawable.edges.map((e) => ({
      source: e.source,
      target: e.target,
      conditional: Boolean(e.conditional),
    }));
    return { nodes, edges };
  }

  private resolveRunParams(
    emitOrThreadId?: ((event: RuntimeEvent) => void | Promise<void>) | string,
    rawThreadId?: string,
  ): {
    emit?: (event: RuntimeEvent) => void | Promise<void>;
    requestedThreadId?: string;
  } {
    const emit = typeof emitOrThreadId === 'function' ? emitOrThreadId : undefined;
    const requestedThreadId = typeof emitOrThreadId === 'string' ? emitOrThreadId : rawThreadId;
    return { emit, requestedThreadId };
  }

  private normalizeInputText(input: unknown): string {
    return typeof input === 'string' ? input : serializeObservation(input);
  }

  private async handleGuardrail(
    run: TraceRun,
    emit?: (event: RuntimeEvent) => void | Promise<void>,
    plainTextOverride?: string,
    otelContext?: OtelTraceContext,
  ): Promise<RunResult | null> {
    const { input, threadId } = run;
    const checkText = plainTextOverride !== undefined
      ? plainTextOverride
      : (typeof input === 'string'
        ? input
        : (typeof input === 'object' && input !== null ? JSON.stringify(input) : String(input ?? '')));
    const guardrailCheck = this.guardrail.check(checkText);

    if (guardrailCheck.safe) {
      return null;
    }

    const steps: Step[] = [];
    const rejectionOutput = guardrailCheck.reason || '输入内容触发安全规则，已被拦截。';
    const guardStep: Step = {
      type: 'guardrail',
      iteration: 1,
      output: rejectionOutput,
      timestamp: new Date().toISOString(),
    };
    await this.recordStep(run.runId, steps, guardStep, emit, { otelContext });
    await this.emitOutput(rejectionOutput, emit);
    return { runId: run.runId, output: rejectionOutput, steps, threadId };
  }

  private redactStructuredWithInspectOutput<T>(
    value: T,
    maxDepth?: number,
  ): { safe: boolean; reason?: string; value: T; redacted: boolean } {
    let blockedReason: string | undefined;
    const processed = redactValueGraph(
      value,
      (raw) => {
        if (blockedReason !== undefined) {
          return { value: raw, changed: false };
        }
        const res = this.guardrail.inspectOutput(raw);
        if (!res.safe) {
          blockedReason = res.value;
          return { value: res.value, changed: true };
        }
        return { value: res.value, changed: res.redacted };
      },
      { maxDepth },
    );

    if (blockedReason !== undefined) {
      return { safe: false, reason: blockedReason, value: processed.value, redacted: false };
    }
    return { safe: true, value: processed.value, redacted: processed.redacted };
  }

  private assertCheckpointAccess(
    checkpoint: ThreadCheckpoint | null,
    expectedScope: string | undefined,
    allowedAgents?: readonly string[],
  ): void {
    if (!checkpoint) {
      return;
    }
    if (checkpoint.scope !== undefined && checkpoint.scope !== expectedScope) {
      throw withStatus(
        new ForbiddenException('Thread belongs to another scope and cannot be accessed'),
        HttpStatus.FORBIDDEN,
      );
    }
    if (allowedAgents) {
      if (checkpoint.agent && !allowedAgents.includes(checkpoint.agent)) {
        throw withStatus(
          new ForbiddenException(`Thread belongs to agent "${checkpoint.agent}" which is unavailable to this caller`),
          HttpStatus.FORBIDDEN,
        );
      }
      if (Array.isArray(checkpoint.agents) && checkpoint.agents.some(name => !allowedAgents.includes(name))) {
        throw withStatus(
          new ForbiddenException('Thread contains history from an agent unavailable to this caller'),
          HttpStatus.FORBIDDEN,
        );
      }
    }
  }

  private async assertThreadAccessById(
    checkpointId: string,
    expectedScope: string | undefined,
    allowedAgents?: readonly string[],
  ): Promise<void> {
    if (typeof this.checkpointService?.load !== 'function') {
      return;
    }
    const existing = await this.checkpointService.load(checkpointId);
    this.assertCheckpointAccess(existing, expectedScope, allowedAgents);
  }

  private async loadHistoricalContext(
    threadEnabled: boolean,
    threadId: string,
    expectedScope?: string,
    allowedAgents?: readonly string[],
  ): Promise<{
    checkpoint: ThreadCheckpoint | null;
    contextMessages: LlmMessage[];
  }> {
    const checkpoint = threadEnabled ? await this.checkpointService.load(threadId) : null;
    this.assertCheckpointAccess(checkpoint, expectedScope, allowedAgents);
    const rawMessages = Array.isArray(checkpoint?.messages) ? checkpoint.messages : [];
    const historicalMessages = checkpoint ? this.threadService.truncate(rawMessages) : [];
    const droppedByTruncate = rawMessages.length > historicalMessages.length
      ? rawMessages.slice(0, rawMessages.length - historicalMessages.length)
      : [];
    const mergedPinned = droppedByTruncate.length > 0
      ? extractConstraintsFromMessages(droppedByTruncate, checkpoint?.pinnedConstraints ?? [])
      : checkpoint?.pinnedConstraints;
    const contextMessages = checkpoint
      ? this.threadService.buildContextMessages({
        ...checkpoint,
        threadId,
        messages: historicalMessages,
        ...(mergedPinned?.length ? { pinnedConstraints: mergedPinned } : {}),
        updatedAt: checkpoint.updatedAt ?? Date.now(),
      })
      : [];
    return { checkpoint, contextMessages };
  }

  private buildInitialMessages(
    agentPrompt?: string,
    contextMessages: LlmMessage[] = [],
    userInputContent: LlmUserContent = '',
  ): LlmMessage[] {
    const messages: LlmMessage[] = [];
    if (agentPrompt) {
      messages.push({ role: 'system', content: agentPrompt });
    }
    messages.push(...contextMessages);
    messages.push({
      role: 'user',
      content: userInputContent,
    });
    return messages;
  }

  private async recordFinalStep(
    runId: string,
    steps: Step[],
    iteration: number,
    output: string,
    citations: Citation[],
    emit?: (event: RuntimeEvent) => void | Promise<void>,
    otelContext?: OtelTraceContext,
    retrieveToolName?: string,
    error?: { code: string; message: string },
    redacted?: boolean,
  ): Promise<void> {
    const finalStep: GraphStep = {
      type: 'final',
      node: 'plan',
      iteration,
      output,
      ...(citations.length ? { citations } : {}),
      ...(redacted ? { redacted: true } : {}),
      ...(error ? { error } : {}),
      timestamp: new Date().toISOString(),
    };
    await this.recordStep(runId, steps, finalStep, emit, { otelContext, retrieveToolName });
  }

  private async persistCheckpointSafely(
    threadEnabled: boolean,
    isResumed: boolean,
    initialCheckpoint: ThreadCheckpoint | null,
    checkpointId: string,
    expectedUpdatedAt: number,
    userInputText: string,
    finalOutput: string,
    metadata?: { publicThreadId?: string; scope?: string; agent?: string },
    allowedAgents?: readonly string[],
  ): Promise<void> {
    if (!threadEnabled) {
      return;
    }
    const summarizer: MemorySummarizer = async (summaryMessages, options) => {
      if (typeof this.planner?.chat === 'function') {
        const res = await this.planner.chat(summaryMessages, { model: options.model });
        return res.output;
      }
      if (typeof this.planner?.plan === 'function') {
        const res = await this.planner.plan(summaryMessages, [], { model: options.model });
        return res.finalAnswer ?? '';
      }
      return '';
    };

    const save = async () => {
      const latest = await this.checkpointService.load(checkpointId);
      this.assertCheckpointAccess(latest, metadata?.scope, allowedAgents);
      if (isResumed && latest && latest.updatedAt > expectedUpdatedAt) {
        // 等待审批期间同线程已有较新对话，禁止用旧审批结果覆写。
        return;
      }
      const baseCheckpoint: ThreadCheckpoint = latest ?? initialCheckpoint ?? {
        threadId: checkpointId,
        messages: [],
        updatedAt: 0,
      };
      const appended = this.threadService.appendTurn(
        baseCheckpoint,
        userInputText,
        finalOutput,
        checkpointId,
        metadata,
      );
      const compressed = typeof this.threadService.compressCheckpoint === 'function'
        ? await this.threadService.compressCheckpoint(appended, summarizer)
        : { ...appended, messages: this.threadService.truncate(appended.messages) };
      compressed.updatedAt = Math.max(Date.now(), (baseCheckpoint.updatedAt || 0) + 1);
      await this.checkpointService.save(compressed);
    };

    if (isResumed && typeof this.checkpointService?.runTurn === 'function') {
      await this.checkpointService.runTurn(checkpointId, save);
    } else {
      await save();
    }
  }

  private async recordStep(
    runId: string,
    steps: Step[],
    step: Step,
    emit?: (event: RuntimeEvent) => void | Promise<void>,
    otel?: {
      otelContext?: OtelTraceContext;
      retrieveToolName?: string;
      spanId?: string;
      startTimeMs?: number;
    },
  ): Promise<void> {
    steps.push(step);
    await this.trace.addStep(runId, step);
    this.telemetry?.recordStepSpan(otel?.otelContext, step, {
      retrieveToolName: otel?.retrieveToolName,
      spanId: otel?.spanId,
      startTimeMs: otel?.startTimeMs,
    });
    const sequence = steps.length;
    await emit?.({ type: 'step', step, sequence });
    this.notifySubscribers(runId, { event: 'step', data: { sequence, step } });
  }

  private async emitOutput(
    output: string,
    emit?: (event: RuntimeEvent) => void | Promise<void>,
  ): Promise<void> {
    if (!emit) {
      return;
    }
    for (const content of output) {
      await emit({ type: 'delta', content });
    }
  }
}
