---
type: reference
tags: [infrastructure, deployment, reference, docs-portal]
status: filled
---
# Infrastructure Map

This project has no infrastructure of its own — no hosting, no database,
no compiled backend. The only real infrastructure it touches is a
**write-only integration into a sibling project's docs portal**, described
below. The `Docs` agent owns keeping this current (see its `agent.json`);
every other role should read it before touching `.github/workflows/sync-docs.yml`
or `scripts/syncDocs.ts`.

## Why this file exists

A real swarm session on a sibling project spent a large amount of a
session's budget re-discovering infrastructure state that had never been
written down: which cloud project was which, why a GitHub secret's name
didn't match the project it actually authenticated against, which
environments had which services enabled, and which CI service account was
missing which IAM role. None of that was hard to find — it just had never
been recorded anywhere an agent could read it first. Don't repeat that.

## Environments

This repo doesn't have its own environments — it has no hosting or
database of its own. It publishes its own docs (`README.md`, `AGENTS.md`,
`docs/`, `knowledge/`, `.agents/skills/*/SKILL.md`) into a sibling
project's shared docs-portal Firestore, tagged
`project: 'swarmkit'`.

| Environment | Where it lives | Purpose |
|---|---|---|
| docs-portal staging | `<staging-project-id>` (Firebase project configured via `vars.DOCS_PORTAL_PROJECT_STAGING`) | Live docs, `portal_docs` collection |
| docs-portal prod | `<prod-project-id>` (Firebase project configured via `vars.DOCS_PORTAL_PROJECT_PROD`) | Live docs, `portal_docs` collection |

**There is no dev-preview environment for this repo, by design.**
`sync-docs.yml` only triggers on push to `master` and always runs
`syncDocs.ts --env=staging` — it never writes to `portal_docs_dev`. This
is intentional, not a gap: this repo has one branch and its docs don't
need a work-in-progress preview stage the way a host portal's
RBAC/admin screens did. Practical effect for anyone browsing the portal:
selecting the **Dev** toggle while viewing project `swarmkit` shows the
same content as **Staging**, because staging is the only collection this
repo ever populates. If that's ever no longer true (this repo grows a
`dev` branch), extend `sync-docs.yml`'s trigger to also fire on `dev` and
derive `--env` from `github.ref_name` instead of hardcoding it — don't
just add a second hardcoded copy of the workflow.

## Services per environment

### docs-portal (both staging and prod)
- Hosting: none — this repo has no UI of its own, its docs render inside
  the shared docs-portal app at `/swarmkit/...`
- Database: Firestore, `portal_docs` collection only (see above) — one
  document per synced file, ID `swarmkit_<slug-with-underscores>`
- Backend/functions: none
- Auth: none — the sync runs as a CI service account with Firestore write
  access, not an end-user identity

## Promotion and deploy safety

1. **Production promotion is a pull request the human approves, one PR at
   a time.** The Architect opens it with the staging run and what was
   verified, and asks. Only after a yes for that PR may it merge. An
   earlier yes never covers a later PR. No other role merges to
   production. Keep the branch protected, with force-push and deletion
   blocked for administrators too.
2. **Skill behaviour gate.** Skills changed → run `npm run skill-evals`
   (exit `0`), and paste the report summary into the promotion note. Evals
   run on subscription sign-ins only; a quota or rate-limit message stops
   the run without retrying.
3. **Data before code.** When code needs a data change (a new field, a
   migrated record), make the data change first, or make the code read
   both shapes. Know which pushes deploy automatically. A push to an
   integration branch that also deploys a live backend ships the code
   before anyone runs the migration.
4. **Platforms retire runtime versions on a date.** Pin the runtime
   deliberately, watch the provider's retirement schedule, and treat
   "runtime decommissioned" as a deploy failure to fix, not to retry.
5. **State what you changed apart from what you inferred.** Before
   claiming a downstream effect, trace the whole path or observe it.

## CI minutes budget

**Budget CI minutes.** Bill once per guard workflow (one job), filter by
path, cancel superseded runs of idempotent jobs, deploy only when content
changed, avoid frequent cron, and push once per close-out.

## Secrets and credentials

| Secret name | Credential store | Actually authenticates | Used by |
|---|---|---|---|
| `FIREBASE_SERVICE_ACCOUNT_DOCS_PORTAL_STAGING` | GitHub repo secret | `<staging-project-id>` (configured via `vars.DOCS_PORTAL_PROJECT_STAGING`, owned by the host portal project) | `.github/workflows/sync-docs.yml` |
| `FIREBASE_SERVICE_ACCOUNT_DOCS_PORTAL_PROD` | GitHub repo secret | `<prod-project-id>` (configured via `vars.DOCS_PORTAL_PROJECT_PROD`, owned by the host portal project) | `.github/workflows/sync-docs.yml` (via `workflow_dispatch` with `target: prod`) |

Both are literal copies of the same-named secrets in the host portal's own
repo — there's no cross-repo/org-level secret sharing set up (GitHub
doesn't support that for personal-account repos without converting to an
Organization), so if either credential is rotated on the host portal
side, it must be copied here again too. Confirmed present and working
2026-07-25.

## Known gaps

- No dev-preview stage — see "Environments" above. Deliberate, not a gap.
- If the host portal project ever converts to a GitHub Organization, revisit whether
  these two secrets can become a shared org-level secret instead of two
  independently-maintained copies.
