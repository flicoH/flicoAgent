import type { Readable, Writable } from 'node:stream';
import { StringDecoder } from 'node:string_decoder';
import type { AgentRunAccess } from '../contracts';
import type { McpServerService } from './mcp-server.service';

export interface McpStdioServerOptions {
  input?: Readable;
  output?: Writable;
  access?: AgentRunAccess;
  onError?: (error: Error) => void;
}

/**
 * 反向 MCP Server Stdio 传输适配器 (McpStdioServer)
 *
 * 【协议规范】
 * - 按换行分隔 JSON-RPC 2.0 帧（严禁 Content-Length 头），兼容 MCP 2025-03-26 stdio 传输；
 * - 从 input (默认 process.stdin) 逐行解析请求并交由 McpServerService 处理；
 * - 将非空响应序列化为单行 JSON 写入 output (默认 process.stdout)；
 * - 解析失败时按 JSON-RPC 2.0 规范返回 -32700 Parse error，不中断进程。
 */
export class McpStdioServer {
  private readonly input: Readable;
  private readonly output: Writable;
  private readonly access?: AgentRunAccess;
  private readonly onError?: (error: Error) => void;
  private decoder = new StringDecoder('utf8');
  private buffer = '';
  private started = false;
  private stopped = false;

  private readonly handleData = (chunk: Buffer | string) => {
    if (this.stopped) return;
    this.buffer += typeof chunk === 'string' ? chunk : this.decoder.write(chunk);
    let newlineIdx = this.buffer.indexOf('\n');
    while (newlineIdx !== -1) {
      const line = this.buffer.slice(0, newlineIdx).trim();
      this.buffer = this.buffer.slice(newlineIdx + 1);
      if (line) {
        void this.processLine(line);
      }
      newlineIdx = this.buffer.indexOf('\n');
    }
  };

  private readonly handleEnd = () => {
    this.buffer += this.decoder.end();
    const trailing = this.buffer.trim();
    this.buffer = '';
    if (trailing && !this.stopped) {
      void this.processLine(trailing);
    }
  };

  constructor(
    private readonly server: McpServerService,
    options: McpStdioServerOptions = {},
  ) {
    this.input = options.input ?? process.stdin;
    this.output = options.output ?? process.stdout;
    this.access = options.access;
    this.onError = options.onError;
  }

  start(): void {
    if (this.started || this.stopped) return;
    this.started = true;
    this.input.on('data', this.handleData);
    this.input.on('end', this.handleEnd);
  }

  stop(): void {
    if (this.stopped) return;
    this.stopped = true;
    this.input.removeListener('data', this.handleData);
    this.input.removeListener('end', this.handleEnd);
    this.buffer = '';
    this.decoder = new StringDecoder('utf8');
  }

  private async processLine(line: string): Promise<void> {
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      this.writeLine({
        jsonrpc: '2.0',
        id: null,
        error: { code: -32700, message: 'Parse error' },
      });
      return;
    }

    try {
      const response = await this.server.handleMessage(parsed, this.access);
      if (response !== null && !this.stopped) {
        this.writeLine(response);
      }
    } catch (error) {
      const err = error instanceof Error ? error : new Error(String(error));
      this.onError?.(err);
      if (!this.stopped) {
        this.writeLine({
          jsonrpc: '2.0',
          id: null,
          error: { code: -32603, message: err.message.slice(0, 300) },
        });
      }
    }
  }

  private writeLine(payload: unknown): void {
    if (this.stopped || this.output.writableEnded) {
      return;
    }
    this.output.write(`${JSON.stringify(payload)}\n`);
  }
}
