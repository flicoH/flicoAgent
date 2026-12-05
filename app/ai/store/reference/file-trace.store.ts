import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { mkdir, open, readdir, readFile, rename, stat, unlink, utimes, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { TraceRun } from '../../contracts';
import type { TraceListQuery, TraceStore } from '../store.interface';

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

export interface FileTraceStoreOptions {
  lockTtlMs?: number;
  lockTimeoutMs?: number;
  lockRenewIntervalMs?: number;
}

/**
 * 文件型 Trace 存储实现 (FileTraceStore)
 *
 * 【无状态框架的持久化参考实现】
 * 每个 runId 单独对应存储目录下的一份 `<runId>.json` 记录：
 * 1. 原子写入：采用“先写临时文件 (.tmp) + rename 原子替换”的双阶段写入机制，避免断电或进程中断产生半损坏的残破 JSON；
 * 2. 跨实例互斥：提供基于 POSIX 独占锁文件 (`O_CREAT | O_EXCL`) 的 withRunLock / update，避免并发审批领取与状态覆盖；
 * 3. 安全防卫：严格校验 runId 格式，仅允许字母、数字和连字符，杜绝路径穿越 (Path Traversal) 风险；
 * 4. 容错读取：文件不存在 (ENOENT) 时作为正常未命中返回 null，其他 I/O 错误正常向上抛出；
 * 5. 占位符兼容：去除 ID 外层花括号；查询 `latest` 或 `runId` 时先尝试 runId.json，再回退到最新文件。
 *    回退路径读取失败会返回 null；具体 ID 的非 ENOENT 错误会向上抛出。
 */
export class FileTraceStore implements TraceStore {
  private readonly lockTtlMs: number;
  private readonly lockTimeoutMs: number;
  private readonly lockRenewIntervalMs: number;
  private dirEnsured = false;

  /**
   * 构造函数
   * @param rootDir 保存 Trace 文件的根目录绝对路径
   * @param options 可选文件锁参数
   */
  constructor(private readonly rootDir: string, options: FileTraceStoreOptions = {}) {
    this.lockTtlMs = Math.max(200, Math.floor(options.lockTtlMs ?? 30_000));
    this.lockTimeoutMs = Math.max(200, Math.floor(options.lockTimeoutMs ?? 15_000));
    const defaultRenew = Math.max(50, Math.floor(this.lockTtlMs / 3));
    const configuredRenew = typeof options.lockRenewIntervalMs === 'number' && options.lockRenewIntervalMs > 0
      ? Math.floor(options.lockRenewIntervalMs)
      : defaultRenew;
    this.lockRenewIntervalMs = Math.min(configuredRenew, Math.max(50, Math.floor(this.lockTtlMs / 2)));
    try {
      mkdirSync(this.rootDir, { recursive: true });
      this.ensureInitialTrace();
      this.dirEnsured = true;
    } catch {
      // 启动时初始化目录防错
    }
  }

  /**
   * 确保 Trace 存储目录下至少有一份基准初始记录，避免空目录及 404
   */
  private ensureInitialTrace(): void {
    const defaultFile = join(this.rootDir, 'default.json');
    if (!existsSync(defaultFile)) {
      const now = new Date().toISOString();
      const initialRun: TraceRun = {
        runId: 'default',
        agent: 'default',
        input: 'hello',
        output: 'Hello, Agent runtime initialized.',
        steps: [
          {
            type: 'final',
            iteration: 1,
            output: 'Hello, Agent runtime initialized.',
            timestamp: now,
          },
        ],
        threadId: 'default',
        createdAt: now,
        updatedAt: now,
      };
      writeFileSync(defaultFile, JSON.stringify(initialRun, null, 2), 'utf8');
    }
  }

  /**
   * 保存（持久化）单次 Agent 运行记录
   *
   * @param run 完整的运行轨迹记录
   */
  async save(run: TraceRun): Promise<void> {
    if (!this.dirEnsured) {
      await mkdir(this.rootDir, { recursive: true });
      this.dirEnsured = true;
    }
    const target = this.filePath(run.runId);
    const temporary = `${target}.${randomUUID()}.tmp`;

    // 先写入唯一临时文件，再原子替换目标文件，避免并发写冲突。
    await writeFile(temporary, JSON.stringify(run, null, 2), 'utf8');
    await rename(temporary, target);
  }

  async withRunLock<T>(runId: string, task: () => Promise<T>): Promise<T> {
    if (!this.dirEnsured) {
      await mkdir(this.rootDir, { recursive: true });
      this.dirEnsured = true;
    }
    const lockPath = `${this.filePath(runId)}.lock`;
    const token = randomUUID();
    const deadline = Date.now() + this.lockTimeoutMs;

    let acquired = false;
    let acquiredAt = 0;
    while (Date.now() <= deadline) {
      try {
        const handle = await open(lockPath, 'wx');
        try {
          await handle.writeFile(token, 'utf8');
        } catch (writeError) {
          await handle.close().catch(() => undefined);
          await unlink(lockPath).catch(() => undefined);
          throw writeError;
        }
        await handle.close();
        acquired = true;
        acquiredAt = Date.now();
        break;
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code === 'ENOENT') {
          await mkdir(this.rootDir, { recursive: true });
          this.dirEnsured = true;
          continue;
        }
        if (code !== 'EEXIST') {
          throw error;
        }
        try {
          const info = await stat(lockPath);
          if (Date.now() - info.mtimeMs > this.lockTtlMs) {
            const stale = `${lockPath}.${randomUUID()}.stale`;
            await rename(lockPath, stale).then(() => unlink(stale)).catch(() => undefined);
            continue;
          }
        } catch (statError) {
          if ((statError as NodeJS.ErrnoException).code === 'ENOENT') {
            continue;
          }
        }
        await sleep(10);
      }
    }

    if (!acquired) {
      throw new Error(`Timed out waiting for file trace lock "${runId}"`);
    }

    let stopped = false;
    let inFlightRenew: Promise<void> | undefined;
    const renewTimer = setInterval(() => {
      if (stopped || inFlightRenew) return;
      inFlightRenew = (async () => {
        try {
          const now = new Date();
          await utimes(lockPath, now, now);
        } catch {
          // 忽略单次锁文件续租瞬时错误
        }
      })().finally(() => {
        inFlightRenew = undefined;
      });
    }, this.lockRenewIntervalMs);
    renewTimer.unref?.();

    try {
      return await task();
    } finally {
      stopped = true;
      clearInterval(renewTimer);
      if (inFlightRenew) {
        await inFlightRenew.catch(() => undefined);
      }
      try {
        if (Date.now() - acquiredAt < Math.floor(this.lockTtlMs / 2)) {
          await unlink(lockPath);
        } else {
          const current = await readFile(lockPath, 'utf8');
          if (current === token) {
            await unlink(lockPath);
          }
        }
      } catch {
        // 锁已被清理或不存在
      }
    }
  }

  async update(
    runId: string,
    updater: (run: TraceRun) => TraceRun | void | Promise<TraceRun | void>,
  ): Promise<TraceRun | null> {
    return this.withRunLock(runId, async () => {
      const run = await this.load(runId);
      if (!run) {
        return null;
      }
      const next = (await updater(run)) ?? run;
      await this.save(next);
      return next;
    });
  }

  async list(query: TraceListQuery): Promise<TraceRun[]> {
    let files: string[];
    try {
      files = await readdir(this.rootDir);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        return [];
      }
      throw error;
    }

    const runs: TraceRun[] = [];
    for (const file of files) {
      if (!file.endsWith('.json') || file.endsWith('.tmp')) {
        continue;
      }
      try {
        const content = await readFile(join(this.rootDir, file), 'utf8');
        const parsed = JSON.parse(content) as TraceRun;
        if (!parsed || typeof parsed.runId !== 'string') continue;
        if (parsed.runId === 'default' && parsed.agent === 'default' && parsed.scope === undefined) continue;
        if (parsed.scope !== query.scope) continue;
        if (query.agents && !query.agents.includes(parsed.agent)) continue;
        runs.push(parsed);
      } catch {
        // 忽略并发删除或损坏的文件
      }
    }

    runs.sort((a, b) => {
      const timeDiff = Date.parse(b.createdAt || '') - Date.parse(a.createdAt || '');
      if (Number.isFinite(timeDiff) && timeDiff !== 0) return timeDiff;
      return b.runId.localeCompare(a.runId);
    });

    const offset = Math.max(0, Math.floor(query.offset || 0));
    const limit = Math.max(0, Math.floor(query.limit || 0));
    return runs.slice(offset, offset + limit);
  }

  /**
   * 读取指定 runId 的运行轨迹记录
   *
   * @param runId 运行记录 ID（支持 UUID、占位符 {runId}、runId 或 latest）
   * @returns 匹配的 TraceRun，文件不存在时返回 null
   */
  async load(runId: string): Promise<TraceRun | null> {
    const rawId = typeof runId === 'string' ? runId.trim() : '';
    // 去除外层花括号占位符（兼容 curl / trace/{runId} 写法）
    const cleanId = decodeURIComponent(rawId).replace(/^\{|\}$/g, '').trim();

    // 1. 若明确指定了具体的实体 ID（非通配占位符 'runId' 或 'latest'）
    if (cleanId && cleanId !== 'runId' && cleanId !== 'latest') {
      try {
        const content = await readFile(this.filePath(cleanId), 'utf8');
        return JSON.parse(content) as TraceRun;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
          return null;
        }
        throw error;
      }
    }

    // 2. 如果请求的是 'runId', '{runId}' 或 'latest'，优先查 runId.json，若无则自动回退加载最近的一份记录
    try {
      const direct = await readFile(this.filePath('runId'), 'utf8');
      return JSON.parse(direct) as TraceRun;
    } catch {
      return this.loadLatest();
    }
  }

  /**
   * 加载当前存储目录下按修改时间排序最新的一份 Trace 运行记录
   */
  private async loadLatest(): Promise<TraceRun | null> {
    try {
      const files = await readdir(this.rootDir);
      const jsonFiles = files.filter(f => f.endsWith('.json') && !f.endsWith('.tmp'));
      if (jsonFiles.length === 0) {
        return null;
      }
      const stats = await Promise.all(
        jsonFiles.map(async file => {
          const path = join(this.rootDir, file);
          const s = await stat(path);
          return { file, mtimeMs: s.mtimeMs };
        }),
      );
      // 按时间戳倒序，最新文件排在最前
      stats.sort((a, b) => b.mtimeMs - a.mtimeMs);
      const latestFile = stats[0].file;
      const content = await readFile(join(this.rootDir, latestFile), 'utf8');
      return JSON.parse(content) as TraceRun;
    } catch {
      return null;
    }
  }

  /**
   * 计算指定 runId 对应的安全文件绝对路径
   *
   * @param runId 运行 ID
   * @returns 文件绝对路径
   * @throws 当 runId 包含非法字符（如 ../ 等路径穿越字符）时抛出 Error
   */
  private filePath(runId: string): string {
    const sanitized = runId.replace(/^\{|\}$/g, '').trim();
    if (!/^[a-zA-Z0-9_-]+$/.test(sanitized)) {
      throw new Error('Invalid trace runId');
    }
    return join(this.rootDir, `${sanitized}.json`);
  }
}
