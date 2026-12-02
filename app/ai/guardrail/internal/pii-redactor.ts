import type {
  PiiCustomRule,
  PiiRedactionMode,
  PiiRedactionOptions,
  PiiRedactionResult,
  PiiScope,
  PiiType,
} from '../guardrail.interface';

export const DEFAULT_PII_TYPES: readonly PiiType[] = ['phone', 'idCard', 'email', 'bankCard', 'secret'];
export const DEFAULT_PII_SCOPES: readonly PiiScope[] = ['output', 'toolOutput'];

export interface ResolvedPiiRedactionOptions {
  enabled: boolean;
  types: PiiType[];
  mode: PiiRedactionMode;
  scopes: PiiScope[];
  custom: PiiCustomRule[];
}

const VALID_PII_TYPES = new Set<PiiType>(['phone', 'idCard', 'email', 'bankCard', 'secret', 'ip']);
const VALID_PII_SCOPES = new Set<PiiScope>(['input', 'output', 'toolOutput']);

export function normalizePiiOptions(raw?: PiiRedactionOptions): ResolvedPiiRedactionOptions {
  if (!raw || typeof raw !== 'object') {
    return {
      enabled: false,
      types: [...DEFAULT_PII_TYPES],
      mode: 'mask',
      scopes: [...DEFAULT_PII_SCOPES],
      custom: [],
    };
  }
  const enabled = raw.enabled === true;
  const types = Array.isArray(raw.types)
    ? [...new Set(raw.types.filter((t): t is PiiType => typeof t === 'string' && VALID_PII_TYPES.has(t as PiiType)))]
    : [...DEFAULT_PII_TYPES];
  const scopes = Array.isArray(raw.scopes)
    ? [...new Set(raw.scopes.filter((s): s is PiiScope => typeof s === 'string' && VALID_PII_SCOPES.has(s as PiiScope)))]
    : [...DEFAULT_PII_SCOPES];
  const mode: PiiRedactionMode = raw.mode === 'tag' ? 'tag' : 'mask';
  const custom = Array.isArray(raw.custom)
    ? raw.custom.filter(rule => rule && typeof rule.name === 'string' && rule.name.trim() && rule.pattern)
    : [];

  return {
    enabled,
    types,
    mode,
    scopes,
    custom,
  };
}

/**
 * 标准 Luhn 算法校验，降低将普通长数字订单号/时间戳误判为银行卡号的概率
 */
export function passesLuhnCheck(digits: string): boolean {
  if (!/^\d{13,19}$/.test(digits)) return false;
  let sum = 0;
  let alternate = false;
  for (let i = digits.length - 1; i >= 0; i--) {
    let n = digits.charCodeAt(i) - 48;
    if (alternate) {
      n *= 2;
      if (n > 9) n -= 9;
    }
    sum += n;
    alternate = !alternate;
  }
  return sum % 10 === 0;
}

const PEM_PRIVATE_KEY_PATTERN = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g;
const BEARER_TOKEN_PATTERN = /\b(Bearer\s+)([A-Za-z0-9._~+/=-]{16,})/gi;
const KNOWN_SECRET_PATTERN = /\b(?:sk-(?:proj-|live-|test-)?[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9]{20,}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{30,})\b/g;
const EMAIL_PATTERN = /\b([A-Za-z0-9._%+-]{1,64})@([A-Za-z0-9.-]+\.[A-Za-z]{2,})\b/g;
const ID_CARD_PATTERN = /(?<![0-9])([1-9]\d{5}(?:19|20)\d{2}(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])\d{3}[\dXx])(?![0-9])/g;
const PHONE_PATTERN = /(?<![0-9])(1[3-9]\d{9})(?![0-9])/g;
const BANK_CARD_PATTERN = /(?<![0-9])([3-6]\d{15,18})(?![0-9])/g;
const IPV4_PATTERN = /\b((?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(?:\.(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){3})\b/g;

function maskSecret(raw: string, mode: PiiRedactionMode): string {
  if (mode === 'tag') return '[REDACTED_SECRET]';
  if (raw.startsWith('-----BEGIN')) return '[REDACTED_PRIVATE_KEY]';
  if (raw.length <= 8) return '[REDACTED_SECRET]';
  return `${raw.slice(0, 4)}****${raw.slice(-4)}`;
}

function maskEmail(local: string, domain: string, mode: PiiRedactionMode): string {
  if (mode === 'tag') return '[REDACTED_EMAIL]';
  const prefix = local.length <= 1 ? '*' : `${local[0]}***`;
  return `${prefix}@${domain}`;
}

function maskPhone(phone: string, mode: PiiRedactionMode): string {
  if (mode === 'tag') return '[REDACTED_PHONE]';
  return `${phone.slice(0, 3)}****${phone.slice(-4)}`;
}

function maskIdCard(idCard: string, mode: PiiRedactionMode): string {
  if (mode === 'tag') return '[REDACTED_ID_CARD]';
  return `${idCard.slice(0, 4)}**********${idCard.slice(-4)}`;
}

function maskBankCard(card: string, mode: PiiRedactionMode): string {
  if (mode === 'tag') return '[REDACTED_BANK_CARD]';
  return `${card.slice(0, 4)}********${card.slice(-4)}`;
}

function maskIp(ip: string, mode: PiiRedactionMode): string {
  if (mode === 'tag') return '[REDACTED_IP]';
  const parts = ip.split('.');
  return `${parts[0]}.${parts[1]}.*.*`;
}

function toGlobalRegex(pattern: string | RegExp): RegExp | null {
  try {
    if (pattern instanceof RegExp) {
      const flags = pattern.flags.includes('g') ? pattern.flags : `${pattern.flags}g`;
      return new RegExp(pattern.source, flags.replace(/y/g, ''));
    }
    return new RegExp(pattern, 'gi');
  } catch {
    return null;
  }
}

/**
 * 对纯字符串执行 PII 自动识别与脱敏。
 */
export function redactText(
  text: string,
  options: ResolvedPiiRedactionOptions | PiiRedactionOptions,
): PiiRedactionResult<string> {
  if (typeof text !== 'string' || !text) {
    return { value: text, redacted: false, matchedTypes: [], count: 0 };
  }
  const resolved = 'types' in options && Array.isArray(options.types) && 'scopes' in options && Array.isArray(options.scopes)
    ? (options as ResolvedPiiRedactionOptions)
    : normalizePiiOptions(options);

  if (!resolved.enabled) {
    return { value: text, redacted: false, matchedTypes: [], count: 0 };
  }

  let output = text;
  const matchedTypes = new Set<string>();
  let count = 0;

  const mark = (type: string) => {
    matchedTypes.add(type);
    count++;
  };

  // 先脱敏高风险凭据/私钥（避免后续规则部分匹配）
  if (resolved.types.includes('secret')) {
    output = output.replace(PEM_PRIVATE_KEY_PATTERN, (m) => {
      mark('secret');
      return maskSecret(m, resolved.mode);
    });
    output = output.replace(BEARER_TOKEN_PATTERN, (_m, prefix: string, token: string) => {
      mark('secret');
      return resolved.mode === 'tag' ? `${prefix}[REDACTED_SECRET]` : `${prefix}${maskSecret(token, 'mask')}`;
    });
    output = output.replace(KNOWN_SECRET_PATTERN, (m) => {
      mark('secret');
      return maskSecret(m, resolved.mode);
    });
  }

  if (resolved.types.includes('email')) {
    output = output.replace(EMAIL_PATTERN, (_m, local: string, domain: string) => {
      mark('email');
      return maskEmail(local, domain, resolved.mode);
    });
  }

  // 18 位身份证与银行卡均在 11 位手机号之前处理，避免子串干扰
  if (resolved.types.includes('idCard')) {
    output = output.replace(ID_CARD_PATTERN, (m) => {
      mark('idCard');
      return maskIdCard(m, resolved.mode);
    });
  }

  if (resolved.types.includes('bankCard')) {
    output = output.replace(BANK_CARD_PATTERN, (m) => {
      if (!passesLuhnCheck(m)) return m;
      mark('bankCard');
      return maskBankCard(m, resolved.mode);
    });
  }

  if (resolved.types.includes('phone')) {
    output = output.replace(PHONE_PATTERN, (m) => {
      mark('phone');
      return maskPhone(m, resolved.mode);
    });
  }

  if (resolved.types.includes('ip')) {
    output = output.replace(IPV4_PATTERN, (m) => {
      mark('ip');
      return maskIp(m, resolved.mode);
    });
  }

  for (const rule of resolved.custom) {
    const regex = toGlobalRegex(rule.pattern);
    if (!regex) continue;
    const replacement = rule.replacement ?? `[REDACTED_${rule.name.trim().toUpperCase().replace(/[^A-Z0-9_]/g, '_')}]`;
    output = output.replace(regex, () => {
      mark(rule.name.trim());
      return replacement;
    });
  }

  return {
    value: output,
    redacted: count > 0,
    matchedTypes: [...matchedTypes],
    count,
  };
}

export interface RedactGraphOptions {
  maxDepth?: number;
  redactKeys?: boolean;
  redactNumbers?: boolean;
}

/**
 * 循环引用安全序列化（用于超深兜底脱敏与 block 规则全量检测）
 */
export function safeStringifyCycleAware(value: unknown): string {
  if (typeof value === 'string') return value;
  const seen = new WeakSet<object>();
  try {
    return JSON.stringify(value, (_key, current) => {
      if (typeof current === 'bigint') {
        return current.toString();
      }
      if (current !== null && typeof current === 'object') {
        if (seen.has(current)) {
          return '[Circular]';
        }
        seen.add(current);
        if (current instanceof Map) {
          return Object.fromEntries(current.entries());
        }
        if (current instanceof Set) {
          return [...current.values()];
        }
      }
      return current;
    }) ?? '';
  } catch {
    return String(value ?? '');
  }
}

/**
 * 迭代式安全遍历并脱敏任意对象图（支持共享引用 DAG、循环引用、深层嵌套及显式 maxDepth fail-closed 兜底）。
 */
export function redactValueGraph<T>(
  value: T,
  redactScalar: (text: string) => { value: string; changed: boolean },
  options: RedactGraphOptions = {},
): { value: T; redacted: boolean } {
  const limit = typeof options.maxDepth === 'number' && Number.isFinite(options.maxDepth)
    ? Math.max(0, Math.floor(options.maxDepth))
    : Number.POSITIVE_INFINITY;
  const redactKeys = options.redactKeys === true;
  const redactNumbers = options.redactNumbers === true;

  let redacted = false;
  const visited = new WeakMap<object, unknown>();
  const stack: Array<{ source: object; target: unknown; depth: number }> = [];

  const processNode = (node: unknown, depth: number): unknown => {
    if (typeof node === 'string') {
      const res = redactScalar(node);
      if (res.changed) redacted = true;
      return res.value;
    }
    if (typeof node === 'number' && redactNumbers) {
      const res = redactScalar(String(node));
      if (res.changed) {
        redacted = true;
        return res.value;
      }
      return node;
    }
    if (node === null || typeof node !== 'object') {
      return node;
    }
    if (node instanceof Date || node instanceof RegExp || Buffer.isBuffer(node) || ArrayBuffer.isView(node)) {
      return node;
    }
    // 共享分支（DAG）与循环引用均复用已创建/脱敏的目标对象，避免后续引用泄漏原值
    if (visited.has(node)) {
      return visited.get(node);
    }
    // 若显式设置了有限深度且超限，采用 fail-closed：序列化并强制脱敏，绝不原样放行
    if (depth >= limit) {
      const serialized = safeStringifyCycleAware(node);
      const res = redactScalar(serialized);
      redacted = true;
      return res.changed ? res.value : '[REDACTED_MAX_DEPTH]';
    }

    let target: unknown;
    if (Array.isArray(node)) {
      target = new Array(node.length);
    } else if (node instanceof Map) {
      target = new Map<unknown, unknown>();
    } else if (node instanceof Set) {
      target = new Set<unknown>();
    } else {
      target = {};
    }
    visited.set(node, target);
    stack.push({ source: node, target, depth });
    return target;
  };

  const root = processNode(value, 0);

  while (stack.length > 0) {
    const { source, target, depth } = stack.pop()!;
    if (Array.isArray(source)) {
      const arr = target as unknown[];
      for (let i = 0; i < source.length; i++) {
        arr[i] = processNode(source[i], depth + 1);
      }
    } else if (source instanceof Map) {
      const map = target as Map<unknown, unknown>;
      for (const [k, v] of source.entries()) {
        const nextKey = redactKeys ? processNode(k, depth + 1) : k;
        const nextVal = processNode(v, depth + 1);
        map.set(nextKey, nextVal);
      }
    } else if (source instanceof Set) {
      const set = target as Set<unknown>;
      for (const item of source.values()) {
        set.add(processNode(item, depth + 1));
      }
    } else {
      const obj = target as Record<string, unknown>;
      for (const [k, v] of Object.entries(source as Record<string, unknown>)) {
        let nextKey = k;
        if (redactKeys) {
          const keyRes = redactScalar(k);
          if (keyRes.changed) {
            redacted = true;
            nextKey = keyRes.value;
          }
        }
        const nextVal = processNode(v, depth + 1);
        Object.defineProperty(obj, nextKey, {
          value: nextVal,
          enumerable: true,
          writable: true,
          configurable: true,
        });
      }
    }
  }

  return {
    value: (redacted ? root : value) as T,
    redacted,
  };
}

/**
 * 递归脱敏任意 JSON 兼容值（字符串、数组、普通对象），采用迭代遍历，完整处理共享引用、循环引用与任意深层嵌套。
 */
export function redactValue<T>(
  value: T,
  options: ResolvedPiiRedactionOptions | PiiRedactionOptions = { enabled: true },
  maxDepth?: number,
): PiiRedactionResult<T> {
  const resolved = options && typeof options === 'object'
    && 'types' in options && Array.isArray(options.types)
    && 'scopes' in options && Array.isArray(options.scopes)
    ? (options as ResolvedPiiRedactionOptions)
    : normalizePiiOptions(options);

  if (!resolved.enabled) {
    return { value, redacted: false, matchedTypes: [], count: 0 };
  }

  const matchedTypes = new Set<string>();
  let totalCount = 0;

  const { value: result, redacted } = redactValueGraph(
    value,
    (text) => {
      const res = redactText(text, resolved);
      if (res.redacted) {
        totalCount += res.count;
        for (const t of res.matchedTypes) matchedTypes.add(t);
      }
      return { value: res.value, changed: res.redacted };
    },
    { maxDepth, redactKeys: true },
  );

  return {
    value: result,
    redacted: redacted || totalCount > 0,
    matchedTypes: [...matchedTypes],
    count: totalCount,
  };
}
