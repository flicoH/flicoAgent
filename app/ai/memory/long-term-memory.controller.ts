import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  ForbiddenException,
  Get,
  NotFoundException,
  Param,
  Post,
  Query,
  Req,
} from '@nestjs/common';
import type { Request } from 'express';
import type { UserMemoryCategory } from './long-term-memory.interface';
import { LongTermMemoryService } from './long-term-memory.service';

const USER_ID_PATTERN = /^[a-zA-Z0-9_.:@-]{1,128}$/;
const VALID_CATEGORIES = new Set<UserMemoryCategory>([
  'preference',
  'profile',
  'constraint',
  'fact',
  'goal',
]);

function resolveTargetUserId(request: Request | undefined, requestedUserId: unknown): string {
  const access = request?.agentRunAccess;
  const queryUser = typeof requestedUserId === 'string' && requestedUserId.trim()
    ? requestedUserId.trim()
    : undefined;

  if (queryUser && !USER_ID_PATTERN.test(queryUser)) {
    throw new BadRequestException('Invalid userId');
  }

  if (access?.userId) {
    if (queryUser && queryUser !== access.userId && access.admin !== true) {
      throw new ForbiddenException('Cannot access another user long-term memory profile');
    }
    return queryUser ?? access.userId;
  }

  if (queryUser) {
    return queryUser;
  }

  if (access?.keyId) {
    return access.keyId;
  }

  throw new BadRequestException('userId is required');
}

@Controller('api/ai/memory')
export class LongTermMemoryController {
  constructor(private readonly longTerm: LongTermMemoryService) {}

  @Get('profile')
  async getProfile(@Query('userId') userId?: unknown, @Req() request?: Request) {
    const targetUserId = resolveTargetUserId(request, userId);
    const scope = request?.agentRunAccess?.scope;
    const profile = await this.longTerm.getProfile(scope, targetUserId);
    return {
      success: true as const,
      data: profile
        ? {
          userId: profile.userId,
          facts: profile.facts,
          ...(profile.summary ? { summary: profile.summary } : {}),
          createdAt: profile.createdAt,
          updatedAt: profile.updatedAt,
        }
        : {
          userId: targetUserId,
          facts: [],
        },
    };
  }

  @Post('profile/facts')
  async upsertFact(
    @Body() body: {
      userId?: unknown;
      category?: unknown;
      content?: unknown;
      confidence?: unknown;
    },
    @Req() request?: Request,
  ) {
    if (!body || typeof body !== 'object') {
      throw new BadRequestException('Invalid request body');
    }
    const targetUserId = resolveTargetUserId(request, body.userId);
    const rawCategory = typeof body.category === 'string' ? body.category.trim().toLowerCase() : 'fact';
    if (!VALID_CATEGORIES.has(rawCategory as UserMemoryCategory)) {
      throw new BadRequestException('Invalid category');
    }
    if (typeof body.content !== 'string' || !body.content.trim() || body.content.length > 500) {
      throw new BadRequestException('content must be a non-empty string up to 500 characters');
    }
    let confidence: number | undefined;
    if (body.confidence !== undefined) {
      if (typeof body.confidence !== 'number' || !Number.isFinite(body.confidence) || body.confidence < 0 || body.confidence > 1) {
        throw new BadRequestException('confidence must be a number between 0 and 1');
      }
      confidence = body.confidence;
    }

    const fact = await this.longTerm.upsertFact({
      scope: request?.agentRunAccess?.scope,
      userId: targetUserId,
      category: rawCategory as UserMemoryCategory,
      content: body.content.trim(),
      confidence,
    });
    return { success: true as const, data: fact };
  }

  @Delete('profile/facts/:factId')
  async deleteFact(
    @Param('factId') factId: string,
    @Query('userId') userId?: unknown,
    @Req() request?: Request,
  ) {
    const targetUserId = resolveTargetUserId(request, userId);
    const deleted = await this.longTerm.deleteFact(request?.agentRunAccess?.scope, targetUserId, factId);
    if (!deleted) {
      throw new NotFoundException(`Memory fact "${factId}" does not exist`);
    }
    return { success: true as const, data: { factId, deleted: true } };
  }

  @Delete('profile')
  async clearProfile(@Query('userId') userId?: unknown, @Req() request?: Request) {
    const targetUserId = resolveTargetUserId(request, userId);
    await this.longTerm.clearProfile(request?.agentRunAccess?.scope, targetUserId);
    return { success: true as const, data: { userId: targetUserId, cleared: true } };
  }

  @Get('profiles')
  async listProfiles(
    @Query('offset') rawOffset?: unknown,
    @Query('limit') rawLimit?: unknown,
    @Req() request?: Request,
  ) {
    const access = request?.agentRunAccess;
    if (access && access.admin !== true) {
      throw new ForbiddenException('Listing user memory profiles requires admin permission');
    }
    const offset = rawOffset !== undefined && rawOffset !== '' ? Number(rawOffset) : 0;
    const limit = rawLimit !== undefined && rawLimit !== '' ? Number(rawLimit) : 50;
    if (!Number.isInteger(offset) || offset < 0 || !Number.isInteger(limit) || limit < 1 || limit > 200) {
      throw new BadRequestException('Invalid pagination parameters');
    }
    const data = await this.longTerm.listProfiles(access?.scope, offset, limit);
    return { success: true as const, data };
  }
}
