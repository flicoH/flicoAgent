import type { ConfigService } from '../../config/config.service';
import type { RedisLikeClient } from '../store/reference/redis-store';

export const LONG_TERM_MEMORY_STORE = Symbol('LONG_TERM_MEMORY_STORE');

export type UserMemoryCategory = 'preference' | 'profile' | 'constraint' | 'fact' | 'goal';

export interface UserMemoryFact {
  id: string;
  category: UserMemoryCategory;
  content: string;
  keywords: string[];
  confidence: number;
  sourceThreadId?: string;
  sourceRunId?: string;
  createdAt: number;
  updatedAt: number;
  lastAccessedAt?: number;
  accessCount?: number;
}

export interface UserProfileRecord {
  /** 内部按 scope + userId 隔离的存储主键 */
  key: string;
  scope?: string;
  userId: string;
  facts: UserMemoryFact[];
  summary?: string;
  /** 删除代次：清空画像或删除事实时单调递增，拒绝过期提取任务回写 */
  clearEpoch?: number;
  /** 最近一次清空的时间戳（配合 facts=[] 作为持久化墓碑，读接口对外视为空画像） */
  clearedAt?: number;
  createdAt: number;
  updatedAt: number;
}

export interface UserProfileSummary {
  userId: string;
  factCount: number;
  categories: Record<string, number>;
  updatedAt: number;
}

export interface LongTermMemoryUpdateResult<T> {
  /** undefined 表示不修改存储；null 表示删除记录；UserProfileRecord 表示原子写回 */
  record?: UserProfileRecord | null;
  result: T;
}

export interface LongTermMemoryStore {
  load(key: string): Promise<UserProfileRecord | null>;
  save(record: UserProfileRecord): Promise<void>;
  delete(key: string): Promise<void>;
  list?(query?: { scope?: string; offset?: number; limit?: number }): Promise<UserProfileRecord[]>;
  /** 可选按 profileKey 串行化/加锁的原子读-改-写更新 */
  update?<T>(
    key: string,
    updater: (
      current: UserProfileRecord | null,
    ) => Promise<LongTermMemoryUpdateResult<T>> | LongTermMemoryUpdateResult<T>,
  ): Promise<T>;
}

export type LongTermMemoryStoreDriver = 'file' | 'memory' | 'mysql' | 'postgres' | 'pgsql' | 'postgresql' | 'redis';

export interface LongTermMemoryStoreOptions {
  driver?: LongTermMemoryStoreDriver;
  path?: string;
  namespace?: string;
  prefix?: string;
  ttlMs?: number;
  client?: RedisLikeClient;
  /** 可选独立 Knex 连接（未提供时复用全局 DatabaseProvider.knex） */
  connection?: unknown;
  use?: LongTermMemoryStore | ((config: ConfigService) => LongTermMemoryStore | Promise<LongTermMemoryStore>);
}

export type LongTermExtractionMode = 'llm' | 'heuristic' | 'hybrid';

export interface LongTermMemoryOptions {
  /** 是否启用跨会话长期记忆（User Profile），默认 false */
  enabled?: boolean;
  /** 记忆提取模式：'hybrid'（默认，优先 LLM 失败降级启发式）、'llm'、'heuristic' */
  mode?: LongTermExtractionMode;
  /** 可选专用记忆提取模型名（对应 ai.llm.models key） */
  model?: string;
  /** 每次 Agent 运行检索注入的最大长期记忆条数，默认 5 */
  topK?: number;
  /** 每个用户最多保留的长期记忆条数，默认 50 */
  maxFactsPerUser?: number;
  /** 是否在 Agent 主运行完成后异步提取落盘，默认 true */
  asyncExtraction?: boolean;
  /** 是否自动注入到系统提示词中，默认 true */
  injectInSystemPrompt?: boolean;
  /** 长期记忆持久化存储配置 */
  store?: string | LongTermMemoryStoreOptions;
}

export interface ResolvedLongTermMemoryConfig {
  enabled: boolean;
  mode: LongTermExtractionMode;
  model?: string;
  topK: number;
  maxFactsPerUser: number;
  asyncExtraction: boolean;
  injectInSystemPrompt: boolean;
}

export interface LongTermMemoryConfigSummary {
  enabled: boolean;
  mode: LongTermExtractionMode;
  model?: string;
  topK: number;
  maxFactsPerUser: number;
  asyncExtraction: boolean;
  storeDriver: string;
}
