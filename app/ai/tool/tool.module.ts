import { Module } from '@nestjs/common';
import { GuardrailModule } from '../guardrail/guardrail.module';
import { SkillModule } from '../skill/skill.module';
import { StoreModule } from '../store/store.module';
import { ExecutorService } from './executor.service';
import { ToolRegistryService } from './tool-registry.service';

/**
 * 通用工具模块 (ToolModule)
 */
@Module({
  imports: [SkillModule, GuardrailModule, StoreModule],
  providers: [ToolRegistryService, ExecutorService],
  exports: [ToolRegistryService, ExecutorService],
})
export class ToolModule {}
