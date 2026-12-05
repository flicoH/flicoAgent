import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  Post,
  Query,
  Req,
} from '@nestjs/common';
import type { RawBodyRequest } from '@nestjs/common';
import type { Request } from 'express';
import { TriggerService } from './trigger.service';
import type { CronTriggerConfig, WebhookTriggerConfig } from './trigger.interface';

@Controller('api/ai/triggers')
export class TriggerController {
  constructor(private readonly triggers: TriggerService) {}

  @Get()
  async list(@Req() request?: Request) {
    await this.triggers.syncFromStore();
    return {
      success: true as const,
      data: this.triggers.listTriggers(request?.agentRunAccess),
    };
  }

  @Get('executions')
  async executions(
    @Query('triggerId') triggerId?: unknown,
    @Query('limit') rawLimit?: unknown,
    @Req() request?: Request,
  ) {
    await this.triggers.syncFromStore();
    let limit = 50;
    if (rawLimit !== undefined && rawLimit !== '') {
      const parsed = Number(rawLimit);
      if (!Number.isInteger(parsed) || parsed < 1 || parsed > 500) {
        throw new BadRequestException('Invalid limit');
      }
      limit = parsed;
    }
    const access = request?.agentRunAccess;
    const data = this.triggers.listExecutions({
      scope: access?.scope,
      admin: access?.admin === true,
      ...(typeof triggerId === 'string' && triggerId.trim() ? { triggerId: triggerId.trim() } : {}),
      limit,
    });
    return { success: true as const, data };
  }

  @Post('cron')
  async upsertCron(@Body() body: CronTriggerConfig, @Req() request?: Request) {
    const data = await this.triggers.upsertCronTrigger(body, request?.agentRunAccess);
    await this.triggers.flushPersistence();
    return { success: true as const, data };
  }

  @Delete('cron/:id')
  async deleteCron(@Param('id') id: string, @Req() request?: Request) {
    const deleted = await this.triggers.deleteCronTrigger(id, request?.agentRunAccess);
    await this.triggers.flushPersistence();
    return { success: true as const, data: { id, deleted } };
  }

  @Post('cron/:id/fire')
  async fireCron(@Param('id') id: string, @Req() request?: Request) {
    const data = await this.triggers.fireCronTrigger(id, request?.agentRunAccess);
    await this.triggers.flushPersistence();
    return { success: true as const, data };
  }

  @Post('webhooks')
  async upsertWebhook(@Body() body: WebhookTriggerConfig, @Req() request?: Request) {
    const data = await this.triggers.upsertWebhookTrigger(body, request?.agentRunAccess);
    await this.triggers.flushPersistence();
    return { success: true as const, data };
  }

  @Delete('webhooks/:id')
  async deleteWebhook(@Param('id') id: string, @Req() request?: Request) {
    const deleted = await this.triggers.deleteWebhookTrigger(id, request?.agentRunAccess);
    await this.triggers.flushPersistence();
    return { success: true as const, data: { id, deleted } };
  }

  @Post('webhooks/:id')
  @HttpCode(HttpStatus.ACCEPTED)
  async invokeWebhook(
    @Param('id') id: string,
    @Body() payload: unknown,
    @Req() request: RawBodyRequest<Request>,
  ) {
    const result = await this.triggers.handleWebhook(
      id,
      payload,
      request.rawBody,
      request.headers as Record<string, string | string[] | undefined>,
      request.agentRunAccess,
    );
    await this.triggers.flushPersistence();
    return {
      success: true as const,
      data: result.execution,
      ...(result.output !== undefined ? { output: result.output } : {}),
    };
  }
}
