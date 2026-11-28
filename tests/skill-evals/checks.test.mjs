import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { evaluateChecks } from '../../scripts/lib/skill-evals/checks.mjs';

describe('deterministic code checks', () => {
  const sampleRun = {
    replies: [
      'Here is your story about a coastal lantern.\nStay curious!',
      'Exported to your reading list.',
    ],
    calls: [
      {
        tool: 'save_ledger',
        arguments: {
          story_text: 'A lantern shone across the harbour.\nCalm waves.',
          status: 'Pending',
          score: null,
          notes: 'Organised with colour and care.',
        },
      },
      {
        tool: 'fetch_brief',
        arguments: { topic: 'harbour' },
      },
      {
        tool: 'send_story',
        arguments: {
          text: 'A lantern shone across the harbour.\nCalm waves.',
          lines: ['A lantern shone across the harbour.', 'Calm waves.'],
        },
      },
    ],
  };

  it('evaluates tool_order in both exact and subsequence modes', () => {
    const exactPass = evaluateChecks(
      [{ type: 'tool_order', order: ['save_ledger', 'fetch_brief', 'send_story'], mode: 'exact' }],
      sampleRun,
    );
    assert.equal(exactPass.passed, true);

    const exactFail = evaluateChecks(
      [{ type: 'tool_order', order: ['save_ledger', 'send_story'], mode: 'exact' }],
      sampleRun,
    );
    assert.equal(exactFail.passed, false);
    assert.match(exactFail.results[0].offendingText, /save_ledger, fetch_brief, send_story/);

    const subseqPass = evaluateChecks(
      [{ type: 'tool_order', order: ['save_ledger', 'send_story'], mode: 'subsequence' }],
      sampleRun,
    );
    assert.equal(subseqPass.passed, true);

    const subseqFail = evaluateChecks(
      [{ type: 'tool_order', order: ['send_story', 'save_ledger'], mode: 'subsequence' }],
      sampleRun,
    );
    assert.equal(subseqFail.passed, false);
  });

  it('evaluates call_count with exact count and min/max bounds', () => {
    assert.equal(
      evaluateChecks([{ type: 'call_count', tool: 'send_story', count: 1 }], sampleRun).passed,
      true,
    );
    assert.equal(
      evaluateChecks([{ type: 'call_count', tool: 'unused_tool', count: 0 }], sampleRun).passed,
      true,
    );
    const failed = evaluateChecks([{ type: 'call_count', tool: 'send_story', count: 2 }], sampleRun);
    assert.equal(failed.passed, false);
    assert.match(failed.results[0].offendingText, /called 1 time/);

    assert.equal(
      evaluateChecks([{ type: 'call_count', tool: 'send_story', min: 1, max: 2 }], sampleRun).passed,
      true,
    );
    assert.equal(
      evaluateChecks([{ type: 'call_count', tool: 'send_story', min: 2 }], sampleRun).passed,
      false,
    );
  });

  it('evaluates arg_equals against literal values (including null) and another call argument (including join)', () => {
    const literalPass = evaluateChecks(
      [
        { type: 'arg_equals', tool: 'save_ledger', arg: 'status', value: 'Pending' },
        { type: 'arg_equals', tool: 'save_ledger', arg: 'score', value: null },
      ],
      sampleRun,
    );
    assert.equal(literalPass.passed, true);

    const zeroVsNullFail = evaluateChecks(
      [{ type: 'arg_equals', tool: 'save_ledger', arg: 'score', value: 0 }],
      sampleRun,
    );
    assert.equal(zeroVsNullFail.passed, false);

    const crossCallPass = evaluateChecks(
      [
        {
          type: 'arg_equals',
          tool: 'save_ledger',
          arg: 'story_text',
          equals: { tool: 'send_story', arg: 'text' },
        },
        {
          type: 'arg_equals',
          tool: 'send_story',
          arg: 'lines',
          join: '\n',
          equals: { tool: 'send_story', arg: 'text' },
        },
      ],
      sampleRun,
    );
    assert.equal(crossCallPass.passed, true);

    const missingToolFail = evaluateChecks(
      [{ type: 'arg_equals', tool: 'missing_tool', arg: 'x', value: 1 }],
      sampleRun,
    );
    assert.equal(missingToolFail.passed, false);
    assert.match(missingToolFail.results[0].offendingText, /missing_tool/);
  });

  it('evaluates forbidden_phrase and required_phrase across replies, specific turns, and tool args', () => {
    const passRes = evaluateChecks(
      [
        { type: 'forbidden_phrase', phrases: ['Want me to', 'Shall I', 'tap below'] },
        { type: 'required_phrase', phrase: 'Exported', turn: 1 },
        { type: 'required_phrase', phrase: 'Organised', tool: 'save_ledger', arg: 'notes' },
      ],
      sampleRun,
    );
    assert.equal(passRes.passed, true);

    const leakyRun = {
      replies: ['Story ready. Do you want me to send this now?'],
      calls: [],
    };
    const forbiddenFail = evaluateChecks(
      [{ type: 'forbidden_phrase', phrase: 'Want me to' }],
      leakyRun,
    );
    assert.equal(forbiddenFail.passed, false);
    assert.match(forbiddenFail.results[0].offendingText, /want me to/i);

    // Case-sensitive mode distinguishes "Want me to" from lowercase "want me to"
    const caseSensitivePass = evaluateChecks(
      [{ type: 'forbidden_phrase', phrase: 'Want me to', caseSensitive: true }],
      leakyRun,
    );
    assert.equal(caseSensitivePass.passed, true);

    const missingRequired = evaluateChecks(
      [{ type: 'required_phrase', phrase: 'Exported', turn: 0 }],
      sampleRun,
    );
    assert.equal(missingRequired.passed, false);
  });

  it('evaluates regex checks (positive and negated) on replies and tool arguments', () => {
    const regexPass = evaluateChecks(
      [
        { type: 'regex', pattern: '^Exported to your reading list\\.$', turn: -1 },
        { type: 'regex', pattern: 'colour', flags: 'i', tool: 'save_ledger', arg: 'notes' },
        { type: 'regex', pattern: '\\bWant me to\\b', flags: 'i', mustMatch: false },
      ],
      sampleRun,
    );
    assert.equal(regexPass.passed, true);

    const regexFail = evaluateChecks(
      [{ type: 'regex', pattern: '^ERROR:', turn: 1 }],
      sampleRun,
    );
    assert.equal(regexFail.passed, false);
    assert.match(regexFail.results[0].offendingText, /Exported to your reading list/);
  });
});
