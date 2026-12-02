import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import type Knex from 'knex';
import type { ConfigService } from '../../config/config.service';
import {
  isPostgresDriver,
  requireMysqlConnection,
  requirePostgresConnection,
} from '../store/internal/load-store-config';
import { withFileLock } from '../store/internal/file-lock';
import type { RedisLikeClient } from '../store/reference/redis-store';
import type {
  LongTermMemoryOptions,
  LongTermMemoryStore,
  LongTermMemoryStoreOptions,
  LongTermMemoryUpdateResult,
  UserProfileRecord,
} from './long-term-memory.interface';

const MYSQL_LOCK_TIMEOUT_SECONDS = 10;
const REDIS_LOCK_TTL_MS = 10_000;
const REDIS_LOCK_WAIT_MS = 10_000;

function serializeByKey<T>(
  locks: Map<string, Promise<unknown>>,
  key: string,
  fn: () => Promise<T>,
): Promise<T> {
  const prev = locks.get(key) ?? Promise.resolve();
  const next = prev.then(fn);
  const tracked = next.catch(() => undefined).finally(() => {
    if (locks.get(key) === tracked) {
      locks.delete(key);
    }
  });
  locks.set(key, tracked);
  return next;
}

function parseProfilePayload(raw: unknown): UserProfileRecord | null {
  if (!raw) return null;
  const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
  if (!parsed || typeof parsed !== 'object' || !Array.isArray((parsed as UserProfileRecord).facts)) {
    return null;
  }
  return parsed as UserProfileRecord;
}

export function computeUserProfileKey(scope: string | undefined, userId: string): string {
  const cleanUser = userId.trim();
  const cleanScope = scope ?? '';
  return `user-profile-${createHash('sha256').update(JSON.stringify([cleanScope, cleanUser])).digest('hex')}`;
}

export class InMemoryLongTermMemoryStore implements LongTermMemoryStore {
  private readonly records = new Map<string, UserProfileRecord>();
  private readonly locks = new Map<string, Promise<unknown>>();

  async load(key: string): Promise<UserProfileRecord | null> {
    const found = this.records.get(key);
    return found ? structuredClone(found) : null;
  }

  async save(record: UserProfileRecord): Promise<void> {
    await serializeByKey(this.locks, record.key, async () => {
      this.records.set(record.key, structuredClone(record));
    });
  }

  async delete(key: string): Promise<void> {
    await serializeByKey(this.locks, key, async () => {
      this.records.delete(key);
    });
  }

  async update<T>(
    key: string,
    updater: (
      current: UserProfileRecord | null,
    ) => Promise<LongTermMemoryUpdateResult<T>> | LongTermMemoryUpdateResult<T>,
  ): Promise<T> {
    return serializeByKey(this.locks, key, async () => {
      const found = this.records.get(key);
      const current = found ? structuredClone(found) : null;
      const { record, result } = await updater(current);
      if (record === null) {
        this.records.delete(key);
      } else if (record !== undefined) {
        this.records.set(key, structuredClone(record));
      }
      return result;
    });
  }

  async list(query: { scope?: string; offset?: number; limit?: number } = {}): Promise<UserProfileRecord[]> {
    const offset = query.offset ?? 0;
    const limit = query.limit ?? 50;
    return [...this.records.values()]
      .filter(item => query.scope === undefined || item.scope === query.scope)
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .slice(offset, offset + limit)
      .map(item => structuredClone(item));
  }
}

export class FileLongTermMemoryStore implements LongTermMemoryStore {
  constructor(private readonly dir: string) {}

  async load(key: string): Promise<UserProfileRecord | null> {
    try {
      const raw = await readFile(this.filePath(key), 'utf8');
      return parseProfilePayload(raw);
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') {
        return null;
      }
      throw error;
    }
  }

  async save(record: UserProfileRecord): Promise<void> {
    await this.serialize(record.key, () => this.saveUnsafe(record));
  }

  async delete(key: string): Promise<void> {
    await this.serialize(key, () => this.deleteUnsafe(key));
  }

  async update<T>(
    key: string,
    updater: (
      current: UserProfileRecord | null,
    ) => Promise<LongTermMemoryUpdateResult<T>> | LongTermMemoryUpdateResult<T>,
  ): Promise<T> {
    return this.serialize(key, async () => {
      const current = await this.load(key);
      const { record, result } = await updater(current);
      if (record === null) {
        await this.deleteUnsafe(key);
      } else if (record !== undefined) {
        await this.saveUnsafe(record);
      }
      return result;
    });
  }

  async list(query: { scope?: string; offset?: number; limit?: number } = {}): Promise<UserProfileRecord[]> {
    let entries: string[];
    try {
      entries = await readdir(this.dir);
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') {
        return [];
      }
      throw error;
    }
    const items: UserProfileRecord[] = [];
    for (const file of entries) {
      if (!file.endsWith('.json')) continue;
      try {
        const raw = await readFile(join(this.dir, file), 'utf8');
        const parsed = parseProfilePayload(raw);
        if (!parsed) continue;
        if (query.scope !== undefined && parsed.scope !== query.scope) continue;
        items.push(parsed);
      } catch {
        // 忽略损坏单文件
      }
    }
    const offset = query.offset ?? 0;
    const limit = query.limit ?? 50;
    return items.sort((a, b) => b.updatedAt - a.updatedAt).slice(offset, offset + limit);
  }

  private async saveUnsafe(record: UserProfileRecord): Promise<void> {
    await mkdir(this.dir, { recursive: true });
    const target = this.filePath(record.key);
    const tmp = `${target}.${process.pid}.${randomUUID()}.tmp`;
    await writeFile(tmp, `${JSON.stringify(record, null, 2)}\n`, 'utf8');
    await rename(tmp, target);
  }

  private async deleteUnsafe(key: string): Promise<void> {
    try {
      await unlink(this.filePath(key));
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT') {
        throw error;
      }
    }
  }

  private filePath(key: string): string {
    const safe = key.replace(/[^a-zA-Z0-9_.-]/g, '_');
    return join(this.dir, `${safe}.json`);
  }

  private serialize<T>(key: string, fn: () => Promise<T>): Promise<T> {
    return withFileLock(`${this.filePath(key)}.lock`, fn);
  }
}

export class MysqlLongTermMemoryStore implements LongTermMemoryStore {
  private readonly tableName = 'flico_ai_user_memory_profiles';
  private readonly locks = new Map<string, Promise<unknown>>();

  constructor(
    private readonly db: Knex,
    private readonly namespace = 'default',
  ) {}

  async load(key: string): Promise<UserProfileRecord | null> {
    const row = await this.db(this.tableName)
      .where({ namespace: this.namespace, profile_key: key })
      .first();
    if (!row) return null;
    return parseProfilePayload(row.payload_json);
  }

  async save(record: UserProfileRecord): Promise<void> {
    await this.upsertWith(this.db, record);
  }

  async delete(key: string): Promise<void> {
    await this.db(this.tableName)
      .where({ namespace: this.namespace, profile_key: key })
      .del();
  }

  async update<T>(
    key: string,
    updater: (
      current: UserProfileRecord | null,
    ) => Promise<LongTermMemoryUpdateResult<T>> | LongTermMemoryUpdateResult<T>,
  ): Promise<T> {
    return serializeByKey(this.locks, key, async () => {
      if (typeof this.db.transaction !== 'function') {
        const current = await this.load(key);
        const { record, result } = await updater(current);
        if (record === null) await this.delete(key);
        else if (record !== undefined) await this.save(record);
        return result;
      }
      return this.withAdvisoryLock(key, async (connection) => {
        const runTx = async (trx: Knex.Transaction): Promise<T> => {
          const query = trx(this.tableName).where({ namespace: this.namespace, profile_key: key });
          const row = typeof query.forUpdate === 'function' ? await query.forUpdate().first() : await query.first();
          const current = row ? parseProfilePayload(row.payload_json) : null;
          const { record, result } = await updater(current);
          if (record === null) {
            await trx(this.tableName).where({ namespace: this.namespace, profile_key: key }).del();
          } else if (record !== undefined) {
            await this.upsertWith(trx, record);
          }
          return result;
        };
        return connection
          ? this.db.transaction(runTx, { connection })
          : this.db.transaction(runTx);
      });
    });
  }

  async list(query: { scope?: string; offset?: number; limit?: number } = {}): Promise<UserProfileRecord[]> {
    let builder = this.db(this.tableName).where({ namespace: this.namespace });
    if (query.scope !== undefined) {
      builder = builder.andWhere({ scope: query.scope });
    }
    const rows = await builder
      .orderBy('updated_at', 'desc')
      .offset(query.offset ?? 0)
      .limit(query.limit ?? 50);
    return rows
      .map((row: { payload_json: string | UserProfileRecord }) => parseProfilePayload(row.payload_json))
      .filter((item): item is UserProfileRecord => item !== null);
  }

  private async upsertWith(executor: Knex | Knex.Transaction, record: UserProfileRecord): Promise<void> {
    const payloadJson = JSON.stringify(record);
    await executor.raw(
      `INSERT INTO ?? (namespace, profile_key, scope, user_id, payload_json, updated_at)
       VALUES (?, ?, ?, ?, ?, ?)
       ON DUPLICATE KEY UPDATE
         scope = VALUES(scope),
         user_id = VALUES(user_id),
         payload_json = VALUES(payload_json),
         updated_at = VALUES(updated_at)`,
      [
        this.tableName,
        this.namespace,
        record.key,
        record.scope ?? '',
        record.userId,
        payloadJson,
        record.updatedAt,
      ],
    );
  }

  private async withAdvisoryLock<T>(
    key: string,
    operation: (connection?: unknown) => Promise<T>,
  ): Promise<T> {
    const client = (this.db as unknown as {
      client?: {
        acquireConnection?: () => Promise<unknown>;
        releaseConnection?: (conn: unknown) => Promise<void> | void;
      };
    }).client;
    if (!client || typeof client.acquireConnection !== 'function' || typeof client.releaseConnection !== 'function') {
      return operation(undefined);
    }

    const lockName = `flico_ltm_${createHash('sha256').update(`${this.namespace}:${key}`).digest('hex').slice(0, 48)}`;
    const connection = await client.acquireConnection();
    let acquired = false;
    try {
      const lockRes = await this.db.raw('SELECT GET_LOCK(?, ?) AS acquired', [lockName, MYSQL_LOCK_TIMEOUT_SECONDS]).connection(connection);
      const rows = Array.isArray(lockRes) ? lockRes[0] : (lockRes?.rows ?? []);
      const flag = Array.isArray(rows) ? Number((rows[0] as { acquired?: unknown } | undefined)?.acquired) : 0;
      if (flag !== 1) {
        throw new Error(`Timed out acquiring MySQL lock for user memory profile "${key}"`);
      }
      acquired = true;
      return await operation(connection);
    } finally {
      if (acquired) {
        await this.db.raw('SELECT RELEASE_LOCK(?)', [lockName]).connection(connection).catch(() => undefined);
      }
      await Promise.resolve(client.releaseConnection(connection)).catch(() => undefined);
    }
  }
}

/**
 * PostgreSQL 跨会话长期记忆存储 (PostgresLongTermMemoryStore)
 * 使用 JSONB + ON CONFLICT (namespace, profile_key) DO UPDATE 与事务级 Advisory Lock 实现原子更新。
 */
export class PostgresLongTermMemoryStore implements LongTermMemoryStore {
  private readonly tableName = 'flico_ai_user_memory_profiles';
  private readonly locks = new Map<string, Promise<unknown>>();

  constructor(
    private readonly db: Knex,
    private readonly namespace = 'default',
  ) {}

  async load(key: string): Promise<UserProfileRecord | null> {
    const row = await this.db(this.tableName)
      .where({ namespace: this.namespace, profile_key: key })
      .first();
    if (!row) return null;
    return parseProfilePayload(row.payload_json);
  }

  async save(record: UserProfileRecord): Promise<void> {
    await this.upsertWith(this.db, record);
  }

  async delete(key: string): Promise<void> {
    await this.db(this.tableName)
      .where({ namespace: this.namespace, profile_key: key })
      .del();
  }

  async update<T>(
    key: string,
    updater: (
      current: UserProfileRecord | null,
    ) => Promise<LongTermMemoryUpdateResult<T>> | LongTermMemoryUpdateResult<T>,
  ): Promise<T> {
    return serializeByKey(this.locks, key, async () => {
      if (typeof this.db.transaction !== 'function') {
        const current = await this.load(key);
        const { record, result } = await updater(current);
        if (record === null) await this.delete(key);
        else if (record !== undefined) await this.save(record);
        return result;
      }
      return this.db.transaction(async (trx) => {
        await trx.raw('SELECT pg_advisory_xact_lock(hashtext(?), hashtext(?))', [this.namespace, key]);
        const query = trx(this.tableName).where({ namespace: this.namespace, profile_key: key });
        const row = typeof query.forUpdate === 'function' ? await query.forUpdate().first() : await query.first();
        const current = row ? parseProfilePayload(row.payload_json) : null;
        const { record, result } = await updater(current);
        if (record === null) {
          await trx(this.tableName).where({ namespace: this.namespace, profile_key: key }).del();
        } else if (record !== undefined) {
          await this.upsertWith(trx, record);
        }
        return result;
      });
    });
  }

  async list(query: { scope?: string; offset?: number; limit?: number } = {}): Promise<UserProfileRecord[]> {
    let builder = this.db(this.tableName).where({ namespace: this.namespace });
    if (query.scope !== undefined) {
      builder = builder.andWhere({ scope: query.scope });
    }
    const rows = await builder
      .orderBy('updated_at', 'desc')
      .offset(query.offset ?? 0)
      .limit(query.limit ?? 50);
    return rows
      .map((row: { payload_json: string | UserProfileRecord }) => parseProfilePayload(row.payload_json))
      .filter((item): item is UserProfileRecord => item !== null);
  }

  private async upsertWith(executor: Knex | Knex.Transaction, record: UserProfileRecord): Promise<void> {
    const payloadJson = JSON.stringify(record);
    await executor.raw(
      `INSERT INTO ?? (namespace, profile_key, scope, user_id, payload_json, updated_at)
       VALUES (?, ?, ?, ?, ?::jsonb, ?)
       ON CONFLICT (namespace, profile_key) DO UPDATE SET
         scope = EXCLUDED.scope,
         user_id = EXCLUDED.user_id,
         payload_json = EXCLUDED.payload_json,
         updated_at = EXCLUDED.updated_at`,
      [
        this.tableName,
        this.namespace,
        record.key,
        record.scope ?? '',
        record.userId,
        payloadJson,
        record.updatedAt,
      ],
    );
  }
}

export class RedisLongTermMemoryStore implements LongTermMemoryStore {
  private readonly prefix: string;
  private readonly namespace: string;
  private readonly ttlMs?: number;
  private readonly locks = new Map<string, Promise<unknown>>();

  constructor(
    private readonly client: RedisLikeClient,
    options: { namespace?: string; prefix?: string; ttlMs?: number } = {},
  ) {
    this.namespace = options.namespace ?? 'default';
    this.prefix = options.prefix ?? 'flico';
    this.ttlMs = options.ttlMs;
  }

  private dataKey(key: string): string {
    return `${this.prefix}:user-memory:${this.namespace}:item:${key}`;
  }

  private lockKey(key: string): string {
    return `${this.prefix}:user-memory:${this.namespace}:lock:${key}`;
  }

  private indexKey(scope?: string): string {
    return `${this.prefix}:user-memory:${this.namespace}:idx:${scope ?? '__all__'}`;
  }

  async load(key: string): Promise<UserProfileRecord | null> {
    const raw = await this.client.get(this.dataKey(key));
    if (!raw) return null;
    try {
      return parseProfilePayload(raw);
    } catch {
      return null;
    }
  }

  async save(record: UserProfileRecord): Promise<void> {
    const serialized = JSON.stringify(record);
    if (this.ttlMs && this.ttlMs > 0) {
      await this.client.set(this.dataKey(record.key), serialized, 'PX', this.ttlMs);
    } else {
      await this.client.set(this.dataKey(record.key), serialized);
    }
    if (typeof this.client.zadd === 'function') {
      await this.client.zadd(this.indexKey(undefined), record.updatedAt, record.key);
      if (record.scope !== undefined) {
        await this.client.zadd(this.indexKey(record.scope), record.updatedAt, record.key);
      }
    }
  }

  async delete(key: string): Promise<void> {
    await this.client.del(this.dataKey(key));
  }

  async update<T>(
    key: string,
    updater: (
      current: UserProfileRecord | null,
    ) => Promise<LongTermMemoryUpdateResult<T>> | LongTermMemoryUpdateResult<T>,
  ): Promise<T> {
    return serializeByKey(this.locks, key, async () => {
      const lockKey = this.lockKey(key);
      const token = randomUUID();
      const deadline = Date.now() + REDIS_LOCK_WAIT_MS;
      let acquired = false;
      while (Date.now() <= deadline) {
        const res = await this.client.set(lockKey, token, 'PX', REDIS_LOCK_TTL_MS, 'NX');
        if (res === 'OK' || res === true) {
          acquired = true;
          break;
        }
        await new Promise(resolve => setTimeout(resolve, 15));
      }
      if (!acquired) {
        throw new Error(`Timed out acquiring Redis lock for user memory profile "${key}"`);
      }
      try {
        const current = await this.load(key);
        const { record, result } = await updater(current);
        if (record === null) {
          await this.delete(key);
        } else if (record !== undefined) {
          await this.save(record);
        }
        return result;
      } finally {
        const currentToken = await this.client.get(lockKey).catch(() => null);
        if (currentToken === token) {
          await this.client.del(lockKey).catch(() => undefined);
        }
      }
    });
  }

  async list(query: { scope?: string; offset?: number; limit?: number } = {}): Promise<UserProfileRecord[]> {
    if (typeof this.client.zrevrange !== 'function') {
      return [];
    }
    const offset = query.offset ?? 0;
    const limit = query.limit ?? 50;
    const keys = await this.client.zrevrange(this.indexKey(query.scope), offset, offset + limit - 1);
    const items: UserProfileRecord[] = [];
    for (const k of keys) {
      const loaded = await this.load(k);
      if (loaded && (query.scope === undefined || loaded.scope === query.scope)) {
        items.push(loaded);
      }
    }
    return items;
  }
}

function readLongTermRawOptions(config?: Pick<ConfigService, 'get'>): LongTermMemoryOptions | undefined {
  if (!config) return undefined;
  const ai = config.get<{
    memory?: { longTerm?: LongTermMemoryOptions };
    store?: { memory?: { longTerm?: LongTermMemoryOptions } };
  }>('ai');
  return ai?.memory?.longTerm
    ?? config.get<LongTermMemoryOptions>('ai.memory.longTerm')
    ?? ai?.store?.memory?.longTerm
    ?? config.get<LongTermMemoryOptions>('ai.store.memory.longTerm');
}

export function resolveLongTermMemoryStoreDriverName(config?: Pick<ConfigService, 'get'>): string {
  const raw = readLongTermRawOptions(config)?.store;
  if (typeof raw === 'string') return 'file';
  if (raw?.use) return 'custom';
  if (isPostgresDriver(raw?.driver)) return 'postgres';
  return raw?.driver ?? 'file';
}

export async function resolveLongTermMemoryStore(
  config: ConfigService,
  connection?: Knex,
): Promise<LongTermMemoryStore> {
  const raw = readLongTermRawOptions(config)?.store;
  if (typeof raw === 'string' && raw.trim()) {
    return new FileLongTermMemoryStore(resolve(process.cwd(), raw.trim()));
  }
  const settings = raw && typeof raw === 'object' ? (raw as LongTermMemoryStoreOptions) : undefined;
  if (settings?.use !== undefined) {
    const store = typeof settings.use === 'function' ? await settings.use(config) : settings.use;
    if (typeof store?.load !== 'function' || typeof store?.save !== 'function') {
      throw new Error('ai.memory.longTerm.store.use must provide a LongTermMemoryStore');
    }
    return store;
  }
  const driver = settings?.driver ?? 'file';
  if (driver === 'memory') {
    return new InMemoryLongTermMemoryStore();
  }
  if (driver === 'file') {
    const dir = typeof settings?.path === 'string' && settings.path.trim()
      ? resolve(process.cwd(), settings.path.trim())
      : resolve(process.cwd(), 'data/user-memory');
    return new FileLongTermMemoryStore(dir);
  }
  const namespace = settings?.namespace ?? 'default';
  const dbConn = (settings?.connection as Knex | undefined) ?? connection;
  if (driver === 'mysql') {
    return new MysqlLongTermMemoryStore(
      requireMysqlConnection(dbConn, 'ai.memory.longTerm.store'),
      namespace,
    );
  }
  if (isPostgresDriver(driver)) {
    return new PostgresLongTermMemoryStore(
      requirePostgresConnection(dbConn, 'ai.memory.longTerm.store'),
      namespace,
    );
  }
  if (driver === 'redis') {
    if (!settings?.client || typeof settings.client.get !== 'function') {
      throw new Error('ai.memory.longTerm.store with driver "redis" requires a RedisLikeClient at client');
    }
    return new RedisLongTermMemoryStore(settings.client, {
      namespace,
      prefix: settings.prefix,
      ttlMs: settings.ttlMs,
    });
  }
  throw new Error(`Unsupported ai.memory.longTerm.store.driver "${driver}"`);
}
