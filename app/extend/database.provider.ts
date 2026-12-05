import { Injectable, OnModuleDestroy } from '@nestjs/common';
import knex from 'knex';
import { createDedicatedLockKnex, type DbLockPoolOptions } from '../ai/store/internal/db-lock';
import { ConfigService } from '../config/config.service';

export interface DatabasePoolInfo {
  hasBusinessPool: boolean;
  hasSeparateLockPool: boolean;
  businessPoolMax?: number;
  lockPoolMax?: number;
}

@Injectable()
export class DatabaseProvider implements OnModuleDestroy {
  readonly knex?: knex;
  readonly lockKnex?: knex;
  private readonly businessPoolMax?: number;
  private readonly lockPoolMax?: number;

  constructor(config: ConfigService) {
    const db = config.get<knex.Config & { lockPool?: boolean | DbLockPoolOptions }>('db');
    if (db) {
      const { lockPool: dbLockPool, ...knexConfig } = db;
      const pool = (knexConfig.pool ?? {}) as Record<string, unknown>;
      if (typeof pool.max === 'number' && pool.max >= 1) {
        this.businessPoolMax = Math.floor(pool.max);
      }
      this.knex = knex(knexConfig);

      const storeLockPool = config.get<boolean | DbLockPoolOptions>('ai.store.lockPool');
      const resolvedLockPool = storeLockPool ?? dbLockPool;
      if (resolvedLockPool) {
        const lockPoolObj = typeof resolvedLockPool === 'object' ? resolvedLockPool : {};
        this.lockPoolMax = typeof lockPoolObj.max === 'number' && lockPoolObj.max >= 1
          ? Math.floor(lockPoolObj.max)
          : 4;
        this.lockKnex = createDedicatedLockKnex(knexConfig, resolvedLockPool);
      }
    }
  }

  getPoolInfo(): DatabasePoolInfo {
    return {
      hasBusinessPool: Boolean(this.knex),
      hasSeparateLockPool: Boolean(this.lockKnex),
      ...(this.businessPoolMax !== undefined ? { businessPoolMax: this.businessPoolMax } : {}),
      ...(this.lockPoolMax !== undefined ? { lockPoolMax: this.lockPoolMax } : {}),
    };
  }

  async onModuleDestroy(): Promise<void> {
    await Promise.all([
      this.knex?.destroy(),
      this.lockKnex?.destroy(),
    ]);
  }
}
