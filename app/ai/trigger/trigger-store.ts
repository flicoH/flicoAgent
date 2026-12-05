import { ForbiddenException } from '@nestjs/common';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import type Knex from 'knex';
import { withFileLock } from '../store/internal/file-lock';
import type { RedisLikeClient, RedisStoreCommonOptions } from '../store/reference/redis-store';
import type {
  CronTriggerConfig,
  TriggerExecutionRecord,
  TriggerKind,
  WebhookTriggerConfig,
} from './trigger.interface';

export const TRIGGER_STORE = Symbol('TRIGGER_STORE');

/** Cron 配置与最近触发时间的持久化记录。 */
export interface PersistedCronTriggerEntry {
  config: CronTriggerConfig;
  lastTriggeredAt?: string;
}

/** Webhook 配置与最近触发时间的持久化记录。 */
export interface PersistedWebhookTriggerEntry {
  config: WebhookTriggerConfig;
  lastTriggeredAt?: string;
}

/** 服务启动或同步时读取的触发器配置及执行历史快照。 */
export interface TriggerStoreState {
  cron: PersistedCronTriggerEntry[];
  webhooks: PersistedWebhookTriggerEntry[];
  history: TriggerExecutionRecord[];
}

/** 按租户、触发器和数量筛选执行历史；admin 决定是否绕过租户过滤。 */
export interface TriggerExecutionQuery {
  scope?: string;
  admin?: boolean;
  triggerId?: string;
  limit?: number;
}

/** 非管理员写入的租户约束，必须在存储锁或事务内部校验。 */
export interface TriggerMutationGuard {
  /** Enforce ownership inside the same critical section as the write. */
  scope?: string;
}

/** 只对已有记录检查租户归属；调用方应在同一临界区内完成检查和修改。 */
function assertTriggerScope(config: { scope?: string } | undefined, guard?: TriggerMutationGuard): void {
  if (guard && config && config.scope !== guard.scope) {
    throw new ForbiddenException('Trigger belongs to another scope');
  }
}

/** 触发器持久化契约；管理写入必须等待提交，不能只修改服务缓存。 */
export interface TriggerStore {
  readonly supportsScopedMutations?: boolean;
  /** 读取完整配置及历史，供服务合并本机静态定义和动态定义。 */
  loadState(): Promise<TriggerStoreState>;
  /** 保存 Cron 配置并保留未覆盖的触发时间；传入 guard 时必须检查已有记录的租户。 */
  saveCronTrigger(config: CronTriggerConfig, lastTriggeredAt?: string, guard?: TriggerMutationGuard): Promise<void>;
  /** 删除指定 Cron；携带 guard 时禁止删除其他租户的记录。 */
  deleteCronTrigger(id: string, guard?: TriggerMutationGuard): Promise<void>;
  /** 保存 Webhook 配置；租户归属检查与写入在同一临界区中完成。 */
  saveWebhookTrigger(config: WebhookTriggerConfig, lastTriggeredAt?: string, guard?: TriggerMutationGuard): Promise<void>;
  /** 删除指定 Webhook；携带 guard 时禁止删除其他租户的记录。 */
  deleteWebhookTrigger(id: string, guard?: TriggerMutationGuard): Promise<void>;
  /** 仅更新最近触发时间，不替换触发器配置。 */
  touchTrigger(kind: TriggerKind, id: string, triggeredAt: string): Promise<void>;
  /** 保存执行审计记录；历史容量的实际保留方式由后端实现决定。 */
  appendExecution(record: TriggerExecutionRecord, maxHistory: number): Promise<void>;
  /** 读取符合租户和触发器条件的最近执行记录。 */
  listExecutions(query?: TriggerExecutionQuery): Promise<TriggerExecutionRecord[]>;
  /** 尝试领取触发器的时间槽位；只有成功领取的实例可以执行本次定时触发。 */
  claimCronSlot(triggerId: string, slotKey: string, ttlMs?: number): Promise<boolean>;
}

const DEFAULT_SLOT_TTL_MS = 120_000;

/** 移除无法持久化的输入工厂函数，再拷贝配置以隔离调用方修改。 */
function sanitizeCronForPersistence(config: CronTriggerConfig): CronTriggerConfig {
  const copy = { ...config };
  if (typeof copy.input === 'function') {
    delete (copy as { input?: unknown }).input;
  }
  return structuredClone(copy);
}

/** 移除代码配置中的映射函数，仅保存可序列化的 Webhook 配置。 */
function sanitizeWebhookForPersistence(config: WebhookTriggerConfig): WebhookTriggerConfig {
  const copy = { ...config };
  if (typeof copy.inputMapper === 'function') {
    delete copy.inputMapper;
  }
  return structuredClone(copy);
}

/** 从最新记录开始筛选执行历史，并限制返回数量。 */
function filterHistory(
  history: readonly TriggerExecutionRecord[],
  query?: TriggerExecutionQuery,
): TriggerExecutionRecord[] {
  const limit = Math.max(1, Math.min(2_000, Math.floor(query?.limit ?? 50)));
  const out: TriggerExecutionRecord[] = [];
  for (let i = history.length - 1; i >= 0 && out.length < limit; i--) {
    const item = history[i];
    if (!query?.admin && query?.scope !== undefined && item.scope !== query.scope) {
      continue;
    }
    if (query?.triggerId && item.triggerId !== query.triggerId) {
      continue;
    }
    out.push(structuredClone(item));
  }
  return out;
}

/** 进程内触发器存储，适用于测试与无需跨进程共享的部署。 */
export class InMemoryTriggerStore implements TriggerStore {
  readonly supportsScopedMutations = true;
  private readonly cron = new Map<string, PersistedCronTriggerEntry>();
  private readonly webhooks = new Map<string, PersistedWebhookTriggerEntry>();
  private readonly history: TriggerExecutionRecord[] = [];
  private readonly cronSlots = new Map<string, number>();

  /** 读取完整配置及历史，供服务合并本机静态定义和动态定义。 */
  async loadState(): Promise<TriggerStoreState> {
    return {
      cron: [...this.cron.values()].map(item => structuredClone(item)),
      webhooks: [...this.webhooks.values()].map(item => structuredClone(item)),
      history: this.history.map(item => structuredClone(item)),
    };
  }

  /** 保存 Cron 配置并保留未覆盖的触发时间；传入 guard 时必须检查已有记录的租户。 */
  async saveCronTrigger(config: CronTriggerConfig, lastTriggeredAt?: string, guard?: TriggerMutationGuard): Promise<void> {
    const prev = this.cron.get(config.id);
    assertTriggerScope(prev?.config, guard);
    this.cron.set(config.id, {
      config: sanitizeCronForPersistence(config),
      ...(lastTriggeredAt ?? prev?.lastTriggeredAt ? { lastTriggeredAt: lastTriggeredAt ?? prev?.lastTriggeredAt } : {}),
    });
  }

  /** 删除指定 Cron；携带 guard 时禁止删除其他租户的记录。 */
  async deleteCronTrigger(id: string, guard?: TriggerMutationGuard): Promise<void> {
    assertTriggerScope(this.cron.get(id)?.config, guard);
    this.cron.delete(id);
  }

  /** 保存 Webhook 配置；租户归属检查与写入在同一临界区中完成。 */
  async saveWebhookTrigger(config: WebhookTriggerConfig, lastTriggeredAt?: string, guard?: TriggerMutationGuard): Promise<void> {
    const prev = this.webhooks.get(config.id);
    assertTriggerScope(prev?.config, guard);
    this.webhooks.set(config.id, {
      config: sanitizeWebhookForPersistence(config),
      ...(lastTriggeredAt ?? prev?.lastTriggeredAt ? { lastTriggeredAt: lastTriggeredAt ?? prev?.lastTriggeredAt } : {}),
    });
  }

  /** 删除指定 Webhook；携带 guard 时禁止删除其他租户的记录。 */
  async deleteWebhookTrigger(id: string, guard?: TriggerMutationGuard): Promise<void> {
    assertTriggerScope(this.webhooks.get(id)?.config, guard);
    this.webhooks.delete(id);
  }

  /** 仅更新最近触发时间，不替换触发器配置。 */
  async touchTrigger(kind: TriggerKind, id: string, triggeredAt: string): Promise<void> {
    if (kind === 'cron') {
      const entry = this.cron.get(id);
      if (entry) {
        entry.lastTriggeredAt = triggeredAt;
      }
      return;
    }
    const entry = this.webhooks.get(id);
    if (entry) {
      entry.lastTriggeredAt = triggeredAt;
    }
  }

  /** 保存执行审计记录；历史容量的实际保留方式由后端实现决定。 */
  async appendExecution(record: TriggerExecutionRecord, maxHistory: number): Promise<void> {
    this.history.push(structuredClone(record));
    const cap = Math.max(10, Math.floor(maxHistory));
    if (this.history.length > cap) {
      this.history.splice(0, this.history.length - cap);
    }
  }

  /** 读取符合租户和触发器条件的最近执行记录。 */
  async listExecutions(query?: TriggerExecutionQuery): Promise<TriggerExecutionRecord[]> {
    return filterHistory(this.history, query);
  }

  /** 尝试领取触发器的时间槽位；只有成功领取的实例可以执行本次定时触发。 */
  async claimCronSlot(triggerId: string, slotKey: string, ttlMs = DEFAULT_SLOT_TTL_MS): Promise<boolean> {
    const now = Date.now();
    for (const [k, exp] of this.cronSlots.entries()) {
      if (exp <= now) this.cronSlots.delete(k);
    }
    const composite = `${triggerId}:${slotKey}`;
    const existing = this.cronSlots.get(composite);
    if (existing !== undefined && existing > now) {
      return false;
    }
    this.cronSlots.set(composite, now + Math.max(1_000, ttlMs));
    return true;
  }
}

interface FileTriggerSnapshot {
  version: 1;
  cron: Record<string, PersistedCronTriggerEntry>;
  webhooks: Record<string, PersistedWebhookTriggerEntry>;
  history: TriggerExecutionRecord[];
  cronSlots: Record<string, number>;
}

/** 通过文件锁串行修改快照，并以临时文件替换发布配置。 */
export class FileTriggerStore implements TriggerStore {
  readonly supportsScopedMutations = true;
  private readonly lockPath: string;

  constructor(
    private readonly filePath: string,
    private readonly lockOptions: { lockTtlMs?: number; lockTimeoutMs?: number; lockRenewIntervalMs?: number } = {},
  ) {
    this.lockPath = `${filePath}.lock`;
  }

  /** 读取完整配置及历史，供服务合并本机静态定义和动态定义。 */
  async loadState(): Promise<TriggerStoreState> {
    const snap = await this.readSnapshot();
    return {
      cron: Object.values(snap.cron).map(item => structuredClone(item)),
      webhooks: Object.values(snap.webhooks).map(item => structuredClone(item)),
      history: snap.history.map(item => structuredClone(item)),
    };
  }

  /** 保存 Cron 配置并保留未覆盖的触发时间；传入 guard 时必须检查已有记录的租户。 */
  async saveCronTrigger(config: CronTriggerConfig, lastTriggeredAt?: string, guard?: TriggerMutationGuard): Promise<void> {
    await withFileLock(this.lockPath, async () => {
      const snap = await this.readSnapshot();
      const prev = snap.cron[config.id];
      assertTriggerScope(prev?.config, guard);
      const nextLast = lastTriggeredAt ?? prev?.lastTriggeredAt;
      snap.cron[config.id] = {
        config: sanitizeCronForPersistence(config),
        ...(nextLast ? { lastTriggeredAt: nextLast } : {}),
      };
      await this.writeSnapshot(snap);
    }, this.lockOptions);
  }

  /** 删除指定 Cron；携带 guard 时禁止删除其他租户的记录。 */
  async deleteCronTrigger(id: string, guard?: TriggerMutationGuard): Promise<void> {
    await withFileLock(this.lockPath, async () => {
      const snap = await this.readSnapshot();
      assertTriggerScope(snap.cron[id]?.config, guard);
      if (id in snap.cron) {
        delete snap.cron[id];
        await this.writeSnapshot(snap);
      }
    }, this.lockOptions);
  }

  /** 保存 Webhook 配置；租户归属检查与写入在同一临界区中完成。 */
  async saveWebhookTrigger(config: WebhookTriggerConfig, lastTriggeredAt?: string, guard?: TriggerMutationGuard): Promise<void> {
    await withFileLock(this.lockPath, async () => {
      const snap = await this.readSnapshot();
      const prev = snap.webhooks[config.id];
      assertTriggerScope(prev?.config, guard);
      const nextLast = lastTriggeredAt ?? prev?.lastTriggeredAt;
      snap.webhooks[config.id] = {
        config: sanitizeWebhookForPersistence(config),
        ...(nextLast ? { lastTriggeredAt: nextLast } : {}),
      };
      await this.writeSnapshot(snap);
    }, this.lockOptions);
  }

  /** 删除指定 Webhook；携带 guard 时禁止删除其他租户的记录。 */
  async deleteWebhookTrigger(id: string, guard?: TriggerMutationGuard): Promise<void> {
    await withFileLock(this.lockPath, async () => {
      const snap = await this.readSnapshot();
      assertTriggerScope(snap.webhooks[id]?.config, guard);
      if (id in snap.webhooks) {
        delete snap.webhooks[id];
        await this.writeSnapshot(snap);
      }
    }, this.lockOptions);
  }

  /** 仅更新最近触发时间，不替换触发器配置。 */
  async touchTrigger(kind: TriggerKind, id: string, triggeredAt: string): Promise<void> {
    await withFileLock(this.lockPath, async () => {
      const snap = await this.readSnapshot();
      const target = kind === 'cron' ? snap.cron[id] : snap.webhooks[id];
      if (!target) return;
      target.lastTriggeredAt = triggeredAt;
      await this.writeSnapshot(snap);
    }, this.lockOptions);
  }

  /** 保存执行审计记录；历史容量的实际保留方式由后端实现决定。 */
  async appendExecution(record: TriggerExecutionRecord, maxHistory: number): Promise<void> {
    await withFileLock(this.lockPath, async () => {
      const snap = await this.readSnapshot();
      snap.history.push(structuredClone(record));
      const cap = Math.max(10, Math.floor(maxHistory));
      if (snap.history.length > cap) {
        snap.history.splice(0, snap.history.length - cap);
      }
      await this.writeSnapshot(snap);
    }, this.lockOptions);
  }

  /** 读取符合租户和触发器条件的最近执行记录。 */
  async listExecutions(query?: TriggerExecutionQuery): Promise<TriggerExecutionRecord[]> {
    const snap = await this.readSnapshot();
    return filterHistory(snap.history, query);
  }

  /** 尝试领取触发器的时间槽位；只有成功领取的实例可以执行本次定时触发。 */
  async claimCronSlot(triggerId: string, slotKey: string, ttlMs = DEFAULT_SLOT_TTL_MS): Promise<boolean> {
    return withFileLock(this.lockPath, async () => {
      const snap = await this.readSnapshot();
      const now = Date.now();
      for (const [k, exp] of Object.entries(snap.cronSlots)) {
        if (exp <= now) delete snap.cronSlots[k];
      }
      const composite = `${triggerId}:${slotKey}`;
      const existing = snap.cronSlots[composite];
      if (typeof existing === 'number' && existing > now) {
        return false;
      }
      snap.cronSlots[composite] = now + Math.max(1_000, ttlMs);
      await this.writeSnapshot(snap);
      return true;
    }, this.lockOptions);
  }

  private async readSnapshot(): Promise<FileTriggerSnapshot> {
    try {
      const raw = await readFile(this.filePath, 'utf8');
      const parsed = JSON.parse(raw) as Partial<FileTriggerSnapshot>;
      return {
        version: 1,
        cron: parsed.cron && typeof parsed.cron === 'object' ? parsed.cron : {},
        webhooks: parsed.webhooks && typeof parsed.webhooks === 'object' ? parsed.webhooks : {},
        history: Array.isArray(parsed.history) ? parsed.history : [],
        cronSlots: parsed.cronSlots && typeof parsed.cronSlots === 'object' ? parsed.cronSlots : {},
      };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        throw error;
      }
      return { version: 1, cron: {}, webhooks: {}, history: [], cronSlots: {} };
    }
  }

  private async writeSnapshot(snap: FileTriggerSnapshot): Promise<void> {
    await mkdir(dirname(this.filePath), { recursive: true });
    const temp = `${this.filePath}.${randomUUID()}.tmp`;
    await writeFile(temp, JSON.stringify(snap, null, 2), 'utf8');
    await rename(temp, this.filePath);
  }
}

const RELEASE_LOCK_LUA = `
if redis.call("get", KEYS[1]) == ARGV[1] then
  return redis.call("del", KEYS[1])
else
  return 0
end
`;

function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

/** 以 Redis 共享配置快照和触发槽位，写入在存储锁内执行。 */
export class RedisTriggerStore implements TriggerStore {
  readonly supportsScopedMutations = true;
  private readonly keyPrefix: string;
  private readonly lockTtlMs: number;
  private readonly lockTimeoutMs: number;

  constructor(
    private readonly client: RedisLikeClient,
    options: RedisStoreCommonOptions & { lockTtlMs?: number; lockTimeoutMs?: number } = {},
  ) {
    const base = options.prefix ?? 'flico';
    const ns = options.namespace ?? 'default';
    this.keyPrefix = `${base}:trigger:${ns}`;
    this.lockTtlMs = Math.max(50, Math.floor(options.lockTtlMs ?? 30_000));
    this.lockTimeoutMs = Math.max(100, Math.floor(options.lockTimeoutMs ?? 15_000));
  }

  /** 读取完整配置及历史，供服务合并本机静态定义和动态定义。 */
  async loadState(): Promise<TriggerStoreState> {
    const state = await this.readState();
    return {
      cron: Object.values(state.cron).map(item => structuredClone(item)),
      webhooks: Object.values(state.webhooks).map(item => structuredClone(item)),
      history: state.history.map(item => structuredClone(item)),
    };
  }

  /** 保存 Cron 配置并保留未覆盖的触发时间；传入 guard 时必须检查已有记录的租户。 */
  async saveCronTrigger(config: CronTriggerConfig, lastTriggeredAt?: string, guard?: TriggerMutationGuard): Promise<void> {
    await this.withLock(async () => {
      const state = await this.readState();
      const prev = state.cron[config.id];
      assertTriggerScope(prev?.config, guard);
      const nextLast = lastTriggeredAt ?? prev?.lastTriggeredAt;
      state.cron[config.id] = {
        config: sanitizeCronForPersistence(config),
        ...(nextLast ? { lastTriggeredAt: nextLast } : {}),
      };
      await this.writeState(state);
    });
  }

  /** 删除指定 Cron；携带 guard 时禁止删除其他租户的记录。 */
  async deleteCronTrigger(id: string, guard?: TriggerMutationGuard): Promise<void> {
    await this.withLock(async () => {
      const state = await this.readState();
      assertTriggerScope(state.cron[id]?.config, guard);
      if (id in state.cron) {
        delete state.cron[id];
        await this.writeState(state);
      }
    });
  }

  /** 保存 Webhook 配置；租户归属检查与写入在同一临界区中完成。 */
  async saveWebhookTrigger(config: WebhookTriggerConfig, lastTriggeredAt?: string, guard?: TriggerMutationGuard): Promise<void> {
    await this.withLock(async () => {
      const state = await this.readState();
      const prev = state.webhooks[config.id];
      assertTriggerScope(prev?.config, guard);
      const nextLast = lastTriggeredAt ?? prev?.lastTriggeredAt;
      state.webhooks[config.id] = {
        config: sanitizeWebhookForPersistence(config),
        ...(nextLast ? { lastTriggeredAt: nextLast } : {}),
      };
      await this.writeState(state);
    });
  }

  /** 删除指定 Webhook；携带 guard 时禁止删除其他租户的记录。 */
  async deleteWebhookTrigger(id: string, guard?: TriggerMutationGuard): Promise<void> {
    await this.withLock(async () => {
      const state = await this.readState();
      assertTriggerScope(state.webhooks[id]?.config, guard);
      if (id in state.webhooks) {
        delete state.webhooks[id];
        await this.writeState(state);
      }
    });
  }

  /** 仅更新最近触发时间，不替换触发器配置。 */
  async touchTrigger(kind: TriggerKind, id: string, triggeredAt: string): Promise<void> {
    await this.withLock(async () => {
      const state = await this.readState();
      const target = kind === 'cron' ? state.cron[id] : state.webhooks[id];
      if (!target) return;
      target.lastTriggeredAt = triggeredAt;
      await this.writeState(state);
    });
  }

  /** 保存执行审计记录；历史容量的实际保留方式由后端实现决定。 */
  async appendExecution(record: TriggerExecutionRecord, maxHistory: number): Promise<void> {
    await this.withLock(async () => {
      const state = await this.readState();
      state.history.push(structuredClone(record));
      const cap = Math.max(10, Math.floor(maxHistory));
      if (state.history.length > cap) {
        state.history.splice(0, state.history.length - cap);
      }
      await this.writeState(state);
    });
  }

  /** 读取符合租户和触发器条件的最近执行记录。 */
  async listExecutions(query?: TriggerExecutionQuery): Promise<TriggerExecutionRecord[]> {
    const state = await this.readState();
    return filterHistory(state.history, query);
  }

  /** 尝试领取触发器的时间槽位；只有成功领取的实例可以执行本次定时触发。 */
  async claimCronSlot(triggerId: string, slotKey: string, ttlMs = DEFAULT_SLOT_TTL_MS): Promise<boolean> {
    const key = `${this.keyPrefix}:slot:${sha256(`${triggerId}:${slotKey}`)}`;
    const res = await this.client.set(key, '1', 'PX', Math.max(1_000, ttlMs), 'NX');
    return res === 'OK';
  }

  private stateKey(): string {
    return `${this.keyPrefix}:state`;
  }

  private async readState(): Promise<{
    cron: Record<string, PersistedCronTriggerEntry>;
    webhooks: Record<string, PersistedWebhookTriggerEntry>;
    history: TriggerExecutionRecord[];
  }> {
    const raw = await this.client.get(this.stateKey());
    if (!raw) return { cron: {}, webhooks: {}, history: [] };
    try {
      const parsed = JSON.parse(raw) as Partial<FileTriggerSnapshot>;
      return {
        cron: parsed.cron && typeof parsed.cron === 'object' ? parsed.cron : {},
        webhooks: parsed.webhooks && typeof parsed.webhooks === 'object' ? parsed.webhooks : {},
        history: Array.isArray(parsed.history) ? parsed.history : [],
      };
    } catch {
      return { cron: {}, webhooks: {}, history: [] };
    }
  }

  private async writeState(state: {
    cron: Record<string, PersistedCronTriggerEntry>;
    webhooks: Record<string, PersistedWebhookTriggerEntry>;
    history: TriggerExecutionRecord[];
  }): Promise<void> {
    await this.client.set(this.stateKey(), JSON.stringify(state));
  }

  private async withLock<T>(task: () => Promise<T>): Promise<T> {
    const lockKey = `${this.keyPrefix}:lock`;
    const token = randomUUID();
    const deadline = Date.now() + this.lockTimeoutMs;
    let acquired = false;
    while (Date.now() <= deadline) {
      const ok = await this.client.set(lockKey, token, 'PX', this.lockTtlMs, 'NX');
      if (ok === 'OK') {
        acquired = true;
        break;
      }
      await sleep(10);
    }
    if (!acquired) {
      throw new Error('Timed out waiting for Redis trigger store lock');
    }
    try {
      return await task();
    } finally {
      if (typeof this.client.eval === 'function') {
        await this.client.eval(RELEASE_LOCK_LUA, 1, lockKey, token).catch(() => undefined);
      } else {
        const current = await this.client.get(lockKey).catch(() => null);
        if (current === token) {
          await this.client.del(lockKey).catch(() => undefined);
        }
      }
    }
  }
}

const TRIGGERS_TABLE = 'flico_ai_triggers';
const TRIGGER_EXECUTIONS_TABLE = 'flico_ai_trigger_executions';
const TRIGGER_SLOTS_TABLE = 'flico_ai_trigger_cron_slots';

interface TriggerRow {
  namespace_key: string;
  kind: string;
  trigger_id: string;
  last_triggered_at: string;
  payload: string;
}

interface TriggerExecutionRow {
  namespace_key: string;
  execution_id: string;
  trigger_id: string;
  scope_key: string;
  started_at: string;
  payload: string;
}

/** 以 MySQL 表保存配置与历史，管理修改在事务中校验租户归属。 */
export class MysqlTriggerStore implements TriggerStore {
  readonly supportsScopedMutations = true;
  private readonly namespaceKey: string;
  private tableReady?: Promise<void>;

  constructor(
    private readonly database: Knex,
    namespace = 'default',
  ) {
    this.namespaceKey = sha256(namespace);
  }

  /** 读取完整配置及历史，供服务合并本机静态定义和动态定义。 */
  async loadState(): Promise<TriggerStoreState> {
    await this.ensureTables();
    const triggerRows = await this.database<TriggerRow>(TRIGGERS_TABLE)
      .where('namespace_key', this.namespaceKey)
      .select('kind', 'last_triggered_at', 'payload');

    const cron: PersistedCronTriggerEntry[] = [];
    const webhooks: PersistedWebhookTriggerEntry[] = [];
    for (const row of triggerRows) {
      const last = row.last_triggered_at || undefined;
      if (row.kind === 'cron') {
        cron.push({ config: JSON.parse(row.payload) as CronTriggerConfig, ...(last ? { lastTriggeredAt: last } : {}) });
      } else if (row.kind === 'webhook') {
        webhooks.push({ config: JSON.parse(row.payload) as WebhookTriggerConfig, ...(last ? { lastTriggeredAt: last } : {}) });
      }
    }

    const execRows = await this.database<TriggerExecutionRow>(TRIGGER_EXECUTIONS_TABLE)
      .where('namespace_key', this.namespaceKey)
      .orderBy('started_at', 'asc')
      .select('payload');
    const history = execRows.map(r => JSON.parse(r.payload) as TriggerExecutionRecord);
    return { cron, webhooks, history };
  }

  /** 保存 Cron 配置并保留未覆盖的触发时间；传入 guard 时必须检查已有记录的租户。 */
  async saveCronTrigger(config: CronTriggerConfig, lastTriggeredAt?: string, guard?: TriggerMutationGuard): Promise<void> {
    return this.saveTrigger('cron', sanitizeCronForPersistence(config), lastTriggeredAt, guard);
  }

  /** 保存 Webhook 配置；租户归属检查与写入在同一临界区中完成。 */
  async saveWebhookTrigger(config: WebhookTriggerConfig, lastTriggeredAt?: string, guard?: TriggerMutationGuard): Promise<void> {
    return this.saveTrigger('webhook', sanitizeWebhookForPersistence(config), lastTriggeredAt, guard);
  }

  /** 先用唯一键协调首次写入，再锁行检查归属并更新配置。 */
  private async saveTrigger(kind: TriggerKind, config: CronTriggerConfig | WebhookTriggerConfig, lastTriggeredAt?: string, guard?: TriggerMutationGuard): Promise<void> {
    await this.ensureTables();
    const payload = JSON.stringify(config);
    await this.database.transaction(async trx => {
      await trx.raw(
        `INSERT INTO ${TRIGGERS_TABLE} (namespace_key, kind, trigger_id, last_triggered_at, payload)
         VALUES (?, ?, ?, ?, ?) ON DUPLICATE KEY UPDATE trigger_id = VALUES(trigger_id)`,
        [this.namespaceKey, kind, config.id, lastTriggeredAt ?? '', payload],
      );
      const query = trx<TriggerRow>(TRIGGERS_TABLE).where({ namespace_key: this.namespaceKey, kind, trigger_id: config.id });
      const row = await query.forUpdate().first('payload');
      assertTriggerScope(row ? JSON.parse(row.payload) : undefined, guard);
      await trx(TRIGGERS_TABLE).where({ namespace_key: this.namespaceKey, kind, trigger_id: config.id })
        .update({ payload, ...(lastTriggeredAt ? { last_triggered_at: lastTriggeredAt } : {}) });
    });
  }

  /** 删除指定 Cron；携带 guard 时禁止删除其他租户的记录。 */
  async deleteCronTrigger(id: string, guard?: TriggerMutationGuard): Promise<void> {
    return this.deleteTrigger('cron', id, guard);
  }

  /** 删除指定 Webhook；携带 guard 时禁止删除其他租户的记录。 */
  async deleteWebhookTrigger(id: string, guard?: TriggerMutationGuard): Promise<void> {
    return this.deleteTrigger('webhook', id, guard);
  }

  /** 在同一事务内锁定记录、校验归属并删除，避免服务缓存过期导致越权。 */
  private async deleteTrigger(kind: TriggerKind, id: string, guard?: TriggerMutationGuard): Promise<void> {
    await this.ensureTables();
    await this.database.transaction(async trx => {
      const where = { namespace_key: this.namespaceKey, kind, trigger_id: id };
      const row = await trx<TriggerRow>(TRIGGERS_TABLE).where(where).forUpdate().first('payload');
      assertTriggerScope(row ? JSON.parse(row.payload) : undefined, guard);
      await trx(TRIGGERS_TABLE).where(where).del();
    });
  }

  /** 仅更新最近触发时间，不替换触发器配置。 */
  async touchTrigger(kind: TriggerKind, id: string, triggeredAt: string): Promise<void> {
    await this.ensureTables();
    await this.database<TriggerRow>(TRIGGERS_TABLE)
      .where({ namespace_key: this.namespaceKey, kind, trigger_id: id })
      .update({ last_triggered_at: triggeredAt });
  }

  /** 保存执行审计记录；历史容量的实际保留方式由后端实现决定。 */
  async appendExecution(record: TriggerExecutionRecord, _maxHistory: number): Promise<void> {
    await this.ensureTables();
    await this.database.raw(
      `INSERT INTO ${TRIGGER_EXECUTIONS_TABLE}
        (namespace_key, execution_id, trigger_id, scope_key, started_at, payload)
       VALUES (?, ?, ?, ?, ?, ?)
       ON DUPLICATE KEY UPDATE payload = VALUES(payload)`,
      [
        this.namespaceKey,
        record.executionId,
        record.triggerId,
        record.scope ?? '',
        record.startedAt,
        JSON.stringify(record),
      ],
    );
  }

  /** 读取符合租户和触发器条件的最近执行记录。 */
  async listExecutions(query?: TriggerExecutionQuery): Promise<TriggerExecutionRecord[]> {
    await this.ensureTables();
    const builder = this.database<TriggerExecutionRow>(TRIGGER_EXECUTIONS_TABLE)
      .where('namespace_key', this.namespaceKey);
    if (!query?.admin && query?.scope !== undefined) {
      builder.where('scope_key', query.scope);
    }
    if (query?.triggerId) {
      builder.where('trigger_id', query.triggerId);
    }
    const limit = Math.max(1, Math.min(2_000, Math.floor(query?.limit ?? 50)));
    const rows = await builder
      .orderBy('started_at', 'desc')
      .limit(limit)
      .select('payload');
    return rows.map(r => JSON.parse(r.payload) as TriggerExecutionRecord);
  }

  /** 尝试领取触发器的时间槽位；只有成功领取的实例可以执行本次定时触发。 */
  async claimCronSlot(triggerId: string, slotKey: string, ttlMs = DEFAULT_SLOT_TTL_MS): Promise<boolean> {
    await this.ensureTables();
    const now = Date.now();
    const expiresAt = now + Math.max(1_000, ttlMs);
    return this.database.transaction(async (trx) => {
      await trx(TRIGGER_SLOTS_TABLE)
        .where('namespace_key', this.namespaceKey)
        .where('expires_at_ms', '<=', now)
        .del();
      try {
        await trx(TRIGGER_SLOTS_TABLE).insert({
          namespace_key: this.namespaceKey,
          trigger_id: triggerId,
          slot_key: slotKey,
          expires_at_ms: expiresAt,
        });
        return true;
      } catch {
        return false;
      }
    });
  }

  private ensureTables(): Promise<void> {
    if (!this.tableReady) {
      this.tableReady = (async () => {
        await this.database.raw(`
          CREATE TABLE IF NOT EXISTS ${TRIGGERS_TABLE} (
            namespace_key VARCHAR(64) NOT NULL,
            kind VARCHAR(16) NOT NULL,
            trigger_id VARCHAR(128) NOT NULL,
            last_triggered_at VARCHAR(40) NOT NULL,
            payload LONGTEXT NOT NULL,
            PRIMARY KEY (namespace_key, kind, trigger_id)
          )
        `);
        await this.database.raw(`
          CREATE TABLE IF NOT EXISTS ${TRIGGER_EXECUTIONS_TABLE} (
            namespace_key VARCHAR(64) NOT NULL,
            execution_id VARCHAR(128) NOT NULL,
            trigger_id VARCHAR(128) NOT NULL,
            scope_key VARCHAR(128) NOT NULL,
            started_at VARCHAR(40) NOT NULL,
            payload LONGTEXT NOT NULL,
            PRIMARY KEY (namespace_key, execution_id),
            KEY idx_started_at (namespace_key, started_at)
          )
        `);
        await this.database.raw(`
          CREATE TABLE IF NOT EXISTS ${TRIGGER_SLOTS_TABLE} (
            namespace_key VARCHAR(64) NOT NULL,
            trigger_id VARCHAR(128) NOT NULL,
            slot_key VARCHAR(64) NOT NULL,
            expires_at_ms BIGINT NOT NULL,
            PRIMARY KEY (namespace_key, trigger_id, slot_key)
          )
        `);
      })();
    }
    return this.tableReady;
  }
}
