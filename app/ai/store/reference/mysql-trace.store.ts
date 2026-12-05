import type Knex from 'knex';
import { createHash } from 'node:crypto';
import type { TraceRun } from '../../contracts';
import { OptimisticLockError } from '../internal/db-lock';
import type { SaveWithVersionOptions, TraceListQuery, TraceStore } from '../store.interface';

const tracesTable = 'flico_ai_traces';

interface TraceRow {
  namespace_key: string;
  run_id: string;
  scope_key: string;
  agent: string;
  status: string;
  created_at: string;
  updated_at: string;
  payload: string;
}

interface KnexConnectionPoolClient {
  acquireConnection?: () => Promise<unknown>;
  releaseConnection?: (connection: unknown) => Promise<void> | void;
  destroyRawConnection?: (connection: unknown) => Promise<void> | void;
}

function parseAcquiredFlag(result: unknown): number {
  const rows = Array.isArray(result) ? result[0] : result;
  if (Array.isArray(rows)) {
    return Number((rows[0] as { acquired?: unknown } | undefined)?.acquired);
  }
  return Number((rows as { acquired?: unknown } | undefined)?.acquired);
}

function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

function scopeKey(scope?: string): string {
  return sha256(scope === undefined ? '__global__' : `scope:${scope}`);
}

export class MysqlTraceStore implements TraceStore {
  private readonly namespaceKey: string;
  private readonly lockTimeoutSeconds: number;
  private readonly lockDatabase: Knex;

  constructor(
    private readonly database: Knex,
    namespace = 'default',
    options: { lockTimeoutSeconds?: number; lockConnection?: Knex } = {},
  ) {
    this.namespaceKey = sha256(namespace);
    this.lockTimeoutSeconds = Math.max(1, Math.floor(options.lockTimeoutSeconds ?? 30));
    this.lockDatabase = options.lockConnection ?? database;
  }

  async save(run: TraceRun, options?: SaveWithVersionOptions): Promise<void> {
    if (options?.expectedVersion !== undefined) {
      const expectedVersion = options.expectedVersion;
      await this.database.transaction(async (trx) => {
        const existing = await this.loadWith(trx, run.runId, true);
        const actualVersion = existing?.version ?? 0;
        if (actualVersion !== expectedVersion) {
          throw new OptimisticLockError(
            `Trace "${run.runId}" version mismatch: expected ${expectedVersion}, actual ${actualVersion}`,
            expectedVersion,
            actualVersion,
          );
        }
        await this.upsertWith(trx, { ...run, version: expectedVersion + 1 });
      });
      return;
    }
    await this.upsertWith(this.database, run);
  }

  async load(runId: string): Promise<TraceRun | null> {
    return this.loadWith(this.database, runId);
  }

  async withRunLock<T>(runId: string, task: () => Promise<T>): Promise<T> {
    const cleanId = this.normalizeRunId(runId);
    if (!cleanId) {
      throw new Error('Invalid trace runId');
    }
    return this.withAdvisoryLock(cleanId, () => task());
  }

  async update(
    runId: string,
    updater: (run: TraceRun) => TraceRun | void | Promise<TraceRun | void>,
  ): Promise<TraceRun | null> {
    const cleanId = this.normalizeRunId(runId);
    if (!cleanId) return null;
    // 当显式配置了独立锁连接池时，先在独立池持 GET_LOCK，再在业务池执行事务；
    // 否则在单池同一连接上顺序执行 GET_LOCK -> 事务 -> COMMIT -> RELEASE_LOCK。
    return this.withAdvisoryLock(cleanId, (connection) => {
      const runTx = async (trx: Knex.Transaction) => {
        const run = await this.loadWith(trx, cleanId, true);
        if (!run) {
          return null;
        }
        const next = (await updater(run)) ?? run;
        await this.upsertWith(trx, next);
        return next;
      };
      const useSameConn = connection !== undefined && this.lockDatabase === this.database;
      return useSameConn
        ? this.database.transaction(runTx, { connection })
        : this.database.transaction(runTx);
    });
  }

  async list(query: TraceListQuery): Promise<TraceRun[]> {
    const builder = this.database<TraceRow>(tracesTable)
      .where('namespace_key', this.namespaceKey)
      .where('scope_key', scopeKey(query.scope));

    if (query.agents) {
      if (query.agents.length === 0) return [];
      builder.whereIn('agent', [...query.agents]);
    }

    const rows = await builder
      .orderBy('created_at', 'desc')
      .orderBy('run_id', 'desc')
      .offset(Math.max(0, Math.floor(query.offset || 0)))
      .limit(Math.max(0, Math.floor(query.limit || 0)))
      .select('payload');

    return rows.map(row => JSON.parse(row.payload) as TraceRun);
  }

  private async withAdvisoryLock<T>(
    cleanId: string,
    task: (connection?: unknown) => Promise<T>,
  ): Promise<T> {
    const lockName = `flico_trace_${sha256(`${this.namespaceKey}:${cleanId}`).slice(0, 44)}`;
    const lockDb = this.lockDatabase;
    const client = (lockDb as unknown as { client?: KnexConnectionPoolClient }).client;
    const canPinConnection = typeof client?.acquireConnection === 'function'
      && typeof client?.releaseConnection === 'function';

    if (canPinConnection) {
      const connection = await client.acquireConnection!();
      let lockAcquired = false;
      let disposeConnection = false;
      try {
        const res = await lockDb
          .raw('SELECT GET_LOCK(?, ?) AS acquired', [lockName, this.lockTimeoutSeconds])
          .connection(connection);
        if (parseAcquiredFlag(res) !== 1) {
          throw new Error(`Timed out waiting for MySQL trace lock "${cleanId}"`);
        }
        lockAcquired = true;
        return await task(connection);
      } finally {
        if (lockAcquired) {
          try {
            await lockDb
              .raw('SELECT RELEASE_LOCK(?)', [lockName])
              .connection(connection);
          } catch (releaseErr) {
            disposeConnection = true;
            if (connection && typeof connection === 'object') {
              (connection as { __knex__disposed?: unknown }).__knex__disposed = releaseErr;
            }
          }
        }
        if (disposeConnection && typeof client.destroyRawConnection === 'function') {
          await Promise.resolve(client.destroyRawConnection(connection)).catch(() => undefined);
        }
        await Promise.resolve(client.releaseConnection!(connection)).catch(() => undefined);
      }
    }

    let lockAcquired = false;
    try {
      const res = await lockDb.raw('SELECT GET_LOCK(?, ?) AS acquired', [lockName, this.lockTimeoutSeconds]);
      if (parseAcquiredFlag(res) !== 1) {
        throw new Error(`Timed out waiting for MySQL trace lock "${cleanId}"`);
      }
      lockAcquired = true;
      return await task(undefined);
    } finally {
      if (lockAcquired) {
        await lockDb.raw('SELECT RELEASE_LOCK(?)', [lockName]).catch(() => undefined);
      }
    }
  }

  private normalizeRunId(runId: string): string {
    return typeof runId === 'string' ? decodeURIComponent(runId).replace(/^\{|\}$/g, '').trim() : '';
  }

  private async loadWith(
    db: Knex | Knex.Transaction,
    runId: string,
    forUpdate = false,
  ): Promise<TraceRun | null> {
    const cleanId = this.normalizeRunId(runId);
    if (!cleanId) return null;
    const query = db<TraceRow>(tracesTable)
      .where('namespace_key', this.namespaceKey)
      .where('run_id', cleanId);
    if (forUpdate && typeof (query as { forUpdate?: unknown }).forUpdate === 'function') {
      query.forUpdate();
    }
    const row = await query.first('payload');
    return row ? (JSON.parse(row.payload) as TraceRun) : null;
  }

  private async upsertWith(db: Knex | Knex.Transaction, run: TraceRun): Promise<void> {
    const row: TraceRow = {
      namespace_key: this.namespaceKey,
      run_id: run.runId,
      scope_key: scopeKey(run.scope),
      agent: run.agent,
      status: run.status ?? 'succeeded',
      created_at: run.createdAt,
      updated_at: run.updatedAt,
      payload: JSON.stringify(run),
    };

    await db.raw(
      `INSERT INTO ?? (namespace_key, run_id, scope_key, agent, status, created_at, updated_at, payload)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON DUPLICATE KEY UPDATE
         scope_key = VALUES(scope_key),
         agent = VALUES(agent),
         status = VALUES(status),
         updated_at = VALUES(updated_at),
         payload = VALUES(payload)`,
      [
        tracesTable,
        row.namespace_key,
        row.run_id,
        row.scope_key,
        row.agent,
        row.status,
        row.created_at,
        row.updated_at,
        row.payload,
      ],
    );
  }
}
