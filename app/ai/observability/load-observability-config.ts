import type { ConfigService } from '../../config/config.service';
import type {
  ObservabilityOptions,
  OtelSpanExporter,
  OtelSpanExporterInput,
  ResolvedObservabilityConfig,
} from './observability.interface';

const DEFAULT_SERVICE_NAME = 'flico-agent';
const DEFAULT_SERVICE_VERSION = '1.0.6';
const DEFAULT_OTLP_TIMEOUT_MS = 10_000;
const DEFAULT_OTLP_BATCH_SIZE = 32;
const DEFAULT_OTLP_FLUSH_INTERVAL_MS = 5_000;
const DEFAULT_OTLP_MAX_QUEUE_SIZE = 1_000;
const DEFAULT_OTLP_MAX_RETRIES = 3;
const DEFAULT_OTLP_RETRY_DELAY_MS = 500;
const DEFAULT_OTLP_MAX_RETRY_DELAY_MS = 10_000;
const DEFAULT_MAX_RECENT_SPANS = 200;
const DEFAULT_PROMETHEUS_PREFIX = 'flico_agent';

function clampInt(value: unknown, fallback: number, min: number, max: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return fallback;
  }
  return Math.min(max, Math.max(min, Math.floor(value)));
}

function clampRate(value: unknown, fallback: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return fallback;
  }
  return Math.min(1, Math.max(0, value));
}

function normalizeExporter(input?: OtelSpanExporterInput): OtelSpanExporter | undefined {
  if (!input) {
    return undefined;
  }
  if (typeof input === 'function') {
    return { export: input };
  }
  if (typeof input === 'object' && typeof input.export === 'function') {
    return input;
  }
  return undefined;
}

function sanitizePrometheusPrefix(value: unknown): string {
  if (typeof value !== 'string' || !value.trim()) {
    return DEFAULT_PROMETHEUS_PREFIX;
  }
  const cleaned = value.trim().replace(/[^a-zA-Z0-9_]/g, '_');
  return /^[a-zA-Z_]/.test(cleaned) ? cleaned : `_${cleaned}`;
}

export function resolveObservabilityConfig(
  config?: Pick<ConfigService, 'get'>,
): ResolvedObservabilityConfig {
  const ai = config?.get<{ observability?: ObservabilityOptions }>('ai');
  const raw = ai?.observability ?? config?.get<ObservabilityOptions>('ai.observability');

  const exporter = normalizeExporter(raw?.exporter);
  const otlpEndpoint = typeof raw?.otlp?.endpoint === 'string' && raw.otlp.endpoint.trim()
    ? raw.otlp.endpoint.trim()
    : undefined;

  const hasSignal = Boolean(
    otlpEndpoint
    || exporter
    || raw?.prometheus?.enabled === true,
  );
  const enabled = raw?.enabled !== undefined ? raw.enabled === true : hasSignal;

  const headers: Record<string, string> = {};
  if (raw?.otlp?.headers && typeof raw.otlp.headers === 'object') {
    for (const [k, v] of Object.entries(raw.otlp.headers)) {
      if (typeof k === 'string' && k.trim() && typeof v === 'string') {
        headers[k.trim()] = v;
      }
    }
  }

  const serviceName = typeof raw?.serviceName === 'string' && raw.serviceName.trim()
    ? raw.serviceName.trim()
    : DEFAULT_SERVICE_NAME;
  const serviceVersion = typeof raw?.serviceVersion === 'string' && raw.serviceVersion.trim()
    ? raw.serviceVersion.trim()
    : DEFAULT_SERVICE_VERSION;
  const environment = typeof raw?.environment === 'string' && raw.environment.trim()
    ? raw.environment.trim()
    : undefined;

  return {
    enabled,
    serviceName,
    serviceVersion,
    ...(environment ? { environment } : {}),
    captureContent: raw?.captureContent === true,
    sampleRate: clampRate(raw?.sampleRate, 1),
    maxRecentSpans: clampInt(raw?.maxRecentSpans, DEFAULT_MAX_RECENT_SPANS, 10, 2000),
    ...(otlpEndpoint ? {
      otlp: {
        endpoint: otlpEndpoint,
        headers,
        timeoutMs: clampInt(raw?.otlp?.timeoutMs, DEFAULT_OTLP_TIMEOUT_MS, 500, 60_000),
        batchSize: clampInt(raw?.otlp?.batchSize, DEFAULT_OTLP_BATCH_SIZE, 1, 500),
        flushIntervalMs: clampInt(raw?.otlp?.flushIntervalMs, DEFAULT_OTLP_FLUSH_INTERVAL_MS, 200, 60_000),
        maxQueueSize: clampInt(raw?.otlp?.maxQueueSize, DEFAULT_OTLP_MAX_QUEUE_SIZE, 10, 10_000),
        maxRetries: clampInt(raw?.otlp?.maxRetries, DEFAULT_OTLP_MAX_RETRIES, 0, 10),
        retryDelayMs: clampInt(raw?.otlp?.retryDelayMs, DEFAULT_OTLP_RETRY_DELAY_MS, 10, 60_000),
        maxRetryDelayMs: clampInt(raw?.otlp?.maxRetryDelayMs, DEFAULT_OTLP_MAX_RETRY_DELAY_MS, 50, 300_000),
        ...(typeof raw?.otlp?.spoolPath === 'string' && raw.otlp.spoolPath.trim()
          ? { spoolPath: raw.otlp.spoolPath.trim() }
          : {}),
      },
    } : {}),
    prometheus: {
      enabled: raw?.prometheus?.enabled !== undefined ? raw.prometheus.enabled === true : enabled,
      prefix: sanitizePrometheusPrefix(raw?.prometheus?.prefix),
    },
    ...(exporter ? { exporter } : {}),
  };
}
