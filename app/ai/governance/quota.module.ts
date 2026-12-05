import { Module } from '@nestjs/common';
import { ConfigService } from '../../config/config.service';
import { AccessModule } from '../access/access.module';
import { QUOTA_STORE } from './quota.interface';
import { QuotaGuard, QuotaReservationInterceptor } from './quota.guard';
import { QuotaService } from './quota.service';
import { resolveQuotaStore } from './quota-store';

/**
 * 租户配额与限流治理模块 (QuotaModule)
 */
@Module({
  imports: [AccessModule],
  providers: [
    {
      provide: QUOTA_STORE,
      useFactory: (config: ConfigService) => resolveQuotaStore(config),
      inject: [ConfigService],
    },
    QuotaService,
    QuotaGuard,
    QuotaReservationInterceptor,
  ],
  exports: [QUOTA_STORE, QuotaService, QuotaGuard, QuotaReservationInterceptor],
})
export class QuotaModule {}
