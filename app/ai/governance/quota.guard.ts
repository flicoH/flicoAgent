import {
  CanActivate,
  ExecutionContext,
  HttpException,
  HttpStatus,
  Injectable,
} from '@nestjs/common';
import type { Request, Response } from 'express';
import { QuotaService } from './quota.service';

const METERED_AI_ROUTE = /^\/api\/ai\/(?:agent\/(?:run(?:\/stream)?|runs)|chat(?:\/stream)?|skill\/[^/]+\/invoke)\/?$/i;
const QUOTA_CHECKED = Symbol('QuotaGuardChecked');

/**
 * 租户限流与日配额守卫 (QuotaGuard)
 *
 * 挂载于全局 ApiSignGuard 之后，确保 request.agentRunAccess（scope / keyId / quota）已完成鉴权注入。
 * 仅对实际产生推理或能力调用的 POST 端点执行限流与日预算预检，超限时返回标准 HTTP 429 与 Retry-After 头。
 */
@Injectable()
export class QuotaGuard implements CanActivate {
  constructor(private readonly quota: QuotaService) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const http = context.switchToHttp();
    const request = http.getRequest<Request & { [QUOTA_CHECKED]?: boolean }>();
    if (request[QUOTA_CHECKED]) {
      return true;
    }
    if (request.method.toUpperCase() !== 'POST' || !METERED_AI_ROUTE.test(request.path)) {
      return true;
    }
    request[QUOTA_CHECKED] = true;

    const access = request.agentRunAccess;
    const rawAgent = (request.body as { agent?: unknown } | undefined)?.agent;
    const agent = typeof rawAgent === 'string' && rawAgent.trim() ? rawAgent.trim() : undefined;

    const decision = await this.quota.checkAndConsumeRequest({
      scope: access?.scope,
      keyId: access?.keyId,
      userId: access?.userId,
      agent,
      accessQuota: access?.quota,
    });

    if (decision.allowed) {
      return true;
    }

    const response = http.getResponse<Response>();
    if (decision.retryAfterMs !== undefined && !response.headersSent) {
      response.setHeader('Retry-After', String(Math.max(1, Math.ceil(decision.retryAfterMs / 1000))));
    }

    throw new HttpException({
      success: false,
      code: decision.code,
      message: decision.message,
      metric: decision.metric,
      limit: decision.limit,
      current: decision.current,
      ...(decision.retryAfterMs !== undefined ? { retryAfterMs: decision.retryAfterMs } : {}),
      ...(decision.resetAt ? { resetAt: decision.resetAt } : {}),
    }, HttpStatus.TOO_MANY_REQUESTS);
  }
}
