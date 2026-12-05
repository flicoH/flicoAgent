import { createHash, randomUUID } from 'node:crypto';
import type { TraceRun } from '../../contracts';
import type {
  MemoryListQuery,
  MemoryStore,
  ThreadCheckpoint,
  TraceListQuery,
  TraceStore,
} from '../store.interface';

/**
 * 与 ioredis / node-redis 兼容的最小 Redis 客户端契约，避免框架强绑定特定 Redis 客户端版本。
 */
export interface RedisLikeClient {
  get(key: string): Promise<string | null>;
  set(key: string, value: string, ...args: unknown[]): Promise<unknown>;
  del(...keys: string[]): Promise<unknown>;
  incr?(key: string): Promise<number>;
  incrby?(key: string, increment: number): Promise<number>;
  incrbyfloat?(key: string, increment: number | string): Promise<string | number>;
  eval?(script: string, numKeys: number, ...args: string[]): Promise<unknown>;
  zadd?(key: string, score: number, member: string): Promise<unknown>;
  zrevrange?(key: string, start: number, stop: number): Promise<string[]>;
  zrange?(key: string, start: number, stop: number): Promise<string[]>;
  zrangebyscore?(
    key: string,
    min: number | string,
    max: number | string,
    ...args: (string | number)[]
  ): Promise<string[]>;
  zrem?(key: string, ...members: string[]): Promise<unknown>;
  zcard?(key: string): Promise<number>;
  mget?(...keys: string[]): Promise<(string | null)[]>;
  expire?(key: string, seconds: number): Promise<unknown>;
  pexpire?(key: string, milliseconds: number): Promise<unknown>;
}

export interface RedisStoreCommonOptions {
  namespace?: string;
  prefix?: string;
  ttlMs?: number;
}

const RELEASE_LOCK_LUA = `
if redis.call("get", KEYS[1]) == ARGV[1] then
  return redis.call("del", KEYS[1])
else
  return 0
end
`;

const RENEW_LOCK_LUA = `
if redis.call("get", KEYS[1]) == ARGV[1] then
  return redis.call("pexpire", KEYS[1], ARGV[2])
else
  return 0
end
`;

function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

function scopeKey(scope?: string): string {
  return sha256(scope === undefined ? '__global__' : `scope:${scope}`);
}

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

export class RedisTraceStore implements TraceStore {
  private readonly keyPrefix: string;
  private readonly ttlMs?: number;
  private readonly lockTtlMs: number;
  private readonly lockTimeoutMs: number;
  private readonly lockRenewIntervalMs: number;

  constructor(
    private readonly client: RedisLikeClient,
    options: RedisStoreCommonOptions & {
      lockTtlMs?: number;
      lockTimeoutMs?: number;
      lockRenewIntervalMs?: number;
    } = {},
  ) {
    const base = options.prefix ?? 'flico';
    const ns = options.namespace ?? 'default';
    this.keyPrefix = `${base}:trace:${ns}`;
    this.ttlMs = typeof options.ttlMs === 'number' && options.ttlMs > 0 ? Math.floor(options.ttlMs) : undefined;
    this.lockTtlMs = Math.max(50, Math.floor(options.lockTtlMs ?? 30_000));
    this.lockTimeoutMs = Math.max(100, Math.floor(options.lockTimeoutMs ?? 15_000));
    const defaultRenew = Math.max(20, Math.floor(this.lockTtlMs / 3));
    const configuredRenew = typeof options.lockRenewIntervalMs === 'number' && options.lockRenewIntervalMs > 0
      ? Math.floor(options.lockRenewIntervalMs)
      : defaultRenew;
    this.lockRenewIntervalMs = Math.min(configuredRenew, Math.max(20, Math.floor(this.lockTtlMs / 2)));
  }

  async save(run: TraceRun): Promise<void> {
    const recordKey = `${this.keyPrefix}:run:${run.runId}`;
    const payload = JSON.stringify(run);
    if (this.ttlMs) {
      await this.client.set(recordKey, payload, 'PX', this.ttlMs);
    } else {
      await this.client.set(recordKey, payload);
    }

    if (typeof this.client.zadd === 'function') {
      const idxKey = `${this.keyPrefix}:idx:${scopeKey(run.scope)}`;
      const score = Date.parse(run.createdAt) || Date.now();
      await this.client.zadd(idxKey, score, run.runId);
      if (this.ttlMs && typeof this.client.expire === 'function') {
        await this.client.expire(idxKey, Math.max(1, Math.ceil(this.ttlMs / 1000)));
      }
    }
  }

  async load(runId: string): Promise<TraceRun | null> {
    const cleanId = this.normalizeRunId(runId);
    if (!cleanId) return null;
    const raw = await this.client.get(`${this.keyPrefix}:run:${cleanId}`);
    return raw ? (JSON.parse(raw) as TraceRun) : null;
  }

  async withRunLock<T>(runId: string, task: () => Promise<T>): Promise<T> {
    const cleanId = this.normalizeRunId(runId);
    if (!cleanId) {
      throw new Error('Invalid trace runId');
    }
    const lockKey = `${this.keyPrefix}:lock:${sha256(cleanId)}`;
    const token = randomUUID();
    const deadline = Date.now() + this.lockTimeoutMs;

    let acquired = false;
    while (Date.now() <= deadline) {
      const res = await this.client.set(lockKey, token, 'PX', this.lockTtlMs, 'NX');
      if (res === 'OK' || res === true) {
        acquired = true;
        break;
      }
      await sleep(10);
    }
    if (!acquired) {
      throw new Error(`Timed out waiting for Redis trace lock "${cleanId}"`);
    }

    let stopped = false;
    let inFlightRenew: Promise<void> | undefined;
    const renewLock = async (): Promise<void> => {
      if (stopped) return;
      try {
        if (typeof this.client.eval === 'function') {
          await this.client.eval(RENEW_LOCK_LUA, 1, lockKey, token, String(this.lockTtlMs));
        } else {
          const current = await this.client.get(lockKey);
          if (current !== token) {
            return;
          }
          if (typeof this.client.pexpire === 'function') {
            await this.client.pexpire(lockKey, this.lockTtlMs);
          } else {
            await this.client.set(lockKey, token, 'PX', this.lockTtlMs, 'XX');
          }
        }
      } catch {
        // 单次续租网络抖动不主动中断，下个周期继续尝试续期
      }
    };

    const renewTimer = setInterval(() => {
      if (stopped || inFlightRenew) return;
      inFlightRenew = renewLock().finally(() => {
        inFlightRenew = undefined;
      });
    }, this.lockRenewIntervalMs);
    renewTimer.unref?.();

    try {
      return await task();
    } finally {
      stopped = true;
      clearInterval(renewTimer);
      if (inFlightRenew) {
        await inFlightRenew.catch(() => undefined);
      }
      if (typeof this.client.eval === 'function') {
        await this.client.eval(RELEASE_LOCK_LUA, 1, lockKey, token).catch(() => undefined);
      } else {
        const current = await this.client.get(lockKey).catch(() => null);
        if (current === token) {
          await this.client.del(lockKey).catch(() => undefined);
        }
      }
    }
  }

  async update(
    runId: string,
    updater: (run: TraceRun) => TraceRun | void | Promise<TraceRun | void>,
  ): Promise<TraceRun | null> {
    return this.withRunLock(runId, async () => {
      const run = await this.load(runId);
      if (!run) {
        return null;
      }
      const next = (await updater(run)) ?? run;
      await this.save(next);
      return next;
    });
  }

  async list(query: TraceListQuery): Promise<TraceRun[]> {
    if (typeof this.client.zrevrange !== 'function') {
      throw new Error('RedisLikeClient must implement zrevrange to list traces');
    }
    const offset = Math.max(0, Math.floor(query.offset || 0));
    const limit = Math.max(0, Math.floor(query.limit || 0));
    if (limit === 0) return [];
    if (query.agents && query.agents.length === 0) return [];

    const idxKey = `${this.keyPrefix}:idx:${scopeKey(query.scope)}`;
    const scanLimit = query.agents ? Math.max(200, (offset + limit) * 5) : offset + limit;
    const ids = await this.client.zrevrange(idxKey, 0, scanLimit - 1);

    const matched: TraceRun[] = [];
    for (const id of ids) {
      const run = await this.load(id);
      if (!run) continue;
      if (run.scope !== query.scope) continue;
      if (query.agents && !query.agents.includes(run.agent)) continue;
      matched.push(run);
      if (matched.length >= offset + limit) break;
    }
    return matched.slice(offset, offset + limit);
  }

  private normalizeRunId(runId: string): string {
    return typeof runId === 'string' ? decodeURIComponent(runId).replace(/^\{|\}$/g, '').trim() : '';
  }
}

export class RedisMemoryStore implements MemoryStore {
  private readonly keyPrefix: string;
  private readonly ttlMs?: number;
  private readonly lockTtlMs: number;
  private readonly lockTimeoutMs: number;
  private readonly lockRenewIntervalMs: number;

  constructor(
    private readonly client: RedisLikeClient,
    options: RedisStoreCommonOptions & {
      lockTtlMs?: number;
      lockTimeoutMs?: number;
      lockRenewIntervalMs?: number;
    } = {},
  ) {
    const base = options.prefix ?? 'flico';
    const ns = options.namespace ?? 'default';
    this.keyPrefix = `${base}:memory:${ns}`;
    this.ttlMs = typeof options.ttlMs === 'number' && options.ttlMs > 0 ? Math.floor(options.ttlMs) : undefined;
    this.lockTtlMs = Math.max(50, Math.floor(options.lockTtlMs ?? 60_000));
    this.lockTimeoutMs = Math.max(100, Math.floor(options.lockTimeoutMs ?? 30_000));
    const defaultRenew = Math.max(20, Math.floor(this.lockTtlMs / 3));
    const configuredRenew = typeof options.lockRenewIntervalMs === 'number' && options.lockRenewIntervalMs > 0
      ? Math.floor(options.lockRenewIntervalMs)
      : defaultRenew;
    this.lockRenewIntervalMs = Math.min(configuredRenew, Math.max(20, Math.floor(this.lockTtlMs / 2)));
  }

  async save(checkpoint: ThreadCheckpoint): Promise<void> {
    if (!checkpoint || typeof checkpoint.threadId !== 'string' || !checkpoint.threadId.trim()) {
      throw new Error('ThreadCheckpoint must have a valid string threadId');
    }
    const cleanId = checkpoint.threadId.trim();
    const key = this.threadKey(cleanId);
    const payload = JSON.stringify(checkpoint);
    if (this.ttlMs) {
      await this.client.set(key, payload, 'PX', this.ttlMs);
    } else {
      await this.client.set(key, payload);
    }

    if (typeof this.client.zadd === 'function') {
      const idxKey = this.indexKey(checkpoint.scope);
      const score = checkpoint.updatedAt || Date.now();
      await this.client.zadd(idxKey, score, cleanId);
      if (this.ttlMs && typeof this.client.expire === 'function') {
        await this.client.expire(idxKey, Math.max(1, Math.ceil(this.ttlMs / 1000)));
      }
    }
  }

  async load(threadId: string): Promise<ThreadCheckpoint | null> {
    if (!threadId || typeof threadId !== 'string') return null;
    const raw = await this.client.get(this.threadKey(threadId));
    return raw ? (JSON.parse(raw) as ThreadCheckpoint) : null;
  }

  async list(query: MemoryListQuery): Promise<ThreadCheckpoint[]> {
    if (typeof this.client.zrevrange !== 'function') {
      throw new Error('RedisLikeClient must implement zrevrange to list threads');
    }
    const offset = Math.max(0, Math.floor(query.offset || 0));
    const limit = Math.max(0, Math.floor(query.limit || 0));
    if (limit === 0) return [];

    const idxKey = this.indexKey(query.scope);
    const targetCount = offset + limit;
    const batchSize = Math.max(200, targetCount * 3);
    const matched: ThreadCheckpoint[] = [];
    const staleIds: string[] = [];

    let cursor = 0;
    while (matched.length < targetCount) {
      const ids = await this.client.zrevrange(idxKey, cursor, cursor + batchSize - 1);
      if (!ids.length) break;
      for (const id of ids) {
        const checkpoint = await this.load(id);
        if (!checkpoint) {
          staleIds.push(id);
          continue;
        }
        if (checkpoint.scope !== query.scope) continue;
        if (query.agent !== undefined && checkpoint.agent !== query.agent) continue;
        if (query.agents && checkpoint.agent && !query.agents.includes(checkpoint.agent)) continue;
        if (query.agents && Array.isArray(checkpoint.agents) && checkpoint.agents.some(name => !query.agents!.includes(name))) continue;
        matched.push(checkpoint);
        if (matched.length >= targetCount) break;
      }
      if (ids.length < batchSize) break;
      cursor += ids.length;
    }

    if (staleIds.length && typeof this.client.zrem === 'function') {
      await this.client.zrem(idxKey, ...staleIds).catch(() => undefined);
    }
    return matched.slice(offset, offset + limit);
  }

  async delete(threadId: string): Promise<void> {
    if (!threadId || typeof threadId !== 'string') return;
    const cleanId = threadId.trim();
    if (typeof this.client.zrem === 'function') {
      const existing = await this.load(cleanId).catch(() => null);
      if (existing) {
        await this.client.zrem(this.indexKey(existing.scope), cleanId).catch(() => undefined);
      }
    }
    await this.client.del(this.threadKey(cleanId));
  }

  async runTurn<T>(threadId: string, task: () => Promise<T>): Promise<T> {
    const lockKey = `${this.keyPrefix}:lock:${sha256(threadId.trim())}`;
    const token = randomUUID();
    const deadline = Date.now() + this.lockTimeoutMs;

    let acquired = false;
    while (Date.now() <= deadline) {
      const res = await this.client.set(lockKey, token, 'PX', this.lockTtlMs, 'NX');
      if (res === 'OK' || res === true) {
        acquired = true;
        break;
      }
      await sleep(15);
    }
    if (!acquired) {
      throw new Error(`Timed out waiting for Redis thread lock "${threadId}"`);
    }

    let stopped = false;
    let inFlightRenew: Promise<void> | undefined;
    const renewLock = async (): Promise<void> => {
      if (stopped) return;
      try {
        if (typeof this.client.eval === 'function') {
          await this.client.eval(RENEW_LOCK_LUA, 1, lockKey, token, String(this.lockTtlMs));
        } else {
          const current = await this.client.get(lockKey);
          if (current !== token) {
            return;
          }
          if (typeof this.client.pexpire === 'function') {
            await this.client.pexpire(lockKey, this.lockTtlMs);
          } else {
            await this.client.set(lockKey, token, 'PX', this.lockTtlMs, 'XX');
          }
        }
      } catch {
        // 单次续租网络抖动不主动中断任务，下个周期继续尝试续期
      }
    };

    const renewTimer = setInterval(() => {
      if (stopped || inFlightRenew) return;
      inFlightRenew = renewLock().finally(() => {
        inFlightRenew = undefined;
      });
    }, this.lockRenewIntervalMs);
    renewTimer.unref?.();

    try {
      return await task();
    } finally {
      stopped = true;
      clearInterval(renewTimer);
      if (inFlightRenew) {
        await inFlightRenew.catch(() => undefined);
      }
      if (typeof this.client.eval === 'function') {
        await this.client.eval(RELEASE_LOCK_LUA, 1, lockKey, token).catch(() => undefined);
      } else {
        const current = await this.client.get(lockKey).catch(() => null);
        if (current === token) {
          await this.client.del(lockKey).catch(() => undefined);
        }
      }
    }
  }

  private threadKey(threadId: string): string {
    return `${this.keyPrefix}:thread:${sha256(threadId.trim())}`;
  }

  private indexKey(scope?: string): string {
    return `${this.keyPrefix}:idx:${scopeKey(scope)}`;
  }
}
