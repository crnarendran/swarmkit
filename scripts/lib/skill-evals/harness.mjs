import { evaluateChecks } from './checks.mjs';
import { deepRedactSecrets, RunnerUnavailableError } from './quota.mjs';
import { createClaudeJudge, createDefaultRunners } from './runners.mjs';
import { CaseValidationError, loadCases } from './schema.mjs';

function buildSummary(caseReports) {
  let passedCases = 0;
  let failedCases = 0;
  let totalRuns = 0;
  let passedRuns = 0;
  let failedRuns = 0;
  let reviewCount = 0;

  for (const c of caseReports) {
    if (c.completed && c.passed) passedCases += 1;
    else if (c.completed && !c.passed) failedCases += 1;

    for (const r of c.runs) {
      totalRuns += 1;
      if (r.passed) passedRuns += 1;
      else failedRuns += 1;
      reviewCount += r.judgeResults?.length ?? 0;
    }
  }

  return {
    totalCases: caseReports.length,
    passedCases,
    failedCases,
    totalRuns,
    passedRuns,
    failedRuns,
    reviewCount,
  };
}

export async function runSkillEvals({
  casesPath = 'evals',
  rootDir = process.cwd(),
  runs: explicitRuns = null,
  caseTimeoutMs = null,
  skillOverride = null,
  geminiAuth = 'oauth',
  keepCliArtifactsDir = null,
  env = process.env,
  runners: customRunners = null,
  judgeRunner: customJudge = null,
} = {}) {
  const generatedAt = new Date().toISOString();
  const secretsToScrub = [env?.SKILL_EVALS_GEMINI_API_KEY].filter(Boolean);
  const finish = (payload) => deepRedactSecrets({ auth: geminiAuth, ...payload }, secretsToScrub);

  if (
    caseTimeoutMs !== null &&
    caseTimeoutMs !== undefined &&
    (!Number.isSafeInteger(caseTimeoutMs) || caseTimeoutMs < 1)
  ) {
    return finish({
      status: 'error',
      exitCode: 2,
      generatedAt,
      error: {
        reason: 'validation_error',
        message: `Invalid --case-timeout-ms "${caseTimeoutMs}" (expected a positive integer)`,
      },
      summary: {
        totalCases: 0,
        passedCases: 0,
        failedCases: 0,
        totalRuns: 0,
        passedRuns: 0,
        failedRuns: 0,
        reviewCount: 0,
      },
      cases: [],
    });
  }

  if (geminiAuth !== 'oauth' && geminiAuth !== 'api-key') {
    return finish({
      status: 'error',
      exitCode: 2,
      generatedAt,
      error: {
        reason: 'validation_error',
        message: `Invalid --gemini-auth "${geminiAuth}" (expected "oauth" or "api-key")`,
      },
      summary: {
        totalCases: 0,
        passedCases: 0,
        failedCases: 0,
        totalRuns: 0,
        passedRuns: 0,
        failedRuns: 0,
        reviewCount: 0,
      },
      cases: [],
    });
  }

  const runners =
    customRunners ??
    createDefaultRunners({
      geminiAuth,
      keepCliArtifactsDir,
      ...(caseTimeoutMs !== null && caseTimeoutMs !== undefined ? { caseTimeoutMs } : {}),
      envSource: env,
    });
  const judgeRunner = customJudge ?? createClaudeJudge();

  let loadedCases;
  try {
    loadedCases = loadCases(casesPath, {
      rootDir,
      skillOverride,
      requireSynthetic: geminiAuth === 'api-key',
      allowedRunners: Object.keys(runners),
    });
  } catch (err) {
    const code = err instanceof CaseValidationError ? err.exitCode : 2;
    return finish({
      status: 'error',
      exitCode: code,
      generatedAt,
      error: {
        reason: err instanceof CaseValidationError ? 'validation_error' : 'load_error',
        message: err.message,
      },
      summary: {
        totalCases: 0,
        passedCases: 0,
        failedCases: 0,
        totalRuns: 0,
        passedRuns: 0,
        failedRuns: 0,
        reviewCount: 0,
      },
      cases: [],
    });
  }

  if (loadedCases.length === 0) {
    return finish({
      status: 'no_cases',
      exitCode: 0,
      generatedAt,
      summary: {
        totalCases: 0,
        passedCases: 0,
        failedCases: 0,
        totalRuns: 0,
        passedRuns: 0,
        failedRuns: 0,
        reviewCount: 0,
      },
      cases: [],
    });
  }

  if (
    geminiAuth === 'api-key' &&
    loadedCases.some((c) => c.runner === 'gemini') &&
    (typeof env?.SKILL_EVALS_GEMINI_API_KEY !== 'string' ||
      env.SKILL_EVALS_GEMINI_API_KEY.trim() === '')
  ) {
    return finish({
      status: 'error',
      exitCode: 2,
      generatedAt,
      error: {
        reason: 'auth_missing',
        message: '[gemini] SKILL_EVALS_GEMINI_API_KEY is not set',
      },
      summary: {
        totalCases: loadedCases.length,
        passedCases: 0,
        failedCases: 0,
        totalRuns: 0,
        passedRuns: 0,
        failedRuns: 0,
        reviewCount: 0,
      },
      cases: [],
    });
  }

  const caseReports = [];

  for (const caseDef of loadedCases) {
    const runnerFn = runners[caseDef.runner];
    if (typeof runnerFn !== 'function') {
      return finish({
        status: 'error',
        exitCode: 2,
        generatedAt,
        error: {
          reason: 'missing_runner',
          message: `No runner adapter configured for "${caseDef.runner}" in case "${caseDef.name}"`,
        },
        summary: buildSummary(caseReports),
        cases: caseReports,
      });
    }

    const plannedRuns = explicitRuns ?? caseDef.runs ?? 3;
    const caseEntry = {
      name: caseDef.name,
      description: caseDef.description,
      synthetic: Boolean(caseDef.synthetic),
      filePath: caseDef.filePath,
      skill: caseDef.skill,
      runner: caseDef.runner,
      auth: caseDef.runner === 'gemini' ? geminiAuth : 'oauth',
      plannedRuns,
      passedRuns: 0,
      completed: false,
      passed: false,
      runs: [],
    };
    caseReports.push(caseEntry);

    for (let runIdx = 0; runIdx < plannedRuns; runIdx++) {
      let runOutput;
      try {
        // Fresh runner invocation per run; never retry on quota/unavailable errors
        runOutput = await runnerFn(caseDef, { runIndex: runIdx });
      } catch (err) {
        const unavailable =
          err instanceof RunnerUnavailableError
            ? err
            : new RunnerUnavailableError('runner_error', err?.message || String(err), caseDef.runner);
        return finish({
          status: 'error',
          exitCode: 2,
          generatedAt,
          error: {
            reason: unavailable.reason,
            message: unavailable.message,
            caseName: caseDef.name,
            runNumber: runIdx + 1,
          },
          summary: buildSummary(caseReports),
          cases: caseReports,
        });
      }

      const safeReplies = deepRedactSecrets(runOutput.replies ?? [], secretsToScrub);
      const safeCalls = deepRedactSecrets(runOutput.calls ?? [], secretsToScrub);

      const evalOutcome = evaluateChecks(caseDef.checks, {
        replies: safeReplies,
        calls: safeCalls,
      });

      const judgeResults = [];
      for (const judgeDef of caseDef.judges ?? []) {
        try {
          const jr = await judgeRunner({
            name: judgeDef.name,
            rubric: judgeDef.rubric,
            turns: caseDef.turns,
            replies: safeReplies,
            calls: safeCalls,
          });
          // Enforce invariant: judge status is strictly 'review', never 'pass' or 'fail'
          judgeResults.push({
            ...jr,
            status: 'review',
            rubric: judgeDef.rubric,
          });
        } catch (err) {
          const unavailable =
            err instanceof RunnerUnavailableError
              ? err
              : new RunnerUnavailableError('runner_error', err?.message || String(err), 'judge');
          return finish({
            status: 'error',
            exitCode: 2,
            generatedAt,
            error: {
              reason: unavailable.reason,
              message: unavailable.message,
              caseName: caseDef.name,
              runNumber: runIdx + 1,
            },
            summary: buildSummary(caseReports),
            cases: caseReports,
          });
        }
      }

      if (evalOutcome.passed) {
        caseEntry.passedRuns += 1;
      }

      caseEntry.runs.push({
        runNumber: runIdx + 1,
        passed: evalOutcome.passed,
        replies: safeReplies,
        calls: safeCalls,
        checkResults: evalOutcome.results,
        judgeResults,
      });
    }

    caseEntry.completed = true;
    // All-must-pass: a case passes if and only if every single run passed
    caseEntry.passed = caseEntry.passedRuns === plannedRuns;
  }

  const summary = buildSummary(caseReports);
  const allPassed = caseReports.length > 0 && caseReports.every((c) => c.passed);

  return finish({
    status: allPassed ? 'pass' : 'fail',
    exitCode: allPassed ? 0 : 1,
    generatedAt,
    summary,
    cases: caseReports,
  });
}
