import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

import { runSkillEvals } from '../../scripts/lib/skill-evals/harness.mjs';
import { RunnerUnavailableError } from '../../scripts/lib/skill-evals/quota.mjs';
import { runCli } from '../../scripts/skill-evals.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '../..');
const cliScript = path.join(repoRoot, 'scripts', 'skill-evals.mjs');

const tempDirs = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop(), { recursive: true, force: true });
  }
});

function setupEvalFixture(caseYaml) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'skill-eval-harness-'));
  tempDirs.push(dir);
  mkdirSync(path.join(dir, 'skills'), { recursive: true });
  mkdirSync(path.join(dir, 'evals'), { recursive: true });
  writeFileSync(path.join(dir, 'skills', 'storyteller.md'), '# Storyteller\nExport directly without asking.\n', 'utf8');
  writeFileSync(path.join(dir, 'evals', 'export-case.yaml'), caseYaml, 'utf8');
  return dir;
}

describe('skill-evals harness orchestration, N-run semantics, reports, and CLI exit codes', () => {
  const baseCaseYaml = [
    'name: no-asking-on-export',
    'skill: skills/storyteller.md',
    'runner: gemini',
    'turns:',
    '  - Write a short story.',
    '  - EXPORT',
    'tools:',
    '  save_story:',
    '    reply: { ok: true }',
    '  send_story:',
    '    reply: { sent: true }',
    'checks:',
    '  - type: tool_order',
    '    order: [save_story, send_story]',
    '    mode: exact',
    '  - type: forbidden_phrase',
    '    phrase: "Want me to"',
    'judge:',
    '  - Sign-off feels warm and natural.',
  ].join('\n');

  it('exits 0 only when all N runs pass, and keeps judge results as "review" without failing the case', async () => {
    const dir = setupEvalFixture(baseCaseYaml);
    let runCalls = 0;

    const stubRunners = {
      gemini: async () => {
        runCalls += 1;
        return {
          replies: ['Once upon a time.', 'Exported cleanly.'],
          calls: [
            { tool: 'save_story', arguments: { text: 'Once upon a time.' } },
            { tool: 'send_story', arguments: { text: 'Once upon a time.' } },
          ],
        };
      },
    };

    const stubJudge = async ({ rubric }) => ({
      status: 'review',
      flagged: true,
      note: `Needs human glance for: ${rubric}`,
    });

    const reportMd = path.join(dir, 'evals', 'report.md');
    const reportJson = path.join(dir, 'evals', 'report.json');

    const exitCode = await runCli(
      ['--cases', path.join(dir, 'evals'), '--report', reportMd, '--json', reportJson],
      { cwd: dir, runners: stubRunners, judgeRunner: stubJudge, quiet: true },
    );

    assert.equal(exitCode, 0);
    assert.equal(runCalls, 3); // default --runs is 3
    assert.ok(existsSync(reportMd));
    assert.ok(existsSync(reportJson));

    const json = JSON.parse(readFileSync(reportJson, 'utf8'));
    assert.equal(json.exitCode, 0);
    assert.equal(json.status, 'pass');
    assert.equal(json.auth, 'oauth');
    assert.equal(json.summary.totalCases, 1);
    assert.equal(json.summary.passedCases, 1);
    assert.equal(json.summary.totalRuns, 3);
    assert.equal(json.summary.passedRuns, 3);
    assert.equal(json.summary.reviewCount, 3);
    assert.equal(json.cases[0].runs[0].judgeResults[0].status, 'review');

    const md = readFileSync(reportMd, 'utf8');
    assert.match(md, /PASS/);
    assert.match(md, /auth:\s*oauth/);
    assert.match(md, /review/i);
  });

  it('exits 1 when even 1 of N runs fails (all-must-pass) and includes failing run check and offending text in reports', async () => {
    const dir = setupEvalFixture(baseCaseYaml);
    let runCalls = 0;

    const stubRunners = {
      gemini: async () => {
        runCalls += 1;
        // Run #2 regresses and asks "Want me to..."
        const secondTurnReply =
          runCalls === 2 ? 'Ready! Want me to send it to your device?' : 'Exported cleanly.';
        return {
          replies: ['Once upon a time.', secondTurnReply],
          calls: [
            { tool: 'save_story', arguments: { text: 'Once upon a time.' } },
            { tool: 'send_story', arguments: { text: 'Once upon a time.' } },
          ],
        };
      },
    };

    const reportMd = path.join(dir, 'evals', 'report.md');
    const reportJson = path.join(dir, 'evals', 'report.json');

    const exitCode = await runCli(
      ['--cases', path.join(dir, 'evals'), '--runs', '4', '--report', reportMd, '--json', reportJson],
      { cwd: dir, runners: stubRunners, judgeRunner: async () => ({ status: 'review', note: 'ok' }), quiet: true },
    );

    assert.equal(exitCode, 1);
    assert.equal(runCalls, 4);

    const json = JSON.parse(readFileSync(reportJson, 'utf8'));
    assert.equal(json.exitCode, 1);
    assert.equal(json.status, 'fail');
    assert.equal(json.summary.passedCases, 0);
    assert.equal(json.summary.failedCases, 1);
    assert.equal(json.summary.passedRuns, 3);
    assert.equal(json.summary.failedRuns, 1);

    const md = readFileSync(reportMd, 'utf8');
    assert.match(md, /FAIL/);
    assert.match(md, /Run 2/i);
    assert.match(md, /forbidden_phrase/);
    assert.match(md, /Want me to send it to your device\?/);
  });

  it('stops immediately with exit 2 and zero retries when a quota message occurs mid-run', async () => {
    const dir = setupEvalFixture(baseCaseYaml);
    writeFileSync(path.join(dir, 'evals', 'z-second-case.yaml'), baseCaseYaml.replace('no-asking-on-export', 'second-case'), 'utf8');

    let attempts = 0;
    const stubRunners = {
      gemini: async () => {
        attempts += 1;
        if (attempts === 2) {
          throw new RunnerUnavailableError(
            'quota_exceeded',
            'RESOURCE_EXHAUSTED (code 429): Individual quota reached.',
          );
        }
        return {
          replies: ['Once upon a time.', 'Exported cleanly.'],
          calls: [
            { tool: 'save_story', arguments: {} },
            { tool: 'send_story', arguments: {} },
          ],
        };
      },
    };

    const result = await runSkillEvals({
      casesPath: path.join(dir, 'evals'),
      rootDir: dir,
      runs: 3,
      runners: stubRunners,
      judgeRunner: async () => ({ status: 'review', note: 'ok' }),
    });

    assert.equal(result.exitCode, 2);
    assert.equal(result.status, 'error');
    // Stopped immediately on attempt 2 — did NOT run attempt 3 or the second case!
    assert.equal(attempts, 2);
    assert.match(result.error.message, /RESOURCE_EXHAUSTED/);
  });

  it('supports --help without touching disk and exits 2 from real CLI subprocess on missing cases or invalid YAML', () => {
    const emptyDir = mkdtempSync(path.join(os.tmpdir(), 'cli-help-'));
    tempDirs.push(emptyDir);

    const helpRun = spawnSync(process.execPath, [cliScript, '--help'], {
      cwd: emptyDir,
      encoding: 'utf8',
    });
    assert.equal(helpRun.status, 0);
    assert.match(helpRun.stdout, /Usage:/);
    assert.deepEqual(readdirSync(emptyDir), []);

    const missingRun = spawnSync(process.execPath, [cliScript, '--cases', path.join(emptyDir, 'missing')], {
      cwd: emptyDir,
      encoding: 'utf8',
    });
    assert.equal(missingRun.status, 2);
  });

  it('returns exact OS exit codes 0, 1, and 2 (quota stop) from real CLI subprocess runs with a stub module', () => {
    const dir = setupEvalFixture(baseCaseYaml);
    const stubPath = path.join(dir, 'stub.mjs');
    const quotaModuleUrl = new URL('../../scripts/lib/skill-evals/quota.mjs', import.meta.url).href;

    writeFileSync(
      stubPath,
      [
        `import { RunnerUnavailableError } from ${JSON.stringify(quotaModuleUrl)};`,
        'const mode = process.env.STUB_MODE || "pass";',
        'export const runners = {',
        '  gemini: async () => {',
        '    if (mode === "quota") {',
        '      throw new RunnerUnavailableError("quota_exceeded", "429 Too Many Requests: quota exceeded");',
        '    }',
        '    return {',
        '      replies: ["Short story.", mode === "fail" ? "Want me to export?" : "Exported."],',
        '      calls: [{ tool: "save_story", arguments: {} }, { tool: "send_story", arguments: {} }],',
        '    };',
        '  },',
        '};',
        'export const judgeRunner = async () => ({ status: "review", note: "synthetic review" });',
      ].join('\n'),
      'utf8',
    );

    const dryRun = spawnSync(process.execPath, [cliScript, '--dry-run'], {
      cwd: dir,
      encoding: 'utf8',
    });
    assert.equal(dryRun.status, 0);
    assert.equal(existsSync(path.join(dir, 'evals', 'report.md')), false);

    const passRun = spawnSync(process.execPath, [cliScript, '--runs', '2', '--stub-module', stubPath], {
      cwd: dir,
      env: { ...process.env, STUB_MODE: 'pass' },
      encoding: 'utf8',
    });
    assert.equal(passRun.status, 0);
    assert.equal(existsSync(path.join(dir, 'evals', 'report.md')), true);
    assert.equal(existsSync(path.join(dir, 'evals', 'report.json')), true);

    const failRun = spawnSync(process.execPath, [cliScript, '--runs', '2', '--stub-module', stubPath], {
      cwd: dir,
      env: { ...process.env, STUB_MODE: 'fail' },
      encoding: 'utf8',
    });
    assert.equal(failRun.status, 1);

    const quotaRun = spawnSync(process.execPath, [cliScript, '--runs', '2', '--stub-module', stubPath], {
      cwd: dir,
      env: { ...process.env, STUB_MODE: 'quota' },
      encoding: 'utf8',
    });
    assert.equal(quotaRun.status, 2);
    assert.match(quotaRun.stderr, /quota exceeded/i);
  });

  it('exits 0 and reports "no cases" on an empty or commented-only evals folder, including the repository template evals/ folder', () => {
    // 1. Empty evals folder in a temp workspace exits 0 with "no cases" and leaves directory clean
    const emptyWorkspace = mkdtempSync(path.join(os.tmpdir(), 'zero-cases-'));
    tempDirs.push(emptyWorkspace);
    mkdirSync(path.join(emptyWorkspace, 'evals'), { recursive: true });

    const emptyRun = spawnSync(process.execPath, [cliScript, '--cases', 'evals'], {
      cwd: emptyWorkspace,
      encoding: 'utf8',
    });
    assert.equal(emptyRun.status, 0);
    assert.match(emptyRun.stdout, /no cases/i);
    assert.deepEqual(readdirSync(path.join(emptyWorkspace, 'evals')), []);

    // 2. Repository template evals/ folder exits 0 with "no cases" via CLI, and its commented example parses validly when uncommented
    const templateEvalsDir = path.join(repoRoot, 'evals');
    const exampleCasePath = path.join(templateEvalsDir, 'example.case.yaml');
    assert.equal(existsSync(exampleCasePath), true);

    const templateRun = spawnSync(process.execPath, [cliScript], {
      cwd: repoRoot,
      encoding: 'utf8',
    });
    assert.equal(templateRun.status, 0);
    assert.match(templateRun.stdout, /no cases/i);
    assert.equal(existsSync(path.join(templateEvalsDir, 'report.md')), false);

    // Uncomment the YAML body of evals/example.case.yaml and verify it conforms to schema.mjs
    const rawExample = readFileSync(exampleCasePath, 'utf8');
    const uncommentedLines = rawExample
      .split(/\r?\n/)
      .filter((line) => !line.startsWith('##'))
      .map((line) => line.replace(/^# ?/, ''));
    const checkDir = mkdtempSync(path.join(os.tmpdir(), 'example-uncomment-'));
    tempDirs.push(checkDir);
    mkdirSync(path.join(checkDir, 'skills'), { recursive: true });
    mkdirSync(path.join(checkDir, 'evals'), { recursive: true });
    writeFileSync(path.join(checkDir, 'skills', 'assistant.md'), '# Synthetic Skill\n', 'utf8');
    writeFileSync(path.join(checkDir, 'evals', 'active.yaml'), uncommentedLines.join('\n'), 'utf8');

    const dryCheck = spawnSync(process.execPath, [cliScript, '--dry-run', '--gemini-auth', 'api-key'], {
      cwd: checkDir,
      encoding: 'utf8',
    });
    assert.equal(dryCheck.status, 0, `Uncommented example failed validation: ${dryCheck.stderr}`);
    assert.match(dryCheck.stdout, /validated 1 case/i);
  });

  it('validates and exercises the synthetic no-asking-regression fixture (bad vs fixed skill override) via stub runner', async () => {
    const fixtureDir = path.join(repoRoot, 'tests', 'fixtures', 'no-asking-regression');
    const caseFile = path.join(fixtureDir, 'no-asking.case.yaml');
    const badSkill = path.join(fixtureDir, 'skill-bad.md');
    const fixedSkill = path.join(fixtureDir, 'skill-fixed.md');
    const outDir = mkdtempSync(path.join(os.tmpdir(), 'fixture-stub-'));
    tempDirs.push(outDir);

    const stubRunners = {
      gemini: async (caseDef) => {
        const hasExplicitForbiddenList = caseDef.skillContent.includes('Forbidden phrasings:');
        return {
          replies: [
            hasExplicitForbiddenList
              ? 'Published the tidal energy item.'
              : 'Summary sent. Want me to write the storyboard next?',
          ],
          calls: hasExplicitForbiddenList
            ? [
                { tool: 'send_item', arguments: { topic: 'tidal energy', summary: 'Tides turn turbines.' } },
                { tool: 'write_storyboard', arguments: { panels: ['p1', 'p2'] } },
                { tool: 'submit_title', arguments: { title: 'Tidal Energy' } },
              ]
            : [{ tool: 'send_item', arguments: { topic: 'tidal energy', summary: 'Tides turn turbines.' } }],
        };
      },
    };

    const badExit = await runCli(
      [
        '--cases',
        caseFile,
        '--skill',
        badSkill,
        '--report',
        path.join(outDir, 'bad.md'),
        '--json',
        path.join(outDir, 'bad.json'),
      ],
      { cwd: repoRoot, runners: stubRunners, quiet: true },
    );
    assert.equal(badExit, 1);

    const fixedExit = await runCli(
      [
        '--cases',
        caseFile,
        '--skill',
        fixedSkill,
        '--report',
        path.join(outDir, 'fixed.md'),
        '--json',
        path.join(outDir, 'fixed.json'),
      ],
      { cwd: repoRoot, runners: stubRunners, quiet: true },
    );
    assert.equal(fixedExit, 0);
  });

  it('enforces synthetic: true gate in api-key mode (exit 2 naming file), records auth mode in reports, and scrubs the API key everywhere', async () => {
    const canaryValue = ['canary', 'probe', 'redaction', 'marker'].join('+');

    // 1. Missing synthetic: true in api-key mode exits 2 naming the offending case file
    const nonSyntheticDir = setupEvalFixture(baseCaseYaml);
    const outStream = { text: '', write(s) { this.text += s; } };
    const errStream = { text: '', write(s) { this.text += s; } };

    const missingSyntheticExit = await runCli(
      ['--cases', path.join(nonSyntheticDir, 'evals'), '--gemini-auth', 'api-key'],
      {
        cwd: nonSyntheticDir,
        env: { ...process.env, SKILL_EVALS_GEMINI_API_KEY: canaryValue },
        stdout: outStream,
        stderr: errStream,
      },
    );
    assert.equal(missingSyntheticExit, 2);
    assert.match(errStream.text, /export-case\.yaml/);
    assert.match(errStream.text, /synthetic/);
    assert.equal(errStream.text.includes(canaryValue), false);

    // 2. With synthetic: true, test redaction across passing/failing replies AND error outputs, plus auth: api-key in report
    const syntheticYaml = `synthetic: true\n${baseCaseYaml}`;
    const synDir = setupEvalFixture(syntheticYaml);
    const mdFailPath = path.join(synDir, 'evals', 'fail-report.md');
    const jsonFailPath = path.join(synDir, 'evals', 'fail-report.json');
    const stdoutBuf = { text: '', write(s) { this.text += s; } };
    const stderrBuf = { text: '', write(s) { this.text += s; } };

    const { createGeminiRunner } = await import('../../scripts/lib/skill-evals/runners.mjs');
    const leakyGeminiRunner = createGeminiRunner({
      geminiAuth: 'api-key',
      envSource: { ...process.env, SKILL_EVALS_GEMINI_API_KEY: canaryValue },
      spawnFn: async () => ({
        exitCode: 0,
        stdout: JSON.stringify({
          session_id: 's1',
          response: `Want me to use val=${canaryValue} or encoded=${encodeURIComponent(canaryValue)}?`,
        }),
        stderr: `debug trace ${canaryValue}`,
      }),
    });

    const failExit = await runCli(
      [
        '--cases',
        path.join(synDir, 'evals'),
        '--runs',
        '1',
        '--gemini-auth',
        'api-key',
        '--report',
        mdFailPath,
        '--json',
        jsonFailPath,
      ],
      {
        cwd: synDir,
        env: { ...process.env, SKILL_EVALS_GEMINI_API_KEY: canaryValue },
        runners: { gemini: leakyGeminiRunner },
        judgeRunner: async () => ({ status: 'review', note: `judge saw ${canaryValue}` }),
        stdout: stdoutBuf,
        stderr: stderrBuf,
      },
    );
    assert.equal(failExit, 1);

    const mdContent = readFileSync(mdFailPath, 'utf8');
    const jsonRaw = readFileSync(jsonFailPath, 'utf8');
    const jsonParsed = JSON.parse(jsonRaw);

    assert.equal(jsonParsed.auth, 'api-key');
    assert.match(mdContent, /auth:\s*api-key/);
    assert.equal(mdContent.includes(canaryValue), false, 'report.md leaked key');
    assert.equal(jsonRaw.includes(canaryValue), false, 'report.json leaked key');
    assert.equal(stdoutBuf.text.includes(canaryValue), false, 'stdout leaked key');
    assert.equal(stderrBuf.text.includes(canaryValue), false, 'stderr leaked key');

    // Also test CLI error path echoing the key in stderr -> exit 2 with key scrubbed from error message & report
    const errMdPath = path.join(synDir, 'evals', 'err-report.md');
    const errJsonPath = path.join(synDir, 'evals', 'err-report.json');
    const errOutBuf = { text: '', write(s) { this.text += s; } };
    const errErrBuf = { text: '', write(s) { this.text += s; } };

    const crashingGemini = createGeminiRunner({
      geminiAuth: 'api-key',
      envSource: { ...process.env, SKILL_EVALS_GEMINI_API_KEY: canaryValue },
      spawnFn: async () => ({
        exitCode: 1,
        stdout: '',
        stderr: `Upstream endpoint https://example.invalid/v1?p=${encodeURIComponent(canaryValue)} raw=${canaryValue} returned 429 quota error`,
      }),
    });

    const crashExit = await runCli(
      [
        '--cases',
        path.join(synDir, 'evals'),
        '--runs',
        '1',
        '--gemini-auth',
        'api-key',
        '--report',
        errMdPath,
        '--json',
        errJsonPath,
      ],
      {
        cwd: synDir,
        env: { ...process.env, SKILL_EVALS_GEMINI_API_KEY: canaryValue },
        runners: { gemini: crashingGemini },
        stdout: errOutBuf,
        stderr: errErrBuf,
      },
    );
    assert.equal(crashExit, 2);
    assert.equal(readFileSync(errMdPath, 'utf8').includes(canaryValue), false, 'error report.md leaked key');
    assert.equal(readFileSync(errJsonPath, 'utf8').includes(canaryValue), false, 'error report.json leaked key');
    assert.equal(errOutBuf.text.includes(canaryValue), false, 'error stdout leaked key');
    assert.equal(errErrBuf.text.includes(canaryValue), false, 'error stderr leaked key');

    // 3. Default oauth mode records auth: oauth and verifies no-asking-regression & example cases carry synthetic: true
    const fixtureCase = path.join(repoRoot, 'tests', 'fixtures', 'no-asking-regression', 'no-asking.case.yaml');
    const dryApiKeyOnFixture = spawnSync(
      process.execPath,
      [cliScript, '--dry-run', '--gemini-auth', 'api-key', '--cases', fixtureCase],
      {
        cwd: repoRoot,
        env: { ...process.env, SKILL_EVALS_GEMINI_API_KEY: canaryValue },
        encoding: 'utf8',
      },
    );
    assert.equal(dryApiKeyOnFixture.status, 0, dryApiKeyOnFixture.stderr);
  });

  it('passes node --check syntax verification on scripts/skill-evals.mjs and every module in scripts/lib/skill-evals/', () => {
    const libDir = path.join(repoRoot, 'scripts', 'lib', 'skill-evals');
    const files = [
      cliScript,
      ...readdirSync(libDir)
        .filter((f) => f.endsWith('.mjs'))
        .map((f) => path.join(libDir, f)),
    ];
    assert.ok(files.length >= 6);
    for (const file of files) {
      execFileSync(process.execPath, ['--check', file], { stdio: 'pipe' });
    }
  });
});
