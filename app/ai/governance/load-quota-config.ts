import type { AiQuotaOptions, QuotaLimits } from '../../config/bootstrap-options';
import type { ConfigService } from '../../config/config.service';
import type { RedisLikeClient } from '../store/reference/redis-store';

export interface ResolvedQuotaConfig {
  enabled: boolean;
  default: QuotaLimits;
  scopes: Record<string, QuotaLimits>;
  keys: Record<string, QuotaLimits>;
  agents: Record<string, QuotaLimits>;
  store: {
    driver: 'memory' | 'redis';
    prefix: string;
    client?: RedisLikeClient;
  };
}

function positiveInt(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : undefined;
}

function positiveNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : undefined;
}

export function sanitizeQuotaLimits(raw?: QuotaLimits | null): QuotaLimits {
  if (!raw || typeof raw !== 'object') return {};
  const qps = positiveInt(raw.qps);
  const rpm = positiveInt(raw.rpm);
  const dailyTokens = positiveInt(raw.dailyTokens);
  const dailyCost = positiveNumber(raw.dailyCost);
  return {
    ...(qps !== undefined ? { qps } : {}),
    ...(rpm !== undefined ? { rpm } : {}),
    ...(dailyTokens !== undefined ? { dailyTokens } : {}),
    ...(dailyCost !== undefined ? { dailyCost } : {}),
  };
}

export function hasAnyQuotaLimit(limits?: QuotaLimits | null): boolean {
  if (!limits) return false;
  return limits.qps !== undefined
    || limits.rpm !== undefined
    || limits.dailyTokens !== undefined
    || limits.dailyCost !== undefined;
}

function sanitizeMap(raw?: Record<string, QuotaLimits>): Record<string, QuotaLimits> {
  const result: Record<string, QuotaLimits> = {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return result;
  for (const [k, v] of Object.entries(raw)) {
    const cleanKey = k.trim();
    if (!cleanKey) continue;
    const cleanLimits = sanitizeQuotaLimits(v);
    if (hasAnyQuotaLimit(cleanLimits)) {
      result[cleanKey] = cleanLimits;
    }
  }
  return result;
}

export function utcDayKey(now = Date.now()): string {
  return new Date(now).toISOString().slice(0, 10);
}

export function nextUtcMidnightIso(now = Date.now()): string {
  const d = new Date(now);
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 1, 0, 0, 0, 0)).toISOString();
}

export function resolveQuotaConfig(config?: Pick<ConfigService, 'get'>): ResolvedQuotaConfig {
  const ai = config?.get<{ quota?: AiQuotaOptions }>('ai');
  const raw = ai?.quota ?? config?.get<AiQuotaOptions>('ai.quota');

  const def = sanitizeQuotaLimits(raw?.default);
  const scopes = sanitizeMap(raw?.scopes);
  const keys = sanitizeMap(raw?.keys);
  const agents = sanitizeMap(raw?.agents);

  const hasRules = hasAnyQuotaLimit(def)
    || Object.keys(scopes).length > 0
    || Object.keys(keys).length > 0
    || Object.keys(agents).length > 0;

  const enabled = raw?.enabled === undefined ? hasRules : raw.enabled === true;
  const driver = raw?.store?.driver === 'redis' ? 'redis' : 'memory';
  const prefix = typeof raw?.store?.prefix === 'string' && raw.store.prefix.trim()
    ? raw.store.prefix.trim()
    : 'flico';

  return {
    enabled,
    default: def,
    scopes,
    keys,
    agents,
    store: {
      driver,
      prefix,
      client: raw?.store?.client,
    },
  };
}
