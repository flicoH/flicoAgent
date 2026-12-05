import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import type Knex from 'knex';
import type { ExecutionResult } from '../contracts';
import { withFileLock } from '../store/internal/file-lock';
import type { RedisLikeClient, RedisStoreCommonOptions } from '../store/reference/redis-store';

export const TOOL_LEDGER_STORE = Symbol('TOOL_LEDGER_STORE');

export type ToolLedgerStatus = 'running' | 'succeeded' | 'failed' | 'unknown';

/** 工具调用的持久化幂等记录；unknown 表示调用可能产生副作用但无法确认结果。 */
export interface ToolLedgerRecord {
  idempotencyKey: string;
  runId?: string;
  toolCallId?: string;
  capabilityKind: 'skill' | 'tool';
  capabilityName: string;
  inputHash: string;
  sideEffect: boolean;
  retryable: boolean;
  status: ToolLedgerStatus;
  attempts: number;
  result?: ExecutionResult;
  error?: {
    code: string;
    message: string;
  };
  lateCompleted?: boolean;
  lateOutcome?: 'succeeded' | 'failed';
  startedAt: string;
  updatedAt: string;
  completedAt?: string;
}

/** 按运行和状态筛选工具执行账本。 */
export interface ToolLedgerListQuery {
  runId?: string;
  status?: ToolLedgerStatus;
  limit?: number;
}

/** 工具执行幂等契约；同一幂等键必须原子地只允许一个调用首次领取。 */
export interface ToolLedgerStore {
  /** 读取幂等键对应的执行记录，不存在时返回 null。 */
  get(key: string): Promise<ToolLedgerRecord | null>;
  /** 原子尝试创建调用记录；已存在时返回原记录，由执行器决定重放或拒绝重试。 */
  tryAcquire(record: ToolLedgerRecord): Promise<{ acquired: boolean; existing?: ToolLedgerRecord }>;
  /** 修改已有账本记录并返回结果，不存在时返回 null。 */
  update(
    key: string,
    updater: (record: ToolLedgerRecord) => ToolLedgerRecord | void | Promise<ToolLedgerRecord | void>,
  ): Promise<ToolLedgerRecord | null>;
  /** 查询最近的执行账本记录，供故障核对和审计使用。 */
  list?(query?: ToolLedgerListQuery): Promise<ToolLedgerRecord[]>;
}

/** 递归稳定对象键顺序，使等价入参生成相同摘要。 */
function canonicalSort(value: unknown): unknown {
  if (value === null || typeof value !== 'object') {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map(item => canonicalSort(item));
  }
  const obj = value as Record<string, unknown>;
  const sorted: Record<string, unknown> = {};
  for (const key of Object.keys(obj).sort()) {
    const val = obj[key];
    if (val !== undefined) {
      sorted[key] = canonicalSort(val);
    }
  }
  return sorted;
}

/** 按规范化入参计算摘要，用于检测幂等键是否对应同一次逻辑调用。 */
export function computeToolInputHash(input: unknown): string {
  const serialized = JSON.stringify(canonicalSort(input)) ?? String(input);
  return createHash('sha256').update(serialized).digest('hex');
}

/**
 * 基于轮次、序号、工具名与规范化入参计算确定性调用 ID，
 * 避免后台任务崩溃重放时受大模型新生成随机 call.id 影响导致幂等键漂移。
 */
export function computeStableToolCallId(
  iteration: number,
  callIndex: number,
  toolName: string,
  args: unknown,
): string {
  const argHash = computeToolInputHash({ toolName, args }).slice(0, 16);
  return `iter-${iteration}:idx-${callIndex}:${toolName}:${argHash}`;
}

/** 解析副作用和重试策略；动态副作用判定异常时保守视为有副作用。 */
export function resolveCapabilityIdempotencyPolicy(
  capability: {
    approval?: 'required';
    sideEffect?: boolean | ((input: unknown) => boolean);
    retryable?: boolean;
  },
  input: unknown,
): { sideEffect: boolean; retryable: boolean } {
  let sideEffect: boolean;
  if (typeof capability.sideEffect === 'function') {
    try {
      sideEffect = Boolean(capability.sideEffect(input));
    } catch {
      sideEffect = true;
    }
  } else if (typeof capability.sideEffect === 'boolean') {
    sideEffect = capability.sideEffect;
  } else {
    sideEffect = capability.approval === 'required';
  }

  const retryable = typeof capability.retryable === 'boolean'
    ? capability.retryable
    : !sideEffect;

  return { sideEffect, retryable };
}

function cloneRecord(record: ToolLedgerRecord): ToolLedgerRecord {
  return structuredClone(record);
}

function matchesQuery(record: ToolLedgerRecord, query?: ToolLedgerListQuery): boolean {
  if (!query) return true;
  if (query.runId && record.runId !== query.runId) return false;
  if (query.status && record.status !== query.status) return false;
  return true;
}

/** 进程内幂等账本；跨进程执行需使用共享持久化后端。 */
export class InMemoryToolLedgerStore implements ToolLedgerStore {
  private readonly records = new Map<string, ToolLedgerRecord>();

  /** 读取幂等键对应的执行记录，不存在时返回 null。 */
  async get(key: string): Promise<ToolLedgerRecord | null> {
    const found = this.records.get(key);
    return found ? cloneRecord(found) : null;
  }

  /** 原子尝试创建调用记录；已存在时返回原记录，由执行器决定重放或拒绝重试。 */
  async tryAcquire(record: ToolLedgerRecord): Promise<{ acquired: boolean; existing?: ToolLedgerRecord }> {
    const existing = this.records.get(record.idempotencyKey);
    if (existing) {
      return { acquired: false, existing: cloneRecord(existing) };
    }
    const stored = cloneRecord(record);
    this.records.set(record.idempotencyKey, stored);
    return { acquired: true };
  }

  /** 修改已有账本记录并返回结果，不存在时返回 null。 */
  async update(
    key: string,
    updater: (record: ToolLedgerRecord) => ToolLedgerRecord | void | Promise<ToolLedgerRecord | void>,
  ): Promise<ToolLedgerRecord | null> {
    const existing = this.records.get(key);
    if (!existing) return null;
    const draft = cloneRecord(existing);
    const next = (await updater(draft)) ?? draft;
    this.records.set(key, cloneRecord(next));
    return cloneRecord(next);
  }

  /** 查询最近的执行账本记录，供故障核对和审计使用。 */
  async list(query?: ToolLedgerListQuery): Promise<ToolLedgerRecord[]> {
    const items = [...this.records.values()]
      .filter(item => matchesQuery(item, query))
      .sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt));
    const limit = typeof query?.limit === 'number' && query.limit > 0 ? Math.floor(query.limit) : items.length;
    return items.slice(0, limit).map(cloneRecord);
  }
}

interface FileLedgerEnvelope {
  version: 1;
  records: Record<string, ToolLedgerRecord>;
}

/** 以文件锁保护幂等键领取和执行结果更新。 */
export class FileToolLedgerStore implements ToolLedgerStore {
  private readonly lockPath: string;

  constructor(
    private readonly filePath: string,
    private readonly lockOptions: { lockTtlMs?: number; lockTimeoutMs?: number; lockRenewIntervalMs?: number } = {},
  ) {
    this.lockPath = `${filePath}.lock`;
  }

  /** 读取幂等键对应的执行记录，不存在时返回 null。 */
  async get(key: string): Promise<ToolLedgerRecord | null> {
    const snapshot = await this.readEnvelope();
    const record = snapshot.records[key];
    return record ? cloneRecord(record) : null;
  }

  /** 原子尝试创建调用记录；已存在时返回原记录，由执行器决定重放或拒绝重试。 */
  async tryAcquire(record: ToolLedgerRecord): Promise<{ acquired: boolean; existing?: ToolLedgerRecord }> {
    return withFileLock(this.lockPath, async () => {
      const snapshot = await this.readEnvelope();
      const existing = snapshot.records[record.idempotencyKey];
      if (existing) {
        return { acquired: false, existing: cloneRecord(existing) };
      }
      snapshot.records[record.idempotencyKey] = cloneRecord(record);
      await this.writeEnvelope(snapshot);
      return { acquired: true };
    }, this.lockOptions);
  }

  /** 修改已有账本记录并返回结果，不存在时返回 null。 */
  async update(
    key: string,
    updater: (record: ToolLedgerRecord) => ToolLedgerRecord | void | Promise<ToolLedgerRecord | void>,
  ): Promise<ToolLedgerRecord | null> {
    return withFileLock(this.lockPath, async () => {
      const snapshot = await this.readEnvelope();
      const existing = snapshot.records[key];
      if (!existing) return null;
      const draft = cloneRecord(existing);
      const next = (await updater(draft)) ?? draft;
      snapshot.records[key] = cloneRecord(next);
      await this.writeEnvelope(snapshot);
      return cloneRecord(next);
    }, this.lockOptions);
  }

  /** 查询最近的执行账本记录，供故障核对和审计使用。 */
  async list(query?: ToolLedgerListQuery): Promise<ToolLedgerRecord[]> {
    const snapshot = await this.readEnvelope();
    const items = Object.values(snapshot.records)
      .filter(item => matchesQuery(item, query))
      .sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt));
    const limit = typeof query?.limit === 'number' && query.limit > 0 ? Math.floor(query.limit) : items.length;
    return items.slice(0, limit).map(cloneRecord);
  }

  private async readEnvelope(): Promise<FileLedgerEnvelope> {
    try {
      const raw = await readFile(this.filePath, 'utf8');
      const parsed = JSON.parse(raw) as Partial<FileLedgerEnvelope>;
      if (parsed && typeof parsed === 'object' && parsed.records && typeof parsed.records === 'object') {
        return { version: 1, records: parsed.records };
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        throw error;
      }
    }
    return { version: 1, records: {} };
  }

  private async writeEnvelope(envelope: FileLedgerEnvelope): Promise<void> {
    await mkdir(dirname(this.filePath), { recursive: true });
    const temp = `${this.filePath}.${randomUUID()}.tmp`;
    await writeFile(temp, JSON.stringify(envelope, null, 2), 'utf8');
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

/** 以 Redis 共享幂等记录，协调多实例对同一调用的执行。 */
export class RedisToolLedgerStore implements ToolLedgerStore {
  private readonly keyPrefix: string;
  private readonly ttlMs?: number;
  private readonly lockTtlMs: number;
  private readonly lockTimeoutMs: number;

  constructor(
    private readonly client: RedisLikeClient,
    options: RedisStoreCommonOptions & { lockTtlMs?: number; lockTimeoutMs?: number } = {},
  ) {
    const base = options.prefix ?? 'flico';
    const ns = options.namespace ?? 'default';
    this.keyPrefix = `${base}:tool-ledger:${ns}`;
    this.ttlMs = typeof options.ttlMs === 'number' && options.ttlMs > 0 ? Math.floor(options.ttlMs) : undefined;
    this.lockTtlMs = Math.max(50, Math.floor(options.lockTtlMs ?? 30_000));
    this.lockTimeoutMs = Math.max(100, Math.floor(options.lockTimeoutMs ?? 15_000));
  }

  /** 读取幂等键对应的执行记录，不存在时返回 null。 */
  async get(key: string): Promise<ToolLedgerRecord | null> {
    const raw = await this.client.get(this.recordKey(key));
    return raw ? (JSON.parse(raw) as ToolLedgerRecord) : null;
  }

  /** 原子尝试创建调用记录；已存在时返回原记录，由执行器决定重放或拒绝重试。 */
  async tryAcquire(record: ToolLedgerRecord): Promise<{ acquired: boolean; existing?: ToolLedgerRecord }> {
    return this.withLock(record.idempotencyKey, async () => {
      const existing = await this.get(record.idempotencyKey);
      if (existing) {
        return { acquired: false, existing };
      }
      await this.save(record);
      return { acquired: true };
    });
  }

  /** 修改已有账本记录并返回结果，不存在时返回 null。 */
  async update(
    key: string,
    updater: (record: ToolLedgerRecord) => ToolLedgerRecord | void | Promise<ToolLedgerRecord | void>,
  ): Promise<ToolLedgerRecord | null> {
    return this.withLock(key, async () => {
      const existing = await this.get(key);
      if (!existing) return null;
      const next = (await updater(cloneRecord(existing))) ?? existing;
      await this.save(next);
      return cloneRecord(next);
    });
  }

  private recordKey(key: string): string {
    return `${this.keyPrefix}:entry:${sha256(key)}`;
  }

  private async save(record: ToolLedgerRecord): Promise<void> {
    const payload = JSON.stringify(record);
    const key = this.recordKey(record.idempotencyKey);
    if (this.ttlMs) {
      await this.client.set(key, payload, 'PX', this.ttlMs);
    } else {
      await this.client.set(key, payload);
    }
  }

  private async withLock<T>(idempotencyKey: string, task: () => Promise<T>): Promise<T> {
    const lockKey = `${this.keyPrefix}:lock:${sha256(idempotencyKey)}`;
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
      throw new Error(`Timed out waiting for Redis tool ledger lock "${idempotencyKey}"`);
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

const TOOL_LEDGER_TABLE = 'flico_ai_tool_ledger';

interface ToolLedgerRow {
  namespace_key: string;
  idempotency_key: string;
  run_id: string;
  status: string;
  updated_at: string;
  payload: string;
}

/** 以 MySQL 保存调用账本，并通过唯一记录协调首次领取。 */
export class MysqlToolLedgerStore implements ToolLedgerStore {
  private readonly namespaceKey: string;
  private tableReady?: Promise<void>;

  constructor(
    private readonly database: Knex,
    namespace = 'default',
  ) {
    this.namespaceKey = sha256(namespace);
  }

  /** 读取幂等键对应的执行记录，不存在时返回 null。 */
  async get(key: string): Promise<ToolLedgerRecord | null> {
    await this.ensureTable();
    const row = await this.database<ToolLedgerRow>(TOOL_LEDGER_TABLE)
      .where({ namespace_key: this.namespaceKey, idempotency_key: key })
      .first('payload');
    return row ? (JSON.parse(row.payload) as ToolLedgerRecord) : null;
  }

  /** 原子尝试创建调用记录；已存在时返回原记录，由执行器决定重放或拒绝重试。 */
  async tryAcquire(record: ToolLedgerRecord): Promise<{ acquired: boolean; existing?: ToolLedgerRecord }> {
    await this.ensureTable();
    return this.database.transaction(async (trx) => {
      const existingRow = await trx<ToolLedgerRow>(TOOL_LEDGER_TABLE)
        .where({ namespace_key: this.namespaceKey, idempotency_key: record.idempotencyKey })
        .forUpdate()
        .first('payload');
      if (existingRow) {
        return { acquired: false, existing: JSON.parse(existingRow.payload) as ToolLedgerRecord };
      }
      await this.upsertWith(trx, record);
      return { acquired: true };
    });
  }

  /** 修改已有账本记录并返回结果，不存在时返回 null。 */
  async update(
    key: string,
    updater: (record: ToolLedgerRecord) => ToolLedgerRecord | void | Promise<ToolLedgerRecord | void>,
  ): Promise<ToolLedgerRecord | null> {
    await this.ensureTable();
    return this.database.transaction(async (trx) => {
      const existingRow = await trx<ToolLedgerRow>(TOOL_LEDGER_TABLE)
        .where({ namespace_key: this.namespaceKey, idempotency_key: key })
        .forUpdate()
        .first('payload');
      if (!existingRow) return null;
      const existing = JSON.parse(existingRow.payload) as ToolLedgerRecord;
      const next = (await updater(cloneRecord(existing))) ?? existing;
      await this.upsertWith(trx, next);
      return cloneRecord(next);
    });
  }

  /** 查询最近的执行账本记录，供故障核对和审计使用。 */
  async list(query?: ToolLedgerListQuery): Promise<ToolLedgerRecord[]> {
    await this.ensureTable();
    const builder = this.database<ToolLedgerRow>(TOOL_LEDGER_TABLE)
      .where('namespace_key', this.namespaceKey);
    if (query?.runId) {
      builder.where('run_id', query.runId);
    }
    if (query?.status) {
      builder.where('status', query.status);
    }
    builder.orderBy('updated_at', 'desc');
    if (typeof query?.limit === 'number' && query.limit > 0) {
      builder.limit(Math.floor(query.limit));
    }
    const rows = await builder.select('payload');
    return rows.map(row => JSON.parse(row.payload) as ToolLedgerRecord);
  }

  private async upsertWith(db: Knex | Knex.Transaction, record: ToolLedgerRecord): Promise<void> {
    await db.raw(
      `INSERT INTO ${TOOL_LEDGER_TABLE}
        (namespace_key, idempotency_key, run_id, status, updated_at, payload)
       VALUES (?, ?, ?, ?, ?, ?)
       ON DUPLICATE KEY UPDATE
        run_id = VALUES(run_id),
        status = VALUES(status),
        updated_at = VALUES(updated_at),
        payload = VALUES(payload)`,
      [
        this.namespaceKey,
        record.idempotencyKey,
        record.runId ?? '',
        record.status,
        record.updatedAt,
        JSON.stringify(record),
      ],
    );
  }

  private ensureTable(): Promise<void> {
    if (!this.tableReady) {
      this.tableReady = this.database.raw(`
        CREATE TABLE IF NOT EXISTS ${TOOL_LEDGER_TABLE} (
          namespace_key VARCHAR(64) NOT NULL,
          idempotency_key VARCHAR(255) NOT NULL,
          run_id VARCHAR(128) NOT NULL,
          status VARCHAR(32) NOT NULL,
          updated_at VARCHAR(40) NOT NULL,
          payload LONGTEXT NOT NULL,
          PRIMARY KEY (namespace_key, idempotency_key),
          KEY idx_run_id (namespace_key, run_id)
        )
      `).then(() => undefined);
    }
    return this.tableReady;
  }
}
