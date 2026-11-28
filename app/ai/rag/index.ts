/**
 * 检索增强生成 (RAG) 子系统导出入口
 *
 * 包含切片器契约、文本切片与 Markdown 结构感知切分纯函数、Frontmatter/ACL 过滤、Reranker、
 * 知识库灌库与语义检索服务，以及 Nest 依赖注入模块。
 */
export type {
  Chunk,
  ChunkStrategy,
  RagAclOptions,
  RagFilter,
  RagFilterCondition,
  RagFilterScalar,
  RagMode,
  RagOptions,
  RagRerankOptions,
  RagRerankProviderType,
  RagSourceDriver,
  RagSourceOptions,
  RerankDocument,
  RerankerProvider,
  RerankResultItem,
} from './rag.interface';
export type { Chunker as IChunker } from './rag.interface';
export type { WikiSourceReference } from './wiki';
export type { MarkdownChunkOptions } from './chunker';
export { chunk, chunkMarkdown, resolveChunker, Chunker } from './chunker';
export type { ParsedFrontmatter } from './internal/frontmatter';
export { extractDocumentFrontmatter } from './internal/frontmatter';
export {
  buildAclFilter,
  isValidRagFilter,
  matchesRagFilter,
  matchesRagFilters,
  normalizeRagFilters,
  validateRagFilter,
} from './internal/metadata-filter';
export {
  applyRerank,
  HttpReranker,
  LexicalReranker,
  resolveReranker,
} from './internal/reranker';
export * from './retriever.service';
export * from './rag.module';
