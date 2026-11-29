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
      'const LIVE_SHIM_RE = /(?:@google[\\\\/]gemini-cli|@anthropic-ai[\\\\/]claude-code|[\\\\/](?:gemini|claude)(?:\\.c?m?js)?$)/i;',
      '',
      'function inspectSpawnAttempt(fnName, command, rawArgs) {',
      '  const cmdStr = String(command ?? "").trim();',
      '  const args = Array.isArray(rawArgs) ? rawArgs.map((a) => String(a)) : [];',
      '  const firstToken = cmdStr.split(/\\s+/)[0] || "";',
      '  const base = path.basename(cmdStr);',
      '  const firstBase = path.basename(firstToken);',
      '',
      '  const directMatch = LIVE_BIN_RE.test(base) || LIVE_BIN_RE.test(firstBase);',
      '  const nodeShimMatch = args.length > 0 && LIVE_SHIM_RE.test(args[0]);',
      '  const whereLookupMatch =',
      '    /^where(?:\\.exe)?$/i.test(base) && args.some((a) => LIVE_BIN_RE.test(path.basename(a)));',
      '',
      '  if (directMatch || nodeShimMatch || whereLookupMatch) {',
      '    const record = JSON.stringify({ pid: process.pid, fnName, command: cmdStr, args });',
      '    appendFileSync(LOG_PATH, `${record}\\n`, "utf8");',
      '    throw new Error(`FORBIDDEN_LIVE_CLI_SPAWN: attempted to start live model binary via ${fnName}(${cmdStr}, ${JSON.stringify(args)})`);',
      '  }',
      '}',
      '',
      'for (const fnName of ["spawn", "spawnSync", "execFile", "execFileSync"]) {',
      '  const orig = cp[fnName].bind(cp);',
      '  cp[fnName] = function guardedChildProcessCall(command, args, options, ...rest) {',
      '    const normalizedArgs = Array.isArray(args) ? args : [];',
      '    inspectSpawnAttempt(fnName, command, normalizedArgs);',
      '    return orig(command, args, options, ...rest);',
      '  };',
      '}',
      '',
      'for (const fnName of ["exec", "execSync"]) {',
      '  const orig = cp[fnName].bind(cp);',
      '  cp[fnName] = function guardedExecCall(command, ...rest) {',
      '    inspectSpawnAttempt(fnName, command, []);',
      '    return orig(command, ...rest);',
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

    // 1. Self-test: prove the preload guard catches both `gemini` and `claude` child-process attempts
    for (const liveBinary of ['gemini', 'claude']) {
      const probe = spawnSync(
        process.execPath,
        [
          '--input-type=module',
          '-e',
          `import { spawnSync } from "node:child_process"; spawnSync(${JSON.stringify(liveBinary)}, ["-p", "ping"]);`,
        ],
        {
          cwd: guardDir,
          env: { ...process.env, NODE_OPTIONS: inheritedNodeOptions },
          encoding: 'utf8',
        },
      );
      assert.notEqual(probe.status, 0, `Expected guard to block ${liveBinary} spawn`);
      assert.match(probe.stderr, /FORBIDDEN_LIVE_CLI_SPAWN/);
    }

    const selfTestLines = readFileSync(forbiddenLog, 'utf8').trim().split(/\r?\n/);
    assert.equal(selfTestLines.length, 2);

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
