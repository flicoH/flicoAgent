import { Module } from '@nestjs/common';
import { AccessController } from './access/access.controller';
import { AccessModule } from './access/access.module';
import { AgentModule } from './agent/agent.module';
import { AiController } from './ai.controller';
import { QuotaModule } from './governance/quota.module';
import { GuardrailModule } from './guardrail/guardrail.module';
import { McpModule } from './mcp/mcp.module';
import { MemoryModule } from './memory/memory.module';
import { RagController } from './rag/rag.controller';
import { RagModule } from './rag/rag.module';
import { RuntimeModule } from './runtime/runtime.module';
import { SkillModule } from './skill/skill.module';
import { StoreModule } from './store/store.module';
import { ToolModule } from './tool/tool.module';

/**
 * AI 核心聚合模块 (AiModule)
 */
@Module({
  imports: [
    StoreModule,
    SkillModule,
    ToolModule,
    McpModule,
    AgentModule,
    RuntimeModule,
    RagModule,
    MemoryModule,
    GuardrailModule,
    AccessModule,
    QuotaModule,
  ],
  controllers: [AiController, RagController, AccessController],
  exports: [AccessModule, QuotaModule],
})
export class AiModule {}
