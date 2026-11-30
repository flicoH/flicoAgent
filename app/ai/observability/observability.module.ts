import { Module } from '@nestjs/common';
import { TelemetryService } from './telemetry.service';

/**
 * OpenTelemetry 可观测性与聚合指标模块 (ObservabilityModule)
 */
@Module({
  providers: [TelemetryService],
  exports: [TelemetryService],
})
export class ObservabilityModule {}
