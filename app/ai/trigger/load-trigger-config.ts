import type { ConfigService } from '../../config/config.service';
import type {
  CronTriggerConfig,
  TriggersOptions,
  WebhookTriggerConfig,
} from './trigger.interface';

export interface ResolvedTriggersConfig {
  enabled: boolean;
  tickIntervalMs: number;
  maxHistory: number;
  cron: CronTriggerConfig[];
  webhooks: WebhookTriggerConfig[];
}

const DEFAULT_TICK_INTERVAL_MS = 30_000;
const DEFAULT_MAX_HISTORY = 200;

function clampInt(value: unknown, fallback: number, min: number, max: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return fallback;
  }
  return Math.min(max, Math.max(min, Math.floor(value)));
}

export function resolveTriggersConfig(config?: Pick<ConfigService, 'get'>): ResolvedTriggersConfig {
  const ai = config?.get<{ triggers?: TriggersOptions }>('ai');
  const raw = ai?.triggers ?? config?.get<TriggersOptions>('ai.triggers');

  const cron = Array.isArray(raw?.cron) ? raw.cron : [];
  const webhooks = Array.isArray(raw?.webhooks) ? raw.webhooks : [];
  const hasDefinitions = cron.length > 0 || webhooks.length > 0;
  const enabled = raw?.enabled !== undefined ? raw.enabled === true : hasDefinitions;

  return {
    enabled,
    tickIntervalMs: clampInt(raw?.tickIntervalMs, DEFAULT_TICK_INTERVAL_MS, 50, 60_000),
    maxHistory: clampInt(raw?.maxHistory, DEFAULT_MAX_HISTORY, 10, 2_000),
    cron,
    webhooks,
  };
}
