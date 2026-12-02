import {
  BadRequestException,
  Controller,
  ForbiddenException,
  Get,
  Header,
  Post,
  Query,
  Req,
} from '@nestjs/common';
import type { Request } from 'express';
import { TelemetryService } from './telemetry.service';

@Controller('api/ai/observability')
export class ObservabilityController {
  constructor(private readonly telemetry: TelemetryService) {}

  @Get('metrics')
  async metrics(@Req() request?: Request) {
    await this.telemetry.reconcileWaitingRuns();
    const scope = request?.agentRunAccess?.admin ? undefined : request?.agentRunAccess?.scope;
    return {
      success: true as const,
      data: this.telemetry.getMetrics(scope),
    };
  }

  @Get('prometheus')
  @Header('Content-Type', 'text/plain; version=0.0.4; charset=utf-8')
  async prometheus(@Req() request?: Request): Promise<string> {
    await this.telemetry.reconcileWaitingRuns();
    const scope = request?.agentRunAccess?.admin ? undefined : request?.agentRunAccess?.scope;
    return this.telemetry.renderPrometheus(scope);
  }

  @Get('spans')
  spans(
    @Query('limit') rawLimit?: unknown,
    @Query('traceId') traceId?: unknown,
    @Query('runId') runId?: unknown,
    @Req() request?: Request,
  ) {
    let limit = 50;
    if (rawLimit !== undefined && rawLimit !== '') {
      const parsed = Number(rawLimit);
      if (!Number.isInteger(parsed) || parsed < 1 || parsed > 500) {
        throw new BadRequestException('Invalid limit');
      }
      limit = parsed;
    }
    const scope = request?.agentRunAccess?.admin ? undefined : request?.agentRunAccess?.scope;
    const data = this.telemetry.listRecentSpans({
      scope,
      limit,
      ...(typeof traceId === 'string' && traceId.trim() ? { traceId: traceId.trim() } : {}),
      ...(typeof runId === 'string' && runId.trim() ? { runId: runId.trim() } : {}),
    });
    return { success: true as const, data };
  }

  @Post('flush')
  async flush(@Req() request?: Request) {
    const access = request?.agentRunAccess;
    if (access && access.admin !== true && access.ingest !== true) {
      throw new ForbiddenException('Flushing observability spans requires admin or ingest permission');
    }
    await this.telemetry.flush();
    return { success: true as const, data: { flushed: true } };
  }
}
