/**
 * 文档切片实体 (Chunk)
 */
export interface Chunk {
  /** 切片文本内容 */
  text: string;
  /** 附加元数据（如位置索引、文件来源、标题路径等） */
  meta?: Record<string, unknown>;
}

/**
 * 文档切分器契约 (Chunker)
 *
 * 业务侧可通过 ai.rag.chunker.use 注入自定义切分实现
 */
export interface Chunker {
  /**
   * 将给定长文本切分为 Chunk 片段数组
   *
   * @param text 输入全文
   * @param meta 基础元数据
   */
  chunk(text: string, meta?: Record<string, unknown>): Chunk[];
}

export type RagMode = 'rag' | 'wiki' | 'hybrid';

export type RagSourceDriver = 'file' | 'mysql';

export type ChunkStrategy = 'fixed' | 'markdown';

export type RagFilterScalar = string | number | boolean;

/**
 * 通用元数据字段过滤条件
 */
export interface RagFilterCondition {
  /** 精确匹配单个标量值，或字段为数组时包含该值 */
  eq?: RagFilterScalar;
  /** 集合匹配：字段值（或字段数组任一元素）命中列表中任一项 */
  in?: RagFilterScalar[];
  /** 全包含匹配：字段数组必须包含列表中所有项 */
  containsAll?: RagFilterScalar[];
  /** 数值或 ISO 时间戳下界（含） */
  gte?: number | string;
  /** 数值或 ISO 时间戳上界（含） */
  lte?: number | string;
  /** 数值或 ISO 时间戳下界（不含） */
  gt?: number | string;
  /** 数值或 ISO 时间戳上界（不含） */
  lt?: number | string;
}

/**
 * RAG 元数据与 ACL 检索过滤条件 (RagFilter)
 *
 * 多层来源（全局 ACL、AgentRunAccess、AgentDefinition、请求参数）按逻辑 AND 交集叠加，
 * 任何外层参数均不可放宽服务端强制约束。
 */
export interface RagFilter {
  /** 精确限定允许命中的文档 ID 列表 */
  docIds?: string[];
  /** 限定允许命中的文档 ID 路径前缀 */
  docIdPrefix?: string;
  /** 作用域隔离条件（匹配 meta.scope 或 meta.tenant） */
  scope?: string;
  /** 租户标识过滤（匹配 meta.tenant 或 meta.scope） */
  tenant?: string;
  /** 部门过滤（匹配 meta.department，支持单值或列表） */
  department?: string | string[];
  /** 标签过滤（匹配 meta.tags，任一命中即匹配） */
  tags?: string[];
  /** 生效时间点检查（ISO 字符串或毫秒时间戳）：要求 effectiveFrom <= effectiveAt <= effectiveTo */
  effectiveAt?: string | number;
  /** 通用元数据字段条件映射 */
  metadata?: Record<string, RagFilterScalar | RagFilterScalar[] | RagFilterCondition>;
}

/**
 * RAG 全局 ACL 策略配置
 */
export interface RagAclOptions {
  /** 是否强制按调用方 scope 隔离召回（默认 false，保持向后兼容） */
  enforceScope?: boolean;
  /** 用于匹配调用方 scope 的文档元数据字段名，默认 'scope' */
  scopeField?: string;
  /** 公开文档标记值（如 'public'）：当文档该字段等于此值时对所有调用方可见 */
  publicScopeValue?: string;
  /** 当 enforceScope 为 true 且请求未提供 scope 时是否默认拒绝（fail-closed），默认 true */
  denyUnscoped?: boolean;
}

/**
 * 重排输入候选文档
 */
export interface RerankDocument {
  id: string;
  docId: string;
  text: string;
  score: number;
  meta?: Record<string, unknown>;
}

/**
 * 重排单项输出得分
 */
export interface RerankResultItem {
  /** 对应输入 documents 数组的 0-based 下标 */
  index: number;
  /** 重排相关性得分（数值越大越相关） */
  relevanceScore: number;
}

/**
 * 检索重排提供者契约 (RerankerProvider)
 */
export interface RerankerProvider {
  rerank(
    query: string,
    documents: RerankDocument[],
    options?: { topN?: number; model?: string; signal?: AbortSignal },
  ): Promise<RerankResultItem[]>;
}

export type RagRerankProviderType = 'http' | 'lexical';

/**
 * RAG 重排配置 (RagRerankOptions)
 */
export interface RagRerankOptions {
  /** 是否启用重排，默认 false */
  enabled?: boolean;
  /** 内置重排驱动：'http'（外部 /rerank 接口）或 'lexical'（零依赖中英文词法+向量融合重排） */
  provider?: RagRerankProviderType;
  /** HTTP Rerank 接口 URL（兼容 Cohere / Jina / SiliconFlow / TEI / DashScope 协议） */
  url?: string;
  /** HTTP Rerank 鉴权 API Key（Bearer Token） */
  apiKey?: string;
  /** 重排模型名称 */
  model?: string;
  /** 附加 HTTP 请求头 */
  headers?: Record<string, string>;
  /** 粗排阶段拉取的候选切片数量，缺省为 Math.max(topK * 3, 12) */
  candidateTopK?: number;
  /** 重排最低相关性得分阈值，低于该值的切片将被过滤 */
  minScore?: number;
  /** HTTP 重排超时时间（毫秒），默认 10000 */
  timeoutMs?: number;
  /** 重排调用失败或超时时是否自动降级返回粗排结果，默认 true */
  fallbackOnError?: boolean;
  /** 业务自定义重排实现（实例、构造函数或工厂函数） */
  use?: RerankerProvider
    | (new (options?: RagRerankOptions) => RerankerProvider)
    | ((options?: RagRerankOptions) => RerankerProvider);
}

export interface RagSourceOptions {
  /** 原文来源驱动，默认 'file' */
  driver?: RagSourceDriver;
  /** MySQL 原文表 flico_rag_documents 中的集合名 */
  collection?: string;
}

/**
 * RAG 检索增强可配置选项 (RagOptions)
 */
export interface RagOptions {
  mode?: RagMode;
  wiki?: {
    /** ai.llm.models 中用于编译 Wiki 的模型，默认使用 ai.llm.default。 */
    model?: string;
  };
  /** 原文来源配置 */
  source?: RagSourceOptions;
  /** 本地原文目录配置（当 ai.store.vector.fixturesPath 未配置时使用） */
  fixtures?: {
    path?: string;
  };
  /** 文本切分参数 */
  chunk?: {
    /** 切分策略：'fixed'（固定窗口，默认）或 'markdown'（Markdown 标题/段落/代码块/表格结构感知切分） */
    strategy?: ChunkStrategy;
    /** 单个分块最大字符数，默认 500 */
    size?: number;
    /** 分块滑动窗口重叠字符数，默认 50 */
    overlap?: number;
    /** markdown 策略下是否在切片正文前附加标题面包屑，默认 false（保持原文子串与精确偏移） */
    prependHeading?: boolean;
    /** markdown 策略下是否尽量保持代码块与表格完整，默认 true */
    respectCodeBlocks?: boolean;
  };
  /** 检索返回的 TopK 结果数量，默认 3 */
  topK?: number;
  /** 内置 retrieve 工具配置 */
  tool?: {
    /** 工具名称，默认 'retrieve' */
    name?: string;
    /** 工具功能描述 */
    description?: string;
  };
  /** 业务自定义切分器注入位 */
  chunker?: {
    use?: Chunker | (new (options?: unknown) => Chunker);
  };
  /** 可选检索重排配置 */
  rerank?: RagRerankOptions;
  /** 可选全局 ACL 元数据隔离配置 */
  acl?: RagAclOptions;
}
