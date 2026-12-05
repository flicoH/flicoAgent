import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type Knex from 'knex';
import { ConfigService } from '../../../config/config.service';
import { resolveMemoryPath } from '../../memory/internal/load-memory-config';
import {
  FileJobStore,
  InMemoryJobStore,
  type JobStore,
  MysqlJobStore,
  RedisJobStore,
} from '../../runtime/jobs/job-store';
import {
  FileToolLedgerStore,
  InMemoryToolLedgerStore,
  MysqlToolLedgerStore,
  RedisToolLedgerStore,
  type ToolLedgerStore,
} from '../../tool/tool-ledger';
import {
  FileTriggerStore,
  InMemoryTriggerStore,
  MysqlTriggerStore,
  RedisTriggerStore,
  type TriggerStore,
} from '../../trigger/trigger-store';
import { FileMemoryStore } from '../reference/file-memory.store';
import { FileTraceStore } from '../reference/file-trace.store';
import { FileVectorStore } from '../reference/file-vector.store';
import { MysqlMemoryStore } from '../reference/mysql-memory.store';
import { MysqlTraceStore } from '../reference/mysql-trace.store';
import { MysqlVectorStore } from '../reference/mysql-vector.store';
import { PostgresMemoryStore } from '../reference/postgres-memory.store';
import { QdrantVectorStore } from '../reference/qdrant-vector.store';
import { RedisLikeClient, RedisMemoryStore, RedisTraceStore } from '../reference/redis-store';
import type { DbLockStrategy } from '../internal/db-lock';
import type { MemoryStore, TraceStore, VectorStore } from '../store.interface';

interface AiStoreConfig {
  store?: {
    trace?: unknown;
    vector?: unknown;
    memory?: unknown;
    jobs?: unknown;
    toolLedger?: unknown;
    triggers?: unknown;
  };
}

interface TraceStoreOptions {
  driver?: 'file' | 'mysql' | 'redis';
  path?: string;
  namespace?: string;
  prefix?: string;
  ttlMs?: number;
  lockTtlMs?: number;
  lockRenewIntervalMs?: number;
  lockTimeoutMs?: number;
  lockTimeoutSeconds?: number;
  lockConnection?: Knex;
  client?: RedisLikeClient;
  use?: TraceStore | ((config: ConfigService) => TraceStore | Promise<TraceStore>);
}

interface MemoryStoreConfigOptions {
  driver?: 'file' | 'mysql' | 'postgres' | 'pgsql' | 'postgresql' | 'redis';
  path?: string;
  namespace?: string;
  prefix?: string;
  ttlMs?: number;
  lockTtlMs?: number;
  lockRenewIntervalMs?: number;
  lockTimeoutMs?: number;
  lockTimeoutSeconds?: number;
  lockStrategy?: DbLockStrategy;
  lockConnection?: Knex;
  client?: RedisLikeClient;
  /** 可选独立 Knex 数据库连接（未提供时默认复用全局 DatabaseProvider.knex） */
  connection?: Knex;
  use?: MemoryStore | ((config: ConfigService) => MemoryStore | Promise<MemoryStore>);
}

interface VectorStoreOptions {
  driver?: 'file' | 'mysql' | 'qdrant';
  namespace?: string;
  url?: string;
  apiKey?: string;
  dimensions?: number;
  use?: VectorStore | ((config: ConfigService) => VectorStore | Promise<VectorStore>);
}

function validateNamespace(namespace: unknown, option: string): string {
  const value = namespace ?? 'default';
  if (typeof value !== 'string' || !/^[a-zA-Z0-9_.-]{1,128}$/.test(value)) {
    throw new Error(`Invalid ${option}.namespace`);
  }
  return value;
}

export function resolveTraceStorePath(config: ConfigService): string {
  const configured = config.get<AiStoreConfig>('ai')?.store?.trace
    ?? config.get<unknown>('ai.store.trace');
  if (typeof configured === 'string' && configured.trim()) {
    return resolve(process.cwd(), configured.trim());
  }
  if (configured && typeof configured === 'object') {
    const customPath = (configured as { path?: unknown }).path;
    if (typeof customPath === 'string' && customPath.trim()) {
      return resolve(process.cwd(), customPath.trim());
    }
  }

  const dataTrace = resolve(process.cwd(), 'data/trace');
  const elpisTrace = resolve(process.cwd(), '.elpis/trace');
  if (existsSync(dataTrace)) {
    return dataTrace;
  }
  if (existsSync(elpisTrace)) {
    return elpisTrace;
  }
  return dataTrace;
}

export function resolveVectorStorePath(config: ConfigService): string {
  const configured = config.get<AiStoreConfig>('ai')?.store?.vector
    ?? config.get<unknown>('ai.store.vector');

  if (typeof configured === 'string' && configured.trim()) {
    return resolve(process.cwd(), configured.trim());
  }

  if (configured && typeof configured === 'object') {
    const customPath = (configured as { path?: unknown }).path;
    if (typeof customPath === 'string' && customPath.trim()) {
      return resolve(process.cwd(), customPath.trim());
    }
  }

  return resolve(process.cwd(), 'data/vector.json');
}

export function requireMysqlConnection(connection: Knex | undefined, option: string): Knex {
  const dialect = (connection as { client?: { dialect?: string } } | undefined)?.client?.dialect;
  if (dialect !== 'mysql' && dialect !== 'mysql2') {
    throw new Error(`${option} requires a MySQL connection configured in db`);
  }
  return connection!;
}

export function isPostgresDriver(driver: unknown): boolean {
  return driver === 'postgres' || driver === 'pgsql' || driver === 'postgresql';
}

export function requirePostgresConnection(connection: Knex | undefined, option: string): Knex {
  const client = (connection as { client?: { dialect?: string; driverName?: string } } | undefined)?.client;
  const dialect = client?.dialect;
  const driverName = client?.driverName;
  if (
    dialect !== 'postgresql'
    && dialect !== 'postgres'
    && dialect !== 'pg'
    && driverName !== 'pg'
  ) {
    throw new Error(`${option} requires a PostgreSQL connection configured in db (e.g. client: "pg") or store.connection`);
  }
  return connection!;
}

export async function resolveTraceStore(
  config: ConfigService,
  connection?: Knex,
  lockConnection?: Knex,
): Promise<TraceStore> {
  const options = config.get<AiStoreConfig>('ai')?.store?.trace ?? config.get('ai.store.trace');
  const settings = typeof options === 'object' && options !== null ? options as TraceStoreOptions : undefined;
  if (settings?.use !== undefined) {
    const store = typeof settings.use === 'function' ? await settings.use(config) : settings.use;
    if (typeof store?.save !== 'function' || typeof store?.load !== 'function') {
      throw new Error('ai.store.trace.use must provide a TraceStore');
    }
    return store;
  }
  if (!settings?.driver || settings.driver === 'file') {
    return new FileTraceStore(resolveTraceStorePath(config), {
      lockTtlMs: settings?.lockTtlMs,
      lockRenewIntervalMs: settings?.lockRenewIntervalMs,
      lockTimeoutMs: settings?.lockTimeoutMs,
    });
  }
  const namespace = validateNamespace(settings.namespace, 'ai.store.trace');
  if (settings.driver === 'mysql') {
    const resolvedLockConn = settings.lockConnection ?? lockConnection;
    return new MysqlTraceStore(requireMysqlConnection(connection, 'ai.store.trace'), namespace, {
      lockTimeoutSeconds: settings.lockTimeoutSeconds,
      ...(resolvedLockConn ? { lockConnection: requireMysqlConnection(resolvedLockConn, 'ai.store.trace.lockConnection') } : {}),
    });
  }
  if (settings.driver === 'redis') {
    if (!settings.client || typeof settings.client.get !== 'function' || typeof settings.client.set !== 'function') {
      throw new Error('ai.store.trace with driver "redis" requires a RedisLikeClient at client');
    }
    return new RedisTraceStore(settings.client, {
      namespace,
      prefix: settings.prefix,
      ttlMs: settings.ttlMs,
      lockTtlMs: settings.lockTtlMs,
      lockRenewIntervalMs: settings.lockRenewIntervalMs,
      lockTimeoutMs: settings.lockTimeoutMs,
    });
  }
  throw new Error('Unsupported ai.store.trace.driver');
}

export async function resolveMemoryStore(
  config: ConfigService,
  connection?: Knex,
  lockConnection?: Knex,
): Promise<MemoryStore> {
  const options = config.get<AiStoreConfig>('ai')?.store?.memory ?? config.get('ai.store.memory');
  const settings = typeof options === 'object' && options !== null ? options as MemoryStoreConfigOptions : undefined;
  if (settings?.use !== undefined) {
    const store = typeof settings.use === 'function' ? await settings.use(config) : settings.use;
    if (typeof store?.save !== 'function' || typeof store?.load !== 'function') {
      throw new Error('ai.store.memory.use must provide a MemoryStore');
    }
    return store;
  }
  if (!settings?.driver || settings.driver === 'file') {
    return new FileMemoryStore(resolveMemoryPath(config));
  }
  const namespace = validateNamespace(settings.namespace, 'ai.store.memory');
  const resolvedLockConn = settings.lockConnection ?? lockConnection;
  if (settings.driver === 'mysql') {
    return new MysqlMemoryStore(requireMysqlConnection(settings.connection ?? connection, 'ai.store.memory'), namespace, {
      lockTimeoutSeconds: settings.lockTimeoutSeconds,
      lockTtlMs: settings.lockTtlMs,
      lockStrategy: settings.lockStrategy,
      ...(resolvedLockConn ? { lockConnection: requireMysqlConnection(resolvedLockConn, 'ai.store.memory.lockConnection') } : {}),
    });
  }
  if (isPostgresDriver(settings.driver)) {
    return new PostgresMemoryStore(
      requirePostgresConnection(settings.connection ?? connection, 'ai.store.memory'),
      namespace,
      {
        lockTimeoutSeconds: settings.lockTimeoutSeconds,
        lockTimeoutMs: settings.lockTimeoutMs,
        lockTtlMs: settings.lockTtlMs,
        lockStrategy: settings.lockStrategy,
        ...(resolvedLockConn ? { lockConnection: requirePostgresConnection(resolvedLockConn, 'ai.store.memory.lockConnection') } : {}),
      },
    );
  }
  if (settings.driver === 'redis') {
    if (!settings.client || typeof settings.client.get !== 'function' || typeof settings.client.set !== 'function') {
      throw new Error('ai.store.memory with driver "redis" requires a RedisLikeClient at client');
    }
    return new RedisMemoryStore(settings.client, {
      namespace,
      prefix: settings.prefix,
      ttlMs: settings.ttlMs,
      lockTtlMs: settings.lockTtlMs,
      lockRenewIntervalMs: settings.lockRenewIntervalMs,
      lockTimeoutMs: settings.lockTimeoutMs,
    });
  }
  throw new Error('Unsupported ai.store.memory.driver');
}

export async function resolveVectorStore(config: ConfigService, connection?: Knex): Promise<VectorStore> {
  const options = config.get<AiStoreConfig>('ai')?.store?.vector ?? config.get('ai.store.vector');
  const settings = typeof options === 'object' && options !== null ? options as VectorStoreOptions : undefined;
  if (settings?.use !== undefined) {
    const store = typeof settings.use === 'function' ? await settings.use(config) : settings.use;
    if (typeof store?.upsert !== 'function' || typeof store?.query !== 'function') {
      throw new Error('ai.store.vector.use must provide a VectorStore');
    }
    return store;
  }
  if (!settings?.driver || settings.driver === 'file') return new FileVectorStore(resolveVectorStorePath(config));
  const namespace = validateNamespace(settings.namespace, 'ai.store.vector');
  if (settings.driver === 'mysql') {
    return new MysqlVectorStore(requireMysqlConnection(connection, 'ai.store.vector'), namespace);
  }
  if (settings.driver === 'qdrant') {
    if (typeof settings.url !== 'string' || typeof settings.dimensions !== 'number') {
      throw new Error('ai.store.vector requires a Qdrant URL and vector dimensions');
    }
    return new QdrantVectorStore(settings.url, namespace, settings.dimensions, settings.apiKey);
  }
  throw new Error('Unsupported ai.store.vector.driver');
}

interface GenericRuntimeStoreOptions {
  driver?: string;
  path?: string;
  archivePath?: string;
  namespace?: string;
  prefix?: string;
  ttlMs?: number;
  terminalRetentionMs?: number;
  deadLetterRetentionMs?: number;
  lockTtlMs?: number;
  lockRenewIntervalMs?: number;
  lockTimeoutMs?: number;
  client?: RedisLikeClient;
  use?: unknown;
}

function readTraceStoreInheritance(config: ConfigService): TraceStoreOptions | undefined {
  const raw = config.get<AiStoreConfig>('ai')?.store?.trace ?? config.get('ai.store.trace');
  return typeof raw === 'object' && raw !== null ? (raw as TraceStoreOptions) : undefined;
}

function normalizeGenericStoreOptions(raw: unknown): GenericRuntimeStoreOptions | undefined {
  if (typeof raw === 'string' && raw.trim()) {
    return { driver: 'file', path: resolve(process.cwd(), raw.trim()) };
  }
  if (raw && typeof raw === 'object') {
    return raw as GenericRuntimeStoreOptions;
  }
  return undefined;
}

export async function resolveJobStore(config: ConfigService, connection?: Knex): Promise<JobStore> {
  const raw = config.get<AiStoreConfig>('ai')?.store?.jobs ?? config.get('ai.store.jobs');
  const settings = normalizeGenericStoreOptions(raw);
  if (settings?.use !== undefined) {
    const store = typeof settings.use === 'function'
      ? await (settings.use as (cfg: ConfigService) => JobStore | Promise<JobStore>)(config)
      : (settings.use as JobStore);
    if (typeof store?.enqueue !== 'function' || typeof store?.claimNext !== 'function') {
      throw new Error('ai.store.jobs.use must provide a JobStore');
    }
    return store;
  }

  const traceSettings = readTraceStoreInheritance(config);
  const driver = settings?.driver ?? traceSettings?.driver ?? 'file';
  if (driver === 'memory') {
    return new InMemoryJobStore();
  }
  if (driver === 'file') {
    const filePath = settings?.path
      ? resolve(process.cwd(), settings.path)
      : join(resolveTraceStorePath(config), '_runtime', 'jobs.json');
    return new FileJobStore(filePath, {
      lockTtlMs: settings?.lockTtlMs ?? traceSettings?.lockTtlMs,
      lockRenewIntervalMs: settings?.lockRenewIntervalMs ?? traceSettings?.lockRenewIntervalMs,
      lockTimeoutMs: settings?.lockTimeoutMs ?? traceSettings?.lockTimeoutMs,
      ...(settings?.archivePath ? { archivePath: resolve(process.cwd(), settings.archivePath) } : {}),
    });
  }
  const namespace = validateNamespace(settings?.namespace ?? traceSettings?.namespace, 'ai.store.jobs');
  if (driver === 'mysql') {
    return new MysqlJobStore(requireMysqlConnection(connection, 'ai.store.jobs'), namespace);
  }
  if (driver === 'redis') {
    const client = settings?.client ?? traceSettings?.client;
    if (!client || typeof client.get !== 'function' || typeof client.set !== 'function') {
      throw new Error('ai.store.jobs with driver "redis" requires a RedisLikeClient at client');
    }
    return new RedisJobStore(client, {
      namespace,
      prefix: settings?.prefix ?? traceSettings?.prefix,
      ttlMs: settings?.ttlMs ?? traceSettings?.ttlMs,
      terminalRetentionMs: settings?.terminalRetentionMs ?? config.get<number>('ai.runtime.jobs.terminalRetentionMs'),
      deadLetterRetentionMs: settings?.deadLetterRetentionMs ?? config.get<number>('ai.runtime.jobs.deadLetterRetentionMs'),
      lockTtlMs: settings?.lockTtlMs ?? traceSettings?.lockTtlMs,
      lockTimeoutMs: settings?.lockTimeoutMs ?? traceSettings?.lockTimeoutMs,
    });
  }
  throw new Error('Unsupported ai.store.jobs.driver');
}

export async function resolveToolLedgerStore(config: ConfigService, connection?: Knex): Promise<ToolLedgerStore> {
  const raw = config.get<unknown>('ai.tools.ledger')
    ?? config.get<AiStoreConfig>('ai')?.store?.toolLedger
    ?? config.get('ai.store.toolLedger');
  const settings = normalizeGenericStoreOptions(raw);
  if (settings?.use !== undefined) {
    const store = typeof settings.use === 'function'
      ? await (settings.use as (cfg: ConfigService) => ToolLedgerStore | Promise<ToolLedgerStore>)(config)
      : (settings.use as ToolLedgerStore);
    if (typeof store?.get !== 'function' || typeof store?.tryAcquire !== 'function') {
      throw new Error('ai.tools.ledger.use must provide a ToolLedgerStore');
    }
    return store;
  }

  const traceSettings = readTraceStoreInheritance(config);
  const driver = settings?.driver ?? traceSettings?.driver ?? 'file';
  if (driver === 'memory') {
    return new InMemoryToolLedgerStore();
  }
  if (driver === 'file') {
    const filePath = settings?.path
      ? resolve(process.cwd(), settings.path)
      : join(resolveTraceStorePath(config), '_runtime', 'tool-ledger.json');
    return new FileToolLedgerStore(filePath, {
      lockTtlMs: settings?.lockTtlMs ?? traceSettings?.lockTtlMs,
      lockRenewIntervalMs: settings?.lockRenewIntervalMs ?? traceSettings?.lockRenewIntervalMs,
      lockTimeoutMs: settings?.lockTimeoutMs ?? traceSettings?.lockTimeoutMs,
    });
  }
  const namespace = validateNamespace(settings?.namespace ?? traceSettings?.namespace, 'ai.tools.ledger');
  if (driver === 'mysql') {
    return new MysqlToolLedgerStore(requireMysqlConnection(connection, 'ai.tools.ledger'), namespace);
  }
  if (driver === 'redis') {
    const client = settings?.client ?? traceSettings?.client;
    if (!client || typeof client.get !== 'function' || typeof client.set !== 'function') {
      throw new Error('ai.tools.ledger with driver "redis" requires a RedisLikeClient at client');
    }
    return new RedisToolLedgerStore(client, {
      namespace,
      prefix: settings?.prefix ?? traceSettings?.prefix,
      ttlMs: settings?.ttlMs ?? traceSettings?.ttlMs,
      lockTtlMs: settings?.lockTtlMs ?? traceSettings?.lockTtlMs,
      lockTimeoutMs: settings?.lockTimeoutMs ?? traceSettings?.lockTimeoutMs,
    });
  }
  throw new Error('Unsupported ai.tools.ledger.driver');
}

export async function resolveTriggerStore(config: ConfigService, connection?: Knex): Promise<TriggerStore> {
  const raw = config.get<unknown>('ai.triggers.store')
    ?? config.get<AiStoreConfig>('ai')?.store?.triggers
    ?? config.get('ai.store.triggers');
  const settings = normalizeGenericStoreOptions(raw);
  if (settings?.use !== undefined) {
    const store = typeof settings.use === 'function'
      ? await (settings.use as (cfg: ConfigService) => TriggerStore | Promise<TriggerStore>)(config)
      : (settings.use as TriggerStore);
    if (typeof store?.loadState !== 'function' || typeof store?.claimCronSlot !== 'function') {
      throw new Error('ai.triggers.store.use must provide a TriggerStore');
    }
    return store;
  }

  const traceSettings = readTraceStoreInheritance(config);
  const driver = settings?.driver ?? traceSettings?.driver ?? 'file';
  if (driver === 'memory') {
    return new InMemoryTriggerStore();
  }
  if (driver === 'file') {
    const filePath = settings?.path
      ? resolve(process.cwd(), settings.path)
      : join(resolveTraceStorePath(config), '_runtime', 'triggers.json');
    return new FileTriggerStore(filePath, {
      lockTtlMs: settings?.lockTtlMs ?? traceSettings?.lockTtlMs,
      lockRenewIntervalMs: settings?.lockRenewIntervalMs ?? traceSettings?.lockRenewIntervalMs,
      lockTimeoutMs: settings?.lockTimeoutMs ?? traceSettings?.lockTimeoutMs,
    });
  }
  const namespace = validateNamespace(settings?.namespace ?? traceSettings?.namespace, 'ai.triggers.store');
  if (driver === 'mysql') {
    return new MysqlTriggerStore(requireMysqlConnection(connection, 'ai.triggers.store'), namespace);
  }
  if (driver === 'redis') {
    const client = settings?.client ?? traceSettings?.client;
    if (!client || typeof client.get !== 'function' || typeof client.set !== 'function') {
      throw new Error('ai.triggers.store with driver "redis" requires a RedisLikeClient at client');
    }
    return new RedisTriggerStore(client, {
      namespace,
      prefix: settings?.prefix ?? traceSettings?.prefix,
      lockTtlMs: settings?.lockTtlMs ?? traceSettings?.lockTtlMs,
      lockTimeoutMs: settings?.lockTimeoutMs ?? traceSettings?.lockTimeoutMs,
    });
  }
  throw new Error('Unsupported ai.triggers.store.driver');
}
