import {
  BadRequestException,
  ConflictException,
  Inject,
  Injectable,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { isIP } from 'node:net';
import type { Request } from 'express';
import { quotaUserSubject } from '../governance/quota.interface';
import type {
  AgentAccessOptions,
  QuotaLimits,
} from '../../config/bootstrap-options';
import { ConfigService } from '../../config/config.service';
import type {
  AccessPolicySnapshot,
  AccessPreviewResult,
  AccessSubjectType,
  AgentRunAccess,
  BusinessIdentity,
  ManagedApiKey,
  ManagedScopePolicy,
  ManagedUserBinding,
  PublicApiKey,
} from '../contracts';
import {
  hasAnyQuotaLimit,
  resolveQuotaConfig,
  sanitizeQuotaLimits,
} from '../governance/load-quota-config';
import { isValidRagFilter } from '../rag/internal/metadata-filter';
import type { RagFilter } from '../rag/rag.interface';
import {
  ACCESS_POLICY_STORE,
  type AccessPolicyStore,
  createEmptyAccessPolicySnapshot,
} from './access-policy.interface';
import {
  decryptSecret,
  encryptSecret,
  generateApiKeySecret,
  isEncryptedSecret,
  maskApiKeySecret,
  resolveAccessPolicyStoreDriver,
} from './access-policy-store';

const SAFE_ID_PATTERN = /^[a-zA-Z0-9_.:@-]{1,128}$/;
const SUBJECT_TYPES: readonly AccessSubjectType[] = ['user', 'role', 'department'];
const LAST_USED_THROTTLE_MS = 60_000;

export interface ResolvedApiKeyAuth {
  allowed: true;
  secret: string;
  source: 'static' | 'dynamic';
  access: AgentRunAccess;
}

export interface RejectedApiKeyAuth {
  allowed: false;
  reason: 'not_found' | 'disabled' | 'expired' | 'scope_disabled' | 'invalid_secret';
}

export interface ResolvedIdentityAuth {
  allowed: true;
  access: AgentRunAccess;
  matchedScopePolicy?: ManagedScopePolicy;
  matchedBindings: ManagedUserBinding[];
  sources: string[];
}

export interface RejectedIdentityAuth {
  allowed: false;
  reason: 'unmapped' | 'user_disabled' | 'scope_disabled' | 'binding_disabled';
  sources: string[];
}

export interface UpsertScopeInput {
  scope: string;
  displayName?: string;
  description?: string;
  enabled?: boolean;
  defaultAgents?: string[] | null;
  defaultSkills?: string[] | null;
  ragFilter?: RagFilter | null;
  quota?: QuotaLimits | null;
}

export interface CreateApiKeyInput {
  keyId: string;
  name?: string;
  description?: string;
  scope: string;
  secret?: string;
  enabled?: boolean;
  agents?: string[] | null;
  skills?: string[] | null;
  ragRead?: boolean;
  ingest?: boolean;
  approve?: boolean;
  admin?: boolean;
  ragFilter?: RagFilter | null;
  quota?: QuotaLimits | null;
  expiresAt?: string | null;
}

export interface UpdateApiKeyInput {
  name?: string | null;
  description?: string | null;
  scope?: string;
  enabled?: boolean;
  agents?: string[] | null;
  skills?: string[] | null;
  ragRead?: boolean;
  ingest?: boolean;
  approve?: boolean;
  admin?: boolean;
  ragFilter?: RagFilter | null;
  quota?: QuotaLimits | null;
  expiresAt?: string | null;
}

export interface CreateBindingInput {
  id?: string;
  subjectType: AccessSubjectType;
  subjectId: string;
  displayName?: string;
  description?: string;
  scope?: string | null;
  enabled?: boolean;
  agents?: string[] | null;
  skills?: string[] | null;
  ragRead?: boolean;
  ingest?: boolean;
  approve?: boolean;
  admin?: boolean;
  ragFilter?: RagFilter | null;
  quota?: QuotaLimits | null;
}

export interface UpdateBindingInput {
  displayName?: string | null;
  description?: string | null;
  scope?: string | null;
  enabled?: boolean;
  agents?: string[] | null;
  skills?: string[] | null;
  ragRead?: boolean;
  ingest?: boolean;
  approve?: boolean;
  admin?: boolean;
  ragFilter?: RagFilter | null;
  quota?: QuotaLimits | null;
}

function normalizeId(raw: unknown, field: string): string {
  if (typeof raw !== 'string' || !SAFE_ID_PATTERN.test(raw.trim())) {
    throw new BadRequestException(`Invalid ${field}: must match ${SAFE_ID_PATTERN.source}`);
  }
  return raw.trim();
}

function normalizeOptionalText(raw: unknown, maxLen: number, field: string): string | undefined {
  if (raw === undefined || raw === null || raw === '') {
    return undefined;
  }
  if (typeof raw !== 'string') {
    throw new BadRequestException(`Invalid ${field}`);
  }
  const trimmed = raw.trim();
  if (trimmed.length > maxLen) {
    throw new BadRequestException(`${field} exceeds max length ${maxLen}`);
  }
  return trimmed || undefined;
}

function normalizeStringList(raw: unknown, field: string): string[] | undefined {
  if (raw === undefined || raw === null) {
    return undefined;
  }
  if (!Array.isArray(raw)) {
    throw new BadRequestException(`${field} must be an array of strings`);
  }
  const clean = [...new Set(
    raw
      .map(item => (typeof item === 'string' ? item.trim() : ''))
      .filter(Boolean),
  )];
  if (clean.length !== raw.length) {
    // Allow deduplication, reject non-string/empty entries explicitly
    for (const item of raw) {
      if (typeof item !== 'string' || !item.trim()) {
        throw new BadRequestException(`${field} contains empty or non-string entry`);
      }
    }
  }
  return clean;
}

function normalizeRagFilter(raw: unknown): RagFilter | undefined {
  if (raw === undefined || raw === null) {
    return undefined;
  }
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw new BadRequestException('Invalid ragFilter');
  }
  if (Object.keys(raw as Record<string, unknown>).length === 0) {
    return undefined;
  }
  if (!isValidRagFilter(raw)) {
    throw new BadRequestException('Invalid ragFilter schema');
  }
  return raw as RagFilter;
}

function normalizeQuota(raw: unknown): QuotaLimits | undefined {
  if (raw === undefined || raw === null) {
    return undefined;
  }
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw new BadRequestException('Invalid quota');
  }
  const clean = sanitizeQuotaLimits(raw as QuotaLimits);
  return hasAnyQuotaLimit(clean) ? clean : undefined;
}

function normalizeExpiresAt(raw: unknown): string | undefined {
  if (raw === undefined || raw === null || raw === '') {
    return undefined;
  }
  if (typeof raw !== 'string') {
    throw new BadRequestException('Invalid expiresAt');
  }
  const parsed = Date.parse(raw);
  if (!Number.isFinite(parsed)) {
    throw new BadRequestException('Invalid expiresAt ISO timestamp');
  }
  return new Date(parsed).toISOString();
}

function mergeQuotaOverride(base?: QuotaLimits, override?: QuotaLimits): QuotaLimits | undefined {
  const merged = sanitizeQuotaLimits({ ...(base ?? {}), ...(override ?? {}) });
  return hasAnyQuotaLimit(merged) ? merged : undefined;
}

function mergeQuotaMax(a?: QuotaLimits, b?: QuotaLimits): QuotaLimits | undefined {
  if (!a && !b) return undefined;
  const pickMax = (x?: number, y?: number) => {
    if (x === undefined) return y;
    if (y === undefined) return x;
    return Math.max(x, y);
  };
  const merged = sanitizeQuotaLimits({
    qps: pickMax(a?.qps, b?.qps),
    rpm: pickMax(a?.rpm, b?.rpm),
    dailyTokens: pickMax(a?.dailyTokens, b?.dailyTokens),
    dailyCost: pickMax(a?.dailyCost, b?.dailyCost),
  });
  return hasAnyQuotaLimit(merged) ? merged : undefined;
}

/**
 * 合并多层 RAG ACL 过滤条件：越靠后的约束（如租户强制策略）优先级越高，确保下层不能放宽租户级隔离字段。
 */
function mergeRagFilters(...filters: Array<RagFilter | undefined>): RagFilter | undefined {
  const merged: RagFilter = {};
  for (const filter of filters) {
    if (!filter || typeof filter !== 'object') continue;
    if (filter.docIds !== undefined) merged.docIds = [...filter.docIds];
    if (filter.docIdPrefix !== undefined) merged.docIdPrefix = filter.docIdPrefix;
    if (filter.scope !== undefined) merged.scope = filter.scope;
    if (filter.tenant !== undefined) merged.tenant = filter.tenant;
    if (filter.department !== undefined) {
      merged.department = Array.isArray(filter.department) ? [...filter.department] : filter.department;
    }
    if (filter.tags !== undefined) merged.tags = [...filter.tags];
    if (filter.effectiveAt !== undefined) merged.effectiveAt = filter.effectiveAt;
    if (filter.metadata !== undefined) {
      merged.metadata = {
        ...(merged.metadata ?? {}),
        ...filter.metadata,
      };
    }
  }
  return Object.keys(merged).length > 0 ? merged : undefined;
}

function unionOptionalLists(lists: Array<readonly string[] | undefined>): string[] | undefined {
  if (lists.length === 0) return undefined;
  // 若同级角色中存在未限定白名单（undefined），保留不限定；否则取并集
  const concrete = lists.filter((l): l is readonly string[] => Array.isArray(l));
  if (concrete.length !== lists.length) {
    return undefined;
  }
  return [...new Set(concrete.flat())];
}

function intersectOptionalLists(
  base?: readonly string[],
  restriction?: readonly string[],
): string[] | undefined {
  if (!base && !restriction) return undefined;
  if (!base) return restriction ? [...restriction] : undefined;
  if (!restriction) return [...base];
  const allowed = new Set(restriction);
  return base.filter(item => allowed.has(item));
}

/**
 * 双模式多用户 / 多租户访问控制服务 (AccessControlService)
 *
 * 【统一承载两大模式 + 租户策略】
 * - 租户策略（ManagedScopePolicy）：集中控制 scope 启停、租户配额、默认白名单与强制 RAG ACL；
 * - 模式 A（API Key / 租户级）：兼容静态 ai.access.keys 与动态持久化 Key，支持 AES-256-GCM 加密落盘、轮换与脱敏；
 * - 模式 B（业务账号 / 角色 / 部门绑定）：支持 ai.access.resolveIdentity 与既有 ai.access.authorize 叠加，按 department → role → user 合并权限与配额。
 */
@Injectable()
export class AccessControlService {
  private readonly lastUsedTouch = new Map<string, number>();

  constructor(
    private readonly config: ConfigService,
    @Optional() @Inject(ACCESS_POLICY_STORE) private readonly store?: AccessPolicyStore,
  ) {}

  getAccessConfig(): AgentAccessOptions | undefined {
    return this.config.get<AgentAccessOptions>('ai.access');
  }

  isManagementEnabled(): boolean {
    const access = this.getAccessConfig();
    return access?.management?.enabled !== false;
  }

  getEncryptionKey(): string | undefined {
    const configured = this.getAccessConfig()?.encryptionKey;
    if (typeof configured === 'string' && configured.trim()) {
      return configured.trim();
    }
    const envKey = process.env.FLICO_ACCESS_ENCRYPTION_KEY;
    return typeof envKey === 'string' && envKey.trim() ? envKey.trim() : undefined;
  }

  async loadSnapshot(): Promise<AccessPolicySnapshot> {
    if (!this.store) {
      return createEmptyAccessPolicySnapshot();
    }
    return this.store.load();
  }

  private requireStore(): AccessPolicyStore {
    if (!this.store) {
      throw new BadRequestException('Dynamic access policy store is unavailable');
    }
    return this.store;
  }

  /**
   * 检查是否允许本地开发零配置引导模式访问管理端点：
   * 仅当未配置任何静态鉴权源（keys/authorize/resolveIdentity）且动态存储中尚无 admin 密钥/绑定、
   * 且 allowLocalAdmin 未显式置 false 时放行。
   */
  async isLocalAdminBypassAllowed(request?: Request): Promise<boolean> {
    // Trust the direct socket only. A proxy must not turn a remote caller into a local bootstrap admin.
    if (this.config.isLocal?.() !== true || process.env.NODE_ENV === 'production') return false;
    if (request?.headers?.forwarded || request?.headers?.['x-forwarded-for']) return false;
    const address = request?.socket?.remoteAddress?.replace(/^::ffff:/i, '');
    if (address !== '::1' && !(address && isIP(address) === 4 && address.startsWith('127.'))) return false;
    const access = this.getAccessConfig();
    if (access?.management?.allowLocalAdmin === false) {
      return false;
    }
    const hasStaticKeys = Boolean(access?.keys && Object.keys(access.keys).length > 0);
    if (hasStaticKeys || access?.authorize || access?.resolveIdentity) {
      return false;
    }
    const snapshot = await this.loadSnapshot();
    const hasDynamicAdminKey = Object.values(snapshot.keys).some(k => k.enabled && k.admin === true);
    const hasDynamicAdminBinding = Object.values(snapshot.bindings).some(b => b.enabled && b.admin === true);
    return !hasDynamicAdminKey && !hasDynamicAdminBinding;
  }

  /**
   * 是否存在任意已启用的动态 API Key（供 ApiSignGuard 判断是否强制要求鉴权）
   */
  async hasActiveDynamicKeys(): Promise<boolean> {
    const snapshot = await this.loadSnapshot();
    return Object.values(snapshot.keys).some(k => k.enabled !== false);
  }

  /**
   * 脱敏配置摘要（供 GET /api/ai/agent/config 返回）
   */
  async getPublicConfigSummary() {
    const access = this.getAccessConfig();
    const snapshot = await this.loadSnapshot();
    return {
      managementEnabled: this.isManagementEnabled(),
      storeDriver: resolveAccessPolicyStoreDriver(this.config),
      hasStaticKeys: Boolean(access?.keys && Object.keys(access.keys).length > 0),
      hasAuthorize: typeof access?.authorize === 'function',
      hasResolveIdentity: typeof access?.resolveIdentity === 'function',
      encryptionEnabled: Boolean(this.getEncryptionKey()),
      dynamicCounts: {
        scopes: Object.keys(snapshot.scopes).length,
        keys: Object.keys(snapshot.keys).length,
        bindings: Object.keys(snapshot.bindings).length,
      },
    };
  }

  /**
   * 供 QuotaService 实时读取动态租户配额覆盖
   */
  async getDynamicScopeQuota(scope?: string): Promise<QuotaLimits | undefined> {
    if (!scope) return undefined;
    const snapshot = await this.loadSnapshot();
    const policy = snapshot.scopes[scope];
    if (!policy || policy.enabled === false) return undefined;
    return policy.quota;
  }

  /**
   * 供 QuotaService 判断是否存在任意动态配额规则
   */
  async hasAnyDynamicQuota(): Promise<boolean> {
    const snapshot = await this.loadSnapshot();
    if (Object.values(snapshot.scopes).some(s => s.enabled !== false && hasAnyQuotaLimit(s.quota))) {
      return true;
    }
    if (Object.values(snapshot.keys).some(k => k.enabled !== false && hasAnyQuotaLimit(k.quota))) {
      return true;
    }
    if (Object.values(snapshot.bindings).some(b => b.enabled !== false && hasAnyQuotaLimit(b.quota))) {
      return true;
    }
    return false;
  }

  // ===========================================================================
  // 运行时鉴权解析（模式 A API Key & 模式 B 业务身份）
  // ===========================================================================

  /**
   * 模式 A：根据 keyId 查找静态或动态 API Key，并合并对应租户策略
   */
  async resolveApiKeyForAuth(keyId: string): Promise<ResolvedApiKeyAuth | RejectedApiKeyAuth> {
    const snapshot = await this.loadSnapshot();
    const dynamicKey = snapshot.keys[keyId];

    if (dynamicKey) {
      if (dynamicKey.enabled === false) {
        return { allowed: false, reason: 'disabled' };
      }
      if (dynamicKey.expiresAt && Date.parse(dynamicKey.expiresAt) <= Date.now()) {
        return { allowed: false, reason: 'expired' };
      }
      const scopePolicy = snapshot.scopes[dynamicKey.scope];
      if (scopePolicy && scopePolicy.enabled === false) {
        return { allowed: false, reason: 'scope_disabled' };
      }
      let secret: string;
      try {
        secret = decryptSecret(dynamicKey.secret, this.getEncryptionKey());
      } catch {
        return { allowed: false, reason: 'invalid_secret' };
      }
      if (!secret.trim()) {
        return { allowed: false, reason: 'invalid_secret' };
      }
      const agents = dynamicKey.agents !== undefined
        ? [...dynamicKey.agents]
        : (scopePolicy?.defaultAgents ? [...scopePolicy.defaultAgents] : undefined);
      const skills = dynamicKey.skills !== undefined
        ? [...dynamicKey.skills]
        : (scopePolicy?.defaultSkills ? [...scopePolicy.defaultSkills] : undefined);
      const ragFilter = mergeRagFilters(dynamicKey.ragFilter, scopePolicy?.ragFilter);

      return {
        allowed: true,
        secret,
        source: 'dynamic',
        access: {
          scope: dynamicKey.scope,
          keyId: dynamicKey.keyId,
          ...(agents !== undefined ? { agents } : {}),
          ...(skills !== undefined ? { skills } : {}),
          ...(dynamicKey.ragRead === true ? { ragRead: true } : {}),
          ...(dynamicKey.ingest === true ? { ingest: true } : {}),
          ...(dynamicKey.approve === true ? { approve: true } : {}),
          ...(dynamicKey.admin === true ? { admin: true } : {}),
          ...(ragFilter ? { ragFilter } : {}),
          ...(dynamicKey.quota ? { quota: dynamicKey.quota } : {}),
        },
      };
    }

    const staticKeys = this.getAccessConfig()?.keys;
    if (staticKeys && Object.hasOwn(staticKeys, keyId)) {
      const staticKey = staticKeys[keyId];
      if (typeof staticKey?.secret !== 'string' || !staticKey.secret.trim()) {
        return { allowed: false, reason: 'invalid_secret' };
      }
      const scope = staticKey.scope || keyId;
      const scopePolicy = snapshot.scopes[scope];
      if (scopePolicy && scopePolicy.enabled === false) {
        return { allowed: false, reason: 'scope_disabled' };
      }
      const agents = staticKey.agents !== undefined
        ? [...staticKey.agents]
        : (scopePolicy?.defaultAgents ? [...scopePolicy.defaultAgents] : undefined);
      const skills = staticKey.skills !== undefined
        ? [...staticKey.skills]
        : (scopePolicy?.defaultSkills ? [...scopePolicy.defaultSkills] : undefined);
      const ragFilter = mergeRagFilters(staticKey.ragFilter, scopePolicy?.ragFilter);

      return {
        allowed: true,
        secret: staticKey.secret,
        source: 'static',
        access: {
          scope,
          keyId,
          ...(staticKey.userId ? { userId: staticKey.userId } : {}),
          ...(agents !== undefined ? { agents } : {}),
          ...(skills !== undefined ? { skills } : {}),
          ...(staticKey.ragRead === true ? { ragRead: true } : {}),
          ...(staticKey.ingest === true ? { ingest: true } : {}),
          ...(staticKey.approve === true ? { approve: true } : {}),
          ...(staticKey.admin === true ? { admin: true } : {}),
          ...(ragFilter ? { ragFilter } : {}),
          ...(staticKey.quota ? { quota: staticKey.quota } : {}),
        },
      };
    }

    return { allowed: false, reason: 'not_found' };
  }

  /**
   * 节流更新动态 API Key 的 lastUsedAt，避免高频请求写盘抖动
   */
  touchDynamicKeyUsage(keyId: string): void {
    if (!this.store) return;
    const now = Date.now();
    const prev = this.lastUsedTouch.get(keyId) ?? 0;
    if (now - prev < LAST_USED_THROTTLE_MS) {
      return;
    }
    this.lastUsedTouch.set(keyId, now);
    const iso = new Date(now).toISOString();
    void this.store.update((snapshot) => {
      if (snapshot.keys[keyId]) {
        snapshot.keys[keyId].lastUsedAt = iso;
      }
    }).catch(() => undefined);
  }

  /**
   * 模式 B：将业务身份（resolveIdentity 返回）或传统 authorize 结果与动态绑定表 + 租户策略合并
   *
   * 合并顺序：baseAccess / scopePolicy → department → role（多角色取并集/高配额）→ user（最细粒度覆盖）
   */
  async resolveBusinessIdentityAccess(
    identity: BusinessIdentity,
    baseAccess?: AgentRunAccess,
  ): Promise<ResolvedIdentityAuth | RejectedIdentityAuth> {
    const snapshot = await this.loadSnapshot();
    const sources: string[] = [];
    if (baseAccess) sources.push('authorize');

    const userId = normalizeOptionalText(identity.userId ?? baseAccess?.userId, 128, 'userId');
    const username = normalizeOptionalText(identity.username, 128, 'username');
    const department = normalizeOptionalText(identity.department ?? baseAccess?.department, 128, 'department');
    const roles = [...new Set([
      ...(Array.isArray(identity.roles) ? identity.roles : []),
      ...(Array.isArray(baseAccess?.roles) ? baseAccess.roles : []),
    ].map(r => (typeof r === 'string' ? r.trim() : '')).filter(Boolean))];

    const allBindings = Object.values(snapshot.bindings);

    // 1. 匹配部门、角色、用户绑定
    const deptMatches = department
      ? allBindings.filter(b => b.subjectType === 'department' && b.subjectId === department)
      : [];
    const roleMatches = roles.length > 0
      ? allBindings
        .filter(b => b.subjectType === 'role' && roles.includes(b.subjectId))
        .sort((a, b) => a.id.localeCompare(b.id))
      : [];
    const userMatches = allBindings
      .filter(b => b.subjectType === 'user' && (
        (userId && b.subjectId === userId)
        || (username && b.subjectId === username)
      ))
      .sort((a, b) => a.id.localeCompare(b.id));

    // 显式禁用的用户绑定直接拒绝
    if (userMatches.some(b => b.enabled === false)) {
      sources.push('binding:user(disabled)');
      return { allowed: false, reason: 'user_disabled', sources };
    }

    const activeDept = deptMatches.filter(b => b.enabled !== false);
    const activeRoles = roleMatches.filter(b => b.enabled !== false);
    const activeUsers = userMatches.filter(b => b.enabled !== false);

    // 若命中了部门/角色绑定但全部被禁用，且无用户级覆盖与 baseAccess
    if (
      !baseAccess
      && activeUsers.length === 0
      && activeRoles.length === 0
      && activeDept.length === 0
      && (deptMatches.length > 0 || roleMatches.length > 0)
    ) {
      sources.push('binding:disabled');
      return { allowed: false, reason: 'binding_disabled', sources };
    }

    const matchedBindings = [...activeDept, ...activeRoles, ...activeUsers];
    for (const b of matchedBindings) {
      sources.push(`binding:${b.subjectType}:${b.subjectId}`);
    }

    // 2. 计算归属 scope（优先级：user > role > department > identity.scope > baseAccess.scope）
    const pickScope = (list: ManagedUserBinding[]) => list.find(b => b.scope)?.scope;
    const scope = pickScope(activeUsers)
      ?? pickScope(activeRoles)
      ?? pickScope(activeDept)
      ?? normalizeOptionalText(identity.scope, 128, 'scope')
      ?? baseAccess?.scope;

    if (!scope) {
      return { allowed: false, reason: 'unmapped', sources };
    }

    // 3. 校验租户（Scope）策略
    const scopePolicy = snapshot.scopes[scope];
    if (scopePolicy) {
      sources.push(`scope:${scope}`);
      if (scopePolicy.enabled === false) {
        return { allowed: false, reason: 'scope_disabled', sources };
      }
    }

    // 4. 分层合并 agents / skills / 权限位 / ragFilter / quota
    let agents: string[] | undefined = baseAccess?.agents
      ? [...baseAccess.agents]
      : (scopePolicy?.defaultAgents ? [...scopePolicy.defaultAgents] : undefined);
    let skills: string[] | undefined = baseAccess?.skills
      ? [...baseAccess.skills]
      : (scopePolicy?.defaultSkills ? [...scopePolicy.defaultSkills] : undefined);

    let ragRead = Boolean(baseAccess?.ragRead);
    let ingest = Boolean(baseAccess?.ingest);
    let approve = Boolean(baseAccess?.approve);
    let admin = Boolean(baseAccess?.admin || identity.admin);
    let quota: QuotaLimits | undefined = baseAccess?.quota;
    let ragFilter: RagFilter | undefined = baseAccess?.ragFilter;

    // 4.1 部门层
    if (activeDept.length > 0) {
      const dept = activeDept[0];
      if (dept.agents !== undefined) agents = [...dept.agents];
      if (dept.skills !== undefined) skills = [...dept.skills];
      if (dept.ragRead !== undefined) ragRead = dept.ragRead;
      if (dept.ingest !== undefined) ingest = dept.ingest;
      if (dept.approve !== undefined) approve = dept.approve;
      if (dept.admin !== undefined) admin = dept.admin;
      quota = mergeQuotaOverride(quota, dept.quota);
      ragFilter = mergeRagFilters(ragFilter, dept.ragFilter);
    }

    // 4.2 角色层（多角色：白名单取并集，权限位取 OR，配额取较大值）
    if (activeRoles.length > 0) {
      const roleAgentsList = activeRoles.filter(r => r.agents !== undefined).map(r => r.agents);
      if (roleAgentsList.length > 0) {
        agents = unionOptionalLists(roleAgentsList);
      }
      const roleSkillsList = activeRoles.filter(r => r.skills !== undefined).map(r => r.skills);
      if (roleSkillsList.length > 0) {
        skills = unionOptionalLists(roleSkillsList);
      }
      if (activeRoles.some(r => r.ragRead === true)) ragRead = true;
      if (activeRoles.some(r => r.ingest === true)) ingest = true;
      if (activeRoles.some(r => r.approve === true)) approve = true;
      if (activeRoles.some(r => r.admin === true)) admin = true;

      let roleQuota: QuotaLimits | undefined;
      for (const r of activeRoles) {
        roleQuota = mergeQuotaMax(roleQuota, r.quota);
        ragFilter = mergeRagFilters(ragFilter, r.ragFilter);
      }
      quota = mergeQuotaOverride(quota, roleQuota);
    }

    // 4.3 用户层（最细粒度精确覆盖）
    if (activeUsers.length > 0) {
      const userBinding = activeUsers[0];
      if (userBinding.agents !== undefined) agents = [...userBinding.agents];
      if (userBinding.skills !== undefined) skills = [...userBinding.skills];
      if (userBinding.ragRead !== undefined) ragRead = userBinding.ragRead;
      if (userBinding.ingest !== undefined) ingest = userBinding.ingest;
      if (userBinding.approve !== undefined) approve = userBinding.approve;
      if (userBinding.admin !== undefined) admin = userBinding.admin;
      quota = mergeQuotaOverride(quota, userBinding.quota);
      ragFilter = mergeRagFilters(ragFilter, userBinding.ragFilter);
    }

    // 若租户策略设定了强制默认白名单而调用方未设更细规则，或强制 RAG ACL，则租户策略不可被放宽
    if (scopePolicy?.ragFilter) {
      ragFilter = mergeRagFilters(ragFilter, scopePolicy.ragFilter);
    }
    if (baseAccess?.agents && agents) {
      // 当业务 authorize 已限制了 agents 时，动态配置不得超出（或若动态配置显式授权则遵循动态配置？遵循动态配置覆盖）
      agents = [...agents];
    } else if (scopePolicy?.defaultAgents && !matchedBindings.some(b => b.agents !== undefined) && baseAccess?.agents) {
      agents = intersectOptionalLists(baseAccess.agents, scopePolicy.defaultAgents);
    }

    const effectiveUserId = userId ?? username;
    const access: AgentRunAccess = {
      scope,
      ...(baseAccess?.keyId ? { keyId: baseAccess.keyId } : {}),
      ...(effectiveUserId ? { userId: effectiveUserId } : {}),
      ...(roles.length > 0 ? { roles } : {}),
      ...(department ? { department } : {}),
      ...(agents !== undefined ? { agents } : {}),
      ...(skills !== undefined ? { skills } : {}),
      ...(ragRead ? { ragRead: true } : {}),
      ...(ingest ? { ingest: true } : {}),
      ...(approve ? { approve: true } : {}),
      ...(admin ? { admin: true } : {}),
      ...(ragFilter ? { ragFilter } : {}),
      ...(quota ? { quota } : {}),
    };

    return {
      allowed: true,
      access,
      matchedScopePolicy: scopePolicy,
      matchedBindings,
      sources,
    };
  }

  // ===========================================================================
  // 租户（Scope）策略 CRUD
  // ===========================================================================

  async listScopes(): Promise<ManagedScopePolicy[]> {
    const snapshot = await this.loadSnapshot();
    return Object.values(snapshot.scopes).sort((a, b) => a.scope.localeCompare(b.scope));
  }

  async upsertScope(input: UpsertScopeInput): Promise<ManagedScopePolicy> {
    const store = this.requireStore();
    const scope = normalizeId(input.scope, 'scope');
    const displayName = normalizeOptionalText(input.displayName, 128, 'displayName');
    const description = normalizeOptionalText(input.description, 512, 'description');
    const enabled = input.enabled === undefined ? true : Boolean(input.enabled);
    const defaultAgents = normalizeStringList(input.defaultAgents, 'defaultAgents');
    const defaultSkills = normalizeStringList(input.defaultSkills, 'defaultSkills');
    const ragFilter = normalizeRagFilter(input.ragFilter);
    const quota = normalizeQuota(input.quota);

    return store.update((snapshot) => {
      const now = new Date().toISOString();
      const existing = snapshot.scopes[scope];
      const record: ManagedScopePolicy = {
        scope,
        ...(displayName !== undefined ? { displayName } : {}),
        ...(description !== undefined ? { description } : {}),
        enabled,
        ...(defaultAgents !== undefined ? { defaultAgents } : {}),
        ...(defaultSkills !== undefined ? { defaultSkills } : {}),
        ...(ragFilter !== undefined ? { ragFilter } : {}),
        ...(quota !== undefined ? { quota } : {}),
        createdAt: existing?.createdAt ?? now,
        updatedAt: now,
      };
      snapshot.scopes[scope] = record;
      return record;
    });
  }

  async deleteScope(scope: string): Promise<{ scope: string; deleted: boolean }> {
    const store = this.requireStore();
    const cleanScope = normalizeId(scope, 'scope');
    const deleted = await store.update((snapshot) => {
      if (!snapshot.scopes[cleanScope]) {
        return false;
      }
      delete snapshot.scopes[cleanScope];
      return true;
    });
    if (!deleted) {
      throw new NotFoundException(`Scope policy "${cleanScope}" does not exist`);
    }
    return { scope: cleanScope, deleted: true };
  }

  // ===========================================================================
  // 模式 A：API Key CRUD 与密钥轮换
  // ===========================================================================

  private toPublicDynamicKey(record: ManagedApiKey): PublicApiKey {
    return {
      keyId: record.keyId,
      ...(record.name ? { name: record.name } : {}),
      ...(record.description ? { description: record.description } : {}),
      scope: record.scope,
      source: 'dynamic',
      secretPreview: record.secretPreview,
      encrypted: isEncryptedSecret(record.secret),
      enabled: record.enabled,
      ...(record.agents !== undefined ? { agents: [...record.agents] } : {}),
      ...(record.skills !== undefined ? { skills: [...record.skills] } : {}),
      ...(record.ragRead === true ? { ragRead: true } : {}),
      ...(record.ingest === true ? { ingest: true } : {}),
      ...(record.approve === true ? { approve: true } : {}),
      ...(record.admin === true ? { admin: true } : {}),
      ...(record.ragFilter ? { ragFilter: record.ragFilter } : {}),
      ...(record.quota ? { quota: record.quota } : {}),
      ...(record.expiresAt ? { expiresAt: record.expiresAt } : {}),
      ...(record.lastUsedAt ? { lastUsedAt: record.lastUsedAt } : {}),
      createdAt: record.createdAt,
      updatedAt: record.updatedAt,
    };
  }

  async listKeys(): Promise<PublicApiKey[]> {
    const snapshot = await this.loadSnapshot();
    const result: PublicApiKey[] = [];
    const staticKeys = this.getAccessConfig()?.keys ?? {};

    for (const [keyId, entry] of Object.entries(staticKeys)) {
      if (!entry || typeof entry !== 'object') continue;
      result.push({
        keyId,
        scope: entry.scope || keyId,
        source: 'static',
        secretPreview: typeof entry.secret === 'string' ? maskApiKeySecret(entry.secret) : '****',
        encrypted: false,
        enabled: true,
        ...(entry.agents !== undefined ? { agents: [...entry.agents] } : {}),
        ...(entry.skills !== undefined ? { skills: [...entry.skills] } : {}),
        ...(entry.ragRead === true ? { ragRead: true } : {}),
        ...(entry.ingest === true ? { ingest: true } : {}),
        ...(entry.approve === true ? { approve: true } : {}),
        ...(entry.admin === true ? { admin: true } : {}),
        ...(entry.ragFilter ? { ragFilter: entry.ragFilter } : {}),
        ...(entry.quota ? { quota: entry.quota } : {}),
      });
    }

    for (const record of Object.values(snapshot.keys)) {
      result.push(this.toPublicDynamicKey(record));
    }

    return result.sort((a, b) => a.keyId.localeCompare(b.keyId));
  }

  async createKey(input: CreateApiKeyInput): Promise<{ key: PublicApiKey; secret: string }> {
    const store = this.requireStore();
    const keyId = normalizeId(input.keyId, 'keyId');
    const scope = normalizeId(input.scope, 'scope');
    const staticKeys = this.getAccessConfig()?.keys;
    if (staticKeys && Object.hasOwn(staticKeys, keyId)) {
      throw new ConflictException(`API key "${keyId}" is already defined in static configuration`);
    }

    const name = normalizeOptionalText(input.name, 128, 'name');
    const description = normalizeOptionalText(input.description, 512, 'description');
    const enabled = input.enabled === undefined ? true : Boolean(input.enabled);
    const agents = normalizeStringList(input.agents, 'agents');
    const skills = normalizeStringList(input.skills, 'skills');
    const ragFilter = normalizeRagFilter(input.ragFilter);
    const quota = normalizeQuota(input.quota);
    const expiresAt = normalizeExpiresAt(input.expiresAt);

    let plainSecret: string;
    if (input.secret !== undefined && input.secret !== '') {
      if (typeof input.secret !== 'string' || input.secret.trim().length < 8 || input.secret.trim().length > 256) {
        throw new BadRequestException('secret must be a string of length 8..256');
      }
      plainSecret = input.secret.trim();
    } else {
      plainSecret = generateApiKeySecret();
    }

    const storedSecret = encryptSecret(plainSecret, this.getEncryptionKey());
    const secretPreview = maskApiKeySecret(plainSecret);

    const created = await store.update((snapshot) => {
      if (snapshot.keys[keyId]) {
        throw new ConflictException(`API key "${keyId}" already exists`);
      }
      const now = new Date().toISOString();
      const record: ManagedApiKey = {
        keyId,
        ...(name ? { name } : {}),
        ...(description ? { description } : {}),
        scope,
        secret: storedSecret,
        secretPreview,
        enabled,
        ...(agents !== undefined ? { agents } : {}),
        ...(skills !== undefined ? { skills } : {}),
        ...(input.ragRead === true ? { ragRead: true } : {}),
        ...(input.ingest === true ? { ingest: true } : {}),
        ...(input.approve === true ? { approve: true } : {}),
        ...(input.admin === true ? { admin: true } : {}),
        ...(ragFilter ? { ragFilter } : {}),
        ...(quota ? { quota } : {}),
        ...(expiresAt ? { expiresAt } : {}),
        createdAt: now,
        updatedAt: now,
      };
      snapshot.keys[keyId] = record;
      return record;
    });

    return {
      key: this.toPublicDynamicKey(created),
      secret: plainSecret,
    };
  }

  async updateKey(keyId: string, input: UpdateApiKeyInput): Promise<PublicApiKey> {
    const store = this.requireStore();
    const cleanKeyId = normalizeId(keyId, 'keyId');
    const staticKeys = this.getAccessConfig()?.keys;
    if (staticKeys && Object.hasOwn(staticKeys, cleanKeyId)) {
      throw new BadRequestException(`Static API key "${cleanKeyId}" is read-only`);
    }

    const updated = await store.update((snapshot) => {
      const existing = snapshot.keys[cleanKeyId];
      if (!existing) {
        throw new NotFoundException(`API key "${cleanKeyId}" does not exist`);
      }
      const next: ManagedApiKey = { ...existing, updatedAt: new Date().toISOString() };
      if (input.scope !== undefined) {
        next.scope = normalizeId(input.scope, 'scope');
      }
      if (input.name !== undefined) {
        const val = normalizeOptionalText(input.name, 128, 'name');
        if (val) next.name = val;
        else delete next.name;
      }
      if (input.description !== undefined) {
        const val = normalizeOptionalText(input.description, 512, 'description');
        if (val) next.description = val;
        else delete next.description;
      }
      if (input.enabled !== undefined) {
        next.enabled = Boolean(input.enabled);
      }
      if (input.agents !== undefined) {
        const val = normalizeStringList(input.agents, 'agents');
        if (val !== undefined) next.agents = val;
        else delete next.agents;
      }
      if (input.skills !== undefined) {
        const val = normalizeStringList(input.skills, 'skills');
        if (val !== undefined) next.skills = val;
        else delete next.skills;
      }
      if (input.ragRead !== undefined) {
        if (input.ragRead) next.ragRead = true;
        else delete next.ragRead;
      }
      if (input.ingest !== undefined) {
        if (input.ingest) next.ingest = true;
        else delete next.ingest;
      }
      if (input.approve !== undefined) {
        if (input.approve) next.approve = true;
        else delete next.approve;
      }
      if (input.admin !== undefined) {
        if (input.admin) next.admin = true;
        else delete next.admin;
      }
      if (input.ragFilter !== undefined) {
        const val = normalizeRagFilter(input.ragFilter);
        if (val) next.ragFilter = val;
        else delete next.ragFilter;
      }
      if (input.quota !== undefined) {
        const val = normalizeQuota(input.quota);
        if (val) next.quota = val;
        else delete next.quota;
      }
      if (input.expiresAt !== undefined) {
        const val = normalizeExpiresAt(input.expiresAt);
        if (val) next.expiresAt = val;
        else delete next.expiresAt;
      }
      snapshot.keys[cleanKeyId] = next;
      return next;
    });

    return this.toPublicDynamicKey(updated);
  }

  async rotateKeySecret(keyId: string, customSecret?: string): Promise<{ key: PublicApiKey; secret: string }> {
    const store = this.requireStore();
    const cleanKeyId = normalizeId(keyId, 'keyId');
    const staticKeys = this.getAccessConfig()?.keys;
    if (staticKeys && Object.hasOwn(staticKeys, cleanKeyId)) {
      throw new BadRequestException(`Static API key "${cleanKeyId}" cannot be rotated`);
    }

    let plainSecret: string;
    if (customSecret !== undefined && customSecret !== '') {
      if (typeof customSecret !== 'string' || customSecret.trim().length < 8 || customSecret.trim().length > 256) {
        throw new BadRequestException('secret must be a string of length 8..256');
      }
      plainSecret = customSecret.trim();
    } else {
      plainSecret = generateApiKeySecret();
    }

    const storedSecret = encryptSecret(plainSecret, this.getEncryptionKey());
    const secretPreview = maskApiKeySecret(plainSecret);

    const updated = await store.update((snapshot) => {
      const existing = snapshot.keys[cleanKeyId];
      if (!existing) {
        throw new NotFoundException(`API key "${cleanKeyId}" does not exist`);
      }
      existing.secret = storedSecret;
      existing.secretPreview = secretPreview;
      existing.updatedAt = new Date().toISOString();
      return existing;
    });

    return {
      key: this.toPublicDynamicKey(updated),
      secret: plainSecret,
    };
  }

  async deleteKey(keyId: string): Promise<{ keyId: string; deleted: boolean }> {
    const store = this.requireStore();
    const cleanKeyId = normalizeId(keyId, 'keyId');
    const staticKeys = this.getAccessConfig()?.keys;
    if (staticKeys && Object.hasOwn(staticKeys, cleanKeyId)) {
      throw new BadRequestException(`Static API key "${cleanKeyId}" is read-only`);
    }

    const deleted = await store.update((snapshot) => {
      if (!snapshot.keys[cleanKeyId]) {
        return false;
      }
      delete snapshot.keys[cleanKeyId];
      return true;
    });
    if (!deleted) {
      throw new NotFoundException(`API key "${cleanKeyId}" does not exist`);
    }
    return { keyId: cleanKeyId, deleted: true };
  }

  // ===========================================================================
  // 模式 B：业务账号 / 角色 / 部门绑定 CRUD
  // ===========================================================================

  async listBindings(filter?: { subjectType?: AccessSubjectType; scope?: string }): Promise<ManagedUserBinding[]> {
    const snapshot = await this.loadSnapshot();
    return Object.values(snapshot.bindings)
      .filter((item) => {
        if (filter?.subjectType && item.subjectType !== filter.subjectType) return false;
        if (filter?.scope && item.scope !== filter.scope) return false;
        return true;
      })
      .sort((a, b) => a.subjectType.localeCompare(b.subjectType) || a.subjectId.localeCompare(b.subjectId));
  }

  async createBinding(input: CreateBindingInput): Promise<ManagedUserBinding> {
    const store = this.requireStore();
    if (!SUBJECT_TYPES.includes(input.subjectType)) {
      throw new BadRequestException('subjectType must be one of "user", "role", "department"');
    }
    const subjectId = normalizeId(input.subjectId, 'subjectId');
    const id = input.id ? normalizeId(input.id, 'id') : `${input.subjectType}:${subjectId}`;
    const displayName = normalizeOptionalText(input.displayName, 128, 'displayName');
    const description = normalizeOptionalText(input.description, 512, 'description');
    const scope = input.scope !== undefined && input.scope !== null && input.scope !== ''
      ? normalizeId(input.scope, 'scope')
      : undefined;
    const enabled = input.enabled === undefined ? true : Boolean(input.enabled);
    const agents = normalizeStringList(input.agents, 'agents');
    const skills = normalizeStringList(input.skills, 'skills');
    const ragFilter = normalizeRagFilter(input.ragFilter);
    const quota = normalizeQuota(input.quota);

    return store.update((snapshot) => {
      if (snapshot.bindings[id]) {
        throw new ConflictException(`Binding "${id}" already exists`);
      }
      const duplicate = Object.values(snapshot.bindings).find(
        b => b.subjectType === input.subjectType && b.subjectId === subjectId,
      );
      if (duplicate) {
        throw new ConflictException(`Binding for ${input.subjectType}:${subjectId} already exists`);
      }
      const now = new Date().toISOString();
      const record: ManagedUserBinding = {
        id,
        subjectType: input.subjectType,
        subjectId,
        ...(displayName ? { displayName } : {}),
        ...(description ? { description } : {}),
        ...(scope ? { scope } : {}),
        enabled,
        ...(agents !== undefined ? { agents } : {}),
        ...(skills !== undefined ? { skills } : {}),
        ...(input.ragRead !== undefined ? { ragRead: Boolean(input.ragRead) } : {}),
        ...(input.ingest !== undefined ? { ingest: Boolean(input.ingest) } : {}),
        ...(input.approve !== undefined ? { approve: Boolean(input.approve) } : {}),
        ...(input.admin !== undefined ? { admin: Boolean(input.admin) } : {}),
        ...(ragFilter ? { ragFilter } : {}),
        ...(quota ? { quota } : {}),
        createdAt: now,
        updatedAt: now,
      };
      snapshot.bindings[id] = record;
      return record;
    });
  }

  async updateBinding(id: string, input: UpdateBindingInput): Promise<ManagedUserBinding> {
    const store = this.requireStore();
    const cleanId = normalizeId(id, 'id');
    return store.update((snapshot) => {
      const existing = snapshot.bindings[cleanId];
      if (!existing) {
        throw new NotFoundException(`Binding "${cleanId}" does not exist`);
      }
      const next: ManagedUserBinding = { ...existing, updatedAt: new Date().toISOString() };
      if (input.displayName !== undefined) {
        const val = normalizeOptionalText(input.displayName, 128, 'displayName');
        if (val) next.displayName = val;
        else delete next.displayName;
      }
      if (input.description !== undefined) {
        const val = normalizeOptionalText(input.description, 512, 'description');
        if (val) next.description = val;
        else delete next.description;
      }
      if (input.scope !== undefined) {
        if (input.scope === null || input.scope === '') {
          delete next.scope;
        } else {
          next.scope = normalizeId(input.scope, 'scope');
        }
      }
      if (input.enabled !== undefined) {
        next.enabled = Boolean(input.enabled);
      }
      if (input.agents !== undefined) {
        const val = normalizeStringList(input.agents, 'agents');
        if (val !== undefined) next.agents = val;
        else delete next.agents;
      }
      if (input.skills !== undefined) {
        const val = normalizeStringList(input.skills, 'skills');
        if (val !== undefined) next.skills = val;
        else delete next.skills;
      }
      if (input.ragRead !== undefined) next.ragRead = Boolean(input.ragRead);
      if (input.ingest !== undefined) next.ingest = Boolean(input.ingest);
      if (input.approve !== undefined) next.approve = Boolean(input.approve);
      if (input.admin !== undefined) next.admin = Boolean(input.admin);
      if (input.ragFilter !== undefined) {
        const val = normalizeRagFilter(input.ragFilter);
        if (val) next.ragFilter = val;
        else delete next.ragFilter;
      }
      if (input.quota !== undefined) {
        const val = normalizeQuota(input.quota);
        if (val) next.quota = val;
        else delete next.quota;
      }
      snapshot.bindings[cleanId] = next;
      return next;
    });
  }

  async deleteBinding(id: string): Promise<{ id: string; deleted: boolean }> {
    const store = this.requireStore();
    const cleanId = normalizeId(id, 'id');
    const deleted = await store.update((snapshot) => {
      if (!snapshot.bindings[cleanId]) {
        return false;
      }
      delete snapshot.bindings[cleanId];
      return true;
    });
    if (!deleted) {
      throw new NotFoundException(`Binding "${cleanId}" does not exist`);
    }
    return { id: cleanId, deleted: true };
  }

  // ===========================================================================
  // 权限与配额模拟器（Effective Access Preview）
  // ===========================================================================

  async previewEffectiveAccess(input: {
    mode: 'key' | 'user';
    keyId?: string;
    identity?: BusinessIdentity;
  }): Promise<AccessPreviewResult> {
    const quotaCfg = resolveQuotaConfig(this.config);
    const snapshot = await this.loadSnapshot();

    if (input.mode === 'key') {
      const keyId = normalizeId(input.keyId, 'keyId');
      const resolved = await this.resolveApiKeyForAuth(keyId);
      if (!resolved.allowed) {
        return {
          allowed: false,
          reason: resolved.reason,
          mode: 'key',
          sources: [`key:${keyId}(${resolved.reason})`],
        };
      }
      const scope = resolved.access.scope;
      const scopePolicy = scope ? snapshot.scopes[scope] : undefined;
      const sources = [`key:${keyId}(${resolved.source})`];
      if (scopePolicy) sources.push(`scope:${scope}`);

      const scopeQuota = mergeQuotaOverride(
        scope ? quotaCfg.scopes[scope] : undefined,
        scopePolicy?.quota,
      );
      const effectiveQuota = mergeQuotaOverride(
        mergeQuotaOverride(quotaCfg.default, scopeQuota),
        mergeQuotaOverride(quotaCfg.keys[keyId], resolved.access.quota),
      );
      const hasKeyQuota = Boolean(quotaCfg.keys[keyId] || hasAnyQuotaLimit(resolved.access.quota));
      const quotaSubject = hasKeyQuota ? `key:${keyId}` : (scope ? `scope:${scope}` : `key:${keyId}`);

      return {
        allowed: true,
        mode: 'key',
        access: resolved.access,
        ...(effectiveQuota ? { effectiveQuota } : {}),
        quotaSubject,
        ...(scopePolicy ? { matchedScopePolicy: scopePolicy } : {}),
        sources,
      };
    }

    if (input.mode === 'user') {
      const identity = input.identity && typeof input.identity === 'object' ? input.identity : {};
      const resolved = await this.resolveBusinessIdentityAccess(identity);
      if (!resolved.allowed) {
        return {
          allowed: false,
          reason: resolved.reason,
          mode: 'user',
          sources: resolved.sources,
        };
      }
      const scope = resolved.access.scope;
      const scopeQuota = mergeQuotaOverride(
        scope ? quotaCfg.scopes[scope] : undefined,
        resolved.matchedScopePolicy?.quota,
      );
      const effectiveQuota = mergeQuotaOverride(
        mergeQuotaOverride(quotaCfg.default, scopeQuota),
        resolved.access.quota,
      );
      const hasUserQuota = Boolean(hasAnyQuotaLimit(resolved.access.quota) && resolved.access.userId);
      const quotaSubject = hasUserQuota
        ? quotaUserSubject(scope, resolved.access.userId!)
        : (scope ? `scope:${scope}` : (resolved.access.userId ? quotaUserSubject(scope, resolved.access.userId) : 'global'));

      return {
        allowed: true,
        mode: 'user',
        access: resolved.access,
        ...(effectiveQuota ? { effectiveQuota } : {}),
        quotaSubject,
        ...(resolved.matchedScopePolicy ? { matchedScopePolicy: resolved.matchedScopePolicy } : {}),
        matchedBindings: resolved.matchedBindings,
        sources: resolved.sources,
      };
    }

    throw new BadRequestException('mode must be "key" or "user"');
  }

  /**
   * 保留生成唯一 ID 辅助导出以供扩展使用
   */
  generateBindingId(): string {
    return randomUUID();
  }
}
