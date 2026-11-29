import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';

function escapeMdCell(text) {
  return String(text ?? '')
    .replace(/\r?\n/g, ' ')
    .replace(/\|/g, '\\|')
    .trim();
}

export function renderMarkdownReport(reportData) {
  const lines = [];
  const verdictBanner =
    reportData.exitCode === 0
      ? 'PASS'
      : reportData.exitCode === 1
        ? 'FAIL'
        : 'COULD NOT RUN';

  lines.push('# Skill Evals Report');
  lines.push('');
  lines.push(`- **Verdict:** ${verdictBanner} (exit ${reportData.exitCode})`);
  lines.push(`- **Auth:** \`auth: ${reportData.auth ?? 'oauth'}\``);
  lines.push(`- **Generated:** ${reportData.generatedAt}`);
  lines.push(
    `- **Cases:** ${reportData.summary.passedCases}/${reportData.summary.totalCases} passed (${reportData.summary.passedRuns}/${reportData.summary.totalRuns} runs)`,
  );
  lines.push(`- **Judge review items:** ${reportData.summary.reviewCount}`);
  if (reportData.error) {
    lines.push(`- **Stopped early:** ${reportData.error.message}`);
  }
  lines.push('');

  if (reportData.cases.length > 0) {
    lines.push('## Summary');
    lines.push('');
    lines.push('| Case | Runner | Skill | Runs Passed | Verdict | Judge Status |');
    lines.push('|---|---|---|---|---|---|');
    for (const c of reportData.cases) {
      const caseVerdict = !c.completed ? 'COULD NOT RUN' : c.passed ? 'PASS' : 'FAIL';
      const reviewCount = c.runs.reduce((acc, r) => acc + (r.judgeResults?.length ?? 0), 0);
      const judgeCell = reviewCount > 0 ? `review (${reviewCount})` : '—';
      lines.push(
        `| ${escapeMdCell(c.name)} | ${escapeMdCell(c.runner)} | \`${escapeMdCell(c.skill)}\` | ${c.passedRuns}/${c.plannedRuns} | ${caseVerdict} | ${judgeCell} |`,
      );
    }
    lines.push('');
  }

  const failingCases = reportData.cases.filter((c) => c.runs.some((r) => !r.passed));
  if (failingCases.length > 0) {
    lines.push('## Failing Runs');
    lines.push('');
    for (const c of failingCases) {
      lines.push(`### ${c.name} (\`${c.skill}\`)`);
      lines.push('');
      for (const r of c.runs) {
        if (r.passed) continue;
        lines.push(`- **Run ${r.runNumber}:** FAIL`);
        for (const chk of r.checkResults) {
          if (chk.passed) continue;
          lines.push(`  - Check \`${chk.name}\` (\`${chk.type}\`): ${chk.offendingText}`);
        }
      }
      lines.push('');
    }
  }

  const reviewEntries = [];
  for (const c of reportData.cases) {
    for (const r of c.runs) {
      for (const jr of r.judgeResults ?? []) {
        reviewEntries.push({ caseName: c.name, runNumber: r.runNumber, ...jr });
      }
    }
  }

  if (reviewEntries.length > 0) {
    lines.push('## Judge Notes (`review` — informational, never pass/fail)');
    lines.push('');
    for (const entry of reviewEntries) {
      const flagTag = entry.flagged ? ' [flagged for attention]' : '';
      lines.push(
        `- **${entry.caseName}** (Run ${entry.runNumber}) — *${entry.rubric}* → \`${entry.status}\`${flagTag}: ${entry.note}`,
      );
    }
    lines.push('');
  }

  return `${lines.join('\n').trimEnd()}\n`;
}

export function writeEvalReports(reportData, { reportMdPath, reportJsonPath } = {}) {
  if (reportMdPath) {
    mkdirSync(path.dirname(reportMdPath), { recursive: true });
    writeFileSync(reportMdPath, renderMarkdownReport(reportData), 'utf8');
  }
  if (reportJsonPath) {
    mkdirSync(path.dirname(reportJsonPath), { recursive: true });
    writeFileSync(reportJsonPath, `${JSON.stringify(reportData, null, 2)}\n`, 'utf8');
  }
}
