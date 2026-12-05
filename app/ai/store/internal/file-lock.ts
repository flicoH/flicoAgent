import { randomUUID } from 'node:crypto';
import { mkdir, open, readFile, rename, stat, unlink, utimes } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';

export interface FileLockOptions {
  lockTtlMs?: number;
  lockTimeoutMs?: number;
  lockRenewIntervalMs?: number;
  pollIntervalMs?: number;
}

const IN_PROCESS_FILE_LOCKS = new Map<string, Promise<unknown>>();

function sleep(ms: number): Promise<void> {
  return new Promise(resolvePromise => setTimeout(resolvePromise, ms));
}

function serializeInProcess<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const previous = IN_PROCESS_FILE_LOCKS.get(key) ?? Promise.resolve();
  const next = previous.then(fn, fn);
  const tracked = next.catch(() => undefined).finally(() => {
    if (IN_PROCESS_FILE_LOCKS.get(key) === tracked) {
      IN_PROCESS_FILE_LOCKS.delete(key);
    }
  });
  IN_PROCESS_FILE_LOCKS.set(key, tracked);
  return next;
}

/**
 * 跨实例与跨进程文件独占锁：
 * 1. 同进程内按规范化锁路径串行排队，避免多实例竞争产生不必要的轮询开销；
 * 2. 跨进程采用 POSIX `O_CREAT | O_EXCL` (`open(lockPath, 'wx')`) 原子抢锁；
 * 3. 支持锁文件 mtime 心跳续租、过期僵尸锁清理与释放前 Token 归属校验。
 */
export function withFileLock<T>(
  lockPath: string,
  task: () => Promise<T>,
  options: FileLockOptions = {},
): Promise<T> {
  const canonicalLockPath = resolve(lockPath);
  const lockTtlMs = Math.max(200, Math.floor(options.lockTtlMs ?? 30_000));
  const lockTimeoutMs = Math.max(200, Math.floor(options.lockTimeoutMs ?? 15_000));
  const defaultRenew = Math.max(50, Math.floor(lockTtlMs / 3));
  const configuredRenew = typeof options.lockRenewIntervalMs === 'number' && options.lockRenewIntervalMs > 0
    ? Math.floor(options.lockRenewIntervalMs)
    : defaultRenew;
  const lockRenewIntervalMs = Math.min(configuredRenew, Math.max(50, Math.floor(lockTtlMs / 2)));
  const pollIntervalMs = Math.max(5, Math.floor(options.pollIntervalMs ?? 10));

  return serializeInProcess(canonicalLockPath, async () => {
    const token = randomUUID();
    const deadline = Date.now() + lockTimeoutMs;

    let acquired = false;
    let acquiredAt = 0;
    while (Date.now() <= deadline) {
      try {
        const handle = await open(canonicalLockPath, 'wx');
        try {
          await handle.writeFile(token, 'utf8');
        } catch (writeError) {
          await handle.close().catch(() => undefined);
          await unlink(canonicalLockPath).catch(() => undefined);
          throw writeError;
        }
        await handle.close();
        acquired = true;
        acquiredAt = Date.now();
        break;
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code === 'ENOENT') {
          await mkdir(dirname(canonicalLockPath), { recursive: true });
          continue;
        }
        if (code !== 'EEXIST') {
          throw error;
        }
        try {
          const info = await stat(canonicalLockPath);
          if (Date.now() - info.mtimeMs > lockTtlMs) {
            const stale = `${canonicalLockPath}.${randomUUID()}.stale`;
            await rename(canonicalLockPath, stale).then(() => unlink(stale)).catch(() => undefined);
            continue;
          }
        } catch (statError) {
          if ((statError as NodeJS.ErrnoException).code === 'ENOENT') {
            continue;
          }
        }
        await sleep(pollIntervalMs);
      }
    }

    if (!acquired) {
      throw new Error(`Timed out waiting for file lock "${canonicalLockPath}"`);
    }

    let stopped = false;
    let inFlightRenew: Promise<void> | undefined;
    const renewTimer = setInterval(() => {
      if (stopped || inFlightRenew) return;
      inFlightRenew = (async () => {
        try {
          const now = new Date();
          await utimes(canonicalLockPath, now, now);
        } catch {
          // 忽略单次续租瞬时错误
        }
      })().finally(() => {
        inFlightRenew = undefined;
      });
    }, lockRenewIntervalMs);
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
        if (Date.now() - acquiredAt < Math.floor(lockTtlMs / 2)) {
          await unlink(canonicalLockPath);
        } else {
          const current = await readFile(canonicalLockPath, 'utf8');
          if (current === token) {
            await unlink(canonicalLockPath);
          }
        }
      } catch {
        // 锁已被清理或不存在
      }
    }
  });
}
