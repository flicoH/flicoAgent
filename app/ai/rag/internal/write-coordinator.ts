export interface RagWriteCoordinatorOptions {
  /** 全局最大并发文档写入数，默认 8 */
  maxConcurrentWrites?: number;
  /** 单租户 (scope) 最大并发文档写入数，默认 4 */
  maxConcurrentWritesPerScope?: number;
}

class AsyncSemaphore {
  private active = 0;
  private readonly waiters: Array<() => void> = [];

  constructor(private readonly limit: number) {}

  async run<T>(task: () => Promise<T>): Promise<T> {
    if (this.active >= this.limit) {
      await new Promise<void>(resolve => this.waiters.push(resolve));
    }
    this.active++;
    try {
      return await task();
    } finally {
      this.active--;
      const next = this.waiters.shift();
      next?.();
    }
  }
}

/**
 * 读写切换屏障：允许多个不同文档提交并发进入 shared 阶段，
 * 仅在全量重建最后原子切换索引版本时短暂独占 exclusive 阶段。
 */
class ReadWriteBarrier {
  private sharedCount = 0;
  private exclusiveActive = false;
  private readonly sharedWaiters: Array<() => void> = [];
  private readonly exclusiveWaiters: Array<() => void> = [];

  async runShared<T>(task: () => Promise<T>): Promise<T> {
    if (this.exclusiveActive || this.exclusiveWaiters.length > 0) {
      await new Promise<void>(resolve => this.sharedWaiters.push(resolve));
    }
    this.sharedCount++;
    try {
      return await task();
    } finally {
      this.sharedCount--;
      this.drain();
    }
  }

  async runExclusive<T>(task: () => Promise<T>): Promise<T> {
    if (this.exclusiveActive || this.sharedCount > 0) {
      await new Promise<void>(resolve => this.exclusiveWaiters.push(resolve));
    }
    this.exclusiveActive = true;
    try {
      return await task();
    } finally {
      this.exclusiveActive = false;
      this.drain();
    }
  }

  private drain(): void {
    if (this.exclusiveActive || this.sharedCount > 0) {
      return;
    }
    const nextExclusive = this.exclusiveWaiters.shift();
    if (nextExclusive) {
      nextExclusive();
      return;
    }
    while (this.sharedWaiters.length > 0) {
      const nextShared = this.sharedWaiters.shift();
      nextShared?.();
    }
  }
}

/**
 * RAG 并发写入与租户/文档级隔离协调器：
 * 1. 同文档 (root + scope + docId) 串行，不同租户/不同文档并发执行；
 * 2. 全局及按租户 (scope) 信号量限流，避免大租户压垮写入池；
 * 3. rebuild 与日常文档写分离：扫描/解析/向量化阶段完全不阻塞并发文档写入，
 *    仅在最终原子切换索引快照瞬间加 per-root 独占切换屏障。
 */
export class RagWriteCoordinator {
  private readonly docLanes = new Map<string, Promise<unknown>>();
  private readonly rebuildLanes = new Map<string, Promise<unknown>>();
  private readonly rootBarriers = new Map<string, ReadWriteBarrier>();
  private readonly scopeSemaphores = new Map<string, AsyncSemaphore>();
  private readonly globalSemaphore: AsyncSemaphore;
  private readonly maxConcurrentWritesPerScope: number;

  constructor(options: RagWriteCoordinatorOptions = {}) {
    const maxGlobal = typeof options.maxConcurrentWrites === 'number' && options.maxConcurrentWrites >= 1
      ? Math.floor(options.maxConcurrentWrites)
      : 8;
    const maxPerScope = typeof options.maxConcurrentWritesPerScope === 'number' && options.maxConcurrentWritesPerScope >= 1
      ? Math.floor(options.maxConcurrentWritesPerScope)
      : 4;
    this.maxConcurrentWritesPerScope = Math.min(maxGlobal, maxPerScope);
    this.globalSemaphore = new AsyncSemaphore(maxGlobal);
  }

  private runInLane<T>(lanes: Map<string, Promise<unknown>>, key: string, task: () => Promise<T>): Promise<T> {
    const previous = lanes.get(key) ?? Promise.resolve();
    const next = previous.then(task);
    const tracked = next.then(() => undefined, () => undefined).finally(() => {
      if (lanes.get(key) === tracked) {
        lanes.delete(key);
      }
    });
    lanes.set(key, tracked);
    return next;
  }

  private getScopeSemaphore(scope?: string): AsyncSemaphore {
    const key = scope && scope.trim() ? scope.trim() : '__global__';
    let sem = this.scopeSemaphores.get(key);
    if (!sem) {
      sem = new AsyncSemaphore(this.maxConcurrentWritesPerScope);
      this.scopeSemaphores.set(key, sem);
    }
    return sem;
  }

  private getRootBarrier(root: string): ReadWriteBarrier {
    let barrier = this.rootBarriers.get(root);
    if (!barrier) {
      barrier = new ReadWriteBarrier();
      this.rootBarriers.set(root, barrier);
    }
    return barrier;
  }

  /** 按 (root, scope, docId) 串行执行单文档增/删/改标，同时与其他文档及重建过程并发隔离。 */
  runDocumentWrite<T>(root: string, scope: string | undefined, docId: string, task: () => Promise<T>): Promise<T> {
    const laneKey = `${root}\0${scope ?? ''}\0${docId}`;
    return this.runInLane(this.docLanes, laneKey, () =>
      this.getScopeSemaphore(scope).run(() =>
        this.globalSemaphore.run(task),
      ),
    );
  }

  /** 按租户与全局并发上限控制的多文档批量改标入口（不占全量重建通道）。 */
  runScopedWrite<T>(scope: string | undefined, task: () => Promise<T>): Promise<T> {
    return this.getScopeSemaphore(scope).run(() =>
      this.globalSemaphore.run(task),
    );
  }

  /** 按数据源 root 串行化全量重建任务，不阻塞正在进行的单文档读写。 */
  runRootRebuild<T>(root: string, task: () => Promise<T>): Promise<T> {
    return this.runInLane(this.rebuildLanes, root, task);
  }

  /** 单文档提交写入向量存储时的共享读屏障（允许不同文档并发写入，仅与全量切换互斥）。 */
  withDocumentCommitBarrier<T>(root: string, task: () => Promise<T>): Promise<T> {
    return this.getRootBarrier(root).runShared(task);
  }

  /** 全量重建最后阶段原子切换索引版本时的独占切换屏障。 */
  withRootSwitchBarrier<T>(root: string, task: () => Promise<T>): Promise<T> {
    return this.getRootBarrier(root).runExclusive(task);
  }
}
