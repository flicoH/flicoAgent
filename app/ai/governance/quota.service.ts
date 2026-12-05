import { Inject, Injectable, Optional } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import type { QuotaBudgetMode, QuotaLimits } from '../../config/bootstrap-options';
import { ConfigService } from '../../config/config.service';
import { AccessControlService } from '../access/access-control.service';
import type { QuotaStatusResponse } from '../contracts';
import {
  DEFAULT_HARD_RESERVE_TOKENS,
  hasAnyQuotaLimit,
  nextUtcMidnightIso,
  resolveQuotaConfig,
  sanitizeQuotaLimits,
  utcDayKey,
} from './load-quota-config';
import {
  quotaUserSubject,
  QUOTA_STORE,
  type QuotaCheckResult,
  type QuotaContext,
  type QuotaDailyUsage,
  type QuotaReservation,
  type QuotaReservationEntry,
  type QuotaStore,
} from './quota.interface';
import { InMemoryQuotaStore } from './quota-store';

/** 某个配额主体及其合并后的限流和日预算配置。 */
interface ResolvedBucket {
  subject: string;
  limits: QuotaLimits;
}

/** 按覆盖顺序合并限额，保留未被后续配置指定的字段。 */
function mergeLimits(base: QuotaLimits, override?: QuotaLimits): QuotaLimits {
  if (!override) return { ...base };
  return {
    ...base,
    ...sanitizeQuotaLimits(override),
  };
}

function roundCost(value: number): number {
  return Number(value.toFixed(6));
}

/**
 * 租户限流与日预算配额治理服务 (QuotaService)
 *
 * 【维度与优先级】
 * 1. 租户级动态覆盖：合并 ai.quota.scopes[scope] 与动态租户策略（AccessControlService）中的配额；
 * 2. 调用方桶（Caller Bucket）：合并 default -> scopeLimits -> keys[keyId] -> access.quota；
 *    隔离标识按 key:<keyId> > user:<scope,userId> > scope:<scope> > global；
 * 3. 双层租户兜底：当调用方桶为 key 或 user 且所属 scope 显式配置了租户总配额时，
 *    同时校验并计量 scope:<scope> 租户总桶，防止多用户/多密钥合力刷爆租户预算；
 * 4. Agent 桶（Agent Bucket）：若配置了 ai.quota.agents[agent]，独立追加校验与计量。
 */
@Injectable()
export class QuotaService {
  private readonly store: QuotaStore;
  private readonly pendingUsageFlushers = new Set<() => Promise<void>>();
  private readonly pendingBucketRetries: Array<{
    subject: string;
    day: string;
    tokens: number;
    cost: number;
  }> = [];
  private flushingPendingUsage?: Promise<void>;
  private readonly reservationLeases = new WeakMap<QuotaReservation, { signal: AbortSignal; stop: () => void }>();

  /** Only running model calls renew; abandoned admission reservations still expire. */
  async maintainReservation(reservation?: QuotaReservation): Promise<{ signal: AbortSignal; stop: () => void } | undefined> {
    if (!reservation || reservation.settled || reservation.entries.length === 0) return undefined;
    const existing = this.reservationLeases.get(reservation);
    if (existing) return existing;
    const controller = new AbortController();
    const ttlMs = resolveQuotaConfig(this.config).reservationTtlMs;
    let stopped = false;
    let renewing = false;
    const timer = setInterval(() => { void renew(); }, Math.max(10, Math.floor(ttlMs / 3)));
    timer.unref?.();
    const lease = {
      signal: controller.signal,
      stop: () => {
        stopped = true;
        clearInterval(timer);
        this.reservationLeases.delete(reservation);
      },
    };
    const renew = async () => {
      if (stopped || renewing || reservation.settled) return;
      renewing = true;
      try {
        if (typeof this.store.renewDailyReservation !== 'function') {
          throw new Error('Hard-budget store must support renewal for active model calls');
        }
        const now = Date.now();
        for (const entry of reservation.entries) {
          if (stopped) return;
          const renewed = await this.store.renewDailyReservation(entry.subject, reservation.day, reservation.id, ttlMs, now);
          if (!renewed) throw new Error('Model budget reservation expired or lost');
        }
        reservation.expiresAt = now + ttlMs;
      } catch (error) {
        controller.abort(Object.assign(new Error('Model budget reservation lost'), { code: 'QUOTA_RESERVATION_LOST', cause: error }));
        lease.stop();
      } finally {
        renewing = false;
      }
    };
    this.reservationLeases.set(reservation, lease);
    await renew();
    if (controller.signal.aborted) throw controller.signal.reason;
    return lease;
  }

  constructor(
    private readonly config: ConfigService,
    @Optional() @Inject(QUOTA_STORE) store?: QuotaStore,
    @Optional() private readonly accessControl?: AccessControlService,
  ) {
    this.store = store ?? new InMemoryQuotaStore();
  }

  /**
   * 注册待补偿用量刷新回调（供编排器在配额存储瞬态故障恢复后补记未入账用量）
   */
  registerPendingUsageFlusher(flusher: () => Promise<void>): () => void {
    this.pendingUsageFlushers.add(flusher);
    return () => {
      this.pendingUsageFlushers.delete(flusher);
    };
  }

  /**
   * 尽力补偿先前因存储瞬态故障未能入账的用量记录
   */
  async flushPendingUsage(): Promise<void> {
    if (this.pendingBucketRetries.length === 0 && this.pendingUsageFlushers.size === 0) {
      return;
    }
    if (!this.flushingPendingUsage) {
      this.flushingPendingUsage = (async () => {
        if (this.pendingBucketRetries.length > 0) {
          const snapshot = this.pendingBucketRetries.splice(0, this.pendingBucketRetries.length);
          const stillPending: typeof snapshot = [];
          for (const item of snapshot) {
            try {
              await this.store.addDailyUsage(item.subject, item.day, {
                ...(item.tokens > 0 ? { tokens: item.tokens } : {}),
                ...(item.cost > 0 ? { cost: item.cost } : {}),
              });
            } catch {
              stillPending.push(item);
            }
          }
          if (stillPending.length > 0) {
            this.pendingBucketRetries.unshift(...stillPending);
          }
        }
        if (this.pendingUsageFlushers.size > 0) {
          const flushers = [...this.pendingUsageFlushers];
          await Promise.allSettled(flushers.map(flusher => flusher()));
        }
      })().finally(() => {
        this.flushingPendingUsage = undefined;
      });
    }
    await this.flushingPendingUsage;
  }

  /** 判断静态配置是否启用了配额治理。 */
  isEnabled(ctx?: QuotaContext): boolean {
    const cfg = resolveQuotaConfig(this.config);
    return cfg.enabled || hasAnyQuotaLimit(sanitizeQuotaLimits(ctx?.accessQuota));
  }

  /** 结合动态租户策略判断当前调用方是否需要执行配额治理。 */
  private async isEnabledAsync(ctx?: QuotaContext): Promise<boolean> {
    if (this.isEnabled(ctx)) return true;
    const dynamicScopeQuota = await this.accessControl?.getDynamicScopeQuota(ctx?.scope);
    return hasAnyQuotaLimit(dynamicScopeQuota);
  }

  /**
   * 判定当前上下文生效的预算模式：任意匹配桶或全局设为 'hard' 时使用硬预算，否则使用 'soft'
   */
  async resolveBudgetModeAsync(ctx: QuotaContext): Promise<QuotaBudgetMode> {
    const cfg = resolveQuotaConfig(this.config);
    if (cfg.budgetMode === 'hard') return 'hard';
    if (ctx.accessQuota?.budgetMode === 'hard') return 'hard';
    const buckets = await this.resolveBucketsAsync(ctx);
    return buckets.some(bucket => bucket.limits.budgetMode === 'hard') ? 'hard' : 'soft';
  }

  /**
   * 硬预算原子预留：在调用模型或准入阶段按顺序原子锁定各桶预算；任意桶超额立即全量回滚。
   */
  async reserveBudget(
    ctx: QuotaContext,
    estimate: { tokens?: number; cost?: number; minTokens?: number; minCost?: number } = {},
    now = Date.now(),
  ): Promise<QuotaCheckResult> {
    if (!(await this.isEnabledAsync(ctx))) {
      return { allowed: true, budgetMode: 'soft' };
    }
    await this.flushPendingUsage();
    const buckets = await this.resolveBucketsAsync(ctx);
    if (buckets.length === 0) {
      return { allowed: true, budgetMode: 'soft' };
    }

    const cfg = resolveQuotaConfig(this.config);
    const budgetMode: QuotaBudgetMode = (cfg.budgetMode === 'hard'
      || buckets.some(b => b.limits.budgetMode === 'hard'))
      ? 'hard'
      : 'soft';
    if (budgetMode !== 'hard') {
      return { allowed: true, budgetMode: 'soft' };
    }

    const day = utcDayKey(now);
    const resetAt = nextUtcMidnightIso(now);
    const defaultTokens = cfg.reserveTokensPerCall ?? DEFAULT_HARD_RESERVE_TOKENS;
    const reqTokens = typeof estimate.tokens === 'number' && Number.isFinite(estimate.tokens) && estimate.tokens > 0
      ? Math.floor(estimate.tokens)
      : defaultTokens;
    const minTokens = typeof estimate.minTokens === 'number' && Number.isFinite(estimate.minTokens) && estimate.minTokens > 0
      ? Math.floor(estimate.minTokens)
      : 0;
    const reqCost = typeof estimate.cost === 'number' && Number.isFinite(estimate.cost) && estimate.cost > 0
      ? roundCost(estimate.cost)
      : (cfg.reserveCostPerCall ?? 0);
    const minCost = typeof estimate.minCost === 'number' && Number.isFinite(estimate.minCost) && estimate.minCost > 0
      ? roundCost(estimate.minCost)
      : 0;

    const reservationId = randomUUID();
    const ttlMs = cfg.reservationTtlMs;
    let approvedTokens: number | undefined;
    let approvedCost: number | undefined;
    const reservedEntries: QuotaReservationEntry[] = [];
    const rollbackAll = async () => {
      for (const entry of reservedEntries) {
        if (typeof this.store.settleDailyUsage === 'function') {
          await this.store.settleDailyUsage(
            entry.subject,
            day,
            { tokens: entry.tokens, cost: entry.cost },
            { tokens: 0, cost: 0 },
            { reservationId, now },
          ).catch(() => undefined);
        }
      }
    };

    for (const bucket of buckets) {
      const { dailyTokens, dailyCost } = bucket.limits;
      if (dailyTokens === undefined && dailyCost === undefined) continue;

      if (typeof this.store.tryReserveDailyUsage === 'function') {
        const decision = await this.store.tryReserveDailyUsage(
          bucket.subject,
          day,
          {
            ...(dailyTokens !== undefined ? { tokens: reqTokens, minTokens } : {}),
            ...(dailyCost !== undefined ? { cost: reqCost, minCost } : {}),
            reservationId,
            ttlMs,
          },
          { dailyTokens, dailyCost },
          now,
        );
        if (!decision.allowed) {
          await rollbackAll();
          const metric = decision.metric ?? (dailyTokens !== undefined ? 'dailyTokens' : 'dailyCost');
          const limit = metric === 'dailyTokens' ? dailyTokens! : dailyCost!;
          const current = metric === 'dailyTokens' ? decision.current.tokens : decision.current.cost;
          return {
            allowed: false,
            code: 'QUOTA_EXCEEDED',
            message: metric === 'dailyTokens'
              ? `Daily token quota exceeded for ${bucket.subject} (${current}/${limit})`
              : `Daily cost quota exceeded for ${bucket.subject} (${current}/${limit})`,
            subject: bucket.subject,
            metric,
            limit,
            current,
            resetAt,
          };
        }
        const grantedTokens = decision.reserved?.tokens ?? 0;
        const grantedCost = decision.reserved?.cost ?? 0;
        if (dailyTokens !== undefined) {
          approvedTokens = approvedTokens === undefined ? grantedTokens : Math.min(approvedTokens, grantedTokens);
        }
        if (dailyCost !== undefined) {
          approvedCost = approvedCost === undefined ? grantedCost : Math.min(approvedCost, grantedCost);
        }
        reservedEntries.push({
          subject: bucket.subject,
          tokens: grantedTokens,
          cost: grantedCost,
        });
      } else {
        const usage = await this.store.getDailyUsage(bucket.subject, day);
        const effectiveTokens = usage.tokens + (usage.reservedTokens ?? 0);
        const effectiveCost = roundCost(usage.cost + (usage.reservedCost ?? 0));
        if (dailyTokens !== undefined && effectiveTokens >= dailyTokens) {
          await rollbackAll();
          return {
            allowed: false,
            code: 'QUOTA_EXCEEDED',
            message: `Daily token quota exceeded for ${bucket.subject} (${effectiveTokens}/${dailyTokens})`,
            subject: bucket.subject,
            metric: 'dailyTokens',
            limit: dailyTokens,
            current: effectiveTokens,
            resetAt,
          };
        }
        if (dailyCost !== undefined && effectiveCost >= dailyCost) {
          await rollbackAll();
          return {
            allowed: false,
            code: 'QUOTA_EXCEEDED',
            message: `Daily cost quota exceeded for ${bucket.subject} (${effectiveCost}/${dailyCost})`,
            subject: bucket.subject,
            metric: 'dailyCost',
            limit: dailyCost,
            current: effectiveCost,
            resetAt,
          };
        }
      }
    }

    return {
      allowed: true,
      budgetMode: 'hard',
      reservation: {
        id: reservationId,
        day,
        entries: reservedEntries,
        settled: false,
        ...(approvedTokens !== undefined ? { approvedTokens } : {}),
        ...(approvedCost !== undefined ? { approvedCost } : {}),
        createdAt: now,
        expiresAt: now + ttlMs,
        settledSubjects: {},
      },
    };
  }

  /**
   * 结算硬预算预留：按 reservation.id 在存储端原子释放预留并写入真实用量。
   * - 仅在所有账户桶均成功落账后才标记 settled=true，存储临时故障后重试可继续完成剩余桶；
   * - 即使外部复制同一预留记录并重置 settled=false，存储端仍按 reservation.id 严格去重，不会重复扣费或误释放他人预留。
   */
  async settleReservation(
    reservation: QuotaReservation | undefined,
    actual: { tokens?: number; cost?: number } = {},
  ): Promise<void> {
    if (reservation) this.reservationLeases.get(reservation)?.stop();
    if (!reservation || reservation.settled) {
      return;
    }
    const actualTokens = typeof actual.tokens === 'number' && Number.isFinite(actual.tokens) && actual.tokens > 0
      ? Math.floor(actual.tokens)
      : 0;
    const actualCost = typeof actual.cost === 'number' && Number.isFinite(actual.cost) && actual.cost > 0
      ? roundCost(actual.cost)
      : 0;

    if (!reservation.settledSubjects) {
      reservation.settledSubjects = {};
    }

    const now = Date.now();
    for (const entry of reservation.entries) {
      if (reservation.settledSubjects[entry.subject]) {
        continue;
      }
      if (typeof this.store.settleDailyUsage === 'function') {
        await this.store.settleDailyUsage(
          entry.subject,
          reservation.day,
          { tokens: entry.tokens, cost: entry.cost },
          { tokens: actualTokens, cost: actualCost },
          { reservationId: reservation.id, now },
        );
      } else if (actualTokens > 0 || actualCost > 0) {
        await this.store.addDailyUsage(entry.subject, reservation.day, {
          ...(actualTokens > 0 ? { tokens: actualTokens } : {}),
          ...(actualCost > 0 ? { cost: actualCost } : {}),
        });
      }
      reservation.settledSubjects[entry.subject] = true;
    }
    reservation.settled = true;
  }

  /**
   * 请求准入校验（soft 模式做日配额预检；hard 模式执行 QPS/RPM + 原子日预算预留 + 请求计数）
   */
  async checkAndConsumeRequest(
    ctx: QuotaContext & { estimatedTokens?: number; estimatedCost?: number },
    now = Date.now(),
  ): Promise<QuotaCheckResult> {
    if (!(await this.isEnabledAsync(ctx))) {
      return { allowed: true, budgetMode: 'soft' };
    }
    await this.flushPendingUsage();
    const buckets = await this.resolveBucketsAsync(ctx);
    if (buckets.length === 0) {
      return { allowed: true, budgetMode: 'soft' };
    }

    const cfg = resolveQuotaConfig(this.config);
    const budgetMode: QuotaBudgetMode = (cfg.budgetMode === 'hard'
      || buckets.some(b => b.limits.budgetMode === 'hard'))
      ? 'hard'
      : 'soft';

    const day = utcDayKey(now);
    const resetAt = nextUtcMidnightIso(now);

    // 1. 先做快速日预算预检/原子预留
    let reservation: QuotaReservation | undefined;
    if (budgetMode === 'hard') {
      const reserveDecision = await this.reserveBudget(ctx, {
        tokens: ctx.estimatedTokens,
        cost: ctx.estimatedCost,
      }, now);
      if (!reserveDecision.allowed) {
        return reserveDecision;
      }
      reservation = reserveDecision.reservation;
    } else {
      for (const bucket of buckets) {
        const { dailyTokens, dailyCost } = bucket.limits;
        if (dailyTokens === undefined && dailyCost === undefined) continue;
        const usage = await this.store.getDailyUsage(bucket.subject, day);
        if (dailyTokens !== undefined && usage.tokens >= dailyTokens) {
          return {
            allowed: false,
            code: 'QUOTA_EXCEEDED',
            message: `Daily token quota exceeded for ${bucket.subject} (${usage.tokens}/${dailyTokens})`,
            subject: bucket.subject,
            metric: 'dailyTokens',
            limit: dailyTokens,
            current: usage.tokens,
            resetAt,
          };
        }
        if (dailyCost !== undefined && usage.cost >= dailyCost) {
          return {
            allowed: false,
            code: 'QUOTA_EXCEEDED',
            message: `Daily cost quota exceeded for ${bucket.subject} (${usage.cost}/${dailyCost})`,
            subject: bucket.subject,
            metric: 'dailyCost',
            limit: dailyCost,
            current: usage.cost,
            resetAt,
          };
        }
      }
    }

    // 2. 校验 QPS (1s) 与 RPM (60s) 速率限制（若被限流需立即释放 hard 模式预留）
    for (const bucket of buckets) {
      if (bucket.limits.qps !== undefined) {
        const win = await this.store.incrementWindow(`${bucket.subject}:qps`, 1_000, now);
        if (win.count > bucket.limits.qps) {
          await this.settleReservation(reservation, { tokens: 0, cost: 0 }).catch(() => undefined);
          return {
            allowed: false,
            code: 'RATE_LIMIT_EXCEEDED',
            message: `QPS rate limit exceeded for ${bucket.subject} (${bucket.limits.qps}/s)`,
            subject: bucket.subject,
            metric: 'qps',
            limit: bucket.limits.qps,
            current: win.count,
            retryAfterMs: win.retryAfterMs,
          };
        }
      }
      if (bucket.limits.rpm !== undefined) {
        const win = await this.store.incrementWindow(`${bucket.subject}:rpm`, 60_000, now);
        if (win.count > bucket.limits.rpm) {
          await this.settleReservation(reservation, { tokens: 0, cost: 0 }).catch(() => undefined);
          return {
            allowed: false,
            code: 'RATE_LIMIT_EXCEEDED',
            message: `RPM rate limit exceeded for ${bucket.subject} (${bucket.limits.rpm}/min)`,
            subject: bucket.subject,
            metric: 'rpm',
            limit: bucket.limits.rpm,
            current: win.count,
            retryAfterMs: win.retryAfterMs,
          };
        }
      }
    }

    // 3. 记录当日请求计数
    await Promise.all(
      buckets.map(bucket => this.store.addDailyUsage(bucket.subject, day, { requests: 1 })),
    );

    return {
      allowed: true,
      budgetMode,
      ...(reservation ? { reservation } : {}),
    };
  }

  /**
   * 运行结束后上报实际消耗的 Token 与费用
   */
  async recordUsage(
    ctx: QuotaContext,
    usage: { tokens?: number; cost?: number },
    now = Date.now(),
  ): Promise<void> {
    if (!(await this.isEnabledAsync(ctx))) {
      return;
    }
    const tokens = typeof usage.tokens === 'number' && Number.isFinite(usage.tokens) && usage.tokens > 0
      ? Math.floor(usage.tokens)
      : 0;
    const cost = typeof usage.cost === 'number' && Number.isFinite(usage.cost) && usage.cost > 0
      ? roundCost(usage.cost)
      : 0;
    if (tokens === 0 && cost === 0) {
      return;
    }

    const buckets = await this.resolveBucketsAsync(ctx);
    if (buckets.length === 0) return;

    const day = utcDayKey(now);
    const deltaPayload = {
      ...(tokens > 0 ? { tokens } : {}),
      ...(cost > 0 ? { cost } : {}),
    };
    for (let i = 0; i < buckets.length; i++) {
      try {
        await this.store.addDailyUsage(buckets[i].subject, day, deltaPayload);
      } catch (error) {
        if (i === 0) {
          // 尚未写入任何桶：向上抛出，由调用方回滚已计费预留并重试补偿
          throw error;
        }
        // 前序桶已成功入账：仅对剩余未入账桶登记补偿队列，避免全量重放导致前序桶重复扣减
        for (let j = i; j < buckets.length; j++) {
          this.pendingBucketRetries.push({
            subject: buckets[j].subject,
            day,
            tokens,
            cost,
          });
        }
        return;
      }
    }
  }

  /**
   * 供管理台读取任意主体（scope / key / scope+user）当日实时用量
   */
  async getUsageForSubject(subject: string, now = Date.now()): Promise<QuotaDailyUsage> {
    await this.flushPendingUsage();
    return this.store.getDailyUsage(subject, utcDayKey(now));
  }

  /**
   * 查询当前调用方的限额、当日已用及剩余预算
   */
  async getQuotaStatus(ctx: QuotaContext, now = Date.now()): Promise<QuotaStatusResponse> {
    const enabled = await this.isEnabledAsync(ctx);
    const day = utcDayKey(now);
    const resetAt = nextUtcMidnightIso(now);
    const dynamicScopeQuota = await this.accessControl?.getDynamicScopeQuota(ctx.scope);
    const callerBucket = this.resolveCallerBucket(ctx, dynamicScopeQuota);

    if (!enabled || !callerBucket) {
      const subject = ctx.keyId
        ? `key:${ctx.keyId}`
        : (ctx.userId ? quotaUserSubject(ctx.scope, ctx.userId) : (ctx.scope ? `scope:${ctx.scope}` : 'global'));
      return {
        enabled,
        subject,
        day,
        resetAt,
        limits: {},
        used: { tokens: 0, cost: 0, requests: 0 },
        remaining: {},
      };
    }

    await this.flushPendingUsage();
    const used = await this.store.getDailyUsage(callerBucket.subject, day);
    const reservedTokens = used.reservedTokens ?? 0;
    const reservedCost = used.reservedCost ?? 0;
    const cfg = resolveQuotaConfig(this.config);
    const budgetMode: QuotaBudgetMode = (cfg.budgetMode === 'hard' || callerBucket.limits.budgetMode === 'hard') ? 'hard' : 'soft';
    const remaining: { tokens?: number; cost?: number } = {};
    if (callerBucket.limits.dailyTokens !== undefined) {
      remaining.tokens = Math.max(0, callerBucket.limits.dailyTokens - (used.tokens + reservedTokens));
    }
    if (callerBucket.limits.dailyCost !== undefined) {
      remaining.cost = roundCost(Math.max(0, callerBucket.limits.dailyCost - (used.cost + reservedCost)));
    }

    return {
      enabled: true,
      budgetMode,
      subject: callerBucket.subject,
      day,
      resetAt,
      limits: callerBucket.limits,
      used: {
        tokens: used.tokens,
        cost: used.cost,
        requests: used.requests,
      },
      ...(reservedTokens > 0 || reservedCost > 0
        ? { reserved: { tokens: reservedTokens, cost: reservedCost } }
        : {}),
      remaining,
    };
  }

  /** 将动态租户策略叠加到静态租户限额上。 */
  private resolveEffectiveScopeLimits(
    ctx: QuotaContext,
    dynamicScopeQuota?: QuotaLimits,
  ): QuotaLimits | undefined {
    const cfg = resolveQuotaConfig(this.config);
    const staticScope = ctx.scope ? cfg.scopes[ctx.scope] : undefined;
    const merged = mergeLimits(staticScope ?? {}, dynamicScopeQuota);
    return hasAnyQuotaLimit(merged) ? merged : undefined;
  }

  /** 按密钥、用户和租户上下文选择调用方桶；用户主体包含 scope，防止同 ID 跨租户混计。 */
  private resolveCallerBucket(
    ctx: QuotaContext,
    dynamicScopeQuota?: QuotaLimits,
  ): ResolvedBucket | null {
    const cfg = resolveQuotaConfig(this.config);
    const accessLimits = sanitizeQuotaLimits(ctx.accessQuota);
    const keyLimits = ctx.keyId ? cfg.keys[ctx.keyId] : undefined;
    const scopeLimits = this.resolveEffectiveScopeLimits(ctx, dynamicScopeQuota);

    let limits = mergeLimits(cfg.default, scopeLimits);
    limits = mergeLimits(limits, keyLimits);
    limits = mergeLimits(limits, accessLimits);

    if (!hasAnyQuotaLimit(limits)) {
      return null;
    }

    const hasKeySpecific = Boolean(keyLimits || hasAnyQuotaLimit(accessLimits));
    let subject: string;
    if (hasKeySpecific && ctx.keyId) {
      subject = `key:${ctx.keyId}`;
    } else if (hasAnyQuotaLimit(accessLimits) && ctx.userId) {
      subject = quotaUserSubject(ctx.scope, ctx.userId);
    } else if (ctx.scope) {
      subject = `scope:${ctx.scope}`;
    } else if (ctx.keyId) {
      subject = `key:${ctx.keyId}`;
    } else if (ctx.userId) {
      subject = quotaUserSubject(ctx.scope, ctx.userId);
    } else {
      subject = 'global';
    }

    return { subject, limits };
  }

  /** 构造需要同时校验的调用方、租户兜底和 Agent 桶。 */
  private async resolveBucketsAsync(ctx: QuotaContext): Promise<ResolvedBucket[]> {
    const cfg = resolveQuotaConfig(this.config);
    const dynamicScopeQuota = await this.accessControl?.getDynamicScopeQuota(ctx.scope);
    const scopeLimits = this.resolveEffectiveScopeLimits(ctx, dynamicScopeQuota);
    const buckets: ResolvedBucket[] = [];

    const caller = this.resolveCallerBucket(ctx, dynamicScopeQuota);
    if (caller) {
      buckets.push(caller);
    }

    // 当调用方使用 key:<id> 或 user:<id> 独立桶时，若所属 scope 也显式配置了租户总配额，则叠加租户总桶校验
    if (
      ctx.scope
      && scopeLimits
      && caller
      && caller.subject !== `scope:${ctx.scope}`
    ) {
      buckets.push({
        subject: `scope:${ctx.scope}`,
        limits: scopeLimits,
      });
    }

    if (ctx.agent && cfg.agents[ctx.agent]) {
      buckets.push({
        subject: `agent:${ctx.agent}`,
        limits: cfg.agents[ctx.agent],
      });
    }

    return buckets;
  }
}
