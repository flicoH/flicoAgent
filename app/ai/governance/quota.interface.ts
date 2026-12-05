import type { QuotaBudgetMode, QuotaLimits } from '../../config/bootstrap-options';

export const QUOTA_STORE = Symbol('QUOTA_STORE');

/** User identifiers are local to a tenant; unscoped callers retain their legacy key. */
export function quotaUserSubject(scope: string | undefined, userId: string): string {
  return scope === undefined ? `user:${userId}` : `user:${JSON.stringify([scope, userId])}`;
}

export interface QuotaDailyUsage {
  tokens: number;
  cost: number;
  requests: number;
  reservedTokens?: number;
  reservedCost?: number;
}

export interface QuotaWindowResult {
  count: number;
  retryAfterMs: number;
}

export interface QuotaReservationEntry {
  subject: string;
  tokens: number;
  cost: number;
}

export interface QuotaReservation {
  id: string;
  day: string;
  entries: QuotaReservationEntry[];
  settled: boolean;
  /** 本次预留批准的最高总 Token 额度（取各有限额桶的最小值，用于限制模型输出上限） */
  approvedTokens?: number;
  /** 本次预留批准的最高费用额度 */
  approvedCost?: number;
  /** 预留创建时间戳（毫秒） */
  createdAt?: number;
  /** 预留超时回收时间戳（毫秒） */
  expiresAt?: number;
  /** 按账户桶记录的本地结算进度，配合存储端 reservationId 实现故障重试幂等 */
  settledSubjects?: Record<string, boolean>;
}

export interface QuotaReserveDecision {
  allowed: boolean;
  current: QuotaDailyUsage;
  metric?: 'dailyTokens' | 'dailyCost';
}

/**
 * 限流与日配额计数存储契约 (QuotaStore)
 */
export interface QuotaStore {
  /** 在对齐时间窗口内原子累加请求计数 */
  incrementWindow(bucketKey: string, windowMs: number, now?: number): Promise<QuotaWindowResult>;
  /** 读取指定自然日累计用量 */
  getDailyUsage(bucketKey: string, day: string): Promise<QuotaDailyUsage>;
  /** 累加指定自然日用量 */
  addDailyUsage(bucketKey: string, day: string, delta: Partial<QuotaDailyUsage>): Promise<QuotaDailyUsage>;
  /** 硬预算原子检查并预留当日配额 */
  tryReserveDailyUsage?(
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
    now?: number,
  ): Promise<QuotaReserveDecision & { reserved?: { tokens: number; cost: number } }>;
  /** 结算并释放预留额度，同时累计实际用量（携带 reservationId 时存储端保证幂等） */
  settleDailyUsage?(
    bucketKey: string,
    day: string,
    reserved: { tokens?: number; cost?: number },
    actual: { tokens?: number; cost?: number },
    options?: { reservationId?: string; now?: number },
  ): Promise<QuotaDailyUsage>;
  /** Renew a live invocation's reservation without issuing additional quota. */
  renewDailyReservation?(
    bucketKey: string, day: string, reservationId: string, ttlMs: number, now?: number,
  ): Promise<boolean>;
}

export interface QuotaContext {
  scope?: string;
  keyId?: string;
  userId?: string;
  agent?: string;
  accessQuota?: QuotaLimits;
}

export type QuotaMetric = 'qps' | 'rpm' | 'dailyTokens' | 'dailyCost';

export type QuotaCheckResult =
  | { allowed: true; budgetMode?: QuotaBudgetMode; reservation?: QuotaReservation }
  | {
    allowed: false;
    code: 'RATE_LIMIT_EXCEEDED' | 'QUOTA_EXCEEDED';
    message: string;
    subject: string;
    metric: QuotaMetric;
    limit: number;
    current: number;
    retryAfterMs?: number;
    resetAt?: string;
  };
