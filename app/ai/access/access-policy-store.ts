import {
  createCipheriv,
  createDecipheriv,
  createHash,
  randomBytes,
  randomUUID,
} from 'node:crypto';
import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import type Knex from 'knex';
import type { ConfigService } from '../../config/config.service';
import type { AccessPolicyStoreOptions } from '../../config/bootstrap-options';
import type { AccessPolicySnapshot } from '../contracts';
import { requireMysqlConnection } from '../store/internal/load-store-config';
import { withFileLock } from '../store/internal/file-lock';
import type { RedisLikeClient } from '../store/reference/redis-store';
import {
  type AccessPolicyStore,
  createEmptyAccessPolicySnapshot,
} from './access-policy.interface';

const ENCRYPTED_PREFIX = 'enc:v1:';
const POLICY_CAS_LUA = `-- flico:access-policy-cas
local current = redis.call('get', KEYS[1])
if current then
  if current ~= ARGV[1] then return 0 end
elseif ARGV[1] ~= '' then return 0 end
redis.call('set', KEYS[1], ARGV[2])
return 1
`;

function sha256Hex(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

function deriveAesKey(secret: string): Buffer {
  return createHash('sha256').update(secret).digest();
}

/** 深拷贝权限快照，避免调用方直接改动存储持有的状态。 */
function cloneSnapshot(snapshot: AccessPolicySnapshot): AccessPolicySnapshot {
  return JSON.parse(JSON.stringify(snapshot)) as AccessPolicySnapshot;
}

/** 将缺失的权限集合补齐为有效快照结构。 */
function normalizeSnapshot(raw: unknown): AccessPolicySnapshot {
  const empty = createEmptyAccessPolicySnapshot();
  if (!raw || typeof raw !== 'object') {
    return empty;
  }
  const obj = raw as Record<string, unknown>;
  return {
    version: 1,
    updatedAt: typeof obj.updatedAt === 'string' && obj.updatedAt ? obj.updatedAt : empty.updatedAt,
    scopes: obj.scopes && typeof obj.scopes === 'object' && !Array.isArray(obj.scopes)
      ? (obj.scopes as AccessPolicySnapshot['scopes'])
      : {},
    keys: obj.keys && typeof obj.keys === 'object' && !Array.isArray(obj.keys)
      ? (obj.keys as AccessPolicySnapshot['keys'])
      : {},
    bindings: obj.bindings && typeof obj.bindings === 'object' && !Array.isArray(obj.bindings)
      ? (obj.bindings as AccessPolicySnapshot['bindings'])
      : {},
  };
}

/**
 * 生成高熵 API Key 密钥（fk_live_<48位hex>）
 */
export function generateApiKeySecret(): string {
  return `fk_live_${randomBytes(24).toString('hex')}`;
}

/**
 * 生成安全脱敏预览（仅保留前缀与末 4 位）
 */
export function maskApiKeySecret(secret: string): string {
  const trimmed = secret.trim();
  if (trimmed.length <= 8) {
    return '****';
  }
  const prefix = trimmed.startsWith('fk_live_') ? 'fk_live_' : trimmed.slice(0, 4);
  const tail = trimmed.slice(-4);
  return `${prefix}****${tail}`;
}

/**
 * 若配置加密主密钥，则采用 AES-256-GCM 加密动态 API Key Secret 落盘
 */
export function encryptSecret(plain: string, encryptionKey?: string): string {
  if (!encryptionKey || !encryptionKey.trim()) {
    return plain;
  }
  if (plain.startsWith(ENCRYPTED_PREFIX)) {
    return plain;
  }
  const key = deriveAesKey(encryptionKey.trim());
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  const ciphertext = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `${ENCRYPTED_PREFIX}${iv.toString('base64url')}:${tag.toString('base64url')}:${ciphertext.toString('base64url')}`;
}

/**
 * 解密落盘的 API Key Secret（兼容未加密明文与 AES-256-GCM 密文）
 */
export function decryptSecret(stored: string, encryptionKey?: string): string {
  if (!stored.startsWith(ENCRYPTED_PREFIX)) {
    return stored;
  }
  if (!encryptionKey || !encryptionKey.trim()) {
    throw new Error('Encrypted API key requires ai.access.encryptionKey or FLICO_ACCESS_ENCRYPTION_KEY');
  }
  const payload = stored.slice(ENCRYPTED_PREFIX.length);
  const parts = payload.split(':');
  if (parts.length !== 3) {
    throw new Error('Malformed encrypted API key payload');
  }
  const [ivB64, tagB64, dataB64] = parts;
  const key = deriveAesKey(encryptionKey.trim());
  const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(ivB64, 'base64url'));
  decipher.setAuthTag(Buffer.from(tagB64, 'base64url'));
  const plain = Buffer.concat([
    decipher.update(Buffer.from(dataB64, 'base64url')),
    decipher.final(),
  ]);
  return plain.toString('utf8');
}

/** 识别存储中的密钥是否使用框架加密格式。 */
export function isEncryptedSecret(value: string): boolean {
  return value.startsWith(ENCRYPTED_PREFIX);
}

/**
 * 纯内存访问策略存储（适合无状态测试）
 */
export class InMemoryAccessPolicyStore implements AccessPolicyStore {
  private snapshot: AccessPolicySnapshot = createEmptyAccessPolicySnapshot();
  private queue: Promise<unknown> = Promise.resolve();

  /** 读取权限快照，并以独立对象交给调用方。 */
  async load(): Promise<AccessPolicySnapshot> {
    return cloneSnapshot(this.snapshot);
  }

  /** 显式替换完整权限快照；业务增量修改应使用 update 避免覆盖并发变更。 */
  async save(snapshot: AccessPolicySnapshot): Promise<void> {
    this.snapshot = cloneSnapshot(normalizeSnapshot(snapshot));
  }

  /** 在后端并发保护下读取、修改并提交快照；CAS 重试可能重复执行 mutator，禁止在其中产生外部副作用。 */
  update<T>(mutator: (snapshot: AccessPolicySnapshot) => T | Promise<T>): Promise<T> {
    const next = this.queue.then(async () => {
      const current = await this.load();
      const result = await mutator(current);
      current.updatedAt = new Date().toISOString();
      await this.save(current);
      return result;
    });
    this.queue = next.catch(() => undefined);
    return next;
  }
}

/**
 * 本地文件访问策略存储（跨进程文件锁 + 随机临时文件原子替换）
 */
export class FileAccessPolicyStore implements AccessPolicyStore {
  private readonly filePath: string;
  private queue: Promise<unknown> = Promise.resolve();

  constructor(filePath: string) {
    this.filePath = resolve(filePath);
  }

  /** 读取权限快照，并以独立对象交给调用方。 */
  async load(): Promise<AccessPolicySnapshot> {
    try {
      const raw = await readFile(this.filePath, 'utf8');
      return normalizeSnapshot(JSON.parse(raw));
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') {
        return createEmptyAccessPolicySnapshot();
      }
      throw error;
    }
  }

  /** 显式替换完整权限快照；业务增量修改应使用 update 避免覆盖并发变更。 */
  async save(snapshot: AccessPolicySnapshot): Promise<void> {
    const normalized = normalizeSnapshot(snapshot);
    await mkdir(dirname(this.filePath), { recursive: true });
    const tempPath = `${this.filePath}.${randomUUID()}.tmp`;
    try {
      await writeFile(tempPath, `${JSON.stringify(normalized, null, 2)}\n`, 'utf8');
      await rename(tempPath, this.filePath);
    } catch (error) {
      await unlink(tempPath).catch(() => undefined);
      throw error;
    }
  }

  /** 在后端并发保护下读取、修改并提交快照；CAS 重试可能重复执行 mutator，禁止在其中产生外部副作用。 */
  update<T>(mutator: (snapshot: AccessPolicySnapshot) => T | Promise<T>): Promise<T> {
    const next = this.queue.then(() => withFileLock(`${this.filePath}.lock`, async () => {
      const current = await this.load();
      const result = await mutator(current);
      current.updatedAt = new Date().toISOString();
      await this.save(current);
      return result;
    }));
    this.queue = next.catch(() => undefined);
    return next;
  }
}

/**
 * MySQL 多副本访问策略存储（表 flico_ai_access_policies）
 */
export class MysqlAccessPolicyStore implements AccessPolicyStore {
  private readonly namespaceKey: string;
  private queue: Promise<unknown> = Promise.resolve();

  constructor(private readonly database: Knex, namespace = 'default') {
    this.namespaceKey = sha256Hex(namespace);
  }

  /** 读取权限快照，并以独立对象交给调用方。 */
  async load(): Promise<AccessPolicySnapshot> {
    const row = await this.database<{ payload?: string }>('flico_ai_access_policies')
      .where('namespace_key', this.namespaceKey)
      .first('payload');
    if (!row?.payload) {
      return createEmptyAccessPolicySnapshot();
    }
    return normalizeSnapshot(JSON.parse(row.payload));
  }

  /** 显式替换完整权限快照；业务增量修改应使用 update 避免覆盖并发变更。 */
  async save(snapshot: AccessPolicySnapshot): Promise<void> {
    const normalized = normalizeSnapshot(snapshot);
    const payload = JSON.stringify(normalized);
    const updatedAt = Date.now();
    await this.database.raw(
      'INSERT INTO flico_ai_access_policies (namespace_key, updated_at, payload) VALUES (?, ?, ?) ON DUPLICATE KEY UPDATE updated_at = VALUES(updated_at), payload = VALUES(payload)',
      [this.namespaceKey, updatedAt, payload],
    );
  }

  /** 在后端并发保护下读取、修改并提交快照；CAS 重试可能重复执行 mutator，禁止在其中产生外部副作用。 */
  update<T>(mutator: (snapshot: AccessPolicySnapshot) => T | Promise<T>): Promise<T> {
    const next = this.queue.then(() => this.database.transaction(async (trx) => {
      // Materialize the namespace row first so concurrent first writes also share a row lock.
      await trx.raw(
        'INSERT INTO flico_ai_access_policies (namespace_key, updated_at, payload) VALUES (?, ?, ?) ON DUPLICATE KEY UPDATE namespace_key = VALUES(namespace_key)',
        [this.namespaceKey, Date.now(), JSON.stringify(createEmptyAccessPolicySnapshot())],
      );
      const row = await trx<{ payload: string }>('flico_ai_access_policies')
        .where('namespace_key', this.namespaceKey).forUpdate().first('payload');
      const current = normalizeSnapshot(JSON.parse(row!.payload));
      const result = await mutator(current);
      current.updatedAt = new Date().toISOString();
      await trx('flico_ai_access_policies').where('namespace_key', this.namespaceKey)
        .update({ updated_at: Date.now(), payload: JSON.stringify(current) });
      return result;
    }));
    this.queue = next.catch(() => undefined);
    return next;
  }
}

/**
 * Redis 多副本访问策略存储（复用 RedisLikeClient）
 */
export class RedisAccessPolicyStore implements AccessPolicyStore {
  private readonly key: string;
  private queue: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly client: RedisLikeClient,
    options: { namespace?: string; prefix?: string } = {},
  ) {
    const ns = options.namespace ?? 'default';
    const base = options.prefix ?? 'flico';
    this.key = `${base}:access-policies:${sha256Hex(ns)}`;
  }

  /** 读取权限快照，并以独立对象交给调用方。 */
  async load(): Promise<AccessPolicySnapshot> {
    const raw = await this.client.get(this.key);
    if (!raw) {
      return createEmptyAccessPolicySnapshot();
    }
    return normalizeSnapshot(JSON.parse(raw));
  }

  /** 显式替换完整权限快照；业务增量修改应使用 update 避免覆盖并发变更。 */
  async save(snapshot: AccessPolicySnapshot): Promise<void> {
    const normalized = normalizeSnapshot(snapshot);
    await this.client.set(this.key, JSON.stringify(normalized));
  }

  /** 在后端并发保护下读取、修改并提交快照；CAS 重试可能重复执行 mutator，禁止在其中产生外部副作用。 */
  update<T>(mutator: (snapshot: AccessPolicySnapshot) => T | Promise<T>): Promise<T> {
    const next = this.queue.then(async () => {
      if (typeof this.client.eval !== 'function') {
        throw new Error('RedisAccessPolicyStore.update requires Redis EVAL for atomic policy updates');
      }
      for (let attempt = 0; attempt < 16; attempt++) {
        const before = await this.client.get(this.key);
        const current = before ? normalizeSnapshot(JSON.parse(before)) : createEmptyAccessPolicySnapshot();
        const result = await mutator(current);
        current.updatedAt = new Date().toISOString();
        const won = await this.client.eval(POLICY_CAS_LUA, 1, this.key, before ?? '', JSON.stringify(current));
        if (Number(won) === 1) return result;
      }
      throw Object.assign(new Error('Concurrent access policy update; retry the request'), { status: 409 });
    });
    this.queue = next.catch(() => undefined);
    return next;
  }
}

/** 解析权限存储驱动名称，用于配置摘要和后端选择。 */
export function resolveAccessPolicyStoreDriver(config?: Pick<ConfigService, 'get'>): string {
  const options = config?.get<AccessPolicyStoreOptions | string>('ai.access.store');
  if (typeof options === 'string') return 'file';
  if (options?.use !== undefined) return 'custom';
  return options?.driver ?? 'file';
}

export async function resolveAccessPolicyStore(
  config: ConfigService,
  connection?: Knex,
): Promise<AccessPolicyStore> {
  const raw = config.get<AccessPolicyStoreOptions | string>('ai.access.store');
  if (typeof raw === 'string' && raw.trim()) {
    return new FileAccessPolicyStore(resolve(process.cwd(), raw.trim()));
  }
  const options = typeof raw === 'object' && raw !== null ? raw : undefined;
  if (options?.use !== undefined) {
    const store = typeof options.use === 'function' ? await options.use(config) : options.use;
    if (typeof store?.load !== 'function' || typeof store?.save !== 'function' || typeof store?.update !== 'function') {
      throw new Error('ai.access.store.use must provide an AccessPolicyStore');
    }
    return store;
  }
  const driver = options?.driver ?? 'file';
  if (driver === 'memory') {
    return new InMemoryAccessPolicyStore();
  }
  if (driver === 'file') {
    const targetPath = typeof options?.path === 'string' && options.path.trim()
      ? resolve(process.cwd(), options.path.trim())
      : resolve(process.cwd(), 'data/access-policies.json');
    return new FileAccessPolicyStore(targetPath);
  }
  const namespace = options?.namespace ?? 'default';
  if (typeof namespace !== 'string' || !/^[a-zA-Z0-9_.-]{1,128}$/.test(namespace)) {
    throw new Error('Invalid ai.access.store.namespace');
  }
  if (driver === 'mysql') {
    return new MysqlAccessPolicyStore(requireMysqlConnection(connection, 'ai.access.store'), namespace);
  }
  if (driver === 'redis') {
    if (!options?.client || typeof options.client.get !== 'function' || typeof options.client.set !== 'function') {
      throw new Error('ai.access.store with driver "redis" requires a RedisLikeClient at client');
    }
    return new RedisAccessPolicyStore(options.client, { namespace, prefix: options.prefix });
  }
  throw new Error('Unsupported ai.access.store.driver');
}
