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
  Patch,
  Post,
  Query,
  Req,
} from '@nestjs/common';
import type { Request } from 'express';
import { citationChunk, retrievalOutput } from './citations';
import { normalizeRagFilters, validateRagFilter } from './internal/metadata-filter';
import { normalizeTags, validateTagRule } from './internal/tagger';
import type { RagFilter, TagRule } from './rag.interface';
import { RagDirectoryNotFound } from './rag-source';
import { RetrieverService } from './retriever.service';

function checkAccess(request: Request, write = false): void {
  const access = request.agentRunAccess;
  if (access?.ingest === true || (!write && access?.ragRead === true)) return;
  throw new ForbiddenException('RAG operation is not allowed');
}

function requiredText(value: unknown, field: string, maxLength: number): string {
  if (typeof value !== 'string' || !value.trim() || value.length > maxLength) {
    throw new BadRequestException(`Invalid ${field}`);
  }
  return value;
}

function optionalText(value: unknown, field: string, maxLength: number): string | undefined {
  if (value === undefined || value === null || value === '') return undefined;
  if (typeof value !== 'string' || value.length > maxLength) {
    throw new BadRequestException(`Invalid ${field}`);
  }
  return value.trim() || undefined;
}

function parseIntQuery(raw: unknown, fallback: number, min: number, max: number, field: string): number {
  if (raw === undefined || raw === null || raw === '') return fallback;
  const num = typeof raw === 'number' ? raw : Number(String(raw).trim());
  if (!Number.isInteger(num) || num < min || num > max) {
    throw new BadRequestException(`Invalid ${field}`);
  }
  return num;
}

function parseTagMode(raw: unknown): 'set' | 'add' | 'remove' {
  if (raw === undefined) return 'set';
  if (raw === 'set' || raw === 'add' || raw === 'remove') return raw;
  throw new BadRequestException('Invalid mode (expected "set", "add", or "remove")');
}

function parseTagList(raw: unknown, allowEmpty: boolean): string[] {
  if (!Array.isArray(raw) || raw.length > 64 || raw.some(item => typeof item !== 'string' || item.length > 128)) {
    throw new BadRequestException('Invalid tags array');
  }
  const normalized = normalizeTags(raw, { limit: 64 });
  if (!allowEmpty && normalized.length === 0) {
    throw new BadRequestException('tags must contain at least one non-empty tag');
  }
  return normalized;
}

@Controller('api/ai/rag')
export class RagController {
  constructor(private readonly retriever: RetrieverService) {}

  @Get('documents')
  async documents(@Req() request: Request, @Query('includeMeta') includeMeta?: unknown) {
    checkAccess(request);
    const access = request.agentRunAccess;
    const options = {
      scope: access?.scope,
      ...(access?.ragFilter ? { filter: access.ragFilter } : {}),
    };
    if (includeMeta === 'true' || includeMeta === '1') {
      const data = await this.retriever.listDocumentsWithMeta(undefined, options);
      return { success: true as const, data };
    }
    const data = await this.retriever.listDocuments(undefined, options);
    return { success: true as const, data };
  }

  @Post('documents')
  async upsertDocument(
    @Req() request: Request,
    @Body() body?: {
      docId?: unknown;
      content?: unknown;
      contentBase64?: unknown;
      filename?: unknown;
      mimeType?: unknown;
      metadata?: unknown;
      tags?: unknown;
      autoTag?: unknown;
      persistSource?: unknown;
    },
  ) {
    checkAccess(request, true);
    const docId = requiredText(body?.docId, 'docId', 512).trim();
    const hasContent = typeof body?.content === 'string';
    const hasBase64 = typeof body?.contentBase64 === 'string';
    if (hasContent === hasBase64) {
      throw new BadRequestException('Provide exactly one of "content" or "contentBase64"');
    }

    const filename = optionalText(body?.filename, 'filename', 512);
    const mimeType = optionalText(body?.mimeType, 'mimeType', 256);

    let metadata: Record<string, unknown> | undefined;
    if (body?.metadata !== undefined) {
      if (!body.metadata || typeof body.metadata !== 'object' || Array.isArray(body.metadata)) {
        throw new BadRequestException('Invalid metadata');
      }
      metadata = body.metadata as Record<string, unknown>;
    }

    let tags: string[] | undefined;
    if (body?.tags !== undefined) {
      tags = parseTagList(body.tags, true);
    }

    let autoTag: { rules?: boolean; llm?: boolean } | undefined;
    if (body?.autoTag !== undefined) {
      if (!body.autoTag || typeof body.autoTag !== 'object' || Array.isArray(body.autoTag)) {
        throw new BadRequestException('Invalid autoTag');
      }
      const rawAuto = body.autoTag as Record<string, unknown>;
      if (rawAuto.rules !== undefined && typeof rawAuto.rules !== 'boolean') {
        throw new BadRequestException('Invalid autoTag.rules');
      }
      if (rawAuto.llm !== undefined && typeof rawAuto.llm !== 'boolean') {
        throw new BadRequestException('Invalid autoTag.llm');
      }
      autoTag = {
        ...(rawAuto.rules !== undefined ? { rules: rawAuto.rules } : {}),
        ...(rawAuto.llm !== undefined ? { llm: rawAuto.llm } : {}),
      };
    }

    if (body?.persistSource !== undefined && typeof body.persistSource !== 'boolean') {
      throw new BadRequestException('Invalid persistSource');
    }

    const access = request.agentRunAccess;
    try {
      const data = await this.retriever.upsertDocument(
        {
          docId,
          ...(hasContent ? { content: body!.content as string } : {}),
          ...(hasBase64 ? { contentBase64: body!.contentBase64 as string } : {}),
          ...(filename ? { filename } : {}),
          ...(mimeType ? { mimeType } : {}),
          ...(metadata ? { metadata } : {}),
          ...(tags ? { tags } : {}),
          ...(autoTag ? { autoTag } : {}),
          ...(body?.persistSource === true ? { persistSource: true } : {}),
        },
        {
          scope: access?.scope,
          ...(access?.ragFilter ? { filter: access.ragFilter } : {}),
        },
      );
      return { success: true as const, data };
    } catch (error) {
      if (error instanceof ForbiddenException) throw error;
      throw new BadRequestException(error instanceof Error ? error.message : 'Failed to ingest document');
    }
  }

  @Delete('documents')
  async deleteDocument(@Req() request: Request, @Body() body?: { docId?: unknown }) {
    checkAccess(request, true);
    const docId = requiredText(body?.docId, 'docId', 1024);
    const access = request.agentRunAccess;
    const removed = await this.retriever.deleteDocument(undefined, docId, {
      scope: access?.scope,
      ...(access?.ragFilter ? { filter: access.ragFilter } : {}),
    });
    if (!removed) throw new NotFoundException('Indexed document not found');
    return { success: true as const, data: { docId, removed } };
  }

  @Patch('documents/tags')
  async updateDocumentTags(
    @Req() request: Request,
    @Body() body?: { docId?: unknown; mode?: unknown; tags?: unknown },
  ) {
    checkAccess(request, true);
    const docId = requiredText(body?.docId, 'docId', 1024).trim();
    const mode = parseTagMode(body?.mode);
    const tags = parseTagList(body?.tags, mode === 'set');
    const access = request.agentRunAccess;
    const data = await this.retriever.updateDocumentTags(undefined, docId, mode, tags, {
      scope: access?.scope,
      ...(access?.ragFilter ? { filter: access.ragFilter } : {}),
    });
    if (!data.updatedChunks) {
      throw new NotFoundException('Indexed document not found');
    }
    return { success: true as const, data };
  }

  @Post('rebuild')
  async rebuild(@Req() request: Request) {
    checkAccess(request, true);
    const access = request.agentRunAccess;
    try {
      const data = await this.retriever.rebuild(undefined, {
        scope: access?.scope,
        ...(access?.ragFilter ? { filter: access.ragFilter } : {}),
        ...(access?.admin === true ? { admin: true } : {}),
      });
      return { success: true as const, data };
    } catch (error) {
      if (error instanceof RagDirectoryNotFound) throw new NotFoundException(error.message);
      throw error;
    }
  }

  @Post('rebuild/async')
  @HttpCode(HttpStatus.ACCEPTED)
  async rebuildAsync(@Req() request: Request) {
    checkAccess(request, true);
    const access = request.agentRunAccess;
    const data = this.retriever.startRebuildJob(undefined, {
      scope: access?.scope,
      ...(access?.ragFilter ? { filter: access.ragFilter } : {}),
      ...(access?.admin === true ? { admin: true } : {}),
    });
    return { success: true as const, data };
  }

  @Get('rebuild/jobs')
  async listRebuildJobs(@Req() request: Request) {
    checkAccess(request);
    const access = request.agentRunAccess;
    return {
      success: true as const,
      data: this.retriever.listRebuildJobs({
        scope: access?.scope,
        ...(access?.ragFilter ? { filter: access.ragFilter } : {}),
        ...(access?.admin === true ? { admin: true } : {}),
      }),
    };
  }

  @Get('rebuild/jobs/:jobId')
  async getRebuildJob(@Req() request: Request, @Param('jobId') jobId: string) {
    checkAccess(request);
    const access = request.agentRunAccess;
    const job = this.retriever.getRebuildJob(requiredText(jobId, 'jobId', 128), {
      scope: access?.scope,
      ...(access?.ragFilter ? { filter: access.ragFilter } : {}),
      ...(access?.admin === true ? { admin: true } : {}),
    });
    if (!job) throw new NotFoundException('Rebuild job not found');
    return { success: true as const, data: job };
  }

  @Post('preview')
  async preview(@Req() request: Request, @Body() body?: { query?: unknown; topK?: unknown; filter?: unknown }) {
    checkAccess(request);
    const query = requiredText(body?.query, 'query', 4096).trim();
    const topK = body?.topK;
    if (topK !== undefined && (typeof topK !== 'number' || !Number.isInteger(topK) || topK < 1 || topK > 100)) {
      throw new BadRequestException('Invalid topK');
    }
    let userFilter: RagFilter | undefined;
    if (body?.filter !== undefined) {
      try {
        userFilter = validateRagFilter(body.filter);
      } catch (error) {
        throw new BadRequestException(error instanceof Error ? error.message : 'Invalid filter');
      }
    }
    const access = request.agentRunAccess;
    const combinedFilters = normalizeRagFilters([access?.ragFilter, userFilter]);
    const { hits } = await this.retriever.preview(undefined, query, topK, {
      scope: access?.scope,
      ...(combinedFilters.length ? { filter: combinedFilters } : {}),
    });
    return { success: true as const, data: retrievalOutput(hits) };
  }

  @Get('chunk')
  async chunk(@Req() request: Request, @Query('id') id?: unknown) {
    checkAccess(request);
    const access = request.agentRunAccess;
    const chunk = await this.retriever.loadChunk(undefined, requiredText(id, 'id', 4096), {
      scope: access?.scope,
      ...(access?.ragFilter ? { filter: access.ragFilter } : {}),
    });
    if (!chunk) throw new NotFoundException('Indexed chunk not found');
    return { success: true as const, data: citationChunk(chunk) };
  }

  @Get('chunks')
  async listChunks(
    @Req() request: Request,
    @Query('docId') rawDocId?: unknown,
    @Query('tag') rawTag?: unknown,
    @Query('limit') rawLimit?: unknown,
    @Query('offset') rawOffset?: unknown,
  ) {
    checkAccess(request);
    const docId = optionalText(rawDocId, 'docId', 1024);
    const tag = optionalText(rawTag, 'tag', 128);
    const limit = parseIntQuery(rawLimit, 50, 1, 200, 'limit');
    const offset = parseIntQuery(rawOffset, 0, 0, 100_000, 'offset');
    const access = request.agentRunAccess;

    const page = await this.retriever.listChunks(
      undefined,
      { ...(docId ? { docId } : {}), ...(tag ? { tag } : {}), limit, offset },
      {
        scope: access?.scope,
        ...(access?.ragFilter ? { filter: access.ragFilter } : {}),
      },
    );

    return {
      success: true as const,
      data: {
        total: page.total,
        limit: page.limit,
        offset: page.offset,
        items: page.items.map(chunk => citationChunk(chunk)),
      },
    };
  }

  @Patch('chunks/tags')
  async updateChunksTags(
    @Req() request: Request,
    @Body() body?: { chunkId?: unknown; chunkIds?: unknown; mode?: unknown; tags?: unknown },
  ) {
    checkAccess(request, true);
    const ids: string[] = [];
    if (typeof body?.chunkId === 'string' && body.chunkId.trim()) {
      ids.push(body.chunkId.trim());
    }
    if (Array.isArray(body?.chunkIds)) {
      if (body.chunkIds.length > 200 || body.chunkIds.some(id => typeof id !== 'string' || !id.trim() || id.length > 4096)) {
        throw new BadRequestException('Invalid chunkIds');
      }
      ids.push(...body.chunkIds.map(id => (id as string).trim()));
    }
    if (!ids.length) {
      throw new BadRequestException('chunkId or chunkIds is required');
    }

    const mode = parseTagMode(body?.mode);
    const tags = parseTagList(body?.tags, mode === 'set');
    const access = request.agentRunAccess;
    const data = await this.retriever.updateChunksTags(undefined, ids, mode, tags, {
      scope: access?.scope,
      ...(access?.ragFilter ? { filter: access.ragFilter } : {}),
    });
    if (!data.updatedChunks) {
      throw new NotFoundException('Indexed chunk not found');
    }
    return { success: true as const, data };
  }

  @Get('tags')
  async listTags(@Req() request: Request) {
    checkAccess(request);
    const access = request.agentRunAccess;
    const data = await this.retriever.listTags(undefined, {
      scope: access?.scope,
      ...(access?.ragFilter ? { filter: access.ragFilter } : {}),
    });
    return { success: true as const, data };
  }

  @Get('tagging/rules')
  async taggingRules(@Req() request: Request) {
    checkAccess(request);
    return { success: true as const, data: this.retriever.getTaggingConfigSummary() };
  }

  @Post('tags/auto')
  async autoTag(
    @Req() request: Request,
    @Body() body?: {
      docId?: unknown;
      chunkIds?: unknown;
      all?: unknown;
      engine?: unknown;
      level?: unknown;
      rules?: unknown;
      taxonomy?: unknown;
      strictTaxonomy?: unknown;
      model?: unknown;
      mode?: unknown;
      dryRun?: unknown;
    },
  ) {
    checkAccess(request, true);
    const docId = optionalText(body?.docId, 'docId', 1024);
    let chunkIds: string[] | undefined;
    if (body?.chunkIds !== undefined) {
      if (!Array.isArray(body.chunkIds) || body.chunkIds.length === 0 || body.chunkIds.length > 200
        || body.chunkIds.some(id => typeof id !== 'string' || !id.trim() || id.length > 4096)) {
        throw new BadRequestException('Invalid chunkIds');
      }
      chunkIds = body.chunkIds.map(id => (id as string).trim());
    }
    const all = body?.all === true;
    if (!docId && !chunkIds?.length && !all) {
      throw new BadRequestException('Specify docId, chunkIds, or all=true');
    }

    const engine = body?.engine === undefined ? 'both' : body.engine;
    if (engine !== 'rules' && engine !== 'llm' && engine !== 'both') {
      throw new BadRequestException('Invalid engine (expected "rules", "llm", or "both")');
    }
    const level = body?.level;
    if (level !== undefined && level !== 'doc' && level !== 'chunk' && level !== 'both') {
      throw new BadRequestException('Invalid level (expected "doc", "chunk", or "both")');
    }
    const mode = body?.mode === undefined ? 'merge' : body.mode;
    if (mode !== 'merge' && mode !== 'replace') {
      throw new BadRequestException('Invalid mode (expected "merge" or "replace")');
    }

    let rules: TagRule[] | undefined;
    if (body?.rules !== undefined) {
      if (!Array.isArray(body.rules) || body.rules.length > 64) {
        throw new BadRequestException('Invalid rules array');
      }
      try {
        rules = body.rules.map((rule, idx) => validateTagRule(rule, idx));
      } catch (error) {
        throw new BadRequestException(error instanceof Error ? error.message : 'Invalid tag rule');
      }
    }

    let taxonomy: string[] | undefined;
    if (body?.taxonomy !== undefined) {
      taxonomy = parseTagList(body.taxonomy, true);
    }

    const model = optionalText(body?.model, 'model', 128);
    const strictTaxonomy = typeof body?.strictTaxonomy === 'boolean' ? body.strictTaxonomy : undefined;
    const dryRun = body?.dryRun === true;
    const access = request.agentRunAccess;

    try {
      const data = await this.retriever.autoTagIndexed(
        undefined,
        {
          ...(docId ? { docId } : {}),
          ...(chunkIds ? { chunkIds } : {}),
          ...(all ? { all: true } : {}),
          engine,
          ...(level ? { level } : {}),
          ...(rules ? { rules } : {}),
          ...(taxonomy ? { taxonomy } : {}),
          ...(strictTaxonomy !== undefined ? { strictTaxonomy } : {}),
          ...(model ? { model } : {}),
          mode,
          dryRun,
        },
        {
          scope: access?.scope,
          ...(access?.ragFilter ? { filter: access.ragFilter } : {}),
        },
      );
      return { success: true as const, data };
    } catch (error) {
      throw new BadRequestException(error instanceof Error ? error.message : 'Auto-tagging failed');
    }
  }

  @Get('wiki/pages')
  async wikiPages(@Req() request: Request) {
    checkAccess(request);
    const access = request.agentRunAccess;
    return {
      success: true as const,
      data: await this.retriever.listWikiPages({
        scope: access?.scope,
        ...(access?.ragFilter ? { filter: access.ragFilter } : {}),
      }),
    };
  }

  @Get('wiki/page')
  async wikiPage(@Req() request: Request, @Query('id') id?: unknown) {
    checkAccess(request);
    const access = request.agentRunAccess;
    const page = await this.retriever.loadWikiPage(requiredText(id, 'id', 80), {
      scope: access?.scope,
      ...(access?.ragFilter ? { filter: access.ragFilter } : {}),
    });
    if (!page) throw new NotFoundException('Wiki page not found');
    return { success: true as const, data: page };
  }
}
