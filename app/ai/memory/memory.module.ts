import { Module } from '@nestjs/common';
import { ConfigService } from '../../config/config.service';
import { DatabaseProvider } from '../../extend/database.provider';
import { ExtendModule } from '../../extend/extend.module';
import { GuardrailModule } from '../guardrail/guardrail.module';
import { StoreModule } from '../store/store.module';
import { CheckpointService } from './checkpoint.service';
import { LONG_TERM_MEMORY_STORE } from './long-term-memory.interface';
import { LongTermMemoryService } from './long-term-memory.service';
import { resolveLongTermMemoryStore } from './long-term-memory.store';
import { ThreadService } from './thread.service';

/**
 * 记忆与上下文管理模块 (MemoryModule)
 *
 * 【职责】
 * 组装多轮长会话上下文 ThreadService、状态快照 CheckpointService、
 * 以及跨会话长期记忆 LongTermMemoryService（User Profile），
 * 并向外导出供 Runtime (OrchestratorService) 及 AI 根模块消费。
 */
@Module({
  imports: [ExtendModule, StoreModule, GuardrailModule],
  providers: [
    ThreadService,
    CheckpointService,
    {
      provide: LONG_TERM_MEMORY_STORE,
      useFactory: (config: ConfigService, database: DatabaseProvider) =>
        resolveLongTermMemoryStore(config, database.knex),
      inject: [ConfigService, DatabaseProvider],
    },
    LongTermMemoryService,
  ],
  exports: [
    ThreadService,
    CheckpointService,
    LONG_TERM_MEMORY_STORE,
    LongTermMemoryService,
  ],
})
export class MemoryModule {}
