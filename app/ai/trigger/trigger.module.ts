import { Module } from '@nestjs/common';
import { RuntimeModule } from '../runtime/runtime.module';
import { StoreModule } from '../store/store.module';
import { TriggerService } from './trigger.service';

/**
 * 定时与 Webhook 事件触发模块 (TriggerModule)
 */
@Module({
  imports: [RuntimeModule, StoreModule],
  providers: [TriggerService],
  exports: [TriggerService],
})
export class TriggerModule {}
