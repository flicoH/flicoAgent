import { Module } from '@nestjs/common';
import { ConfigService } from '../../config/config.service';
import { DatabaseProvider } from '../../extend/database.provider';
import { ExtendModule } from '../../extend/extend.module';
import { AccessControlService } from './access-control.service';
import { ACCESS_POLICY_STORE } from './access-policy.interface';
import { resolveAccessPolicyStore } from './access-policy-store';

/**
 * 双模式多用户 / 多租户访问控制模块 (AccessModule)
 *
 * 仅提供与导出 ACCESS_POLICY_STORE 与 AccessControlService；
 * AccessController 挂载于 AiModule 以安全注入 QuotaService，避免模块循环依赖。
 */
@Module({
  imports: [ExtendModule],
  providers: [
    {
      provide: ACCESS_POLICY_STORE,
      useFactory: (config: ConfigService, db?: DatabaseProvider) => resolveAccessPolicyStore(config, db?.knex),
      inject: [ConfigService, { token: DatabaseProvider, optional: true }],
    },
    AccessControlService,
  ],
  exports: [ACCESS_POLICY_STORE, AccessControlService],
})
export class AccessModule {}
