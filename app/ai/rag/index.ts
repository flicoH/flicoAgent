/**
 * 检索增强生成 (RAG) 子系统导出入口
 *
 * 包含切片器契约、文本切片与 Markdown 结构感知切分纯函数、多格式文档解析器、
 * 规则打标器与 LLM 自动打标签、Frontmatter/ACL 过滤、Reranker、
 * 知识库增量入库/异步重建/在线打标与语义检索服务，以及 Nest 依赖注入模块。
 */
export type {
  Chunk,
  ChunkStrategy,
  DocumentFormat,
  DocumentParseContext,
  DocumentParser,
  DocumentParserFn,
  ParsedDocument,
  RagAclOptions,
  RagFilter,
  RagFilterCondition,
  RagFilterScalar,
  RagLlmTaggingOptions,
  RagMode,
  RagOptions,
  RagParsersOptions,
  RagRerankOptions,
  RagRerankProviderType,
  RagSourceDriver,
  RagSourceOptions,
  RagTaggerProvider,
  RagTaggingOptions,
  RerankDocument,
  RerankerProvider,
  RerankResultItem,
  TaggingInput,
  TaggingOutput,
  TagRule,
  TagSource,
} from './rag.interface';
export type { Chunker as IChunker } from './rag.interface';
export type { WikiSourceReference } from './wiki';
export type { MarkdownChunkOptions } from './chunker';
export { chunk, chunkMarkdown, resolveChunker, Chunker } from './chunker';
export type { ZipEntry, ZipReadOptions } from './internal/zip-reader';
export { readZipEntries } from './internal/zip-reader';
export {
  BINARY_DOCUMENT_EXTENSIONS,
  BUILTIN_DOCUMENT_EXTENSIONS,
  DEFAULT_MAX_FILE_SIZE_BYTES,
  detectDocumentExtension,
  detectDocumentFormat,
  isBinaryDocumentPath,
  isSupportedDocumentExtension,
  parseCsvBuffer,
  parseDocumentBuffer,
  parseDocxBuffer,
  parseHtmlBuffer,
  parsePdfBuffer,
  parseXlsxBuffer,
} from './internal/document-parser';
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
export type {
  RunTaggingPipelineOptions,
  SerializedTagRule,
  TagPipelineResult,
} from './internal/tagger';
export {
  extractTagsFromMeta,
  extractTagSourcesFromMeta,
  LlmTagger,
  normalizeTag,
  normalizeTags,
  RuleTagger,
  runTaggingPipeline,
  serializeTagRule,
  validateTagRule,
} from './internal/tagger';
export * from './retriever.service';
export * from './rag.module';
