import { Logger } from '@nestjs/common';
import { createHash, randomUUID } from 'node:crypto';
import { matchesRagFilters, normalizeRagFilters } from '../../rag/internal/metadata-filter';
import type { RagFilter, RagFilterCondition, RagFilterScalar } from '../../rag/rag.interface';
import type {
  IndexedChunk,
  IndexedDocument,
  KnowledgeKind,
  VectorChunkListOptions,
  VectorQueryResult,
  VectorRecord,
  VectorStore,
} from '../store.interface';

interface Point {
  id: string;
  vector?: number[];
  payload: IndexedChunk;
}

interface PointQueryResult {
  points: (Point & { score: number })[];
}

interface CollectionAlias {
  alias_name: string;
  collection_name: string;
}

type QdrantMatchValue = { value: RagFilterScalar } | { any: RagFilterScalar[] };
type QdrantRangeValue = { gte?: number; lte?: number; gt?: number; lt?: number };
type Condition =
  | Filter
  | { key: string; match: QdrantMatchValue }
  | { key: string; range: QdrantRangeValue };
interface Filter {
  must?: Condition[];
  must_not?: Condition[];
  should?: Condition[];
}

function toQdrantConditions(filters: readonly RagFilter[]): { must: Condition[]; needsPostFilter: boolean } {
  const must: Condition[] = [];
  let needsPostFilter = false;

  for (const filter of filters) {
    if (filter.docIds?.length) {
      must.push({ key: 'docId', match: { any: filter.docIds } });
    }
    if (filter.docIdPrefix) {
      needsPostFilter = true;
    }
    if (filter.scope !== undefined) {
      must.push({
        should: [
          { key: 'meta.scope', match: { value: filter.scope } },
          { key: 'meta.tenant', match: { value: filter.scope } },
        ],
      });
      needsPostFilter = true;
    }
    if (filter.tenant !== undefined) {
      must.push({
        should: [
          { key: 'meta.tenant', match: { value: filter.tenant } },
          { key: 'meta.scope', match: { value: filter.tenant } },
        ],
      });
      needsPostFilter = true;
    }
    if (filter.department !== undefined) {
      must.push({
        key: 'meta.department',
        match: Array.isArray(filter.department)
          ? { any: filter.department }
          : { value: filter.department },
      });
    }
    if (filter.tags?.length) {
      must.push({ key: 'meta.tags', match: { any: filter.tags } });
    }
    if (filter.effectiveAt !== undefined) {
      needsPostFilter = true;
    }
    if (filter.metadata) {
      for (const [key, cond] of Object.entries(filter.metadata)) {
        const qdrantKey = `meta.${key}`;
        if (typeof cond === 'string' || typeof cond === 'number' || typeof cond === 'boolean') {
          must.push({ key: qdrantKey, match: { value: cond } });
        } else if (Array.isArray(cond)) {
          must.push({ key: qdrantKey, match: { any: cond } });
        } else {
          const c = cond as RagFilterCondition;
          if (c.eq !== undefined) {
            must.push({ key: qdrantKey, match: { value: c.eq } });
          }
          if (c.in?.length) {
            must.push({ key: qdrantKey, match: { any: c.in } });
          }
          if (c.containsAll?.length) {
            for (const item of c.containsAll) {
              must.push({ key: qdrantKey, match: { value: item } });
            }
            needsPostFilter = true;
          }
          const range: QdrantRangeValue = {};
          if (typeof c.gte === 'number') range.gte = c.gte;
          if (typeof c.lte === 'number') range.lte = c.lte;
          if (typeof c.gt === 'number') range.gt = c.gt;
          if (typeof c.lt === 'number') range.lt = c.lt;
          if (Object.keys(range).length > 0) {
            must.push({ key: qdrantKey, range });
          }
          if (
            typeof c.gte === 'string'
            || typeof c.lte === 'string'
            || typeof c.gt === 'string'
            || typeof c.lt === 'string'
          ) {
            needsPostFilter = true;
          }
        }
      }
    }
  }

  return { must, needsPostFilter };
}

function mergeQdrantFilter(base: Filter | undefined, extraMust: Condition[]): Filter | undefined {
  if (!extraMust.length) return base;
  if (!base) return { must: extraMust };
  return {
    ...(base.must_not ? { must_not: base.must_not } : {}),
    ...(base.should ? { should: base.should } : {}),
    must: [...(base.must ?? []), ...extraMust],
  };
}

const wikiCondition: Condition = { key: 'meta.kind', match: { value: 'wiki' } };
const rawFilter: Filter = { must_not: [wikiCondition] };
const wikiFilter: Filter = { must: [wikiCondition] };
const batchSize = 100;

class QdrantRequestError extends Error {
  constructor(method: string, path: string, readonly status: number) {
    super(`Qdrant request failed (${method} ${path}, HTTP ${status})`);
  }
}

function results({ points }: PointQueryResult): VectorQueryResult[] {
  return points.map(({ payload, score }) => ({ ...payload, score }));
}

function hash(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

function pointId(id: string): string {
  const value = hash(id);
  return [value.slice(0, 8), value.slice(8, 12), value.slice(12, 16), value.slice(16, 20), value.slice(20, 32)].join('-');
}

export class QdrantVectorStore implements VectorStore {
  private readonly logger = new Logger(QdrantVectorStore.name);
  private readonly aliasPrefix: string;
  private readonly endpoint: string;
  private writes = Promise.resolve();

  constructor(url: string, namespace: string, private readonly dimensions: number, private readonly apiKey?: string) {
    const parsed = new URL(url);
    if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password || parsed.search || parsed.hash) {
      throw new Error('Invalid Qdrant URL');
    }
    if (!Number.isSafeInteger(dimensions) || dimensions < 1) throw new Error('Invalid Qdrant vector dimensions');
    this.endpoint = parsed.href.replace(/\/+$/, '');
    this.aliasPrefix = 'flico-rag-' + hash(namespace).slice(0, 24) + '-';
  }

  async syncDirectory(root: string, records: VectorRecord[], retain: ReadonlySet<string>): Promise<void> {
    await this.write(() => this.replace(this.alias(root), records, retain));
  }

  async upsert(records: VectorRecord[]): Promise<void> {
    const byAlias = new Map<string, VectorRecord[]>();
    for (const record of records) {
      const alias = this.alias(record.root ?? '');
      const batch = byAlias.get(alias) ?? [];
      batch.push(record);
      byAlias.set(alias, batch);
    }
    await this.write(async () => {
      for (const [alias, entries] of byAlias) {
        if (await this.activeCollection(alias)) await this.putPoints(alias, entries.map(record => this.point(record)));
        else await this.replace(alias, entries, new Set());
      }
    });
  }

  async documents(root: string): Promise<IndexedDocument[]> {
    return this.readSnapshot(root, [], collection => this.withWikiIndex(collection, async indexed => {
      const counts = new Map<string, number>();
      for await (const page of this.pages(collection, { filter: indexed ? rawFilter : undefined, with_payload: ['docId'] })) {
        for (const { payload } of page) counts.set(payload.docId, (counts.get(payload.docId) ?? 0) + 1);
      }
      return [...counts.keys()].sort().map(docId => ({ docId, chunks: counts.get(docId)! }));
    }));
  }

  async removeDocument(root: string, docId: string): Promise<number> {
    const alias = this.alias(root);
    return this.write(() => this.withWikiIndex(alias, async indexed => {
      const filter: Filter = { ...(indexed ? rawFilter : {}), must: [{ key: 'docId', match: { value: docId } }] };
      const { count } = await this.request<{ count: number }>(
        'POST', `/collections/${alias}/points/count`, { filter, exact: true }, { count: 0 },
      );
      if (count) {
        const owned: Condition = { must: [wikiCondition, { key: 'meta.wiki.ownerDocId', match: { value: docId } }] };
        await this.request('POST', `/collections/${alias}/points/delete?wait=true&ordering=strong`, {
          filter: indexed ? { should: [filter, owned] } : filter,
        });
      }
      return count;
    }));
  }

  async replaceDocument(root: string, docId: string, records: VectorRecord[]): Promise<void> {
    const alias = this.alias(root);
    await this.write(async () => {
      const active = await this.activeCollection(alias);
      if (!active) {
        await this.replace(alias, records, new Set());
        return;
      }
      await this.withWikiIndex(alias, async indexed => {
        const filter: Filter = { ...(indexed ? rawFilter : {}), must: [{ key: 'docId', match: { value: docId } }] };
        const owned: Condition = { must: [wikiCondition, { key: 'meta.wiki.ownerDocId', match: { value: docId } }] };
        await this.request('POST', `/collections/${alias}/points/delete?wait=true&ordering=strong`, {
          filter: indexed ? { should: [filter, owned] } : filter,
        });
      });
      if (records.length) {
        await this.putPoints(alias, records.map(record => this.point(record)));
      }
    });
  }

  async loadChunk(root: string, id: string): Promise<IndexedChunk | null> {
    const point = await this.request<Point | null>('GET', `/collections/${this.alias(root)}/points/${pointId(id)}`, undefined, null);
    return point?.payload.id === id ? point.payload : null;
  }

  async listChunks(root: string, options: VectorChunkListOptions = {}): Promise<IndexedChunk[]> {
    const kind = options.kind ?? 'rag';
    return this.readSnapshot(root, [], collection => this.withWikiIndex(collection, async indexed => {
      if (!indexed && kind === 'wiki') return [];
      const baseFilter = indexed ? (kind === 'wiki' ? wikiFilter : rawFilter) : undefined;
      const must: Condition[] = [];
      if (options.docId !== undefined) {
        must.push({ key: 'docId', match: { value: options.docId } });
      }
      const combined = mergeQdrantFilter(baseFilter, must);
      const chunks: IndexedChunk[] = [];
      for await (const page of this.pages(collection, { filter: combined, with_payload: true })) {
        for (const { payload } of page) {
          if (options.filter && !matchesRagFilters(payload, options.filter)) continue;
          chunks.push(payload);
        }
      }
      chunks.sort((a, b) => {
        const docCmp = a.docId.localeCompare(b.docId);
        if (docCmp !== 0) return docCmp;
        const startA = typeof a.meta?.start === 'number' ? a.meta.start : Number.MAX_SAFE_INTEGER;
        const startB = typeof b.meta?.start === 'number' ? b.meta.start : Number.MAX_SAFE_INTEGER;
        if (startA !== startB) return startA - startB;
        return a.id.localeCompare(b.id);
      });
      const offset = Math.max(0, Math.floor(options.offset ?? 0));
      if (options.limit !== undefined && options.limit >= 0) {
        return chunks.slice(offset, offset + Math.floor(options.limit));
      }
      return offset > 0 ? chunks.slice(offset) : chunks;
    }));
  }

  async updateChunksMeta(
    root: string,
    updates: Array<{ id: string; meta: Record<string, unknown> }>,
  ): Promise<number> {
    if (!updates.length) return 0;
    const alias = this.alias(root);
    return this.write(async () => {
      if (!(await this.activeCollection(alias))) return 0;
      let updated = 0;
      for (const item of updates) {
        const existing = await this.loadChunk(root, item.id);
        if (!existing) continue;
        await this.request('POST', `/collections/${alias}/points/payload?wait=true&ordering=strong`, {
          points: [pointId(item.id)],
          payload: { meta: item.meta },
        });
        updated++;
      }
      return updated;
    });
  }

  async wikiChunks(root: string): Promise<IndexedChunk[]> {
    return this.readSnapshot(root, [], collection => this.withWikiIndex(collection, async indexed => {
      if (!indexed) return [];
      const sections: IndexedChunk[] = [];
      for await (const page of this.pages(collection, { filter: wikiFilter, with_payload: true })) {
        for (const { payload } of page) sections.push(payload);
      }
      return sections;
    }));
  }

  async query(
    embedding: number[],
    topK: number,
    root?: string,
    kind: KnowledgeKind = 'rag',
    filter?: RagFilter | readonly RagFilter[],
  ): Promise<VectorQueryResult[]> {
    if (!embedding?.length) return [];
    this.checkDimensions(embedding);
    const limit = Math.max(1, topK);
    const ragFilters = normalizeRagFilters(filter);
    const { must: extraMust, needsPostFilter } = toQdrantConditions(ragFilters);
    const baseFilter = kind === 'wiki' ? wikiFilter : rawFilter;
    const aliases = root === undefined ? (await this.aliases()).map(item => item.alias_name) : [this.alias(root)];
    const fetchLimit = needsPostFilter ? Math.max(limit * 5, 50) : limit;
    const hits = await Promise.all(aliases.map(alias => this.withWikiIndex(alias, async indexed => {
      if (!indexed && kind === 'wiki') return [];
      const kindFilter = indexed ? baseFilter : undefined;
      return this.queryPointsWithFallback(alias, embedding, fetchLimit, kindFilter, extraMust, ragFilters);
    })));
    return hits.flat().sort((a, b) => b.score - a.score).slice(0, limit);
  }

  async queryHybrid(
    embedding: number[],
    topK: number,
    root: string,
    filter?: RagFilter | readonly RagFilter[],
  ) {
    if (!embedding?.length) return { rag: [], wiki: [] };
    this.checkDimensions(embedding);
    const alias = this.alias(root);
    const limit = Math.max(1, topK);
    const ragFilters = normalizeRagFilters(filter);
    const { must: extraMust, needsPostFilter } = toQdrantConditions(ragFilters);
    const fetchLimit = needsPostFilter ? Math.max(limit * 5, 50) : limit;

    return this.withWikiIndex(alias, async indexed => {
      if (!indexed) {
        const rag = await this.queryPointsWithFallback(alias, embedding, fetchLimit, undefined, extraMust, ragFilters);
        return { rag: rag.slice(0, limit), wiki: [] };
      }
      const rawCombined = mergeQdrantFilter(rawFilter, extraMust);
      const wikiCombined = mergeQdrantFilter(wikiFilter, extraMust);
      try {
        const searches = [rawCombined, wikiCombined].map(f => ({
          query: embedding,
          limit: fetchLimit,
          filter: f,
          with_payload: true,
        }));
        const [raw, wiki] = await this.request<[PointQueryResult, PointQueryResult]>(
          'POST', `/collections/${alias}/points/query/batch`, { searches }, [{ points: [] }, { points: [] }],
        );
        return {
          rag: results(raw).filter(hit => matchesRagFilters(hit, ragFilters)).slice(0, limit),
          wiki: results(wiki).filter(hit => matchesRagFilters(hit, ragFilters)).slice(0, limit),
        };
      } catch (error) {
        if (!extraMust.length || !(error instanceof QdrantRequestError) || error.status !== 400) {
          throw error;
        }
        // 严格索引模式缺少自定义字段索引时，回退到仅下推 kind 过滤并在应用层精确过滤
        const fallbackLimit = Math.max(limit * 5, 50);
        const searches = [rawFilter, wikiFilter].map(f => ({
          query: embedding,
          limit: fallbackLimit,
          filter: f,
          with_payload: true,
        }));
        const [raw, wiki] = await this.request<[PointQueryResult, PointQueryResult]>(
          'POST', `/collections/${alias}/points/query/batch`, { searches }, [{ points: [] }, { points: [] }],
        );
        return {
          rag: results(raw).filter(hit => matchesRagFilters(hit, ragFilters)).slice(0, limit),
          wiki: results(wiki).filter(hit => matchesRagFilters(hit, ragFilters)).slice(0, limit),
        };
      }
    });
  }

  private async queryPointsWithFallback(
    alias: string,
    embedding: number[],
    fetchLimit: number,
    baseFilter: Filter | undefined,
    extraMust: Condition[],
    ragFilters: readonly RagFilter[],
  ): Promise<VectorQueryResult[]> {
    const combined = mergeQdrantFilter(baseFilter, extraMust);
    try {
      const points = await this.queryPoints(alias, embedding, fetchLimit, combined);
      return ragFilters.length ? points.filter(hit => matchesRagFilters(hit, ragFilters)) : points;
    } catch (error) {
      if (!extraMust.length || !(error instanceof QdrantRequestError) || error.status !== 400) {
        throw error;
      }
      const fallbackLimit = Math.max(fetchLimit, 50);
      const points = await this.queryPoints(alias, embedding, fallbackLimit, baseFilter);
      return points.filter(hit => matchesRagFilters(hit, ragFilters));
    }
  }

  private async queryPoints(alias: string, embedding: number[], limit: number, filter?: Filter): Promise<VectorQueryResult[]> {
    return results(await this.request<PointQueryResult>(
      'POST', `/collections/${alias}/points/query`, { query: embedding, limit, filter, with_payload: true }, { points: [] },
    ));
  }

  private async withWikiIndex<T>(collection: string, operation: (indexed: boolean) => Promise<T>): Promise<T> {
    try {
      return await operation(true);
    } catch (error) {
      if (!(error instanceof QdrantRequestError) || error.status !== 400) throw error;
      // Strict Qdrant collections built before Wiki have no kind index and contain only raw chunks.
      const info = await this.request<{ payload_schema: Record<string, unknown> } | null>(
        'GET', `/collections/${collection}`, undefined, null,
      );
      if (!info || Object.hasOwn(info.payload_schema ?? {}, 'meta.kind')) throw error;
      return operation(false);
    }
  }

  private async replace(alias: string, records: VectorRecord[], retain: ReadonlySet<string>): Promise<void> {
    const previous = await this.activeCollection(alias);
    const staging = `${alias}-${randomUUID()}`;
    const points = records.map(record => this.point(record));
    try {
      await this.request('PUT', `/collections/${staging}`, { vectors: { size: this.dimensions, distance: 'Cosine' } });
      for (const field of ['docId', 'meta.kind', 'meta.wiki.ownerDocId', 'meta.scope', 'meta.tenant', 'meta.department', 'meta.tags']) {
        await this.request('PUT', `/collections/${staging}/index?wait=true`, { field_name: field, field_schema: 'keyword' });
      }
      if (previous && retain.size) {
        await this.withWikiIndex(previous, async indexed => {
          const filter: Filter = { ...(indexed ? rawFilter : {}), must: [{ key: 'docId', match: { any: [...retain] } }] };
          for await (const page of this.pages(previous, { filter, with_payload: true, with_vector: true }, false)) {
            await this.putPoints(staging, page);
          }
        });
      }
      await this.putPoints(staging, points);
    } catch (error) {
      await this.discard(staging);
      throw error;
    }

    const actions = [
      ...(previous ? [{ delete_alias: { alias_name: alias } }] : []),
      { create_alias: { alias_name: alias, collection_name: staging } },
    ];
    try {
      await this.request('POST', '/collections/aliases', { actions });
    } catch (error) {
      // Preserve the staging collection when a lost response leaves the alias target uncertain.
      const active = await this.activeCollection(alias).catch(() => null);
      if (active !== staging) {
        if (active !== null) await this.discard(staging);
        throw error;
      }
    }
    if (previous) await this.discard(previous);
  }

  private async readSnapshot<T>(root: string, empty: T, read: (collection: string) => Promise<T>): Promise<T> {
    const alias = this.alias(root);
    for (let attempt = 0; attempt < 2; attempt++) {
      const collection = await this.activeCollection(alias);
      if (!collection) return empty;
      const result = await read(collection);
      if (await this.activeCollection(alias) === collection) return result;
    }
    throw new Error('Qdrant index changed while listing records');
  }

  private async *pages(collection: string, options: object, optional = true): AsyncGenerator<Point[]> {
    let offset: string | undefined;
    do {
      const page = await this.request<{ points: Point[]; next_page_offset: string | null }>(
        'POST', `/collections/${collection}/points/scroll`, { limit: batchSize, offset, ...options },
        optional ? { points: [], next_page_offset: null } : undefined,
      );
      yield page.points;
      offset = page.next_page_offset ?? undefined;
    } while (offset !== undefined);
  }

  private async putPoints(collection: string, points: Point[]): Promise<void> {
    for (let start = 0; start < points.length; start += batchSize) {
      await this.request('PUT', `/collections/${collection}/points?wait=true&ordering=strong`, {
        points: points.slice(start, start + batchSize),
      });
    }
  }

  private async aliases(): Promise<CollectionAlias[]> {
    const { aliases } = await this.request<{ aliases: CollectionAlias[] }>('GET', '/aliases');
    return aliases.filter(item => item.alias_name.startsWith(this.aliasPrefix));
  }

  private async activeCollection(alias: string): Promise<string | undefined> {
    return (await this.aliases()).find(item => item.alias_name === alias)?.collection_name;
  }

  private alias(root: string): string {
    return this.aliasPrefix + hash(root).slice(0, 24);
  }

  private checkDimensions(embedding: number[]): void {
    if (embedding.length !== this.dimensions) throw new Error(`Qdrant requires ${this.dimensions} embedding dimensions`);
  }

  private point({ id, docId, text, meta, embedding }: VectorRecord): Point {
    this.checkDimensions(embedding);
    return { id: pointId(id), vector: embedding, payload: { id, docId, text, meta } };
  }

  private async discard(collection: string): Promise<void> {
    try {
      await this.request('DELETE', `/collections/${collection}`, undefined, false);
    } catch {
      this.logger.warn(`Could not remove inactive Qdrant collection ${collection}`);
    }
  }

  private write<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.writes.then(operation);
    this.writes = result.then(() => undefined, () => undefined);
    return result;
  }

  private async request<T>(method: string, path: string, body?: object, missing?: T): Promise<T> {
    const response = await fetch(this.endpoint + path, {
      method,
      headers: {
        'content-type': 'application/json',
        ...(this.apiKey ? { 'api-key': this.apiKey } : {}),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      redirect: 'error',
      signal: AbortSignal.timeout(30_000),
    });
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      if (response.status === 404 && missing !== undefined) return missing;
      throw new QdrantRequestError(method, path, response.status);
    }
    const { result } = await response.json() as { result: T };
    return result;
  }
}
