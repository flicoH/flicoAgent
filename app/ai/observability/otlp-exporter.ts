import type {
  OtelSpan,
  OtelSpanExporter,
  OtlpExporterOptions,
  OtlpExporterStats,
} from './observability.interface';
import { toOtlpExportRequest, type OtlpResourceInfo } from './otel-span';

/**
 * 零依赖 OTLP/HTTP JSON 异步批量 Span 导出器
 * 兼容 OpenTelemetry Collector / Jaeger / Langfuse / Arize Phoenix / Grafana Tempo。
 */
export class OtlpHttpSpanExporter implements OtelSpanExporter {
  private readonly queue: OtelSpan[] = [];
  private timer?: NodeJS.Timeout;
  private inflightFlush?: Promise<void>;
  private closed = false;

  private exportedSpans = 0;
  private droppedSpans = 0;
  private exportErrors = 0;
  private lastExportAt?: string;
  private lastError?: string;

  private readonly endpoint: string;
  private readonly headers: Record<string, string>;
  private readonly timeoutMs: number;
  private readonly batchSize: number;
  private readonly flushIntervalMs: number;
  private readonly maxQueueSize: number;

  constructor(
    options: Required<Pick<OtlpExporterOptions, 'endpoint'>> & OtlpExporterOptions,
    private readonly resource: OtlpResourceInfo,
    private readonly fetchImpl: typeof fetch = globalThis.fetch,
  ) {
    this.endpoint = options.endpoint;
    this.headers = { ...(options.headers ?? {}) };
    this.timeoutMs = options.timeoutMs ?? 10_000;
    this.batchSize = options.batchSize ?? 32;
    this.flushIntervalMs = options.flushIntervalMs ?? 5_000;
    this.maxQueueSize = options.maxQueueSize ?? 1_000;

    this.timer = setInterval(() => {
      void this.flush();
    }, this.flushIntervalMs);
    this.timer.unref();
  }

  export(spans: readonly OtelSpan[]): void {
    if (this.closed || !spans.length) {
      return;
    }
    for (const span of spans) {
      if (this.queue.length >= this.maxQueueSize) {
        this.queue.shift();
        this.droppedSpans++;
      }
      this.queue.push(span);
    }
    if (this.queue.length >= this.batchSize) {
      void this.flush();
    }
  }

  async flush(): Promise<void> {
    if (this.inflightFlush) {
      await this.inflightFlush;
      if (this.queue.length === 0) {
        return;
      }
    }
    const run = this.drainQueue();
    this.inflightFlush = run;
    try {
      await run;
    } finally {
      if (this.inflightFlush === run) {
        this.inflightFlush = undefined;
      }
    }
  }

  async shutdown(): Promise<void> {
    this.closed = true;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
    await this.flush();
  }

  getStats(): OtlpExporterStats {
    return {
      exportedSpans: this.exportedSpans,
      droppedSpans: this.droppedSpans,
      exportErrors: this.exportErrors,
      pendingSpans: this.queue.length,
      ...(this.lastExportAt ? { lastExportAt: this.lastExportAt } : {}),
      ...(this.lastError ? { lastError: this.lastError } : {}),
    };
  }

  private async drainQueue(): Promise<void> {
    while (this.queue.length > 0) {
      const batch = this.queue.splice(0, this.batchSize);
      const payload = toOtlpExportRequest(batch, this.resource);
      try {
        const response = await this.fetchImpl(this.endpoint, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            ...this.headers,
          },
          body: JSON.stringify(payload),
          signal: AbortSignal.timeout(this.timeoutMs),
        });
        if (!response.ok) {
          this.exportErrors++;
          this.lastError = `OTLP HTTP ${response.status}`;
          await response.body?.cancel?.().catch(() => undefined);
          continue;
        }
        await response.body?.cancel?.().catch(() => undefined);
        this.exportedSpans += batch.length;
        this.lastExportAt = new Date().toISOString();
      } catch (error) {
        this.exportErrors++;
        this.lastError = error instanceof Error ? error.message : String(error);
      }
    }
  }
}
