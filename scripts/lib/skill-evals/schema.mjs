import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import matter from 'gray-matter';

const DEFAULT_ALLOWED_RUNNERS = new Set(['gemini', 'claude', 'stub']);
const CODE_CHECK_TYPES = new Set([
  'tool_order',
  'call_count',
  'arg_equals',
  'forbidden_phrase',
  'required_phrase',
  'regex',
]);

export class CaseValidationError extends Error {
  constructor(filePath, field, reason) {
    const label = filePath || '<unknown-file>';
    super(`${label}: invalid field "${field}" — ${reason}`);
    this.name = 'CaseValidationError';
    this.filePath = filePath;
    this.field = field;
    this.reason = reason;
    this.exitCode = 2;
  }
}

function isPlainObject(val) {
  return typeof val === 'object' && val !== null && !Array.isArray(val);
}

function parseYamlString(rawText, filePath) {
  try {
    return matter.engines.yaml.parse(rawText);
  } catch (err) {
    throw new CaseValidationError(filePath, '<yaml>', err.message);
  }
}

function resolveSkillFile(skillRel, filePath, rootDir) {
  if (path.isAbsolute(skillRel)) {
    return existsSync(skillRel) ? skillRel : null;
  }
  const fromRoot = path.resolve(rootDir, skillRel);
  if (existsSync(fromRoot)) return fromRoot;

  const fromCaseDir = path.resolve(path.dirname(filePath), skillRel);
  if (existsSync(fromCaseDir)) return fromCaseDir;

  return null;
}

function normalizeTurns(turnsRaw, filePath) {
  if (!Array.isArray(turnsRaw) || turnsRaw.length === 0) {
    throw new CaseValidationError(filePath, 'turns', 'must be a non-empty array of user turns');
  }
  return turnsRaw.map((item, idx) => {
    const fieldName = `turns[${idx}]`;
    if (typeof item === 'string') {
      if (item.trim() === '') {
        throw new CaseValidationError(filePath, fieldName, 'must be a non-empty string');
      }
      return item;
    }
    if (isPlainObject(item)) {
      const content = item.user ?? item.content;
      if (typeof content === 'string' && content.trim() !== '') {
        return content;
      }
    }
    throw new CaseValidationError(filePath, fieldName, 'must be a non-empty string');
  });
}

function normalizeSingleTool(name, def, fieldPrefix, filePath) {
  if (typeof name !== 'string' || name.trim() === '') {
    throw new CaseValidationError(filePath, `${fieldPrefix}.name`, 'must be a non-empty string');
  }
  if (!isPlainObject(def)) {
    throw new CaseValidationError(filePath, fieldPrefix, 'must be an object');
  }
  const hasReply = Object.hasOwn(def, 'reply');
  const hasReplies = Object.hasOwn(def, 'replies');
  if (!hasReply && !hasReplies) {
    throw new CaseValidationError(
      filePath,
      `${fieldPrefix}.reply`,
      'must define "reply" or a non-empty "replies" array',
    );
  }
  if (hasReplies && (!Array.isArray(def.replies) || def.replies.length === 0)) {
    throw new CaseValidationError(
      filePath,
      `${fieldPrefix}.replies`,
      'must be a non-empty array when provided',
    );
  }
  const rawSchema = def.inputSchema ?? def.parameters;
  if (rawSchema !== undefined && !isPlainObject(rawSchema)) {
    throw new CaseValidationError(filePath, `${fieldPrefix}.inputSchema`, 'must be a JSON Schema object');
  }
  if (def.isError !== undefined && typeof def.isError !== 'boolean') {
    throw new CaseValidationError(filePath, `${fieldPrefix}.isError`, 'must be a boolean');
  }
  return {
    name: name.trim(),
    description:
      typeof def.description === 'string' && def.description.trim() !== ''
        ? def.description.trim()
        : `Fake tool ${name.trim()}`,
    inputSchema: rawSchema ?? {
      type: 'object',
      properties: {},
      additionalProperties: true,
    },
    ...(hasReplies ? { replies: def.replies } : { reply: def.reply }),
    isError: Boolean(def.isError),
  };
}

function normalizeTools(toolsRaw, filePath) {
  if (toolsRaw === undefined || toolsRaw === null) return [];
  if (Array.isArray(toolsRaw)) {
    return toolsRaw.map((entry, idx) => {
      if (!isPlainObject(entry)) {
        throw new CaseValidationError(filePath, `tools[${idx}]`, 'must be an object');
      }
      return normalizeSingleTool(entry.name, entry, `tools[${idx}]`, filePath);
    });
  }
  if (isPlainObject(toolsRaw)) {
    return Object.entries(toolsRaw).map(([toolName, def]) =>
      normalizeSingleTool(toolName, def, `tools.${toolName}`, filePath),
    );
  }
  throw new CaseValidationError(filePath, 'tools', 'must be an object map or array of tool definitions');
}

function normalizeJudgeEntry(entry, fieldPath, filePath) {
  if (typeof entry === 'string') {
    if (entry.trim() === '') {
      throw new CaseValidationError(filePath, fieldPath, 'judge rubric must be a non-empty string');
    }
    return { name: null, rubric: entry.trim() };
  }
  if (isPlainObject(entry)) {
    const rubric = entry.rubric ?? entry.judge;
    if (typeof rubric !== 'string' || rubric.trim() === '') {
      throw new CaseValidationError(
        filePath,
        `${fieldPath}.rubric`,
        'must be a non-empty string',
      );
    }
    return {
      name: typeof entry.name === 'string' && entry.name.trim() !== '' ? entry.name.trim() : null,
      rubric: rubric.trim(),
    };
  }
  throw new CaseValidationError(filePath, fieldPath, 'must be a rubric string or object with "rubric"');
}

function validateTurnSelector(turnVal, fieldPath, filePath, allowAll = true) {
  if (turnVal === undefined || turnVal === 'any') return 'any';
  if (allowAll && turnVal === 'all') return 'all';
  if (Number.isInteger(turnVal)) return turnVal;
  throw new CaseValidationError(
    filePath,
    fieldPath,
    allowAll
      ? 'must be "any", "all", or an integer turn index'
      : 'must be "any" or an integer turn index',
  );
}

function validateTargetToolArg(raw, prefix, filePath) {
  const tool = raw.tool ?? raw.call;
  const arg = raw.arg;
  if (tool === undefined && arg === undefined) return null;
  if (typeof tool !== 'string' || tool.trim() === '') {
    throw new CaseValidationError(filePath, `${prefix}.tool`, 'must be a non-empty tool name when targeting a tool argument');
  }
  if (typeof arg !== 'string' || arg.trim() === '') {
    throw new CaseValidationError(filePath, `${prefix}.arg`, 'must be a non-empty argument path when targeting a tool argument');
  }
  const callIndex = raw.callIndex ?? 0;
  if (!Number.isInteger(callIndex)) {
    throw new CaseValidationError(filePath, `${prefix}.callIndex`, 'must be an integer');
  }
  return { tool: tool.trim(), arg: arg.trim(), callIndex };
}

function normalizeCodeCheck(raw, idx, filePath) {
  const prefix = `checks[${idx}]`;
  const type = raw.type;
  if (typeof type !== 'string' || !CODE_CHECK_TYPES.has(type)) {
    throw new CaseValidationError(
      filePath,
      `${prefix}.type`,
      `must be one of: ${[...CODE_CHECK_TYPES, 'judge'].join(', ')}`,
    );
  }

  const label = typeof raw.name === 'string' && raw.name.trim() !== '' ? raw.name.trim() : null;

  if (type === 'tool_order') {
    const order = raw.order ?? raw.tools;
    if (!Array.isArray(order) || !order.every((t) => typeof t === 'string' && t.trim() !== '')) {
      throw new CaseValidationError(
        filePath,
        `${prefix}.order`,
        'must be an array of non-empty tool names',
      );
    }
    let mode = raw.mode;
    if (mode === undefined && typeof raw.exact === 'boolean') {
      mode = raw.exact ? 'exact' : 'subsequence';
    }
    mode = mode ?? 'exact';
    if (mode !== 'exact' && mode !== 'subsequence') {
      throw new CaseValidationError(
        filePath,
        `${prefix}.mode`,
        'must be "exact" or "subsequence"',
      );
    }
    return { type, name: label, order: order.map((t) => t.trim()), mode };
  }

  if (type === 'call_count') {
    if (typeof raw.tool !== 'string' || raw.tool.trim() === '') {
      throw new CaseValidationError(filePath, `${prefix}.tool`, 'must be a non-empty string');
    }
    const hasCount = raw.count !== undefined;
    const hasMin = raw.min !== undefined;
    const hasMax = raw.max !== undefined;
    if (!hasCount && !hasMin && !hasMax) {
      throw new CaseValidationError(
        filePath,
        `${prefix}.count`,
        'must specify "count", "min", or "max"',
      );
    }
    if (hasCount && (!Number.isInteger(raw.count) || raw.count < 0)) {
      throw new CaseValidationError(filePath, `${prefix}.count`, 'must be a non-negative integer');
    }
    if (hasMin && (!Number.isInteger(raw.min) || raw.min < 0)) {
      throw new CaseValidationError(filePath, `${prefix}.min`, 'must be a non-negative integer');
    }
    if (hasMax && (!Number.isInteger(raw.max) || raw.max < 0)) {
      throw new CaseValidationError(filePath, `${prefix}.max`, 'must be a non-negative integer');
    }
    if (hasMin && hasMax && raw.min > raw.max) {
      throw new CaseValidationError(filePath, `${prefix}.min`, 'must not exceed "max"');
    }
    return {
      type,
      name: label,
      tool: raw.tool.trim(),
      ...(hasCount ? { count: raw.count } : {}),
      ...(hasMin ? { min: raw.min } : {}),
      ...(hasMax ? { max: raw.max } : {}),
    };
  }

  if (type === 'arg_equals') {
    const tool = raw.tool ?? raw.call;
    if (typeof tool !== 'string' || tool.trim() === '') {
      throw new CaseValidationError(filePath, `${prefix}.tool`, 'must be a non-empty string');
    }
    if (typeof raw.arg !== 'string' || raw.arg.trim() === '') {
      throw new CaseValidationError(filePath, `${prefix}.arg`, 'must be a non-empty dot-path string');
    }
    const callIndex = raw.callIndex ?? 0;
    if (!Number.isInteger(callIndex)) {
      throw new CaseValidationError(filePath, `${prefix}.callIndex`, 'must be an integer');
    }
    const hasLiteralValue = Object.hasOwn(raw, 'value');
    const equalsObj =
      isPlainObject(raw.equals)
        ? raw.equals
        : raw.otherTool || raw.otherArg
          ? { tool: raw.otherTool, arg: raw.otherArg, callIndex: raw.otherCallIndex ?? 0 }
          : null;

    if (!hasLiteralValue && !equalsObj) {
      throw new CaseValidationError(
        filePath,
        `${prefix}.value`,
        'must specify either "value" (literal, null allowed) or "equals" ({ tool, arg })',
      );
    }
    if (hasLiteralValue && equalsObj) {
      throw new CaseValidationError(
        filePath,
        `${prefix}.equals`,
        'specify either "value" or "equals", not both',
      );
    }

    let normalizedEquals = null;
    if (equalsObj) {
      const refTool = equalsObj.tool ?? equalsObj.call;
      if (typeof refTool !== 'string' || refTool.trim() === '') {
        throw new CaseValidationError(filePath, `${prefix}.equals.tool`, 'must be a non-empty string');
      }
      if (typeof equalsObj.arg !== 'string' || equalsObj.arg.trim() === '') {
        throw new CaseValidationError(filePath, `${prefix}.equals.arg`, 'must be a non-empty string');
      }
      const refCallIndex = equalsObj.callIndex ?? 0;
      if (!Number.isInteger(refCallIndex)) {
        throw new CaseValidationError(filePath, `${prefix}.equals.callIndex`, 'must be an integer');
      }
      if (equalsObj.join !== undefined && typeof equalsObj.join !== 'string') {
        throw new CaseValidationError(filePath, `${prefix}.equals.join`, 'must be a string separator');
      }
      normalizedEquals = {
        tool: refTool.trim(),
        arg: equalsObj.arg.trim(),
        callIndex: refCallIndex,
        ...(equalsObj.join !== undefined ? { join: equalsObj.join } : {}),
        trim: Boolean(equalsObj.trim),
      };
    }

    if (raw.join !== undefined && typeof raw.join !== 'string') {
      throw new CaseValidationError(filePath, `${prefix}.join`, 'must be a string separator');
    }

    return {
      type,
      name: label,
      tool: tool.trim(),
      arg: raw.arg.trim(),
      callIndex,
      ...(raw.join !== undefined ? { join: raw.join } : {}),
      trim: Boolean(raw.trim),
      ...(hasLiteralValue ? { value: raw.value } : { equals: normalizedEquals }),
    };
  }

  if (type === 'forbidden_phrase' || type === 'required_phrase') {
    let phrases = null;
    if (typeof raw.phrase === 'string' && raw.phrase !== '') {
      phrases = [raw.phrase];
    } else if (Array.isArray(raw.phrases) && raw.phrases.length > 0 && raw.phrases.every((p) => typeof p === 'string' && p !== '')) {
      phrases = raw.phrases;
    } else {
      const missingField = raw.phrases !== undefined ? `${prefix}.phrases` : `${prefix}.phrase`;
      throw new CaseValidationError(
        filePath,
        missingField,
        'must provide a non-empty "phrase" string or non-empty "phrases" array',
      );
    }
    if (raw.caseSensitive !== undefined && typeof raw.caseSensitive !== 'boolean') {
      throw new CaseValidationError(filePath, `${prefix}.caseSensitive`, 'must be a boolean');
    }
    const turn = validateTurnSelector(
      raw.turn,
      `${prefix}.turn`,
      filePath,
      type === 'required_phrase',
    );
    const toolTarget = validateTargetToolArg(raw, prefix, filePath);

    return {
      type,
      name: label,
      phrases,
      caseSensitive: Boolean(raw.caseSensitive),
      turn,
      ...(toolTarget ? { toolTarget } : {}),
    };
  }

  if (type === 'regex') {
    if (typeof raw.pattern !== 'string' || raw.pattern === '') {
      throw new CaseValidationError(filePath, `${prefix}.pattern`, 'must be a non-empty regex string');
    }
    const flags = raw.flags ?? '';
    if (typeof flags !== 'string') {
      throw new CaseValidationError(filePath, `${prefix}.flags`, 'must be a string of RegExp flags');
    }
    try {
      // Validate regex compilation at schema load time
      new RegExp(raw.pattern, flags);
    } catch (err) {
      const targetField = /flag/i.test(err.message) ? `${prefix}.flags` : `${prefix}.pattern`;
      throw new CaseValidationError(filePath, targetField, err.message);
    }
    let mustMatch = true;
    if (typeof raw.mustMatch === 'boolean') {
      mustMatch = raw.mustMatch;
    } else if (typeof raw.negate === 'boolean') {
      mustMatch = !raw.negate;
    }
    const turn = validateTurnSelector(raw.turn, `${prefix}.turn`, filePath, true);
    const toolTarget = validateTargetToolArg(raw, prefix, filePath);
    return {
      type,
      name: label,
      pattern: raw.pattern,
      flags,
      mustMatch,
      turn,
      ...(toolTarget ? { toolTarget } : {}),
    };
  }

  throw new CaseValidationError(filePath, `${prefix}.type`, `unsupported check type "${type}"`);
}

export function validateCase(rawDoc, filePath, options = {}) {
  const rootDir = options.rootDir ? path.resolve(options.rootDir) : process.cwd();
  const allowedRunners = options.allowedRunners
    ? new Set(options.allowedRunners)
    : DEFAULT_ALLOWED_RUNNERS;

  if (!isPlainObject(rawDoc)) {
    throw new CaseValidationError(filePath, '<root>', 'YAML root must be a mapping object');
  }

  let name;
  if (rawDoc.name === undefined) {
    name = path.basename(filePath).replace(/\.(ya?ml)$/i, '');
  } else if (typeof rawDoc.name === 'string' && rawDoc.name.trim() !== '') {
    name = rawDoc.name.trim();
  } else {
    throw new CaseValidationError(filePath, 'name', 'must be a non-empty string');
  }

  if (rawDoc.description !== undefined && typeof rawDoc.description !== 'string') {
    throw new CaseValidationError(filePath, 'description', 'must be a string');
  }

  if (rawDoc.synthetic !== undefined && typeof rawDoc.synthetic !== 'boolean') {
    throw new CaseValidationError(filePath, 'synthetic', 'must be a boolean');
  }
  if (options.requireSynthetic && rawDoc.synthetic !== true) {
    throw new CaseValidationError(
      filePath,
      'synthetic',
      'must be set to `synthetic: true` when running with `--gemini-auth api-key` (free-tier API-key mode accepts synthetic cases only)',
    );
  }

  const effectiveSkillSpec =
    typeof options.skillOverride === 'string' && options.skillOverride.trim() !== ''
      ? options.skillOverride.trim()
      : rawDoc.skill;

  if (typeof effectiveSkillSpec !== 'string' || effectiveSkillSpec.trim() === '') {
    throw new CaseValidationError(filePath, 'skill', 'must be a non-empty path to the skill file');
  }

  let skillPath = effectiveSkillSpec.trim();
  let skillContent = '';
  if (!options.skipSkillFileCheck) {
    const resolved = resolveSkillFile(skillPath, filePath, rootDir);
    if (!resolved) {
      throw new CaseValidationError(
        filePath,
        'skill',
        `skill file "${skillPath}" does not exist`,
      );
    }
    skillPath = resolved;
    skillContent = readFileSync(resolved, 'utf8');
  }

  if (typeof rawDoc.runner !== 'string' || !allowedRunners.has(rawDoc.runner.trim())) {
    throw new CaseValidationError(
      filePath,
      'runner',
      `must be one of: ${[...allowedRunners].join(', ')}`,
    );
  }
  const runner = rawDoc.runner.trim();

  if (rawDoc.model !== undefined && (typeof rawDoc.model !== 'string' || rawDoc.model.trim() === '')) {
    throw new CaseValidationError(filePath, 'model', 'must be a non-empty string when specified');
  }

  let runs = 3;
  if (rawDoc.runs !== undefined) {
    if (!Number.isInteger(rawDoc.runs) || rawDoc.runs < 1) {
      throw new CaseValidationError(filePath, 'runs', 'must be a positive integer (>= 1)');
    }
    runs = rawDoc.runs;
  }

  const turns = normalizeTurns(rawDoc.turns, filePath);
  const tools = normalizeTools(rawDoc.tools, filePath);

  if (!Array.isArray(rawDoc.checks) || rawDoc.checks.length === 0) {
    throw new CaseValidationError(filePath, 'checks', 'must be a non-empty array of checks');
  }

  const checks = [];
  const judges = [];

  rawDoc.checks.forEach((entry, idx) => {
    const prefix = `checks[${idx}]`;
    if (!isPlainObject(entry)) {
      throw new CaseValidationError(filePath, prefix, 'must be a check object');
    }
    if (entry.type === 'judge' || (entry.type === undefined && Object.hasOwn(entry, 'judge'))) {
      judges.push(normalizeJudgeEntry(entry, prefix, filePath));
    } else {
      checks.push(normalizeCodeCheck(entry, idx, filePath));
    }
  });

  if (rawDoc.judge !== undefined && rawDoc.judge !== null) {
    if (Array.isArray(rawDoc.judge)) {
      rawDoc.judge.forEach((j, idx) => {
        judges.push(normalizeJudgeEntry(j, `judge[${idx}]`, filePath));
      });
    } else {
      judges.push(normalizeJudgeEntry(rawDoc.judge, 'judge', filePath));
    }
  }

  if (checks.length === 0) {
    throw new CaseValidationError(
      filePath,
      'checks',
      'must contain at least one deterministic code check (judge checks are review-only and cannot be the sole verdict)',
    );
  }

  return {
    name,
    description: rawDoc.description ?? '',
    synthetic: Boolean(rawDoc.synthetic),
    filePath,
    skill: effectiveSkillSpec.trim(),
    skillPath,
    skillContent,
    runner,
    model: rawDoc.model ? rawDoc.model.trim() : null,
    runs,
    turns,
    tools,
    checks,
    judges,
  };
}

export function loadCaseFile(filePath, options = {}) {
  const absPath = path.resolve(filePath);
  if (!existsSync(absPath)) {
    throw new CaseValidationError(filePath, '<file>', 'case file does not exist');
  }
  const rawText = readFileSync(absPath, 'utf8');
  const parsed = parseYamlString(rawText, absPath);
  return validateCase(parsed, absPath, options);
}

function collectYamlFiles(dirPath) {
  const entries = readdirSync(dirPath, { withFileTypes: true }).sort((a, b) =>
    a.name.localeCompare(b.name),
  );
  const files = [];
  for (const ent of entries) {
    if (ent.name.startsWith('.')) continue;
    const full = path.join(dirPath, ent.name);
    if (ent.isDirectory()) {
      files.push(...collectYamlFiles(full));
    } else if (ent.isFile() && /\.(ya?ml)$/i.test(ent.name)) {
      files.push(full);
    }
  }
  return files;
}

export function loadCases(casesTarget, options = {}) {
  const absTarget = path.resolve(options.rootDir || process.cwd(), casesTarget);
  if (!existsSync(absTarget)) {
    throw new CaseValidationError(casesTarget, '<cases>', `cases path "${casesTarget}" does not exist`);
  }
  const st = statSync(absTarget);
  const files = st.isFile() ? [absTarget] : st.isDirectory() ? collectYamlFiles(absTarget) : null;
  if (!files) {
    throw new CaseValidationError(casesTarget, '<cases>', 'cases path must be a YAML file or directory');
  }

  const activeCases = [];
  for (const file of files) {
    const rawText = readFileSync(file, 'utf8');
    const parsed = parseYamlString(rawText, file);
    // Empty or fully commented-out YAML template files are ignored cleanly
    if (parsed === undefined || parsed === null) {
      continue;
    }
    if (isPlainObject(parsed) && parsed.skip !== undefined) {
      if (typeof parsed.skip !== 'boolean') {
        throw new CaseValidationError(file, 'skip', 'must be a boolean');
      }
      if (parsed.skip) {
        continue;
      }
    }
    activeCases.push(validateCase(parsed, file, options));
  }
  return activeCases;
}
