import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';

import {
  CaseValidationError,
  loadCaseFile,
  loadCases,
} from '../../scripts/lib/skill-evals/schema.mjs';

const tempDirs = [];

function makeTempWorkspace() {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'skill-eval-schema-'));
  tempDirs.push(dir);
  mkdirSync(path.join(dir, 'skills'), { recursive: true });
  mkdirSync(path.join(dir, 'evals'), { recursive: true });
  writeFileSync(path.join(dir, 'skills', 'helper.md'), '# Helper Skill\nReply concisely.\n', 'utf8');
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop(), { recursive: true, force: true });
  }
});

describe('skill-evals YAML case loader and schema validator', () => {
  it('loads a valid multi-turn YAML case with tools, code checks, and judge rubrics', () => {
    const dir = makeTempWorkspace();
    const casePath = path.join(dir, 'evals', 'export-flow.yaml');
    writeFileSync(
      casePath,
      [
        'name: export-flow',
        'description: Verifies multi-turn export rules without follow-up prompts',
        'skill: skills/helper.md',
        'runner: gemini',
        'runs: 4',
        'turns:',
        '  - Draft a short note about lighthouses.',
        '  - EXPORT',
        'tools:',
        '  save_note:',
        '    description: Persist a note record',
        '    reply:',
        '      saved: true',
        '      recordId: rec_0001',
        '  publish_note:',
        '    replies:',
        '      - status: sent',
        '      - status: duplicate',
        'checks:',
        '  - type: tool_order',
        '    order: [save_note, publish_note]',
        '    mode: exact',
        '  - type: call_count',
        '    tool: publish_note',
        '    count: 1',
        '  - type: arg_equals',
        '    tool: save_note',
        '    arg: body',
        '    equals:',
        '      tool: publish_note',
        '      arg: text',
        '  - type: forbidden_phrase',
        '    phrases: ["Want me to", "Shall I"]',
        '  - type: required_phrase',
        '    phrase: "Exported"',
        '    turn: 1',
        '  - type: regex',
        '    pattern: "^Exported\\\\b"',
        '    turn: -1',
        'judge:',
        '  - Uses a warm closing line that does not repeat earlier phrasing.',
      ].join('\n'),
      'utf8',
    );

    const loaded = loadCaseFile(casePath, { rootDir: dir });
    assert.equal(loaded.name, 'export-flow');
    assert.equal(loaded.runner, 'gemini');
    assert.equal(loaded.runs, 4);
    assert.equal(loaded.turns.length, 2);
    assert.equal(loaded.tools.length, 2);
    assert.equal(loaded.tools[0].name, 'save_note');
    assert.equal(loaded.checks.length, 6);
    assert.equal(loaded.judges.length, 1);
  });

  it('loads all YAML cases in a directory in deterministic sorted order and defaults runs to 3', () => {
    const dir = makeTempWorkspace();
    writeFileSync(
      path.join(dir, 'evals', 'b-second.yml'),
      [
        'skill: skills/helper.md',
        'runner: claude',
        'turns: ["Hello"]',
        'checks:',
        '  - type: forbidden_phrase',
        '    phrase: "Want me to"',
      ].join('\n'),
      'utf8',
    );
    writeFileSync(
      path.join(dir, 'evals', 'a-first.yaml'),
      [
        'skill: skills/helper.md',
        'runner: gemini',
        'turns: ["Hi"]',
        'checks:',
        '  - type: required_phrase',
        '    phrase: "Hello"',
      ].join('\n'),
      'utf8',
    );

    const cases = loadCases(path.join(dir, 'evals'), { rootDir: dir });
    assert.deepEqual(
      cases.map((c) => c.name),
      ['a-first', 'b-second'],
    );
    assert.equal(cases[0].runs, 3);
    assert.equal(cases[1].runs, 3);
  });

  it('names both the file and the offending field on validation errors', () => {
    const dir = makeTempWorkspace();

    const invalidCases = [
      {
        file: 'bad-yaml.yaml',
        content: 'skill: [unclosed',
        expectedField: '<yaml>',
      },
      {
        file: 'missing-skill.yaml',
        content: 'runner: gemini\nturns: ["hi"]\nchecks:\n  - type: forbidden_phrase\n    phrase: "no"\n',
        expectedField: 'skill',
      },
      {
        file: 'missing-skill-file.yaml',
        content: 'skill: skills/does-not-exist.md\nrunner: gemini\nturns: ["hi"]\nchecks:\n  - type: forbidden_phrase\n    phrase: "no"\n',
        expectedField: 'skill',
      },
      {
        file: 'bad-runner.yaml',
        content: 'skill: skills/helper.md\nrunner: unknown_cli\nturns: ["hi"]\nchecks:\n  - type: forbidden_phrase\n    phrase: "no"\n',
        expectedField: 'runner',
      },
      {
        file: 'bad-runs.yaml',
        content: 'skill: skills/helper.md\nrunner: gemini\nruns: 0\nturns: ["hi"]\nchecks:\n  - type: forbidden_phrase\n    phrase: "no"\n',
        expectedField: 'runs',
      },
      {
        file: 'bad-turns.yaml',
        content: 'skill: skills/helper.md\nrunner: gemini\nturns: [""]\nchecks:\n  - type: forbidden_phrase\n    phrase: "no"\n',
        expectedField: 'turns[0]',
      },
      {
        file: 'bad-tool-reply.yaml',
        content: 'skill: skills/helper.md\nrunner: gemini\nturns: ["hi"]\ntools:\n  save_note:\n    description: missing reply\nchecks:\n  - type: forbidden_phrase\n    phrase: "no"\n',
        expectedField: 'tools.save_note.reply',
      },
      {
        file: 'judge-only.yaml',
        content: 'skill: skills/helper.md\nrunner: claude\nturns: ["hi"]\nchecks:\n  - type: judge\n    rubric: "Tone is friendly"\n',
        expectedField: 'checks',
      },
      {
        file: 'bad-check-type.yaml',
        content: 'skill: skills/helper.md\nrunner: claude\nturns: ["hi"]\nchecks:\n  - type: magic_check\n',
        expectedField: 'checks[0].type',
      },
      {
        file: 'bad-regex.yaml',
        content: 'skill: skills/helper.md\nrunner: claude\nturns: ["hi"]\nchecks:\n  - type: regex\n    pattern: "[unterminated"\n',
        expectedField: 'checks[0].pattern',
      },
      {
        file: 'bad-arg-equals.yaml',
        content: 'skill: skills/helper.md\nrunner: claude\nturns: ["hi"]\nchecks:\n  - type: arg_equals\n    tool: save_note\n    arg: score\n',
        expectedField: 'checks[0].value',
      },
    ];

    for (const item of invalidCases) {
      const fullPath = path.join(dir, 'evals', item.file);
      writeFileSync(fullPath, item.content, 'utf8');
      assert.throws(
        () => loadCaseFile(fullPath, { rootDir: dir }),
        (err) => {
          assert.ok(err instanceof CaseValidationError, `Expected CaseValidationError for ${item.file}, got ${err}`);
          assert.ok(err.message.includes(item.file), `Error "${err.message}" should include filename "${item.file}"`);
          assert.equal(err.field, item.expectedField, `Error field mismatch for ${item.file}: ${err.message}`);
          assert.ok(err.message.includes(item.expectedField), `Error "${err.message}" should include field "${item.expectedField}"`);
          return true;
        },
      );
    }
  });

  it('returns an empty list when evals directory has zero cases, only commented-out YAML, or skip: true cases', () => {
    const dir = makeTempWorkspace();

    // 1. Empty evals directory
    assert.deepEqual(loadCases(path.join(dir, 'evals'), { rootDir: dir }), []);

    // 2. Commented-out YAML + skip: true case
    writeFileSync(
      path.join(dir, 'evals', 'commented.case.yaml'),
      '# Example case (commented out)\n# name: placeholder\n# runner: gemini\n',
      'utf8',
    );
    writeFileSync(
      path.join(dir, 'evals', 'skipped.case.yaml'),
      'skip: true\nname: temporarily-disabled\n',
      'utf8',
    );
    assert.deepEqual(loadCases(path.join(dir, 'evals'), { rootDir: dir }), []);
  });
});
