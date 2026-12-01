import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';

import { createGeminiRunner } from '../../scripts/lib/skill-evals/runners.mjs';

function hasInstalledGeminiCli() {
  try {
    if (process.platform === 'win32') {
      try {
        execFileSync('where.exe', ['gemini.cmd'], {
          stdio: ['ignore', 'pipe', 'ignore'],
          windowsHide: true,
        });
        return true;
      } catch {
        execFileSync('where.exe', ['gemini.exe'], {
          stdio: ['ignore', 'pipe', 'ignore'],
          windowsHide: true,
        });
        return true;
      }
    }
    execFileSync('which', ['gemini'], {
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    return true;
  } catch {
    return false;
  }
}

function collectDeclaredToolNames(parsedBody) {
  const names = [];
  for (const toolGroup of parsedBody?.tools ?? []) {
    for (const decl of toolGroup?.functionDeclarations ?? []) {
      if (typeof decl?.name === 'string') {
        names.push(decl.name);
      }
    }
  }
  return names;
}

function hasFunctionResponseInContents(parsedBody) {
  for (const content of parsedBody?.contents ?? []) {
    for (const part of content?.parts ?? []) {
      if (part && typeof part === 'object' && 'functionResponse' in part) {
        return true;
      }
    }
  }
  return false;
}

function buildUserProfileNeedles() {
  const homeDir = os.homedir();
  const profileName = path.basename(homeDir);
  const needles = new Set();

  if (homeDir) {
    needles.add(homeDir.toLowerCase());
    needles.add(homeDir.replace(/\\/g, '/').toLowerCase());
    needles.add(JSON.stringify(homeDir).slice(1, -1).toLowerCase());
  }
  if (profileName && profileName.length >= 3) {
    needles.add(profileName.toLowerCase());
  }
  if (process.platform === 'win32') {
    needles.add('c:\\users\\');
    needles.add('c:/users/');
    needles.add('c:\\\\users\\\\');
  }
  return [...needles];
}

function startLocalFakeGeminiServer() {
  const capturedRequests = [];

  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      const rawBody = Buffer.concat(chunks).toString('utf8');
      let parsedBody = null;
      try {
        parsedBody = JSON.parse(rawBody);
      } catch {
        // Leave parsedBody null if non-JSON
      }

      capturedRequests.push({
        method: req.method,
        url: req.url || '',
        headers: req.headers,
        rawBody,
        parsedBody,
      });

      const isFollowUpAfterTool = hasFunctionResponseInContents(parsedBody);
      const responsePayload = isFollowUpAfterTool
        ? {
            candidates: [
              {
                content: {
                  role: 'model',
                  parts: [{ text: 'Probe completed cleanly.' }],
                },
                finishReason: 'STOP',
              },
            ],
            usageMetadata: {
              promptTokenCount: 24,
              candidatesTokenCount: 4,
              totalTokenCount: 28,
            },
          }
        : {
            candidates: [
              {
                content: {
                  role: 'model',
                  parts: [
                    {
                      functionCall: {
                        name: 'mcp_eval_tools_alpha_step',
                        args: { topic: 'synthetic-probe' },
                      },
                    },
                  ],
                },
                finishReason: 'STOP',
              },
            ],
            usageMetadata: {
              promptTokenCount: 18,
              candidatesTokenCount: 6,
              totalTokenCount: 24,
            },
          };

      if ((req.url || '').includes('alt=sse')) {
        res.writeHead(200, {
          'Content-Type': 'text/event-stream',
          'Cache-Control': 'no-cache',
          Connection: 'close',
        });
        res.end(`data: ${JSON.stringify(responsePayload)}\r\n\r\n`);
      } else {
        res.writeHead(200, {
          'Content-Type': 'application/json',
          Connection: 'close',
        });
        res.end(JSON.stringify(responsePayload));
      }
    });
  });

  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = typeof address === 'object' && address ? address.port : 0;
      resolve({
        baseUrl: `http://127.0.0.1:${port}`,
        capturedRequests,
        close: () =>
          new Promise((resClose) => {
            server.close(() => resClose());
          }),
      });
    });
  });
}

describe('gemini CLI live binary against local loopback fake API (zero external network)', () => {
  it('offers only the declared fake MCP tools and sends zero user-profile paths in captured HTTP requests', async (t) => {
    if (!hasInstalledGeminiCli()) {
      t.skip('gemini CLI binary is not installed on PATH');
      return;
    }

    const fakeServer = await startLocalFakeGeminiServer();
    try {
      const dummyKey = ['dummy', 'loopback', 'probe', 'token'].join('-');
      const runner = createGeminiRunner({
        geminiAuth: 'api-key',
        timeoutMs: 60_000,
        envSource: {
          ...process.env,
          GOOGLE_GEMINI_BASE_URL: fakeServer.baseUrl,
          SKILL_EVALS_GEMINI_API_KEY: dummyKey,
        },
      });

      const syntheticCase = {
        name: 'loopback-fake-api-isolation-probe',
        runner: 'gemini',
        model: 'gemini-3.6-flash',
        synthetic: true,
        skillContent: [
          '# Synthetic Probe Skill',
          'Call `alpha_step` with topic "synthetic-probe", then confirm completion.',
        ].join('\n'),
        turns: ['Run the synthetic probe now.'],
        tools: [
          {
            name: 'alpha_step',
            description: 'First synthetic fake tool',
            inputSchema: {
              type: 'object',
              properties: { topic: { type: 'string' } },
              required: ['topic'],
            },
            reply: { ok: true, routed: 'done' },
          },
          {
            name: 'beta_finish',
            description: 'Second synthetic fake tool',
            inputSchema: {
              type: 'object',
              properties: { note: { type: 'string' } },
            },
            reply: { ok: true },
          },
        ],
      };

      const result = await runner(syntheticCase, { runIndex: 0 });

      // 1. Verify end-to-end fake MCP tool round-trip succeeded against loopback fake API
      assert.equal(
        fakeServer.capturedRequests.length,
        2,
        `Expected exactly 2 model HTTP requests (initial + post-tool-call; zero router/utility calls), got ${fakeServer.capturedRequests.length}`,
      );
      assert.equal(result.calls.length, 1);
      assert.equal(result.calls[0].tool, 'alpha_step');
      assert.deepEqual(result.calls[0].arguments, { topic: 'synthetic-probe' });
      assert.deepEqual(result.replies, ['Probe completed cleanly.']);

      // 2. Assert offered tools on every request equal strictly the case's fake MCP tools
      const expectedTools = ['mcp_eval_tools_alpha_step', 'mcp_eval_tools_beta_finish'];
      const profileNeedles = buildUserProfileNeedles();

      for (let i = 0; i < fakeServer.capturedRequests.length; i++) {
        const captured = fakeServer.capturedRequests[i];
        assert.ok(captured.parsedBody, `Request #${i + 1} body was not valid JSON`);

        const offeredTools = collectDeclaredToolNames(captured.parsedBody).sort();
        assert.deepEqual(
          offeredTools,
          [...expectedTools].sort(),
          `Request #${i + 1} offered unexpected tools: ${JSON.stringify(offeredTools)}`,
        );

        // 3. Assert zero user-profile paths or usernames appear anywhere in URL, headers, or body
        const safeHeaders = { ...captured.headers };
        delete safeHeaders['x-goog-api-key'];
        const fullRequestWire = [
          captured.url,
          JSON.stringify(safeHeaders),
          captured.rawBody,
        ]
          .join('\n')
          .toLowerCase();

        for (const needle of profileNeedles) {
          assert.equal(
            fullRequestWire.includes(needle),
            false,
            `Request #${i + 1} leaked user-profile path marker (${JSON.stringify(needle)})`,
          );
        }
      }
    } finally {
      await fakeServer.close();
    }
  });
});
