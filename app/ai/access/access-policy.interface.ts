import type {
  AccessPolicySnapshot,
  BusinessIdentity,
  ManagedApiKey,
  ManagedScopePolicy,
  ManagedUserBinding,
} from '../contracts';

export const ACCESS_POLICY_STORE = Symbol('ACCESS_POLICY_STORE');

/**
 * 动态访问策略持久化契约 (AccessPolicyStore)
 *
 * 统一承载租户策略（scopes）、模式 A API Key（keys）与模式 B 业务账号/角色/部门绑定（bindings）。
 * 写操作通过 update 原子变换，保证多并发更新不丢失。
 */
export interface AccessPolicyStore {
  /** 读取完整动态策略快照 */
  load(): Promise<AccessPolicySnapshot>;
  /** 保存完整动态策略快照 */
  save(snapshot: AccessPolicySnapshot): Promise<void>;
  /** 原子读取-修改-保存；CAS 存储可能重试 mutator，回调不得产生外部副作用。 */
  update<T>(mutator: (snapshot: AccessPolicySnapshot) => T | Promise<T>): Promise<T>;
}

export function createEmptyAccessPolicySnapshot(): AccessPolicySnapshot {
  return {
    version: 1,
    updatedAt: new Date().toISOString(),
    scopes: {},
    keys: {},
    bindings: {},
  };
}

export type StoredScopePolicy = ManagedScopePolicy;
export type StoredApiKey = ManagedApiKey;
export type StoredUserBinding = ManagedUserBinding;
export type StoredBusinessIdentity = BusinessIdentity;
