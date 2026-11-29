import type { QuotaLimits } from '../../config/bootstrap-options';

export const QUOTA_STORE = Symbol('QUOTA_STORE');

export interface QuotaDailyUsage {
  tokens: number;
  cost: number;
  requests: number;
}

export interface QuotaWindowResult {
  count: number;
  retryAfterMs: number;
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
  | { allowed: true }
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
