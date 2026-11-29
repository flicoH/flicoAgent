import { ForbiddenException, Inject, Injectable } from '@nestjs/common';
import { createHash, randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import type { EmbeddingProvider } from '../contracts';
import { ConfigService } from '../../config/config.service';
import { VECTOR_STORE } from '../store/store.interface';
import type {
  IndexedChunk,
  IndexedDocument,
  KnowledgeKind,
  VectorQueryResult,
  VectorRecord,
  VectorStore,
} from '../store/store.interface';
import { resolveChunker } from './chunker';
import { detectDocumentFormat, parseDocumentBuffer } from './internal/document-parser';
import { extractDocumentFrontmatter } from './internal/frontmatter';
import { resolveEmbedder } from './internal/load-embedding-config';
import { resolveRagFixturesPath, resolveRagOptions } from './internal/load-rag-config';
import {
  ACL_DENY_ALL,
  buildAclFilter,
  matchesRagFilters,
  normalizeRagFilters,
} from './internal/metadata-filter';
import { applyRerank } from './internal/reranker';
import {
  extractTagsFromMeta,
  extractTagSourcesFromMeta,
  normalizeTags,
  runTaggingPipeline,
  serializeTagRule,
} from './internal/tagger';
import type { SerializedTagRule } from './internal/tagger';
import type {
  Chunk,
  DocumentFormat,
  RagFilter,
  TagRule,
  TagSource,
} from './rag.interface';
import { directoryRagSource, RAG_SOURCE, RagDirectoryNotFound } from './rag-source';
import type { RagSource } from './rag-source';
import { compileWiki, wikiEmbeddingText, wikiPage, wikiPages } from './wiki';

export interface RetrieveResult {
  hits: VectorQueryResult[];
}

export interface RetrieveOptions {
  /** 附加过滤条件或过滤条件数组（与服务端 ACL 策略按 AND 交集叠加） */
  filter?: RagFilter | readonly (RagFilter | undefined | null)[];
  /** 调用方隔离作用域（用于 ai.rag.acl.enforceScope 强制过滤） */
  scope?: string;
  /** 是否应用全局 ai.rag.acl 策略，默认 true */
  enforceAcl?: boolean;
  /** 可选取消信号（透传至外部 HTTP Reranker） */
  signal?: AbortSignal;
}

export interface RagRebuildResult {
  ingested: number;
  chunks: number;
  succeeded: string[];
  skipped: string[];
  failed: { docId: string; stage: 'read' | 'embed' }[];
  wiki?: { pages: number; sections: number; generatedSections: number };
}

export interface RagDocumentWithMeta extends IndexedDocument {
  format: DocumentFormat;
  tags: string[];
  tagSources?: Record<string, TagSource>;
  meta?: Record<string, unknown>;
}

export interface RagDocumentUpsertInput {
  docId: string;
  /** 纯文本内容（与 contentBase64 / buffer 互斥） */
  content?: string;
  /** Base64 编码的二进制文件内容（PDF / DOCX / XLSX / CSV / HTML / MD / TXT 等） */
  contentBase64?: string;
  /** 原始 Buffer（供编程调用） */
  buffer?: Buffer;
  /** 可选原始文件名（用于识别格式） */
  filename?: string;
  /** 可选 MIME 类型 */
  mimeType?: string;
  /** 可选文档级业务元数据（如 scope、department、effectiveFrom 等） */
  metadata?: Record<string, unknown>;
  /** 可选显式人工标签 */
  tags?: string[];
  /** 可选单次入库自动打标开关覆盖 */
  autoTag?: {
    rules?: boolean;
    llm?: boolean;
  };
  /** 是否同时将原文持久化至配置的数据源（文件目录或 MySQL 表），默认 false */
  persistSource?: boolean;
}

export interface RagDocumentUpsertResult {
  docId: string;
  format: DocumentFormat;
  chunks: number;
  version: string;
  tags: string[];
  docTags: string[];
  tagSources: Record<string, TagSource>;
  matchedRules: {
    doc: string[];
    chunks: Record<number, string[]>;
  };
  persistedSource: boolean;
}

export type RagRebuildJobStatus = 'queued' | 'running' | 'succeeded' | 'failed';
export type RagRebuildJobPhase = 'queued' | 'scanning' | 'indexing' | 'wiki' | 'syncing' | 'completed' | 'failed';

export interface RagRebuildJob {
  jobId: string;
  status: RagRebuildJobStatus;
  phase: RagRebuildJobPhase;
  totalDocuments: number;
  processedDocuments: number;
  currentDocId?: string;
  progress: number;
  createdAt: string;
  updatedAt: string;
  startedAt?: string;
  finishedAt?: string;
  result?: RagRebuildResult;
  error?: string;
}

export interface RagTagSummaryItem {
  tag: string;
  docs: number;
  chunks: number;
  sources: TagSource[];
}

export interface RagTaggingConfigSummary {
  enabled: boolean;
  rules: SerializedTagRule[];
  llm: {
    enabled: boolean;
    model: string | null;
    level: 'doc' | 'chunk' | 'both';
    taxonomy: string[];
    strictTaxonomy: boolean;
    maxDocTags: number;
    maxChunkTags: number;
  };
  maxTagsPerDoc: number;
  maxTagsPerChunk: number;
  lowercase: boolean;
}

export interface RagAutoTagRequest {
  docId?: string;
  chunkIds?: string[];
  all?: boolean;
  engine?: 'rules' | 'llm' | 'both';
  level?: 'doc' | 'chunk' | 'both';
  rules?: TagRule[];
  taxonomy?: string[];
  strictTaxonomy?: boolean;
  model?: string;
  mode?: 'merge' | 'replace';
  dryRun?: boolean;
}

export interface RagAutoTagDocumentReport {
  docId: string;
  docTags: string[];
  addedTags: string[];
  finalTags: string[];
  matchedRules: string[];
  chunks: Array<{
    id: string;
    tags: string[];
    addedTags: string[];
    matchedRules: string[];
    tagSources: Record<string, TagSource>;
  }>;
}

export interface RagAutoTagResult {
  dryRun: boolean;
  engine: 'rules' | 'llm' | 'both';
  updatedChunks: number;
  documents: RagAutoTagDocumentReport[];
}

const MAX_REBUILD_JOBS = 20;

const FORBIDDEN_CUSTOM_META_KEYS = new Set([
  '__proto__',
  'constructor',
  'prototype',
  'docId',
  'version',
  'start',
  'end',
  'kind',
  'wiki',
  'relativePath',
  'filePath',
  'root',
  'source',
  'collection',
]);

function sanitizeCustomMetadata(raw?: Record<string, unknown>): Record<string, unknown> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const safe: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(raw)) {
    if (FORBIDDEN_CUSTOM_META_KEYS.has(key) || !/^[a-zA-Z_][a-zA-Z0-9_.-]{0,63}$/.test(key)) {
      continue;
    }
    if (value === undefined || value === null) continue;
    safe[key] = value;
  }
  return safe;
}

function fuseRankings(raw: VectorQueryResult[], wiki: VectorQueryResult[], limit: number): VectorQueryResult[] {
  const ranking = new Map<string, { hit: VectorQueryResult; score: number }>();
  for (const hits of [raw, wiki]) {
    for (const [index, hit] of hits.entries()) {
      const entry = ranking.get(hit.id) ?? { hit, score: 0 };
      entry.score += 1 / (60 + index + 1);
      ranking.set(hit.id, entry);
    }
  }
  return [...ranking.values()]
    .sort((a, b) => b.score - a.score || b.hit.score - a.hit.score || a.hit.id.localeCompare(b.hit.id))
    .slice(0, Math.max(1, limit)).map(({ hit, score }) => ({ ...hit, score }));
}

function isEmbedding(value: unknown): value is number[] {
  return Array.isArray(value) && value.length > 0 && Array.from(value).every(Number.isFinite);
}

function indexedLocation(text: string, chunk: Chunk): { start: number; end: number } | undefined {
  const { start, end } = chunk.meta ?? {};
  if (typeof start !== 'number' || typeof end !== 'number' || !Number.isInteger(start) || !Number.isInteger(end)
    || start < 0 || start >= end || end > text.length) return undefined;
  const window = text.slice(start, end);
  if (window === chunk.text) return { start, end };
  if (window.trim() !== chunk.text) return undefined;
  const exactStart = start + window.length - window.trimStart().length;
  return { start: exactStart, end: exactStart + chunk.text.length };
}

function sanitizeJobError(error: unknown): string {
  if (error instanceof RagDirectoryNotFound) return error.message;
  if (error instanceof Error) {
    return error.message.slice(0, 240);
  }
  return 'Rebuild failed';
}

function cloneJob(job: RagRebuildJob): RagRebuildJob {
  return {
    ...job,
    ...(job.result ? {
      result: {
        ...job.result,
        succeeded: [...job.result.succeeded],
        skipped: [...job.result.skipped],
        failed: job.result.failed.map(item => ({ ...item })),
        ...(job.result.wiki ? { wiki: { ...job.result.wiki } } : {}),
      },
    } : {}),
  };
}

function applyManualTagMutation(
  existingTags: string[],
  existingSources: Record<string, TagSource>,
  mode: 'set' | 'add' | 'remove',
  inputTags: string[],
  lowercase: boolean,
  limit: number,
): { tags: string[]; tagSources: Record<string, TagSource> } {
  const normalizedIncoming = normalizeTags(inputTags, { lowercase, limit });
  const incomingLower = new Set(normalizedIncoming.map(t => t.toLowerCase()));

  if (mode === 'set') {
    const nextSources: Record<string, TagSource> = {};
    for (const tag of normalizedIncoming) {
      const existingMatch = existingTags.find(t => t.toLowerCase() === tag.toLowerCase());
      nextSources[tag] = (existingMatch && existingSources[existingMatch]) || 'manual';
    }
    return { tags: normalizedIncoming, tagSources: nextSources };
  }

  if (mode === 'add') {
    const nextTags = [...existingTags];
    const nextSources: Record<string, TagSource> = { ...existingSources };
    const existingLower = new Map(existingTags.map(t => [t.toLowerCase(), t]));
    for (const tag of normalizedIncoming) {
      const key = tag.toLowerCase();
      if (existingLower.has(key)) {
        nextSources[existingLower.get(key)!] = 'manual';
        continue;
      }
      if (nextTags.length >= limit) break;
      nextTags.push(tag);
      existingLower.set(key, tag);
      nextSources[tag] = 'manual';
    }
    return { tags: nextTags, tagSources: nextSources };
  }

  // mode === 'remove'
  const nextTags = existingTags.filter(t => !incomingLower.has(t.toLowerCase()));
  const nextSources: Record<string, TagSource> = {};
  for (const tag of nextTags) {
    if (existingSources[tag]) nextSources[tag] = existingSources[tag];
  }
  return { tags: nextTags, tagSources: nextSources };
}

@Injectable()
export class RetrieverService {
  private mutations = Promise.resolve();
  private readonly rebuildJobs = new Map<string, RagRebuildJob>();

  constructor(
    @Inject(VECTOR_STORE) private readonly vectorStore: VectorStore,
    private readonly configService: ConfigService,
    @Inject(RAG_SOURCE) private readonly source: RagSource = directoryRagSource(resolveRagFixturesPath(configService)),
  ) {}

  ingestFromDirectory(dir: string): Promise<RagRebuildResult> {
    const options = resolveRagOptions(this.configService);
    return this.mutate(() => this.indexSource(directoryRagSource(dir, options.parsers), false));
  }

  rebuild(dir?: string): Promise<RagRebuildResult> {
    const options = resolveRagOptions(this.configService);
    return this.mutate(() => this.indexSource(
      dir === undefined ? this.source : directoryRagSource(dir, options.parsers),
      true,
    ));
  }

  /**
   * 发起异步全量重建任务，立即返回 job 快照，支持轮询进度与阶段。
   */
  startRebuildJob(dir?: string): RagRebuildJob {
    const now = new Date().toISOString();
    const job: RagRebuildJob = {
      jobId: randomUUID(),
      status: 'queued',
      phase: 'queued',
      totalDocuments: 0,
      processedDocuments: 0,
      progress: 0,
      createdAt: now,
      updatedAt: now,
    };
    this.rebuildJobs.set(job.jobId, job);
    while (this.rebuildJobs.size > MAX_REBUILD_JOBS) {
      const oldestKey = this.rebuildJobs.keys().next().value;
      if (oldestKey) this.rebuildJobs.delete(oldestKey);
    }

    const update = (patch: Partial<RagRebuildJob>) => {
      Object.assign(job, patch, { updatedAt: new Date().toISOString() });
    };

    void this.mutate(async () => {
      const options = resolveRagOptions(this.configService);
      const targetSource = dir === undefined ? this.source : directoryRagSource(dir, options.parsers);
      update({ status: 'running', phase: 'scanning', startedAt: new Date().toISOString(), progress: 5 });
      try {
        const result = await this.indexSource(targetSource, true, (progress) => {
          update(progress);
        });
        update({
          status: 'succeeded',
          phase: 'completed',
          progress: 100,
          currentDocId: undefined,
          finishedAt: new Date().toISOString(),
          result,
        });
      } catch (error) {
        update({
          status: 'failed',
          phase: 'failed',
          currentDocId: undefined,
          finishedAt: new Date().toISOString(),
          error: sanitizeJobError(error),
        });
      }
    }).catch(() => undefined);

    return cloneJob(job);
  }

  listRebuildJobs(): RagRebuildJob[] {
    return [...this.rebuildJobs.values()]
      .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt))
      .map(cloneJob);
  }

  getRebuildJob(jobId: string): RagRebuildJob | null {
    const job = this.rebuildJobs.get(jobId);
    return job ? cloneJob(job) : null;
  }

  /**
   * 单文档增量入库（支持纯文本与 PDF/DOCX/XLSX/CSV/HTML 等多格式二进制上传），
   * 自动执行文档解析、Frontmatter 提取、规则打标、LLM 自动打标、向量化与单文档原子替换。
   */
  upsertDocument(
    input: RagDocumentUpsertInput,
    options?: RetrieveOptions,
    dir?: string,
  ): Promise<RagDocumentUpsertResult> {
    return this.mutate(async () => {
      const ragOptions = resolveRagOptions(this.configService);
      const root = this.sourceKey(dir);
      const docId = input.docId.trim();
      if (!docId) throw new Error('docId is required');

      const rawBuffer = input.buffer
        ?? (input.contentBase64 !== undefined
          ? Buffer.from(input.contentBase64, 'base64')
          : Buffer.from(input.content ?? '', 'utf8'));

      const parsed = await parseDocumentBuffer(
        rawBuffer,
        { docId, filename: input.filename ?? docId, mimeType: input.mimeType },
        ragOptions.parsers,
      );

      const text = parsed.text;
      let frontmatterMeta: Record<string, unknown> = {};
      if (parsed.format !== 'json') {
        const fm = extractDocumentFrontmatter(text);
        if (fm.hasFrontmatter) {
          frontmatterMeta = fm.metadata;
        }
      }

      const customMeta = sanitizeCustomMetadata(input.metadata);
      const docMetadata: Record<string, unknown> = {
        ...parsed.metadata,
        ...frontmatterMeta,
        ...customMeta,
      };

      // 强制 ACL scope 校验：开启 enforceScope 时，调用方不可伪造其他租户 scope
      if (ragOptions.acl.enforceScope && options?.enforceAcl !== false) {
        const scopeField = ragOptions.acl.scopeField;
        const callerScope = options?.scope;
        if (!callerScope && ragOptions.acl.denyUnscoped) {
          throw new ForbiddenException('Caller scope is required when RAG ACL scope enforcement is enabled');
        }
        if (callerScope) {
          const explicitScope = docMetadata[scopeField];
          if (
            explicitScope !== undefined
            && explicitScope !== callerScope
            && explicitScope !== ragOptions.acl.publicScopeValue
          ) {
            throw new ForbiddenException(`Document metadata "${scopeField}" cannot target another scope`);
          }
          if (explicitScope === undefined) {
            docMetadata[scopeField] = callerScope;
          }
        }
      }

      const sourceMeta = { ...this.source.meta, docId };
      const chunker = resolveChunker(ragOptions);
      const chunks = chunker.chunk(text, { ...docMetadata, ...sourceMeta });
      if (!chunks.length) {
        throw new Error('Document produced no indexable text chunks');
      }

      const frontmatterTags = normalizeTags(frontmatterMeta.tags, { lowercase: ragOptions.tagging.lowercase });
      const parserKeywords = normalizeTags(parsed.metadata.keywords, { lowercase: ragOptions.tagging.lowercase });
      const manualTags = normalizeTags(input.tags ?? customMeta.tags, { lowercase: ragOptions.tagging.lowercase });

      const tagResult = await runTaggingPipeline(
        this.configService,
        ragOptions.tagging,
        {
          docId,
          text,
          format: parsed.format,
          docMetadata,
          chunks: chunks.map((chunk, index) => ({ index, text: chunk.text, meta: chunk.meta })),
        },
        {
          frontmatterTags,
          parserKeywords,
          manualTags,
          ...(input.autoTag?.rules !== undefined ? { enableRules: input.autoTag.rules } : {}),
          ...(input.autoTag?.llm !== undefined ? { enableLlm: input.autoTag.llm } : {}),
        },
      );

      const embedder = resolveEmbedder(this.configService);
      const embeddings = await embedder.embed(chunks.map(chunk => chunk.text));
      const expectedDimensions = embeddings[0]?.length;
      if (embeddings.length !== chunks.length || Array.from(embeddings).some(
        embedding => !isEmbedding(embedding) || embedding.length !== expectedDimensions,
      )) {
        throw new Error('Invalid document embeddings');
      }

      const version = createHash('sha256').update(text).digest('hex');
      const documentRecords: VectorRecord[] = chunks.map((chunk, index) => {
        const { start, end, kind, wiki, ...meta } = chunk.meta ?? {};
        const location = indexedLocation(text, chunk);
        const identity = JSON.stringify([root, docId, version, index, location, chunk.text]);
        const chunkTags = tagResult.chunkTags[index];
        const chunkOwnTags = tagResult.chunkOwnTags[index];
        const chunkTagSources = tagResult.chunkTagSources[index];

        const mergedMeta: Record<string, unknown> = {
          ...docMetadata,
          ...meta,
          ...sourceMeta,
          format: parsed.format,
          relativePath: docId,
          version,
          ...location,
          ...(tagResult.applied || chunkTags.length > 0 ? { tags: chunkTags } : {}),
          ...(tagResult.applied ? {
            docTags: tagResult.docTags,
            ...(chunkOwnTags.length ? { chunkTags: chunkOwnTags } : {}),
            tagSources: chunkTagSources,
          } : {}),
        };

        return {
          id: createHash('sha256').update(identity).digest('hex'),
          docId,
          root,
          text: chunk.text,
          embedding: embeddings[index],
          meta: mergedMeta,
        };
      });

      if (this.vectorStore.replaceDocument) {
        await this.vectorStore.replaceDocument(root, docId, documentRecords);
      } else {
        if (this.vectorStore.removeDocument) {
          await this.vectorStore.removeDocument(root, docId);
        }
        await this.vectorStore.upsert(documentRecords);
      }

      let persistedSource = false;
      if (input.persistSource === true && dir === undefined && this.source.saveDocument) {
        await this.source.saveDocument(docId, input.content !== undefined ? input.content : rawBuffer);
        persistedSource = true;
      }

      const allDocAndChunkTags = normalizeTags(
        [...tagResult.docTags, ...tagResult.chunkTags.flat()],
        { lowercase: ragOptions.tagging.lowercase, limit: 64 },
      );

      return {
        docId,
        format: parsed.format,
        chunks: documentRecords.length,
        version,
        tags: allDocAndChunkTags,
        docTags: tagResult.docTags,
        tagSources: tagResult.docTagSources,
        matchedRules: tagResult.matchedRules,
        persistedSource,
      };
    });
  }

  listDocuments(dir?: string): Promise<IndexedDocument[]> {
    if (!this.vectorStore.documents) throw new Error('VectorStore does not support listing documents');
    return this.vectorStore.documents(this.sourceKey(dir));
  }

  /**
   * 列出文档及其聚合标签、格式与基础元数据（受 ACL 过滤保护）。
   */
  async listDocumentsWithMeta(dir?: string, options?: RetrieveOptions): Promise<RagDocumentWithMeta[]> {
    const root = this.sourceKey(dir);
    const resolved = this.resolveEffectiveFilters(options);
    if (resolved === ACL_DENY_ALL) return [];

    if (!this.vectorStore.listChunks) {
      const base = await this.listDocuments(dir);
      return base.map(doc => ({
        ...doc,
        format: detectDocumentFormat({ docId: doc.docId }),
        tags: [],
      }));
    }

    const chunks = await this.vectorStore.listChunks(root, {
      kind: 'rag',
      ...(resolved.length > 0 ? { filter: resolved } : {}),
    });

    const grouped = new Map<string, {
      chunks: number;
      format: DocumentFormat;
      tags: string[];
      tagSources: Record<string, TagSource>;
      meta: Record<string, unknown>;
    }>();

    for (const chunk of chunks) {
      let entry = grouped.get(chunk.docId);
      if (!entry) {
        const rawFmt = typeof chunk.meta?.format === 'string'
          ? (chunk.meta.format as DocumentFormat)
          : detectDocumentFormat({ docId: chunk.docId });
        const summaryMeta: Record<string, unknown> = {};
        for (const key of ['scope', 'tenant', 'department', 'title', 'author', 'effectiveFrom', 'effectiveTo']) {
          if (chunk.meta?.[key] !== undefined) summaryMeta[key] = chunk.meta[key];
        }
        entry = {
          chunks: 0,
          format: rawFmt,
          tags: [],
          tagSources: {},
          meta: summaryMeta,
        };
        grouped.set(chunk.docId, entry);
      }
      entry.chunks++;
      const chunkTags = extractTagsFromMeta(chunk.meta);
      const chunkSources = extractTagSourcesFromMeta(chunk.meta);
      const existingLower = new Set(entry.tags.map(t => t.toLowerCase()));
      for (const tag of chunkTags) {
        if (!existingLower.has(tag.toLowerCase())) {
          entry.tags.push(tag);
          existingLower.add(tag.toLowerCase());
        }
        if (chunkSources[tag] && !entry.tagSources[tag]) {
          entry.tagSources[tag] = chunkSources[tag];
        }
      }
    }

    return [...grouped.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([docId, entry]) => ({
        docId,
        chunks: entry.chunks,
        format: entry.format,
        tags: entry.tags,
        ...(Object.keys(entry.tagSources).length ? { tagSources: entry.tagSources } : {}),
        ...(Object.keys(entry.meta).length ? { meta: entry.meta } : {}),
      }));
  }

  /**
   * 按文档、标签与 ACL 条件分页列出切片（支撑在线打标 API 与 UI）。
   */
  async listChunks(
    dir: string | undefined,
    query: { docId?: string; tag?: string; limit?: number; offset?: number } = {},
    options?: RetrieveOptions,
  ): Promise<{ total: number; limit: number; offset: number; items: IndexedChunk[] }> {
    if (!this.vectorStore.listChunks) {
      throw new Error('VectorStore does not support listing chunks');
    }
    const root = this.sourceKey(dir);
    const resolved = this.resolveEffectiveFilters(options);
    const limit = Math.max(1, Math.min(200, Math.floor(query.limit ?? 50)));
    const offset = Math.max(0, Math.floor(query.offset ?? 0));
    if (resolved === ACL_DENY_ALL) {
      return { total: 0, limit, offset, items: [] };
    }

    const filters: RagFilter[] = [...resolved];
    if (query.tag && query.tag.trim()) {
      filters.push({ tags: [query.tag.trim()] });
    }
    const all = await this.vectorStore.listChunks(root, {
      docId: query.docId,
      kind: 'rag',
      ...(filters.length > 0 ? { filter: filters } : {}),
    });

    return {
      total: all.length,
      limit,
      offset,
      items: all.slice(offset, offset + limit),
    };
  }

  /**
   * 聚合当前 ACL 可见范围内的全部标签统计（文档数、切片数、来源）及服务端打标配置摘要。
   */
  async listTags(dir?: string, options?: RetrieveOptions): Promise<{
    tags: RagTagSummaryItem[];
    tagging: RagTaggingConfigSummary;
  }> {
    const tagging = this.getTaggingConfigSummary();
    if (!this.vectorStore.listChunks) {
      return { tags: [], tagging };
    }
    const root = this.sourceKey(dir);
    const resolved = this.resolveEffectiveFilters(options);
    if (resolved === ACL_DENY_ALL) {
      return { tags: [], tagging };
    }
    const chunks = await this.vectorStore.listChunks(root, {
      kind: 'rag',
      ...(resolved.length > 0 ? { filter: resolved } : {}),
    });

    const stats = new Map<string, { label: string; docs: Set<string>; chunks: number; sources: Set<TagSource> }>();
    for (const chunk of chunks) {
      const tags = extractTagsFromMeta(chunk.meta);
      const sources = extractTagSourcesFromMeta(chunk.meta);
      for (const tag of tags) {
        const key = tag.toLowerCase();
        let entry = stats.get(key);
        if (!entry) {
          entry = { label: tag, docs: new Set<string>(), chunks: 0, sources: new Set<TagSource>() };
          stats.set(key, entry);
        }
        entry.docs.add(chunk.docId);
        entry.chunks++;
        entry.sources.add(sources[tag] ?? 'frontmatter');
      }
    }

    const items: RagTagSummaryItem[] = [...stats.values()]
      .sort((a, b) => b.chunks - a.chunks || a.label.localeCompare(b.label))
      .map(entry => ({
        tag: entry.label,
        docs: entry.docs.size,
        chunks: entry.chunks,
        sources: [...entry.sources].sort(),
      }));

    return { tags: items, tagging };
  }

  getTaggingConfigSummary(): RagTaggingConfigSummary {
    const { tagging } = resolveRagOptions(this.configService);
    return {
      enabled: tagging.enabled,
      rules: tagging.rules.map((rule, index) => serializeTagRule(rule, index)),
      llm: {
        enabled: tagging.llm.enabled,
        model: tagging.llm.model ?? null,
        level: tagging.llm.level,
        taxonomy: [...tagging.llm.taxonomy],
        strictTaxonomy: tagging.llm.strictTaxonomy,
        maxDocTags: tagging.llm.maxDocTags,
        maxChunkTags: tagging.llm.maxChunkTags,
      },
      maxTagsPerDoc: tagging.maxTagsPerDoc,
      maxTagsPerChunk: tagging.maxTagsPerChunk,
      lowercase: tagging.lowercase,
    };
  }

  /**
   * 在线文档级手动打标（原地更新该文档所有切片元数据，不重算向量）。
   */
  updateDocumentTags(
    dir: string | undefined,
    docId: string,
    mode: 'set' | 'add' | 'remove',
    tags: string[],
    options?: RetrieveOptions,
  ): Promise<{ docId: string; updatedChunks: number; tags: string[]; tagSources: Record<string, TagSource> }> {
    return this.mutate(async () => {
      if (!this.vectorStore.listChunks || !this.vectorStore.updateChunksMeta) {
        throw new Error('VectorStore does not support online chunk metadata updates');
      }
      const root = this.sourceKey(dir);
      const ragOptions = resolveRagOptions(this.configService);
      const resolved = this.resolveEffectiveFilters(options);
      if (resolved === ACL_DENY_ALL) {
        return { docId, updatedChunks: 0, tags: [], tagSources: {} };
      }

      const chunks = await this.vectorStore.listChunks(root, {
        docId,
        kind: 'rag',
        ...(resolved.length > 0 ? { filter: resolved } : {}),
      });
      if (!chunks.length) {
        return { docId, updatedChunks: 0, tags: [], tagSources: {} };
      }

      const lowercase = ragOptions.tagging.lowercase;
      const maxDoc = ragOptions.tagging.maxTagsPerDoc;
      const maxChunk = ragOptions.tagging.maxTagsPerChunk;

      // 计算新的文档级标签
      const firstMeta = chunks[0].meta ?? {};
      const currentDocTags = Array.isArray(firstMeta.docTags)
        ? normalizeTags(firstMeta.docTags, { lowercase, limit: maxDoc })
        : extractTagsFromMeta(firstMeta, lowercase);
      const currentDocSources = extractTagSourcesFromMeta(firstMeta);
      const nextDoc = applyManualTagMutation(currentDocTags, currentDocSources, mode, tags, lowercase, maxDoc);
      const removeSet = mode === 'remove'
        ? new Set(normalizeTags(tags, { lowercase }).map(t => t.toLowerCase()))
        : new Set<string>();

      const updates: Array<{ id: string; meta: Record<string, unknown> }> = [];
      for (const chunk of chunks) {
        const meta = { ...(chunk.meta ?? {}) };
        const existingOwn = Array.isArray(meta.chunkTags)
          ? normalizeTags(meta.chunkTags, { lowercase, limit: maxChunk })
          : [];
        const filteredOwn = mode === 'remove'
          ? existingOwn.filter(t => !removeSet.has(t.toLowerCase()))
          : existingOwn;
        const existingSources = extractTagSourcesFromMeta(meta);

        const mergedTags: string[] = [...nextDoc.tags];
        const mergedSources: Record<string, TagSource> = { ...nextDoc.tagSources };
        const seenLower = new Set(mergedTags.map(t => t.toLowerCase()));
        for (const ownTag of filteredOwn) {
          if (seenLower.has(ownTag.toLowerCase()) || mergedTags.length >= maxChunk) continue;
          mergedTags.push(ownTag);
          seenLower.add(ownTag.toLowerCase());
          mergedSources[ownTag] = existingSources[ownTag] ?? 'manual';
        }

        meta.tags = mergedTags;
        meta.docTags = nextDoc.tags;
        if (filteredOwn.length > 0) {
          meta.chunkTags = filteredOwn;
        } else {
          delete meta.chunkTags;
        }
        meta.tagSources = mergedSources;
        updates.push({ id: chunk.id, meta });
      }

      const updatedChunks = await this.vectorStore.updateChunksMeta(root, updates);
      return {
        docId,
        updatedChunks,
        tags: nextDoc.tags,
        tagSources: nextDoc.tagSources,
      };
    });
  }

  /**
   * 在线切片级手动打标（支持单切片或批量切片原地改标）。
   */
  updateChunksTags(
    dir: string | undefined,
    chunkIds: string[],
    mode: 'set' | 'add' | 'remove',
    tags: string[],
    options?: RetrieveOptions,
  ): Promise<{
    updatedChunks: number;
    chunks: Array<{ id: string; docId: string; tags: string[]; tagSources: Record<string, TagSource> }>;
  }> {
    return this.mutate(async () => {
      if (!this.vectorStore.loadChunk || !this.vectorStore.updateChunksMeta) {
        throw new Error('VectorStore does not support online chunk metadata updates');
      }
      const root = this.sourceKey(dir);
      const ragOptions = resolveRagOptions(this.configService);
      const resolved = this.resolveEffectiveFilters(options);
      if (resolved === ACL_DENY_ALL) {
        return { updatedChunks: 0, chunks: [] };
      }

      const lowercase = ragOptions.tagging.lowercase;
      const maxChunk = ragOptions.tagging.maxTagsPerChunk;
      const uniqueIds = [...new Set(chunkIds.filter(id => typeof id === 'string' && id.trim()))];

      const updates: Array<{ id: string; meta: Record<string, unknown> }> = [];
      const results: Array<{ id: string; docId: string; tags: string[]; tagSources: Record<string, TagSource> }> = [];

      for (const id of uniqueIds) {
        const chunk = await this.vectorStore.loadChunk(root, id);
        if (!chunk) continue;
        if (resolved.length > 0 && !matchesRagFilters(chunk, resolved)) continue;

        const meta = { ...(chunk.meta ?? {}) };
        const existingTags = extractTagsFromMeta(meta, lowercase);
        const existingSources = extractTagSourcesFromMeta(meta);
        const next = applyManualTagMutation(existingTags, existingSources, mode, tags, lowercase, maxChunk);

        const docTags = Array.isArray(meta.docTags)
          ? normalizeTags(meta.docTags, { lowercase })
          : [];
        const docLower = new Set(docTags.map(t => t.toLowerCase()));
        const ownTags = next.tags.filter(t => !docLower.has(t.toLowerCase()));

        meta.tags = next.tags;
        meta.tagSources = next.tagSources;
        if (ownTags.length > 0) {
          meta.chunkTags = ownTags;
        } else {
          delete meta.chunkTags;
        }

        updates.push({ id: chunk.id, meta });
        results.push({ id: chunk.id, docId: chunk.docId, tags: next.tags, tagSources: next.tagSources });
      }

      const updatedChunks = updates.length > 0
        ? await this.vectorStore.updateChunksMeta(root, updates)
        : 0;

      return { updatedChunks, chunks: results };
    });
  }

  /**
   * 在线自动打标（对已索引文档/切片执行规则打标器与/或 LLM 自动打标签，支持 dryRun 预览）。
   */
  async autoTagIndexed(
    dir: string | undefined,
    request: RagAutoTagRequest,
    options?: RetrieveOptions,
  ): Promise<RagAutoTagResult> {
    const execute = async (): Promise<RagAutoTagResult> => {
      if (!this.vectorStore.listChunks || !this.vectorStore.updateChunksMeta) {
        throw new Error('VectorStore does not support online auto-tagging');
      }
      const root = this.sourceKey(dir);
      const ragOptions = resolveRagOptions(this.configService);
      const engine = request.engine ?? 'both';
      const mode = request.mode ?? 'merge';
      const dryRun = request.dryRun === true;
      const lowercase = ragOptions.tagging.lowercase;
      const maxDoc = ragOptions.tagging.maxTagsPerDoc;
      const maxChunk = ragOptions.tagging.maxTagsPerChunk;

      const resolved = this.resolveEffectiveFilters(options);
      if (resolved === ACL_DENY_ALL) {
        return { dryRun, engine, updatedChunks: 0, documents: [] };
      }

      let targetChunks: IndexedChunk[];
      if (request.chunkIds?.length) {
        const wanted = new Set(request.chunkIds);
        const all = await this.vectorStore.listChunks(root, {
          ...(request.docId ? { docId: request.docId } : {}),
          kind: 'rag',
          ...(resolved.length > 0 ? { filter: resolved } : {}),
        });
        targetChunks = all.filter(c => wanted.has(c.id));
      } else if (request.docId) {
        targetChunks = await this.vectorStore.listChunks(root, {
          docId: request.docId,
          kind: 'rag',
          ...(resolved.length > 0 ? { filter: resolved } : {}),
        });
      } else if (request.all === true) {
        targetChunks = await this.vectorStore.listChunks(root, {
          kind: 'rag',
          ...(resolved.length > 0 ? { filter: resolved } : {}),
        });
      } else {
        throw new Error('Must specify docId, chunkIds, or all=true');
      }

      // 按 docId 分组执行打标管线
      const byDoc = new Map<string, IndexedChunk[]>();
      for (const chunk of targetChunks) {
        const list = byDoc.get(chunk.docId) ?? [];
        list.push(chunk);
        byDoc.set(chunk.docId, list);
      }

      const enableRules = engine === 'rules' || engine === 'both';
      const enableLlm = engine === 'llm' || engine === 'both';
      const updates: Array<{ id: string; meta: Record<string, unknown> }> = [];
      const docReports: RagAutoTagDocumentReport[] = [];

      for (const [docId, chunks] of [...byDoc.entries()].sort(([a], [b]) => a.localeCompare(b))) {
        const combinedText = chunks.map(c => c.text).join('\n\n');
        const baseMeta = chunks[0].meta ?? {};
        const format = typeof baseMeta.format === 'string'
          ? (baseMeta.format as DocumentFormat)
          : detectDocumentFormat({ docId });

        const tagResult = await runTaggingPipeline(
          this.configService,
          ragOptions.tagging,
          {
            docId,
            text: combinedText,
            format,
            docMetadata: baseMeta,
            chunks: chunks.map((chunk, index) => ({
              index,
              id: chunk.id,
              text: chunk.text,
              meta: chunk.meta,
            })),
          },
          {
            enableRules,
            enableLlm,
            ...(request.rules ? { overrideRules: request.rules } : {}),
            overrideLlm: {
              ...(request.model ? { model: request.model } : {}),
              ...(request.level ? { level: request.level } : {}),
              ...(request.taxonomy ? { taxonomy: request.taxonomy } : {}),
              ...(request.strictTaxonomy !== undefined ? { strictTaxonomy: request.strictTaxonomy } : {}),
              // 在线显式调用 LLM 打标时，若未配置 fallbackOnError 则向上暴露清晰错误；如果 engine='both' 沿用配置
              ...(engine === 'llm' ? { fallbackOnError: false } : {}),
            },
          },
        );

        const docAdded = new Set<string>();
        const docFinal = new Set<string>();
        const chunkReports: RagAutoTagDocumentReport['chunks'] = [];

        for (let i = 0; i < chunks.length; i++) {
          const chunk = chunks[i];
          const existingMeta = { ...(chunk.meta ?? {}) };
          const existingTags = extractTagsFromMeta(existingMeta, lowercase);
          const existingSources = extractTagSourcesFromMeta(existingMeta);
          const extractedTags = tagResult.chunkTags[i] ?? [];
          const extractedSources = tagResult.chunkTagSources[i] ?? {};

          const nextTags: string[] = [];
          const nextSources: Record<string, TagSource> = {};
          const seen = new Set<string>();

          const pushTag = (tag: string, source: TagSource) => {
            const key = tag.toLowerCase();
            if (seen.has(key) || nextTags.length >= maxChunk) return;
            seen.add(key);
            nextTags.push(tag);
            nextSources[tag] = source;
          };

          // 保留既有标签：merge 模式保留全部，replace 模式仅保留 manual/frontmatter/parser
          for (const tag of existingTags) {
            const src = existingSources[tag] ?? 'frontmatter';
            if (mode === 'merge' || src === 'manual' || src === 'frontmatter' || src === 'parser') {
              pushTag(tag, src);
            }
          }

          const existingLower = new Set(existingTags.map(t => t.toLowerCase()));
          const addedForChunk: string[] = [];
          for (const tag of extractedTags) {
            const src = extractedSources[tag] ?? (enableLlm && !enableRules ? 'llm' : 'rule');
            if (!seen.has(tag.toLowerCase())) {
              pushTag(tag, src);
              if (!existingLower.has(tag.toLowerCase())) {
                addedForChunk.push(tag);
                docAdded.add(tag);
              }
            }
          }

          for (const tag of nextTags) docFinal.add(tag);

          // 计算新的 docTags / chunkTags
          const existingDocTags = Array.isArray(existingMeta.docTags)
            ? normalizeTags(existingMeta.docTags, { lowercase, limit: maxDoc })
            : [];
          const keptDocTags = mode === 'merge'
            ? existingDocTags
            : existingDocTags.filter(t => {
              const s = existingSources[t] ?? 'frontmatter';
              return s === 'manual' || s === 'frontmatter' || s === 'parser';
            });
          const mergedDocTags = normalizeTags([...keptDocTags, ...tagResult.docTags], { lowercase, limit: maxDoc });
          const docLower = new Set(mergedDocTags.map(t => t.toLowerCase()));
          const ownChunkTags = nextTags.filter(t => !docLower.has(t.toLowerCase()));

          existingMeta.tags = nextTags;
          existingMeta.docTags = mergedDocTags;
          existingMeta.tagSources = nextSources;
          if (ownChunkTags.length > 0) {
            existingMeta.chunkTags = ownChunkTags;
          } else {
            delete existingMeta.chunkTags;
          }

          updates.push({ id: chunk.id, meta: existingMeta });
          chunkReports.push({
            id: chunk.id,
            tags: nextTags,
            addedTags: addedForChunk,
            matchedRules: tagResult.matchedRules.chunks[i] ?? [],
            tagSources: nextSources,
          });
        }

        docReports.push({
          docId,
          docTags: tagResult.docTags,
          addedTags: [...docAdded],
          finalTags: [...docFinal],
          matchedRules: tagResult.matchedRules.doc,
          chunks: chunkReports,
        });
      }

      const updatedChunks = dryRun
        ? 0
        : (updates.length > 0 ? await this.vectorStore.updateChunksMeta(root, updates) : 0);

      return {
        dryRun,
        engine,
        updatedChunks,
        documents: docReports,
      };
    };

    return request.dryRun ? execute() : this.mutate(execute);
  }

  deleteDocument(dir: string | undefined, docId: string): Promise<number> {
    return this.mutate(async () => {
      if (!this.vectorStore.removeDocument) throw new Error('VectorStore does not support removing documents');
      return this.vectorStore.removeDocument(this.sourceKey(dir), docId);
    });
  }

  async loadChunk(dir: string | undefined, id: string, options?: RetrieveOptions): Promise<IndexedChunk | null> {
    if (!this.vectorStore.loadChunk) throw new Error('VectorStore does not support loading chunks');
    const resolved = this.resolveEffectiveFilters(options);
    if (resolved === ACL_DENY_ALL) return null;
    const chunk = await this.vectorStore.loadChunk(this.sourceKey(dir), id);
    if (!chunk) return null;
    if (resolved.length > 0 && !matchesRagFilters(chunk, resolved)) {
      return null;
    }
    return chunk;
  }

  async listWikiPages(options?: RetrieveOptions) {
    const resolved = this.resolveEffectiveFilters(options);
    if (resolved === ACL_DENY_ALL) return [];
    const chunks = await this.vectorStore.wikiChunks?.(this.source.key) ?? [];
    const visible = resolved.length > 0 ? chunks.filter(chunk => matchesRagFilters(chunk, resolved)) : chunks;
    return wikiPages(visible);
  }

  async loadWikiPage(id: string, options?: RetrieveOptions) {
    const resolved = this.resolveEffectiveFilters(options);
    if (resolved === ACL_DENY_ALL) return null;
    const chunks = await this.vectorStore.wikiChunks?.(this.source.key) ?? [];
    const visible = resolved.length > 0 ? chunks.filter(chunk => matchesRagFilters(chunk, resolved)) : chunks;
    return wikiPage(visible, id);
  }

  preview(
    dir: string | undefined,
    query: string,
    topK?: number,
    options?: RetrieveOptions,
  ): Promise<RetrieveResult> {
    return this.retrieve(query, topK, this.sourceKey(dir), options);
  }

  async retrieve(
    query: string,
    topK?: number,
    root?: string,
    options?: RetrieveOptions,
  ): Promise<RetrieveResult> {
    const ragOptions = resolveRagOptions(this.configService);
    const { mode, topK: defaultLimit, rerank } = ragOptions;
    const limit = Math.max(1, topK ?? defaultLimit);
    if (mode !== 'rag' && !this.vectorStore.wikiChunks) throw new Error('VectorStore does not support Wiki retrieval');

    const effectiveFilters = this.resolveEffectiveFilters(options);
    if (effectiveFilters === ACL_DENY_ALL) {
      return { hits: [] };
    }
    const storeFilter = effectiveFilters.length > 0 ? effectiveFilters : undefined;

    const [embedding] = await resolveEmbedder(this.configService).embed([query]);
    if (!isEmbedding(embedding)) return { hits: [] };

    const candidateLimit = rerank.enabled
      ? Math.max(limit, rerank.candidateTopK ?? Math.max(limit * 3, 12))
      : limit;

    let candidates: VectorQueryResult[];
    if (mode === 'rag') {
      candidates = await this.vectorStore.query(embedding, candidateLimit, root, 'rag', storeFilter);
    } else {
      const search = (kind: KnowledgeKind) =>
        this.vectorStore.query(embedding, candidateLimit, root ?? this.source.key, kind, storeFilter);
      if (mode === 'wiki') {
        candidates = await search('wiki');
      } else if (this.vectorStore.queryHybrid) {
        const { rag, wiki } = await this.vectorStore.queryHybrid(
          embedding,
          candidateLimit,
          root ?? this.source.key,
          storeFilter,
        );
        candidates = fuseRankings(rag, wiki, candidateLimit);
      } else {
        const [raw, wiki] = await Promise.all([search('rag'), search('wiki')]);
        candidates = fuseRankings(raw, wiki, candidateLimit);
      }
    }

    // 纵深防御：即使自定义 VectorStore 忽略 filter 参数，仍在返回前执行精确 ACL 复验
    if (effectiveFilters.length > 0) {
      candidates = candidates.filter(hit => matchesRagFilters(hit, effectiveFilters));
    }

    if (rerank.enabled) {
      const reranked = await applyRerank(query, candidates, limit, rerank, options?.signal);
      return { hits: reranked };
    }

    return { hits: candidates.slice(0, limit) };
  }

  private resolveEffectiveFilters(options?: RetrieveOptions): RagFilter[] | typeof ACL_DENY_ALL {
    const ragOptions = resolveRagOptions(this.configService);
    const filters: RagFilter[] = [];
    if (options?.enforceAcl !== false) {
      const aclFilter = buildAclFilter(ragOptions.acl, options?.scope);
      if (aclFilter === ACL_DENY_ALL) {
        return ACL_DENY_ALL;
      }
      if (aclFilter) {
        filters.push(aclFilter);
      }
    }
    if (options?.filter) {
      filters.push(...normalizeRagFilters(options.filter));
    }
    return filters;
  }

  private mutate<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.mutations.then(operation);
    this.mutations = result.then(() => undefined, () => undefined);
    return result;
  }

  private sourceKey(dir?: string): string {
    return dir === undefined ? this.source.key : resolve(dir);
  }

  private async indexSource(
    source: RagSource,
    rebuild: boolean,
    onProgress?: (patch: Partial<RagRebuildJob>) => void,
  ): Promise<RagRebuildResult> {
    if (rebuild && !this.vectorStore.syncDirectory) throw new Error('VectorStore does not support rebuilding the index');
    const root = source.key;
    const options = resolveRagOptions(this.configService);
    const wikiEnabled = options.mode !== 'rag';
    if (wikiEnabled && (!this.vectorStore.wikiChunks || !this.vectorStore.syncDirectory)) {
      throw new Error('VectorStore does not support Wiki indexing');
    }
    const result: RagRebuildResult = { ingested: 0, chunks: 0, succeeded: [], skipped: [], failed: [] };
    if (wikiEnabled) result.wiki = { pages: 0, sections: 0, generatedSections: 0 };
    const documents = await source.documents().catch(error => {
      // 兼容直接灌库时根目录缺失的空结果。重建时目录扫描必须完整成功。
      if (!rebuild && error instanceof RagDirectoryNotFound) return null;
      throw error;
    });
    if (!documents?.length) {
      onProgress?.({ totalDocuments: 0, processedDocuments: 0, phase: 'syncing', progress: 90 });
      if (documents && this.vectorStore.syncDirectory) await this.vectorStore.syncDirectory(root, [], new Set());
      return result;
    }

    onProgress?.({
      totalDocuments: documents.length,
      processedDocuments: 0,
      phase: 'indexing',
      progress: 10,
    });

    const chunker = resolveChunker(options);
    const records: VectorRecord[] = [];
    let embedder: EmbeddingProvider | undefined;
    let dimensions: number | undefined;
    const indexShare = wikiEnabled ? 65 : 80;

    for (let docIdx = 0; docIdx < documents.length; docIdx++) {
      const doc = documents[docIdx];
      const { docId, filePath, read, readParsed } = doc;
      onProgress?.({
        currentDocId: docId,
        processedDocuments: docIdx,
        progress: 10 + Math.round((docIdx / documents.length) * indexShare),
      });

      const sourceMeta = { ...source.meta, docId, ...(filePath === undefined ? {} : { filePath }) };
      let text: string;
      let chunks: Chunk[];
      let docFormat: DocumentFormat = detectDocumentFormat({ docId, filename: filePath });
      let parserMeta: Record<string, unknown> = {};
      let frontmatterMeta: Record<string, unknown> = {};
      let docMetadata: Record<string, unknown> = {};
      try {
        if (readParsed) {
          const parsedDoc = await readParsed();
          text = parsedDoc.text;
          docFormat = parsedDoc.format;
          parserMeta = parsedDoc.metadata ?? {};
        } else {
          text = await read();
        }
        if (!docId.toLowerCase().endsWith('.json') && docFormat !== 'json') {
          const parsed = extractDocumentFrontmatter(text);
          if (parsed.hasFrontmatter) {
            frontmatterMeta = parsed.metadata;
          }
        }
        docMetadata = { ...parserMeta, ...frontmatterMeta };
        chunks = chunker.chunk(text, { ...docMetadata, ...sourceMeta });
      } catch {
        result.failed.push({ docId, stage: 'read' });
        continue;
      }
      if (!chunks.length) {
        result.skipped.push(docId);
        continue;
      }

      try {
        const frontmatterTags = normalizeTags(frontmatterMeta.tags, { lowercase: options.tagging.lowercase });
        const parserKeywords = normalizeTags(parserMeta.keywords, { lowercase: options.tagging.lowercase });
        const tagResult = await runTaggingPipeline(
          this.configService,
          options.tagging,
          {
            docId,
            text,
            format: docFormat,
            docMetadata,
            chunks: chunks.map((chunk, index) => ({ index, text: chunk.text, meta: chunk.meta })),
          },
          {
            frontmatterTags,
            parserKeywords,
          },
        );

        embedder ??= resolveEmbedder(this.configService);
        const embeddings = await embedder.embed(chunks.map(chunk => chunk.text));
        const expectedDimensions = dimensions ?? embeddings[0]?.length;
        if (embeddings.length !== chunks.length || Array.from(embeddings).some(
          embedding => !isEmbedding(embedding) || embedding.length !== expectedDimensions,
        )) throw new Error('Invalid document embeddings');
        const version = createHash('sha256').update(text).digest('hex');
        const documentRecords = chunks.map((chunk, index) => {
          const { start, end, kind, wiki, ...meta } = chunk.meta ?? {};
          const location = indexedLocation(text, chunk);
          const identity = JSON.stringify([root, docId, version, index, location, chunk.text]);
          const chunkTags = tagResult.chunkTags[index];
          const chunkOwnTags = tagResult.chunkOwnTags[index];
          const chunkTagSources = tagResult.chunkTagSources[index];

          return {
            id: createHash('sha256').update(identity).digest('hex'),
            docId,
            root,
            text: chunk.text,
            embedding: embeddings[index],
            meta: {
              ...docMetadata,
              ...meta,
              ...sourceMeta,
              relativePath: docId,
              version,
              ...location,
              ...(tagResult.applied ? {
                tags: chunkTags,
                docTags: tagResult.docTags,
                ...(chunkOwnTags.length ? { chunkTags: chunkOwnTags } : {}),
                tagSources: chunkTagSources,
              } : {}),
            },
          };
        });
        for (const record of documentRecords) records.push(record);
        dimensions = expectedDimensions;
        result.succeeded.push(docId);
      } catch {
        result.failed.push({ docId, stage: 'embed' });
      }
    }

    onProgress?.({
      processedDocuments: documents.length,
      currentDocId: undefined,
      progress: 10 + indexShare,
    });

    const retain = new Set(result.failed.map(({ docId }) => docId));
    let wikiRecords: VectorRecord[] = [];
    if (wikiEnabled) {
      onProgress?.({ phase: 'wiki', progress: 80 });
      const previous = await this.vectorStore.wikiChunks!(root);
      const built = await compileWiki(this.configService, root, records, previous, retain, options.wiki?.model);
      if (built.sections.length) {
        embedder ??= resolveEmbedder(this.configService);
        for (let start = 0; start < built.sections.length; start += 32) {
          const batch = built.sections.slice(start, start + 32);
          const vectors = await embedder.embed(batch.map(wikiEmbeddingText));
          dimensions ??= vectors[0]?.length;
          if (vectors.length !== batch.length || Array.from(vectors).some(
            vector => !isEmbedding(vector) || vector.length !== dimensions,
          )) throw new Error('Invalid Wiki section embeddings');
          wikiRecords = wikiRecords.concat(batch.map((chunk, index) => ({ ...chunk, root, embedding: vectors[index] })));
        }
      }
      result.wiki = { pages: built.pages, sections: wikiRecords.length, generatedSections: built.generated };
    }
    onProgress?.({ phase: 'syncing', progress: 92 });
    if (this.vectorStore.syncDirectory) {
      await this.vectorStore.syncDirectory(root, records.concat(wikiRecords), retain);
    } else if (records.length) {
      // 旧扩展仅支持按旧 ID 更新，保留其直接灌库行为。
      await this.vectorStore.upsert(records.map((record, index) => ({ ...record, id: `${record.docId}#${index}` })));
    }
    result.ingested = documents.length;
    result.chunks = records.length;
    return result;
  }
}
