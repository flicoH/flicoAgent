import { Inject, Injectable, Optional } from '@nestjs/common';
import type { QuotaLimits } from '../../config/bootstrap-options';
import { ConfigService } from '../../config/config.service';
import { AccessControlService } from '../access/access-control.service';
import type { QuotaStatusResponse } from '../contracts';
import {
  hasAnyQuotaLimit,
  nextUtcMidnightIso,
  resolveQuotaConfig,
  sanitizeQuotaLimits,
  utcDayKey,
} from './load-quota-config';
import {
  QUOTA_STORE,
  type QuotaCheckResult,
  type QuotaContext,
  type QuotaDailyUsage,
  type QuotaStore,
} from './quota.interface';
import { InMemoryQuotaStore } from './quota-store';

interface ResolvedBucket {
  subject: string;
  limits: QuotaLimits;
}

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
 *    隔离标识按 key:<keyId> > user:<userId> > scope:<scope> > global；
 * 3. 双层租户兜底：当调用方桶为 key:<keyId> 或 user:<userId> 且所属 scope 显式配置了租户总配额时，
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

  isEnabled(ctx?: QuotaContext): boolean {
    const cfg = resolveQuotaConfig(this.config);
    return cfg.enabled || hasAnyQuotaLimit(sanitizeQuotaLimits(ctx?.accessQuota));
  }

  private async isEnabledAsync(ctx?: QuotaContext): Promise<boolean> {
    if (this.isEnabled(ctx)) return true;
    const dynamicScopeQuota = await this.accessControl?.getDynamicScopeQuota(ctx?.scope);
    return hasAnyQuotaLimit(dynamicScopeQuota);
  }

  /**
   * 请求准入校验（日 Token/费用预检 + QPS/RPM 原子限流 + 请求次数累计）
   */
  async checkAndConsumeRequest(ctx: QuotaContext, now = Date.now()): Promise<QuotaCheckResult> {
    if (!(await this.isEnabledAsync(ctx))) {
      return { allowed: true };
    }
    await this.flushPendingUsage();
    const buckets = await this.resolveBucketsAsync(ctx);
    if (buckets.length === 0) {
      return { allowed: true };
    }

    const day = utcDayKey(now);
    const resetAt = nextUtcMidnightIso(now);

    // 1. 先检查每日 Token 与费用配额（避免已超额时触发无意义的 QPS 计数）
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

    // 2. 校验 QPS (1s) 与 RPM (60s) 速率限制
    for (const bucket of buckets) {
      if (bucket.limits.qps !== undefined) {
        const win = await this.store.incrementWindow(`${bucket.subject}:qps`, 1_000, now);
        if (win.count > bucket.limits.qps) {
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

    return { allowed: true };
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
   * 供管理台读取任意主体（scope:<id> / key:<id> / user:<id>）当日实时用量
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
        : (ctx.userId ? `user:${ctx.userId}` : (ctx.scope ? `scope:${ctx.scope}` : 'global'));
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
    const remaining: { tokens?: number; cost?: number } = {};
    if (callerBucket.limits.dailyTokens !== undefined) {
      remaining.tokens = Math.max(0, callerBucket.limits.dailyTokens - used.tokens);
    }
    if (callerBucket.limits.dailyCost !== undefined) {
      remaining.cost = roundCost(Math.max(0, callerBucket.limits.dailyCost - used.cost));
    }

    return {
      enabled: true,
      subject: callerBucket.subject,
      day,
      resetAt,
      limits: callerBucket.limits,
      used,
      remaining,
    };
  }

  private resolveEffectiveScopeLimits(
    ctx: QuotaContext,
    dynamicScopeQuota?: QuotaLimits,
  ): QuotaLimits | undefined {
    const cfg = resolveQuotaConfig(this.config);
    const staticScope = ctx.scope ? cfg.scopes[ctx.scope] : undefined;
    const merged = mergeLimits(staticScope ?? {}, dynamicScopeQuota);
    return hasAnyQuotaLimit(merged) ? merged : undefined;
  }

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
      subject = `user:${ctx.userId}`;
    } else if (ctx.scope) {
      subject = `scope:${ctx.scope}`;
    } else if (ctx.keyId) {
      subject = `key:${ctx.keyId}`;
    } else if (ctx.userId) {
      subject = `user:${ctx.userId}`;
    } else {
      subject = 'global';
    }

    return { subject, limits };
  }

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
