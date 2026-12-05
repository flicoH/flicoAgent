import type { Response } from 'express';
import type { AiRuntimeSseOptions } from '../../../config/bootstrap-options';
import type { ConfigService } from '../../../config/config.service';
import type { RunSubscriptionEvent } from '../services/run-subscription.service';

export type SseCloseReason = 'end' | 'client_disconnect' | 'slow_client' | 'error';

/** SSE 缓冲、心跳和关闭通知选项，供单个 HTTP 连接使用。 */
export interface SseStreamOptions extends AiRuntimeSseOptions {
  heartbeatMs?: number;
  onClose?: (reason: SseCloseReason) => void;
}

/** 解析后的续传位置及最后状态，供去重和终态恢复使用。 */
export interface ParsedSseResumeCursor {
  after: number;
  lastStatus?: string;
  wasDone?: boolean;
}

const DEFAULT_HEARTBEAT_MS = 15_000;
const DEFAULT_MAX_BUFFERED_EVENTS = 256;
const DEFAULT_MAX_BUFFERED_BYTES = 2 * 1024 * 1024;
const DEFAULT_DRAIN_TIMEOUT_MS = 15_000;
const MAX_AFTER_SEQUENCE = 1_000_000;

/** 读取 SSE 配置，仅保留有效的正数限制值。 */
export function resolveSseStreamOptions(config?: Pick<ConfigService, 'get'>): AiRuntimeSseOptions {
  const raw = config?.get<AiRuntimeSseOptions>('ai.runtime.sse');
  if (!raw || typeof raw !== 'object') {
    return {};
  }
  return {
    ...(typeof raw.maxBufferedEvents === 'number' && raw.maxBufferedEvents > 0
      ? { maxBufferedEvents: Math.floor(raw.maxBufferedEvents) }
      : {}),
    ...(typeof raw.maxBufferedBytes === 'number' && raw.maxBufferedBytes > 0
      ? { maxBufferedBytes: Math.floor(raw.maxBufferedBytes) }
      : {}),
    ...(typeof raw.drainTimeoutMs === 'number' && raw.drainTimeoutMs > 0
      ? { drainTimeoutMs: Math.floor(raw.drainTimeoutMs) }
      : {}),
    ...(typeof raw.retryMs === 'number' && raw.retryMs > 0
      ? { retryMs: Math.floor(raw.retryMs) }
      : {}),
  };
}

/**
 * 解析标准 SSE Last-Event-ID 与查询游标 after：
 * 支持 `"3"`、`"step:3"`、`"3:status:waiting_approval"`、`"3:done"` 等格式。
 */
export function parseSseResumeCursor(lastEventId: unknown, queryAfter: number): ParsedSseResumeCursor {
  const fallback = Math.max(0, Math.min(MAX_AFTER_SEQUENCE, Math.floor(queryAfter || 0)));
  const raw = Array.isArray(lastEventId) ? lastEventId[0] : lastEventId;
  if (typeof raw !== 'string') {
    return { after: fallback };
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    return { after: fallback };
  }

  if (/^\d+$/.test(trimmed)) {
    const seq = Number(trimmed);
    if (Number.isSafeInteger(seq) && seq >= 0 && seq <= MAX_AFTER_SEQUENCE) {
      return { after: seq };
    }
    return { after: fallback };
  }

  const stepMatch = trimmed.match(/^step:(\d+)$/);
  if (stepMatch) {
    const seq = Number(stepMatch[1]);
    if (Number.isSafeInteger(seq) && seq >= 0 && seq <= MAX_AFTER_SEQUENCE) {
      return { after: seq };
    }
  }

  const compositeMatch = trimmed.match(/^(\d+):(start|done|status:([a-z_]+))$/);
  if (compositeMatch) {
    const seq = Number(compositeMatch[1]);
    if (Number.isSafeInteger(seq) && seq >= 0 && seq <= MAX_AFTER_SEQUENCE) {
      return {
        after: seq,
        ...(compositeMatch[3] ? { lastStatus: compositeMatch[3] } : {}),
        ...(compositeMatch[2] === 'done' ? { wasDone: true } : {}),
      };
    }
  }

  return { after: fallback };
}

/** 为步骤和状态生成可续传的事件 ID；状态变化不增加步骤序号。 */
export function formatRunSseEventId(
  event: RunSubscriptionEvent,
  lastStepSeq: number,
): { id: string; nextStepSeq: number } {
  if (event.id) {
    if (event.event === 'step') {
      const data = event.data as { sequence?: number } | undefined;
      const seq = typeof data?.sequence === 'number' ? data.sequence : lastStepSeq + 1;
      return { id: event.id, nextStepSeq: Math.max(lastStepSeq, seq) };
    }
    return { id: event.id, nextStepSeq: lastStepSeq };
  }
  if (event.event === 'step') {
    const data = event.data as { sequence?: number } | undefined;
    const seq = typeof data?.sequence === 'number' ? data.sequence : lastStepSeq + 1;
    return { id: String(seq), nextStepSeq: Math.max(lastStepSeq, seq) };
  }
  if (event.event === 'start') {
    return { id: `${lastStepSeq}:start`, nextStepSeq: lastStepSeq };
  }
  if (event.event === 'done') {
    return { id: `${lastStepSeq}:done`, nextStepSeq: lastStepSeq };
  }
  const status = (event.data as { status?: string } | undefined)?.status ?? 'unknown';
  return { id: `${lastStepSeq}:status:${status}`, nextStepSeq: lastStepSeq };
}

/** 待发送帧及其字节开销；resolve 用于通知等待发送结果的调用方。 */
interface QueuedSseFrame {
  chunk: string;
  bytes: number;
  resolve: (ok: boolean) => void;
}

/**
 * 支持 HTTP 背压、标准 SSE `id` 游标与慢客户端自动断开清理的 SSE 流写入器。
 */
export class SseStreamWriter {
  private readonly heartbeatMs: number;
  private readonly maxBufferedEvents: number;
  private readonly maxBufferedBytes: number;
  private readonly drainTimeoutMs: number;
  private readonly retryMs?: number;
  private readonly onClose?: (reason: SseCloseReason) => void;

  private readonly queue: QueuedSseFrame[] = [];
  private bufferedBytes = 0;
  private sequenceCounter = 0;
  private initialized = false;
  private closed = false;
  private waitingForDrain = false;
  private flushing = false;
  private ending = false;
  private heartbeatTimer?: NodeJS.Timeout;
  private drainTimer?: NodeJS.Timeout;
  private onResponseDrain?: () => void;
  private onResponseClose?: () => void;
  private onResponseError?: () => void;
  private idleWaiters: Array<() => void> = [];

  constructor(
    private readonly response: Response,
    options: SseStreamOptions = {},
  ) {
    this.heartbeatMs = typeof options.heartbeatMs === 'number' && options.heartbeatMs > 0
      ? Math.floor(options.heartbeatMs)
      : DEFAULT_HEARTBEAT_MS;
    this.maxBufferedEvents = typeof options.maxBufferedEvents === 'number' && options.maxBufferedEvents >= 1
      ? Math.floor(options.maxBufferedEvents)
      : DEFAULT_MAX_BUFFERED_EVENTS;
    this.maxBufferedBytes = typeof options.maxBufferedBytes === 'number' && options.maxBufferedBytes >= 1024
      ? Math.floor(options.maxBufferedBytes)
      : DEFAULT_MAX_BUFFERED_BYTES;
    this.drainTimeoutMs = typeof options.drainTimeoutMs === 'number' && options.drainTimeoutMs >= 10
      ? Math.floor(options.drainTimeoutMs)
      : DEFAULT_DRAIN_TIMEOUT_MS;
    this.retryMs = typeof options.retryMs === 'number' && options.retryMs > 0
      ? Math.floor(options.retryMs)
      : undefined;
    this.onClose = options.onClose;
  }

  /** 判断连接是否已经关闭或不再接受写入。 */
  isClosed(): boolean {
    return this.closed || this.response.writableEnded || Boolean((this.response as { destroyed?: boolean }).destroyed);
  }

  /** 返回尚未发送的帧数，用于缓冲状态检查。 */
  getBufferedCount(): number {
    return this.queue.length;
  }

  /** 返回当前排队帧占用的字节数。 */
  getBufferedBytes(): number {
    return this.bufferedBytes;
  }

  /** 初始化 SSE 响应头及心跳；重复调用不会重复建立连接状态。 */
  init(): void {
    if (this.initialized || this.isClosed()) {
      return;
    }
    this.initialized = true;
    this.response.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    this.response.setHeader('Cache-Control', 'no-cache');
    this.response.setHeader('Connection', 'keep-alive');
    this.response.setHeader('X-Accel-Buffering', 'no');
    this.response.flushHeaders?.();

    this.onResponseClose = () => {
      if (!this.closed) {
        this.close('client_disconnect');
      }
    };
    this.onResponseError = () => {
      if (!this.closed) {
        this.close('error');
      }
    };
    this.response.on('close', this.onResponseClose);
    this.response.on('error', this.onResponseError);

    if (this.retryMs !== undefined) {
      this.enqueueRawFrame(`retry: ${this.retryMs}\n\n`);
    }

    this.heartbeatTimer = setInterval(() => {
      if (this.isClosed() || this.waitingForDrain || this.ending) {
        return;
      }
      if (this.queue.length > 0) {
        return;
      }
      const canContinue = this.response.write(': heartbeat\n\n');
      if (!canContinue) {
        this.waitingForDrain = true;
        void this.waitForDrain().then((drained) => {
          this.waitingForDrain = false;
          if (drained && !this.isClosed() && this.queue.length > 0) {
            void this.flushQueue();
          }
        });
      }
    }, this.heartbeatMs);
    this.heartbeatTimer.unref?.();
  }

  /** 将事件入队并等待发送结果，允许生产者响应背压或连接关闭。 */
  writeEvent(event: string, data: unknown, options?: { id?: string | number }): Promise<boolean> {
    if (this.isClosed()) {
      return Promise.resolve(false);
    }
    if (!this.initialized) {
      this.init();
    }
    const frame = this.formatFrame(event, data, options?.id);
    return new Promise<boolean>((resolve) => {
      if (!this.enqueueFrameWithResolver(frame, resolve)) {
        resolve(false);
      }
    });
  }

  /** 将事件交给连接队列，供无需同步等待的订阅通知使用。 */
  enqueueEvent(event: string, data: unknown, options?: { id?: string | number }): boolean {
    if (this.isClosed()) {
      return false;
    }
    if (!this.initialized) {
      this.init();
    }
    const frame = this.formatFrame(event, data, options?.id);
    return this.enqueueFrameWithResolver(frame, () => undefined);
  }

  /** 等待已排队事件发送完毕后结束响应。 */
  async flushAndEnd(): Promise<void> {
    if (this.closed) {
      return;
    }
    this.ending = true;
    if (this.queue.length > 0 || this.flushing || this.waitingForDrain) {
      await Promise.race([
        new Promise<void>((resolve) => {
          this.idleWaiters.push(resolve);
        }),
        new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, this.drainTimeoutMs);
          timer.unref?.();
        }),
      ]);
    }
    if (!this.closed) {
      if (!this.response.writableEnded && !(this.response as { destroyed?: boolean }).destroyed) {
        this.response.end();
      }
      this.close('end');
    }
  }

  /** 关闭连接并清理心跳、排队等待者和背压计时器。 */
  close(reason: SseCloseReason = 'end'): void {
    if (this.closed) {
      return;
    }
    this.closed = true;
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = undefined;
    }
    if (this.drainTimer) {
      clearTimeout(this.drainTimer);
      this.drainTimer = undefined;
    }
    if (this.onResponseDrain) {
      this.response.off?.('drain', this.onResponseDrain);
      this.response.removeListener?.('drain', this.onResponseDrain);
      this.onResponseDrain = undefined;
    }
    if (this.onResponseClose) {
      this.response.off?.('close', this.onResponseClose);
      this.response.removeListener?.('close', this.onResponseClose);
      this.onResponseClose = undefined;
    }
    if (this.onResponseError) {
      this.response.off?.('error', this.onResponseError);
      this.response.removeListener?.('error', this.onResponseError);
      this.onResponseError = undefined;
    }

    while (this.queue.length > 0) {
      const item = this.queue.shift()!;
      item.resolve(false);
    }
    this.bufferedBytes = 0;
    this.resolveIdleWaiters();

    if (reason === 'slow_client') {
      if (typeof (this.response as { destroy?: () => void }).destroy === 'function') {
        (this.response as { destroy: () => void }).destroy();
      } else if (!this.response.writableEnded) {
        this.response.end();
      }
    }

    this.onClose?.(reason);
  }

  /** 将事件名、ID 和 JSON 数据编码为标准 SSE 帧。 */
  private formatFrame(event: string, data: unknown, explicitId?: string | number): string {
    const id = explicitId !== undefined ? String(explicitId) : String(++this.sequenceCounter);
    return `id: ${id}\nevent: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  }

  /** 将已编码帧送入队列，用于心跳和协议控制数据。 */
  private enqueueRawFrame(chunk: string): boolean {
    return this.enqueueFrameWithResolver(chunk, () => undefined);
  }

  /** 检查缓冲上限并登记发送完成回调，超限时关闭慢客户端。 */
  private enqueueFrameWithResolver(chunk: string, resolve: (ok: boolean) => void): boolean {
    if (this.isClosed()) {
      return false;
    }
    const bytes = Buffer.byteLength(chunk, 'utf8');
    if (this.queue.length + 1 > this.maxBufferedEvents || this.bufferedBytes + bytes > this.maxBufferedBytes) {
      this.close('slow_client');
      return false;
    }
    this.queue.push({ chunk, bytes, resolve });
    this.bufferedBytes += bytes;
    void this.flushQueue();
    return true;
  }

  /** 按序发送队列；底层 write 返回 false 时等待 drain，避免无界缓冲。 */
  private async flushQueue(): Promise<void> {
    if (this.flushing || this.closed) {
      return;
    }
    this.flushing = true;
    try {
      while (!this.closed && this.queue.length > 0) {
        if (this.isClosed()) {
          this.close('client_disconnect');
          break;
        }
        const item = this.queue[0];
        let canContinue = true;
        try {
          canContinue = this.response.write(item.chunk);
        } catch {
          this.close('error');
          break;
        }
        this.queue.shift();
        this.bufferedBytes = Math.max(0, this.bufferedBytes - item.bytes);
        item.resolve(true);

        if (!canContinue) {
          this.waitingForDrain = true;
          const drained = await this.waitForDrain();
          this.waitingForDrain = false;
          if (!drained) {
            break;
          }
        }
      }
    } finally {
      this.flushing = false;
      if (this.queue.length === 0) {
        this.resolveIdleWaiters();
      }
    }
  }

  /** 等待响应恢复可写，超过配置时限则关闭慢客户端。 */
  private waitForDrain(): Promise<boolean> {
    if (this.isClosed()) {
      return Promise.resolve(false);
    }
    return new Promise<boolean>((resolve) => {
      let settled = false;
      const finish = (ok: boolean) => {
        if (settled) return;
        settled = true;
        if (this.drainTimer) {
          clearTimeout(this.drainTimer);
          this.drainTimer = undefined;
        }
        if (this.onResponseDrain) {
          this.response.off?.('drain', this.onResponseDrain);
          this.response.removeListener?.('drain', this.onResponseDrain);
          this.onResponseDrain = undefined;
        }
        resolve(ok);
      };

      this.onResponseDrain = () => finish(true);
      this.response.once('drain', this.onResponseDrain);

      this.drainTimer = setTimeout(() => {
        this.close('slow_client');
        finish(false);
      }, this.drainTimeoutMs);
      this.drainTimer.unref?.();
    });
  }

  /** 队列清空后唤醒等待刷新完成的调用方。 */
  private resolveIdleWaiters(): void {
    if (this.idleWaiters.length === 0) return;
    const waiters = this.idleWaiters.splice(0, this.idleWaiters.length);
    for (const wake of waiters) {
      wake();
    }
  }
}
