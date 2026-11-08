# TEST_PLAN.md — Autonomous Commerce V2

Source: Master Spec §29. Status: 2026-11-08 (Wave 0066; state
total 672, migrations 66, suite 1149
passing). **CORRECTED 2026-11-08: "228 tests" was the P3-03
count from 7 Nov; the suite is now 1149
(1032 passing before wave 0066; final wave-0066 count to be
filled in by the coordinator).**

## What runs today
- `npm test` — serial (`--test-concurrency=1`); every test file
  resets ONE disposable Postgres DB, so parallel file runs give
  false failures. Always run via `npm test`, never by hand-invoking
  `node --test` on several files.
- `npm run check` — scaffold contract (required files; was 111 at
  P3-03, grown with every wave — the check itself is the authority).
- Real PG + real HTTP everywhere it matters: no mocks for the
  database, the API server, or the storefront. Seeded states are
  created by INSERT (CHECKs block moving expiry into the past;
  price_quotes UPDATE is blocked entirely).
- `TEST_DATABASE_URL` must be exported (a skip is never a pass).
  RLS tests run as the non-superuser `commerce_app` (superusers
  bypass RLS even when FORCED); `commerce_app` MUST be created
  with LOGIN or every test fails.
- Separate DBs per builder: every test file resets ONE disposable
  Postgres DB (`setupTestDb` drops `ALL_TABLES` — 299 tables at
  wave 0066 — + `order_number_seq`, then re-runs all 66 migrations).
- CI: GitHub Actions, `postgres:16` service, gate is `npm ci` +
  `npm run check` + `npm test`. Poll by exact head_sha (script:
  `~/workspace/goals/botsteam-ai-staff-service/hidden_files/gh_ci_poll.py`).
  After every push, blob-verify the pushed tree before polling CI
  (a file left off the push fails silently; CI then runs stale code
  while the local suite passes).
- VM replacements wipe PostgreSQL — reinstall + recreate roles/DBs
  per DEV_SETUP.md.

## Coverage by layer
- Migrations/drift: every migration has a drift check (exact column
  lists), RLS enabled+forced assertions, policy counts, state
  machine totals (672 rows in `state_transitions` at wave 0066 —
  asserted in the drift/state tests and in `tests/migrate.test.mjs`,
  which asserts the migration count 66 and the no-op second run).
- Domain: pricing math, policy evaluation, budget reservation,
  kill switch, ledger balance, sessions, PSP conformance (15 checks).
- API: route-by-route tests on real HTTP (auth, org isolation 404s,
  customer 403s, error mapping, contract test router ↔ OpenAPI).
- Storefront: render tests (escaped output, prices from minor
  units), listing/search/pagination, cart/checkout/account flows,
  redirects/SEO, revisions/flags, E2E (two stores, full journey).
- Acceptance: 15/15 requirements pass on staging-backed Node tests
  (see `E2E_RESULTS.md`).

## Definition of Done per feature (spec §29.3, enforced)
User story + UX spec; frontend + backend + persistence; desktop/
mobile + all states; permission/privacy/analytics/SEO checks where
relevant; unit/integration/E2E tests passing; errors monitored;
help docs added; acceptance demonstrated; real integration verified
or transparently marked unavailable with a correct fallback;
deployed to staging, reviewed, then production via checklist.
**Nothing is marked DONE without a passing test behind it.**

## Not built yet (honest gaps — updated 2026-11-08)
- No browser E2E (Chrome/Safari/Firefox/Edge, iOS/Android).
- Accessibility: automated + manual keyboard/screen-reader runs
  are Builder E's wave-0066 work (`ACCESSIBILITY_AUDIT.md`); the
  findings table (`reliability_a11y_findings`) exists, the audit
  itself is not claimed done here.
- No load tests (major sale / bot traffic).
- Rollback rehearsal: CLOSED — rollback drill proven live
  (`scripts/rollback-staging.sh`, latest live drill deploy run
  42438461262); DR restore drills are the wave-0066 procedure
  (rebuild-from-migrations into a temp DB) — first drill run
  unmeasured.
- MFA: CLOSED as code (TOTP, wave 0066, per-owner opt-in) — live
  enrolment on staging unmeasured.
- Rate limits: CLOSED as code (durable buckets + blocks, wave
  0066) — per-minute API-key limits remain worker-local (known
  limit, wave 0064).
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
