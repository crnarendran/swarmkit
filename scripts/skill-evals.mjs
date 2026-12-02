#!/usr/bin/env node
/**
 * Skill behaviour evaluation harness.
 *
 * Runs YAML skill-eval cases against the target CLI model (gemini -p or claude -p)
 * using an isolated stdio fake-tool MCP server, evaluates deterministic code checks
 * across N runs (all-must-pass), runs optional soft judge rubrics as "review",
 * and writes Markdown + JSON reports.
 *
 * Exit codes:
 *   0 - Every run of every case passed (or zero active cases)
 *   1 - At least one run failed a deterministic check
 *   2 - Could not run (validation error, missing CLI/sign-in/key, or quota/limit stop)
 */

import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { runSkillEvals } from './lib/skill-evals/harness.mjs';
import { redactSecrets } from './lib/skill-evals/quota.mjs';
import { renderMarkdownReport, writeEvalReports } from './lib/skill-evals/report.mjs';
import { loadCases } from './lib/skill-evals/schema.mjs';

const USAGE_TEXT = `Usage: node scripts/skill-evals.mjs [options]

Options:
  --cases <path>               Directory or YAML file of eval cases (default: evals)
  --skill <path>               Override the skill file path for loaded case(s)
  --runs <N>                   Override run count per case (default: per-case runs or 3)
  --case-timeout-ms <ms>       Shared per-case-run timeout in ms (default: 180000ms per turn)
  --gemini-auth <oauth|api-key> Gemini auth mode (default: oauth; api-key reads SKILL_EVALS_GEMINI_API_KEY and requires synthetic: true)
  --keep-cli-artifacts <dir>   Save redacted CLI error dumps and local telemetry logs per run into <dir> (default: off)
  --report <path>              Markdown report output path (default: evals/report.md)
  --json <path>                JSON report output path (default: evals/report.json)
  --dry-run                    Validate YAML cases and skill files without invoking any CLI or writing files
  -h, --help                   Show this help message and exit 0
`;

export function parseCliArgs(argv) {
  const opts = {
    help: false,
    dryRun: false,
    casesPath: 'evals',
    skillOverride: null,
    runs: null,
    caseTimeoutMs: null,
    geminiAuth: 'oauth',
    keepCliArtifactsDir: null,
    reportMdPath: null,
    reportJsonPath: null,
    stubModule: null,
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') {
      opts.help = true;
    } else if (arg === '--dry-run' || arg === '--validate-only') {
      opts.dryRun = true;
    } else if (arg === '--cases' && argv[i + 1]) {
      opts.casesPath = argv[++i];
    } else if (arg.startsWith('--cases=')) {
      opts.casesPath = arg.slice('--cases='.length);
    } else if (arg === '--skill' && argv[i + 1]) {
      opts.skillOverride = argv[++i];
    } else if (arg.startsWith('--skill=')) {
      opts.skillOverride = arg.slice('--skill='.length);
    } else if (arg === '--runs' && argv[i + 1]) {
      const parsed = Number.parseInt(argv[++i], 10);
      if (!Number.isInteger(parsed) || parsed < 1) {
        throw new Error(`--runs must be a positive integer (received "${argv[i]}")`);
      }
      opts.runs = parsed;
    } else if (arg.startsWith('--runs=')) {
      const raw = arg.slice('--runs='.length);
      const parsed = Number.parseInt(raw, 10);
      if (!Number.isInteger(parsed) || parsed < 1) {
        throw new Error(`--runs must be a positive integer (received "${raw}")`);
      }
      opts.runs = parsed;
    } else if (arg === '--case-timeout-ms' && argv[i + 1] !== undefined) {
      const raw = String(argv[++i]);
      if (!/^\d+$/.test(raw.trim())) {
        throw new Error(`--case-timeout-ms must be a positive integer (received "${raw}")`);
      }
      const parsed = Number.parseInt(raw.trim(), 10);
      if (!Number.isSafeInteger(parsed) || parsed < 1) {
        throw new Error(`--case-timeout-ms must be a positive integer (received "${raw}")`);
      }
      opts.caseTimeoutMs = parsed;
    } else if (arg.startsWith('--case-timeout-ms=')) {
      const raw = arg.slice('--case-timeout-ms='.length);
      if (!/^\d+$/.test(raw.trim())) {
        throw new Error(`--case-timeout-ms must be a positive integer (received "${raw}")`);
      }
      const parsed = Number.parseInt(raw.trim(), 10);
      if (!Number.isSafeInteger(parsed) || parsed < 1) {
        throw new Error(`--case-timeout-ms must be a positive integer (received "${raw}")`);
      }
      opts.caseTimeoutMs = parsed;
    } else if (arg === '--gemini-auth' && argv[i + 1]) {
      const val = argv[++i];
      if (val !== 'oauth' && val !== 'api-key') {
        throw new Error(`--gemini-auth must be "oauth" or "api-key" (received "${val}")`);
      }
      opts.geminiAuth = val;
    } else if (arg.startsWith('--gemini-auth=')) {
      const val = arg.slice('--gemini-auth='.length);
      if (val !== 'oauth' && val !== 'api-key') {
        throw new Error(`--gemini-auth must be "oauth" or "api-key" (received "${val}")`);
      }
      opts.geminiAuth = val;
    } else if (arg === '--keep-cli-artifacts' && argv[i + 1]) {
      opts.keepCliArtifactsDir = argv[++i];
    } else if (arg.startsWith('--keep-cli-artifacts=')) {
      opts.keepCliArtifactsDir = arg.slice('--keep-cli-artifacts='.length);
    } else if (arg === '--report' && argv[i + 1]) {
      opts.reportMdPath = argv[++i];
    } else if (arg.startsWith('--report=')) {
      opts.reportMdPath = arg.slice('--report='.length);
    } else if (arg === '--json' && argv[i + 1]) {
      opts.reportJsonPath = argv[++i];
    } else if (arg.startsWith('--json=')) {
      opts.reportJsonPath = arg.slice('--json='.length);
    } else if (arg === '--stub-module' && argv[i + 1]) {
      opts.stubModule = argv[++i];
    } else if (arg.startsWith('--stub-module=')) {
      opts.stubModule = arg.slice('--stub-module='.length);
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  return opts;
}

export async function runCli(argv, deps = {}) {
  const cwd = deps.cwd ?? process.cwd();
  const env = deps.env ?? process.env;
  const stdout = deps.stdout ?? process.stdout;
  const stderr = deps.stderr ?? process.stderr;
  const quiet = Boolean(deps.quiet);
  const secrets = [env?.SKILL_EVALS_GEMINI_API_KEY].filter(Boolean);

  let opts;
  try {
    opts = parseCliArgs(argv);
  } catch (err) {
    if (!quiet) {
      stderr.write(`skill-evals argument error: ${redactSecrets(err.message, secrets)}\n`);
    }
    return 2;
  }

  if (opts.help) {
    stdout.write(USAGE_TEXT);
    return 0;
  }

  if (opts.dryRun) {
    try {
      const cases = loadCases(opts.casesPath, {
        rootDir: cwd,
        skillOverride: opts.skillOverride,
        requireSynthetic: opts.geminiAuth === 'api-key',
      });
      if (!quiet) {
        stdout.write(
          `Dry run OK: validated ${cases.length} case(s) from "${opts.casesPath}" (auth: ${opts.geminiAuth}; no models called).\n`,
        );
      }
      return 0;
    } catch (err) {
      if (!quiet) {
        stderr.write(`skill-evals validation failed: ${redactSecrets(err.message, secrets)}\n`);
      }
      return 2;
    }
  }

  let runners = deps.runners ?? null;
  let judgeRunner = deps.judgeRunner ?? null;
  const stubSpec = opts.stubModule ?? env?.SKILL_EVALS_STUB_MODULE ?? null;
  if (!runners && stubSpec) {
    try {
      const modUrl = pathToFileURL(path.resolve(cwd, stubSpec)).href;
      const stubMod = await import(modUrl);
      runners = stubMod.runners ?? null;
      judgeRunner = judgeRunner ?? stubMod.judgeRunner ?? null;
    } catch (err) {
      if (!quiet) {
        stderr.write(
          `skill-evals failed to load stub module "${stubSpec}": ${redactSecrets(err.message, secrets)}\n`,
        );
      }
      return 2;
    }
  }

  const reportData = await runSkillEvals({
    casesPath: opts.casesPath,
    rootDir: cwd,
    runs: opts.runs,
    caseTimeoutMs: opts.caseTimeoutMs,
    skillOverride: opts.skillOverride,
    geminiAuth: opts.geminiAuth,
    keepCliArtifactsDir: opts.keepCliArtifactsDir
      ? path.resolve(cwd, opts.keepCliArtifactsDir)
      : null,
    env,
    runners,
    judgeRunner,
  });

  const defaultOutDir = path.resolve(cwd, 'evals');
  const reportMdPath = opts.reportMdPath
    ? path.resolve(cwd, opts.reportMdPath)
    : path.join(defaultOutDir, 'report.md');
  const reportJsonPath = opts.reportJsonPath
    ? path.resolve(cwd, opts.reportJsonPath)
    : path.join(defaultOutDir, 'report.json');

  // Write reports whenever cases ran (or stopped mid-run on quota/runner error),
  // avoiding creating stray directories if the cases folder itself was missing.
  if (reportData.cases.length > 0 || opts.reportMdPath || opts.reportJsonPath) {
    writeEvalReports(reportData, { reportMdPath, reportJsonPath });
  }

  if (!quiet) {
    if (reportData.exitCode === 2) {
      stderr.write(
        `skill-evals could not complete (exit 2): ${redactSecrets(reportData.error?.message, secrets)}\n`,
      );
    } else if (reportData.status === 'no_cases') {
      stdout.write(`Skill evals: no cases active in "${opts.casesPath}" (0 cases; exit 0).\n`);
    } else {
      stdout.write(redactSecrets(renderMarkdownReport(reportData), secrets));
    }
  }

  return reportData.exitCode;
}

const isMain =
  process.argv[1] &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isMain) {
  runCli(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (err) => {
      const secrets = [process.env.SKILL_EVALS_GEMINI_API_KEY].filter(Boolean);
      process.stderr.write(
        `skill-evals fatal error: ${redactSecrets(err?.message || String(err), secrets)}\n`,
      );
      process.exit(2);
    },
  );
}
