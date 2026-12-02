import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';

import { RunnerUnavailableError } from '../../scripts/lib/skill-evals/quota.mjs';
import {
  createClaudeJudge,
  createClaudeRunner,
  createDefaultRunners,
  createGeminiRunner,
  DEFAULT_CASE_TIMEOUT_MS,
  isPathInsideDir,
  makeRunTempDir,
} from '../../scripts/lib/skill-evals/runners.mjs';

const tempDirs = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop(), { recursive: true, force: true });
  }
});

function makeDummyCase(runnerName) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'runner-test-'));
  tempDirs.push(dir);
  const skillPath = path.join(dir, 'skill.md');
  writeFileSync(skillPath, '# Skill Instructions\nNever ask follow-up questions.\n', 'utf8');
  return {
    name: 'synthetic-case',
    runner: runnerName,
    skillPath,
    skillContent: '# Skill Instructions\nNever ask follow-up questions.\n',
    turns: ['First turn', 'Second turn'],
    tools: [
      {
        name: 'record_item',
        description: 'Record item',
        reply: { ok: true },
      },
    ],
  };
}

describe('gemini, claude, and judge runner adapters & exit-2 error classification', () => {
  it('invokes gemini -p per turn with isolated settings, pins utility aliases, trims context/tool bloat, strips API keys, and uses --resume on follow-up turns', async () => {
    const invocations = [];
    const spawnFn = async (cmd, args, opts) => {
      const workspaceSettings = JSON.parse(
        readFileSync(path.join(opts.cwd, '.gemini', 'settings.json'), 'utf8'),
      );
      invocations.push({ cmd, args, opts, workspaceSettings });
      assert.equal(opts.env.GEMINI_API_KEY, undefined);
      assert.equal(opts.env.GOOGLE_API_KEY, undefined);
      assert.equal(opts.env.ANTHROPIC_API_KEY, undefined);
      assert.equal(opts.env.GEMINI_CLI_SYSTEM_SETTINGS_PATH, undefined);
      assert.equal(opts.env.GEMINI_CLI_TRUST_WORKSPACE, 'true');
      assert.ok(opts.env.GEMINI_SYSTEM_MD);
      assert.equal(workspaceSettings.security, undefined);
      assert.deepEqual(workspaceSettings.tools, { core: ['mcp_eval_tools_record_item'] });
      assert.equal(workspaceSettings.context?.includeDirectoryTree, false);
      assert.deepEqual(workspaceSettings.context?.memoryBoundaryMarkers, []);
      assert.equal(workspaceSettings.skills?.enabled, false);
      assert.equal(workspaceSettings.experimental?.enableAgents, false);
      assert.equal(workspaceSettings.general?.plan?.enabled, false);
      assert.equal(workspaceSettings.useWriteTodos, false);
      assert.equal(workspaceSettings.model?.skipNextSpeakerCheck, true);
      assert.equal(workspaceSettings.model?.disableLoopDetection, true);
      assert.equal(
        workspaceSettings.modelConfigs?.customAliases?.['next-speaker-checker']?.modelConfig?.model,
        'gemini-3.6-flash',
      );
      assert.equal(
        workspaceSettings.modelConfigs?.customAliases?.classifier?.modelConfig?.model,
        'gemini-3.6-flash',
      );
      assert.equal(
        workspaceSettings.modelConfigs?.customAliases?.['chat-base-3']?.modelConfig?.generateContentConfig?.thinkingConfig?.thinkingLevel,
        'LOW',
      );
      assert.equal(workspaceSettings.mcpServers.eval_tools.trust, true);
      return {
        exitCode: 0,
        stdout: JSON.stringify({
          session_id: 'sess-1234',
          response: `Reply ${invocations.length}: the speed limit was 30 mph.`,
        }),
        stderr: '',
      };
    };

    const prevEnv = process.env.GEMINI_API_KEY;
    process.env.GEMINI_API_KEY = 'should-be-stripped';
    try {
      const runner = createGeminiRunner({ spawnFn });
      const dummyCase = { ...makeDummyCase('gemini'), model: 'gemini-3.6-flash' };
      const res = await runner(dummyCase, { runIndex: 0 });
      assert.equal(invocations.length, 2);
      for (const inv of invocations) {
        assert.ok(inv.args.includes('--skip-trust'));
        const extIdx = inv.args.indexOf('-e');
        assert.notEqual(extIdx, -1);
        assert.equal(inv.args[extIdx + 1], 'none');
        assert.ok(inv.args.includes('--allowed-mcp-server-names'));
        assert.ok(inv.args.includes('-p'));
      }
      assert.ok(!invocations[0].args.includes('--resume'));
      assert.ok(invocations[1].args.includes('--resume'));
      assert.equal(res.replies.length, 2);
      // Normal prose mentioning "speed limit" must NOT trigger false quota exit 2
      assert.match(res.replies[0], /speed limit/);
    } finally {
      if (prevEnv === undefined) delete process.env.GEMINI_API_KEY;
      else process.env.GEMINI_API_KEY = prevEnv;
    }
  });

  it('invokes claude -p with --strict-mcp-config, --system-prompt, stripped API keys, and multi-turn session resume', async () => {
    const invocations = [];
    const spawnFn = async (cmd, args, opts) => {
      invocations.push({ cmd, args, opts });
      assert.equal(opts.env.ANTHROPIC_API_KEY, undefined);
      return {
        exitCode: 0,
        stdout: JSON.stringify({
          type: 'result',
          is_error: false,
          result: `Claude turn ${invocations.length}`,
        }),
        stderr: '',
      };
    };

    const prevKey = process.env.ANTHROPIC_API_KEY;
    process.env.ANTHROPIC_API_KEY = 'should-not-leak';
    try {
      const runner = createClaudeRunner({ spawnFn });
      const res = await runner(makeDummyCase('claude'), { runIndex: 0 });
      assert.equal(invocations.length, 2);
      assert.ok(invocations[0].args.includes('-p'));
      assert.ok(invocations[0].args.includes('--strict-mcp-config'));
      assert.ok(invocations[0].args.includes('--session-id'));
      assert.ok(invocations[1].args.includes('--resume'));
      assert.deepEqual(res.replies, ['Claude turn 1', 'Claude turn 2']);
    } finally {
      if (prevKey === undefined) delete process.env.ANTHROPIC_API_KEY;
      else process.env.ANTHROPIC_API_KEY = prevKey;
    }
  });

  it('classifies missing CLI binary as RunnerUnavailableError (exit 2)', async () => {
    const spawnFn = async () => {
      const err = new Error('spawn gemini ENOENT');
      err.code = 'ENOENT';
      throw err;
    };
    const runner = createGeminiRunner({ spawnFn });
    await assert.rejects(
      () => runner(makeDummyCase('gemini'), { runIndex: 0 }),
      (err) => {
        assert.ok(err instanceof RunnerUnavailableError);
        assert.equal(err.exitCode, 2);
        assert.equal(err.reason, 'missing_cli');
        return true;
      },
    );
  });

  it('classifies missing sign-in / auth errors as RunnerUnavailableError (exit 2)', async () => {
    const spawnFn = async () => ({
      exitCode: 1,
      stdout: '',
      stderr: 'Error: Not logged in. Please run `claude auth login` to sign in.',
    });
    const runner = createClaudeRunner({ spawnFn });
    await assert.rejects(
      () => runner(makeDummyCase('claude'), { runIndex: 0 }),
      (err) => {
        assert.ok(err instanceof RunnerUnavailableError);
        assert.equal(err.exitCode, 2);
        assert.equal(err.reason, 'auth_missing');
        return true;
      },
    );
  });

  it('classifies quota and rate-limit messages in stdout or stderr as RunnerUnavailableError (exit 2)', async () => {
    const quotaOutputs = [
      {
        exitCode: 1,
        stdout: '',
        stderr: 'RESOURCE_EXHAUSTED (code 429): Individual quota reached. Resets in 2h10m',
      },
      {
        exitCode: 0,
        stdout: JSON.stringify({
          type: 'result',
          is_error: true,
          result: "You've hit your limit · resets 6pm (UTC)",
        }),
        stderr: '',
      },
    ];

    for (const sample of quotaOutputs) {
      const runner = createClaudeRunner({ spawnFn: async () => sample });
      await assert.rejects(
        () => runner(makeDummyCase('claude'), { runIndex: 0 }),
        (err) => {
          assert.ok(err instanceof RunnerUnavailableError);
          assert.equal(err.exitCode, 2);
          assert.equal(err.reason, 'quota_exceeded');
          return true;
        },
      );
    }
  });

  it('runs judge checks via claude -p and always reports status "review", never "pass" or "fail"', async () => {
    const judge = createClaudeJudge({
      spawnFn: async () => ({
        exitCode: 0,
        stdout: JSON.stringify({
          type: 'result',
          is_error: false,
          result: JSON.stringify({ flagged: true, note: 'Closing joke repeated from memory.' }),
        }),
        stderr: '',
      }),
    });

    const outcome = await judge({
      rubric: 'Uses a fresh closing joke',
      turns: ['Tell a joke'],
      replies: ['Why did the chicken cross the road?'],
      calls: [],
    });

    assert.equal(outcome.status, 'review');
    assert.NotEqual?.(outcome.status, 'pass');
    assert.notEqual(outcome.status, 'pass');
    assert.notEqual(outcome.status, 'fail');
    assert.match(outcome.note, /Closing joke repeated/);
  });

  it('maps exit 55 untrusted-folder multi-line stderr to RunnerUnavailableError (exit 2) without 300-char truncation', async () => {
    const multiLineStderr = [
      'Security Warning: Skipping system settings file in insecure temporary folder.',
      'Warning line 2: workspace folder verification is required before enabling workspace tools in headless mode.',
      'Warning line 3: parent directory permissions allow write access by non-administrator accounts on this host.',
      'Error (exit 55): Gemini CLI is not running in a trusted directory.',
      'To proceed, either use `--skip-trust`, set the `GEMINI_CLI_TRUST_WORKSPACE=true` environment variable, or run `gemini` interactively once to trust this folder.',
    ].join('\n');
    assert.ok(multiLineStderr.length > 350);

    const runner = createGeminiRunner({
      spawnFn: async () => ({
        exitCode: 55,
        stdout: '',
        stderr: multiLineStderr,
      }),
    });

    await assert.rejects(
      () => runner(makeDummyCase('gemini'), { runIndex: 0 }),
      (err) => {
        assert.ok(err instanceof RunnerUnavailableError);
        assert.equal(err.exitCode, 2);
        assert.ok(
          err.message.includes('GEMINI_CLI_TRUST_WORKSPACE=true'),
          `Expected full multi-line stderr to be preserved, got: ${err.message}`,
        );
        assert.ok(err.message.includes('--skip-trust'));
        return true;
      },
    );
  });

  it('supports --gemini-auth api-key via SKILL_EVALS_GEMINI_API_KEY only, sets gemini-api-key workspace auth, strips billing vars, and never puts the key in argv', async () => {
    const canaryValue = ['canary', 'probe', 'alpha'].join('-');
    const captured = [];

    const runner = createGeminiRunner({
      geminiAuth: 'api-key',
      envSource: {
        ...process.env,
        SKILL_EVALS_GEMINI_API_KEY: canaryValue,
        GOOGLE_API_KEY: 'stripped-one',
        GOOGLE_GENAI_USE_VERTEXAI: 'true',
        GOOGLE_CLOUD_PROJECT: 'stripped-two',
        ANTHROPIC_API_KEY: 'stripped-three',
      },
      spawnFn: async (cmd, args, opts) => {
        const ws = JSON.parse(readFileSync(path.join(opts.cwd, '.gemini', 'settings.json'), 'utf8'));
        captured.push({ args, env: opts.env, ws });
        return {
          exitCode: 0,
          stdout: JSON.stringify({ session_id: 's1', response: 'Done.' }),
          stderr: '',
        };
      },
    });

    await runner(makeDummyCase('gemini'), { runIndex: 0 });
    assert.equal(captured.length, 2);
    for (const c of captured) {
      assert.equal(c.env.GEMINI_API_KEY, canaryValue);
      assert.ok(c.env.GEMINI_CLI_HOME);
      assert.equal(c.env.SKILL_EVALS_GEMINI_API_KEY, undefined);
      assert.equal(c.env.GOOGLE_API_KEY, undefined);
      assert.equal(c.env.GOOGLE_GENAI_USE_VERTEXAI, undefined);
      assert.equal(c.env.GOOGLE_CLOUD_PROJECT, undefined);
      assert.equal(c.env.ANTHROPIC_API_KEY, undefined);
      assert.equal(c.args.some((a) => String(a).includes(canaryValue)), false);
      assert.equal(c.ws.security?.auth?.selectedType, 'gemini-api-key');
      assert.deepEqual(c.ws.tools, { core: ['mcp_eval_tools_record_item'] });
    }
  });

  it('exits 2 with "SKILL_EVALS_GEMINI_API_KEY is not set" when api-key mode is chosen and the env var is missing or blank', async () => {
    for (const badVal of [undefined, '', '   ']) {
      const envSource = { ...process.env };
      if (badVal === undefined) delete envSource.SKILL_EVALS_GEMINI_API_KEY;
      else envSource.SKILL_EVALS_GEMINI_API_KEY = badVal;

      const runner = createGeminiRunner({
        geminiAuth: 'api-key',
        envSource,
        spawnFn: async () => {
          throw new Error('spawnFn must not be called when SKILL_EVALS_GEMINI_API_KEY is missing');
        },
      });

      await assert.rejects(
        () => runner(makeDummyCase('gemini'), { runIndex: 0 }),
        (err) => {
          assert.ok(err instanceof RunnerUnavailableError);
          assert.equal(err.exitCode, 2);
          assert.match(err.message, /SKILL_EVALS_GEMINI_API_KEY is not set/);
          return true;
        },
      );
    }
  });

  it('treats 429, RESOURCE_EXHAUSTED, or "quota" in CLI error output as quota_exceeded (exit 2)', async () => {
    const samples = [
      { exitCode: 1, stdout: '', stderr: 'HTTP 429 from upstream endpoint' },
      { exitCode: 1, stdout: '', stderr: 'Error: RESOURCE_EXHAUSTED on free tier' },
      { exitCode: 1, stdout: '', stderr: 'Request rejected: daily quota has been reached for this project' },
      {
        exitCode: 503,
        stdout: '',
        stderr: 'RetryableQuotaError: This model is currently experiencing high demand. Please try again later.',
      },
    ];
    for (const sample of samples) {
      const runner = createGeminiRunner({
        spawnFn: async () => sample,
      });
      await assert.rejects(
        () => runner(makeDummyCase('gemini'), { runIndex: 0 }),
        (err) => {
          assert.ok(err instanceof RunnerUnavailableError);
          assert.equal(err.exitCode, 2);
          assert.equal(err.reason, 'quota_exceeded');
          return true;
        },
      );
    }
  });

  it('keeps redacted gemini-client-error-*.json and local telemetry logs only when keepCliArtifactsDir is enabled', async () => {
    const canaryValue = ['canary', 'artifact', 'probe'].join('+');
    const outRoot = mkdtempSync(path.join(os.tmpdir(), 'kept-artifacts-'));
    tempDirs.push(outRoot);

    // 1. Default off: telemetry is not enabled in workspace settings
    const defaultRunner = createGeminiRunner({
      spawnFn: async (_cmd, _args, opts) => {
        const ws = JSON.parse(readFileSync(path.join(opts.cwd, '.gemini', 'settings.json'), 'utf8'));
        assert.equal(ws.telemetry, undefined);
        return {
          exitCode: 0,
          stdout: JSON.stringify({ session_id: 's0', response: 'ok' }),
          stderr: '',
        };
      },
    });
    await defaultRunner(makeDummyCase('gemini'), { runIndex: 0 });
    assert.deepEqual(readdirSync(outRoot), []);

    // 2. Enabled: configures local telemetry outfile, copies telemetry + gemini-client-error-*.json even on 503 failure, and scrubs secrets
    const artifactDir = path.join(outRoot, 'diag-run');
    const diagRunner = createGeminiRunner({
      geminiAuth: 'api-key',
      keepCliArtifactsDir: artifactDir,
      envSource: {
        ...process.env,
        SKILL_EVALS_GEMINI_API_KEY: canaryValue,
      },
      spawnFn: async (_cmd, _args, opts) => {
        const ws = JSON.parse(readFileSync(path.join(opts.cwd, '.gemini', 'settings.json'), 'utf8'));
        assert.equal(ws.telemetry?.enabled, true);
        assert.equal(ws.telemetry?.target, 'local');
        assert.ok(ws.telemetry?.outfile);
        assert.equal(opts.env.GEMINI_TELEMETRY_ENABLED, 'true');
        assert.equal(opts.env.GEMINI_TELEMETRY_TARGET, 'local');
        assert.equal(opts.env.GEMINI_TELEMETRY_OUTFILE, ws.telemetry.outfile);

        // Simulate CLI writing local telemetry and a gemini-client-error dump containing raw + URL-encoded secret
        writeFileSync(
          ws.telemetry.outfile,
          JSON.stringify({
            event: 'gemini_cli.api_error',
            model_name: 'gemini-3.6-flash',
            url: `https://generativelanguage.googleapis.com/v1beta/models/gemini-3.6-flash?key=${encodeURIComponent(canaryValue)}`,
            rawHeader: canaryValue,
          }),
          'utf8',
        );
        writeFileSync(
          path.join(opts.env.TMP, 'gemini-client-error-Turn.run-2026-11-29T17-00-00Z.json'),
          JSON.stringify({
            error: { message: `503 RetryableQuotaError with token=${canaryValue}` },
            context: [{ role: 'user', parts: [{ text: 'First turn' }] }],
          }),
          'utf8',
        );

        return {
          exitCode: 503,
          stdout: '',
          stderr: 'RetryableQuotaError: This model is currently experiencing high demand.',
        };
      },
    });

    await assert.rejects(
      () => diagRunner(makeDummyCase('gemini'), { runIndex: 0 }),
      (err) => {
        assert.ok(err instanceof RunnerUnavailableError);
        assert.equal(err.exitCode, 2);
        assert.equal(err.reason, 'quota_exceeded');
        return true;
      },
    );

    const runSubdir = path.join(artifactDir, 'synthetic-case-run-1');
    assert.equal(existsSync(runSubdir), true);
    const keptFiles = readdirSync(runSubdir).sort();
    assert.ok(keptFiles.some((f) => f.startsWith('gemini-client-error-') && f.endsWith('.json')));
    assert.ok(keptFiles.some((f) => f.startsWith('telemetry-') && f.endsWith('.log')));

    for (const file of keptFiles) {
      const text = readFileSync(path.join(runSubdir, file), 'utf8');
      assert.equal(text.includes(canaryValue), false, `Kept artifact ${file} leaked raw secret`);
      assert.equal(
        text.includes(encodeURIComponent(canaryValue)),
        false,
        `Kept artifact ${file} leaked URL-encoded secret`,
      );
    }
  });

  it('places Gemini run workspace, isolated home, and temp directories outside os.homedir() even when TEMP/TMP point under the user profile', async () => {
    const homeSubTemp = mkdtempSync(path.join(os.homedir(), '.skill-evals-profile-tmp-'));
    tempDirs.push(homeSubTemp);
    assert.equal(isPathInsideDir(homeSubTemp, os.homedir()), true);

    const observedPaths = [];
    const runner = createGeminiRunner({
      geminiAuth: 'api-key',
      envSource: {
        ...process.env,
        SKILL_EVALS_GEMINI_API_KEY: ['canary', 'temp', 'isolation'].join('-'),
        TEMP: homeSubTemp,
        TMP: homeSubTemp,
        TMPDIR: homeSubTemp,
      },
      spawnFn: async (_cmd, _args, opts) => {
        observedPaths.push({
          cwd: opts.cwd,
          home: opts.env.GEMINI_CLI_HOME,
          tmp: opts.env.TMP,
          temp: opts.env.TEMP,
          tmpdir: opts.env.TMPDIR,
        });
        return {
          exitCode: 0,
          stdout: JSON.stringify({ session_id: 's-neutral', response: 'Done.' }),
          stderr: '',
        };
      },
    });

    await runner({ ...makeDummyCase('gemini'), turns: ['Single turn'] }, { runIndex: 0 });
    assert.equal(observedPaths.length, 1);
    for (const [key, dirPath] of Object.entries(observedPaths[0])) {
      assert.equal(
        isPathInsideDir(dirPath, os.homedir()),
        false,
        `Expected ${key} (${dirPath}) to be outside os.homedir()`,
      );
    }
  });

  it('fails closed (exit 2) when TEMP is inside os.homedir() and all neutral temp candidates are unwritable, never falling back to a profile path', async () => {
    const homeSubTemp = mkdtempSync(path.join(os.homedir(), '.skill-evals-profile-fallback-'));
    tempDirs.push(homeSubTemp);

    const blockerHolder = mkdtempSync(path.join(os.tmpdir(), 'unwritable-blocker-'));
    tempDirs.push(blockerHolder);
    const blockerFile = path.join(blockerHolder, 'regular-file-not-dir');
    writeFileSync(blockerFile, 'blocked', 'utf8');

    const unwritableCandidates = [
      blockerFile,
      path.join(blockerFile, 'cannot-mkdir-under-file'),
      homeSubTemp, // Even if a candidate points inside homedir, it must be rejected
    ];

    // 1. Direct makeRunTempDir check: throws exit 2 and never returns a path inside os.homedir()
    assert.throws(
      () =>
        makeRunTempDir('skill-eval-gemini-', {
          envSource: {
            TEMP: homeSubTemp,
            TMP: homeSubTemp,
            TMPDIR: homeSubTemp,
          },
          runnerName: 'gemini',
          neutralTempCandidates: unwritableCandidates,
        }),
      (err) => {
        assert.ok(err instanceof RunnerUnavailableError);
        assert.equal(err.exitCode, 2);
        assert.match(err.message, /no temp root outside the user profile; set SKILL_EVALS_TMPDIR/);
        return true;
      },
    );

    // 2. Also fails closed if SKILL_EVALS_TMPDIR itself points inside os.homedir()
    assert.throws(
      () =>
        makeRunTempDir('skill-eval-gemini-', {
          envSource: {
            SKILL_EVALS_TMPDIR: homeSubTemp,
          },
          runnerName: 'gemini',
        }),
      (err) => {
        assert.ok(err instanceof RunnerUnavailableError);
        assert.equal(err.exitCode, 2);
        assert.match(err.message, /no temp root outside the user profile; set SKILL_EVALS_TMPDIR/);
        return true;
      },
    );

    // 3. End-to-end through createGeminiRunner: rejects with exit 2 and never invokes spawnFn
    let spawnCalled = false;
    const runner = createGeminiRunner({
      geminiAuth: 'api-key',
      neutralTempCandidates: unwritableCandidates,
      envSource: {
        ...process.env,
        SKILL_EVALS_GEMINI_API_KEY: ['canary', 'fail', 'closed'].join('-'),
        TEMP: homeSubTemp,
        TMP: homeSubTemp,
        TMPDIR: homeSubTemp,
      },
      spawnFn: async () => {
        spawnCalled = true;
        return { exitCode: 0, stdout: '{}', stderr: '' };
      },
    });

    await assert.rejects(
      () => runner({ ...makeDummyCase('gemini'), turns: ['Single turn'] }, { runIndex: 0 }),
      (err) => {
        assert.ok(err instanceof RunnerUnavailableError);
        assert.equal(err.exitCode, 2);
        assert.match(err.message, /no temp root outside the user profile; set SKILL_EVALS_TMPDIR/);
        return true;
      },
    );
    assert.equal(spawnCalled, false);
  });

  it('keeps default timeout at 180000ms per turn on multi-turn cases and applies shared per-case deadline only when caseTimeoutMs is given', async () => {
    assert.equal(DEFAULT_CASE_TIMEOUT_MS, 180_000);

    // 1. Default (no caseTimeoutMs): a 2-turn case gets a full 180000ms on BOTH Turn 1 and Turn 2
    const seenDefaultGeminiTimeouts = [];
    const seenDefaultClaudeTimeouts = [];
    const defaultRunners = createDefaultRunners({
      gemini: {
        spawnFn: async (_cmd, _args, opts) => {
          seenDefaultGeminiTimeouts.push(opts.timeoutMs);
          await new Promise((r) => setTimeout(r, 25));
          return { exitCode: 0, stdout: JSON.stringify({ session_id: 's1', response: 'ok' }), stderr: '' };
        },
      },
      claude: {
        spawnFn: async (_cmd, _args, opts) => {
          seenDefaultClaudeTimeouts.push(opts.timeoutMs);
          await new Promise((r) => setTimeout(r, 25));
          return { exitCode: 0, stdout: JSON.stringify({ type: 'result', is_error: false, result: 'ok' }), stderr: '' };
        },
      },
    });

    await defaultRunners.gemini({ ...makeDummyCase('gemini'), turns: ['Turn 1', 'Turn 2'] }, { runIndex: 0 });
    await defaultRunners.claude({ ...makeDummyCase('claude'), turns: ['Turn 1', 'Turn 2'] }, { runIndex: 0 });
    assert.deepEqual(seenDefaultGeminiTimeouts, [180_000, 180_000]);
    assert.deepEqual(seenDefaultClaudeTimeouts, [180_000, 180_000]);

    // 2. Explicit caseTimeoutMs: applies a shared per-case deadline across turns
    const seenCustomGeminiTimeouts = [];
    const seenCustomClaudeTimeouts = [];
    const customRunners = createDefaultRunners({
      caseTimeoutMs: 300_000,
      gemini: {
        spawnFn: async (_cmd, _args, opts) => {
          seenCustomGeminiTimeouts.push(opts.timeoutMs);
          await new Promise((r) => setTimeout(r, 25));
          return { exitCode: 0, stdout: JSON.stringify({ session_id: 's2', response: 'ok' }), stderr: '' };
        },
      },
      claude: {
        spawnFn: async (_cmd, _args, opts) => {
          seenCustomClaudeTimeouts.push(opts.timeoutMs);
          await new Promise((r) => setTimeout(r, 25));
          return { exitCode: 0, stdout: JSON.stringify({ type: 'result', is_error: false, result: 'ok' }), stderr: '' };
        },
      },
    });

    await customRunners.gemini({ ...makeDummyCase('gemini'), turns: ['Turn 1', 'Turn 2'] }, { runIndex: 0 });
    await customRunners.claude({ ...makeDummyCase('claude'), turns: ['Turn 1', 'Turn 2'] }, { runIndex: 0 });
    assert.equal(seenCustomGeminiTimeouts[0], 300_000);
    assert.ok(seenCustomGeminiTimeouts[1] < 300_000 && seenCustomGeminiTimeouts[1] > 290_000);
    assert.equal(seenCustomClaudeTimeouts[0], 300_000);
    assert.ok(seenCustomClaudeTimeouts[1] < 300_000 && seenCustomClaudeTimeouts[1] > 290_000);

    // 3. Multi-turn shared case budget exhaustion: if Turn 1 consumes past caseTimeoutMs, Turn 2 fails closed with exit 2
    const slowRunner = createGeminiRunner({
      caseTimeoutMs: 40,
      spawnFn: async () => {
        await new Promise((r) => setTimeout(r, 60));
        return { exitCode: 0, stdout: JSON.stringify({ session_id: 's3', response: 'turn1' }), stderr: '' };
      },
    });
    await assert.rejects(
      () => slowRunner({ ...makeDummyCase('gemini'), turns: ['Turn 1', 'Turn 2'] }, { runIndex: 0 }),
      (err) => {
        assert.ok(err instanceof RunnerUnavailableError);
        assert.equal(err.exitCode, 2);
        assert.match(err.message, /timed out after 40ms/);
        return true;
      },
    );
  });
});
