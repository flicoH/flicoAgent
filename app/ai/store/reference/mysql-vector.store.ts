import type Knex from 'knex';
import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash } from 'node:crypto';
import { matchesRagFilters } from '../../rag/internal/metadata-filter';
import type { RagFilter } from '../../rag/rag.interface';
import { knowledgeKind } from '../store.interface';
import type {
  IndexedChunk,
  IndexedDocument,
  KnowledgeKind,
  VectorChunkListOptions,
  VectorQueryResult,
  VectorRecord,
  VectorStore,
} from '../store.interface';
import { rankVectors } from '../vector-similarity';

const chunksTable = 'flico_rag_chunks';
const namespacesTable = 'flico_rag_namespaces';
const batchSize = 100;
const MYSQL_DOC_LOCK_TIMEOUT_SECONDS = 30;
const kindSql = "COALESCE(JSON_UNQUOTE(JSON_EXTRACT(metadata, '$.kind')), 'rag')";
const ownerSql = "JSON_UNQUOTE(JSON_EXTRACT(metadata, '$.wiki.ownerDocId')) COLLATE utf8mb4_0900_bin";

interface KnexConnectionPoolClient {
  acquireConnection?: () => Promise<unknown>;
  releaseConnection?: (connection: unknown) => Promise<void> | void;
  destroyRawConnection?: (connection: unknown) => Promise<void> | void;
}

const MYSQL_DOC_IN_PROCESS_LOCKS = new WeakMap<object, Map<string, Promise<unknown>>>();

function serializeOnDatabase<T>(db: object, lockKey: string, task: () => Promise<T>): Promise<T> {
  let map = MYSQL_DOC_IN_PROCESS_LOCKS.get(db);
  if (!map) {
    map = new Map();
    MYSQL_DOC_IN_PROCESS_LOCKS.set(db, map);
  }
  const previous = map.get(lockKey) ?? Promise.resolve();
  const next = previous.then(task, task);
  const tracked = next.catch(() => undefined).finally(() => {
    if (map!.get(lockKey) === tracked) {
      map!.delete(lockKey);
    }
  });
  map.set(lockKey, tracked);
  return next;
}

function parseAcquiredFlag(result: unknown): number {
  const rows = Array.isArray(result) ? result[0] : result;
  if (Array.isArray(rows)) {
    return Number((rows[0] as { acquired?: unknown } | undefined)?.acquired);
  }
  return Number((rows as { acquired?: unknown } | undefined)?.acquired);
}

interface ChunkRow {
  namespace_key: string;
  source_key: string;
  doc_key: string;
  chunk_key: string;
  doc_id: string;
  chunk_id: string;
  content: string;
  embedding: number[] | string;
  metadata: Record<string, unknown> | string | null;
}

function key(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

function indexedChunk(row: Pick<ChunkRow, 'chunk_id' | 'doc_id' | 'content' | 'metadata'>): IndexedChunk {
  const metadata = typeof row.metadata === 'string' ? JSON.parse(row.metadata) : row.metadata;
  return { id: row.chunk_id, docId: row.doc_id, text: row.content, meta: metadata ?? undefined };
}

function vectorRecord(row: Pick<ChunkRow, 'chunk_id' | 'doc_id' | 'content' | 'metadata' | 'embedding'>): VectorRecord {
  return {
    ...indexedChunk(row),
    embedding: typeof row.embedding === 'string' ? JSON.parse(row.embedding) as number[] : row.embedding,
  };
}

export class MysqlVectorStore implements VectorStore {
  readonly capabilities = {
    atomicReplaceDocument: true,
    atomicSyncDirectory: true,
  };
  private readonly namespaceKey: string;
  private readonly lockedConnection = new AsyncLocalStorage<unknown>();

  constructor(private readonly database: Knex, namespace: string) {
    this.namespaceKey = key(namespace);
  }

  async withDocumentLock<T>(root: string, docId: string, task: () => Promise<T>): Promise<T> {
    const lockKey = `${this.namespaceKey}:${root}:${docId}`;
    const lockName = `flico_rag_${key(lockKey).slice(0, 44)}`;
    return serializeOnDatabase(this.database as unknown as object, lockKey, async () => {
      const client = (this.database as unknown as { client?: KnexConnectionPoolClient }).client;
      const canPinConnection = typeof client?.acquireConnection === 'function'
        && typeof client?.releaseConnection === 'function'
        && typeof this.database.raw === 'function';

      if (!canPinConnection) {
        return task();
      }

      const connection = await client.acquireConnection!();
      let lockAcquired = false;
      let disposeConnection = false;
      try {
        const res = await this.database
          .raw('SELECT GET_LOCK(?, ?) AS acquired', [lockName, MYSQL_DOC_LOCK_TIMEOUT_SECONDS])
          .connection(connection);
        if (parseAcquiredFlag(res) !== 1) {
          throw new Error(`Timed out waiting for MySQL RAG document lock "${docId}"`);
        }
        lockAcquired = true;
        return await this.lockedConnection.run(connection, task);
      } finally {
        if (lockAcquired) {
          try {
            await this.database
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
    });
  }

  async upsert(records: VectorRecord[]): Promise<void> {
    if (!records.length) return;
    const rows = [...new Map(records.map(record => [record.id, this.row(record)])).values()];
    await this.write(async transaction => {
      for (let start = 0; start < rows.length; start += batchSize) {
        const batch = rows.slice(start, start + batchSize);
        await this.chunks(transaction).whereIn('chunk_key', batch.map(row => row.chunk_key)).del();
        await transaction(chunksTable).insert(batch);
      }
    });
  }

  async syncDirectory(root: string, records: VectorRecord[], retain: ReadonlySet<string>): Promise<void> {
    const rows = records.map(record => this.row(record, root));
    await this.write(async transaction => {
      const previous = this.chunks(transaction, root);
      if (retain.size) previous.where(condition => {
        condition.whereRaw(`${kindSql} = 'wiki'`).orWhereNotIn('doc_key', [...retain].map(key));
      });
      await previous.del();
      for (let start = 0; start < rows.length; start += batchSize) {
        await transaction(chunksTable).insert(rows.slice(start, start + batchSize));
      }
    });
  }

  async documents(root: string): Promise<IndexedDocument[]> {
    const rows = await this.chunks(this.database, root).whereRaw(`${kindSql} <> 'wiki'`).select('doc_id')
      .count<{ doc_id: string; chunks: number | string }[]>('chunk_key as chunks')
      .groupBy('doc_key', 'doc_id').orderBy('doc_id');
    return rows.map(row => ({ docId: row.doc_id, chunks: Number(row.chunks) }));
  }

  async removeDocument(root: string, docId: string): Promise<number> {
    return this.write(async transaction => {
      const removed = await this.chunks(transaction, root).whereRaw(`${kindSql} <> 'wiki'`)
        .where('doc_key', key(docId)).del();
      await this.chunks(transaction, root).whereRaw(`${kindSql} = 'wiki' AND ${ownerSql} = ?`, [docId]).del();
      return removed;
    });
  }

  async replaceDocument(root: string, docId: string, records: VectorRecord[]): Promise<void> {
    const rows = records.map(record => this.row(record, root));
    await this.write(async transaction => {
      await this.chunks(transaction, root).whereRaw(`${kindSql} <> 'wiki'`)
        .where('doc_key', key(docId)).del();
      await this.chunks(transaction, root).whereRaw(`${kindSql} = 'wiki' AND ${ownerSql} = ?`, [docId]).del();
      for (let start = 0; start < rows.length; start += batchSize) {
        await transaction(chunksTable).insert(rows.slice(start, start + batchSize));
      }
    });
  }

  async deleteChunks(root: string, ids: readonly string[]): Promise<number> {
    if (!ids.length) return 0;
    const keys = ids.map(key);
    return this.write(async transaction =>
      this.chunks(transaction, root).whereIn('chunk_key', keys).del(),
    );
  }

  async loadChunk(root: string, id: string): Promise<IndexedChunk | null> {
    const row = await this.chunks(this.database, root).where('chunk_key', key(id))
      .first('chunk_id', 'doc_id', 'content', 'metadata');
    return row ? indexedChunk(row) : null;
  }

  async listChunks(root: string, options: VectorChunkListOptions = {}): Promise<IndexedChunk[]> {
    const kind = options.kind ?? 'rag';
    const kindFilter = kind === 'wiki' ? `${kindSql} = 'wiki'` : `${kindSql} <> 'wiki'`;
    const query = this.chunks(this.database, root).whereRaw(kindFilter);
    if (options.docId !== undefined) {
      query.where('doc_key', key(options.docId));
    }
    const pinnedConnection = this.lockedConnection.getStore();
    if (pinnedConnection !== undefined && typeof (query as { connection?: unknown }).connection === 'function') {
      (query as unknown as { connection: (conn: unknown) => void }).connection(pinnedConnection);
    }
    const rows = await query.select('chunk_id', 'doc_id', 'content', 'metadata').orderBy('doc_id').orderBy('chunk_key');
    let items = rows.map(indexedChunk);
    if (options.filter) {
      items = items.filter(item => matchesRagFilters(item, options.filter));
    }
    items.sort((a, b) => {
      const docCmp = a.docId.localeCompare(b.docId);
      if (docCmp !== 0) return docCmp;
      const startA = typeof a.meta?.start === 'number' ? a.meta.start : Number.MAX_SAFE_INTEGER;
      const startB = typeof b.meta?.start === 'number' ? b.meta.start : Number.MAX_SAFE_INTEGER;
      if (startA !== startB) return startA - startB;
      return a.id.localeCompare(b.id);
    });
    const offset = Math.max(0, Math.floor(options.offset ?? 0));
    if (options.limit !== undefined && options.limit >= 0) {
      return items.slice(offset, offset + Math.floor(options.limit));
    }
    return offset > 0 ? items.slice(offset) : items;
  }

  async updateChunksMeta(
    root: string,
    updates: Array<{ id: string; meta: Record<string, unknown> }>,
  ): Promise<number> {
    if (!updates.length) return 0;
    return this.write(async transaction => {
      let updated = 0;
      for (const item of updates) {
        const affected = await this.chunks(transaction, root)
          .where('chunk_key', key(item.id))
          .update({ metadata: JSON.stringify(item.meta) });
        if (affected > 0) updated += Number(affected);
      }
      return updated;
    });
  }

  async wikiChunks(root: string): Promise<IndexedChunk[]> {
    const rows = await this.chunks(this.database, root).whereRaw(`${kindSql} = 'wiki'`)
      .select('chunk_id', 'doc_id', 'content', 'metadata');
    return rows.map(indexedChunk);
  }

  async query(
    embedding: number[],
    topK: number,
    root?: string,
    kind: KnowledgeKind = 'rag',
    filter?: RagFilter | readonly RagFilter[],
  ): Promise<VectorQueryResult[]> {
    if (!embedding?.length) return [];
    const kindFilter = kind === 'wiki' ? `${kindSql} = 'wiki'` : `${kindSql} <> 'wiki'`;
    const rows = await this.chunks(this.database, root).whereRaw(kindFilter)
      .select('chunk_id', 'doc_id', 'content', 'metadata', 'embedding').orderBy('chunk_key');
    const candidates = rows.map(vectorRecord).filter(record => matchesRagFilters(record, filter));
    return rankVectors(candidates, embedding, topK, root !== undefined);
  }

  async queryHybrid(
    embedding: number[],
    topK: number,
    root: string,
    filter?: RagFilter | readonly RagFilter[],
  ) {
    const rows = await this.chunks(this.database, root)
      .select('chunk_id', 'doc_id', 'content', 'metadata', 'embedding').orderBy('chunk_key');
    const raw: VectorRecord[] = [];
    const wiki: VectorRecord[] = [];
    for (const row of rows) {
      const record = vectorRecord(row);
      if (!matchesRagFilters(record, filter)) continue;
      (knowledgeKind(record) === 'wiki' ? wiki : raw).push(record);
    }
    return { rag: rankVectors(raw, embedding, topK, true), wiki: rankVectors(wiki, embedding, topK, true) };
  }

  private chunks(database: Knex, root?: string) {
    const query = database<ChunkRow>(chunksTable).where('namespace_key', this.namespaceKey);
    if (root !== undefined) query.where('source_key', key(root));
    return query;
  }

  private row(record: VectorRecord, root = record.root): ChunkRow {
    return {
      namespace_key: this.namespaceKey,
      source_key: key(root ?? ''),
      doc_key: key(record.docId),
      chunk_key: key(record.id),
      doc_id: record.docId,
      chunk_id: record.id,
      content: record.text,
      embedding: JSON.stringify(record.embedding),
      metadata: record.meta === undefined ? null : JSON.stringify(record.meta),
    };
  }

  private async write<T>(operation: (transaction: Knex.Transaction) => Promise<T>): Promise<T> {
    const runTx = async (transaction: Knex.Transaction): Promise<T> => {
      // Serialize publication across app processes that share this namespace.
      await transaction.raw(
        'INSERT INTO ?? (namespace_key) VALUES (?) ON DUPLICATE KEY UPDATE namespace_key = ?',
        [namespacesTable, this.namespaceKey, this.namespaceKey],
      );
      return operation(transaction);
    };
    const pinnedConnection = this.lockedConnection.getStore();
    return pinnedConnection !== undefined
      ? this.database.transaction(runTx, { connection: pinnedConnection })
      : this.database.transaction(runTx);
  }
}
