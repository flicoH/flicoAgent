import { Module } from '@nestjs/common';
import { ConfigService } from '../../config/config.service';
import { DatabaseProvider } from '../../extend/database.provider';
import { ExtendModule } from '../../extend/extend.module';
import { JOB_STORE } from '../runtime/jobs/job-store';
import { TOOL_LEDGER_STORE } from '../tool/tool-ledger';
import { TraceService } from '../trace/trace.service';
import { TRIGGER_STORE } from '../trigger/trigger-store';
import {
  resolveJobStore,
  resolveMemoryStore,
  resolveToolLedgerStore,
  resolveTraceStore,
  resolveTriggerStore,
  resolveVectorStore,
} from './internal/load-store-config';
import { MEMORY_STORE, TRACE_STORE, VECTOR_STORE } from './store.interface';

/**
 * 存储模块 (StoreModule)
 *
 * 【职责】
 * 统一按配置装配 file / mysql / redis / use 工厂实现的 TRACE_STORE、VECTOR_STORE、MEMORY_STORE、
 * JOB_STORE、TOOL_LEDGER_STORE 与 TRIGGER_STORE，并导出 TraceService 供运行时与控制器使用。
 */
@Module({
  imports: [ExtendModule],
  providers: [
    {
      provide: TRACE_STORE,
      useFactory: (config: ConfigService, database: DatabaseProvider) => resolveTraceStore(config, database.knex, database.lockKnex),
      inject: [ConfigService, DatabaseProvider],
    },
    {
      provide: VECTOR_STORE,
      useFactory: (config: ConfigService, database: DatabaseProvider) => resolveVectorStore(config, database.knex),
      inject: [ConfigService, DatabaseProvider],
    },
    {
      provide: MEMORY_STORE,
      useFactory: (config: ConfigService, database: DatabaseProvider) => resolveMemoryStore(config, database.knex, database.lockKnex),
      inject: [ConfigService, DatabaseProvider],
    },
    {
      provide: JOB_STORE,
      useFactory: (config: ConfigService, database: DatabaseProvider) => resolveJobStore(config, database.knex),
      inject: [ConfigService, DatabaseProvider],
    },
    {
      provide: TOOL_LEDGER_STORE,
      useFactory: (config: ConfigService, database: DatabaseProvider) => resolveToolLedgerStore(config, database.knex),
      inject: [ConfigService, DatabaseProvider],
    },
    {
      provide: TRIGGER_STORE,
      useFactory: (config: ConfigService, database: DatabaseProvider) => resolveTriggerStore(config, database.knex),
      inject: [ConfigService, DatabaseProvider],
    },
    TraceService,
  ],
  exports: [
    TRACE_STORE,
    VECTOR_STORE,
    MEMORY_STORE,
    JOB_STORE,
    TOOL_LEDGER_STORE,
    TRIGGER_STORE,
    TraceService,
  ],
})
export class StoreModule {}
