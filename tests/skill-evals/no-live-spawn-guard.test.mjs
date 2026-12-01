import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const repoRoot = path.resolve(__dirname, '../..');

const tempDirs = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop(), { recursive: true, force: true });
  }
});

function createChildProcessGuardPreload(dir, logFilePath) {
  const preloadPath = path.join(dir, 'forbid-live-cli-preload.mjs');
  writeFileSync(
    preloadPath,
    [
      'import cp from "node:child_process";',
      'import { appendFileSync } from "node:fs";',
      'import { syncBuiltinESMExports } from "node:module";',
      'import path from "node:path";',
      '',
      `const LOG_PATH = ${JSON.stringify(logFilePath)};`,
      'const LIVE_BIN_RE = /^(?:gemini|claude)(?:\\.(?:cmd|exe|bat|ps1|sh|c?m?js))?$/i;',
      'const CLAUDE_BIN_RE = /^claude(?:\\.(?:cmd|exe|bat|ps1|sh|c?m?js))?$/i;',
      'const LIVE_SHIM_RE = /(?:@google[\\\\/]gemini-cli|@anthropic-ai[\\\\/]claude-code|[\\\\/](?:gemini|claude)(?:\\.c?m?js)?$)/i;',
      'const CLAUDE_SHIM_RE = /(?:@anthropic-ai[\\\\/]claude-code|[\\\\/]claude(?:\\.c?m?js)?$)/i;',
      'const LOOPBACK_URL_RE = /^http:\\/\\/(?:127\\.0\\.0\\.1|localhost):\\d+(?:\\/|$)/i;',
      '',
      'function hasLoopbackFakeGeminiEnv(options) {',
      '  const env = options && typeof options === "object" && options.env && typeof options.env === "object"',
      '    ? options.env',
      '    : null;',
      '  if (!env) return false;',
      '  const baseUrl = typeof env.GOOGLE_GEMINI_BASE_URL === "string" ? env.GOOGLE_GEMINI_BASE_URL.trim() : "";',
      '  const apiKey = typeof env.GEMINI_API_KEY === "string" ? env.GEMINI_API_KEY.trim() : "";',
      '  return LOOPBACK_URL_RE.test(baseUrl) && apiKey.length > 0;',
      '}',
      '',
      'function inspectSpawnAttempt(fnName, command, rawArgs, options) {',
      '  const cmdStr = String(command ?? "").trim();',
      '  const args = Array.isArray(rawArgs) ? rawArgs.map((a) => String(a)) : [];',
      '  const firstToken = cmdStr.split(/\\s+/)[0] || "";',
      '  const base = path.basename(cmdStr);',
      '  const firstBase = path.basename(firstToken);',
      '',
      '  const directMatch = LIVE_BIN_RE.test(base) || LIVE_BIN_RE.test(firstBase);',
      '  const nodeShimMatch = args.length > 0 && LIVE_SHIM_RE.test(args[0]);',
      '  const isClaude =',
      '    CLAUDE_BIN_RE.test(base) ||',
      '    CLAUDE_BIN_RE.test(firstBase) ||',
      '    (args.length > 0 && CLAUDE_SHIM_RE.test(args[0]));',
      '',
      '  if (directMatch || nodeShimMatch) {',
      '    const isShellExec = fnName === "exec" || fnName === "execSync";',
      '    if (!isClaude && !isShellExec && hasLoopbackFakeGeminiEnv(options)) {',
      '      return;',
      '    }',
      '    const record = JSON.stringify({ pid: process.pid, fnName, command: cmdStr, args });',
      '    appendFileSync(LOG_PATH, `${record}\\n`, "utf8");',
      '    throw new Error(`FORBIDDEN_LIVE_CLI_SPAWN: attempted to start live model binary via ${fnName}(${cmdStr}, ${JSON.stringify(args)})`);',
      '  }',
      '}',
      '',
      'for (const fnName of ["spawn", "spawnSync", "execFile", "execFileSync"]) {',
      '  const orig = cp[fnName].bind(cp);',
      '  cp[fnName] = function guardedChildProcessCall(command, args, options, ...rest) {',
      '    const hasArgsArray = Array.isArray(args);',
      '    const normalizedArgs = hasArgsArray ? args : [];',
      '    const normalizedOptions = hasArgsArray ? options : args;',
      '    inspectSpawnAttempt(fnName, command, normalizedArgs, normalizedOptions);',
      '    return orig(command, args, options, ...rest);',
      '  };',
      '}',
      '',
      'for (const fnName of ["exec", "execSync"]) {',
      '  const orig = cp[fnName].bind(cp);',
      '  cp[fnName] = function guardedExecCall(command, options, ...rest) {',
      '    inspectSpawnAttempt(fnName, command, [], options);',
      '    return orig(command, options, ...rest);',
      '  };',
      '}',
      '',
      'syncBuiltinESMExports();',
    ].join('\n'),
    'utf8',
  );
  return {
    preloadPath,
    preloadUrl: pathToFileURL(preloadPath).href,
  };
}

describe('guard: test suite never starts a gemini or claude child process', () => {
  it('intercepts direct and shim-resolved gemini/claude spawns and verifies zero live binary spawns across all skill-evals tests', () => {
    const guardDir = mkdtempSync(path.join(os.tmpdir(), 'live-cli-guard-'));
    tempDirs.push(guardDir);
    const forbiddenLog = path.join(guardDir, 'forbidden-spawns.jsonl');
    const { preloadUrl } = createChildProcessGuardPreload(guardDir, forbiddenLog);

    const inheritedNodeOptions = [process.env.NODE_OPTIONS, `--import=${preloadUrl}`]
      .filter(Boolean)
      .join(' ');

    // 1. Self-test: prove the preload guard catches live `gemini` and `claude` spawns
    // (including non-loopback base URLs or missing API keys that could hit live OAuth)
    const blockedProbes = [
      { binary: 'gemini', envSnippet: '{}' },
      {
        binary: 'gemini',
        envSnippet: '{ GOOGLE_GEMINI_BASE_URL: "https://generativelanguage.googleapis.com", GEMINI_API_KEY: "dummy" }',
      },
      {
        binary: 'gemini',
        envSnippet: '{ GOOGLE_GEMINI_BASE_URL: "http://127.0.0.1:9999" }',
      },
      { binary: 'claude', envSnippet: '{}' },
    ];

    for (const item of blockedProbes) {
      const probe = spawnSync(
        process.execPath,
        [
          '--input-type=module',
          '-e',
          `import { spawnSync } from "node:child_process"; spawnSync(${JSON.stringify(item.binary)}, ["-p", "ping"], { env: ${item.envSnippet} });`,
        ],
        {
          cwd: guardDir,
          env: { ...process.env, NODE_OPTIONS: inheritedNodeOptions },
          encoding: 'utf8',
        },
      );
      assert.notEqual(probe.status, 0, `Expected guard to block ${item.binary} (${item.envSnippet})`);
      assert.match(probe.stderr, /FORBIDDEN_LIVE_CLI_SPAWN/);
    }

    const selfTestLines = readFileSync(forbiddenLog, 'utf8').trim().split(/\r?\n/);
    assert.equal(selfTestLines.length, blockedProbes.length);

    // Clear log before running the real skill-evals test files
    writeFileSync(forbiddenLog, '', 'utf8');

    // 2. Run every sibling *.test.mjs file in tests/skill-evals/ under the child_process guard
    const siblingTestFiles = readdirSync(__dirname)
      .filter((name) => name.endsWith('.test.mjs') && name !== path.basename(__filename))
      .sort()
      .map((name) => path.join(__dirname, name));

    assert.ok(siblingTestFiles.length >= 5, 'Expected at least 5 skill-evals test files');

    const suiteRun = spawnSync(
      process.execPath,
      ['--test', ...siblingTestFiles],
      {
        cwd: repoRoot,
        env: { ...process.env, NODE_OPTIONS: inheritedNodeOptions },
        encoding: 'utf8',
      },
    );

    const recordedViolations = existsSync(forbiddenLog)
      ? readFileSync(forbiddenLog, 'utf8').trim()
      : '';

    assert.equal(
      recordedViolations,
      '',
      `Expected zero gemini/claude child process spawns during test suite, got:\n${recordedViolations}`,
    );
    assert.equal(
      suiteRun.status,
      0,
      `Sibling skill-evals tests failed under live-CLI spawn guard:\nSTDOUT:\n${suiteRun.stdout}\nSTDERR:\n${suiteRun.stderr}`,
    );
  });
});
