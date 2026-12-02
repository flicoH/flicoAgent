import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { mkdir, open, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import type Knex from 'knex';
import type { ConfigService } from '../../config/config.service';
import { requireMysqlConnection } from '../store/internal/load-store-config';
import {
  isBinaryDocumentPath,
  isSupportedDocumentExtension,
  parseDocumentBuffer,
} from './internal/document-parser';
import { resolveRagFixturesPath, resolveRagOptions } from './internal/load-rag-config';
import type { ParsedDocument, RagParsersOptions } from './rag.interface';

export const RAG_SOURCE = Symbol('RAG_SOURCE');
const MYSQL_BINARY_BASE64_PREFIX = '__FLICO_BIN_BASE64__:';
const MYSQL_META_ENVELOPE_PREFIX = '__FLICO_DOC_META__:';
const FILE_META_DIR = '.flico-rag-meta';

export interface PersistedSourceMetadata {
  metadata?: Record<string, unknown>;
  tags?: string[];
}

function normalizePersistedSourceMetadata(raw: unknown): PersistedSourceMetadata | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return null;
  }
  const obj = raw as { metadata?: unknown; tags?: unknown };
  const metadata = obj.metadata && typeof obj.metadata === 'object' && !Array.isArray(obj.metadata)
    ? { ...(obj.metadata as Record<string, unknown>) }
    : undefined;
  const tags = Array.isArray(obj.tags)
    ? obj.tags.filter((item): item is string => typeof item === 'string' && item.trim().length > 0).map(t => t.trim())
    : undefined;
  const hasMetadata = Boolean(metadata && Object.keys(metadata).length > 0);
  const hasTags = Boolean(tags && tags.length > 0);
  if (!hasMetadata && !hasTags) {
    return null;
  }
  return {
    ...(hasMetadata ? { metadata } : {}),
    ...(hasTags ? { tags } : {}),
  };
}

function parseMetaJson(raw: unknown): PersistedSourceMetadata | null {
  if (raw === undefined || raw === null || raw === '') return null;
  if (typeof raw === 'string') {
    try {
      return normalizePersistedSourceMetadata(JSON.parse(raw));
    } catch {
      return null;
    }
  }
  return normalizePersistedSourceMetadata(raw);
}

function requiresBinaryStorage(docId: string, content: Buffer): boolean {
  if (isBinaryDocumentPath(docId)) {
    return true;
  }
  const roundTripped = Buffer.from(content.toString('utf8'), 'utf8');
  return Buffer.compare(roundTripped, content) !== 0;
}

function decodeMysqlDocumentRow(row: {
  body?: string | null;
  body_blob?: Buffer | Uint8Array | null;
  meta_json?: string | Record<string, unknown> | null;
}): {
  buffer: Buffer;
  isBinary: boolean;
  persistedMeta: PersistedSourceMetadata | null;
} {
  let persistedMeta = parseMetaJson(row.meta_json);
  const text = typeof row.body === 'string' ? row.body : '';

  if (text.startsWith(MYSQL_META_ENVELOPE_PREFIX)) {
    try {
      const envelope = JSON.parse(text.slice(MYSQL_META_ENVELOPE_PREFIX.length)) as {
        meta?: unknown;
        body?: string;
        bodyBase64?: string;
      };
      persistedMeta = persistedMeta ?? normalizePersistedSourceMetadata(envelope?.meta);
      if (row.body_blob !== undefined && row.body_blob !== null) {
        const buf = Buffer.isBuffer(row.body_blob) ? row.body_blob : Buffer.from(row.body_blob);
        if (buf.length > 0) {
          return { buffer: buf, isBinary: true, persistedMeta };
        }
      }
      if (typeof envelope?.bodyBase64 === 'string') {
        return {
          buffer: Buffer.from(envelope.bodyBase64, 'base64'),
          isBinary: true,
          persistedMeta,
        };
      }
      if (typeof envelope?.body === 'string') {
        return {
          buffer: Buffer.from(envelope.body, 'utf8'),
          isBinary: false,
          persistedMeta,
        };
      }
    } catch {
      // 解析失败时回退为原始正文解码
    }
  }

  if (row.body_blob !== undefined && row.body_blob !== null) {
    const buf = Buffer.isBuffer(row.body_blob) ? row.body_blob : Buffer.from(row.body_blob);
    if (buf.length > 0 || !row.body) {
      return { buffer: buf, isBinary: true, persistedMeta };
    }
  }
  if (text.startsWith(MYSQL_BINARY_BASE64_PREFIX)) {
    return {
      buffer: Buffer.from(text.slice(MYSQL_BINARY_BASE64_PREFIX.length), 'base64'),
      isBinary: true,
      persistedMeta,
    };
  }
  return { buffer: Buffer.from(text, 'utf8'), isBinary: false, persistedMeta };
}

export interface SourceDocument {
  docId: string;
  filePath?: string;
  read(): Promise<string>;
  /** 可选多格式解析读取，同时返回正文与文档解析元数据 */
  readParsed?(): Promise<ParsedDocument>;
  /** 可选读取随原文持久化的上传元数据（租户 scope、部门、自定义元数据与手动标签） */
  readMetadata?(): Promise<PersistedSourceMetadata | null>;
}

export interface PersistedSourceSnapshot {
  content: Buffer;
  isBinary: boolean;
  metadata: PersistedSourceMetadata | null;
}

export interface RagSource {
  key: string;
  meta: { source: 'file' | 'mysql'; collection?: string };
  documents(): Promise<SourceDocument[]>;
  /** 可选持久化单篇原文及随附元数据至知识来源（文件目录或 MySQL 原文表） */
  saveDocument?(docId: string, content: string | Buffer, persistedMeta?: PersistedSourceMetadata): Promise<void>;
  /** 可选读取单篇原文及元数据快照（供写入失败回滚使用） */
  readDocumentSnapshot?(docId: string): Promise<PersistedSourceSnapshot | null>;
  /** 可选删除单篇已持久化原文及元数据（供新建失败回滚使用） */
  deleteDocument?(docId: string): Promise<void>;
  /** 可选读取单篇原文随附持久化的元数据 */
  readDocumentMetadata?(docId: string): Promise<PersistedSourceMetadata | null>;
  /** 可选仅更新已持久化原文的随附元数据 */
  saveDocumentMetadata?(docId: string, persistedMeta: PersistedSourceMetadata | null): Promise<void>;
}

export class RagDirectoryNotFound extends Error {
  readonly code = 'ENOENT';
}

async function scanSourceFiles(dir: string, parsers?: RagParsersOptions): Promise<string[]> {
  const files: string[] = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    if (entry.isDirectory() && entry.name === FILE_META_DIR) {
      continue;
    }
    const path = join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...await scanSourceFiles(path, parsers));
    } else if (entry.isFile() && isSupportedDocumentExtension(entry.name, parsers)) {
      files.push(path);
    }
  }
  return files;
}

async function readSourceBuffer(filePath: string): Promise<Buffer> {
  const file = await open(filePath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    if (!(await file.stat()).isFile()) throw new Error('Source is not a regular file');
    return await file.readFile();
  } finally {
    await file.close();
  }
}

function assertSafeRelativeDocId(docId: string): string {
  const normalized = docId.replace(/\\/g, '/').trim();
  if (!normalized || normalized.startsWith('/') || normalized.includes('\0') || isAbsolute(normalized)) {
    throw new Error('Invalid docId path');
  }
  const segments = normalized.split('/');
  if (segments.some(seg => !seg || seg === '.' || seg === '..' || seg === FILE_META_DIR)) {
    throw new Error('Invalid docId path');
  }
  return normalized;
}

export function directoryRagSource(directory: string, parsers?: RagParsersOptions): RagSource {
  const key = resolve(directory);
  const metaRoot = resolve(key, FILE_META_DIR);

  const resolveMetaFile = (docId: string): string => {
    const safeDocId = assertSafeRelativeDocId(docId);
    const metaTarget = resolve(metaRoot, `${safeDocId}.json`);
    const rel = relative(metaRoot, metaTarget);
    if (!rel || rel.startsWith('..') || rel.split(sep, 1)[0] === '..' || isAbsolute(rel)) {
      throw new Error('docId escapes RAG metadata directory');
    }
    return metaTarget;
  };

  const readDocumentMetadata = async (docId: string): Promise<PersistedSourceMetadata | null> => {
    let metaTarget: string;
    try {
      metaTarget = resolveMetaFile(docId);
    } catch {
      return null;
    }
    try {
      const raw = await readFile(metaTarget, 'utf8');
      return normalizePersistedSourceMetadata(JSON.parse(raw));
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') {
        return null;
      }
      return null;
    }
  };

  const saveDocumentMetadata = async (docId: string, persistedMeta: PersistedSourceMetadata | null): Promise<void> => {
    const metaTarget = resolveMetaFile(docId);
    const normalized = normalizePersistedSourceMetadata(persistedMeta);
    if (!normalized) {
      await rm(metaTarget, { force: true }).catch(() => undefined);
      return;
    }
    await mkdir(dirname(metaTarget), { recursive: true });
    const tmpMeta = `${metaTarget}.${process.pid}.${randomUUID()}.tmp`;
    try {
      await writeFile(tmpMeta, JSON.stringify(normalized, null, 2), 'utf8');
      await rename(tmpMeta, metaTarget);
    } catch (error) {
      await rm(tmpMeta, { force: true }).catch(() => undefined);
      throw error;
    }
  };

  const resolveSafeTarget = (docId: string): { safeDocId: string; target: string } => {
    const safeDocId = assertSafeRelativeDocId(docId);
    const target = resolve(key, safeDocId);
    const rel = relative(key, target);
    if (!rel || rel.startsWith('..') || rel.split(sep, 1)[0] === '..' || isAbsolute(rel)) {
      throw new Error('docId escapes RAG source directory');
    }
    return { safeDocId, target };
  };

  const readDocumentSnapshot = async (docId: string): Promise<PersistedSourceSnapshot | null> => {
    let target: string;
    try {
      ({ target } = resolveSafeTarget(docId));
    } catch {
      return null;
    }
    try {
      const content = await readSourceBuffer(target);
      const metadata = await readDocumentMetadata(docId);
      return {
        content,
        isBinary: requiresBinaryStorage(docId, content),
        metadata,
      };
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') {
        return null;
      }
      throw error;
    }
  };

  const deleteDocument = async (docId: string): Promise<void> => {
    const { safeDocId, target } = resolveSafeTarget(docId);
    await rm(target, { force: true });
    const metaTarget = resolveMetaFile(safeDocId);
    await rm(metaTarget, { force: true }).catch(() => undefined);
  };

  return {
    key,
    meta: { source: 'file' },
    async documents() {
      const paths = await scanSourceFiles(key, parsers).catch((error: NodeJS.ErrnoException) => {
        if (error.code === 'ENOENT' && error.path === key) {
          throw new RagDirectoryNotFound('RAG source directory not found', { cause: error });
        }
        throw error;
      });
      return paths.sort().map(filePath => {
        const docId = relative(key, filePath);
        const readParsed = async (): Promise<ParsedDocument> => {
          const buffer = await readSourceBuffer(filePath);
          return parseDocumentBuffer(buffer, { docId, filename: filePath }, parsers);
        };
        return {
          docId,
          filePath,
          read: async () => {
            if (!isBinaryDocumentPath(filePath) && !parsers?.byExtension && !parsers?.use) {
              const buffer = await readSourceBuffer(filePath);
              const parsed = await parseDocumentBuffer(buffer, { docId, filename: filePath }, parsers);
              return parsed.text;
            }
            const parsed = await readParsed();
            return parsed.text;
          },
          readParsed,
          readMetadata: () => readDocumentMetadata(docId),
        };
      });
    },
    async saveDocument(docId: string, content: string | Buffer, persistedMeta?: PersistedSourceMetadata): Promise<void> {
      const { safeDocId, target } = resolveSafeTarget(docId);
      await mkdir(dirname(target), { recursive: true });
      const tmpTarget = `${target}.${process.pid}.${randomUUID()}.tmp`;
      try {
        await writeFile(tmpTarget, content);
        await rename(tmpTarget, target);
      } catch (error) {
        await rm(tmpTarget, { force: true }).catch(() => undefined);
        throw error;
      }
      if (persistedMeta !== undefined) {
        await saveDocumentMetadata(safeDocId, persistedMeta);
      }
    },
    readDocumentSnapshot,
    deleteDocument,
    readDocumentMetadata,
    saveDocumentMetadata,
  };
}

export function resolveRagSource(config: ConfigService, connection?: Knex): RagSource {
  const ragOptions = resolveRagOptions(config);
  const options = config.get<{ driver?: string; collection?: string }>('ai.rag.source');
  if (!options?.driver || options.driver === 'file') {
    return directoryRagSource(resolveRagFixturesPath(config), ragOptions.parsers);
  }
  if (options.driver !== 'mysql') throw new Error('Unsupported ai.rag.source.driver');

  const collection = options.collection ?? 'default';
  if (typeof collection !== 'string' || !/^[a-zA-Z0-9_.-]{1,128}$/.test(collection)) {
    throw new Error('Invalid ai.rag.source.collection');
  }
  const database = requireMysqlConnection(connection, 'ai.rag.source');
  let columnsChecked = false;
  let hasBlobColumn = false;
  let hasMetaColumn = false;

  const ensureColumnsDetected = async (): Promise<{ useBlob: boolean; useMeta: boolean }> => {
    if (columnsChecked) {
      return { useBlob: hasBlobColumn, useMeta: hasMetaColumn };
    }
    columnsChecked = true;
    try {
      if (database.schema && typeof database.schema.hasColumn === 'function') {
        hasBlobColumn = Boolean(await database.schema.hasColumn('flico_rag_documents', 'body_blob'));
        hasMetaColumn = Boolean(await database.schema.hasColumn('flico_rag_documents', 'meta_json'));
      }
    } catch {
      hasBlobColumn = false;
      hasMetaColumn = false;
    }
    return { useBlob: hasBlobColumn, useMeta: hasMetaColumn };
  };

  type MysqlRagDocumentRow = {
    doc_id: string;
    body: string;
    body_blob?: Buffer | Uint8Array | null;
    meta_json?: string | Record<string, unknown> | null;
  };

  const buildPayload = (
    docId: string,
    content: string | Buffer,
    normalizedMeta: PersistedSourceMetadata | null,
    useBlob: boolean,
    useMeta: boolean,
  ): { body: string; body_blob?: Buffer | null; meta_json?: string | null } => {
    const isBinary = Buffer.isBuffer(content) && requiresBinaryStorage(docId, content);

    if (useMeta) {
      const metaValue = normalizedMeta ? JSON.stringify(normalizedMeta) : null;
      if (isBinary) {
        return useBlob
          ? { body: '', body_blob: content, meta_json: metaValue }
          : { body: MYSQL_BINARY_BASE64_PREFIX + content.toString('base64'), meta_json: metaValue };
      }
      const text = Buffer.isBuffer(content) ? content.toString('utf8') : content;
      return useBlob
        ? { body: text, body_blob: null, meta_json: metaValue }
        : { body: text, meta_json: metaValue };
    }

    // 兼容无 meta_json 列的旧表：仅当存在需持久化的上传元数据时使用安全信封编码，无元数据时保持原样正文
    if (normalizedMeta) {
      if (isBinary) {
        return useBlob
          ? { body: MYSQL_META_ENVELOPE_PREFIX + JSON.stringify({ meta: normalizedMeta }), body_blob: content }
          : {
            body: MYSQL_META_ENVELOPE_PREFIX + JSON.stringify({
              meta: normalizedMeta,
              bodyBase64: content.toString('base64'),
            }),
          };
      }
      const text = Buffer.isBuffer(content) ? content.toString('utf8') : content;
      const encoded = MYSQL_META_ENVELOPE_PREFIX + JSON.stringify({ meta: normalizedMeta, body: text });
      return useBlob ? { body: encoded, body_blob: null } : { body: encoded };
    }

    if (isBinary) {
      return useBlob
        ? { body: '', body_blob: content }
        : { body: MYSQL_BINARY_BASE64_PREFIX + content.toString('base64') };
    }
    const text = Buffer.isBuffer(content) ? content.toString('utf8') : content;
    return useBlob ? { body: text, body_blob: null } : { body: text };
  };

  const selectColumns = (useBlob: boolean, useMeta: boolean): string[] => [
    'doc_id',
    'body',
    ...(useBlob ? ['body_blob'] : []),
    ...(useMeta ? ['meta_json'] : []),
  ];

  const readDocumentSnapshot = async (docId: string): Promise<PersistedSourceSnapshot | null> => {
    const { useBlob, useMeta } = await ensureColumnsDetected();
    const row = await database<MysqlRagDocumentRow>('flico_rag_documents')
      .where({ collection, doc_id: docId })
      .first(...selectColumns(useBlob, useMeta)) as MysqlRagDocumentRow | undefined;
    if (!row) return null;
    const decoded = decodeMysqlDocumentRow(row);
    return {
      content: decoded.buffer,
      isBinary: decoded.isBinary,
      metadata: decoded.persistedMeta,
    };
  };

  const deleteDocument = async (docId: string): Promise<void> => {
    await database('flico_rag_documents')
      .where({ collection, doc_id: docId })
      .del();
  };

  const readDocumentMetadata = async (docId: string): Promise<PersistedSourceMetadata | null> => {
    const snapshot = await readDocumentSnapshot(docId);
    return snapshot?.metadata ?? null;
  };

  const saveDocumentMetadata = async (docId: string, persistedMeta: PersistedSourceMetadata | null): Promise<void> => {
    const { useBlob, useMeta } = await ensureColumnsDetected();
    const row = await database<MysqlRagDocumentRow>('flico_rag_documents')
      .where({ collection, doc_id: docId })
      .first(...selectColumns(useBlob, useMeta)) as MysqlRagDocumentRow | undefined;
    if (!row) return;
    const normalizedMeta = normalizePersistedSourceMetadata(persistedMeta);
    if (useMeta) {
      await database('flico_rag_documents')
        .where({ collection, doc_id: docId })
        .update({ meta_json: normalizedMeta ? JSON.stringify(normalizedMeta) : null });
      return;
    }
    const decoded = decodeMysqlDocumentRow(row);
    const content = decoded.isBinary ? decoded.buffer : decoded.buffer.toString('utf8');
    const payload = buildPayload(docId, content, normalizedMeta, useBlob, false);
    await database('flico_rag_documents')
      .where({ collection, doc_id: docId })
      .update(payload);
  };

  return {
    key: 'mysql:' + collection,
    meta: { source: 'mysql', collection },
    async documents() {
      const { useBlob, useMeta } = await ensureColumnsDetected();
      const query = database<MysqlRagDocumentRow>('flico_rag_documents').where('collection', collection);
      const rows = (await query.select(...selectColumns(useBlob, useMeta)).orderBy('doc_id')) as MysqlRagDocumentRow[];
      return rows.map((row) => {
        const decoded = decodeMysqlDocumentRow(row);
        const readParsed = async (): Promise<ParsedDocument> => {
          return parseDocumentBuffer(decoded.buffer, { docId: row.doc_id }, ragOptions.parsers);
        };
        return {
          docId: row.doc_id,
          read: async () => {
            if (decoded.isBinary || isBinaryDocumentPath(row.doc_id)) {
              return (await readParsed()).text;
            }
            return decoded.buffer.toString('utf8');
          },
          readParsed,
          readMetadata: async () => decoded.persistedMeta,
        };
      });
    },
    async saveDocument(docId: string, content: string | Buffer, persistedMeta?: PersistedSourceMetadata): Promise<void> {
      const { useBlob, useMeta } = await ensureColumnsDetected();
      const normalizedMeta = normalizePersistedSourceMetadata(persistedMeta);
      const payload = buildPayload(docId, content, normalizedMeta, useBlob, useMeta);

      const existing = await database('flico_rag_documents')
        .where({ collection, doc_id: docId })
        .first('doc_id');
      if (existing) {
        await database('flico_rag_documents')
          .where({ collection, doc_id: docId })
          .update(payload);
      } else {
        await database('flico_rag_documents').insert({
          collection,
          doc_id: docId,
          ...payload,
        });
      }
    },
    readDocumentSnapshot,
    deleteDocument,
    readDocumentMetadata,
    saveDocumentMetadata,
  };
}
