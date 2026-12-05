import { Injectable, Optional } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { ConfigService } from '../../../config/config.service';
import type { RunStatus, TraceRun } from '../../contracts';
import { TraceService } from '../../trace/trace.service';

const DEFAULT_RUN_LEASE_TTL_MS = 30_000;
const MIN_RUN_LEASE_TTL_MS = 200;
const TERMINAL_STATUSES = new Set<RunStatus>(['succeeded', 'failed', 'cancelled', 'interrupted']);

/** 标识执行者已失去运行所有权，供上层停止执行并避免覆盖新 Worker 的状态。 */
export class LeaseLostError extends Error {
  readonly code = 'LEASE_LOST';

  constructor(
    public readonly runId: string,
    public readonly workerId?: string,
    public readonly fencingToken?: number,
    message?: string,
  ) {
    super(message ?? `Run "${runId}" lost lease ownership`);
    this.name = 'LeaseLostError';
  }
}

/** 租约心跳的围栏版本与失去所有权时的通知选项。 */
export interface StartRunLeaseOptions {
  fencingToken?: number;
  onLeaseLost?: (runId: string) => void;
}

/** 管理当前进程的取消控制器、运行心跳和孤儿状态核对。 */
@Injectable()
export class RunLeaseService {
  private readonly workerId = randomUUID();
  private readonly activeControllers = new Map<string, AbortController>();
  private readonly leaseTimers = new Map<string, NodeJS.Timeout>();

  constructor(
    @Optional() private readonly trace?: TraceService,
    @Optional() private readonly config?: ConfigService,
  ) {}

  /** 返回当前服务实例的 Worker 标识，用于区分同一运行的不同执行者。 */
  getWorkerId(): string {
    return this.workerId;
  }

  /** 读取租约有效期并限制最小值，缺省使用框架默认值。 */
  resolveRunLeaseTtlMs(): number {
    const configured = this.config?.get<number>('ai.runtime.runLeaseTtlMs');
    return typeof configured === 'number' && Number.isFinite(configured) && configured >= MIN_RUN_LEASE_TTL_MS
      ? Math.floor(configured)
      : DEFAULT_RUN_LEASE_TTL_MS;
  }

  /** 根据当前时间和配置的 TTL 计算下一次持久化的租约截止时间。 */
  nextLeaseExpiresAt(): string {
    return new Date(Date.now() + this.resolveRunLeaseTtlMs()).toISOString();
  }

  /** 登记正在执行的运行，使本机取消和租约丢失可传递到执行链。 */
  registerController(runId: string, controller: AbortController): void {
    this.activeControllers.set(runId, controller);
  }

  /** 查找本机运行的取消控制器；其他实例持有的运行不会出现在此表。 */
  getController(runId: string): AbortController | undefined {
    return this.activeControllers.get(runId);
  }

  /** 执行结束后移除本机控制器，避免后续将该运行误判为活跃。 */
  deleteController(runId: string): void {
    this.activeControllers.delete(runId);
  }

  /** 判断该运行是否仍登记在本机执行表中。 */
  isLocallyActive(runId: string): boolean {
    return this.activeControllers.has(runId);
  }

  /** 向本机运行发送取消信号；返回 false 表示本机没有该运行的控制器。 */
  abortRun(runId: string): boolean {
    const controller = this.activeControllers.get(runId);
    if (!controller) return false;
    controller.abort();
    return true;
  }

  /** 定期核对持久化的所有者与围栏令牌，并续租；即使存储持续失败，本地到期检查仍会取消执行。 */
  startRunLease(
    runId: string,
    onRemoteCancel?: (runId: string) => void,
    onRenew?: (runId: string) => void | Promise<void>,
    options?: StartRunLeaseOptions,
  ): void {
    this.stopRunLease(runId);
    if (typeof this.trace?.load !== 'function' || typeof this.trace?.updateRun !== 'function') {
      return;
    }
    const ttlMs = this.resolveRunLeaseTtlMs();
    const intervalMs = Math.max(50, Math.floor(ttlMs / 3));
    const expectedFencing = options?.fencingToken;
    let inFlight = false;
    let deadline = Date.now() + ttlMs;

    const handleLeaseLoss = () => {
      options?.onLeaseLost?.(runId);
      const controller = this.activeControllers.get(runId);
      if (controller && !controller.signal.aborted) {
        controller.abort(new LeaseLostError(runId, this.workerId, expectedFencing));
      }
      this.stopRunLease(runId);
    };

    const timer = setInterval(() => {
      if (Date.now() >= deadline) { handleLeaseLoss(); return; }
      if (inFlight) return;
      inFlight = true;
      void (async () => {
        try {
          const latest = await this.trace!.load(runId);
          if (!latest) {
            this.stopRunLease(runId);
            return;
          }
          const latestStatus = latest.status ?? 'succeeded';
          if (latestStatus === 'cancelled') {
            onRemoteCancel?.(runId);
            this.activeControllers.get(runId)?.abort();
            this.stopRunLease(runId);
            return;
          }
          if (TERMINAL_STATUSES.has(latestStatus) || latestStatus === 'waiting_approval') {
            this.stopRunLease(runId);
            return;
          }
          const fencingLost = expectedFencing !== undefined
            && typeof latest.fencingToken === 'number'
            && latest.fencingToken !== expectedFencing;
          if (latest.workerId !== this.workerId || fencingLost) {
            handleLeaseLoss();
            return;
          }
          let updatedOwned = true;
          const renewedAt = Date.now();
          await this.trace!.updateRun(runId, (record) => {
            const recordFencingLost = expectedFencing !== undefined
              && typeof record.fencingToken === 'number'
              && record.fencingToken !== expectedFencing;
            if (
              record.workerId === this.workerId
              && !recordFencingLost
              && (record.status === 'queued' || record.status === 'running')
            ) {
              record.leaseExpiresAt = this.nextLeaseExpiresAt();
            } else {
              updatedOwned = false;
            }
          });
          if (!updatedOwned) {
            handleLeaseLoss();
            return;
          }
          await Promise.resolve(onRenew?.(runId)).catch(() => undefined);
          if (Date.now() >= deadline) { handleLeaseLoss(); return; }
          deadline = renewedAt + ttlMs;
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

  /** 停止指定运行的心跳；控制器由执行结束流程单独清理。 */
  stopRunLease(runId: string): void {
    const timer = this.leaseTimers.get(runId);
    if (timer) {
      clearInterval(timer);
      this.leaseTimers.delete(runId);
    }
  }

  /** 仅在租约过期且队列没有可恢复任务时标记中断，并通过回调补记尚未结算的配额。 */
  async reconcileOrphanStatus<TQuotaDelta>(
    run: TraceRun,
    hasQueuedOrRecoverableJob: (runId: string) => boolean | Promise<boolean>,
    onReserveQuota: (record: TraceRun) => TQuotaDelta | null,
    onFlushQuota: (updated: TraceRun, delta: TQuotaDelta | null) => Promise<boolean>,
  ): Promise<TraceRun> {
    if (!this.trace || (run.status !== 'queued' && run.status !== 'running')) {
      return run;
    }
    const leaseExpiryMs = typeof run.leaseExpiresAt === 'string' ? Date.parse(run.leaseExpiresAt) : Number.NaN;
    // 持有未过期租约时，严禁误判为孤儿中断，也无需额外查询队列存储
    if (Number.isFinite(leaseExpiryMs) && leaseExpiryMs > Date.now()) {
      return run;
    }
    if (run.workerId === this.workerId && this.activeControllers.has(run.runId)) {
      return run;
    }
    const hasLocalOrRecoverable = await hasQueuedOrRecoverableJob(run.runId);
    const isOrphanForeign = Boolean(run.workerId && run.workerId !== this.workerId && !hasLocalOrRecoverable);
    const isOrphanLocal = Boolean(
      run.workerId === this.workerId
      && !this.activeControllers.has(run.runId)
      && !hasLocalOrRecoverable,
    );
    if (isOrphanForeign || isOrphanLocal) {
      let orphanQuotaDelta: TQuotaDelta | null = null;
      const updated = await this.trace.updateRun(run.runId, (record) => {
        const currentLeaseMs = typeof record.leaseExpiresAt === 'string' ? Date.parse(record.leaseExpiresAt) : Number.NaN;
        const stillOrphan = Boolean(
          record.workerId
          && (
            record.workerId !== this.workerId
            || (!this.activeControllers.has(record.runId) && !hasLocalOrRecoverable)
          ),
        );
        if (
          (record.status === 'queued' || record.status === 'running')
          && stillOrphan
          && (!Number.isFinite(currentLeaseMs) || currentLeaseMs <= Date.now())
        ) {
          orphanQuotaDelta = onReserveQuota(record);
          record.status = 'interrupted';
          record.failure = {
            code: 'RUN_INTERRUPTED',
            message: 'Run was interrupted before completion',
          };
          delete record.leaseExpiresAt;
          delete record.continuation;
          delete record.executionCheckpoint;
        }
      });
      await onFlushQuota(updated, orphanQuotaDelta);
      return updated;
    }
    return run;
  }

  /** 停止全部心跳并取消本机运行，用于应用关闭时释放资源。 */
  dispose(): void {
    for (const timer of this.leaseTimers.values()) {
      clearInterval(timer);
    }
    this.leaseTimers.clear();
    for (const controller of this.activeControllers.values()) {
      controller.abort();
    }
    this.activeControllers.clear();
  }
}
