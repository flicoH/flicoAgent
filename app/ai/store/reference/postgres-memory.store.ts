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

interface PgMemoryRow {
  namespace_key: string;
  thread_key: string;
  thread_id: string;
  updated_at: number | string;
  payload: string | ThreadCheckpoint;
}

function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

/**
 * 将 (namespaceKey, threadId) 哈希为 PostgreSQL 双 int4 咨询锁键，避免单 int 碰撞。
 */
export function computePgAdvisoryLockKeys(namespaceKey: string, threadId: string): [number, number] {
  const digest = createHash('sha256').update(`${namespaceKey}:${threadId.trim()}`).digest();
  return [digest.readInt32BE(0), digest.readInt32BE(4)];
}

function parseCheckpointPayload(payload: unknown): ThreadCheckpoint | null {
  if (!payload) return null;
  if (typeof payload === 'string') {
    return JSON.parse(payload) as ThreadCheckpoint;
  }
  if (typeof payload === 'object') {
    return payload as ThreadCheckpoint;
  }
  return null;
}

function extractPgAcquiredFlag(result: unknown): boolean {
  const rows = (result as { rows?: unknown[] } | undefined)?.rows
    ?? (Array.isArray(result) ? result : []);
  const first = rows[0] as { acquired?: unknown } | undefined;
  return first?.acquired === true || first?.acquired === 1 || first?.acquired === 't';
}

/**
 * PostgreSQL 短期会话记忆存储 (PostgresMemoryStore)
 *
 * 【生产级多实例能力】
 * 1. 基于 `JSONB` 存储 `ThreadCheckpoint`，使用 `ON CONFLICT DO UPDATE` 原子覆写；
 * 2. 通过事务级咨询锁 `pg_try_advisory_xact_lock(int4, int4)` 实现跨 Pod 同线程严格串行，
 *    事务提交/回滚或连接中断时由 PostgreSQL 自动释放锁，杜绝死锁残留。
 */
export interface PostgresMemoryStoreOptions {
  lockTimeoutSeconds?: number;
  lockTimeoutMs?: number;
  pollIntervalMs?: number;
  /** 独立于业务连接池的锁专用 Knex 实例 */
  lockConnection?: Knex;
  /** 锁策略：'advisory'（兼容事务咨询锁）| 'session_advisory'（非事务会话咨询锁）| 'lease'（短事务租约表）| 'optimistic' */
  lockStrategy?: DbLockStrategy;
  lockTtlMs?: number;
}

export class PostgresMemoryStore implements MemoryStore {
  readonly supportsOptimisticConcurrency = true;
  private readonly namespaceKey: string;
  private readonly lockTimeoutMs: number;
  private readonly pollIntervalMs: number;
  private readonly lockDatabase: Knex;
  private readonly lockStrategy: DbLockStrategy;
  private readonly lockTtlMs: number;

  constructor(
    private readonly database: Knex,
    namespace = 'default',
    options: PostgresMemoryStoreOptions = {},
  ) {
    this.namespaceKey = sha256(namespace);
    const timeoutMs = typeof options.lockTimeoutMs === 'number' && Number.isFinite(options.lockTimeoutMs) && options.lockTimeoutMs > 0
      ? Math.floor(options.lockTimeoutMs)
      : Math.max(1, Math.floor(options.lockTimeoutSeconds ?? 30)) * 1000;
    this.lockTimeoutMs = timeoutMs;
    this.pollIntervalMs = Math.max(5, Math.floor(options.pollIntervalMs ?? 15));
    this.lockDatabase = options.lockConnection ?? database;
    this.lockStrategy = options.lockStrategy ?? 'advisory';
    this.lockTtlMs = Math.max(150, Math.floor(options.lockTtlMs ?? 15_000));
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
          // The unique key coordinates first writes without reacquiring the runTurn advisory lock.
          await trx.raw(
            `INSERT INTO ?? (namespace_key, thread_key, thread_id, updated_at, payload)
             VALUES (?, ?, ?, ?, ?::jsonb)
             ON CONFLICT (namespace_key, thread_key) DO NOTHING`,
            [memoryTable, this.namespaceKey, threadKey, threadId, updatedAt,
              JSON.stringify({ threadId, messages: [], updatedAt, version: 0 })],
          );
        }
        const existing = await trx<PgMemoryRow>(memoryTable)
          .where({ namespace_key: this.namespaceKey, thread_key: threadKey })
          .forUpdate()
          .first('payload');
        const parsed = existing?.payload ? parseCheckpointPayload(existing.payload) : null;
        const actualVersion = parsed?.version ?? 0;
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
    const payloadJson = JSON.stringify(checkpoint);

    await db.raw(
      `INSERT INTO ?? (namespace_key, thread_key, thread_id, updated_at, payload)
       VALUES (?, ?, ?, ?, ?::jsonb)
       ON CONFLICT (namespace_key, thread_key) DO UPDATE SET
         thread_id = EXCLUDED.thread_id,
         updated_at = EXCLUDED.updated_at,
         payload = EXCLUDED.payload`,
      [
        memoryTable,
        this.namespaceKey,
        threadKey,
        threadId,
        updatedAt,
        payloadJson,
      ],
    );
  }

  async load(threadId: string): Promise<ThreadCheckpoint | null> {
    const cleanId = typeof threadId === 'string' ? threadId.trim() : '';
    if (!cleanId) return null;
    const row = await this.database<PgMemoryRow>(memoryTable)
      .where('namespace_key', this.namespaceKey)
      .where('thread_key', sha256(cleanId))
      .first('payload');
    return row ? parseCheckpointPayload(row.payload) : null;
  }

  async list(query: MemoryListQuery): Promise<ThreadCheckpoint[]> {
    const offset = Math.max(0, Math.floor(query.offset || 0));
    const limit = Math.max(0, Math.floor(query.limit || 0));
    if (limit === 0) return [];

    const rows = await this.database<PgMemoryRow>(memoryTable)
      .where('namespace_key', this.namespaceKey)
      .orderBy('updated_at', 'desc')
      .select('payload');

    const matched: ThreadCheckpoint[] = [];
    for (const row of rows) {
      if (!row?.payload) continue;
      try {
        const checkpoint = parseCheckpointPayload(row.payload);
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
    await this.database<PgMemoryRow>(memoryTable)
      .where('namespace_key', this.namespaceKey)
      .where('thread_key', sha256(cleanId))
      .del();
  }

  /**
   * 跨实例同线程串行化：
   * 支持 `lease`（短事务租约表，零连接占用）、`session_advisory`（独立非事务会话锁）、
   * `optimistic`（无锁版本校验）与 `advisory`（事务级咨询锁）。
   */
  async runTurn<T>(threadId: string, task: () => Promise<T>): Promise<T> {
    if (this.lockStrategy === 'optimistic') {
      return task();
    }

    if (this.lockStrategy === 'lease') {
      const lockKey = `flico_pg_mem_${sha256(`${this.namespaceKey}:${threadId}`).slice(0, 48)}`;
      return runWithDbLeaseLock(this.lockDatabase, 'postgres', lockKey, task, {
        leaseTtlMs: this.lockTtlMs,
        lockTimeoutMs: this.lockTimeoutMs,
        pollIntervalMs: this.pollIntervalMs,
      });
    }

    const [key1, key2] = computePgAdvisoryLockKeys(this.namespaceKey, threadId);
    const deadline = Date.now() + this.lockTimeoutMs;

    if (this.lockStrategy === 'session_advisory') {
      const pinned = await withPinnedDbConnection(
        this.lockDatabase,
        async (connection) => {
          let acquired = false;
          while (Date.now() <= deadline) {
            const res = await this.lockDatabase
              .raw('SELECT pg_try_advisory_lock(?, ?) AS acquired', [key1, key2])
              .connection(connection);
            if (extractPgAcquiredFlag(res)) {
              acquired = true;
              break;
            }
            await sleep(this.pollIntervalMs);
          }
          if (!acquired) {
            throw new Error(`Timed out waiting for PostgreSQL thread lock "${threadId}"`);
          }
          return task();
        },
        async (connection) => {
          await this.lockDatabase
            .raw('SELECT pg_advisory_unlock(?, ?)', [key1, key2])
            .connection(connection);
        },
      );
      if (pinned !== undefined) {
        return pinned;
      }
    }

    return this.lockDatabase.transaction(async (trx) => {
      let acquired = false;
      while (Date.now() <= deadline) {
        const res = await trx.raw('SELECT pg_try_advisory_xact_lock(?, ?) AS acquired', [key1, key2]);
        if (extractPgAcquiredFlag(res)) {
          acquired = true;
          break;
        }
        await sleep(this.pollIntervalMs);
      }
      if (!acquired) {
        throw new Error(`Timed out waiting for PostgreSQL thread lock "${threadId}"`);
      }
      return task();
    });
  }
}
