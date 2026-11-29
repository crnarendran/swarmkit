import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';

import { RunnerUnavailableError } from '../../scripts/lib/skill-evals/quota.mjs';
import {
  createClaudeJudge,
  createClaudeRunner,
  createGeminiRunner,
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
  it('invokes gemini -p per turn with isolated settings, strips API keys, and uses --resume on follow-up turns', async () => {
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
      assert.ok(opts.env.GEMINI_SYSTEM_MD);
      assert.equal(workspaceSettings.security, undefined);
      assert.deepEqual(workspaceSettings.tools, { core: [] });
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
      const res = await runner(makeDummyCase('gemini'), { runIndex: 0 });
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
});
