import { Inject, Injectable, Optional } from '@nestjs/common';
import type { QuotaLimits } from '../../config/bootstrap-options';
import { ConfigService } from '../../config/config.service';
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
 * 1. 调用方桶（Caller Bucket）：合并 default -> scopes[scope] -> keys[keyId] -> access.quota；
 *    标识按 key:<keyId>（配置了 key 级或 access.quota 时）> scope:<scope> > global 隔离；
 * 2. Agent 桶（Agent Bucket）：若配置了 ai.quota.agents[agent]，独立追加校验与计量；
 * 3. 请求前先检查日 Token/费用预算，再校验 QPS/RPM 窗口计数，避免超配额请求误伤限流窗口。
 */
@Injectable()
export class QuotaService {
  private readonly store: QuotaStore;

  constructor(
    private readonly config: ConfigService,
    @Optional() @Inject(QUOTA_STORE) store?: QuotaStore,
  ) {
    this.store = store ?? new InMemoryQuotaStore();
  }

  isEnabled(ctx?: QuotaContext): boolean {
    const cfg = resolveQuotaConfig(this.config);
    return cfg.enabled || hasAnyQuotaLimit(sanitizeQuotaLimits(ctx?.accessQuota));
  }

  /**
   * 请求准入校验（日 Token/费用预检 + QPS/RPM 原子限流 + 请求次数累计）
   */
  async checkAndConsumeRequest(ctx: QuotaContext, now = Date.now()): Promise<QuotaCheckResult> {
    if (!this.isEnabled(ctx)) {
      return { allowed: true };
    }
    const buckets = this.resolveBuckets(ctx);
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
    if (!this.isEnabled(ctx)) {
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

    const buckets = this.resolveBuckets(ctx);
    if (buckets.length === 0) return;

    const day = utcDayKey(now);
    await Promise.all(
      buckets.map(bucket => this.store.addDailyUsage(bucket.subject, day, { tokens, cost })),
    );
  }

  /**
   * 查询当前调用方的限额、当日已用及剩余预算
   */
  async getQuotaStatus(ctx: QuotaContext, now = Date.now()): Promise<QuotaStatusResponse> {
    const enabled = this.isEnabled(ctx);
    const day = utcDayKey(now);
    const resetAt = nextUtcMidnightIso(now);
    const callerBucket = this.resolveCallerBucket(ctx);

    if (!enabled || !callerBucket) {
      const subject = ctx.keyId ? `key:${ctx.keyId}` : (ctx.scope ? `scope:${ctx.scope}` : 'global');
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

  private resolveCallerBucket(ctx: QuotaContext): ResolvedBucket | null {
    const cfg = resolveQuotaConfig(this.config);
    const accessLimits = sanitizeQuotaLimits(ctx.accessQuota);
    const keyLimits = ctx.keyId ? cfg.keys[ctx.keyId] : undefined;
    const scopeLimits = ctx.scope ? cfg.scopes[ctx.scope] : undefined;

    let limits = mergeLimits(cfg.default, scopeLimits);
    limits = mergeLimits(limits, keyLimits);
    limits = mergeLimits(limits, accessLimits);

    if (!hasAnyQuotaLimit(limits)) {
      return null;
    }

    const hasKeySpecific = Boolean(keyLimits || hasAnyQuotaLimit(accessLimits));
    const subject = (hasKeySpecific && ctx.keyId)
      ? `key:${ctx.keyId}`
      : (ctx.scope ? `scope:${ctx.scope}` : (ctx.keyId ? `key:${ctx.keyId}` : 'global'));

    return { subject, limits };
  }

  private resolveBuckets(ctx: QuotaContext): ResolvedBucket[] {
    const cfg = resolveQuotaConfig(this.config);
    const buckets: ResolvedBucket[] = [];

    const caller = this.resolveCallerBucket(ctx);
    if (caller) {
      buckets.push(caller);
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
