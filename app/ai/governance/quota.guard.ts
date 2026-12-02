import {
  CanActivate,
  ExecutionContext,
  HttpException,
  HttpStatus,
  Injectable,
  Optional,
} from '@nestjs/common';
import type { Request, Response } from 'express';
import { ConfigService } from '../../config/config.service';
import { loadMcpServerConfig } from '../mcp/internal/load-mcp-config';
import type { QuotaCheckResult } from './quota.interface';
import { QuotaService } from './quota.service';

const METERED_AI_ROUTE = /^\/api\/ai\/(?:agent\/(?:run(?:\/stream)?|runs)|chat(?:\/stream)?|skill\/[^/]+\/invoke)\/?$/i;
const MCP_ROUTE = /^\/api\/ai\/mcp\/?$/i;
const QUOTA_CHECKED = Symbol('QuotaGuardChecked');
export const QUOTA_ADMITTED = Symbol('QuotaAdmitted');

export function markQuotaAdmitted<T extends object>(target: T): T {
  (target as Record<symbol, unknown>)[QUOTA_ADMITTED] = true;
  return target;
}

export function isQuotaAdmitted(target: unknown): boolean {
  return Boolean(target && typeof target === 'object' && (target as Record<symbol, unknown>)[QUOTA_ADMITTED] === true);
}

export function createQuotaExceededException(
  decision: Extract<QuotaCheckResult, { allowed: false }>,
): HttpException {
  return new HttpException({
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

function extractSingleMcpToolCall(body: unknown): { toolName?: string } | 'batch' | null {
  if (Array.isArray(body)) {
    const toolCalls = body.filter(
      item => Boolean(item && typeof item === 'object' && !Array.isArray(item) && (item as { method?: unknown }).method === 'tools/call'),
    );
    if (toolCalls.length === 0) return null;
    if (toolCalls.length > 1) return 'batch';
    const params = (toolCalls[0] as { params?: unknown }).params;
    const rawName = params && typeof params === 'object' ? (params as { name?: unknown }).name : undefined;
    return { toolName: typeof rawName === 'string' && rawName.trim() ? rawName.trim() : undefined };
  }
  if (body && typeof body === 'object' && (body as { method?: unknown }).method === 'tools/call') {
    const params = (body as { params?: unknown }).params;
    const rawName = params && typeof params === 'object' ? (params as { name?: unknown }).name : undefined;
    return { toolName: typeof rawName === 'string' && rawName.trim() ? rawName.trim() : undefined };
  }
  return null;
}

/**
 * 租户限流与日配额守卫 (QuotaGuard)
 *
 * 挂载于全局 ApiSignGuard 之后，确保 request.agentRunAccess（scope / keyId / quota）已完成鉴权注入。
 * 对实际产生推理或能力调用的 POST 端点（含 MCP tools/call）执行限流与日预算预检，超限时返回标准 HTTP 429 与 Retry-After 头。
 */
@Injectable()
export class QuotaGuard implements CanActivate {
  constructor(
    private readonly quota: QuotaService,
    @Optional() private readonly config?: ConfigService,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const http = context.switchToHttp();
    const request = http.getRequest<Request & { [QUOTA_CHECKED]?: boolean; [QUOTA_ADMITTED]?: boolean }>();
    if (request[QUOTA_CHECKED]) {
      return true;
    }
    if (request.method.toUpperCase() !== 'POST') {
      return true;
    }

    const isMeteredRest = METERED_AI_ROUTE.test(request.path);
    const isMcp = !isMeteredRest && MCP_ROUTE.test(request.path);
    if (!isMeteredRest && !isMcp) {
      return true;
    }

    let agent: string | undefined;
    if (isMcp) {
      const mcpCall = extractSingleMcpToolCall(request.body);
      if (!mcpCall || mcpCall === 'batch') {
        // 非 tools/call（如 initialize/ping/list/read）免计配额；批量 tools/call 由 McpServerService 逐条执行准入校验
        return true;
      }
      if (mcpCall.toolName) {
        const agentPrefix = this.config ? loadMcpServerConfig(this.config).toolPrefix.agent : 'agent_';
        if (agentPrefix && mcpCall.toolName.startsWith(agentPrefix) && mcpCall.toolName.length > agentPrefix.length) {
          agent = mcpCall.toolName.slice(agentPrefix.length);
        }
      }
    } else {
      const rawAgent = (request.body as { agent?: unknown } | undefined)?.agent;
      agent = typeof rawAgent === 'string' && rawAgent.trim() ? rawAgent.trim() : undefined;
    }

    request[QUOTA_CHECKED] = true;

    const access = request.agentRunAccess;
    const decision = await this.quota.checkAndConsumeRequest({
      scope: access?.scope,
      keyId: access?.keyId,
      userId: access?.userId,
      agent,
      accessQuota: access?.quota,
    });

    if (decision.allowed) {
      markQuotaAdmitted(request);
      return true;
    }

    const response = http.getResponse<Response>();
    if (decision.retryAfterMs !== undefined && !response.headersSent) {
      response.setHeader('Retry-After', String(Math.max(1, Math.ceil(decision.retryAfterMs / 1000))));
    }

    throw createQuotaExceededException(decision);
  }
}
