# Contributing — Commerce V2 (P0-06)

## Branches
- `main` is protected: no direct pushes, no force-push, no merge without a
  green CI run. All work lands via short-lived feature branches off `main`:
  `feature/<work-item-id>-<short-name>` (e.g. `feature/p1-01-org-store-schema`).
- One work item per branch/PR where possible. A PR names its backlog IDs
  (e.g. `P1-01`) in the title and body.
- Never merge your own payment/security/compliance/infra PR without a
  second review (human owner review for money-affecting changes).

## Commits
- Message format: `<ID>: <what changed>` + body with evidence
  (tests run, counts, provider proofs). Example:
  `P1-01: org/store/brand/merchant/domain schema + RLS tests`.
- No secrets in commits, ever. No credentials, tokens, keys, or customer PII
  in code, tests, fixtures, or docs.
- Never change test expectations to manufacture a pass. Never disable a
  failing gate silently — record it in `IMPLEMENTATION_STATUS.md` instead.

## Pull requests
- PR template checklist: work-item ID, threat/PSP/supplier impact,
  migrations, tests + counts, screenshots (UI), observability, rollback plan,
  data-privacy impact, new secret needs (names only, never values).
- CI must be green: `npm ci --ignore-scripts`, `npm run check`, `npm test`.
  Staging deploy + smoke tests run after merge where a staging environment
  exists.

## CI status
- Workflow: `.github/workflows/ci.yml` (`ci`, job `check-test`).
- First green run: `42335276633` (head `90a81761`, 2026-11-07).
- Live status: https://github.com/mintzocloud-coder/botsteam-commerce/actions

## Ownership
- Owner: Harshal Vanpariya (final say on money, legal, publishing, launch).
- Agent/maintainer: Dhanasvi (day-to-day execution, reviews, releases).
- Money, legal signatures, and anything published in the owner's name need
  his explicit yes — no standing order overrides that.

## What "done" means
See master plan §34: a feature is ACCEPTED only with real staged/production
evidence, passing positive/negative/replay/money/concurrency/permission
tests, provider-backed proofs where applicable, audit/metrics, monitoring +
rollback proof, current docs, and no critical/high unmitigated security or
unapproved financial risk. "Code exists" is never "done".
