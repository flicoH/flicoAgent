import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Inject,
  Injectable,
  NotFoundException,
  OnModuleDestroy,
  OnModuleInit,
  Optional,
  UnauthorizedException,
} from '@nestjs/common';
import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { ConfigService } from '../../config/config.service';
import type { AgentRunAccess } from '../contracts';
import { validateRagFilter } from '../rag/internal/metadata-filter';
import { LangGraphOrchestratorService } from '../runtime/langgraph/langgraph-orchestrator.service';
import { matchesCron, nextCronDate, parseCronExpression, type ParsedCronExpression } from './cron-parser';
import { resolveTriggersConfig, type ResolvedTriggersConfig } from './load-trigger-config';
import { InMemoryTriggerStore, TRIGGER_STORE, type TriggerStore } from './trigger-store';
import type {
  CronTriggerConfig,
  PublicCronTrigger,
  PublicWebhookTrigger,
  TriggerConfigSummary,
  TriggerExecutionRecord,
  TriggerRuntimeAccess,
  WebhookTriggerConfig,
} from './trigger.interface';

const TRIGGER_ID_PATTERN = /^[a-zA-Z0-9_-]{1,80}$/;
const TERMINAL_RUN_STATUSES = new Set(['succeeded', 'failed', 'cancelled', 'interrupted']);

interface InternalCronTrigger {
  config: CronTriggerConfig;
  parsed: ParsedCronExpression;
  source: 'static' | 'dynamic';
  pendingSubmissions: number;
  activeRunIds: Set<string>;
  runUnsubscribers: Map<string, () => void>;
  lastMinuteKey?: string;
  lastTriggeredAt?: string;
}

interface InternalWebhookTrigger {
  config: WebhookTriggerConfig;
  source: 'static' | 'dynamic';
  lastTriggeredAt?: string;
}

function getPathValue(obj: unknown, path: string): unknown {
  if (!obj || typeof obj !== 'object') return undefined;
  let current: unknown = obj;
  for (const segment of path.split('.')) {
    if (!segment || !current || typeof current !== 'object') {
      return undefined;
    }
    current = (current as Record<string, unknown>)[segment];
  }
  return current;
}

function renderTemplate(template: string, payload: unknown, eventName?: string): string {
  return template.replace(/\{\{\s*([a-zA-Z0-9_.-]+)\s*\}\}/g, (_match, expr: string) => {
    if (expr === 'event') return eventName ?? '';
    if (expr === 'body' || expr === 'payload') {
      return typeof payload === 'string' ? payload : JSON.stringify(payload ?? {});
    }
    const keyPath = expr.startsWith('payload.') ? expr.slice('payload.'.length) : expr;
    const val = getPathValue(payload, keyPath);
    if (val === undefined || val === null) return '';
    return typeof val === 'string' ? val : JSON.stringify(val);
  });
}

function minuteKey(date: Date): string {
  return `${date.getFullYear()}-${date.getMonth() + 1}-${date.getDate()}T${date.getHours()}:${date.getMinutes()}`;
}

function normalizeHeaderLookup(headers: Record<string, string | string[] | undefined>): Record<string, string | undefined> {
  const normalized: Record<string, string | undefined> = {};
  for (const [k, v] of Object.entries(headers)) {
    const lower = k.toLowerCase();
    normalized[lower] = Array.isArray(v) ? v[0] : v;
  }
  return normalized;
}

function verifyWebhookHmac(
  secret: string,
  rawBody: string | Buffer,
  providedHeader: string | undefined,
  signaturePrefix?: string,
): boolean {
  if (!providedHeader || typeof providedHeader !== 'string') {
    return false;
  }
  let candidate = providedHeader.trim();
  if (signaturePrefix) {
    if (!candidate.startsWith(signaturePrefix)) {
      return false;
    }
    candidate = candidate.slice(signaturePrefix.length).trim();
  } else if (candidate.toLowerCase().startsWith('sha256=')) {
    candidate = candidate.slice('sha256='.length).trim();
  }
  if (!/^[0-9a-f]{64}$/i.test(candidate)) {
    return false;
  }
  const expected = createHmac('sha256', secret).update(rawBody).digest();
  const actual = Buffer.from(candidate, 'hex');
  return expected.length === actual.length && timingSafeEqual(expected, actual);
}

/**
 * 定时任务（Cron）与 Webhook 事件自动化触发服务 (TriggerService)
 */
@Injectable()
export class TriggerService implements OnModuleInit, OnModuleDestroy {
  private readonly resolved: ResolvedTriggersConfig;
  private readonly cronTriggers = new Map<string, InternalCronTrigger>();
  private readonly webhookTriggers = new Map<string, InternalWebhookTrigger>();
  private readonly history: TriggerExecutionRecord[] = [];
  private readonly triggerStore: TriggerStore;
  private readonly pendingWrites = new Set<Promise<void>>();
  private persistenceError?: Error;
  private timer?: NodeJS.Timeout;

  constructor(
    private readonly config: ConfigService,
    private readonly orchestrator: LangGraphOrchestratorService,
    @Optional() @Inject(TRIGGER_STORE) triggerStore?: TriggerStore,
  ) {
    this.triggerStore = triggerStore ?? new InMemoryTriggerStore();
    this.resolved = resolveTriggersConfig(this.config);
    for (const item of this.resolved.cron) {
      this.registerCronInternal(item, 'static');
    }
    for (const item of this.resolved.webhooks) {
      this.registerWebhookInternal(item, 'static');
    }
  }

  async onModuleInit(): Promise<void> {
    await this.syncFromStore().catch(() => undefined);
    if (this.resolved.enabled || this.cronTriggers.size > 0) {
      this.startScheduler();
    }
  }

  async onModuleDestroy(): Promise<void> {
    this.stopScheduler();
    for (const trigger of this.cronTriggers.values()) {
      this.clearTrackedRuns(trigger);
    }
    await this.flushPersistence();
  }

  /** 等待当前后台写入结束，并将记录到的持久化错误交给调用方处理。 */
  async flushPersistence(): Promise<void> {
    while (this.pendingWrites.size > 0) await Promise.allSettled([...this.pendingWrites]);
    const error = this.persistenceError;
    this.persistenceError = undefined;
    if (error) throw error;
  }

  /** 刷新动态配置和历史，同时保留代码声明的静态触发器。 */
  async syncFromStore(): Promise<void> {
    await this.flushPersistence();
    const state = await this.triggerStore.loadState();

    const persistedCronIds = new Set<string>();
    for (const entry of state.cron) {
      const existing = this.cronTriggers.get(entry.config.id);
      if (existing && existing.source === 'static') {
        if (entry.lastTriggeredAt && (!existing.lastTriggeredAt || entry.lastTriggeredAt > existing.lastTriggeredAt)) {
          existing.lastTriggeredAt = entry.lastTriggeredAt;
        }
        continue;
      }
      persistedCronIds.add(entry.config.id);
      this.registerCronInternal(entry.config, 'dynamic');
      const registered = this.cronTriggers.get(entry.config.id);
      if (registered && entry.lastTriggeredAt) {
        registered.lastTriggeredAt = entry.lastTriggeredAt;
      }
    }
    for (const [id, trigger] of this.cronTriggers.entries()) {
      if (trigger.source === 'dynamic' && !persistedCronIds.has(id)) {
        this.clearTrackedRuns(trigger);
        this.cronTriggers.delete(id);
      }
    }

    const persistedWebhookIds = new Set<string>();
    for (const entry of state.webhooks) {
      const existing = this.webhookTriggers.get(entry.config.id);
      if (existing && existing.source === 'static') {
        if (entry.lastTriggeredAt && (!existing.lastTriggeredAt || entry.lastTriggeredAt > existing.lastTriggeredAt)) {
          existing.lastTriggeredAt = entry.lastTriggeredAt;
        }
        continue;
      }
      persistedWebhookIds.add(entry.config.id);
      this.registerWebhookInternal(entry.config, 'dynamic');
      const registered = this.webhookTriggers.get(entry.config.id);
      if (registered && entry.lastTriggeredAt) {
        registered.lastTriggeredAt = entry.lastTriggeredAt;
      }
    }
    for (const [id, trigger] of this.webhookTriggers.entries()) {
      if (trigger.source === 'dynamic' && !persistedWebhookIds.has(id)) {
        this.webhookTriggers.delete(id);
      }
    }

    if (state.history.length > 0 || this.history.length > 0) {
      const merged = new Map<string, TriggerExecutionRecord>();
      for (const item of state.history) {
        merged.set(item.executionId, item);
      }
      for (const item of this.history) {
        merged.set(item.executionId, item);
      }
      const ordered = [...merged.values()].sort((a, b) => Date.parse(a.startedAt) - Date.parse(b.startedAt));
      const trimmed = ordered.slice(-this.resolved.maxHistory);
      this.history.length = 0;
      this.history.push(...trimmed);
    }
  }

  /** 跟踪触发时间或审计等后台写入，将失败留给 flushPersistence 报告。 */
  private trackWrite(task: Promise<unknown>): void {
    const tracked = task.then(() => undefined, error => {
      this.persistenceError ??= error instanceof Error ? error : new Error(String(error));
    }).finally(() => {
      this.pendingWrites.delete(tracked);
    });
    this.pendingWrites.add(tracked);
  }

  isEnabled(): boolean {
    return this.resolved.enabled || this.cronTriggers.size > 0 || this.webhookTriggers.size > 0;
  }

  getPublicSummary(): TriggerConfigSummary {
    return {
      enabled: this.isEnabled(),
      cronCount: this.cronTriggers.size,
      webhookCount: this.webhookTriggers.size,
    };
  }

  startScheduler(): void {
    if (this.timer) return;
    this.timer = setInterval(() => {
      void this.tick(new Date());
    }, this.resolved.tickIntervalMs);
    this.timer.unref();
  }

  stopScheduler(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
  }

  /**
   * 检查当前时刻命中的所有 Cron 触发器并执行（通过共享 TriggerStore 唯一执行键去重，支持多副本竞争不重复触发）
   */
  async tick(now: Date = new Date()): Promise<TriggerExecutionRecord[]> {
    await this.syncFromStore().catch(() => undefined);
    const key = minuteKey(now);
    const fired: TriggerExecutionRecord[] = [];
    for (const trigger of this.cronTriggers.values()) {
      if (trigger.config.enabled === false) continue;
      if (trigger.lastMinuteKey === key) continue;
      if (!matchesCron(trigger.parsed, now)) continue;
      const claimed = await this.triggerStore.claimCronSlot(trigger.config.id, key, 120_000);
      trigger.lastMinuteKey = key;
      if (!claimed) continue;
      const record = await this.executeCronTrigger(trigger);
      fired.push(record);
    }
    return fired;
  }

  listTriggers(access?: TriggerRuntimeAccess): {
    cron: PublicCronTrigger[];
    webhooks: PublicWebhookTrigger[];
  } {
    const canSee = (scope?: string) => !access || access.admin === true || scope === access.scope;

    const cron: PublicCronTrigger[] = [];
    for (const item of this.cronTriggers.values()) {
      if (!canSee(item.config.scope)) continue;
      const next = item.config.enabled === false ? null : nextCronDate(item.parsed);
      cron.push({
        id: item.config.id,
        ...(item.config.name ? { name: item.config.name } : {}),
        agent: item.config.agent,
        schedule: item.config.schedule,
        input: typeof item.config.input === 'function' ? '[dynamic]' : item.config.input,
        ...(item.config.threadId ? { threadId: item.config.threadId } : {}),
        enabled: item.config.enabled !== false,
        async: item.config.async !== false,
        maxConcurrentRuns: item.config.maxConcurrentRuns ?? 1,
        source: item.source,
        ...(next ? { nextRunAt: next.toISOString() } : {}),
        ...(item.lastTriggeredAt ? { lastTriggeredAt: item.lastTriggeredAt } : {}),
        activeRuns: this.getActiveRunCount(item),
      });
    }

    const webhooks: PublicWebhookTrigger[] = [];
    for (const item of this.webhookTriggers.values()) {
      if (!canSee(item.config.scope)) continue;
      webhooks.push({
        id: item.config.id,
        ...(item.config.name ? { name: item.config.name } : {}),
        agent: item.config.agent,
        hasSecret: Boolean(item.config.secret),
        ...(item.config.headerName ? { headerName: item.config.headerName } : {}),
        ...(item.config.eventHeader ? { eventHeader: item.config.eventHeader } : {}),
        ...(item.config.allowedEvents?.length ? { allowedEvents: [...item.config.allowedEvents] } : {}),
        ...(item.config.inputTemplate ? { inputTemplate: item.config.inputTemplate } : {}),
        ...(item.config.threadIdPath ? { threadIdPath: item.config.threadIdPath } : {}),
        ...(item.config.threadId ? { threadId: item.config.threadId } : {}),
        enabled: item.config.enabled !== false,
        async: item.config.async !== false,
        allowUnauthenticated: item.config.allowUnauthenticated === true,
        source: item.source,
        endpoint: `/api/ai/triggers/webhooks/${item.config.id}`,
        ...(item.lastTriggeredAt ? { lastTriggeredAt: item.lastTriggeredAt } : {}),
      });
    }

    return { cron, webhooks };
  }

  /** 校验配置与管理权限，等待存储提交成功后发布本机 Cron 配置。 */
  async upsertCronTrigger(config: CronTriggerConfig, access?: TriggerRuntimeAccess): Promise<PublicCronTrigger> {
    this.validateMutationConfig(config);
    if (config.input === undefined) throw new BadRequestException('Cron trigger requires input');
    try { parseCronExpression(config.schedule); } catch { throw new BadRequestException('Invalid cron schedule'); }
    this.assertManageAccess(access, config.agent);
    const existing = this.cronTriggers.get(config.id);
    if (existing && existing.source === 'static') {
      throw new ConflictException(`Static cron trigger "${config.id}" cannot be modified dynamically`);
    }
    if (existing && access && access.admin !== true && existing.config.scope !== access.scope) {
      throw new ForbiddenException(`Cron trigger "${config.id}" belongs to another scope`);
    }
    const scoped = this.applyAccessToConfig(config, access, existing?.config);
    await this.triggerStore.saveCronTrigger(scoped, existing?.lastTriggeredAt, this.mutationGuard(access));
    this.registerCronInternal(scoped, 'dynamic');
    if (!this.timer) {
      this.startScheduler();
    }
    return this.listTriggers(access).cron.find(item => item.id === scoped.id)!;
  }

  /** 先完成带租户校验的持久化删除，再清理本机追踪与配置。 */
  async deleteCronTrigger(id: string, access?: TriggerRuntimeAccess): Promise<boolean> {
    this.assertManageAccess(access);
    const existing = this.cronTriggers.get(id);
    if (!existing) {
      throw new NotFoundException(`Cron trigger "${id}" does not exist`);
    }
    if (existing.source === 'static') {
      throw new ConflictException(`Static cron trigger "${id}" cannot be deleted dynamically`);
    }
    if (access && access.admin !== true && existing.config.scope !== access.scope) {
      throw new NotFoundException(`Cron trigger "${id}" does not exist`);
    }
    await this.triggerStore.deleteCronTrigger(id, this.mutationGuard(access));
    this.clearTrackedRuns(existing);
    const deleted = this.cronTriggers.delete(id);
    return deleted;
  }

  /** 校验调用方对指定触发器的访问后手动触发一次执行。 */
  async fireCronTrigger(id: string, access?: TriggerRuntimeAccess): Promise<TriggerExecutionRecord> {
    this.assertManageAccess(access);
    const trigger = this.cronTriggers.get(id);
    if (!trigger) {
      throw new NotFoundException(`Cron trigger "${id}" does not exist`);
    }
    if (access && access.admin !== true && trigger.config.scope !== access.scope) {
      throw new NotFoundException(`Cron trigger "${id}" does not exist`);
    }
    return this.executeCronTrigger(trigger);
  }

  /** 等待带租户归属校验的持久化写入成功，再更新本机 Webhook。 */
  async upsertWebhookTrigger(config: WebhookTriggerConfig, access?: TriggerRuntimeAccess): Promise<PublicWebhookTrigger> {
    this.validateMutationConfig(config);
    this.assertManageAccess(access, config.agent);
    const existing = this.webhookTriggers.get(config.id);
    if (existing && existing.source === 'static') {
      throw new ConflictException(`Static webhook trigger "${config.id}" cannot be modified dynamically`);
    }
    if (existing && access && access.admin !== true && existing.config.scope !== access.scope) {
      throw new ForbiddenException(`Webhook trigger "${config.id}" belongs to another scope`);
    }
    const scoped = this.applyAccessToConfig(config, access, existing?.config);
    await this.triggerStore.saveWebhookTrigger(scoped, existing?.lastTriggeredAt, this.mutationGuard(access));
    this.registerWebhookInternal(scoped, 'dynamic');
    return this.listTriggers(access).webhooks.find(item => item.id === scoped.id)!;
  }

  /** 先删除持久化记录，成功后才移除本机 Webhook 配置。 */
  async deleteWebhookTrigger(id: string, access?: TriggerRuntimeAccess): Promise<boolean> {
    this.assertManageAccess(access);
    const existing = this.webhookTriggers.get(id);
    if (!existing) {
      throw new NotFoundException(`Webhook trigger "${id}" does not exist`);
    }
    if (existing.source === 'static') {
      throw new ConflictException(`Static webhook trigger "${id}" cannot be deleted dynamically`);
    }
    if (access && access.admin !== true && existing.config.scope !== access.scope) {
      throw new NotFoundException(`Webhook trigger "${id}" does not exist`);
    }
    await this.triggerStore.deleteWebhookTrigger(id, this.mutationGuard(access));
    const deleted = this.webhookTriggers.delete(id);
    return deleted;
  }

  /** 校验 Webhook HMAC 或调用方权限，再按配置映射输入并触发 Agent。 */
  async handleWebhook(
    id: string,
    payload: unknown,
    rawBody: string | Buffer | undefined,
    rawHeaders: Record<string, string | string[] | undefined>,
    callerAccess?: AgentRunAccess,
  ): Promise<{ execution: TriggerExecutionRecord; output?: string }> {
    const trigger = this.webhookTriggers.get(id);
    if (!trigger) {
      throw new NotFoundException(`Webhook trigger "${id}" does not exist`);
    }
    const cfg = trigger.config;
    if (cfg.enabled === false) {
      throw new ForbiddenException(`Webhook trigger "${id}" is disabled`);
    }

    const headers = normalizeHeaderLookup(rawHeaders);

    // 1. 鉴权校验：优先 HMAC-SHA256 密钥验签；无密钥时要求显式 allowUnauthenticated 或已通过 ApiSignGuard 鉴权
    if (cfg.secret) {
      const sigHeader = cfg.headerName
        ? headers[cfg.headerName.toLowerCase()]
        : (headers['x-webhook-signature'] ?? headers['x-hub-signature-256']);
      const bodyToVerify = rawBody ?? (typeof payload === 'string' ? payload : JSON.stringify(payload ?? {}));
      if (!verifyWebhookHmac(cfg.secret, bodyToVerify, sigHeader, cfg.signaturePrefix)) {
        throw new UnauthorizedException('Invalid webhook signature');
      }
    } else if (cfg.allowUnauthenticated !== true) {
      if (!callerAccess) {
        throw new UnauthorizedException('Webhook requires HMAC secret or authenticated caller');
      }
      if (callerAccess.admin !== true && cfg.scope !== undefined && callerAccess.scope !== cfg.scope) {
        throw new ForbiddenException('Caller cannot invoke webhook in another scope');
      }
    }

    // 2. 可选时间戳防重放检查
    if (typeof cfg.replayWindowMs === 'number' && cfg.replayWindowMs > 0) {
      const tsHeader = headers['x-webhook-timestamp'];
      const ts = tsHeader ? Number(tsHeader) : Number.NaN;
      if (!Number.isFinite(ts) || Math.abs(Date.now() - ts) > cfg.replayWindowMs) {
        throw new UnauthorizedException('Webhook timestamp is missing or outside replay window');
      }
    }

    // 3. 事件类型白名单过滤
    const eventHeaderName = (cfg.eventHeader ?? 'x-webhook-event').toLowerCase();
    const eventName = headers[eventHeaderName] ?? headers['x-github-event'];
    const startedAtMs = Date.now();
    const executionId = randomUUID();

    if (cfg.allowedEvents?.length) {
      if (!eventName || !cfg.allowedEvents.includes(eventName)) {
        const record: TriggerExecutionRecord = {
          executionId,
          triggerId: cfg.id,
          kind: 'webhook',
          agent: cfg.agent,
          ...(cfg.scope ? { scope: cfg.scope } : {}),
          status: 'skipped',
          reason: `Event "${eventName ?? ''}" is not in allowedEvents`,
          ...(eventName ? { event: eventName } : {}),
          startedAt: new Date(startedAtMs).toISOString(),
          finishedAt: new Date().toISOString(),
          durationMs: Math.max(0, Date.now() - startedAtMs),
        };
        this.recordHistory(record);
        return { execution: record };
      }
    }

    // 4. 构造 Agent 输入与线程 ID
    let input: unknown;
    if (typeof cfg.inputMapper === 'function') {
      input = await cfg.inputMapper(payload, headers);
    } else if (typeof cfg.inputTemplate === 'string' && cfg.inputTemplate.trim()) {
      input = renderTemplate(cfg.inputTemplate, payload, eventName);
    } else {
      input = payload;
    }

    let threadId = cfg.threadId;
    if (!threadId && cfg.threadIdPath) {
      const extracted = getPathValue(payload, cfg.threadIdPath);
      if (typeof extracted === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(extracted.trim())) {
        threadId = extracted.trim();
      } else if (typeof extracted === 'number' && Number.isFinite(extracted)) {
        threadId = String(extracted);
      }
    }

    const runAccess = this.buildTriggerRunAccess(cfg, callerAccess);

    try {
      trigger.lastTriggeredAt = new Date().toISOString();
      this.trackWrite(this.triggerStore.touchTrigger('webhook', cfg.id, trigger.lastTriggeredAt));
      if (cfg.async !== false) {
        const summary = await this.orchestrator.submit(cfg.agent, input, threadId, runAccess);
        const record: TriggerExecutionRecord = {
          executionId,
          triggerId: cfg.id,
          kind: 'webhook',
          agent: cfg.agent,
          ...(cfg.scope ? { scope: cfg.scope } : {}),
          runId: summary.runId,
          status: 'submitted',
          ...(eventName ? { event: eventName } : {}),
          startedAt: new Date(startedAtMs).toISOString(),
          finishedAt: new Date().toISOString(),
          durationMs: Math.max(0, Date.now() - startedAtMs),
        };
        this.recordHistory(record);
        return { execution: record };
      }

      const result = await this.orchestrator.run(cfg.agent, input, undefined, threadId, runAccess);
      const record: TriggerExecutionRecord = {
        executionId,
        triggerId: cfg.id,
        kind: 'webhook',
        agent: cfg.agent,
        ...(cfg.scope ? { scope: cfg.scope } : {}),
        runId: result.runId,
        status: 'succeeded',
        ...(eventName ? { event: eventName } : {}),
        startedAt: new Date(startedAtMs).toISOString(),
        finishedAt: new Date().toISOString(),
        durationMs: Math.max(0, Date.now() - startedAtMs),
      };
      this.recordHistory(record);
      return { execution: record, output: result.output };
    } catch (error) {
      const record: TriggerExecutionRecord = {
        executionId,
        triggerId: cfg.id,
        kind: 'webhook',
        agent: cfg.agent,
        ...(cfg.scope ? { scope: cfg.scope } : {}),
        status: 'failed',
        reason: error instanceof Error ? error.message : String(error),
        ...(eventName ? { event: eventName } : {}),
        startedAt: new Date(startedAtMs).toISOString(),
        finishedAt: new Date().toISOString(),
        durationMs: Math.max(0, Date.now() - startedAtMs),
      };
      this.recordHistory(record);
      throw error;
    }
  }

  listExecutions(query: { scope?: string; admin?: boolean; triggerId?: string; limit?: number } = {}): TriggerExecutionRecord[] {
    const limit = Math.min(Math.max(1, query.limit ?? 50), this.resolved.maxHistory);
    const out: TriggerExecutionRecord[] = [];
    for (let i = this.history.length - 1; i >= 0 && out.length < limit; i--) {
      const item = this.history[i];
      if (!query.admin && query.scope !== undefined && item.scope !== query.scope) {
        continue;
      }
      if (query.triggerId && item.triggerId !== query.triggerId) {
        continue;
      }
      out.push(item);
    }
    return out;
  }

  private getActiveRunCount(trigger: InternalCronTrigger): number {
    return trigger.pendingSubmissions + trigger.activeRunIds.size;
  }

  private releaseTrackedRun(trigger: InternalCronTrigger, runId: string): void {
    trigger.activeRunIds.delete(runId);
    const unsub = trigger.runUnsubscribers.get(runId);
    if (unsub) {
      trigger.runUnsubscribers.delete(runId);
      unsub();
    }
  }

  private clearTrackedRuns(trigger: InternalCronTrigger): void {
    for (const unsub of trigger.runUnsubscribers.values()) {
      unsub();
    }
    trigger.runUnsubscribers.clear();
    trigger.activeRunIds.clear();
  }

  private async reconcileActiveRuns(trigger: InternalCronTrigger, runAccess?: AgentRunAccess): Promise<void> {
    if (trigger.activeRunIds.size === 0 || typeof this.orchestrator.find !== 'function') {
      return;
    }
    const runIds = [...trigger.activeRunIds];
    await Promise.all(runIds.map(async (runId) => {
      try {
        const latest = await this.orchestrator.find(runId, runAccess);
        if (!latest || TERMINAL_RUN_STATUSES.has(latest.status ?? 'succeeded')) {
          this.releaseTrackedRun(trigger, runId);
        }
      } catch {
        // 忽略瞬时存储异常，保留活跃记录避免并发放行
      }
    }));
  }

  private async trackAsyncRun(
    trigger: InternalCronTrigger,
    runId: string,
    runAccess?: AgentRunAccess,
  ): Promise<void> {
    if (this.cronTriggers.get(trigger.config.id) !== trigger) {
      trigger.activeRunIds.delete(runId);
      return;
    }
    if (typeof this.orchestrator.subscribe !== 'function') {
      if (typeof this.orchestrator.find !== 'function') {
        // 仅在极简测试替身既无 subscribe 也无 find 时避免永久占位
        trigger.activeRunIds.delete(runId);
      }
      return;
    }
    let completed = false;
    let unsubscribe: (() => void) | undefined;
    try {
      unsubscribe = await this.orchestrator.subscribe(runId, 0, runAccess, (event) => {
        if (event.event === 'done') {
          completed = true;
          this.releaseTrackedRun(trigger, runId);
        }
      });
    } catch {
      await this.reconcileActiveRuns(trigger, runAccess);
      return;
    }
    if (completed || !trigger.activeRunIds.has(runId) || this.cronTriggers.get(trigger.config.id) !== trigger) {
      unsubscribe();
      return;
    }
    trigger.runUnsubscribers.set(runId, unsubscribe);
  }

  private async executeCronTrigger(trigger: InternalCronTrigger): Promise<TriggerExecutionRecord> {
    const cfg = trigger.config;
    const executionId = randomUUID();
    const startedAtMs = Date.now();
    const maxConcurrent = Math.max(1, cfg.maxConcurrentRuns ?? 1);
    const runAccess = this.buildTriggerRunAccess(cfg);

    if (trigger.activeRunIds.size > 0 && this.getActiveRunCount(trigger) >= maxConcurrent) {
      await this.reconcileActiveRuns(trigger, runAccess);
    }

    const currentActiveRuns = this.getActiveRunCount(trigger);
    if (currentActiveRuns >= maxConcurrent) {
      const record: TriggerExecutionRecord = {
        executionId,
        triggerId: cfg.id,
        kind: 'cron',
        agent: cfg.agent,
        ...(cfg.scope ? { scope: cfg.scope } : {}),
        status: 'skipped',
        reason: `Skipped because activeRuns (${currentActiveRuns}) reached maxConcurrentRuns (${maxConcurrent})`,
        startedAt: new Date(startedAtMs).toISOString(),
        finishedAt: new Date().toISOString(),
        durationMs: 0,
      };
      this.recordHistory(record);
      return record;
    }

    trigger.pendingSubmissions++;
    let pendingReleased = false;
    const releasePending = () => {
      if (!pendingReleased) {
        pendingReleased = true;
        trigger.pendingSubmissions = Math.max(0, trigger.pendingSubmissions - 1);
      }
    };
    trigger.lastTriggeredAt = new Date(startedAtMs).toISOString();
    this.trackWrite(this.triggerStore.touchTrigger('cron', cfg.id, trigger.lastTriggeredAt));

    try {
      const input = typeof cfg.input === 'function' ? await cfg.input() : cfg.input;
      if (cfg.async !== false) {
        const summary = await this.orchestrator.submit(cfg.agent, input, cfg.threadId, runAccess);
        const alreadyTerminal = TERMINAL_RUN_STATUSES.has(summary.status);
        if (!alreadyTerminal) {
          trigger.activeRunIds.add(summary.runId);
        }
        releasePending();
        if (!alreadyTerminal) {
          await this.trackAsyncRun(trigger, summary.runId, runAccess);
        }
        const record: TriggerExecutionRecord = {
          executionId,
          triggerId: cfg.id,
          kind: 'cron',
          agent: cfg.agent,
          ...(cfg.scope ? { scope: cfg.scope } : {}),
          runId: summary.runId,
          status: 'submitted',
          startedAt: new Date(startedAtMs).toISOString(),
          finishedAt: new Date().toISOString(),
          durationMs: Math.max(0, Date.now() - startedAtMs),
        };
        this.recordHistory(record);
        return record;
      }

      const result = await this.orchestrator.run(cfg.agent, input, undefined, cfg.threadId, runAccess);
      const record: TriggerExecutionRecord = {
        executionId,
        triggerId: cfg.id,
        kind: 'cron',
        agent: cfg.agent,
        ...(cfg.scope ? { scope: cfg.scope } : {}),
        runId: result.runId,
        status: 'succeeded',
        startedAt: new Date(startedAtMs).toISOString(),
        finishedAt: new Date().toISOString(),
        durationMs: Math.max(0, Date.now() - startedAtMs),
      };
      this.recordHistory(record);
      return record;
    } catch (error) {
      const record: TriggerExecutionRecord = {
        executionId,
        triggerId: cfg.id,
        kind: 'cron',
        agent: cfg.agent,
        ...(cfg.scope ? { scope: cfg.scope } : {}),
        status: 'failed',
        reason: error instanceof Error ? error.message : String(error),
        startedAt: new Date(startedAtMs).toISOString(),
        finishedAt: new Date().toISOString(),
        durationMs: Math.max(0, Date.now() - startedAtMs),
      };
      this.recordHistory(record);
      return record;
    } finally {
      releasePending();
    }
  }

  private registerCronInternal(config: CronTriggerConfig, source: 'static' | 'dynamic'): void {
    if (!config || typeof config.id !== 'string' || !TRIGGER_ID_PATTERN.test(config.id)) {
      throw new BadRequestException('Invalid cron trigger id');
    }
    if (typeof config.agent !== 'string' || !config.agent.trim()) {
      throw new BadRequestException('Cron trigger requires agent');
    }
    if (config.input === undefined) {
      throw new BadRequestException('Cron trigger requires input');
    }
    let parsed: ParsedCronExpression;
    try {
      parsed = parseCronExpression(config.schedule);
    } catch (error) {
      throw new BadRequestException(error instanceof Error ? error.message : 'Invalid cron schedule');
    }
    const previous = this.cronTriggers.get(config.id);
    if (previous) {
      previous.config = { ...config, agent: config.agent.trim() };
      previous.parsed = parsed;
      previous.source = source;
      return;
    }
    this.cronTriggers.set(config.id, {
      config: { ...config, agent: config.agent.trim() },
      parsed,
      source,
      pendingSubmissions: 0,
      activeRunIds: new Set(),
      runUnsubscribers: new Map(),
    });
  }

  private registerWebhookInternal(config: WebhookTriggerConfig, source: 'static' | 'dynamic'): void {
    if (!config || typeof config.id !== 'string' || !TRIGGER_ID_PATTERN.test(config.id)) {
      throw new BadRequestException('Invalid webhook trigger id');
    }
    if (typeof config.agent !== 'string' || !config.agent.trim()) {
      throw new BadRequestException('Webhook trigger requires agent');
    }
    this.webhookTriggers.set(config.id, {
      config: { ...config, agent: config.agent.trim() },
      source,
    });
  }

  /** 非管理员的触发器上下文继承调用方授权，不能通过请求体提升租户、能力或配额。 */
  private applyAccessToConfig<T extends CronTriggerConfig | WebhookTriggerConfig>(
    config: T,
    access?: TriggerRuntimeAccess,
    existing?: T,
  ): T {
    const next: T = { ...config };
    if (!access) {
      if (next.ragFilter !== undefined) {
        try {
          next.ragFilter = validateRagFilter(next.ragFilter);
        } catch (error) {
          throw new BadRequestException(error instanceof Error ? error.message : 'Invalid ragFilter');
        }
      }
      return next;
    }

    const isAdmin = access.admin === true;
    if (!isAdmin) {
      delete next.scope;
      delete next.agents;
      delete next.skills;
      delete next.keyId;
      delete next.userId;
      delete next.roles;
      delete next.department;
      delete next.ragFilter;
      delete next.quota;
    }

    const resolvedScope = isAdmin ? (config.scope ?? existing?.scope ?? access.scope) : access.scope;
    if (resolvedScope !== undefined) next.scope = resolvedScope;
    else delete next.scope;

    const resolvedAgents = isAdmin
      ? (config.agents ? [...config.agents] : (access.agents ? [...access.agents] : undefined))
      : (access.agents ? [...access.agents] : undefined);
    if (resolvedAgents !== undefined) next.agents = resolvedAgents;
    else delete next.agents;

    const resolvedSkills = isAdmin
      ? (config.skills ? [...config.skills] : (access.skills ? [...access.skills] : undefined))
      : (access.skills ? [...access.skills] : undefined);
    if (resolvedSkills !== undefined) next.skills = resolvedSkills;
    else delete next.skills;

    const resolvedKeyId = isAdmin ? (config.keyId ?? access.keyId) : access.keyId;
    if (resolvedKeyId !== undefined) next.keyId = resolvedKeyId;
    else delete next.keyId;

    const resolvedUserId = isAdmin ? (config.userId ?? access.userId) : access.userId;
    if (resolvedUserId !== undefined) next.userId = resolvedUserId;
    else delete next.userId;

    const resolvedRoles = isAdmin
      ? (config.roles ? [...config.roles] : (access.roles ? [...access.roles] : undefined))
      : (access.roles ? [...access.roles] : undefined);
    if (resolvedRoles !== undefined) next.roles = resolvedRoles;
    else delete next.roles;

    const resolvedDepartment = isAdmin ? (config.department ?? access.department) : access.department;
    if (resolvedDepartment !== undefined) next.department = resolvedDepartment;
    else delete next.department;

    const rawRagFilter = isAdmin ? (config.ragFilter ?? access.ragFilter) : access.ragFilter;
    if (rawRagFilter !== undefined) {
      try {
        next.ragFilter = validateRagFilter(rawRagFilter);
      } catch (error) {
        throw new BadRequestException(error instanceof Error ? error.message : 'Invalid ragFilter');
      }
    } else {
      delete next.ragFilter;
    }

    const resolvedQuota = isAdmin ? (config.quota ?? access.quota) : access.quota;
    if (resolvedQuota !== undefined) next.quota = { ...resolvedQuota };
    else delete next.quota;

    return next;
  }

  /** 将持久化的创建者上下文传给实际运行，保留配额归属与 RAG 限制。 */
  private buildTriggerRunAccess(
    cfg: Pick<
      CronTriggerConfig,
      'scope' | 'agents' | 'skills' | 'keyId' | 'userId' | 'roles' | 'department' | 'ragFilter' | 'quota'
    >,
    callerAccess?: AgentRunAccess,
  ): AgentRunAccess | undefined {
    const hasStoredContext = Boolean(
      cfg.scope !== undefined
      || cfg.agents !== undefined
      || cfg.skills !== undefined
      || cfg.keyId !== undefined
      || cfg.userId !== undefined
      || cfg.roles !== undefined
      || cfg.department !== undefined
      || cfg.ragFilter !== undefined
      || cfg.quota !== undefined,
    );
    if (!hasStoredContext) {
      return callerAccess;
    }

    const scope = cfg.scope !== undefined ? cfg.scope : callerAccess?.scope;
    const agents = cfg.agents !== undefined ? [...cfg.agents] : (callerAccess?.agents ? [...callerAccess.agents] : undefined);
    const skills = cfg.skills !== undefined ? [...cfg.skills] : (callerAccess?.skills ? [...callerAccess.skills] : undefined);
    const keyId = cfg.keyId !== undefined ? cfg.keyId : callerAccess?.keyId;
    const userId = cfg.userId !== undefined ? cfg.userId : callerAccess?.userId;
    const roles = cfg.roles !== undefined ? [...cfg.roles] : (callerAccess?.roles ? [...callerAccess.roles] : undefined);
    const department = cfg.department !== undefined ? cfg.department : callerAccess?.department;
    const ragFilter = cfg.ragFilter !== undefined
      ? structuredClone(cfg.ragFilter)
      : (callerAccess?.ragFilter ? structuredClone(callerAccess.ragFilter) : undefined);
    const quota = cfg.quota !== undefined
      ? { ...cfg.quota }
      : (callerAccess?.quota ? { ...callerAccess.quota } : undefined);

    return {
      ...(scope !== undefined ? { scope } : {}),
      ...(agents !== undefined ? { agents } : {}),
      ...(skills !== undefined ? { skills } : {}),
      ...(keyId !== undefined ? { keyId } : {}),
      ...(userId !== undefined ? { userId } : {}),
      ...(roles !== undefined ? { roles } : {}),
      ...(department !== undefined ? { department } : {}),
      ...(ragFilter !== undefined ? { ragFilter } : {}),
      ...(quota !== undefined ? { quota } : {}),
    };
  }

  /** 在提交存储前验证 ID 与 Agent，避免无效配置被持久化。 */
  private validateMutationConfig(config: CronTriggerConfig | WebhookTriggerConfig): void {
    if (!config || typeof config.id !== 'string' || !TRIGGER_ID_PATTERN.test(config.id)) throw new BadRequestException('Invalid trigger id');
    if (typeof config.agent !== 'string' || !config.agent.trim()) throw new BadRequestException('Trigger requires agent');
  }

  /** 为非管理员生成存储级租户约束；自定义后端不声明支持时拒绝写入。 */
  private mutationGuard(access?: TriggerRuntimeAccess): { scope?: string } | undefined {
    if (!access || access.admin === true) return undefined;
    if (!this.triggerStore.supportsScopedMutations) throw new ForbiddenException('Trigger store must support scoped mutations');
    return { scope: access.scope };
  }

  /** 校验触发器管理权限以及目标 Agent 是否位于调用方白名单。 */
  private assertManageAccess(access?: TriggerRuntimeAccess, agent?: string): void {
    if (!access) return;
    if (access.admin !== true && access.ingest !== true) {
      throw new ForbiddenException('Managing triggers requires admin or ingest permission');
    }
    if (agent && access.agents && !access.agents.includes(agent)) {
      throw new ForbiddenException(`Agent "${agent}" is unavailable to this caller`);
    }
  }

  private recordHistory(record: TriggerExecutionRecord): void {
    if (this.history.length >= this.resolved.maxHistory) {
      this.history.shift();
    }
    this.history.push(record);
    this.trackWrite(this.triggerStore.appendExecution(record, this.resolved.maxHistory));
  }
}
