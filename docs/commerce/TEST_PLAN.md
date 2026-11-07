# TEST_PLAN.md — Autonomous Commerce V2

Source: Master Spec §29. Status: 2026-11-07 (P3-03 TESTED, 228 tests).

## What runs today
- `npm test` — serial (`--test-concurrency=1`); every test file
  resets ONE disposable Postgres DB, so parallel file runs give
  false failures. Always run via `npm test`, never by hand-invoking
  `node --test` on several files.
- `npm run check` — scaffold contract (111 required files).
- Real PG + real HTTP everywhere it matters: no mocks for the
  database, the API server, or the storefront. Seeded states are
  created by INSERT (CHECKs block moving expiry into the past;
  price_quotes UPDATE is blocked entirely).
- CI: GitHub Actions, `postgres:16` service, pytest-style gate is
  `npm ci` + `npm run check` + `npm test`. Poll by exact head_sha
  (script: `~/workspace/goals/botsteam-ai-staff-service/hidden_files/gh_ci_poll.py`).

## Coverage by layer
- Migrations/drift: every migration has a drift check (exact column
  lists), RLS enabled+forced assertions, policy counts, state
  machine totals (88 — asserted in five files: budget, journal,
  theme, vault, revisions).
- Domain: pricing math, policy evaluation, budget reservation,
  kill switch, ledger balance, sessions, PSP conformance (15 checks).
- API: route-by-route tests on real HTTP (auth, org isolation 404s,
  customer 403s, error mapping, contract test router ↔ OpenAPI).
- Storefront: render tests (escaped output, prices from minor
  units), listing/search/pagination, cart/checkout/account flows,
  redirects/SEO, revisions/flags, E2E (two stores, full journey).

## Definition of Done per feature (spec §29.3, enforced)
User story + UX spec; frontend + backend + persistence; desktop/
mobile + all states; permission/privacy/analytics/SEO checks where
relevant; unit/integration/E2E tests passing; errors monitored;
help docs added; acceptance demonstrated; real integration verified
or transparently marked unavailable with a correct fallback;
deployed to staging, reviewed, then production via checklist.
**Nothing is marked DONE without a passing test behind it.**

## Not built yet (honest gaps)
- No browser E2E (Chrome/Safari/Firefox/Edge, iOS/Android).
- No accessibility automated + manual keyboard/screen-reader runs.
- No load tests (major sale / bot traffic), no rollback rehearsal.
- No payment test-mode matrix run in the browser (success, failure,
  3DS, partial refund, duplicate notification) — blocked on P3-04 keys.
- No SEO crawl / Lighthouse / Core Web Vitals monitoring.
- No currency/tax-inclusive-exclusive locale matrix tests.
- No network slow/offline/recovery or concurrent-cart/stock-race tests.

## Per-item test discipline (lessons, condensed)
Fresh transaction per constraint check; assert ORD-###### format, not
the exact number; expired states seeded by INSERT; `server.listen`
resolves the address object (use `.port`); span recorded BEFORE the
response; RLS tests run as the non-superuser `commerce_app`
(superusers bypass RLS even when FORCED); `TEST_DATABASE_URL` must be
exported (a skip is never a pass); VM replacements wipe PostgreSQL —
reinstall + recreate roles/DBs per DEV_SETUP.md.
