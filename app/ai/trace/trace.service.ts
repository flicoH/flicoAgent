import { Inject, Injectable } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { TRACE_STORE, TraceListQuery, TraceStore } from '../store/store.interface';
import { Step, TraceRun } from '../contracts';
import { summarizeTokenUsage, summarizeTokenUsageByPurpose } from './token-usage';

type TraceLineage = Pick<TraceRun, 'parentRunId' | 'rootRunId' | 'delegationDepth' | 'scope'>;

function summarizeModelDuration(steps: Step[], existing = 0): number | undefined {
  let total = 0;
  let hasDuration = false;
  for (const step of steps) {
    if (typeof step.modelDurationMs === 'number' && Number.isFinite(step.modelDurationMs) && step.modelDurationMs >= 0) {
      total += Math.round(step.modelDurationMs);
      hasDuration = true;
    }
  }
  if (hasDuration) return total;
  return existing > 0 ? existing : undefined;
}

const STORE_RUN_QUEUES = new WeakMap<TraceStore, Map<string, Promise<unknown>>>();

/**
 * 运行链路追踪服务 (TraceService)
 *
 * 【追踪职责】
 * TraceService 记录运行期间的事实，优先使用共享存储层的原子更新 (TraceStore.update)
 * 或跨实例分布式锁 (TraceStore.withRunLock)，并在同进程共享 TraceStore 时按 (store, runId) 串行化，
 * 避免跨副本并发审批领取、状态转移与步骤追加互相覆盖。
 */
@Injectable()
export class TraceService {
  private readonly fallbackQueues = new Map<string, Promise<unknown>>();

  constructor(@Inject(TRACE_STORE) private readonly store: TraceStore) {}

  async createRun(
    agent: string,
    input: unknown,
    threadId?: string,
    lineageOrScope?: TraceLineage | string,
    initial?: Partial<TraceRun>,
  ): Promise<TraceRun> {
    const lineage: TraceLineage = typeof lineageOrScope === 'string'
      ? { scope: lineageOrScope }
      : (lineageOrScope ?? {});
    const now = new Date().toISOString();
    const run: TraceRun = {
      ...lineage,
      ...initial,
      runId: initial?.runId ?? randomUUID(),
      agent,
      input,
      output: initial?.output ?? '',
      steps: initial?.steps ? [...initial.steps] : [],
      threadId: threadId ?? initial?.threadId ?? '',
      createdAt: initial?.createdAt ?? now,
      updatedAt: initial?.updatedAt ?? now,
    };
    await this.runAtomically(run.runId, () => this.store.save(run));
    return run;
  }

  async addStep(runId: string, step: Step): Promise<TraceRun> {
    return this.mutateRun(runId, (run) => {
      run.steps.push(step);
      if (step.usage) {
        run.usage = summarizeTokenUsage(run.steps, run.auxiliaryCalls);
        const byPurpose = summarizeTokenUsageByPurpose(run.steps, run.auxiliaryCalls);
        if (byPurpose) run.usageByPurpose = byPurpose;
      }
      const duration = summarizeModelDuration(run.steps, run.modelDurationMs ?? 0);
      if (duration !== undefined) {
        run.modelDurationMs = duration;
      }
      if ((step.type === 'final' || step.type === 'guardrail') && typeof step.output === 'string') {
        run.output = step.output;
        if (step.citations?.length) run.citations = step.citations;
        else delete run.citations;
      }
      run.updatedAt = new Date().toISOString();
    });
  }

  async updateRun(
    runId: string,
    updater: Partial<TraceRun> | ((run: TraceRun) => void | Promise<void>),
  ): Promise<TraceRun> {
    return this.mutateRun(runId, async (run) => {
      if (typeof updater === 'function') {
        await updater(run);
      } else {
        Object.assign(run, updater);
      }

      const usage = summarizeTokenUsage(run.steps, run.auxiliaryCalls);
      if (usage) {
        run.usage = usage;
      }
      const byPurpose = summarizeTokenUsageByPurpose(run.steps, run.auxiliaryCalls);
      if (byPurpose) {
        run.usageByPurpose = byPurpose;
      }
      const duration = summarizeModelDuration(run.steps, run.modelDurationMs ?? 0);
      if (duration !== undefined) {
        run.modelDurationMs = duration;
      }
      run.updatedAt = new Date().toISOString();
    });
  }

  load(runId: string): Promise<TraceRun | null> {
    return this.store.load(runId);
  }

  async list(query: TraceListQuery): Promise<TraceRun[]> {
    if (!this.store.list) {
      throw new Error('Configured TraceStore does not support listing runs');
    }
    return this.store.list(query);
  }

  private mutateRun(runId: string, mutator: (run: TraceRun) => void | Promise<void>): Promise<TraceRun> {
    if (typeof this.store.update === 'function') {
      return this.serialize(runId, async () => {
        const updated = await this.store.update!(runId, async (run) => {
          await mutator(run);
          return run;
        });
        if (!updated) {
          throw new Error(`Trace run "${runId}" does not exist`);
        }
        return updated;
      });
    }

    return this.runAtomically(runId, async () => {
      const run = await this.store.load(runId);
      if (!run) {
        throw new Error(`Trace run "${runId}" does not exist`);
      }
      await mutator(run);
      await this.store.save(run);
      return run;
    });
  }

  private runAtomically<T>(runId: string, operation: () => Promise<T>): Promise<T> {
    return this.serialize(runId, () => (
      typeof this.store.withRunLock === 'function'
        ? this.store.withRunLock(runId, operation)
        : operation()
    ));
  }

  private getQueueMap(): Map<string, Promise<unknown>> {
    if (this.store && typeof this.store === 'object') {
      let queues = STORE_RUN_QUEUES.get(this.store);
      if (!queues) {
        queues = new Map();
        STORE_RUN_QUEUES.set(this.store, queues);
      }
      return queues;
    }
    return this.fallbackQueues;
  }

  private serialize<T>(runId: string, operation: () => Promise<T>): Promise<T> {
    const queues = this.getQueueMap();
    const previous = queues.get(runId) ?? Promise.resolve();
    const next = previous.then(operation);
    const tracked = next.catch(() => undefined).finally(() => {
      if (queues.get(runId) === tracked) {
        queues.delete(runId);
      }
    });
    queues.set(runId, tracked);
    return next;
  }
}
