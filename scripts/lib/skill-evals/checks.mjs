import { isDeepStrictEqual } from 'node:util';

function truncateExcerpt(text, maxLen = 220) {
  const str = String(text ?? '');
  return str.length <= maxLen ? str : `${str.slice(0, maxLen)}…`;
}

function getByDotPath(obj, dotPath) {
  if (!dotPath) return { found: true, value: obj };
  const segments = dotPath.split('.');
  let cur = obj;
  for (const seg of segments) {
    if (cur === null || cur === undefined) {
      return { found: false, value: undefined };
    }
    if (Array.isArray(cur) && /^\d+$/.test(seg)) {
      const idx = Number.parseInt(seg, 10);
      if (idx < 0 || idx >= cur.length) return { found: false, value: undefined };
      cur = cur[idx];
    } else if (typeof cur === 'object' && Object.hasOwn(cur, seg)) {
      cur = cur[seg];
    } else {
      return { found: false, value: undefined };
    }
  }
  return { found: true, value: cur };
}

function resolveToolCall(calls, toolName, callIndex = 0) {
  const matching = calls.filter((c) => c.tool === toolName);
  if (matching.length === 0) return null;
  const idx = callIndex < 0 ? matching.length + callIndex : callIndex;
  if (idx < 0 || idx >= matching.length) return null;
  return matching[idx];
}

function applyValueTransforms(value, { join, trim } = {}) {
  let out = value;
  if (join !== undefined && Array.isArray(out)) {
    out = out.map((item) => String(item ?? '')).join(join);
  }
  if (trim && typeof out === 'string') {
    out = out.trim();
  }
  return out;
}

function resolveTextTargets(check, replies, calls) {
  const targetSpec =
    check.toolTarget ??
    ((check.tool || check.call) && check.arg
      ? { tool: check.tool ?? check.call, arg: check.arg, callIndex: check.callIndex ?? 0 }
      : null);
  if (targetSpec) {
    const { tool, arg, callIndex = 0 } = targetSpec;
    const call = resolveToolCall(calls, tool, callIndex);
    if (!call) {
      return {
        missingError: `tool "${tool}" call #${callIndex} was not recorded`,
        items: [],
      };
    }
    const { found, value } = getByDotPath(call.arguments ?? {}, arg);
    if (!found) {
      return {
        missingError: `argument "${arg}" missing on tool "${tool}" call #${callIndex}`,
        items: [],
      };
    }
    return {
      missingError: null,
      items: [{ label: `${tool}.${arg}`, text: typeof value === 'string' ? value : JSON.stringify(value) }],
    };
  }

  const turn = check.turn ?? 'any';
  if (turn === 'any' || turn === 'all') {
    return {
      missingError: replies.length === 0 ? 'no assistant replies were recorded' : null,
      items: replies.map((r, i) => ({ label: `turn ${i + 1} reply`, text: String(r ?? '') })),
    };
  }

  const idx = turn < 0 ? replies.length + turn : turn;
  if (idx < 0 || idx >= replies.length) {
    return {
      missingError: `turn index ${turn} out of range (${replies.length} reply/replies recorded)`,
      items: [],
    };
  }
  return {
    missingError: null,
    items: [{ label: `turn ${idx + 1} reply`, text: String(replies[idx] ?? '') }],
  };
}

function isSubsequence(expected, actual) {
  let expIdx = 0;
  for (const item of actual) {
    if (expIdx < expected.length && item === expected[expIdx]) {
      expIdx += 1;
    }
  }
  return expIdx === expected.length;
}

export function evaluateSingleCheck(check, { replies = [], calls = [] } = {}) {
  const type = check.type;
  const checkLabel = check.name || type;

  if (type === 'tool_order') {
    const expected = check.order ?? [];
    const mode = check.mode ?? 'exact';
    const actual = calls.map((c) => c.tool);

    const ok =
      mode === 'exact'
        ? actual.length === expected.length && actual.every((t, i) => t === expected[i])
        : isSubsequence(expected, actual);

    return {
      type,
      name: checkLabel,
      passed: ok,
      offendingText: ok
        ? null
        : `actual tool calls [${actual.join(', ')}] did not match ${mode} order [${expected.join(', ')}]`,
    };
  }

  if (type === 'call_count') {
    const actualCount = calls.filter((c) => c.tool === check.tool).length;
    let ok = true;
    const expectations = [];
    if (check.count !== undefined) {
      ok = ok && actualCount === check.count;
      expectations.push(`${check.count}`);
    }
    if (check.min !== undefined) {
      ok = ok && actualCount >= check.min;
      expectations.push(`>= ${check.min}`);
    }
    if (check.max !== undefined) {
      ok = ok && actualCount <= check.max;
      expectations.push(`<= ${check.max}`);
    }
    return {
      type,
      name: checkLabel,
      passed: ok,
      offendingText: ok
        ? null
        : `tool "${check.tool}" was called ${actualCount} time(s) (expected ${expectations.join(' and ')})`,
    };
  }

  if (type === 'arg_equals') {
    const callIndex = check.callIndex ?? 0;
    const leftCall = resolveToolCall(calls, check.tool, callIndex);
    if (!leftCall) {
      return {
        type,
        name: checkLabel,
        passed: false,
        offendingText: `tool "${check.tool}" call #${callIndex} was not recorded`,
      };
    }
    const leftLookup = getByDotPath(leftCall.arguments ?? {}, check.arg);
    const leftVal = applyValueTransforms(leftLookup.value, check);

    let expectedVal;
    let expectedDesc;
    if (Object.hasOwn(check, 'value')) {
      expectedVal = check.value;
      expectedDesc = JSON.stringify(expectedVal);
    } else if (check.equals) {
      const rightIdx = check.equals.callIndex ?? 0;
      const rightCall = resolveToolCall(calls, check.equals.tool, rightIdx);
      if (!rightCall) {
        return {
          type,
          name: checkLabel,
          passed: false,
          offendingText: `referenced tool "${check.equals.tool}" call #${rightIdx} was not recorded`,
        };
      }
      const rightLookup = getByDotPath(rightCall.arguments ?? {}, check.equals.arg);
      if (!rightLookup.found) {
        return {
          type,
          name: checkLabel,
          passed: false,
          offendingText: `referenced argument "${check.equals.arg}" missing on tool "${check.equals.tool}" call #${rightIdx}`,
        };
      }
      expectedVal = applyValueTransforms(rightLookup.value, check.equals);
      expectedDesc = `${check.equals.tool}.${check.equals.arg} (${truncateExcerpt(JSON.stringify(expectedVal), 120)})`;
    }

    if (!leftLookup.found) {
      return {
        type,
        name: checkLabel,
        passed: false,
        offendingText: `argument "${check.arg}" missing on tool "${check.tool}" call #${callIndex}`,
      };
    }

    const ok = isDeepStrictEqual(leftVal, expectedVal);
    return {
      type,
      name: checkLabel,
      passed: ok,
      offendingText: ok
        ? null
        : `${check.tool}.${check.arg} = ${truncateExcerpt(JSON.stringify(leftVal), 120)} (expected ${expectedDesc})`,
    };
  }

  if (type === 'forbidden_phrase') {
    const phrases = check.phrases ?? (check.phrase ? [check.phrase] : []);
    const caseSensitive = Boolean(check.caseSensitive);
    const { missingError, items } = resolveTextTargets(check, replies, calls);

    if (missingError && (check.toolTarget || ((check.tool || check.call) && check.arg) || Number.isInteger(check.turn))) {
      return {
        type,
        name: checkLabel,
        passed: false,
        offendingText: missingError,
      };
    }

    for (const item of items) {
      const hay = caseSensitive ? item.text : item.text.toLowerCase();
      for (const phrase of phrases) {
        const needle = caseSensitive ? phrase : phrase.toLowerCase();
        const pos = hay.indexOf(needle);
        if (pos !== -1) {
          const matchedSlice = item.text.slice(pos, pos + phrase.length);
          return {
            type,
            name: checkLabel,
            passed: false,
            offendingText: `${item.label} contained forbidden phrase "${matchedSlice}": "${truncateExcerpt(item.text)}"`,
          };
        }
      }
    }

    return { type, name: checkLabel, passed: true, offendingText: null };
  }

  if (type === 'required_phrase') {
    const phrases = check.phrases ?? (check.phrase ? [check.phrase] : []);
    const caseSensitive = Boolean(check.caseSensitive);
    const mode = check.turn === 'all' ? 'all' : 'any';
    const { missingError, items } = resolveTextTargets(check, replies, calls);

    if (missingError) {
      return {
        type,
        name: checkLabel,
        passed: false,
        offendingText: missingError,
      };
    }

    for (const phrase of phrases) {
      const needle = caseSensitive ? phrase : phrase.toLowerCase();
      const matchesItem = (item) =>
        (caseSensitive ? item.text : item.text.toLowerCase()).includes(needle);

      const ok = mode === 'all' ? items.every(matchesItem) : items.some(matchesItem);
      if (!ok) {
        const preview = items.map((i) => `${i.label}: "${truncateExcerpt(i.text, 120)}"`).join('; ');
        return {
          type,
          name: checkLabel,
          passed: false,
          offendingText: `missing required phrase "${phrase}" in ${preview}`,
        };
      }
    }

    return { type, name: checkLabel, passed: true, offendingText: null };
  }

  if (type === 'regex') {
    const re = new RegExp(check.pattern, check.flags ?? '');
    const mustMatch = check.mustMatch !== false;
    const mode = check.turn === 'all' ? 'all' : 'any';
    const { missingError, items } = resolveTextTargets(check, replies, calls);

    if (missingError) {
      return {
        type,
        name: checkLabel,
        passed: false,
        offendingText: missingError,
      };
    }

    if (mustMatch) {
      const testItem = (item) => new RegExp(check.pattern, check.flags ?? '').test(item.text);
      const ok = mode === 'all' ? items.every(testItem) : items.some(testItem);
      if (!ok) {
        const preview = items.map((i) => `${i.label}: "${truncateExcerpt(i.text, 120)}"`).join('; ');
        return {
          type,
          name: checkLabel,
          passed: false,
          offendingText: `pattern /${check.pattern}/${check.flags ?? ''} did not match ${preview}`,
        };
      }
      return { type, name: checkLabel, passed: true, offendingText: null };
    }

    // Negated regex: must NOT match any targeted item
    for (const item of items) {
      const m = re.exec(item.text);
      if (m) {
        return {
          type,
          name: checkLabel,
          passed: false,
          offendingText: `${item.label} matched forbidden pattern /${check.pattern}/${check.flags ?? ''} ("${m[0]}"): "${truncateExcerpt(item.text)}"`,
        };
      }
    }
    return { type, name: checkLabel, passed: true, offendingText: null };
  }

  return {
    type,
    name: checkLabel,
    passed: false,
    offendingText: `unknown check type "${type}"`,
  };
}

export function evaluateChecks(checks, runData) {
  const results = checks.map((check) => evaluateSingleCheck(check, runData));
  return {
    passed: results.every((r) => r.passed),
    results,
  };
}
