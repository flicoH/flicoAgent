import type { IndexedChunk } from '../../store/store.interface';
import type { RagFilter, RagFilterCondition, RagFilterScalar } from '../rag.interface';
import type { ResolvedRagAclOptions } from './load-rag-config';

const FORBIDDEN_FILTER_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const ALLOWED_TOP_LEVEL_KEYS = new Set([
  'docIds',
  'docIdPrefix',
  'scope',
  'tenant',
  'department',
  'tags',
  'effectiveAt',
  'metadata',
]);
const ALLOWED_CONDITION_KEYS = new Set(['eq', 'in', 'containsAll', 'gte', 'lte', 'gt', 'lt']);
const SAFE_META_KEY_PATTERN = /^[a-zA-Z_][a-zA-Z0-9_.-]{0,63}$/;
const MAX_LIST_ITEMS = 200;
const MAX_METADATA_FIELDS = 32;

export const ACL_DENY_ALL = Symbol('RAG_ACL_DENY_ALL');

export type EffectiveAclResult = RagFilter | typeof ACL_DENY_ALL | null;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isScalar(value: unknown): value is RagFilterScalar {
  return (typeof value === 'string' && value.length <= 512)
    || (typeof value === 'number' && Number.isFinite(value))
    || typeof value === 'boolean';
}

function isComparableValue(value: unknown): value is number | string {
  if (typeof value === 'number') return Number.isFinite(value);
  if (typeof value === 'string' && value.trim().length > 0 && value.length <= 128) {
    return Number.isFinite(toComparableNumber(value));
  }
  return false;
}

export function toComparableNumber(value: unknown): number {
  if (typeof value === 'number') {
    return Number.isFinite(value) ? value : Number.NaN;
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed) return Number.NaN;
    if (/^-?(?:0|[1-9]\d*)(?:\.\d+)?$/.test(trimmed)) {
      const numeric = Number(trimmed);
      if (Number.isFinite(numeric)) return numeric;
    }
    const parsedDate = Date.parse(trimmed);
    return Number.isFinite(parsedDate) ? parsedDate : Number.NaN;
  }
  return Number.NaN;
}

/**
 * 严格校验并规范化外部或配置传入的 RagFilter。
 * 拒绝原型污染键、非法字段名、超长列表和未知操作符。
 */
export function validateRagFilter(raw: unknown): RagFilter {
  if (!isPlainObject(raw)) {
    throw new Error('Invalid filter: must be a plain object');
  }
  const result: RagFilter = {};

  for (const key of Object.keys(raw)) {
    if (FORBIDDEN_FILTER_KEYS.has(key) || !ALLOWED_TOP_LEVEL_KEYS.has(key)) {
      throw new Error(`Invalid filter field "${key}"`);
    }
    const value = raw[key];
    if (value === undefined) continue;

    switch (key) {
      case 'docIds': {
        if (!Array.isArray(value) || value.length === 0 || value.length > MAX_LIST_ITEMS
          || value.some(item => typeof item !== 'string' || !item.trim() || item.length > 1024)) {
          throw new Error('Invalid filter.docIds');
        }
        result.docIds = [...new Set(value.map(item => item.trim()))];
        break;
      }
      case 'docIdPrefix': {
        if (typeof value !== 'string' || !value.trim() || value.length > 1024) {
          throw new Error('Invalid filter.docIdPrefix');
        }
        result.docIdPrefix = value.trim();
        break;
      }
      case 'scope': {
        if (typeof value !== 'string' || !value.trim() || value.length > 256) {
          throw new Error('Invalid filter.scope');
        }
        result.scope = value.trim();
        break;
      }
      case 'tenant': {
        if (typeof value !== 'string' || !value.trim() || value.length > 256) {
          throw new Error('Invalid filter.tenant');
        }
        result.tenant = value.trim();
        break;
      }
      case 'department': {
        if (typeof value === 'string') {
          if (!value.trim() || value.length > 256) throw new Error('Invalid filter.department');
          result.department = value.trim();
        } else if (Array.isArray(value) && value.length > 0 && value.length <= MAX_LIST_ITEMS
          && value.every(item => typeof item === 'string' && item.trim() && item.length <= 256)) {
          result.department = [...new Set(value.map(item => item.trim()))];
        } else {
          throw new Error('Invalid filter.department');
        }
        break;
      }
      case 'tags': {
        if (!Array.isArray(value) || value.length === 0 || value.length > MAX_LIST_ITEMS
          || value.some(item => typeof item !== 'string' || !item.trim() || item.length > 256)) {
          throw new Error('Invalid filter.tags');
        }
        result.tags = [...new Set(value.map(item => item.trim()))];
        break;
      }
      case 'effectiveAt': {
        if (!isComparableValue(value)) {
          throw new Error('Invalid filter.effectiveAt');
        }
        result.effectiveAt = typeof value === 'string' ? value.trim() : value;
        break;
      }
      case 'metadata': {
        if (!isPlainObject(value)) {
          throw new Error('Invalid filter.metadata');
        }
        const entries = Object.keys(value);
        if (entries.length > MAX_METADATA_FIELDS) {
          throw new Error('Too many filter.metadata fields');
        }
        const cleanMeta: NonNullable<RagFilter['metadata']> = {};
        for (const metaKey of entries) {
          if (FORBIDDEN_FILTER_KEYS.has(metaKey) || !SAFE_META_KEY_PATTERN.test(metaKey)) {
            throw new Error(`Invalid filter.metadata key "${metaKey}"`);
          }
          const condition = value[metaKey];
          if (condition === undefined) continue;
          if (isScalar(condition)) {
            cleanMeta[metaKey] = condition;
          } else if (Array.isArray(condition)) {
            if (condition.length === 0 || condition.length > MAX_LIST_ITEMS || condition.some(item => !isScalar(item))) {
              throw new Error(`Invalid filter.metadata.${metaKey} array`);
            }
            cleanMeta[metaKey] = [...condition];
          } else if (isPlainObject(condition)) {
            const condKeys = Object.keys(condition);
            if (condKeys.length === 0) {
              throw new Error(`Empty filter.metadata.${metaKey} condition`);
            }
            const cleanCond: RagFilterCondition = {};
            for (const op of condKeys) {
              if (FORBIDDEN_FILTER_KEYS.has(op) || !ALLOWED_CONDITION_KEYS.has(op)) {
                throw new Error(`Invalid filter operator "${op}"`);
              }
              const opVal = condition[op];
              if (op === 'eq') {
                if (!isScalar(opVal)) throw new Error(`Invalid filter.metadata.${metaKey}.eq`);
                cleanCond.eq = opVal;
              } else if (op === 'in' || op === 'containsAll') {
                if (!Array.isArray(opVal) || opVal.length === 0 || opVal.length > MAX_LIST_ITEMS || opVal.some(item => !isScalar(item))) {
                  throw new Error(`Invalid filter.metadata.${metaKey}.${op}`);
                }
                cleanCond[op] = [...opVal];
              } else if (op === 'gte' || op === 'lte' || op === 'gt' || op === 'lt') {
                if (!isComparableValue(opVal)) throw new Error(`Invalid filter.metadata.${metaKey}.${op}`);
                cleanCond[op] = typeof opVal === 'string' ? opVal.trim() : opVal;
              }
            }
            cleanMeta[metaKey] = cleanCond;
          } else {
            throw new Error(`Invalid filter.metadata.${metaKey}`);
          }
        }
        if (Object.keys(cleanMeta).length > 0) {
          result.metadata = cleanMeta;
        }
        break;
      }
      default:
        throw new Error(`Invalid filter field "${key}"`);
    }
  }

  return result;
}

export function isValidRagFilter(raw: unknown): raw is RagFilter {
  try {
    validateRagFilter(raw);
    return true;
  } catch {
    return false;
  }
}

export function normalizeRagFilters(
  input?: RagFilter | readonly (RagFilter | undefined | null)[] | null,
): RagFilter[] {
  if (!input) return [];
  const list = Array.isArray(input) ? input : [input];
  return list.filter((item): item is RagFilter => Boolean(item && typeof item === 'object' && Object.keys(item).length > 0));
}

/**
 * 依据全局 ACL 策略与当前调用方 scope 构造服务端强制过滤条件。
 */
export function buildAclFilter(
  acl: ResolvedRagAclOptions,
  scope?: string,
): EffectiveAclResult {
  if (!acl.enforceScope) {
    return null;
  }
  const field = acl.scopeField || 'scope';
  const allowed: string[] = [];
  if (typeof scope === 'string' && scope.trim()) {
    allowed.push(scope.trim());
  }
  if (acl.publicScopeValue) {
    if (!allowed.includes(acl.publicScopeValue)) {
      allowed.push(acl.publicScopeValue);
    }
  }
  if (allowed.length === 0) {
    return acl.denyUnscoped ? ACL_DENY_ALL : null;
  }
  if (allowed.length === 1) {
    return { metadata: { [field]: allowed[0] } };
  }
  return { metadata: { [field]: { in: allowed } } };
}

function getNestedMetaValue(meta: Record<string, unknown> | undefined, path: string): unknown {
  if (!meta) return undefined;
  if (Object.prototype.hasOwnProperty.call(meta, path)) {
    return meta[path];
  }
  if (!path.includes('.')) return undefined;
  let current: unknown = meta;
  for (const segment of path.split('.')) {
    if (!isPlainObject(current) || !Object.prototype.hasOwnProperty.call(current, segment)) {
      return undefined;
    }
    current = current[segment];
  }
  return current;
}

function matchesScalarOrArrayEq(actual: unknown, expected: RagFilterScalar): boolean {
  if (Array.isArray(actual)) {
    return actual.some(item => item === expected);
  }
  return actual === expected;
}

function matchesScalarOrArrayIn(actual: unknown, allowed: readonly RagFilterScalar[]): boolean {
  if (Array.isArray(actual)) {
    return actual.some(item => allowed.includes(item as RagFilterScalar));
  }
  return allowed.includes(actual as RagFilterScalar);
}

function matchesCondition(
  actual: unknown,
  condition: RagFilterScalar | RagFilterScalar[] | RagFilterCondition,
): boolean {
  if (isScalar(condition)) {
    return matchesScalarOrArrayEq(actual, condition);
  }
  if (Array.isArray(condition)) {
    return matchesScalarOrArrayIn(actual, condition);
  }
  if (condition.eq !== undefined && !matchesScalarOrArrayEq(actual, condition.eq)) {
    return false;
  }
  if (condition.in !== undefined && !matchesScalarOrArrayIn(actual, condition.in)) {
    return false;
  }
  if (condition.containsAll !== undefined) {
    if (!Array.isArray(actual)) return false;
    for (const required of condition.containsAll) {
      if (!actual.includes(required)) return false;
    }
  }
  if (
    condition.gte !== undefined
    || condition.lte !== undefined
    || condition.gt !== undefined
    || condition.lt !== undefined
  ) {
    const numericActual = toComparableNumber(actual);
    if (!Number.isFinite(numericActual)) return false;
    if (condition.gte !== undefined && numericActual < toComparableNumber(condition.gte)) return false;
    if (condition.lte !== undefined && numericActual > toComparableNumber(condition.lte)) return false;
    if (condition.gt !== undefined && numericActual <= toComparableNumber(condition.gt)) return false;
    if (condition.lt !== undefined && numericActual >= toComparableNumber(condition.lt)) return false;
  }
  return true;
}

/**
 * 判断单条索引切片是否满足单个 RagFilter 条件。
 */
export function matchesRagFilter(
  record: Pick<IndexedChunk, 'docId' | 'meta'>,
  filter: RagFilter,
): boolean {
  const meta = record.meta;

  if (filter.docIds && !filter.docIds.includes(record.docId)) {
    return false;
  }
  if (filter.docIdPrefix && !record.docId.startsWith(filter.docIdPrefix)) {
    return false;
  }
  if (filter.scope !== undefined) {
    const scopeVal = meta?.scope ?? meta?.tenant;
    if (!matchesScalarOrArrayEq(scopeVal, filter.scope)) {
      return false;
    }
  }
  if (filter.tenant !== undefined) {
    const tenantVal = meta?.tenant ?? meta?.scope;
    if (!matchesScalarOrArrayEq(tenantVal, filter.tenant)) {
      return false;
    }
  }
  if (filter.department !== undefined) {
    const deptVal = meta?.department;
    if (Array.isArray(filter.department)) {
      if (!matchesScalarOrArrayIn(deptVal, filter.department)) return false;
    } else if (!matchesScalarOrArrayEq(deptVal, filter.department)) {
      return false;
    }
  }
  if (filter.tags !== undefined) {
    const tagsVal = meta?.tags;
    if (!matchesScalarOrArrayIn(tagsVal, filter.tags)) {
      return false;
    }
  }
  if (filter.effectiveAt !== undefined) {
    const target = toComparableNumber(filter.effectiveAt);
    if (!Number.isFinite(target)) return false;
    if (meta?.effectiveFrom !== undefined && meta.effectiveFrom !== null) {
      const from = toComparableNumber(meta.effectiveFrom);
      if (Number.isFinite(from) && target < from) return false;
    }
    if (meta?.effectiveTo !== undefined && meta.effectiveTo !== null) {
      const to = toComparableNumber(meta.effectiveTo);
      if (Number.isFinite(to) && target > to) return false;
    }
  }
  if (filter.metadata) {
    for (const [key, condition] of Object.entries(filter.metadata)) {
      const actual = getNestedMetaValue(meta, key);
      if (!matchesCondition(actual, condition)) {
        return false;
      }
    }
  }
  return true;
}

/**
 * 判断单条索引切片是否同时满足所有 RagFilter（AND 交集语义）。
 */
export function matchesRagFilters(
  record: Pick<IndexedChunk, 'docId' | 'meta'>,
  filters?: RagFilter | readonly (RagFilter | undefined | null)[] | null,
): boolean {
  const list = normalizeRagFilters(filters);
  if (list.length === 0) return true;
  for (const filter of list) {
    if (!matchesRagFilter(record, filter)) {
      return false;
    }
  }
  return true;
}
