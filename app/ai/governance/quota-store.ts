import { createHash } from 'node:crypto';
import type { ConfigService } from '../../config/config.service';
import type { RedisLikeClient } from '../store/reference/redis-store';
import { resolveQuotaConfig } from './load-quota-config';
import type { QuotaDailyUsage, QuotaStore, QuotaWindowResult } from './quota.interface';

const DAILY_TTL_SECONDS = 48 * 3600;

function roundCost(value: number): number {
  return Number(value.toFixed(6));
}

function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

/**
 * 进程内限流与配额计数存储实现 (InMemoryQuotaStore)
 */
export class InMemoryQuotaStore implements QuotaStore {
  private readonly windows = new Map<string, number[]>();
  private readonly daily = new Map<string, { usage: QuotaDailyUsage; day: string }>();
  private ops = 0;

  async incrementWindow(bucketKey: string, windowMs: number, now = Date.now()): Promise<QuotaWindowResult> {
    const key = `${bucketKey}:${windowMs}`;
    const cutoff = now - windowMs;
    const existing = this.windows.get(key) ?? [];
    const active = existing.filter(ts => ts > cutoff);
    active.push(now);
    this.windows.set(key, active);

    if (++this.ops % 256 === 0) {
      this.prune(now);
    }

    const oldest = active[0] ?? now;
    return {
      count: active.length,
      retryAfterMs: Math.max(1, oldest + windowMs - now),
    };
  }

  async getDailyUsage(bucketKey: string, day: string): Promise<QuotaDailyUsage> {
    const entry = this.daily.get(`${bucketKey}:${day}`);
    if (!entry) {
      return { tokens: 0, cost: 0, requests: 0 };
    }
    return { ...entry.usage };
  }

  async addDailyUsage(
    bucketKey: string,
    day: string,
    delta: Partial<QuotaDailyUsage>,
  ): Promise<QuotaDailyUsage> {
    const key = `${bucketKey}:${day}`;
    const current = this.daily.get(key)?.usage ?? { tokens: 0, cost: 0, requests: 0 };
    const next: QuotaDailyUsage = {
      tokens: Math.max(0, current.tokens + Math.floor(delta.tokens ?? 0)),
      cost: roundCost(Math.max(0, current.cost + (delta.cost ?? 0))),
      requests: Math.max(0, current.requests + Math.floor(delta.requests ?? 0)),
    };
    this.daily.set(key, { usage: next, day });

    if (++this.ops % 256 === 0) {
      this.prune(Date.now());
    }
    return { ...next };
  }

  private prune(now: number): void {
    for (const [k, timestamps] of this.windows.entries()) {
      const windowMs = Number(k.slice(k.lastIndexOf(':') + 1)) || 60_000;
      const active = timestamps.filter(ts => ts > now - windowMs);
      if (active.length === 0) {
        this.windows.delete(k);
      } else if (active.length !== timestamps.length) {
        this.windows.set(k, active);
      }
    }
    const cutoffDay = new Date(now - 2 * 86_400_000).toISOString().slice(0, 10);
    for (const [k, v] of this.daily.entries()) {
      if (v.day < cutoffDay) {
        this.daily.delete(k);
      }
    }
  }
}

/**
 * 基于 RedisLikeClient 的多副本分布式限流与配额存储实现 (RedisQuotaStore)
 */
export class RedisQuotaStore implements QuotaStore {
  private readonly keyPrefix: string;

  constructor(
    private readonly client: RedisLikeClient,
    options: { prefix?: string } = {},
  ) {
    const base = options.prefix ?? 'flico';
    this.keyPrefix = `${base}:quota`;
  }

  async incrementWindow(bucketKey: string, windowMs: number, now = Date.now()): Promise<QuotaWindowResult> {
    const slot = Math.floor(now / windowMs);
    const expiresAt = (slot + 1) * windowMs;
    const ttlSeconds = Math.max(2, Math.ceil(windowMs / 1000) + 1);
    const key = `${this.keyPrefix}:win:${windowMs}:${slot}:${sha256(bucketKey)}`;

    let count: number;
    if (typeof this.client.incr === 'function') {
      count = Number(await this.client.incr(key));
      if (count === 1 && typeof this.client.expire === 'function') {
        await this.client.expire(key, ttlSeconds);
      }
    } else {
      const prev = Number(await this.client.get(key) ?? 0) || 0;
      count = prev + 1;
      await this.client.set(key, String(count), 'PX', ttlSeconds * 1000);
    }

    return {
      count,
      retryAfterMs: Math.max(1, expiresAt - now),
    };
  }

  async getDailyUsage(bucketKey: string, day: string): Promise<QuotaDailyUsage> {
    const base = this.dailyBaseKey(bucketKey, day);
    const [tokensRaw, costRaw, reqRaw] = await Promise.all([
      this.client.get(`${base}:tokens`),
      this.client.get(`${base}:cost`),
      this.client.get(`${base}:requests`),
    ]);
    return {
      tokens: Number(tokensRaw ?? 0) || 0,
      cost: roundCost(Number(costRaw ?? 0) || 0),
      requests: Number(reqRaw ?? 0) || 0,
    };
  }

  async addDailyUsage(
    bucketKey: string,
    day: string,
    delta: Partial<QuotaDailyUsage>,
  ): Promise<QuotaDailyUsage> {
    const base = this.dailyBaseKey(bucketKey, day);
    const addTokens = Math.floor(delta.tokens ?? 0);
    const addCost = delta.cost ?? 0;
    const addRequests = Math.floor(delta.requests ?? 0);

    if (addTokens > 0) {
      await this.incrInt(`${base}:tokens`, addTokens);
    }
    if (addCost > 0) {
      await this.incrFloat(`${base}:cost`, addCost);
    }
    if (addRequests > 0) {
      await this.incrInt(`${base}:requests`, addRequests);
    }
    return this.getDailyUsage(bucketKey, day);
  }

  private dailyBaseKey(bucketKey: string, day: string): string {
    return `${this.keyPrefix}:day:${day}:${sha256(bucketKey)}`;
  }

  private async incrInt(key: string, amount: number): Promise<void> {
    if (typeof this.client.incrby === 'function') {
      const next = Number(await this.client.incrby(key, amount));
      if (next === amount && typeof this.client.expire === 'function') {
        await this.client.expire(key, DAILY_TTL_SECONDS);
      }
      return;
    }
    const prev = Number(await this.client.get(key) ?? 0) || 0;
    await this.client.set(key, String(prev + amount), 'PX', DAILY_TTL_SECONDS * 1000);
  }

  private async incrFloat(key: string, amount: number): Promise<void> {
    if (typeof this.client.incrbyfloat === 'function') {
      await this.client.incrbyfloat(key, amount);
      if (typeof this.client.expire === 'function') {
        await this.client.expire(key, DAILY_TTL_SECONDS);
      }
      return;
    }
    const prev = Number(await this.client.get(key) ?? 0) || 0;
    await this.client.set(key, String(roundCost(prev + amount)), 'PX', DAILY_TTL_SECONDS * 1000);
  }
}

export function resolveQuotaStore(config: ConfigService): QuotaStore {
  const cfg = resolveQuotaConfig(config);
  if (cfg.store.driver === 'redis') {
    if (!cfg.store.client) {
      throw new Error('RedisQuotaStore requires ai.quota.store.client');
    }
    return new RedisQuotaStore(cfg.store.client, { prefix: cfg.store.prefix });
  }
  return new InMemoryQuotaStore();
}
