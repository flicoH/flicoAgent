#!/usr/bin/env node
import 'reflect-metadata';
import { parseArgs } from 'node:util';
import { NestFactory } from '@nestjs/core';
import { AppModule } from '../../app.module';
import type { AgentRunAccess } from '../contracts';
import { McpServerService } from './mcp-server.service';
import { McpStdioServer } from './mcp-stdio.server';

const usage = `Usage: flico-mcp-server [--scope <scope>] [--agents <a,b>] [--skills <s1,s2>] [--rag-read] [--no-client-mcp] [--help]

Expose the current flicoHAgent workspace's registered Skills, Agents, Resources and Prompts
as a standard MCP (Model Context Protocol 2025-03-26) server over stdio.

Options:
  --scope <scope>     Optional caller scope for trace/memory/RAG isolation
  --agents <list>     Comma-separated whitelist of agents to expose
  --skills <list>     Comma-separated whitelist of skills to expose
  --rag-read          Grant RAG/Wiki resource read permission when --scope is set
  --no-client-mcp     Disable connecting outbound ai.mcp.servers when starting stdio server
  --help, -h          Show this help
`;

function parseCsv(value: string | undefined): string[] | undefined {
  if (!value) return undefined;
  const items = value.split(',').map(item => item.trim()).filter(Boolean);
  return items.length > 0 ? items : undefined;
}

export async function runMcpStdioCli(argv = process.argv.slice(2)): Promise<void> {
  const { values } = parseArgs({
    args: argv,
    options: {
      scope: { type: 'string' },
      agents: { type: 'string' },
      skills: { type: 'string' },
      'rag-read': { type: 'boolean' },
      'no-client-mcp': { type: 'boolean' },
      help: { type: 'boolean', short: 'h' },
    },
    allowPositionals: false,
  });

  if (values.help) {
    process.stdout.write(usage);
    return;
  }

  // Stdio 模式下 stdout 严格保留给 JSON-RPC 帧；启动日志一律重定向到 stderr
  const redirectLog = (...args: unknown[]) => {
    console.error(...args);
  };
  console.log = redirectLog;
  console.info = redirectLog;
  console.debug = redirectLog;

  const access: AgentRunAccess | undefined = (values.scope || values.agents || values.skills || values['rag-read'])
    ? {
        scope: values.scope?.trim() || 'mcp-stdio',
        ...(parseCsv(values.agents) ? { agents: parseCsv(values.agents) } : {}),
        ...(parseCsv(values.skills) ? { skills: parseCsv(values.skills) } : {}),
        ...(values['rag-read'] ? { ragRead: true } : {}),
      }
    : undefined;

  const app = await NestFactory.createApplicationContext(AppModule.register({
    ai: {
      mcp: {
        ...(values['no-client-mcp'] ? { enabled: false } : {}),
        server: {
          enabled: true,
        },
      },
    },
  }), { logger: false });

  await app.init();

  const mcpServer = app.get(McpServerService);
  const stdio = new McpStdioServer(mcpServer, {
    input: process.stdin,
    output: process.stdout,
    access,
    onError: err => console.error('[flico-mcp-server] error:', err.message),
  });

  stdio.start();

  let closing = false;
  const shutdown = async () => {
    if (closing) return;
    closing = true;
    stdio.stop();
    await app.close().catch(() => {});
  };

  process.once('SIGINT', () => { void shutdown().finally(() => process.exit(0)); });
  process.once('SIGTERM', () => { void shutdown().finally(() => process.exit(0)); });
  process.stdin.once('end', () => {
    // 等待末尾请求刷出后再关闭上下文
    setTimeout(() => { void shutdown(); }, 50).unref();
  });
}

if (require.main === module) {
  runMcpStdioCli().catch((error) => {
    console.error('[flico-mcp-server] fatal:', error instanceof Error ? error.message : String(error));
    process.exit(1);
  });
}
