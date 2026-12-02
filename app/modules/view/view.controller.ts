import { Controller, Get, Header, Param, Query } from '@nestjs/common';
import { Environment, FileSystemLoader } from 'nunjucks';
import { resolve } from 'node:path';
import type { BootstrapOptions } from '../../config/bootstrap-options';
import { ConfigService } from '../../config/config.service';
import { LoggerProvider } from '../../extend/logger.provider';

const PUBLIC_AGENT_CONFIG_KEYS = new Set([
  'threadEnabled',
  'title',
  'defaultAgent',
  'theme',
  'locale',
]);

/**
 * 仅按严格白名单构造注入前端 HTML 模板的公开选项，严禁透传模型密钥、签名密钥、数据库凭据等服务端配置。
 */
export function buildPublicViewOptions(
  bootstrapOptions: BootstrapOptions | undefined,
  agentConfig: unknown,
): Record<string, unknown> {
  const safeOptions: Record<string, unknown> = {};
  if (typeof bootstrapOptions?.homePage === 'string') {
    safeOptions.homePage = bootstrapOptions.homePage;
  }
  if (typeof bootstrapOptions?.name === 'string') {
    safeOptions.name = bootstrapOptions.name;
  }
  const rawPublic = (bootstrapOptions as { publicOptions?: unknown } | undefined)?.publicOptions;
  if (rawPublic && typeof rawPublic === 'object' && !Array.isArray(rawPublic)) {
    safeOptions.publicOptions = rawPublic;
  }
  if (agentConfig && typeof agentConfig === 'object' && !Array.isArray(agentConfig)) {
    const safeAgentConfig: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(agentConfig as Record<string, unknown>)) {
      if (
        PUBLIC_AGENT_CONFIG_KEYS.has(key)
        && (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean')
      ) {
        safeAgentConfig[key] = value;
      }
    }
    if (Object.keys(safeAgentConfig).length > 0) {
      safeOptions.agentConfig = safeAgentConfig;
    }
  }
  return safeOptions;
}

@Controller('view')
export class ViewController {
  private readonly templates = new Environment(
    new FileSystemLoader(resolve(process.cwd(), 'app/public'), { noCache: true }),
    { autoescape: true, trimBlocks: true },
  );

  constructor(
    private readonly config: ConfigService,
    private readonly logger: LoggerProvider,
  ) {}

  @Get([':page', ':page/{*path}'])
  @Header('Content-Type', 'text/html; charset=utf-8')
  renderPage(@Param('page') page: string, @Query('proj_key') projKey?: string): string {
    this.logger.logger.info(`[ViewController] query: ${JSON.stringify({ proj_key: projKey })}`);
    this.logger.logger.info(`[ViewController] params: ${JSON.stringify({ page })}`);
    const publicOptions = buildPublicViewOptions(
      this.config.getBootstrapOptions(),
      this.config.get('agentConfig') ?? this.config.get('ai.agentConfig'),
    );
    return this.templates.render(`./dist/entry.${page}.tpl`, {
      projKey,
      name: this.config.get('name'),
      env: process.env._ENV ?? process.env.__ENV ?? 'local',
      options: JSON.stringify(publicOptions),
    });
  }
}
