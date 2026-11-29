#!/usr/bin/env node
import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export class FakeMcpSession {
  constructor({ tools = [], logPath = null, turnIndex = 0 } = {}) {
    this.toolMap = new Map(tools.map((t) => [t.name, t]));
    this.tools = tools;
    this.logPath = logPath;
    this.turnIndex = turnIndex;
    this.callCounts = new Map();
    this.seq = 0;

    if (logPath && existsSync(logPath)) {
      const existing = readFileSync(logPath, 'utf8')
        .split(/\r?\n/)
        .filter((line) => line.trim() !== '');
      for (const line of existing) {
        try {
          const parsed = JSON.parse(line);
          this.seq = Math.max(this.seq, (parsed.seq ?? 0) + 1);
          if (parsed.tool) {
            this.callCounts.set(parsed.tool, (this.callCounts.get(parsed.tool) ?? 0) + 1);
          }
        } catch {
          // Ignore malformed trailing lines
        }
      }
    }
  }

  recordCall(toolName, args, unknownTool = false) {
    const entry = {
      seq: this.seq++,
      turn: this.turnIndex,
      timestamp: new Date().toISOString(),
      tool: toolName,
      arguments: args ?? {},
      ...(unknownTool ? { unknownTool: true } : {}),
    };
    if (this.logPath) {
      mkdirSync(path.dirname(this.logPath), { recursive: true });
      appendFileSync(this.logPath, `${JSON.stringify(entry)}\n`, 'utf8');
    }
    return entry;
  }

  handleMessage(msg) {
    if (!msg || typeof msg !== 'object') return null;

    // JSON-RPC notifications have no id and must not receive a response
    if (msg.id === undefined) {
      return null;
    }

    const { id, method, params } = msg;

    if (method === 'initialize') {
      const requestedProtocol =
        typeof params?.protocolVersion === 'string' ? params.protocolVersion : '2024-11-05';
      return {
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: requestedProtocol,
          capabilities: {
            tools: {},
          },
          serverInfo: {
            name: 'skill-eval-fake-tools',
            version: '1.0.0',
          },
        },
      };
    }

    if (method === 'ping') {
      return { jsonrpc: '2.0', id, result: {} };
    }

    if (method === 'resources/list') {
      return { jsonrpc: '2.0', id, result: { resources: [] } };
    }

    if (method === 'prompts/list') {
      return { jsonrpc: '2.0', id, result: { prompts: [] } };
    }

    if (method === 'tools/list') {
      return {
        jsonrpc: '2.0',
        id,
        result: {
          tools: this.tools.map((t) => ({
            name: t.name,
            description: t.description || `Fake tool ${t.name}`,
            inputSchema: t.inputSchema || {
              type: 'object',
              properties: {},
              additionalProperties: true,
            },
          })),
        },
      };
    }

    if (method === 'tools/call') {
      const toolName = params?.name;
      const toolArgs = params?.arguments ?? {};

      if (!toolName || !this.toolMap.has(toolName)) {
        this.recordCall(String(toolName || '<unnamed>'), toolArgs, true);
        return {
          jsonrpc: '2.0',
          id,
          result: {
            content: [{ type: 'text', text: `Unknown fake tool: ${toolName}` }],
            isError: true,
          },
        };
      }

      const def = this.toolMap.get(toolName);
      const prevCount = this.callCounts.get(toolName) ?? 0;
      this.callCounts.set(toolName, prevCount + 1);
      this.recordCall(toolName, toolArgs, false);

      let replyPayload;
      if (Array.isArray(def.replies) && def.replies.length > 0) {
        const idx = Math.min(prevCount, def.replies.length - 1);
        replyPayload = def.replies[idx];
      } else {
        replyPayload = def.reply;
      }

      const text =
        typeof replyPayload === 'string' ? replyPayload : JSON.stringify(replyPayload ?? null);

      return {
        jsonrpc: '2.0',
        id,
        result: {
          content: [{ type: 'text', text }],
          isError: Boolean(def.isError),
        },
      };
    }

    return {
      jsonrpc: '2.0',
      id,
      error: {
        code: -32601,
        message: `Method not found: ${method}`,
      },
    };
  }
}

export class StdioJsonRpcReader {
  constructor(onMessage) {
    this.buffer = Buffer.alloc(0);
    this.onMessage = onMessage;
  }

  push(chunk) {
    const bufChunk = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, 'utf8');
    this.buffer = Buffer.concat([this.buffer, bufChunk]);
    this.drain();
  }

  drain() {
    while (this.buffer.length > 0) {
      // Skip leading whitespace (\r or \n) between messages
      let start = 0;
      while (
        start < this.buffer.length &&
        (this.buffer[start] === 0x0a || this.buffer[start] === 0x0d || this.buffer[start] === 0x20)
      ) {
        start++;
      }
      if (start > 0) {
        this.buffer = this.buffer.subarray(start);
      }
      if (this.buffer.length === 0) break;

      // Support Content-Length header framing if used by a client
      const prefix = this.buffer.subarray(0, Math.min(this.buffer.length, 32)).toString('ascii');
      if (/^Content-Length:/i.test(prefix)) {
        const crlfIdx = this.buffer.indexOf('\r\n\r\n');
        const lfIdx = this.buffer.indexOf('\n\n');
        let headerEnd = -1;
        let sepLen = 0;
        if (crlfIdx !== -1 && (lfIdx === -1 || crlfIdx < lfIdx)) {
          headerEnd = crlfIdx;
          sepLen = 4;
        } else if (lfIdx !== -1) {
          headerEnd = lfIdx;
          sepLen = 2;
        }
        if (headerEnd === -1) break;

        const headerStr = this.buffer.subarray(0, headerEnd).toString('ascii');
        const match = /Content-Length:\s*(\d+)/i.exec(headerStr);
        if (!match) {
          this.buffer = this.buffer.subarray(headerEnd + sepLen);
          continue;
        }
        const byteLength = Number.parseInt(match[1], 10);
        const totalNeeded = headerEnd + sepLen + byteLength;
        if (this.buffer.length < totalNeeded) break;

        const bodyStr = this.buffer.subarray(headerEnd + sepLen, totalNeeded).toString('utf8');
        this.buffer = this.buffer.subarray(totalNeeded);
        this.emitJson(bodyStr);
        continue;
      }

      // Standard MCP newline-delimited JSON-RPC framing
      const nlIdx = this.buffer.indexOf(0x0a);
      if (nlIdx === -1) break;
      const lineStr = this.buffer.subarray(0, nlIdx).toString('utf8').replace(/\r$/, '').trim();
      this.buffer = this.buffer.subarray(nlIdx + 1);
      if (lineStr) {
        this.emitJson(lineStr);
      }
    }
  }

  emitJson(jsonText) {
    try {
      const parsed = JSON.parse(jsonText);
      this.onMessage(parsed);
    } catch {
      // Ignore malformed lines
    }
  }
}

function parseServerCliArgs(argv) {
  let specPath = null;
  let logPath = null;
  let turnIndex = 0;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--spec' && argv[i + 1]) specPath = argv[++i];
    else if (arg === '--log' && argv[i + 1]) logPath = argv[++i];
    else if (arg === '--turn' && argv[i + 1]) turnIndex = Number.parseInt(argv[++i], 10) || 0;
  }
  return { specPath, logPath, turnIndex };
}

function runServerFromCli() {
  const { specPath, logPath, turnIndex } = parseServerCliArgs(process.argv.slice(2));
  if (!specPath || !existsSync(specPath)) {
    process.stderr.write('fake-mcp-server requires --spec <existing-json-file>\n');
    process.exit(2);
  }
  const tools = JSON.parse(readFileSync(specPath, 'utf8'));
  const session = new FakeMcpSession({ tools, logPath, turnIndex });

  const reader = new StdioJsonRpcReader((msg) => {
    const response = session.handleMessage(msg);
    if (response !== null) {
      process.stdout.write(`${JSON.stringify(response)}\n`);
    }
  });

  process.stdin.on('data', (chunk) => reader.push(chunk));
  process.stdin.on('end', () => process.exit(0));
}

const isMain =
  process.argv[1] &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isMain) {
  runServerFromCli();
}
