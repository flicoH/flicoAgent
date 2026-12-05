import { randomUUID } from 'node:crypto';
import knex, { type default as Knex } from 'knex';

export type DbLockStrategy = 'advisory' | 'session_advisory' | 'lease' | 'optimistic';

export interface DbLockPoolOptions {
  min?: number;
  max?: number;
  acquireTimeoutMillis?: number;
}

export class OptimisticLockError extends Error {
  readonly code = 'OPTIMISTIC_LOCK_CONFLICT';
  readonly status = 409;

  constructor(
    message: string,
    readonly expectedVersion?: number,
    readonly actualVersion?: number,
  ) {
    super(message);
    this.name = 'OptimisticLockError';
  }
}

export interface KnexConnectionPoolClient {
  acquireConnection?: () => Promise<unknown>;
  releaseConnection?: (connection: unknown) => Promise<void> | void;
  destroyRawConnection?: (connection: unknown) => Promise<void> | void;
}

const LOCKS_TABLE = 'flico_ai_locks';

interface LockRow {
  lock_key: string;
  owner_token: string;
  lease_expires_at_ms: number;
  fencing_token: number;
}

const ensuredLeaseTables = new WeakSet<object>();

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function isDuplicateKeyError(error: unknown): boolean {
  const err = error as { code?: string; errno?: number } | undefined;
  return err?.code === 'ER_DUP_ENTRY'
    || err?.errno === 1062
    || err?.code === '23505'
    || err?.code === 'SQLITE_CONSTRAINT';
}

/**
 * 基于基础 DB 配置创建专门用于分布式会话锁的隔离连接池，
 * 避免长任务持锁阻塞业务查询/写入连接池。
 */
export function createDedicatedLockKnex(
  baseConfig: Knex.Config,
  lockPool?: DbLockPoolOptions | boolean,
): Knex {
  const basePool = (baseConfig.pool ?? {}) as Record<string, unknown>;
  const poolOpts = typeof lockPool === 'object' && lockPool !== null ? lockPool : {};
  const max = typeof poolOpts.max === 'number' && poolOpts.max >= 1 ? Math.floor(poolOpts.max) : 4;
  const min = typeof poolOpts.min === 'number' && poolOpts.min >= 0 ? Math.min(max, Math.floor(poolOpts.min)) : 0;
  const acquireTimeoutMillis = typeof poolOpts.acquireTimeoutMillis === 'number' && poolOpts.acquireTimeoutMillis >= 100
    ? Math.floor(poolOpts.acquireTimeoutMillis)
    : (typeof basePool.acquireTimeoutMillis === 'number' ? basePool.acquireTimeoutMillis : 15_000);

  return knex({
    ...baseConfig,
    pool: {
      ...basePool,
      min,
      max,
      acquireTimeoutMillis,
    },
  });
}

/**
 * 仅在独立连接上执行非事务会话命令（用于 MySQL GET_LOCK 或 PostgreSQL session advisory lock），
 * 避免在持锁期间长时间占着未提交事务。
 */
export async function withPinnedDbConnection<T>(
  database: Knex,
  task: (connection: unknown) => Promise<T>,
  cleanup?: (connection: unknown) => Promise<void>,
): Promise<T | undefined> {
  const client = (database as unknown as { client?: KnexConnectionPoolClient }).client;
  if (typeof client?.acquireConnection !== 'function' || typeof client?.releaseConnection !== 'function') {
    return undefined;
  }
  const connection = await client.acquireConnection();
  let dispose = false;
  try {
    return await task(connection);
  } finally {
    if (cleanup) {
      try {
        await cleanup(connection);
      } catch (releaseErr) {
        dispose = true;
        if (connection && typeof connection === 'object') {
          (connection as { __knex__disposed?: unknown }).__knex__disposed = releaseErr;
        }
      }
    }
    if (dispose && typeof client.destroyRawConnection === 'function') {
      await Promise.resolve(client.destroyRawConnection(connection)).catch(() => undefined);
    }
    await Promise.resolve(client.releaseConnection(connection)).catch(() => undefined);
  }
}

async function ensureLeaseTable(database: Knex, dialect: 'mysql' | 'postgres'): Promise<void> {
  if (ensuredLeaseTables.has(database as unknown as object)) {
    return;
  }
  const ddl = dialect === 'postgres'
    ? `CREATE TABLE IF NOT EXISTS ${LOCKS_TABLE} (
         lock_key VARCHAR(128) PRIMARY KEY,
         owner_token VARCHAR(128) NOT NULL,
         lease_expires_at_ms BIGINT NOT NULL,
         fencing_token BIGINT NOT NULL DEFAULT 1
       )`
    : `CREATE TABLE IF NOT EXISTS ${LOCKS_TABLE} (
         lock_key VARCHAR(128) NOT NULL PRIMARY KEY,
         owner_token VARCHAR(128) NOT NULL,
         lease_expires_at_ms BIGINT NOT NULL,
         fencing_token BIGINT NOT NULL DEFAULT 1
       )`;
  await database.raw(ddl);
  ensuredLeaseTables.add(database as unknown as object);
}

/**
 * 基于数据库租约表的短事务分布式锁：
 * 1. 抢锁、续租、释放均在 1~2ms 短事务内完成并立即归还连接；
 * 2. 业务回调 `task()` 执行期间不占用任何数据库连接与长事务，彻底杜绝连接池耗尽；
 * 3. 节点崩溃时租约自动过期，存活节点可凭单调递增 fencingToken 安全接管。
 */
export async function runWithDbLeaseLock<T>(
  database: Knex,
  dialect: 'mysql' | 'postgres',
  lockKey: string,
  task: () => Promise<T>,
  options: {
    leaseTtlMs?: number;
    lockTimeoutMs?: number;
    pollIntervalMs?: number;
  } = {},
): Promise<T> {
  await ensureLeaseTable(database, dialect);
  const leaseTtlMs = Math.max(150, Math.floor(options.leaseTtlMs ?? 15_000));
  const lockTimeoutMs = Math.max(50, Math.floor(options.lockTimeoutMs ?? 30_000));
  const pollIntervalMs = Math.max(5, Math.floor(options.pollIntervalMs ?? 15));
  const ownerToken = randomUUID();
  const deadline = Date.now() + lockTimeoutMs;

  let acquired = false;
  while (Date.now() <= deadline) {
    const now = Date.now();
    const leaseExpiresAtMs = now + leaseTtlMs;
    try {
      const won = await database.transaction(async (trx) => {
        const existing = await trx<LockRow>(LOCKS_TABLE)
          .where('lock_key', lockKey)
          .forUpdate()
          .first('lock_key', 'owner_token', 'lease_expires_at_ms', 'fencing_token');

        if (!existing) {
          await trx<LockRow>(LOCKS_TABLE).insert({
            lock_key: lockKey,
            owner_token: ownerToken,
            lease_expires_at_ms: leaseExpiresAtMs,
            fencing_token: 1,
          });
          return true;
        }
        if (Number(existing.lease_expires_at_ms) <= now) {
          await trx<LockRow>(LOCKS_TABLE)
            .where({ lock_key: lockKey, owner_token: existing.owner_token })
            .update({
              owner_token: ownerToken,
              lease_expires_at_ms: leaseExpiresAtMs,
              fencing_token: Number(existing.fencing_token || 0) + 1,
            });
          return true;
        }
        return false;
      });
      if (won) {
        acquired = true;
        break;
      }
    } catch (error) {
      if (!isDuplicateKeyError(error)) {
        throw error;
      }
    }
    if (Date.now() < deadline) {
      await sleep(Math.min(pollIntervalMs, Math.max(1, deadline - Date.now())));
    }
  }

  if (!acquired) {
    throw new Error(`Timed out waiting for DB lease lock "${lockKey}"`);
  }

  let stopped = false;
  let renewing: Promise<void> | undefined;
  const renewIntervalMs = Math.max(40, Math.floor(leaseTtlMs / 3));
  const renewTimer = setInterval(() => {
    if (stopped || renewing) return;
    renewing = (async () => {
      try {
        await database<LockRow>(LOCKS_TABLE)
          .where({ lock_key: lockKey, owner_token: ownerToken })
          .update({ lease_expires_at_ms: Date.now() + leaseTtlMs });
      } catch {
        // 忽略单次心跳抖动，下周期重试
      }
    })().finally(() => {
      renewing = undefined;
    });
  }, renewIntervalMs);
  renewTimer.unref?.();

  try {
    return await task();
  } finally {
    stopped = true;
    clearInterval(renewTimer);
    if (renewing) {
      await renewing.catch(() => undefined);
    }
    await database<LockRow>(LOCKS_TABLE)
      .where({ lock_key: lockKey, owner_token: ownerToken })
      .del()
      .catch(() => undefined);
  }
}
