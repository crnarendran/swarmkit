export class RunnerUnavailableError extends Error {
  constructor(reason, detail, runnerName = null) {
    const prefix = runnerName ? `[${runnerName}] ` : '';
    super(`${prefix}${detail}`);
    this.name = 'RunnerUnavailableError';
    this.reason = reason; // 'missing_cli' | 'auth_missing' | 'quota_exceeded' | 'runner_error'
    this.detail = detail;
    this.runnerName = runnerName;
    this.exitCode = 2;
  }
}

const MISSING_CLI_PATTERNS = [
  /command not found/i,
  /is not recognized as an internal or external command/i,
  /No such file or directory/i,
];

const AUTH_PATTERNS = [
  /not logged in/i,
  /please run [`'"]?\/?login/i,
  /claude auth login/i,
  /authentication_error/i,
  /invalid authentication/i,
  /please sign in/i,
  /login required/i,
  /Please set an Auth method/i,
  /must specify a GEMINI_API_KEY/i,
  /UNAUTHENTICATED/,
  /Could not load the default credentials/i,
  /OAuth.*expired/i,
];

// High-precision quota & rate-limit signatures emitted by Gemini CLI and Claude CLI
const QUOTA_PATTERNS = [
  /RESOURCE_EXHAUSTED/,
  /\brate_limit(?:_error)?\b/i,
  /\b429\s+Too Many Requests\b/i,
  /\bcode\s*[:=]?\s*429\b/i,
  /\bquota exceeded\b/i,
  /\bindividual quota reached\b/i,
  /you['’]ve hit your (?:usage )?limit/i,
  /\bhit your usage limit\b/i,
  /\busage limit reached\b/i,
  /\brate limit exceeded\b/i,
  /\btoo many requests\b/i,
  /\b5-hour limit\b/i,
  /\bfive_hour\b/i,
  /\bweekly limit\b/i,
  /\boverloaded_error\b/i,
  /QuotaError\b/i,
];

const ERROR_QUOTA_PATTERNS = [
  ...QUOTA_PATTERNS,
  /\b429\b/,
  /\bquota\b/i,
];

export function redactSecrets(text, secrets = []) {
  let out = String(text ?? '');
  for (const rawSecret of secrets) {
    if (typeof rawSecret !== 'string') continue;
    const trimmed = rawSecret.trim();
    for (const candidate of [rawSecret, trimmed, encodeURIComponent(trimmed)]) {
      if (candidate && candidate.length >= 4 && out.includes(candidate)) {
        out = out.split(candidate).join('[REDACTED]');
      }
    }
  }
  return out;
}

export function deepRedactSecrets(value, secrets = []) {
  if (typeof value === 'string') {
    return redactSecrets(value, secrets);
  }
  if (Array.isArray(value)) {
    return value.map((item) => deepRedactSecrets(item, secrets));
  }
  if (value && typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = deepRedactSecrets(v, secrets);
    }
    return out;
  }
  return value;
}

function extractMatchingLine(text, regex) {
  for (const line of String(text || '').split(/\r?\n/)) {
    if (regex.test(line)) {
      return line.trim();
    }
  }
  return String(text || '').trim().slice(0, 240);
}

export function classifySpawnError(err, runnerName, binaryName) {
  if (err instanceof RunnerUnavailableError) return err;
  if (err && (err.code === 'ENOENT' || err.code === 'EACCES')) {
    return new RunnerUnavailableError(
      'missing_cli',
      `CLI "${binaryName}" is not installed or not on PATH (${err.code}). Install and sign in before running evals.`,
      runnerName,
    );
  }
  return new RunnerUnavailableError(
    'runner_error',
    `Failed to launch "${binaryName}": ${err?.message || String(err)}`,
    runnerName,
  );
}

export function inspectCliResult({ exitCode, stdout = '', stderr = '', parsedJson = null }, runnerName) {
  const isErrorJson =
    Boolean(parsedJson?.is_error) ||
    parsedJson?.error === 'rate_limit' ||
    parsedJson?.apiErrorStatus === 429 ||
    Boolean(parsedJson?.error);

  // 1. Structured JSON quota indicators
  if (parsedJson?.error === 'rate_limit' || parsedJson?.apiErrorStatus === 429) {
    const msg =
      typeof parsedJson.result === 'string'
        ? parsedJson.result
        : JSON.stringify(parsedJson.error);
    return new RunnerUnavailableError(
      'quota_exceeded',
      `Quota or rate limit reached — stopping without retry: ${msg}`,
      runnerName,
    );
  }

  // 2. When exitCode === 0 and JSON explicitly says is_error === false, check stderr only for hard banners
  //    so normal model prose (e.g. "the speed limit was 30") never false-positives.
  if (exitCode === 0 && parsedJson && parsedJson.is_error === false) {
    return null;
  }

  const candidateTexts =
    exitCode !== 0 || isErrorJson
      ? [
          typeof parsedJson?.result === 'string' ? parsedJson.result : '',
          typeof parsedJson?.error?.message === 'string' ? parsedJson.error.message : '',
          stderr,
          stdout,
        ]
      : [stderr];

  const combined = candidateTexts.filter(Boolean).join('\n');

  const activeQuotaPatterns = exitCode !== 0 || isErrorJson ? ERROR_QUOTA_PATTERNS : QUOTA_PATTERNS;
  for (const re of activeQuotaPatterns) {
    if (re.test(combined)) {
      const line = extractMatchingLine(combined, re);
      return new RunnerUnavailableError(
        'quota_exceeded',
        `Quota or rate limit reached — stopping without retry: ${line}`,
        runnerName,
      );
    }
  }

  if (exitCode === 127) {
    return new RunnerUnavailableError(
      'missing_cli',
      `CLI for "${runnerName}" exited 127 (command not found).`,
      runnerName,
    );
  }

  for (const re of MISSING_CLI_PATTERNS) {
    if (re.test(stderr)) {
      return new RunnerUnavailableError(
        'missing_cli',
        `CLI for "${runnerName}" is missing: ${extractMatchingLine(stderr, re)}`,
        runnerName,
      );
    }
  }

  for (const re of AUTH_PATTERNS) {
    if (re.test(combined)) {
      const line = extractMatchingLine(combined, re);
      return new RunnerUnavailableError(
        'auth_missing',
        `CLI sign-in missing or expired for "${runnerName}": ${line}`,
        runnerName,
      );
    }
  }

  if (exitCode !== 0 || isErrorJson) {
    // Node 24 on Windows occasionally hits a post-exit libuv handle-closing
    // assertion (`!(handle->flags & UV_HANDLE_CLOSING)`, exit 3221226505) during
    // process teardown *after* Gemini CLI has already flushed valid JSON output.
    const hasCompleteNonErrorJson =
      !isErrorJson &&
      parsedJson &&
      (typeof parsedJson.response === 'string' || typeof parsedJson.result === 'string');
    if (
      hasCompleteNonErrorJson &&
      /Assertion failed:\s*!\(handle->flags\s*&\s*UV_HANDLE_CLOSING\)/.test(stderr)
    ) {
      return null;
    }

    const detail = (
      (typeof parsedJson?.result === 'string' && parsedJson.result) ||
      stderr.trim() ||
      stdout.trim() ||
      `process exited with code ${exitCode}`
    ).slice(0, 2000);
    return new RunnerUnavailableError(
      'runner_error',
      `CLI "${runnerName}" could not complete run (exit ${exitCode}): ${detail}`,
      runnerName,
    );
  }

  // Even on exit 0 without parsed JSON (plain-text mode), check unambiguous quota banners in stdout
  if (!parsedJson) {
    for (const re of QUOTA_PATTERNS) {
      if (re.test(stdout)) {
        const line = extractMatchingLine(stdout, re);
        return new RunnerUnavailableError(
          'quota_exceeded',
          `Quota or rate limit reached — stopping without retry: ${line}`,
          runnerName,
        );
      }
    }
  }

  return null;
}
