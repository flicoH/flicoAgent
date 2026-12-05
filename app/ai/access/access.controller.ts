import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  ForbiddenException,
  Get,
  HttpCode,
  HttpStatus,
  Optional,
  Param,
  Patch,
  Post,
  Query,
  Req,
} from '@nestjs/common';
import type { Request } from 'express';
import type { AccessSubjectType, BusinessIdentity } from '../contracts';
import { QuotaService } from '../governance/quota.service';
import { quotaUserSubject } from '../governance/quota.interface';
import {
  AccessControlService,
  type CreateApiKeyInput,
  type CreateBindingInput,
  type UpdateApiKeyInput,
  type UpdateBindingInput,
  type UpsertScopeInput,
} from './access-control.service';

@Controller('api/ai/access')
export class AccessController {
  constructor(
    private readonly accessControl: AccessControlService,
    @Optional() private readonly quota?: QuotaService,
  ) {}

  private async ensureAdmin(request?: Request): Promise<void> {
    if (!this.accessControl.isManagementEnabled()) {
      throw new ForbiddenException('Access management API is disabled');
    }
    if (request?.agentRunAccess?.admin === true) {
      return;
    }
    if (await this.accessControl.isLocalAdminBypassAllowed(request)) {
      return;
    }
    throw new ForbiddenException('Admin permission is required for access management');
  }

  /**
   * 返回当前调用方身份、权限位与是否具备管理台访问资格（供 E10 头部与鉴权抽屉展示）
   */
  @Get('me')
  async me(@Req() request?: Request) {
    const access = request?.agentRunAccess;
    const localAdminBypass = !access?.admin && await this.accessControl.isLocalAdminBypassAllowed(request);
    const canManage = this.accessControl.isManagementEnabled()
      && (access?.admin === true || localAdminBypass);

    let authMode: 'hmac' | 'session' | 'local' = 'local';
    if (access?.keyId) {
      authMode = 'hmac';
    } else if (access?.scope || access?.userId) {
      authMode = 'session';
    }

    return {
      success: true as const,
      data: {
        authMode,
        scope: access?.scope ?? null,
        keyId: access?.keyId ?? null,
        userId: access?.userId ?? null,
        roles: access?.roles ? [...access.roles] : [],
        department: access?.department ?? null,
        admin: access?.admin === true,
        canManage,
        localAdminBypass,
        permissions: {
          agents: access?.agents ? [...access.agents] : null,
          skills: access?.skills ? [...access.skills] : null,
          ragRead: access?.ragRead === true,
          ingest: access?.ingest === true,
          approve: access?.approve === true,
        },
        ...(access?.ragFilter ? { ragFilter: access.ragFilter } : {}),
        ...(access?.quota ? { quota: access.quota } : {}),
      },
    };
  }

  /**
   * 汇总租户策略、API Key（静态+动态）、业务账号/角色绑定与当日实时配额用量
   */
  @Get('overview')
  async overview(@Req() request?: Request) {
    await this.ensureAdmin(request);
    const [scopes, keys, bindings, summary] = await Promise.all([
      this.accessControl.listScopes(),
      this.accessControl.listKeys(),
      this.accessControl.listBindings(),
      this.accessControl.getPublicConfigSummary(),
    ]);

    const subjects = new Set<string>();
    for (const s of scopes) subjects.add(`scope:${s.scope}`);
    for (const k of keys) {
      subjects.add(`key:${k.keyId}`);
      subjects.add(`scope:${k.scope}`);
    }
    for (const b of bindings) {
      if (b.subjectType === 'user') subjects.add(quotaUserSubject(b.scope, b.subjectId));
      if (b.scope) subjects.add(`scope:${b.scope}`);
    }

    const usageBySubject: Record<string, { tokens: number; cost: number; requests: number }> = {};
    if (this.quota && subjects.size > 0) {
      const entries = await Promise.all(
        [...subjects].map(async subject => [subject, await this.quota!.getUsageForSubject(subject)] as const),
      );
      for (const [subject, usage] of entries) {
        usageBySubject[subject] = usage;
      }
    }

    return {
      success: true as const,
      data: {
        summary,
        scopes,
        keys,
        bindings,
        usageBySubject,
      },
    };
  }

  // ==================== 租户（Scope）策略 ====================

  @Get('scopes')
  async listScopes(@Req() request?: Request) {
    await this.ensureAdmin(request);
    const data = await this.accessControl.listScopes();
    return { success: true as const, data };
  }

  @Post('scopes')
  async createOrUpdateScope(@Body() body: UpsertScopeInput, @Req() request?: Request) {
    await this.ensureAdmin(request);
    if (!body || typeof body !== 'object') {
      throw new BadRequestException('Request body is required');
    }
    const data = await this.accessControl.upsertScope(body);
    return { success: true as const, data };
  }

  @Patch('scopes/:scope')
  async patchScope(
    @Param('scope') scope: string,
    @Body() body: Omit<UpsertScopeInput, 'scope'>,
    @Req() request?: Request,
  ) {
    await this.ensureAdmin(request);
    if (!body || typeof body !== 'object') {
      throw new BadRequestException('Request body is required');
    }
    const data = await this.accessControl.upsertScope({ ...body, scope });
    return { success: true as const, data };
  }

  @Delete('scopes/:scope')
  async removeScope(@Param('scope') scope: string, @Req() request?: Request) {
    await this.ensureAdmin(request);
    const data = await this.accessControl.deleteScope(scope);
    return { success: true as const, data };
  }

  // ==================== 模式 A：API Key 管理 ====================

  @Get('keys')
  async listKeys(@Req() request?: Request) {
    await this.ensureAdmin(request);
    const data = await this.accessControl.listKeys();
    return { success: true as const, data };
  }

  @Post('keys')
  async createKey(@Body() body: CreateApiKeyInput, @Req() request?: Request) {
    await this.ensureAdmin(request);
    if (!body || typeof body !== 'object') {
      throw new BadRequestException('Request body is required');
    }
    const data = await this.accessControl.createKey(body);
    return { success: true as const, data };
  }

  @Patch('keys/:keyId')
  async updateKey(
    @Param('keyId') keyId: string,
    @Body() body: UpdateApiKeyInput,
    @Req() request?: Request,
  ) {
    await this.ensureAdmin(request);
    if (!body || typeof body !== 'object') {
      throw new BadRequestException('Request body is required');
    }
    const data = await this.accessControl.updateKey(keyId, body);
    return { success: true as const, data };
  }

  @Post('keys/:keyId/rotate')
  @HttpCode(HttpStatus.OK)
  async rotateKey(
    @Param('keyId') keyId: string,
    @Body() body?: { secret?: string },
    @Req() request?: Request,
  ) {
    await this.ensureAdmin(request);
    const data = await this.accessControl.rotateKeySecret(keyId, body?.secret);
    return { success: true as const, data };
  }

  @Delete('keys/:keyId')
  async deleteKey(@Param('keyId') keyId: string, @Req() request?: Request) {
    await this.ensureAdmin(request);
    const data = await this.accessControl.deleteKey(keyId);
    return { success: true as const, data };
  }

  // ==================== 模式 B：业务账号 / 角色 / 部门绑定 ====================

  @Get('bindings')
  async listBindings(
    @Query('subjectType') subjectType?: string,
    @Query('scope') scope?: string,
    @Req() request?: Request,
  ) {
    await this.ensureAdmin(request);
    const validType = subjectType === 'user' || subjectType === 'role' || subjectType === 'department'
      ? (subjectType as AccessSubjectType)
      : undefined;
    const data = await this.accessControl.listBindings({
      ...(validType ? { subjectType: validType } : {}),
      ...(scope?.trim() ? { scope: scope.trim() } : {}),
    });
    return { success: true as const, data };
  }

  @Post('bindings')
  async createBinding(@Body() body: CreateBindingInput, @Req() request?: Request) {
    await this.ensureAdmin(request);
    if (!body || typeof body !== 'object') {
      throw new BadRequestException('Request body is required');
    }
    const data = await this.accessControl.createBinding(body);
    return { success: true as const, data };
  }

  @Patch('bindings/:id')
  async updateBinding(
    @Param('id') id: string,
    @Body() body: UpdateBindingInput,
    @Req() request?: Request,
  ) {
    await this.ensureAdmin(request);
    if (!body || typeof body !== 'object') {
      throw new BadRequestException('Request body is required');
    }
    const data = await this.accessControl.updateBinding(id, body);
    return { success: true as const, data };
  }

  @Delete('bindings/:id')
  async deleteBinding(@Param('id') id: string, @Req() request?: Request) {
    await this.ensureAdmin(request);
    const data = await this.accessControl.deleteBinding(id);
    return { success: true as const, data };
  }

  // ==================== 权限与配额模拟器 ====================

  @Post('preview')
  @HttpCode(HttpStatus.OK)
  async preview(
    @Body() body: { mode?: 'key' | 'user'; keyId?: string; identity?: BusinessIdentity },
    @Req() request?: Request,
  ) {
    await this.ensureAdmin(request);
    if (!body || (body.mode !== 'key' && body.mode !== 'user')) {
      throw new BadRequestException('mode ("key" | "user") is required');
    }
    const data = await this.accessControl.previewEffectiveAccess({
      mode: body.mode,
      keyId: body.keyId,
      identity: body.identity,
    });
    return { success: true as const, data };
  }
}
