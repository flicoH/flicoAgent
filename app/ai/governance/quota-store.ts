import { createHash, randomUUID } from 'node:crypto';
import type { ConfigService } from '../../config/config.service';
import type { RedisLikeClient } from '../store/reference/redis-store';
import { DEFAULT_RESERVATION_TTL_MS, resolveQuotaConfig } from './load-quota-config';
import type { QuotaDailyUsage, QuotaReserveDecision, QuotaStore, QuotaWindowResult } from './quota.interface';

const DAILY_TTL_SECONDS = 48 * 3600;

const SETTLE_QUOTA_LUA = `-- flico:quota-settle
local function number(key) return tonumber(redis.call('get', key) or '0') or 0 end
local tokens, cost, requests = number(KEYS[2]), number(KEYS[3]), number(KEYS[4])
local rt, rc = number(KEYS[5]), number(KEYS[6])
local id = ARGV[1]
if id ~= '' and redis.call('get', KEYS[7]) == '1' then
  return cjson.encode({tokens=tokens,cost=cost,requests=requests,reservedTokens=rt,reservedCost=rc})
end
local active = cjson.decode(redis.call('get', KEYS[1]) or '{}')
local releaseTokens, releaseCost = tonumber(ARGV[2]), tonumber(ARGV[3])
if id ~= '' then
  local record = active[id]
  releaseTokens, releaseCost = 0, 0
  if record then releaseTokens, releaseCost = record.tokens, record.cost; active[id] = nil end
end
tokens = tokens + tonumber(ARGV[4])
cost = math.floor((cost + tonumber(ARGV[5])) * 1000000 + 0.5) / 1000000
rt, rc = math.max(0, rt-releaseTokens), math.max(0, rc-releaseCost)
local activeJson = cjson.encode(active)
local result = cjson.encode({tokens=tokens,cost=cost,requests=requests,reservedTokens=rt,reservedCost=rc})
local values = {KEYS[1],activeJson,KEYS[2],tostring(tokens),KEYS[3],tostring(cost),KEYS[5],tostring(rt),KEYS[6],tostring(rc)}
if id ~= '' then table.insert(values,KEYS[7]); table.insert(values,'1') end
-- One atomic commit; all reads, validation and serialization precede the write.
redis.call('mset', unpack(values))
for _,i in ipairs({1,2,3,5,6}) do redis.call('pexpire',KEYS[i],ARGV[6]) end
if id ~= '' then redis.call('pexpire',KEYS[7],ARGV[6]) end
return result
`;

/** 仍占用预算的预留记录，expiresAt 用于回收进程退出等情况遗留的额度。 */
interface ActiveReservationRecord {
  tokens: number;
  cost: number;
  expiresAt: number;
}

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
  private readonly activeReservations = new Map<string, Map<string, ActiveReservationRecord>>();
  private readonly settledReservations = new Map<string, { day: string; settledAt: number }>();
  private ops = 0;

  /** 回收已过期预留，并同步减少对应的预留 Token 和费用。 */
  private reclaimExpired(key: string, now: number): void {
    const active = this.activeReservations.get(key);
    if (!active || active.size === 0) {
      return;
    }
    let expiredTokens = 0;
    let expiredCost = 0;
    for (const [resId, rec] of active.entries()) {
      if (rec.expiresAt <= now) {
        expiredTokens += rec.tokens;
        expiredCost = roundCost(expiredCost + rec.cost);
        active.delete(resId);
      }
    }
    if (active.size === 0) {
      this.activeReservations.delete(key);
    }
    if (expiredTokens > 0 || expiredCost > 0) {
      const entry = this.daily.get(key);
      if (entry) {
        entry.usage = {
          ...entry.usage,
          reservedTokens: Math.max(0, (entry.usage.reservedTokens ?? 0) - expiredTokens),
          reservedCost: roundCost(Math.max(0, (entry.usage.reservedCost ?? 0) - expiredCost)),
        };
      }
    }
  }

  /** 记录一次请求并返回窗口内次数与建议重试时间。 */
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

  /** 读取指定主体和日期的已用及预留额度。 */
  async getDailyUsage(bucketKey: string, day: string): Promise<QuotaDailyUsage> {
    const key = `${bucketKey}:${day}`;
    this.reclaimExpired(key, Date.now());
    const entry = this.daily.get(key);
    if (!entry) {
      return { tokens: 0, cost: 0, requests: 0, reservedTokens: 0, reservedCost: 0 };
    }
    return {
      tokens: entry.usage.tokens,
      cost: entry.usage.cost,
      requests: entry.usage.requests,
      reservedTokens: entry.usage.reservedTokens ?? 0,
      reservedCost: entry.usage.reservedCost ?? 0,
    };
  }

  /** 增量记账，区分实际用量与仍被预留占用的额度。 */
  async addDailyUsage(
    bucketKey: string,
    day: string,
    delta: Partial<QuotaDailyUsage>,
  ): Promise<QuotaDailyUsage> {
    const key = `${bucketKey}:${day}`;
    const current = this.daily.get(key)?.usage ?? { tokens: 0, cost: 0, requests: 0, reservedTokens: 0, reservedCost: 0 };
    const next: QuotaDailyUsage = {
      tokens: Math.max(0, current.tokens + Math.floor(delta.tokens ?? 0)),
      cost: roundCost(Math.max(0, current.cost + (delta.cost ?? 0))),
      requests: Math.max(0, current.requests + Math.floor(delta.requests ?? 0)),
      reservedTokens: Math.max(0, (current.reservedTokens ?? 0) + Math.floor(delta.reservedTokens ?? 0)),
      reservedCost: roundCost(Math.max(0, (current.reservedCost ?? 0) + (delta.reservedCost ?? 0))),
    };
    this.daily.set(key, { usage: next, day });

    if (++this.ops % 256 === 0) {
      this.prune(Date.now());
    }
    return { ...next };
  }

  /** 在日限额内尝试预留；有最小额度要求时不足就拒绝，避免启动无法完成最低调用的模型。 */
  async tryReserveDailyUsage(
    bucketKey: string,
    day: string,
    reserve: {
      tokens?: number;
      cost?: number;
      minTokens?: number;
      minCost?: number;
      reservationId?: string;
      ttlMs?: number;
    },
    limits: { dailyTokens?: number; dailyCost?: number },
    now = Date.now(),
  ): Promise<QuotaReserveDecision & { reserved?: { tokens: number; cost: number } }> {
    const key = `${bucketKey}:${day}`;
    this.reclaimExpired(key, now);
    const resId = reserve.reservationId;
    if (resId) {
      const existing = this.activeReservations.get(key)?.get(resId);
      if (existing) {
        const cur = this.daily.get(key)?.usage ?? { tokens: 0, cost: 0, requests: 0, reservedTokens: 0, reservedCost: 0 };
        return {
          allowed: true,
          current: { ...cur },
          reserved: { tokens: existing.tokens, cost: existing.cost },
        };
      }
    }
    const current = this.daily.get(key)?.usage ?? { tokens: 0, cost: 0, requests: 0, reservedTokens: 0, reservedCost: 0 };
    const currentReservedTokens = current.reservedTokens ?? 0;
    const currentReservedCost = current.reservedCost ?? 0;

    let grantTokens = Math.max(0, Math.floor(reserve.tokens ?? 0));
    const minTokens = Math.max(0, Math.floor(reserve.minTokens ?? 0));
    if (limits.dailyTokens !== undefined) {
      const remainingTokens = limits.dailyTokens - (current.tokens + currentReservedTokens);
      if (remainingTokens <= 0 || (minTokens > 0 && remainingTokens < minTokens)) {
        return {
          allowed: false,
          current: { ...current, tokens: current.tokens + currentReservedTokens },
          metric: 'dailyTokens',
        };
      }
      if (grantTokens > remainingTokens) {
        // 仅当调用方未要求高于剩余额度的最小必要 Token 时，按剩余上限夹紧预留，保证单请求可用且多请求不超发
        grantTokens = minTokens > 0 ? Math.max(minTokens, remainingTokens) : remainingTokens;
      }
      if (current.tokens + currentReservedTokens + grantTokens > limits.dailyTokens) {
        return {
          allowed: false,
          current: { ...current, tokens: current.tokens + currentReservedTokens },
          metric: 'dailyTokens',
        };
      }
    }

    let grantCost = roundCost(Math.max(0, reserve.cost ?? 0));
    const minCost = roundCost(Math.max(0, reserve.minCost ?? 0));
    if (limits.dailyCost !== undefined) {
      const remainingCost = roundCost(limits.dailyCost - (current.cost + currentReservedCost));
      if (remainingCost <= 0 || (minCost > 0 && remainingCost < minCost)) {
        return {
          allowed: false,
          current: { ...current, cost: roundCost(current.cost + currentReservedCost) },
          metric: 'dailyCost',
        };
      }
      if (grantCost > remainingCost) {
        grantCost = minCost > 0 ? Math.max(minCost, remainingCost) : remainingCost;
      }
      if (roundCost(current.cost + currentReservedCost + grantCost) > limits.dailyCost) {
        return {
          allowed: false,
          current: { ...current, cost: roundCost(current.cost + currentReservedCost) },
          metric: 'dailyCost',
        };
      }
    }

    const next: QuotaDailyUsage = {
      tokens: current.tokens,
      cost: current.cost,
      requests: current.requests,
      reservedTokens: currentReservedTokens + grantTokens,
      reservedCost: roundCost(currentReservedCost + grantCost),
    };
    this.daily.set(key, { usage: next, day });
    if (resId) {
      const ttlMs = typeof reserve.ttlMs === 'number' && reserve.ttlMs > 0
        ? Math.floor(reserve.ttlMs)
        : DEFAULT_RESERVATION_TTL_MS;
      let bucketMap = this.activeReservations.get(key);
      if (!bucketMap) {
        bucketMap = new Map();
        this.activeReservations.set(key, bucketMap);
      }
      bucketMap.set(resId, {
        tokens: grantTokens,
        cost: grantCost,
        expiresAt: now + ttlMs,
      });
    }
    return {
      allowed: true,
      current: { ...next },
      reserved: { tokens: grantTokens, cost: grantCost },
    };
  }

  /** 仅延长仍存在且未过期的预留，不额外占用预算。 */
  async renewDailyReservation(bucketKey: string, day: string, id: string, ttlMs: number, now = Date.now()): Promise<boolean> {
    const record = this.activeReservations.get(`${bucketKey}:${day}`)?.get(id);
    if (!record || record.expiresAt <= now) return false;
    record.expiresAt = now + ttlMs;
    return true;
  }

  /** 释放本次预留并记录实际用量；带 reservationId 的结算应支持幂等重试。 */
  async settleDailyUsage(
    bucketKey: string,
    day: string,
    reserved: { tokens?: number; cost?: number },
    actual: { tokens?: number; cost?: number },
    options?: { reservationId?: string; now?: number },
  ): Promise<QuotaDailyUsage> {
    const now = options?.now ?? Date.now();
    const key = `${bucketKey}:${day}`;
    this.reclaimExpired(key, now);
    const resId = options?.reservationId;
    if (resId) {
      const settledKey = `${key}:${resId}`;
      if (this.settledReservations.has(settledKey)) {
        return this.getDailyUsage(bucketKey, day);
      }
      const bucketMap = this.activeReservations.get(key);
      const activeRec = bucketMap?.get(resId);
      const releaseTokens = activeRec ? activeRec.tokens : 0;
      const releaseCost = activeRec ? activeRec.cost : 0;
      if (activeRec && bucketMap) {
        bucketMap.delete(resId);
        if (bucketMap.size === 0) {
          this.activeReservations.delete(key);
        }
      }
      const current = this.daily.get(key)?.usage ?? { tokens: 0, cost: 0, requests: 0, reservedTokens: 0, reservedCost: 0 };
      const next: QuotaDailyUsage = {
        tokens: Math.max(0, current.tokens + Math.max(0, Math.floor(actual.tokens ?? 0))),
        cost: roundCost(Math.max(0, current.cost + Math.max(0, actual.cost ?? 0))),
        requests: current.requests,
        reservedTokens: Math.max(0, (current.reservedTokens ?? 0) - releaseTokens),
        reservedCost: roundCost(Math.max(0, (current.reservedCost ?? 0) - releaseCost)),
      };
      this.daily.set(key, { usage: next, day });
      this.settledReservations.set(settledKey, { day, settledAt: now });
      return { ...next };
    }

    const current = this.daily.get(key)?.usage ?? { tokens: 0, cost: 0, requests: 0, reservedTokens: 0, reservedCost: 0 };
    const next: QuotaDailyUsage = {
      tokens: Math.max(0, current.tokens + Math.max(0, Math.floor(actual.tokens ?? 0))),
      cost: roundCost(Math.max(0, current.cost + Math.max(0, actual.cost ?? 0))),
      requests: current.requests,
      reservedTokens: Math.max(0, (current.reservedTokens ?? 0) - Math.max(0, Math.floor(reserved.tokens ?? 0))),
      reservedCost: roundCost(Math.max(0, (current.reservedCost ?? 0) - Math.max(0, reserved.cost ?? 0))),
    };
    this.daily.set(key, { usage: next, day });
    return { ...next };
  }

  /** 清理过期日期和闲置计数，限制进程内缓存增长。 */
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
        this.activeReservations.delete(k);
      }
    }
    for (const [k, v] of this.settledReservations.entries()) {
      if (v.day < cutoffDay) {
        this.settledReservations.delete(k);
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

  /** 记录一次请求并返回窗口内次数与建议重试时间。 */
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

  /** 读取指定主体和日期的已用及预留额度。 */
  async getDailyUsage(bucketKey: string, day: string): Promise<QuotaDailyUsage> {
    const base = this.dailyBaseKey(bucketKey, day);
    const activeRaw = await this.client.get(`${base}:reservations`);
    if (activeRaw) {
      try {
        const parsed = JSON.parse(activeRaw) as Record<string, ActiveReservationRecord>;
        const now = Date.now();
        if (Object.values(parsed).some(r => r && r.expiresAt <= now)) {
          await this.withBucketLock(base, () => this.reclaimExpiredLocked(base, now));
        }
      } catch {}
    }
    return this.readDailyUsageRaw(base);
  }

  /** 直接读取 Redis 计数，不执行过期预留回收，供已持锁流程使用。 */
  private async readDailyUsageRaw(base: string): Promise<QuotaDailyUsage> {
    const [tokensRaw, costRaw, reqRaw, resTokensRaw, resCostRaw] = await Promise.all([
      this.client.get(`${base}:tokens`),
      this.client.get(`${base}:cost`),
      this.client.get(`${base}:requests`),
      this.client.get(`${base}:reserved_tokens`),
      this.client.get(`${base}:reserved_cost`),
    ]);
    return {
      tokens: Number(tokensRaw ?? 0) || 0,
      cost: roundCost(Number(costRaw ?? 0) || 0),
      requests: Number(reqRaw ?? 0) || 0,
      reservedTokens: Math.max(0, Number(resTokensRaw ?? 0) || 0),
      reservedCost: roundCost(Math.max(0, Number(resCostRaw ?? 0) || 0)),
    };
  }

  /** 读取 Redis 中的活跃预留映射。 */
  private async loadActiveReservations(base: string): Promise<Record<string, ActiveReservationRecord>> {
    const raw = await this.client.get(`${base}:reservations`);
    if (!raw) return {};
    try {
      const parsed = JSON.parse(raw);
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
        ? parsed as Record<string, ActiveReservationRecord>
        : {};
    } catch {
      return {};
    }
  }

  /** 保存活跃预留映射并刷新存储保留期。 */
  private async saveActiveReservations(base: string, map: Record<string, ActiveReservationRecord>): Promise<void> {
    if (Object.keys(map).length === 0) {
      if (typeof this.client.del === 'function') {
        await this.client.del(`${base}:reservations`);
      } else {
        await this.client.set(`${base}:reservations`, '{}', 'PX', DAILY_TTL_SECONDS * 1000);
      }
      return;
    }
    await this.client.set(`${base}:reservations`, JSON.stringify(map), 'PX', DAILY_TTL_SECONDS * 1000);
  }

  /** 在预算桶锁内回收过期预留，避免与申请和续租相互覆盖。 */
  private async reclaimExpiredLocked(base: string, now: number): Promise<Record<string, ActiveReservationRecord>> {
    const map = await this.loadActiveReservations(base);
    let expiredTokens = 0;
    let expiredCost = 0;
    let changed = false;
    for (const [id, rec] of Object.entries(map)) {
      if (!rec || rec.expiresAt <= now) {
        if (rec) {
          expiredTokens += rec.tokens;
          expiredCost = roundCost(expiredCost + rec.cost);
        }
        delete map[id];
        changed = true;
      }
    }
    if (changed) {
      if (expiredTokens > 0) {
        const prevRes = Number(await this.client.get(`${base}:reserved_tokens`) ?? 0) || 0;
        await this.client.set(`${base}:reserved_tokens`, String(Math.max(0, prevRes - expiredTokens)), 'PX', DAILY_TTL_SECONDS * 1000);
      }
      if (expiredCost > 0) {
        const prevResCost = Number(await this.client.get(`${base}:reserved_cost`) ?? 0) || 0;
        await this.client.set(`${base}:reserved_cost`, String(roundCost(Math.max(0, prevResCost - expiredCost))), 'PX', DAILY_TTL_SECONDS * 1000);
      }
      await this.saveActiveReservations(base, map);
    }
    return map;
  }

  /** 在日限额内尝试预留；有最小额度要求时不足就拒绝，避免启动无法完成最低调用的模型。 */
  async tryReserveDailyUsage(
    bucketKey: string,
    day: string,
    reserve: {
      tokens?: number;
      cost?: number;
      minTokens?: number;
      minCost?: number;
      reservationId?: string;
      ttlMs?: number;
    },
    limits: { dailyTokens?: number; dailyCost?: number },
    now = Date.now(),
  ): Promise<QuotaReserveDecision & { reserved?: { tokens: number; cost: number } }> {
    if (typeof this.client.eval !== 'function') {
      throw new Error('Redis hard budgets require EVAL for atomic settlement');
    }
    const base = this.dailyBaseKey(bucketKey, day);
    return this.withBucketLock(base, async () => {
      const activeMap = await this.reclaimExpiredLocked(base, now);
      const resId = reserve.reservationId;
      if (resId && activeMap[resId]) {
        const current = await this.readDailyUsageRaw(base);
        return {
          allowed: true,
          current,
          reserved: { tokens: activeMap[resId].tokens, cost: activeMap[resId].cost },
        };
      }
      const current = await this.readDailyUsageRaw(base);
      const currentReservedTokens = current.reservedTokens ?? 0;
      const currentReservedCost = current.reservedCost ?? 0;

      let grantTokens = Math.max(0, Math.floor(reserve.tokens ?? 0));
      const minTokens = Math.max(0, Math.floor(reserve.minTokens ?? 0));
      if (limits.dailyTokens !== undefined) {
        const remainingTokens = limits.dailyTokens - (current.tokens + currentReservedTokens);
        if (remainingTokens <= 0 || (minTokens > 0 && remainingTokens < minTokens)) {
          return {
            allowed: false,
            current: { ...current, tokens: current.tokens + currentReservedTokens },
            metric: 'dailyTokens',
          };
        }
        if (grantTokens > remainingTokens) {
          grantTokens = minTokens > 0 ? Math.max(minTokens, remainingTokens) : remainingTokens;
        }
        if (current.tokens + currentReservedTokens + grantTokens > limits.dailyTokens) {
          return {
            allowed: false,
            current: { ...current, tokens: current.tokens + currentReservedTokens },
            metric: 'dailyTokens',
          };
        }
      }

      let grantCost = roundCost(Math.max(0, reserve.cost ?? 0));
      const minCost = roundCost(Math.max(0, reserve.minCost ?? 0));
      if (limits.dailyCost !== undefined) {
        const remainingCost = roundCost(limits.dailyCost - (current.cost + currentReservedCost));
        if (remainingCost <= 0 || (minCost > 0 && remainingCost < minCost)) {
          return {
            allowed: false,
            current: { ...current, cost: roundCost(current.cost + currentReservedCost) },
            metric: 'dailyCost',
          };
        }
        if (grantCost > remainingCost) {
          grantCost = minCost > 0 ? Math.max(minCost, remainingCost) : remainingCost;
        }
        if (roundCost(current.cost + currentReservedCost + grantCost) > limits.dailyCost) {
          return {
            allowed: false,
            current: { ...current, cost: roundCost(current.cost + currentReservedCost) },
            metric: 'dailyCost',
          };
        }
      }

      if (grantTokens > 0) {
        await this.incrInt(`${base}:reserved_tokens`, grantTokens);
      }
      if (grantCost > 0) {
        await this.incrFloat(`${base}:reserved_cost`, grantCost);
      }
      if (resId) {
        const ttlMs = typeof reserve.ttlMs === 'number' && reserve.ttlMs > 0
          ? Math.floor(reserve.ttlMs)
          : DEFAULT_RESERVATION_TTL_MS;
        activeMap[resId] = { tokens: grantTokens, cost: grantCost, expiresAt: now + ttlMs };
        await this.saveActiveReservations(base, activeMap);
      }
      const next = await this.readDailyUsageRaw(base);
      return {
        allowed: true,
        current: next,
        reserved: { tokens: grantTokens, cost: grantCost },
      };
    });
  }

  /** 仅延长仍存在且未过期的预留，不额外占用预算。 */
  async renewDailyReservation(bucketKey: string, day: string, id: string, ttlMs: number, now = Date.now()): Promise<boolean> {
    const base = this.dailyBaseKey(bucketKey, day);
    return this.withBucketLock(base, async () => {
      const active = await this.loadActiveReservations(base);
      const record = active[id];
      if (!record || record.expiresAt <= now) return false;
      record.expiresAt = now + ttlMs;
      await this.saveActiveReservations(base, active);
      return true;
    });
  }

  /** 释放本次预留并记录实际用量；带 reservationId 的结算应支持幂等重试。 */
  async settleDailyUsage(
    bucketKey: string,
    day: string,
    reserved: { tokens?: number; cost?: number },
    actual: { tokens?: number; cost?: number },
    options?: { reservationId?: string; now?: number },
  ): Promise<QuotaDailyUsage> {
    if (typeof this.client.eval !== 'function') {
      throw new Error('Redis hard-budget settlement requires EVAL for atomic accounting');
    }
    const base = this.dailyBaseKey(bucketKey, day);
    return this.withBucketLock(base, async () => {
      const result = await this.client.eval!(
        SETTLE_QUOTA_LUA, 7,
        `${base}:reservations`, `${base}:tokens`, `${base}:cost`, `${base}:requests`,
        `${base}:reserved_tokens`, `${base}:reserved_cost`,
        `${base}:settled:${sha256(options?.reservationId ?? '')}`,
        options?.reservationId ?? '',
        String(Math.max(0, Math.floor(reserved.tokens ?? 0))),
        String(roundCost(Math.max(0, reserved.cost ?? 0))),
        String(Math.max(0, Math.floor(actual.tokens ?? 0))),
        String(roundCost(Math.max(0, actual.cost ?? 0))),
        String(DAILY_TTL_SECONDS * 1000),
      );
      return JSON.parse(String(result)) as QuotaDailyUsage;
    });
  }

  /** 串行化同一日预算桶的预留变更，确保额度判断与记录更新相互协调。 */
  private async withBucketLock<T>(base: string, task: () => Promise<T>): Promise<T> {
    const lockKey = `${base}:reserve-lock`;
    const token = randomUUID();
    const deadline = Date.now() + 3000;
    while (true) {
      const ok = await this.client.set(lockKey, token, 'PX', 5000, 'NX');
      if (ok !== null && ok !== false) {
        break;
      }
      if (Date.now() >= deadline) {
        throw new Error(`Timed out acquiring quota lock "${lockKey}"`);
      }
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    try {
      return await task();
    } finally {
      try {
        const current = await this.client.get(lockKey);
        if (current === token && typeof this.client.del === 'function') {
          await this.client.del(lockKey);
        }
      } catch {}
    }
  }

  /** 增量记账，区分实际用量与仍被预留占用的额度。 */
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

  /** 为主体和日期构造 Redis 计数前缀。 */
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

/** 解析自定义或内置配额存储，并校验后端所需连接配置。 */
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
