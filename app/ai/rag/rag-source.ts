import { constants } from 'node:fs';
import { mkdir, open, readdir, writeFile } from 'node:fs/promises';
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

export interface SourceDocument {
  docId: string;
  filePath?: string;
  read(): Promise<string>;
  /** 可选多格式解析读取，同时返回正文与文档解析元数据 */
  readParsed?(): Promise<ParsedDocument>;
}

export interface RagSource {
  key: string;
  meta: { source: 'file' | 'mysql'; collection?: string };
  documents(): Promise<SourceDocument[]>;
  /** 可选持久化单篇原文至知识来源（文件目录或 MySQL 原文表） */
  saveDocument?(docId: string, content: string | Buffer): Promise<void>;
}

export class RagDirectoryNotFound extends Error {
  readonly code = 'ENOENT';
}

async function scanSourceFiles(dir: string, parsers?: RagParsersOptions): Promise<string[]> {
  const files: string[] = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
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
  if (segments.some(seg => !seg || seg === '.' || seg === '..')) {
    throw new Error('Invalid docId path');
  }
  return normalized;
}

export function directoryRagSource(directory: string, parsers?: RagParsersOptions): RagSource {
  const key = resolve(directory);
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
        };
      });
    },
    async saveDocument(docId: string, content: string | Buffer): Promise<void> {
      const safeDocId = assertSafeRelativeDocId(docId);
      const target = resolve(key, safeDocId);
      const rel = relative(key, target);
      if (!rel || rel.startsWith('..') || rel.split(sep, 1)[0] === '..' || isAbsolute(rel)) {
        throw new Error('docId escapes RAG source directory');
      }
      await mkdir(dirname(target), { recursive: true });
      await writeFile(target, content);
    },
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
  return {
    key: 'mysql:' + collection,
    meta: { source: 'mysql', collection },
    async documents() {
      const rows = await database<{ doc_id: string; body: string }>('flico_rag_documents')
        .where('collection', collection).select('doc_id', 'body').orderBy('doc_id');
      return rows.map(({ doc_id, body }) => ({
        docId: doc_id,
        read: async () => body,
        readParsed: async () => parseDocumentBuffer(Buffer.from(body, 'utf8'), { docId: doc_id }, ragOptions.parsers),
      }));
    },
    async saveDocument(docId: string, content: string | Buffer): Promise<void> {
      const body = Buffer.isBuffer(content) ? content.toString('utf8') : content;
      const existing = await database('flico_rag_documents')
        .where({ collection, doc_id: docId })
        .first('doc_id');
      if (existing) {
        await database('flico_rag_documents')
          .where({ collection, doc_id: docId })
          .update({ body });
      } else {
        await database('flico_rag_documents').insert({
          collection,
          doc_id: docId,
          body,
        });
      }
    },
  };
}
