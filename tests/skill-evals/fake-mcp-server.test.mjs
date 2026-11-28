import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const serverScript = path.resolve(__dirname, '../../scripts/lib/skill-evals/fake-mcp-server.mjs');

const tempDirs = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop(), { recursive: true, force: true });
  }
});

function createClient(specPath, logPath, turnIndex = 0) {
  const child = spawn(
    process.execPath,
    [serverScript, '--spec', specPath, '--log', logPath, '--turn', String(turnIndex)],
    { stdio: ['pipe', 'pipe', 'pipe'] },
  );

  let buffer = '';
  const pending = new Map();

  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk) => {
    buffer += chunk;
    while (true) {
      const idx = buffer.indexOf('\n');
      if (idx === -1) break;
      const line = buffer.slice(0, idx).replace(/\r$/, '').trim();
      buffer = buffer.slice(idx + 1);
      if (!line) continue;
      const msg = JSON.parse(line);
      if (msg.id !== undefined && pending.has(msg.id)) {
        const resolve = pending.get(msg.id);
        pending.delete(msg.id);
        resolve(msg);
      }
    }
  });

  return {
    sendRequest(id, method, params = {}) {
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`Timeout waiting for response to ${method}`)), 5000);
        pending.set(id, (msg) => {
          clearTimeout(timer);
          resolve(msg);
        });
        child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
      });
    },
    sendNotification(method, params = {}) {
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method, params })}\n`);
    },
    sendContentLengthRequest(id, method, params = {}) {
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`Timeout waiting for framed ${method}`)), 5000);
        pending.set(id, (msg) => {
          clearTimeout(timer);
          resolve(msg);
        });
        const body = Buffer.from(JSON.stringify({ jsonrpc: '2.0', id, method, params }), 'utf8');
        child.stdin.write(`Content-Length: ${body.length}\r\n\r\n`);
        child.stdin.write(body);
      });
    },
    async close() {
      child.stdin.end();
      await new Promise((resolve) => child.once('close', resolve));
    },
  };
}

describe('stdio fake-tool MCP server', () => {
  it('handles initialize, tools/list, tools/call, sequential replies, and records calls across turns', async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'fake-mcp-'));
    tempDirs.push(dir);

    const specPath = path.join(dir, 'tools.json');
    const logPath = path.join(dir, 'calls.jsonl');

    writeFileSync(
      specPath,
      JSON.stringify([
        {
          name: 'save_entry',
          description: 'Save a synthetic record',
          inputSchema: {
            type: 'object',
            properties: { title: { type: 'string' }, score: { type: ['number', 'null'] } },
          },
          reply: { ok: true, id: 'rec_0001' },
        },
        {
          name: 'next_token',
          description: 'Returns sequential values per call',
          replies: [{ step: 'first' }, { step: 'second' }],
        },
      ]),
      'utf8',
    );

    // Turn 0 session
    const client0 = createClient(specPath, logPath, 0);
    const initRes = await client0.sendRequest(1, 'initialize', {
      protocolVersion: '2024-11-05',
      capabilities: {},
      clientInfo: { name: 'unit-test', version: '1.0.0' },
    });
    assert.equal(initRes.result.protocolVersion, '2024-11-05');
    client0.sendNotification('notifications/initialized');

    const listRes = await client0.sendRequest(2, 'tools/list');
    assert.equal(listRes.result.tools.length, 2);
    assert.equal(listRes.result.tools[0].name, 'save_entry');

    const call1 = await client0.sendRequest(3, 'tools/call', {
      name: 'save_entry',
      arguments: { title: 'Lighthouse', score: null },
    });
    assert.equal(call1.result.isError, false);
    assert.deepEqual(JSON.parse(call1.result.content[0].text), { ok: true, id: 'rec_0001' });

    const seq1 = await client0.sendRequest(4, 'tools/call', {
      name: 'next_token',
      arguments: { n: 1 },
    });
    assert.deepEqual(JSON.parse(seq1.result.content[0].text), { step: 'first' });
    await client0.close();

    // Turn 1 session sharing the same run log continues sequence and appends calls
    const client1 = createClient(specPath, logPath, 1);
    await client1.sendRequest(1, 'initialize', { protocolVersion: '2024-11-05' });
    const seq2 = await client1.sendContentLengthRequest(2, 'tools/call', {
      name: 'next_token',
      arguments: { n: 2 },
    });
    assert.deepEqual(JSON.parse(seq2.result.content[0].text), { step: 'second' });
    await client1.close();

    const recorded = readFileSync(logPath, 'utf8')
      .trim()
      .split(/\r?\n/)
      .map((line) => JSON.parse(line));

    assert.equal(recorded.length, 3);
    assert.equal(recorded[0].tool, 'save_entry');
    assert.deepEqual(recorded[0].arguments, { title: 'Lighthouse', score: null });
    assert.equal(recorded[0].turn, 0);
    assert.equal(recorded[1].tool, 'next_token');
    assert.equal(recorded[2].tool, 'next_token');
    assert.equal(recorded[2].turn, 1);
  });
});
