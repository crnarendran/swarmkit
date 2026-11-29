# Skill Behaviour Evaluations (`evals/`)

Place YAML skill-evaluation cases in this directory to verify what the target model actually **does** when executing a skill (tool call order, arguments, forbidden/required phrases, regex patterns) before promoting skill changes.

## Quick Reference

- **Validate cases without calling a model:**
  ```bash
  npm run skill-evals -- --dry-run
  ```
- **Run all active cases (default 3 runs per case, all-must-pass):**
  ```bash
  npm run skill-evals
  ```
- **Starter template:** Copy [`example.case.yaml`](./example.case.yaml) to `evals/<feature>.yaml` and uncomment the fields.

## Exit Codes & Cost Rule

- `0` — Every run of every active case passed (or no active cases are configured yet).
- `1` — At least one run failed a deterministic check; inspect `evals/report.md` for the failing run, check, and offending text.
- `2` — Could not run (validation error, missing CLI/sign-in, or a quota/rate-limit message, which stops immediately without retrying).

Claude evaluations use local subscription sign-ins (`claude -p`); Gemini evaluations default to `oauth` and support opt-in free-tier API-key mode (`--gemini-auth api-key` reading `SKILL_EVALS_GEMINI_API_KEY` from an unbilled project), which enforces `synthetic: true` on every case file. Never enable paid overage or put private user data in case files or committed reports.
