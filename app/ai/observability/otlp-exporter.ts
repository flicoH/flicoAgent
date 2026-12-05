import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import type {
  OtelSpan,
  OtelSpanExporter,
  OtlpExporterOptions,
  OtlpExporterStats,
} from './observability.interface';
import { toOtlpExportRequest, type OtlpResourceInfo } from './otel-span';

function isRetryableHttpStatus(status: number): boolean {
  return status === 408 || status === 429 || status >= 500;
}

function parseRetryAfterMs(headerValue: string | null | undefined, maxMs: number): number | undefined {
  if (!headerValue) return undefined;
  const trimmed = headerValue.trim();
  if (/^\d+$/.test(trimmed)) {
    return Math.min(maxMs, Math.max(0, Number(trimmed) * 1000));
  }
  const dateMs = Date.parse(trimmed);
  if (Number.isFinite(dateMs)) {
    return Math.min(maxMs, Math.max(0, dateMs - Date.now()));
  }
  return undefined;
}

function sleepMs(ms: number): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve) => {
    const t = setTimeout(resolve, ms);
    t.unref?.();
  });
}

/**
 * 零依赖 OTLP/HTTP JSON 异步批量 Span 导出器
 * 兼容 OpenTelemetry Collector / Jaeger / Langfuse / Arize Phoenix / Grafana Tempo。
 * 支持临时故障有界指数退避重试、准确丢弃计数，以及可选本地文件持久化缓冲（spoolPath）。
 */
export class OtlpHttpSpanExporter implements OtelSpanExporter {
  private readonly queue: OtelSpan[] = [];
  private timer?: NodeJS.Timeout;
  private inflightFlush?: Promise<void>;
  private closed = false;

  private exportedSpans = 0;
  private droppedSpans = 0;
  private exportErrors = 0;
  private retriedBatches = 0;
  private spooledSpans = 0;
  private lastExportAt?: string;
  private lastError?: string;

  private readonly endpoint: string;
  private readonly headers: Record<string, string>;
  private readonly timeoutMs: number;
  private readonly batchSize: number;
  private readonly flushIntervalMs: number;
  private readonly maxQueueSize: number;
  private readonly maxRetries: number;
  private readonly retryDelayMs: number;
  private readonly maxRetryDelayMs: number;
  private readonly spoolPath?: string;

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
    this.maxRetries = Math.max(0, Math.floor(options.maxRetries ?? 3));
    this.retryDelayMs = Math.max(10, Math.floor(options.retryDelayMs ?? 500));
    this.maxRetryDelayMs = Math.max(this.retryDelayMs, Math.floor(options.maxRetryDelayMs ?? 10_000));
    this.spoolPath = typeof options.spoolPath === 'string' && options.spoolPath.trim()
      ? options.spoolPath.trim()
      : undefined;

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
      if (this.queue.length === 0 && this.spooledSpans === 0) {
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
      ...(this.retriedBatches > 0 ? { retriedBatches: this.retriedBatches } : {}),
      ...(this.spoolPath || this.spooledSpans > 0 ? { spooledSpans: this.spooledSpans } : {}),
      ...(this.lastExportAt ? { lastExportAt: this.lastExportAt } : {}),
      ...(this.lastError ? { lastError: this.lastError } : {}),
    };
  }

  private async loadSpoolSpans(): Promise<OtelSpan[]> {
    if (!this.spoolPath) {
      return [];
    }
    try {
      const raw = await readFile(this.spoolPath, 'utf8');
      const parsed = JSON.parse(raw);
      return Array.isArray(parsed) ? parsed as OtelSpan[] : [];
    } catch {
      return [];
    }
  }

  private async saveSpoolSpans(spans: readonly OtelSpan[]): Promise<void> {
    if (!this.spoolPath) {
      return;
    }
    if (spans.length === 0) {
      this.spooledSpans = 0;
      await unlink(this.spoolPath).catch(() => undefined);
      return;
    }
    let toWrite = [...spans];
    if (toWrite.length > this.maxQueueSize) {
      const overflow = toWrite.length - this.maxQueueSize;
      this.droppedSpans += overflow;
      toWrite = toWrite.slice(overflow);
    }
    await mkdir(dirname(this.spoolPath), { recursive: true });
    const tmpFile = `${this.spoolPath}.tmp.${process.pid}.${Date.now()}`;
    await writeFile(tmpFile, JSON.stringify(toWrite), 'utf8');
    await rename(tmpFile, this.spoolPath);
    this.spooledSpans = toWrite.length;
  }

  private async sendBatchWithRetries(batch: readonly OtelSpan[]): Promise<{
    ok: boolean;
    retryable: boolean;
    errorMessage?: string;
  }> {
    const payload = JSON.stringify(toOtlpExportRequest(batch, this.resource));
    let lastError = 'OTLP export failed';
    let lastRetryable = true;

    for (let attempt = 0; attempt <= this.maxRetries; attempt++) {
      if (attempt > 0) {
        this.retriedBatches++;
      }
      try {
        const response = await this.fetchImpl(this.endpoint, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            ...this.headers,
          },
          body: payload,
          signal: AbortSignal.timeout(this.timeoutMs),
        });
        if (response.ok) {
          await response.body?.cancel?.().catch(() => undefined);
          return { ok: true, retryable: false };
        }
        const status = response.status;
        const retryAfter = parseRetryAfterMs(response.headers?.get?.('retry-after'), this.maxRetryDelayMs);
        await response.body?.cancel?.().catch(() => undefined);
        lastError = `OTLP HTTP ${status}`;
        lastRetryable = isRetryableHttpStatus(status);
        if (!lastRetryable || attempt >= this.maxRetries) {
          return { ok: false, retryable: lastRetryable, errorMessage: lastError };
        }
        const backoff = Math.min(this.maxRetryDelayMs, this.retryDelayMs * (2 ** attempt));
        await sleepMs(retryAfter ?? backoff);
      } catch (error) {
        lastError = error instanceof Error ? error.message : String(error);
        lastRetryable = true;
        if (attempt >= this.maxRetries) {
          return { ok: false, retryable: true, errorMessage: lastError };
        }
        const backoff = Math.min(this.maxRetryDelayMs, this.retryDelayMs * (2 ** attempt));
        await sleepMs(backoff);
      }
    }

    return { ok: false, retryable: lastRetryable, errorMessage: lastError };
  }

  private async drainQueue(): Promise<void> {
    const spooled = await this.loadSpoolSpans();
    const pendingToSend: OtelSpan[] = [...spooled];
    while (this.queue.length > 0) {
      pendingToSend.push(this.queue.shift()!);
    }
    if (pendingToSend.length === 0) {
      return;
    }

    const failedForSpool: OtelSpan[] = [];
    for (let i = 0; i < pendingToSend.length; i += this.batchSize) {
      const batch = pendingToSend.slice(i, i + this.batchSize);
      const outcome = await this.sendBatchWithRetries(batch);
      if (outcome.ok) {
        this.exportedSpans += batch.length;
        this.lastExportAt = new Date().toISOString();
        continue;
      }

      this.exportErrors++;
      this.lastError = outcome.errorMessage ?? 'OTLP export failed';
      if (this.spoolPath && outcome.retryable) {
        failedForSpool.push(...batch);
      } else {
        this.droppedSpans += batch.length;
      }
    }

    if (this.spoolPath) {
      try {
        await this.saveSpoolSpans(failedForSpool);
      } catch {
        // 持久化缓冲自身落盘失败时诚实计入 droppedSpans，避免静默丢失
        this.droppedSpans += failedForSpool.length;
        this.spooledSpans = 0;
      }
    }
  }
}
