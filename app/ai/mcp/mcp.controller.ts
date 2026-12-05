import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  ForbiddenException,
  Get,
  HttpCode,
  HttpStatus,
  NotFoundException,
  Param,
  Post,
  Query,
  Req,
  Res,
} from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import type { Request, Response } from 'express';
import type { AgentRunAccess } from '../contracts';
import {
  attachQuotaReservation,
  isQuotaAdmitted,
  markQuotaAdmitted,
  takeQuotaReservation,
} from '../governance/quota.guard';
import { McpLoader } from './mcp.loader';
import { McpServerService } from './mcp-server.service';

interface McpHttpSession {
  id: string;
  scope?: string;
  expiresAt: number;
}

function containsInitialize(payload: unknown): boolean {
  if (Array.isArray(payload)) {
    return payload.some(item => Boolean(item && typeof item === 'object' && (item as { method?: unknown }).method === 'initialize'));
  }
  return Boolean(payload && typeof payload === 'object' && (payload as { method?: unknown }).method === 'initialize');
}

function extractRequestId(payload: unknown): number | string | null {
  if (payload && typeof payload === 'object' && !Array.isArray(payload)) {
    const id = (payload as { id?: unknown }).id;
    if (typeof id === 'string' || typeof id === 'number') {
      return id;
    }
  }
  return null;
}

function readHeader(request: Request, name: string): string | undefined {
  const raw = request.headers[name.toLowerCase()];
  if (typeof raw === 'string' && raw.trim()) {
    return raw.trim();
  }
  if (Array.isArray(raw) && typeof raw[0] === 'string' && raw[0].trim()) {
    return raw[0].trim();
  }
  return undefined;
}

/**
 * MCP 协议服务端与客户端运维控制器 (McpController)
 *
 * 【双职责】
 * 1. 反向 MCP Server（Streamable HTTP, MCP 2025-03-26）：
 *    - POST /api/ai/mcp：处理 JSON-RPC 请求/通知，签发并校验绑定 scope 的 mcp-session-id；
 *    - DELETE /api/ai/mcp：主动销毁 MCP Session；
 * 2. 外部 MCP Client 观测与操作 REST 接口：
 *    - GET  /api/ai/mcp/servers：查询已配置外部 MCP Server 实时状态与重连统计；
 *    - POST /api/ai/mcp/servers/:name/ping：执行心跳检测；
 *    - POST /api/ai/mcp/servers/:name/reconnect：手动重连外部 Server；
 *    - GET  /api/ai/mcp/resources & POST /api/ai/mcp/resources/read；
 *    - GET  /api/ai/mcp/prompts & POST /api/ai/mcp/prompts/get。
 */
@Controller('api/ai/mcp')
export class McpController {
  private readonly sessions = new Map<string, McpHttpSession>();

  constructor(
    private readonly loader: McpLoader,
    private readonly mcpServer: McpServerService,
  ) {}

  // ---------------------------------------------------------------------------
  // 1. 反向 MCP Server (Streamable HTTP)
  // ---------------------------------------------------------------------------

  @Post()
  async handleMcpPost(
    @Body() body: unknown,
    @Req() request: Request,
    @Res() response: Response,
  ): Promise<void> {
    if (!this.mcpServer.isEnabled()) {
      throw new NotFoundException('Reverse MCP server is disabled');
    }

    const admissionReservation = takeQuotaReservation(request);
    const access = isQuotaAdmitted(request)
      ? attachQuotaReservation(markQuotaAdmitted({ ...(request.agentRunAccess ?? {}) }), admissionReservation)
      : request.agentRunAccess;
    const config = this.mcpServer.getConfig();
    const now = Date.now();
    this.pruneExpiredSessions(now);

    const incomingSessionId = readHeader(request, 'mcp-session-id');
    const isInit = containsInitialize(body);

    if (incomingSessionId && !isInit) {
      const session = this.sessions.get(incomingSessionId);
      if (!session || session.expiresAt <= now || session.scope !== access?.scope) {
        this.sessions.delete(incomingSessionId);
        response.status(HttpStatus.NOT_FOUND).json({
          jsonrpc: '2.0',
          id: extractRequestId(body),
          error: {
            code: -32001,
            message: 'MCP session not found or expired',
          },
        });
        return;
      }
      session.expiresAt = now + config.sessionTtlMs;
      response.setHeader('mcp-session-id', session.id);
    }

    const rpcResponse = await this.mcpServer.handleMessage(body, access);

    if (isInit) {
      const sessionId = randomUUID();
      this.sessions.set(sessionId, {
        id: sessionId,
        scope: access?.scope,
        expiresAt: now + config.sessionTtlMs,
      });
      response.setHeader('mcp-session-id', sessionId);
    }

    if (rpcResponse === null) {
      response.status(HttpStatus.ACCEPTED).end();
      return;
    }

    const accept = (readHeader(request, 'accept') ?? '').toLowerCase();
    const prefersSseOnly = accept.includes('text/event-stream') && !accept.includes('application/json') && !accept.includes('*/*');
    if (prefersSseOnly) {
      response.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
      response.setHeader('Cache-Control', 'no-cache');
      response.status(HttpStatus.OK).send(`event: message\ndata: ${JSON.stringify(rpcResponse)}\n\n`);
      return;
    }

    response.status(HttpStatus.OK).json(rpcResponse);
  }

  @Delete()
  @HttpCode(HttpStatus.NO_CONTENT)
  deleteMcpSession(@Req() request: Request): void {
    if (!this.mcpServer.isEnabled()) {
      throw new NotFoundException('Reverse MCP server is disabled');
    }
    const sessionId = readHeader(request, 'mcp-session-id');
    if (!sessionId) {
      return;
    }
    const session = this.sessions.get(sessionId);
    if (session && session.scope === request.agentRunAccess?.scope) {
      this.sessions.delete(sessionId);
    }
  }

  // ---------------------------------------------------------------------------
  // 2. 外部 MCP Client 观测与 Resources/Prompts 管理端点
  // ---------------------------------------------------------------------------

  @Get('servers')
  listServers() {
    return {
      success: true as const,
      data: this.loader.listServers(),
    };
  }

  @Post('servers/:name/ping')
  @HttpCode(HttpStatus.OK)
  async pingServer(@Param('name') name: string) {
    this.requireClientOrThrow(name);
    const data = await this.loader.pingServer(name);
    return { success: true as const, data };
  }

  @Post('servers/:name/reconnect')
  @HttpCode(HttpStatus.OK)
  async reconnectServer(@Param('name') name: string, @Req() request?: Request) {
    this.assertWritePermission(request?.agentRunAccess);
    this.requireClientOrThrow(name);
    const data = await this.loader.reconnectServer(name);
    return { success: true as const, data };
  }

  @Post('servers/:name/refresh')
  @HttpCode(HttpStatus.OK)
  async refreshServerTools(@Param('name') name: string, @Req() request?: Request) {
    this.assertWritePermission(request?.agentRunAccess);
    this.requireClientOrThrow(name);
    const data = await this.loader.refreshServerTools(name);
    return { success: true as const, data };
  }

  @Get('resources')
  async listResources(@Query('server') rawServer?: unknown) {
    const server = typeof rawServer === 'string' && rawServer.trim() ? rawServer.trim() : undefined;
    if (server) {
      this.requireClientOrThrow(server);
    }
    const [resources, templates] = await Promise.all([
      this.loader.listResources(server),
      this.loader.listResourceTemplates(server),
    ]);
    return {
      success: true as const,
      data: { resources, templates },
    };
  }

  @Post('resources/read')
  @HttpCode(HttpStatus.OK)
  async readResource(@Body() body?: { server?: unknown; uri?: unknown }) {
    const server = typeof body?.server === 'string' ? body.server.trim() : '';
    const uri = typeof body?.uri === 'string' ? body.uri.trim() : '';
    if (!server || !uri) {
      throw new BadRequestException('server and uri are required');
    }
    this.requireClientOrThrow(server);
    const data = await this.loader.readResource(server, uri);
    return { success: true as const, data };
  }

  @Get('prompts')
  async listPrompts(@Query('server') rawServer?: unknown) {
    const server = typeof rawServer === 'string' && rawServer.trim() ? rawServer.trim() : undefined;
    if (server) {
      this.requireClientOrThrow(server);
    }
    const data = await this.loader.listPrompts(server);
    return { success: true as const, data };
  }

  @Post('prompts/get')
  @HttpCode(HttpStatus.OK)
  async getPrompt(@Body() body?: { server?: unknown; name?: unknown; arguments?: unknown }) {
    const server = typeof body?.server === 'string' ? body.server.trim() : '';
    const name = typeof body?.name === 'string' ? body.name.trim() : '';
    if (!server || !name) {
      throw new BadRequestException('server and name are required');
    }
    if (body?.arguments !== undefined && (!body.arguments || typeof body.arguments !== 'object' || Array.isArray(body.arguments))) {
      throw new BadRequestException('arguments must be an object');
    }
    this.requireClientOrThrow(server);
    let args: Record<string, string> | undefined;
    if (body?.arguments && typeof body.arguments === 'object') {
      args = {};
      for (const [k, v] of Object.entries(body.arguments as Record<string, unknown>)) {
        args[k] = typeof v === 'string' ? v : String(v ?? '');
      }
    }
    const data = await this.loader.getPrompt(server, name, args);
    return { success: true as const, data };
  }

  private requireClientOrThrow(name: string): void {
    if (!this.loader.getClient(name)) {
      throw new NotFoundException(`MCP server "${name}" is not registered`);
    }
  }

  private assertWritePermission(access?: AgentRunAccess): void {
    if (access?.admin === true || access?.ingest === true) {
      return;
    }
    throw new ForbiddenException('MCP reconnect operation requires admin or ingest permission');
  }

  private pruneExpiredSessions(now: number): void {
    for (const [id, session] of this.sessions.entries()) {
      if (session.expiresAt <= now) {
        this.sessions.delete(id);
      }
    }
  }
}
