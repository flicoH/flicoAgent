import type Knex from 'knex';
import { createHash } from 'node:crypto';
import {
  type DbLockStrategy,
  OptimisticLockError,
  runWithDbLeaseLock,
  withPinnedDbConnection,
} from '../internal/db-lock';
import type { MemoryListQuery, MemoryStore, SaveWithVersionOptions, ThreadCheckpoint } from '../store.interface';

const memoryTable = 'flico_ai_memory';

interface MemoryRow {
  namespace_key: string;
  thread_key: string;
  thread_id: string;
  updated_at: number;
  payload: string;
}

function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

export interface MysqlMemoryStoreOptions {
  lockTimeoutSeconds?: number;
  /** 独立于业务连接池的锁专用 Knex 实例，避免持锁期间耗尽业务连接池 */
  lockConnection?: Knex;
  /** 锁策略：'advisory'（默认，非事务连接级 GET_LOCK）| 'lease'（短事务租约表，零长连接占用）| 'optimistic'（无锁 + 版本 CAS） */
  lockStrategy?: DbLockStrategy;
  /** lease 锁租期（毫秒），默认 15000 */
  lockTtlMs?: number;
  pollIntervalMs?: number;
}

function parseAcquiredFlag(result: unknown): number {
  const rows = Array.isArray(result) ? result[0] : result;
  if (Array.isArray(rows)) {
    return Number((rows[0] as { acquired?: unknown } | undefined)?.acquired);
  }
  return Number((rows as { acquired?: unknown } | undefined)?.acquired);
}

export class MysqlMemoryStore implements MemoryStore {
  readonly supportsOptimisticConcurrency = true;
  private readonly namespaceKey: string;
  private readonly lockTimeoutSeconds: number;
  private readonly lockDatabase: Knex;
  private readonly lockStrategy: DbLockStrategy;
  private readonly lockTtlMs: number;
  private readonly pollIntervalMs?: number;

  constructor(
    private readonly database: Knex,
    namespace = 'default',
    options: MysqlMemoryStoreOptions = {},
  ) {
    this.namespaceKey = sha256(namespace);
    this.lockTimeoutSeconds = Math.max(1, Math.floor(options.lockTimeoutSeconds ?? 30));
    this.lockDatabase = options.lockConnection ?? database;
    this.lockStrategy = options.lockStrategy ?? 'advisory';
    this.lockTtlMs = Math.max(150, Math.floor(options.lockTtlMs ?? 15_000));
    this.pollIntervalMs = options.pollIntervalMs;
  }

  async save(checkpoint: ThreadCheckpoint, options?: SaveWithVersionOptions): Promise<void> {
    if (!checkpoint || typeof checkpoint.threadId !== 'string' || !checkpoint.threadId.trim()) {
      throw new Error('ThreadCheckpoint must have a valid string threadId');
    }
    const threadId = checkpoint.threadId.trim();
    const threadKey = sha256(threadId);
    const updatedAt = checkpoint.updatedAt ?? Date.now();

    if (options?.expectedVersion !== undefined) {
      const expectedVersion = options.expectedVersion;
      await this.database.transaction(async (trx) => {
        if (expectedVersion === 0) {
          // Lock creation through the unique key too; FOR UPDATE alone cannot lock an absent row.
          await trx.raw(
            `INSERT INTO ?? (namespace_key, thread_key, thread_id, updated_at, payload)
             VALUES (?, ?, ?, ?, ?)
             ON DUPLICATE KEY UPDATE thread_key = VALUES(thread_key)`,
            [memoryTable, this.namespaceKey, threadKey, threadId, updatedAt,
              JSON.stringify({ threadId, messages: [], updatedAt, version: 0 })],
          );
        }
        const existing = await trx<MemoryRow>(memoryTable)
          .where({ namespace_key: this.namespaceKey, thread_key: threadKey })
          .forUpdate()
          .first('payload');
        const actualVersion = existing?.payload
          ? ((JSON.parse(existing.payload) as ThreadCheckpoint).version ?? 0)
          : 0;
        if (actualVersion !== expectedVersion) {
          throw new OptimisticLockError(
            `Thread "${threadId}" version mismatch: expected ${expectedVersion}, actual ${actualVersion}`,
            expectedVersion,
            actualVersion,
          );
        }
        const nextCheckpoint: ThreadCheckpoint = {
          ...checkpoint,
          updatedAt,
          version: expectedVersion + 1,
        };
        await this.upsertWith(trx, threadKey, threadId, updatedAt, nextCheckpoint);
      });
      return;
    }

    await this.upsertWith(this.database, threadKey, threadId, updatedAt, checkpoint);
  }

  private async upsertWith(
    db: Knex | Knex.Transaction,
    threadKey: string,
    threadId: string,
    updatedAt: number,
    checkpoint: ThreadCheckpoint,
  ): Promise<void> {
    const row: MemoryRow = {
      namespace_key: this.namespaceKey,
      thread_key: threadKey,
      thread_id: threadId,
      updated_at: updatedAt,
      payload: JSON.stringify(checkpoint),
    };

    await db.raw(
      `INSERT INTO ?? (namespace_key, thread_key, thread_id, updated_at, payload)
       VALUES (?, ?, ?, ?, ?)
       ON DUPLICATE KEY UPDATE
         updated_at = VALUES(updated_at),
         payload = VALUES(payload)`,
      [
        memoryTable,
        row.namespace_key,
        row.thread_key,
        row.thread_id,
        row.updated_at,
        row.payload,
      ],
    );
  }

  async load(threadId: string): Promise<ThreadCheckpoint | null> {
    const cleanId = typeof threadId === 'string' ? threadId.trim() : '';
    if (!cleanId) return null;
    const row = await this.database<MemoryRow>(memoryTable)
      .where('namespace_key', this.namespaceKey)
      .where('thread_key', sha256(cleanId))
      .first('payload');
    return row ? (JSON.parse(row.payload) as ThreadCheckpoint) : null;
  }

  async list(query: MemoryListQuery): Promise<ThreadCheckpoint[]> {
    const offset = Math.max(0, Math.floor(query.offset || 0));
    const limit = Math.max(0, Math.floor(query.limit || 0));
    if (limit === 0) return [];

    const rows = await this.database<MemoryRow>(memoryTable)
      .where('namespace_key', this.namespaceKey)
      .orderBy('updated_at', 'desc')
      .select('payload');

    const matched: ThreadCheckpoint[] = [];
    for (const row of rows) {
      if (!row?.payload) continue;
      try {
        const checkpoint = JSON.parse(row.payload) as ThreadCheckpoint;
        if (!checkpoint || checkpoint.scope !== query.scope) continue;
        if (query.agent !== undefined && checkpoint.agent !== query.agent) continue;
        if (query.agents && checkpoint.agent && !query.agents.includes(checkpoint.agent)) continue;
        if (query.agents && Array.isArray(checkpoint.agents) && checkpoint.agents.some(name => !query.agents!.includes(name))) continue;
        matched.push(checkpoint);
        if (matched.length >= offset + limit) break;
      } catch {
        // 忽略无法解析的损坏记录
      }
    }
    return matched.slice(offset, offset + limit);
  }

  async delete(threadId: string): Promise<void> {
    const cleanId = typeof threadId === 'string' ? threadId.trim() : '';
    if (!cleanId) return;
    await this.database<MemoryRow>(memoryTable)
      .where('namespace_key', this.namespaceKey)
      .where('thread_key', sha256(cleanId))
      .del();
  }

  /**
   * 跨实例同线程串行化：
   * - `lease`：基于租约表短事务抢锁/续租/释放，业务执行期间不占连接；
   * - `optimistic`：不持会话锁，依赖 version 校验解决并发冲突；
   * - `advisory`（默认）：在独立 lockConnection 上通过非事务 pinned 连接获取 GET_LOCK，避免长时间持事务阻塞业务连接池。
   */
  async runTurn<T>(threadId: string, task: () => Promise<T>): Promise<T> {
    if (this.lockStrategy === 'optimistic') {
      return task();
    }

    const lockName = `flico_mem_${sha256(`${this.namespaceKey}:${threadId}`).slice(0, 48)}`;
    if (this.lockStrategy === 'lease') {
      return runWithDbLeaseLock(this.lockDatabase, 'mysql', lockName, task, {
        leaseTtlMs: this.lockTtlMs,
        lockTimeoutMs: this.lockTimeoutSeconds * 1000,
        pollIntervalMs: this.pollIntervalMs,
      });
    }

    const pinnedResult = await withPinnedDbConnection(
      this.lockDatabase,
      async (connection) => {
        const res = await this.lockDatabase
          .raw('SELECT GET_LOCK(?, ?) AS acquired', [lockName, this.lockTimeoutSeconds])
          .connection(connection);
        if (parseAcquiredFlag(res) !== 1) {
          throw new Error(`Timed out waiting for MySQL thread lock "${threadId}"`);
        }
        return task();
      },
      async (connection) => {
        await this.lockDatabase.raw('SELECT RELEASE_LOCK(?)', [lockName]).connection(connection);
      },
    );
    if (pinnedResult !== undefined) {
      return pinnedResult;
    }

    // 兼容未提供底层连接池 acquireConnection 的轻量 Mock Knex
    return this.lockDatabase.transaction(async (trx) => {
      const res = await trx.raw('SELECT GET_LOCK(?, ?) AS acquired', [lockName, this.lockTimeoutSeconds]);
      if (parseAcquiredFlag(res) !== 1) {
        throw new Error(`Timed out waiting for MySQL thread lock "${threadId}"`);
      }
      try {
        return await task();
      } finally {
        await trx.raw('SELECT RELEASE_LOCK(?)', [lockName]).catch(() => undefined);
      }
    });
  }
}
