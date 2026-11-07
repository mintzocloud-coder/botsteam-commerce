# Test Evidence

Rules: every claim links a command, a count, and a log/artifact. Fixture-only
tests never prove a supplier or PSP integration. Mock-only is labelled mock-only.

## Scaffold (2026-11-07, local, before first push)
- `npm install --package-lock-only` → lockfile generated (drizzle-orm 0.45.4, zod 4.6.7).
- `npm ci --ignore-scripts` → OK.
- `npm run check` → OK — "scaffold contracts hold (11 required files present)".
- `npm test` → 2 pass / 0 fail / 0 skipped (scaffold.test.js, Node --test).
- CI run → run `42335276633`, head `90a81761`, status completed, conclusion **success** (job `check-test` success). URL: https://github.com/mintzocloud-coder/botsteam-commerce/actions/runs/42335276633

## P0-03 reuse matrix (2026-11-07)
- Sources: `Module_Register_96.csv` + `96_Module_Ready_Made_Reuse_Matrix.csv`
  (both: every row "Not started / Not tested"; reuse matrix: "Unknown — read-only
  repo audit first"), reference repo tree at main `a83f0377` (447 blobs counted
  via GitHub API), checkpoint `engineering.json` (2026-10-18).
- Result: REUSE 28 / ADAPT 46 / EXCLUDED 22 = 96. Full table in
  `docs/commerce/REUSE_MATRIX.md`.

## P0-09 config package (2026-11-07)
- `packages/config`: Zod 4 schema over `.env.example` vars; 4 fail-closed
  cross-field money rules; `loadConfig` throws field names only (never values).
- Tests: `packages/config/src/index.test.mjs`, 10 tests (defaults OFF,
  DATABASE_URL required + Postgres-only, purchases/ad-spend/live-mode caps,
  secret never in error text). Root suite total after P0-04/09/10:
  **14 pass / 0 fail** (`npm test`, 2026-11-07 local) — 10 config + 4 scaffold.
  Scaffold check: **18 required files present**.

## P0-07/08 Postgres + fixtures (2026-11-07)
- Local: PostgreSQL 16.15 started (`sudo service postgresql start`),
  disposable DB `commerce_test` (user `commerce_test`).
- `packages/db`: `pg` Pool, `checkDb` (version), `withTransaction`
  (commit/rollback + release), `fixtures.mjs` (deterministic fixed-ID rows,
  idempotent seed, TRUNCATE reset, counts returned).
- Tests: `packages/db/src/index.test.mjs`, 5 tests (health, commit, rollback,
  seed idempotent, reset + re-seed). Root suite total: **19 pass / 0 fail /
  0 skipped** with `TEST_DATABASE_URL` set (2026-11-07 local) — 10 config +
  5 db + 4 scaffold. Scaffold check: **24 required files present**.
- TDD catch (same run): first run failed — `resetSmoke` counted before the
  table existed (`42P01`); fixed by ensuring the table first, re-ran green.
- CI: `postgres:16` service added to `ci.yml` with `TEST_DATABASE_URL`.
- Temporal: NOT tested (no CLI, Docker daemon down, no workflow code yet) —
  dev-server smoke test lands with the first workflow in P1.

## P1-01 org/store schema (2026-11-07)
- Migration `packages/commerce-core/migrations/0001_p1_01_org_store.sql`
  (authority for DDL + RLS); Drizzle mirror `src/schema.mjs`; Zod
  `src/validation.mjs`.
- Tests: `packages/commerce-core/src/index.test.mjs`, 7 tests — drift check
  (information_schema vs expected columns), RLS enabled + forced, 6
  org_isolation policies + primary-domain index, Drizzle round-trip,
  constraints (dup brand slug, bad brand FK, second primary domain),
  RLS isolation (orgA/orgB/unset), Zod rejections. Root suite total:
  **26 pass / 0 fail / 0 skipped** (2026-11-07 local) — 7 commerce-core +
  10 config + 5 db + 4 scaffold. Scaffold check: **31 required files**.
- TDD catches in this round (all fixed, re-ran green): (1) `array_agg`
  returned as a string — switched the drift query to `string_agg`;
  (2) `pg_class` matched `information_schema.domains` view too — added
  `relkind = 'r'`; (3) a failed statement aborts its Postgres transaction —
  each constraint check now gets a fresh transaction; (4) the drift query
  merged `public.domains` with `information_schema.domains` — added
  `table_schema = 'public'`.
- **CI failure + fix (2026-11-07):** first push (commit `55eca946`) went red
  in CI (run `42337835310`, `npm test` failed) while green locally. Root
  cause: the CI postgres `POSTGRES_USER` is a **superuser**, and superusers
  bypass RLS even when FORCED — the isolation test saw all 3 members
  instead of 1. Fix: tests now run as the non-superuser app role
  `commerce_app` (created in test setup; migration grants it table
  privileges + default privileges). Local one-time setup in `DEV_SETUP.md`.
  Re-pushed as commit `249a9dd1`; CI run `42338153845` GREEN — green again.
  P1-01 TESTED; next is P1-02 (product/variant/supplier mapping schema).

## P1-02 product/variant/supplier mapping (2026-11-07)
- Migrations `0001` + `0002_p1_02_products.sql`; Drizzle mirror
  `src/schema.mjs` (8 new tables); Zod `src/validation.mjs`
  (moneyMinorSchema: integer minor units only; adapter enum).
- Tests: `packages/commerce-core/src/products.test.mjs`, 7 tests — drift
  check, RLS enabled + forced, 8 org_isolation policies + primary-offer
  index, full chain insert (org→store→product→Size S/M variants→CJ
  supplier→offer) with join read-back, constraints (dup SKU, negative
  price, second primary offer, bad FK, dup supplier), RLS isolation
  (orgA/orgB/unset), Zod rejections (float price, moq 0, shopify adapter).
  Root suite total: **33 pass / 0 fail / 0 skipped** (2026-11-07 local,
  after a full VM replacement + Postgres reinstall) — 7 P1-01 + 7 P1-02 +
  10 config + 5 db + 4 scaffold. Scaffold check: **34 required files**.
- Infra note: mid-round the VM was replaced and PostgreSQL vanished;
  `apt-get update` hung on the Azure/Cogent mirrors — switched to
  `archive.ubuntu.com`, reinstalled `postgresql-16`, recreated the
  `commerce_test` DB and `commerce_app` role, re-ran green.
- Test-file race fix: root + commerce-core test scripts now run with
  `--test-concurrency=1` — every test file resets the same disposable DB,
  so parallel files would drop tables under each other.

## P1-03 cart/checkout/price quote (2026-11-07)
- Migration `0003_p1_03_checkout.sql`; Drizzle mirror `src/schema.mjs`
  (5 new tables); Zod `src/validation.mjs` (token-hash regex, quote
  window refinement, checkout insert schema strips `totalMinor`).
- Tests: `packages/commerce-core/src/checkout.test.mjs`, 8 tests — drift
  check, RLS enabled + forced, 5 org_isolation policies + 2 triggers +
  generated column, full chain (2 lines qty 2+1 at 1999 → line totals
  3998/1999, session total 5997 by trigger, delete a line → 3998),
  quote immutability (UPDATE and DELETE both raise), constraints (dup
  cart item, qty 0, bad quote window, second checkout per cart, bad
  quote FK, past expiry), RLS isolation (orgA/orgB/unset), Zod
  rejections (bad token hash, negative price, bad window, qty 0;
  totalMinor stripped on parse). Root suite total: **41 pass / 0 fail /
  0 skipped** (2026-11-07 local). Scaffold check: **36 required files**.
- TDD catches: (1) `information_schema.triggers` lists one row per
  trigger EVENT (5 rows for 2 triggers) — count distinct names;
  (2) constraint tests must use a fresh variant or the unique key fires
  before the FK/CHECK under test (same class as the P1-02 qty-0 fix).

## P1-04 order/payment/supplier/refund state axes + events (2026-11-07)
- Migration `0004_p1_04_orders.sql`; Drizzle mirror `src/schema.mjs`
  (9 new tables); Zod `src/validation.mjs` (per-entity status enums;
  refund amount must be > 0; order insert schema strips `totalMinor`).
- Tests: `packages/commerce-core/src/orders.test.mjs`, 10 tests — drift
  check, RLS enabled + forced on 9 tenant tables (state_transitions has
  no RLS by design), 9 org_isolation policies + 56 seeded transitions
  (orders 15, intents 10, purchases 11, fulfillments 9, returns 7,
  refunds 4), full lifecycle walk (order 5997 → Razorpay intent →
  captured event → supplier purchase → fulfillment → tracking event →
  return → partial refund 1999 → partially_refunded), machine rejects
  (placed→delivered, cancelled→paid, illegal initial 'paid'), payment
  fence (amount 1 short fails, wrong currency fails, second active
  intent fails, cancel frees the slot), refund ceiling (5998 fails,
  5997 passes, +1 fails), append-only (payment/tracking event edits
  and deletes raise; order-line edit raises), RLS isolation
  (orgA/orgB/unset), Zod rejections. Root suite total: **51 pass / 0
  fail / 0 skipped** (2026-11-07 local). Scaffold check: **38 required
  files**.
- TDD catch: a test that asserts a legal transition must just run the
  UPDATE and read the status back — `assert.rejects(..., undefined)`
  inverts the meaning (it fails on success).

## P1-05 audit/inbox/outbox/event journal (2026-11-07)
- Migration `0005_p1_05_journal.sql`; Drizzle mirror `src/schema.mjs`
  (3 new tables); Zod `src/validation.mjs` (actor-type enum, inbox/
  outbox status enums, idempotency key required).
- Tests: `packages/commerce-core/src/journal.test.mjs`, 10 tests —
  drift check, RLS enabled + forced, 3 org_isolation policies + 14
  new transitions (inbox 7, outbox 7; 70 total), audit append-only +
  Drizzle read, inbox idempotency (same event twice fails; different
  provider or different org passes), inbox machine (received →
  processing → processed; failed retries), outbox claim (only due
  pending rows claimed, attempts counted, failed rows not claimed
  until reset to pending, retry counts attempts), outbox machine
  (pending → sending → sent; direct pending → sent fails; duplicate
  idempotency key fails), RLS isolation (orgA/orgB/unset), Zod
  rejections. Root suite total: **61 pass / 0 fail / 0 skipped**
  (2026-11-07 local). Scaffold check: **40 required files**.
- TDD catches: (1) when a later migration adds rows to a shared seed
  table, earlier tests asserting totals must scope to their own
  entities — the P1-04 seed test was fixed to filter its 6 entities;
  the running total (70) is now owned by the P1-05 test. (2) Counting
  seed rows by hand is error-prone — inbox/outbox are 7 each, not 6
  (initial + 2 + 2 + 2).

## P1-06 balanced money ledger + FX (2026-11-07)
- Migration `0006_p1_06_ledger.sql`; Drizzle mirror `src/schema.mjs`
  (4 new tables); Zod `src/validation.mjs` (positive rate, positive
  amounts, base <> quote refinement).
- Tests: `packages/commerce-core/src/ledger.test.mjs`, 10 tests — drift
  check, RLS enabled + forced on 3 tenant tables (fx_rates has no RLS
  by design), 3 org_isolation policies + 3 ledger functions,
  balanced journal commits (Drizzle read-back), one journal with
  several currencies each balanced separately (EUR pair pinned at
  1.08), unbalanced journal fails at COMMIT and rolls back cleanly,
  FX (pinned-rate lookup, missing pair returns NULL, same-currency
  rate fails, wrong converted amount fails, missing/extra FX fields
  fail, entry currency must equal account currency), ledger entries
  append-only, RLS isolation (orgA/orgB/unset; FX rates readable
  globally), Zod rejections. Root suite total: **71 pass / 0 fail /
  0 skipped** (2026-11-07 local). Scaffold check: **42 required
  files**.

## P1-07 owner roles + customer session boundaries (2026-11-07)
- Migration `0007_p1_07_access.sql`; Drizzle mirror `src/schema.mjs`
  (6 new tables; carts/merchant_orders customer_ref → customer_id
  UUID FK); Zod `src/validation.mjs` (6 new schemas; cart/order
  customerId is now a UUID).
- Tests: `packages/commerce-core/src/access.test.mjs`, 11 tests —
  drift check (incl. customer_id UUID on carts/orders), RLS enabled
  on 6 + forced on 5, 6 org_isolation policies + 2 functions,
  customers/addresses (one default, email unique per org), sessions
  (resolve while live, NULL once expired, resolve works without an
  org set, revocation by DELETE), has_permission (owner all, staff
  only granted, bare member none), customer link (cart/order carry
  the customer; delete anonymizes), role uniqueness, session org must
  match customer org, RLS isolation (orgA/orgB/unset), Zod
  rejections. Root suite total: **82 pass / 0 fail / 0 skipped**
  (2026-11-07 local). Scaffold check: **44 required files**.
- TDD catches: (1) FORCE ROW LEVEL SECURITY makes even the table
  owner subject to RLS — a SECURITY DEFINER resolver cannot read a
  forced table. Fix: customer_sessions carries denormalized org_id
  and is RLS-enabled but NOT forced (the app role is still fully
  RLS-enforced); the resolver reads only that one table. (2) A CHECK
  on expires_at blocks moving expiry into the past — use a BEFORE
  INSERT trigger for "must be created with a future expiry" instead.
  (3) Same class as P1-01: each failing statement needs its own
  transaction.

## P1-08 deterministic policy engine (2026-11-07)
- Migration `0008_p1_08_policy.sql`; Drizzle mirror `src/schema.mjs`
  (2 new tables); Zod `src/validation.mjs` (recursive condition
  schema); JS entry point `src/policy.mjs` (evaluatePolicy).
- Tests: `packages/commerce-core/src/policy.test.mjs`, 13 tests —
  drift check, RLS enabled + forced on both tables, 2 org_isolation
  policies + 2 engine functions, default deny + decision logged,
  amount-cap allow/deny, priority first-match (both orders),
  require_approval + JS helper agreement, condition language
  (and/or/not, in/not_in, strings, unknown field/op/wrong type
  never match), validity windows + inactive policies, decisions
  append-only, RLS isolation (orgA/orgB/unset), cross-org evaluation
  raises, Zod rejections. Root suite total: **95 pass / 0 fail /
  0 skipped** (2026-11-07 local). Scaffold check: **47 required
  files**.
- TDD catch: a cross-org evaluation cannot return a deny — the
  decision row for the other org cannot be written under RLS, so
  the function raises on an app.org_id mismatch instead of
  returning a deny that would look like a legitimate outcome.

## P1-09 budget reservation + kill switches (2026-11-07)
- Migration `0009_p1_09_budget.sql`; Drizzle mirror `src/schema.mjs`
  (3 new tables); Zod `src/validation.mjs` (3 new schemas). The
  migration also REPLACES evaluate_policy() with the kill-switch
  brake added (functions are replaceable; tables are not).
- Tests: `packages/commerce-core/src/budget.test.mjs`, 9 tests —
  drift check, RLS enabled + forced on 3 tables, 3 org_isolation
  policies + 8 budget functions + reservation machine + 73 total
  transitions + UNIQUE NULLS NOT DISTINCT budget index, reserve
  holds money (available drops, over-reserve fails, duplicate
  reference fails, inactive budget fails, no budget fails),
  consume/release/expire flows + illegal transition, kill switch
  (reserve stops, policy denies, release restores, re-release
  raises, anonymous release raises), scoped kill switch, RLS
  isolation (orgA/orgB/unset), Zod rejections. Root suite total:
  **104 pass / 0 fail / 0 skipped** (2026-11-07 local). Scaffold
  check: **49 required files**.
- TDD catches: (1) Drizzle 0.45.4 has no `.nullsNotDistinct()` —
  the uniqueness lives in SQL only, asserted via pg_indexes.
  (2) Postgres auto-names an inline UNIQUE constraint from its
  columns — match the index by definition, not a chosen name.
  (3) A CHECK pairing released_at with released_by means a release
  must name a member — release_kill_switch() raises on a NULL
  member instead of violating the CHECK.

## P1-10 provider vault refs + error mapping (2026-11-07)
- Migration `0010_p1_10_vault.sql`; Drizzle mirror `src/schema.mjs`
  (2 new tables); Zod `src/validation.mjs` (vault_ref must start
  with 'vault://').
- Tests: `packages/commerce-core/src/vault.test.mjs`, 9 tests —
  drift check, RLS forced on credentials + no RLS on the global
  error map, org_isolation + credential machine + 75 total
  transitions + 14 seed mappings, vault-ref fence (raw secret
  refused, supplier linkage enforced, one credential per
  org/provider/type/environment), revoke (revoker recorded, second
  revoke raises, reactivation illegal), expiry sweep, error mapping
  (seeded rows, unknown codes fail closed to blocked, inactive
  mapping falls through), RLS isolation (credentials per-org, map
  globally readable), Zod rejections. Root suite total: **113 pass
  / 0 fail / 0 skipped** (2026-11-07 local). Scaffold check: **51
  required files**.
- TDD catch: the app role has SELECT only on provider_error_map,
  so the test's activate/deactivate steps must use the owner pool.

## P1-11 first-party API/OpenAPI/Zod SDK (2026-11-07)
- Migration `0011_p1_11_owner_sessions.sql`; `apps/api/` (new
  workspace package: package.json, openapi.json, src/auth.mjs,
  src/schemas.mjs, src/router.mjs, src/server.mjs, src/sdk.mjs,
  src/index.mjs, README.md). The lock file was regenerated
  (`npm install`) so CI's `npm ci` picks up the new workspace.
- Tests: `apps/api/src/api.test.mjs`, 9 tests — health, OpenAPI
  contract (router <-> document agreement), auth (401s, customer
  sees active products only, owner sees drafts), full cart flow
  (price from the DB, checkout total 3998 = 2 x 1999 from the
  trigger, second checkout blocked), isolation (cross-org 404,
  same-org other-customer 403), orders + me, control round
  (policy allow, reserve 10000 -> 90000 left, insufficient
  budget, 'all' kill switch stops reserve + policy, action-scoped
  switch stops only its action), validation 400s, owner_sessions
  (RLS enabled, NOT forced by design; expired tokens resolve to
  nothing). Real HTTP on an ephemeral port + real PG. Root suite
  total: **122 pass / 0 fail / 0 skipped** (2026-11-07 local).
  Scaffold check: **62 required files**.
- TDD catches: (1) stores.brand_id and stores.default_currency
  are NOT NULL — the seed must create a brand first. (2)
  merchant_orders.checkout_id is NOT NULL — the order seed must
  build the full cart->quote->checkout chain. (3) The P1-09
  release/revoke raise conflates 'already released or does not
  exist' — the API's error mapper must check the "already" cases
  BEFORE "does not exist". (4) The session-org triggers read an
  RLS-gated table: an org-less UPDATE fails a false mismatch —
  fixed by set-and-restore of app.org_id inside the trigger
  (SECURITY DEFINER does NOT bypass RLS). (5) Cross-org reads are
  404s (RLS hides the row), same-org wrong-customer reads are
  403s — the test must assert both, not one.

## P1-12 observability/trace IDs (2026-11-07)
- Migration `0012_p1_12_trace.sql`; `packages/commerce-core/src/trace.mjs`
  (newTraceId, newSpanId, isValidTraceId, coerceTraceId,
  setTraceId, getTraceId, recordSpan); API wiring in
  `apps/api/src/router.mjs` + `apps/api/src/sdk.mjs`;
  `openapi.json` carries X-Trace-Id on every operation.
- Tests: `packages/commerce-core/src/trace.test.mjs` (6 tests —
  drift check, RLS forced + audit trace_id column, id formats +
  validation, app.trace_id round-trip, recordSpan + generated
  duration + append-only + duplicate span refused, RLS
  isolation) and 3 API tests in `apps/api/src/api.test.mjs`
  (header echo + span recorded, error spans carry their code,
  control actions write audit rows stamped with the trace).
  Real PG + real HTTP. Root suite total: **131 pass / 0 fail /
  0 skipped** (2026-11-07 local). Scaffold check: **65 required
  files**.
- TDD catch: a span recorded AFTER send() races — the client can
  read the span query before the span commits. The span is now
  recorded BEFORE the response goes out (in its own transaction,
  so it still survives the request's rollback).

## P2-01 multi-domain routing (2026-11-07)
- Migration `0013_p2_01_domains.sql`; `apps/storefront/`
  (resolve.mjs, server.mjs, index.mjs, README.md). The lock file
  was regenerated (`npm install`) so CI's `npm ci` picks up the
  new workspace.
- Tests: `apps/storefront/src/routing.test.mjs`, 7 tests —
  host normalization (case/port/trailing dot), exact verified
  domain resolves, case/port/dot are the same host, single-level
  wildcard matches while two levels and the bare base do not,
  unverified/unknown/www hosts get 404 (never a default), the
  other org's store resolves to the other org, resolveStore null
  without a host + the trigger pins org_id + a cross-org domain
  insert is refused. Real HTTP (explicit Host headers via
  node:http — fetch forbids setting Host) + real PG. Root suite
  total: **138 pass / 0 fail / 0 skipped** (2026-11-07 local).
  Scaffold check: **72 required files**.
- TDD catches: (1) a "nope.example.test" unknown-host fixture
  is NOT unknown — the wildcard legitimately matches it; the
  unknown fixture must live on a base with no wildcard.
  (2) An unverified domain under a wildcard base is NOT
  unreachable — the wildcard matches it before the exact
  unverified row is considered; the unverified fixture must live
  on a base with no wildcard. Both are test-fixture errors, not
  resolver errors — the resolver was right both times.

## P2-02 theme tokens + page/block schema (2026-11-07)
- Migration `0014_p2_02_theme.sql`; `apps/storefront/src/theme.mjs`
  (getActiveTheme, resolveTokens, DEFAULT_TOKENS).
- Tests: `packages/commerce-core/src/theme.test.mjs` (8 tests —
  drift check, RLS forced, one active theme per store, page
  slugs unique per store + bad slugs refused, pages machine +
  80 transitions total, block positions unique + cascade,
  RLS isolation, Zod rejections) and
  `apps/storefront/src/theme.test.mjs` (1 test — the active
  theme loads, spacing defaults apply, no theme means
  defaults). Real PG. Root suite total: **147 pass / 0 fail /
  0 skipped** (2026-11-07 local). Scaffold check: **77 required
  files**.
- TDD catches: (1) a failed statement aborts its Postgres
  transaction — every refused-write assertion gets a fresh
  transaction. (2) The state_transitions grand total is
  asserted in FOUR test files (journal, budget, vault, theme) —
  a new machine row must update all four, not just the newest
  test. (3) Zod 4's error message is the JSON dump of the
  issues — regex assertions should match the issue `path` or
  `code` (e.g. /invalid_value/), not a guessed human message.

## P2-03 home/category/search/PDP rendering (2026-11-07)
- `apps/storefront/src/catalog.mjs` (published-page, active-
  product, product-by-slug and search reads, all RLS-confined),
  `src/render.mjs` (shell, blocks, product cards, PDP, search,
  404s; escapeHtml on every value), `src/server.mjs` (the real
  dispatcher — the P2-01 JSON stub is gone).
- Tests: `apps/storefront/src/render.test.mjs`, 5 tests — home
  renders the published page's blocks and only active products,
  published/draft/missing pages, PDP with description + variants,
  search hits/misses/empty query, hostile content is escaped.
  The P2-01 routing tests were updated to the HTML responses.
  Real PG + real HTTP. Root suite total: **152 pass / 0 fail /
  0 skipped** (2026-11-07 local). Scaffold check: **79 required
  files**.
- TDD catch: the formatter was right and the test was wrong —
  price_minor 1999 is ₹19.99, not ₹1,999.00. Minor units mean
  what they say; the test's expectation was the error.
- Known gap: category pages need the categories table (deferred
  from P1-02) — tracked for a later item, not silently skipped.

## P2-04 navigation/filters/search/pagination (2026-11-07)
- `listProducts` in `apps/storefront/src/catalog.mjs` (one
  listing for /shop and /search — q, min/max price on the
  lowest active-variant price, sort newest/price_asc/
  price_desc/name_asc, page clamped into [1, totalPages],
  12 per page server-side) + `renderListing` in `src/render.mjs`
  (filter form + pager links that keep the query) + the nav
  (published pages only) in the shell.
- Tests: `apps/storefront/src/listing.test.mjs`, 6 tests — nav
  links and the draft exclusion, /shop pagination (12 + 3 over
  2 pages), out-of-range page clamping, price filters, sort
  order + bad-input fallbacks, search pagination with the query
  kept in the pager. Real PG + real HTTP. Root suite total:
  **158 pass / 0 fail / 0 skipped** (2026-11-07 local).
  Scaffold check: **80 required files**.
- TDD catches: (1) run the suite only through `npm test` —
  invoking `node --test` on several files by hand runs them in
  PARALLEL processes that all reset the same disposable DB
  (the pg_type_typname_nsp_index noise was that, not a real
  failure). (2) An order assertion must compare two items that
  are BOTH on the page — indexOf returns -1 for an item on
  another page, and -1 sorts before everything. (3) An empty
  search is not a listing of everything — it says so honestly.

## P2-05 cart UI/API (2026-11-07)
- `apps/storefront/src/cart.mjs` (guest cart by cookie token —
  SHA-256 hash stored, raw token in a HttpOnly SameSite=Lax
  cookie; store-scoped lookups; add merges quantities; prices
  always from the DB; checkout initiation mirrors the API and
  is idempotent) + the cart page and the PDP add form in
  `src/render.mjs` + POST routes in `src/server.mjs`.
- Tests: `apps/storefront/src/cart.test.mjs`, 5 tests — empty
  cart + PDP form, add/merge/totals, update/remove/bad adds,
  cross-store cookie isolation, checkout initiation (session
  row + trigger total + idempotent redirect). Real PG + real
  HTTP with a hand-rolled cookie jar. Root suite total:
  **163 pass / 0 fail / 0 skipped** (2026-11-07 local).
  Scaffold check: **82 required files**.
- TDD catch: cart_items has NO line_total_minor column (only
  checkout_lines does) — the cart total is
  SUM(unit_price_minor * quantity) in the query. The P1-03
  summary's "line_total_minor GENERATED" line was about
  checkout_lines; read the migration, not the summary.
- Known gap: no CSRF token on the cart forms in v1 (SameSite=Lax
  is the mitigation); a token arrives with the account/hardening
  work. The /checkout/:id page is P2-06 — the seam is the
  redirect, tested here.

## P2-06 guest checkout UX (2026-11-07)
- Migration `0015_p2_06_checkout.sql` (the order_number_seq
  sequence) + `apps/storefront/src/checkout.mjs` (checkout
  detail, form validation, placeOrder, order confirmation) +
  the checkout/expired/confirmation pages in `src/render.mjs`.
- Tests: `apps/storefront/src/checkout.test.mjs`, 5 tests —
  the full guest flow (DB-verified: order placed, trigger
  total, lines, customer, address, cart converted, one audit
  row, zero payment intents), validation refusals + idempotent
  placement, 404s + the cart-cookie gate on orders, expired
  checkout pruning on re-initiation, expired quotes refusing
  the placement. Real PG + real HTTP. Root suite total:
  **168 pass / 0 fail / 0 skipped** (2026-11-07 local).
  Scaffold check: **85 required files**.
- TDD catches: (1) a standalone sequence survives the test
  DB reset (DROP TABLE does not drop it) — setupTestDb now
  drops order_number_seq explicitly, and the test asserts the
  ORD-###### format, not an exact number. (2) A CHECK blocks
  moving expires_at/valid_until into the past, and the
  price_quotes immutability trigger blocks UPDATEs outright —
  expired states are seeded by INSERT (or by moving created_at
  too), never by UPDATE. (3) checkout_sessions and carts carry
  NO state machine — the cart converts by plain UPDATE and the
  session keeps 'created' until P3 moves it.

## P2-07 customer account/order/tracking/returns UI (2026-11-07)
- `apps/storefront/src/account.mjs` (session resolve/issue/
  keep-or-reissue, account detail, account order with tracking
  + returns, address add/default, return requests) + the
  account pages in `src/render.mjs` + /account routes in
  `src/server.mjs`. Placing an order now also issues the
  customer session cookie (checkout.mjs returns the customer).
- Tests: `apps/storefront/src/account.test.mjs`, 5 tests —
  session issuance at placement + the account overview,
  the tracking timeline (seeded fulfillment walked through
  the machine), one open return per order, address add +
  default move + sign-out, another customer's order is a 404.
  Real PG + real HTTP. Root suite total: **173 pass / 0 fail /
  0 skipped** (2026-11-07 local). Scaffold check: **87 required
  files**.
- TDD catch: the state machine guards INSERTs too — a
  fulfillment must be inserted 'pending' and walked
  pending -> packed -> shipped; inserting 'shipped' directly
  raises "illegal initial status".
- Known gap: sign-in by email link (a customer on another
  device cannot reach their account yet) arrives with the
  email-provider work; sessions issued per placement are not
  yet swept (they expire in 30 days).
## P2-08 legal/FAQ/contact/returns/privacy screens (2026-11-07)
- `apps/storefront/src/legal.mjs` (STANDARD_PAGES + getLegalPages +
  validateContactForm + submitContact into inbox_messages as
  provider `contact-form`) + the footer in `src/render.mjs` (every
  page's shell now carries the published standard pages) + GET/POST
  `/contact` in `src/server.mjs`. No migration: the pages table
  (P2-02) and the inbox (P1-05) already carry everything.
- Tests: `apps/storefront/src/legal.test.mjs`, 4 tests — the
  footer links only published standard pages (a draft `returns`
  page links nowhere), a published privacy page renders and a
  draft one is a 404, a valid contact form stores exactly one
  inbox row and thanks the guest, an invalid form is rejected
  and stores nothing. Real PG + real HTTP. Root suite total:
  **177 pass / 0 fail / 0 skipped** (2026-11-07 local).
  Scaffold check: **89 required files**.
- TDD catch: inbox_messages is RLS FORCED — an org-less owner
  query sees nothing, so the test reads the inbox through the
  app role with the org set (asOrg). The missing row was the
  test's read path, not the insert.
- Known gaps: no legal text is invented — the pages stay empty
  until the owner writes them (the P2-09 wizard will offer
  drafts from templates for the owner to approve); no email is
  sent for a contact message in v1; no rate limit on the form
  (a bot could spam the inbox — P8 hardening).
## P2-09 owner store registry/wizard/preview (2026-11-07)
- API (`apps/api/src/router.mjs` + `schemas.mjs` + `sdk.mjs` +
  `openapi.json`, 15 paths now): the registry (`GET /v1/stores`),
  the wizard (`POST /v1/stores`), the detail
  (`GET /v1/stores/:storeId`) and domain add
  (`POST /v1/stores/:storeId/domains`). The wizard is one
  transaction: brand (new, slugified, or an existing brand_id),
  store (draft), primary domain (hostname normalized the same
  way the storefront resolver does; unverified — verification
  is DNS-based, later), a default theme (empty tokens, the
  storefront applies its defaults), a draft home page (hero)
  and the four legal pages as template drafts labelled
  "Template — replace this ... before publishing". Drafts are
  never visible to guests. Conflicts are stable codes:
  store_slug_taken, brand_slug_taken, hostname_taken.
- Storefront (`apps/storefront/src/server.mjs`): `/preview/:storeId`
  resolves the owner session from the `owner_token` cookie and
  renders the store under a banner, with no domain needed.
  Preview is read-only: cart/checkout/orders/account and every
  POST return 404, and the contact form is disabled there.
- Tests: 4 API (`apps/api/src/api.test.mjs`) — wizard creates
  everything in one call (hostname normalization asserted),
  duplicate slugs / bad brand input / unknown brand rejected,
  registry lists only the caller's org with cross-org detail a
  404 and customers forbidden, domain add moves the primary and
  duplicates are 409s. 4 storefront
  (`apps/storefront/src/preview.test.mjs`) — preview renders
  with a banner and no domain row, no session / wrong org /
  missing store are 404s, the product page renders, and
  transactional paths are 404s. Real PG + real HTTP. Root suite
  total: **185 pass / 0 fail / 0 skipped** (2026-11-07 local).
  Scaffold check: **90 required files**.
- TDD catch: the seeded API store holds THREE products (2 active
  + 1 draft), not two — the "customers see the 2 active
  products" test counts active only; the registry counts all.
- Known gaps: no storefront admin UI yet (the wizard is API-only
  — a UI would call these same endpoints); domain verification
  is DNS-based and not built; preview shows published content
  only (draft products/pages are not previewable yet); the
  wizard's template legal text is a placeholder the owner must
  replace before publishing.



## P2-10 CDN/redirects/canonical/sitemaps/schema/CWV/a11y (2026-11-07)
- Migration 0016 (`packages/commerce-core/migrations/0016_p2_10_redirects.sql`):
  `redirects` — org_id, store_id, source_path, target_path,
  status_code 301/302 (default 301), UNIQUE (store_id,
  source_path), CHECK both paths start with "/" and differ.
  RLS ENABLED + FORCED with the org_isolation policy; grants to
  commerce_app. Drizzle mirror in `schema.mjs` + Zod
  `redirectInsertSchema` in `validation.mjs`; drift-checked in
  the storefront seo tests (columns + forced RLS + policy).
- API (`apps/api/src/router.mjs` + `schemas.mjs` + `sdk.mjs` +
  `openapi.json`, 16 paths now): `GET /v1/stores/:storeId/redirects`
  and `POST /v1/stores/:storeId/redirects` (owner only; a
  same-path redirect is a validation_error 400; a duplicate
  source is redirect_exists 409; cross-org is a 404; customers
  are 403). The route needs its own PARAM_NAMES entry — a
  missing one silently leaves params.storeId undefined (caught
  by the test, fixed the same hour).
- Storefront (`apps/storefront/src/seo.mjs` + `server.mjs` +
  `render.mjs`): canonical from the primary verified domain
  (getCanonicalHost falls back to the request host, port
  stripped); the search renderer delegates to renderListing,
  so the canonical/robots/legal/preview context must be passed
  through that delegation (caught by the test, fixed the same
  hour). Trailing-slash and uppercase GETs 301 to the clean
  path; POSTs are never rewritten. /robots.txt and /sitemap.xml
  are served per store. Public GETs of public pages are
  `public, max-age=60` + `Vary: Host`; transactional, preview
  and error responses are `private, no-store`.
- Tests: 1 API (`apps/api/src/api.test.mjs`) — create, list,
  duplicate 409, same-path 400, cross-org 404, customer 403.
  9 storefront (`apps/storefront/src/seo.test.mjs`) — drift
  check; home canonical + skip link + main landmark + WebSite
  JSON-LD + public cache; product JSON-LD price "29.99" INR
  InStock; normalization 301s; owner 301/302 redirects with
  POSTs untouched; robots.txt; sitemap.xml; search noindex +
  bare canonical; cart noindex + no-store; preview noindex
  with the live canonical. Real PG + real HTTP. Root suite
  total: **195 pass / 0 fail / 0 skipped** (2026-11-07 local).
  Scaffold check: **93 required files**.
- TDD catches: (1) the search→listing delegation dropped the
  SEO context; (2) a missing PARAM_NAMES entry for the new
  route; (3) a sloppy backslash-stripping fix corrupted
  render.mjs escapes — the file was restored byte-exact from
  the pushed P2-09 commit via the GitHub contents API and the
  P2-10 patches re-applied carefully.
- Known gaps: no real CDN is provisioned (external step); no
  Core Web Vitals numbers yet (needs real traffic + a browser
  measurement); no CSRF token on cart forms (SameSite=Lax
  mitigation, carried from P2-05); category pages still wait on
  the categories table; redirects are API-managed only (no
  admin UI yet).


## P2-11 site revision publish/rollback + flags (2026-11-07)
- Migration 0017 (`packages/commerce-core/migrations/0017_p2_11_revisions.sql`):
  `site_revisions` — org_id, store_id, revision_number (per-store,
  >= 1), status (draft/published/superseded/archived), snapshot
  JSONB (must be an object), note (<= 500 chars), created_by
  (organization_members FK, SET NULL), published_at. UNIQUE
  (store_id, revision_number); partial unique index for exactly
  one published revision per store. `store_flags` — org_id,
  store_id, key (lowercase slug), enabled, UNIQUE (store_id,
  key). Both RLS ENABLED + FORCED with the org_isolation policy.
  The revision machine adds 4 rows to state_transitions
  (NULL->draft, draft->published, published->superseded,
  draft->archived) — grand total 84, asserted in the four core
  test files (journal, budget, vault, theme). Drizzle mirror in
  `schema.mjs` + Zod `siteRevisionSnapshotSchema` /
  `siteRevisionInsertSchema` / `storeFlagInsertSchema` in
  `validation.mjs`; drift-checked in the storefront revisions
  tests (columns + forced RLS + the 4 machine rows + total 84).
- API (`apps/api/src/revisions.mjs` + `router.mjs` + `schemas.mjs`
  + `sdk.mjs` + `openapi.json`, 22 paths now): revisions list /
  create / detail / publish / rollback, flags list / upsert.
  Wrong-state operations are 409s with stable codes
  (revision_not_draft, revision_not_rollbackable); cross-org is
  a 404; customers are 403. Every revision write is audited
  (revision_created / revision_published / revision_rollback)
  and every flag write (flag_set). The flag upsert is POST, not
  PUT — this API reads JSON bodies for POST only, and all writes
  here are POST by convention.
- Storefront (`apps/storefront/src/server.mjs` + `render.mjs`):
  the dispatcher loads the store's flags into context; the
  contact page honours `contact-form` (off shows "The contact
  form is currently unavailable" and the POST is a 404). The
  storefront reads the live tables, so a published revision is
  visible immediately with no storefront change.
- Tests: 2 API (`apps/api/src/api.test.mjs`) — snapshot content
  (page title + block body + theme), publish restores a changed
  live title, second publish supersedes the first, publishing a
  published revision is a 409, rollback creates revision 3 from
  revision 1 and restores the title, rolling back to a draft is
  a 409, cross-org 404, customer 403; flags upsert/list/bad key
  400/cross-org 404/customer 403. 3 storefront
  (`apps/storefront/src/revisions.test.mjs`) — drift + machine
  + total 84; publish restores the snapshot on the live
  storefront (the /p/about title flips v2 -> v1); the
  contact-form flag hides the form, 404s the POST, and restores
  on re-enable. Real PG + real HTTP. Root suite total: **200
  pass / 0 fail / 0 skipped** (2026-11-07 local). Scaffold
  check: **96 required files**.
- TDD catches: (1) rollbackRevision captured the CURRENT live
  content instead of the target's snapshot — a rollback that
  restored nothing; fixed by passing the target snapshot into
  createRevision. (2) The flag key is kebab ("contact-form"):
  the server looked up the underscore key, which can never
  match a stored row, and the storefront test used the
  underscore key the CHECK constraint rightly refuses.
- Known gaps: no admin UI for revisions/flags yet (API-only);
  no scheduled publication (publish is immediate); no diff view
  between revisions (the snapshot is returned in full); no
  per-flag storefront behaviour beyond contact-form yet.

## Provider proofs
None yet. Template per proof: provider, capability, mode (sandbox/live),
timestamp, redacted reference, result.

## P2-12 — unique store-from-template E2E (2026-11-07 ~17:45 IST)

- `apps/storefront/src/e2e.test.mjs` (1 test): two stores, full journey
  + isolation, real PG + real HTTP on both servers. Verifies the wizard
  (5 draft pages, 1 unverified primary domain), unverified-host 404,
  domain verification, product seed, page publish via the new API,
  revision 1 publish, live home (template heading + subheading +
  canonical), /p/terms + /p/privacy 200, /shop + PDP + Product JSON-LD +
  sitemap + robots, guest cart/checkout/order/account, 301 redirect,
  contact-form flag off/on, and cross-store isolation (products, carts,
  orders, sitemaps, revisions).
- `apps/api/src/api.test.mjs` (+1 test): page publish/unpublish —
  draft→published→draft, wrong-state 409s, cross-org 404, customer 403.
- `apps/storefront/src/theme.test.mjs` (+3 assertions): empty-tokens
  theme resolves to defaults, partial theme keeps its values, non-hex
  color still refused.
- First-run failures were real bugs, fixed in the item (see
  IMPLEMENTATION_STATUS 2026-11-07 ~17:45 IST): empty-tokens theme
  crash, snapshot schema refusing empty tokens, missing page-publish
  API. Full suite after the fixes: 202/202 green; scaffold 97 files.

## P3-01 — PSP interface + test-mode adapter (2026-11-07 ~13:20 IST)

- `packages/psp/src/psp.test.mjs` (3 tests): the test provider passes
  the full 15-check conformance suite on real PG — interface shape,
  session amount/currency from the order total, second session refused
  while one is active, capture-before-authorize refused with
  `payment_not_authorized`, authorized is NOT paid (capturedAmountMinor
  0), capture authorized → captured exactly once (one 'captured' event),
  capture idempotent, new session allowed after capture, partial +
  remainder refunds then over-refund refused with
  `refund_exceeds_total`, refund query + bad-amount/reason refused,
  webhook valid verifies while forged body / wrong secret / stale
  timestamp / missing event id / garbage signature do not, settlements
  `[]`, machine rows (authorized → cancelled/captured/failed;
  payment_intents 14 transitions), failed payment never becomes paid.
  Plus pure unit checks (paid rule, schemas accept provider 'test' +
  statuses authorized/captured, unknown provider refused) and the
  no-secret guard.
- `packages/commerce-core/migrations/0018_p3_01_payment_states.sql`:
  4 machine rows, provider CHECK + 'test', status CHECK +
  authorized/captured, one-active index now includes 'authorized'.
  Grand total 84 → 88, asserted in budget/journal/theme/vault/
  revisions test files; per-entity payment_intents 10 → 14 in
  orders.test.mjs.
- First-run failures were real bugs, fixed in the item (see
  IMPLEMENTATION_STATUS 2026-11-07 ~13:20 IST): refund born
  'succeeded' refused by the machine (now pending → succeeded), a
  fifth total-asserting test file (revisions.test.mjs) the summary had
  missed, and an assert.throws regex that matched the message instead
  of the error code. Full suite after the fixes: 206/206 green;
  scaffold 104 files.

## P3-02 — Authoritative server-side pricing (2026-11-07 ~13:45 IST)

- `packages/commerce-core/src/pricing.test.mjs` (7 tests): pure rate
  math (18% of 6496 = 1169; 11800 incl. 18% holds 1800 tax); happy
  path (5997 subtotal + 499 freight + 1169 GST = 7665, 15-min expiry,
  hash verifies); free shipping above the threshold + inclusive tax
  stays inside the subtotal (tax 915, total 5997); no shipping rule
  = `market_not_shippable`, no tax rule = 0 tax with tax_rule_id
  NULL; tampered line price refused with `checkout_price_mismatch`
  (the spoof fence); expired line quote refused with
  `checkout_stale`; unknown checkout `checkout_not_found`;
  verifyQuote catches a tampered stored total, a changed line
  quantity, and expiry (each with its reason).
- `apps/api/src/api.test.mjs` (1 test): pricing rules — create/list/
  delete for shipping + tax rules, duplicate 409 `rule_exists`,
  currency mismatch 400, lowercase country 400, cross-org 404,
  customer 403, delete-missing 404.
- `apps/storefront/src/checkout.test.mjs`: the live place flow now
  prices (IN rule 499 + 18% GST): order total 2948, freight 499,
  tax 450, price_quote_id attached; a well-formed US placement is
  refused 400 (no shipping rule) with no order created.
- `apps/storefront/src/e2e.test.mjs`: each store seeds a 0-rate IN
  shipping rule through the owner API before the guest journey, so
  the E2E proves the rule route end to end.
- `packages/commerce-core/migrations/0019_p3_02_pricing.sql`:
  shipping_rules + tax_rules + checkout_price_quotes (RLS FORCED),
  merchant_orders gains freight/tax/discount/price_quote_id,
  sync_order_total now adds the priced components (plus a second
  trigger for component updates). orders.test.mjs EXPECTED_COLUMNS
  updated for the 4 new order columns.

## P3-03 — Signed webhook inbox + dedup (2026-11-07 ~14:00 IST)

- `apps/api/src/webhooks.test.mjs` (14 tests, real HTTP + real PG):
  authorized applies processing → authorized and is recorded (event
  row applied=true, payload carries the body); duplicate delivery is
  200 duplicate and writes nothing new; forged signature / stale
  timestamp / missing event id / header-body event id mismatch are
  all 401 with no event row; captured after authorized moves the
  intent to captured; an illegal transition (captured from
  processing) is recorded with applied=false and the reason, intent
  unmoved; an amount mismatch is recorded, not applied; unknown
  intent ref and unknown provider are 404; a refunded event is
  recorded but does not move the intent; invalid JSON with a valid
  signature is 400; a missing webhook secret is 500.
- `packages/commerce-core/migrations/0020_p3_03_webhook_inbox.sql`:
  payment_events gains applied (default true) + apply_error;
  payment_intent_refs (RLS enabled, NOT forced) + the
  maintain_payment_intent_ref trigger (INSERT or UPDATE OF
  provider_intent_id; skips NULL refs; retires a superseded ref) +
  the resolve_payment_intent_by_ref SECURITY DEFINER resolver.
  orders.test.mjs EXPECTED_COLUMNS updated for the two new
  payment_events columns (they land at the end — ALTER TABLE ADD
  COLUMN appends).

## P3-05 — Capture verification + order creation/outbox (2026-11-07)

- `packages/commerce-core/src/order-capture.test.mjs` (6 tests,
  real PG): a captured payment confirms the order (placed ->
  paid) and enqueues exactly one `order.paid` outbox message
  (destination `supplier-fulfillment`) plus one `order_paid`
  audit row; confirming an already-paid order is idempotent (no
  second outbox, no second audit row); an authorized-only payment
  is refused (`payment_not_captured`) and the order stays placed;
  a captured amount one minor unit above the order total is
  refused (`amount_mismatch`); a payment session cannot start for
  a paid or cancelled order (`order_not_payable`); an expired
  priced quote refuses confirmation (`quote_mismatch`).
- `apps/api/src/webhooks.test.mjs` (14 tests, real HTTP + real
  PG): the captured-webhook test now proves the webhook path end
  to end — the seed prices the checkout for real (shipping +
  tax rules, quote hash verifiable), the captured event moves
  the intent to captured AND confirms the order (paid) with one
  `order.paid` outbox row, while the receipt stays
  `{ received: true, applied: true, duplicate: false, reason: null }`.
  Root suite total: **338 pass / 0 fail** (2026-11-07 local).
  Scaffold check: **157 required files**.

## P3-06 — Failed/expired/authorized-only/mismatched payment recovery (2026-11-07)

- `packages/commerce-core/src/payment-recovery.test.mjs` (6 tests,
  real PG): the finder lists one failed, one authorized-only, one
  captured-unconfirmed, one mismatched (delta +1) and one stale
  quote (reason expired) across five seeded orders; capture
  recovery confirms an authorized-only payment (order paid, one
  outbox row) and the outbox is empty before it — nothing is
  purchased while merely authorized; release cancels the hold
  and a new payment session starts; a simulated capture failure
  (authorized -> failed) leaves the order placed and retryable;
  a stale quote cancels the order while a fresh quote refuses
  (`recovery_not_applicable`) and the order stays placed; a
  mismatched capture refuses capture / confirm / release with
  `needs_manual_review` and the order stays placed with an
  empty outbox.
- `apps/storefront/src/payment-recovery-admin.test.mjs` (2 tests,
  real HTTP + real PG): GET /admin/payments lists the
  authorized-only payment (order number, Capture + confirm and
  Release hold buttons); POST /admin/payments/recover with
  action release returns the "Hold released" note and the intent
  is cancelled in the database.
  Root suite total: **346 pass / 0 fail** (2026-11-07 local).
  Scaffold check: **160 required files**.

## P3-07 — Full/partial refund and chargeback model (2026-11-07)

- `packages/commerce-core/src/refunds.test.mjs` (7 tests, real
  PG): migration 0034 creates chargebacks with the expected
  columns and RLS forced, and the state total is 157 (151 + 6:
  4 chargeback edges + 2 order partial-refund edges); a full
  refund walks the order to refunded, posts a balanced ledger
  reversal (debit refunds / credit cash, full total) and
  enqueues one `order.refunded` outbox message; a partial refund
  on a paid order walks to partially_refunded (the new edge) and
  a second one completes it to refunded; an over-refund is
  refused (`refund_exceeds_total`) and a placed order cannot be
  refunded (`order_not_refundable`); an opened chargeback takes
  the money in the ledger (debit refunds 2000 + debit
  chargeback-fees 1500 + credit cash 3500) but never moves the
  order, and won returns it (credit cash 3500, order still
  paid); a lost chargeback walks the order like a refund, a
  duplicate provider id is refused (`chargeback_duplicate`), and
  resolving a closed chargeback is refused; a chargeback above
  what is left is refused (`chargeback_exceeds_total`).
- `apps/api/src/webhooks.test.mjs` (+1 test, real HTTP + real
  PG): a signed chargeback.opened webhook (amount 2000, fee
  1500) opens the dispute, reverses the ledger (cash credit
  3500) and leaves the order paid; a redelivery with the same
  provider chargeback id but a new event id is recorded with
  applied=false and reason "already recorded" (the UNIQUE index
  is the second fence; the SAVEPOINT keeps the transaction alive
  for the event row).
- `apps/storefront/src/refunds-admin.test.mjs` (3 tests, real
  HTTP + real PG): GET /admin/refunds lists the opened
  chargeback (order number, reason, Won button); POST
  /admin/refunds/issue refunds USD 20.00 and the order walks to
  partially_refunded; POST /admin/chargebacks/:id/resolve with
  outcome won returns the money and the chargeback is won.
  Root suite total: **357 pass / 0 fail** (2026-11-07 local).
  Scaffold check: **163 required files**.

## P3-08 — Settlement import and reconciliation (2026-11-07)

- `packages/commerce-core/src/settlements.test.mjs` (5 tests,
  real PG): migration 0035 creates settlement_batches +
  settlement_lines with the expected columns and RLS forced,
  and the state total is 160 (157 + 3); importing the simulated
  batch reconciles clean (matched, all five deltas zero, the one
  capture line matched, our captured total equals the order
  total); a tampered batch is a variance with the right deltas
  (totals-only tamper: captured_delta +1, payout_delta +1;
  line tamper: the capture line is 'unmatched'), and a batch
  whose payout arithmetic fails is refused
  (`invalid_settlement_batch`); re-importing the same batch is
  idempotent (one row, duplicate flag, still matched); a late
  refund turns a matched batch into a variance on re-reconcile
  (refunded_delta -2000, payout_delta +2000), resolving it
  without a note is refused, resolving it with a note locks it
  (re-reconcile refused with `settlement_resolved`).
- `apps/storefront/src/settlements-admin.test.mjs` (3 tests,
  real HTTP + real PG): GET /admin/settlements shows the page
  and both forms; POST /admin/settlements/generate imports a
  test settlement that reconciles clean (matched); POST
  /admin/settlements/import with a tampered batch ($50.47
  captured against $49.47 of our records) is a variance, and
  resolving it with a note over HTTP returns the money to the
  resolved state.
  Root suite total: **365 pass / 0 fail** (2026-11-07 local).
  Scaffold check: **166 required files**.

## Supplier adapter framework + capability matrix (2026-11-07)

- `packages/supplier/src/adapter.test.mjs` (4 tests, no DB):
  the test adapter passes the full conformance suite (25
  checks); the gate refuses unverified methods and passes
  verified ones (27 checks with the gate); a known provider
  without an adapter is refused (`supplier_adapter_not_built`),
  an unknown code is refused (`unknown_supplier_provider`);
  createOrder without an idempotency key is refused.
- `packages/commerce-core/src/supplier-capabilities.test.mjs`
  (4 tests, real PG): migration 0036 creates
  supplier_capabilities with the expected columns and RLS
  forced, and the state total is 171 (160 + 11); registering a
  supplier seeds all thirteen capabilities as unverified, and
  registering with an unknown adapter code is refused; the
  machine walks unverified -> verified_sandbox ->
  verified_live (with proof + verified_by recorded) and refuses
  a jump straight to live; the gate refuses an unverified
  capability, honours a US/USD scope (GB refused), and lets a
  gated adapter through (health passes, createOrder for US
  creates, createOrder for GB is refused).
- `apps/storefront/src/suppliers-admin.test.mjs` (2 tests, real
  HTTP + real PG): POST /admin/suppliers/register creates the
  supplier with thirteen unverified capabilities; POST
  /admin/suppliers/:id/verify-test runs the conformance suite
  (25 checks) and marks all thirteen verified_sandbox; walking
  search to verified_live by hand works over HTTP.
- Runner correction: the root test script now runs only
  `**/*.test.mjs` + `tests/*.test.js`. node --test's default
  `test-*` glob had been counting the three `test-provider.mjs`
  files (psp, ai, supplier) as passing files, so the old totals
  included phantoms (365 included 2). The count is now real
  tests only.
  Root suite total: **373 pass / 0 fail** (2026-11-07 local).
  Scaffold check: **173 required files**.

## P5 analytics foundation (2026-11-07)

- `packages/commerce-core/src/analytics.test.mjs` (7 tests, real
  PG): migration 0037 creates analytics_facts + order_margins +
  metric_definitions with the expected columns and RLS forced,
  and the state total stays 171 (no machine rows); the taxonomy
  refuses an unknown type and a consent-gated page_view, and
  ingestion records an on_time event, reports a re-delivery as a
  duplicate (stored once), and flags a 48h-old event as late; a
  complete margin computes 1998 (revenue 4947 less cost 2000,
  freight 499, tax 450, PSP fees 0); a missing supplier offer
  makes the margin NULL and the row partial; a $20 refund is
  reflected (margin -2) and the dashboard aggregates it
  (revenue 2947, orders 1, AOV 2947, margin -2); an empty window
  returns zero rates with no division error; the registry lists
  the nine canonical definitions.
- `apps/storefront/src/analytics-admin.test.mjs` (2 tests, real
  HTTP + real PG): GET /admin/analytics renders Revenue USD
  49.47, Orders paid 1 and Realized margin USD 19.98; GET
  /admin/analytics/orders/:id shows the margin with every input
  and "Every input comes from a real record".
  Root suite total: **382 pass / 0 fail** (2026-11-07 local).
  Scaffold check: **176 required files**.

## Phase 4 v1 — AI Business Manager (2026-11-07)

- `packages/commerce-core/src/ai-manager.test.mjs` (8 tests,
  real PG): migration 0038 creates eight tables with the
  expected columns and RLS forced, and the state total is 204
  (171 + 33); agents are the 20 departments and the policy sets
  the authority mode and the limits (unknown department/mode
  and invalid price bounds refused); the opportunity machine
  walks new -> researching -> approved -> planned -> executing
  -> done and refuses a jump; in supervised mode a money step
  fails with approval_required and creates a pending approval,
  the owner's yes lets the plan run, and the re-run replays the
  succeeded alert step (exactly one alert across both runs)
  while the supplier order is created through the gate; in
  bounded mode a launch over the daily cap fails and one within
  it succeeds as a paused campaign, and observe-only refuses
  everything; a financial snapshot computes revenue 4947 and
  orders 1 from real records; the command center counts 2
  agents, 1 opportunity, 1 approval, 1 open alert (1 critical)
  and no snapshot yet; alerts walk open -> acknowledged ->
  resolved.
- `apps/storefront/src/ai-manager-admin.test.mjs` (2 tests, real
  HTTP + real PG): GET /admin/ai shows the command center with
  the opportunity, the pending approval and the alert; POST
  /admin/ai/policies saves bounded_autonomy (303) and the page
  shows "Policy saved", and POST
  /admin/ai/approvals/:id/decide approves it (303) so the
  command center no longer lists it.
- Debugging notes (kept, so the next round does not repeat
  them): `createSupplierAdapter` is async (dynamic import) —
  calling it without await makes `assertAdapterShape` fail with
  `invalid_supplier_adapter`; `getActivePolicy` must alias the
  snake_case columns to camelCase (pg returns them as-is);
  `ai_approvals` has no `updated_at` column, so `walkMachine`
  takes a flag for it; `ad_campaigns.platform` only allows
  meta/google/other, so the launch_ad handler defaults to
  "other"; the admin form body is a URLSearchParams — read it
  with `form.get(...)`, never `form.xxx` (a plain-object form
  in a direct handleAdmin call hides this); the admin redirect
  shape is `{ status: 303, redirect }`, not a `redirect303`
  helper.
  Root suite total: **392 pass / 0 fail** (2026-11-07 local).
  Scaffold check: **179 required files**.

## Phase 5 — P8 hardening + staging deploy (2026-11-07)

- `apps/storefront/src/csrf.test.mjs` (3 tests): the token is
  deterministic per session and verifies (64 hex chars); a token
  from another session, a tampered token, a wrong secret, an empty
  token and null all fail; a missing session token or secret
  throws at creation (fail closed).
- `apps/storefront/src/admin.test.mjs` (+2 tests): GET /health
  returns 200 `{"ok":true}` with a live database and no host or
  session; a POST without the token and one with a wrong token are
  both 403 and write no `theme_updated` audit row.
- `tests/migrate.test.mjs` (1 test): the runner applies all 38
  migrations to a scratch database, records them in
  schema_migrations, and a second run applies 0.
- `tests/entrypoint.test.mjs` (1 test): both entry points spawn
  for real against the test database — storefront /health 200,
  api /health 200. (Regression for the deploy bug where the
  storefront entry compared checkDb's object to the string "ok"
  and exited at every startup.)
- The 14 admin-POST test files inject the CSRF token in their
  request helper; the full suite (including size-charts and
  translations, which were first missed and failed 500 for an
  unset CSRF_SECRET) passes with the token enforced.
- Staging evidence (live, 7 Nov ~16:05 IST): storefront
  /health 200, /admin without a session 404, api /health 200
  `{"status":"ok","db":"ok"}`; load smoke 100 requests / 10
  concurrent / 0 failures, p50 1453 ms, p95 3754 ms; rollback
  drill: traffic 00003 -> 00002 (root still answered), then back
  to 00003, smoke green again.
- Debugging notes (kept): the migrate job needs
  `--set-cloudsql-instances`; `/healthz` is intercepted by Cloud
  Run's frontend (its own 404, no x-trace-id — proven on both
  services), so the health endpoint is `/health`; a literal
  `<redacted>` in a test file means the `${ownerToken}` template
  was redacted while writing — repair via chr(36) concatenation
  and boolean-verify with `line.includes('redacted')`.
  Root suite total: **399 pass / 0 fail** (2026-11-07 local).
  Scaffold check: **191 required files**.

## P5-03/07/08/09/12 — funnel + reports (2026-11-07)

- `apps/storefront/src/funnel.test.mjs` (3 tests): the real guest
  flow over HTTP (add -> checkout -> place -> pay through the test
  provider) records exactly `cart_created, cart_item_added,
  checkout_started, order_placed, order_paid` with matching
  cart/order ids; the funnel reads 1/1/1/1 with conversions 1.0
  and product_view unknown; the reconciliation matches 4/4.
  Deleting one fact makes the reconciliation flag that step with
  the record id. Recording `product_view` is still refused
  (consent-gated).
- `packages/commerce-core/src/reports.test.mjs` (5 tests): the
  product report (2 units, 3998 revenue, 1998 contribution,
  shipped fulfillment counted); a variant with no primary offer
  has a null contribution with the reason; the finance report
  (captured 4947, matched settlement, realized margin 1998, and
  -2 after a $20 refund); cohorts (1 customer, 1 repeat, rate 1,
  2 orders) + campaigns (CTR 0.02, ROAS 6, SEO no_source); data
  quality clean (0 breaches, no alert) then 1 breach on a tampered
  settlement batch, exactly one high-severity alert, deduped on
  the second firing.
- `apps/storefront/src/analytics-admin.test.mjs` (+2 tests): all
  five report pages render 200 with real numbers (the funnel page
  shows the reconciliation mismatch for the raw-SQL seeded order,
  honestly — its cart/checkout/place events were never recorded);
  POST /admin/analytics/quality/run returns the notice. The file's
  request helper needed the CSRF patch the other admin test files
  got in Phase 5 (token + secret passed explicitly).
  Root suite total: **409 pass / 0 fail** (2026-11-07 local).
  Scaffold check: **191 required files**.

## P5-10/11/13 + P8-06 (2026-11-07)

- `packages/commerce-core/src/exports.test.mjs` (6 tests): a
  saved report selects columns and re-runs live (units 2,
  revenue 3998, no contribution column when not selected); a
  kind mismatch is refused; CSV quotes commas and quotes
  (RFC 4180); a pivot sums and leaves a never-happened cell
  null; the XLSX is unzipped and the sheet read back (the
  product name and the value 2 are in the XML); the PDF starts
  %PDF, carries the rows as readable text, and its SHA-256
  matches the manifest; no export of any of the six kinds
  contains the buyer email; the AI dashboard counts 1 succeeded
  execution, known cost 250, 1 job without a cost, forecast
  5000 with actual null, experiments not_built.
- `apps/storefront/src/analytics-admin.test.mjs` (+2 tests): all
  10 analytics screens render 200 with the mobile viewport meta
  and no buyer PII; a saved report is created (303), opened,
  downloaded as CSV (attachment, the real rows), and a missing
  session plus another org's owner both get the generic 404.
- `tests/migrate.test.mjs`: now asserts 39 migrations (was 38).
  Root suite total: **417 pass / 0 fail** (2026-11-07 local).
  Scaffold check: **191 required files**.

## Phase 4 v2 (2026-11-07)

- `packages/commerce-core/src/ai-v2.test.mjs` (4 tests): a memory
  without a source is refused; recall returns the unexpired
  memories by kind, highest confidence first; an experiment runs
  draft -> running -> outcomes -> conclude with winner B (rates
  0.10 vs 0.20 on 120 visitors each), and a 10-visitor test names
  no winner ("too few samples"); the Radar creates exactly one
  opportunity per rule (R1 contribution, R2 competitor 20% below,
  R3 ROAS 0.2, R4 zero paid orders) and a second scan creates
  none; a 100% refund rate scores 90/high, opens one risk alert,
  and the second firing is deduped.
- `apps/storefront/src/ai-pages.test.mjs` (3 tests): all 23
  /ai/* pages render 200 for the owner; the Radar run, memory
  create, experiment create/start/outcome/conclude and risk run
  all work over HTTP (the experiment detail page shows the
  winner); a missing session gets the generic 404 on every page.
- State total 209 and migration count 40 asserted by the updated
  drift tests in 14 files. Root suite total: **424 pass / 0
  fail** (2026-11-07 local). Scaffold check: **191 required
  files**.

## Phase 4 v2.2 (2026-11-07)

- `packages/commerce-core/src/ai-v22.test.mjs` (3 tests): the
  budget burn is recorded (daily cap 5000, spent 0, not
  exceeded); a price of 1100 against a floor of 1200 (cost 1000
  + 20%) refuses the plan at creation, a price of 1500 is
  allowed; cash flow is captured 4947, expected 4947, received
  4947, shortfall 0, cash 4947, and no runway (no burn); the
  9-step flow runs to done under Supervised Autonomy with step 7
  recording "needs the owner's yes" and step 3's break-even at
  999 per unit, and a flow with no product fails at step 5 with
  the earlier steps staying done.
- `apps/storefront/src/ai-pages.test.mjs` (+1 test): launch
  create/start/run over HTTP (the detail page shows the failed
  run and its reason), the budget check and the cash-flow
  snapshot over HTTP, and the settings/finance pages showing
  their new sections.
- State total 222 and migration count 42 asserted by the updated
  drift tests in 14 files. Root suite total: **433 pass / 0
  fail** (2026-11-07 local). Scaffold check: **191 required
  files**.

## Phase 4 v2.1 (2026-11-07)

- `packages/commerce-core/src/ai-v21.test.mjs` (4 tests): the
  event bus routes a risk event to an alert and an opportunity
  event to an opportunity, logs an unknown event type without
  dropping it, and records a handoff between two departments;
  executing a plan records one decision with its evidence; a
  money action is refused at workflow creation and a fired
  workflow runs only its safe actions; the registry checks the
  test PSP live (connected) and leaves SP-API at
  needs_credential (check not attempted) and Merchant Center at
  not_configured, and re-seeding is idempotent; True Profit is
  1998 for the seeded order (realized margin 1998, no ad spend,
  no AI cost), break-even is 999 per unit over 2 units, and the
  morning brief reads yesterday's 1 order at 4947.
- `apps/storefront/src/ai-pages.test.mjs` (+1 test): workflow
  create/activate/run over HTTP (the detail page shows the
  fired run), a money workflow re-renders with the refusal, the
  registry seeds and shows SP-API as needs_credential, an event
  publishes and routes, the reports page shows the morning brief
  and the finance page shows True Profit.
- State total 215 and migration count 41 asserted by the updated
  drift tests in 14 files. Root suite total: **429 pass / 0
  fail** (2026-11-07 local). Scaffold check: **191 required
  files**.
- P8-06 live proof: the canary script ran against staging with
  image `app:ac195457...` — migrations executed, storefront
  00005-4sl and api 00004-ggs deployed at 0%, tagged `canary`
  at 10%, smoked green through the tag URLs, promoted to 100%,
  tags removed; `scripts/smoke-staging.sh` green afterwards.
- The resolver's first two designs failed live and are recorded in
  IMPLEMENTATION_STATUS: a plain SECURITY DEFINER read of the forced
  payment_intents table, and a row_security=off variant (VOLATILE
  required — SET is not allowed in a STABLE function), both refused
  with "query would be affected by row-level security policy" —
  only superusers bypass forced RLS.

## Master Spec Phase 1 slice 1 — collections + categories (2026-11-07 ~14:30 IST)

- `apps/api/src/collections.test.mjs` (4 tests, real HTTP + real PG):
  migration drift (exact columns, RLS enabled+forced, org_isolation
  on both tables, 5 machine rows, unique scope); create/list
  (draft by default, duplicate (store, kind, slug) 409
  collection_exists, same slug as another kind OK, same slug in
  another store OK, bad slug 400, customer 403, cross-org 404);
  membership (add idempotent, position order honoured, cross-store
  product 404, remove counts 1 then 0, raw-SQL cross-store insert
  refused by the trigger); publish/unpublish (machine walk,
  wrong-state 409s, cross-org 404, customer 403, audits
  collection_created/published/unpublished in order).
- `apps/storefront/src/collections.test.mjs` (5 tests, real HTTP +
  real PG): overview lists published collections with real counts,
  never the draft; a collection page lists members in position
  order with its description; kind/status gate the routes (a
  category slug under /collections is a 404, a draft is a 404);
  best sellers rank beta (3 sold) above alpha (1 sold) and gamma
  (0 sold) does not appear; /deals and /sale render the honest
  empty copy; sitemap lists the collection/category URLs and never
  the draft.
- `packages/commerce-core/migrations/0021_ms_collections.sql`:
  collections (RLS FORCED) + collection_products (RLS FORCED, org
  via the collections join) + the cross-store trigger +
  check_collection_product_store() + 5 state machine rows.

## Master Spec Phase 1 slice 2 — global shell (2026-11-07 ~15:30 IST)

- `apps/api/src/announcements.test.mjs` (2 tests, real HTTP + real PG):
  migration drift (exact columns, RLS enabled+forced,
  org_isolation, 5 machine rows, 98 total); create/list
  (draft by default, CTA fields, 400 on empty/over-long message,
  cross-org 404, customer 403); publish/unpublish (machine walk,
  wrong-state 409s, cross-org 404, audits
  announcement_created/published/unpublished in order).
- `apps/storefront/src/shell.test.mjs` (4 tests, real HTTP + real PG):
  the home page shows only the live bar (expired and draft bars
  never render), the header search form, the Categories menu with
  the category link, the Collections link, and Wishlist/Cart links
  with no counts; a dismiss_ann_<id> cookie hides the bar;
  wishlist add (issues a guest cart token when none exists) /
  list (real price ₹19.99) / add-twice no-op / missing product 404
  / remove + empty state, with the header count following;
  /search/suggest (product hit with real price, collection hit,
  1-char and no-match queries return empty); wishlist rows are
  hash-keyed (no raw token in the table) and mergeGuestWishlist
  moves a guest row onto the customer hash.
- `packages/commerce-core/migrations/0022_ms_shell.sql`:
  announcements + wishlist_items (both RLS FORCED) + 5 machine rows.

## Master Spec Phase 1 slice 3 — PDP/cart/checkout hardening + tracking (2026-11-07 ~16:15 IST)

- `apps/storefront/src/slice3.test.mjs` (6 tests, real HTTP + real PG):
  PDP shows the real IN rule (₹0.00, free above ₹50.00) and US rule
  (₹4.99, no threshold), no invented delivery window, buy-now and
  wishlist forms present; buy-now adds to cart and redirects to
  /checkout/:id, which renders the bought line; cart shows "Add
  ₹30.01 more for free shipping to IN" at ₹19.99 and the free state
  at ₹59.97; save-for-later moves the line to the wishlist and the
  header drawer shows the line + the ₹59.97 subtotal; /track-order
  renders the form, then the timeline (TRACK-123, Delhivery,
  shipped event) on a number+email match and the same not-found
  message for a wrong email or a wrong number with nothing leaked;
  /order-status/:id returns the timeline to the placing cart token
  and a 404 to anyone else.

## Master Spec Phase 2 — promotions engine (P4) (2026-11-07 ~17:45 IST)

- `packages/commerce-core/src/promotions.test.mjs` (11 tests, real PG):
  25% off one product (999); coupon code — lowercase matches,
  wrong code reports coupon_not_found, automatic promotions still
  apply; threshold below/above the minimum; buy-2-get-1 (3 units
  discount one, 2 discount none); bundle A+B for 3999 (999 off
  one set, none without every member); margin floor — 90% off is
  capped at (1999-1800)*2 = 398 by the supplier cost; stacking —
  best non-stackable wins (1748), stackable adds on top (2446);
  caps — max_uses/max_uses_per_customer enforced after one usage
  row; collection scope discounts members only; getProductDiscount
  + listDiscountedProducts list only really discounted products;
  machine — draft->active->paused->active->archived, archived->
  active refused by the DB trigger, 104 transitions total.
- `apps/api/src/promotions.test.mjs` (4 tests, real HTTP + real PG):
  migration drift (exact columns, RLS forced, org_isolation, 6
  machine rows, carts.coupon_code); create->activate->pause->
  activate->archive with wrong moves 409; kind invariants +
  unknown targets + duplicate code refused (400/409; same code in
  another store is fine); cross-org 404, customers 403, strangers
  401.
- `apps/storefront/src/phase2.test.mjs` (6 tests, real HTTP + real
  PG): /deals + /sale honestly empty with no promotion, then
  listing the 25%-off product with <del>₹19.99</del> and ₹15.00;
  PDP shows "On sale — save ₹4.99"; coupon SAVE30 applies on the
  cart (Discount (Save 30%): −₹5.99, Total after discount:
  ₹14.00 — beating the automatic 25%); wrong coupon refused in
  plain words and not stored; end-to-end order with the coupon —
  total ₹14.00, discount_minor 599 on the order, one usage row.

- `apps/storefront/src/admin.test.mjs` (15 tests, real HTTP + real PG):
  no owner session is the generic 404 (never an admin page); an
  expired session is the generic 404; the dashboard shows real
  counts, revenue (per currency) and the recent order; another
  org's session sees only its own org; stores list/detail, products
  list (both products, prices, store filter), orders/customers/
  promotions lists show real rows; theme form shows current tokens
  (defaults when no theme row); a valid theme save stores the
  tokens, audits, and the live store renders them; an invalid color
  is refused and the live theme stays; another org's store and a
  missing session are 404s; blog create->publish->visible on /blog
  ->unpublish; duplicate slug and bad slug refused in plain words;
  an archived post cannot be published (no machine edge); reviews
  approve shows the review on the PDP, a second approve is a 404,
  reject hides it.
- `apps/storefront/src/blog.test.mjs` + `apps/storefront/src/reviews.test.mjs`
  (5 reviews tests, real HTTP + real PG): the PDP shows "No reviews
  yet." and a buyer sees the form while anonymous sees the sign-in
  note and a non-buyer sees the only-buyers message; a buyer submits
  -> 303 to ?review=submitted, the thanks message shows, the review
  stays pending and invisible; the same purchase cannot be reviewed
  twice (already_reviewed), a rating of 6 is refused, no second row;
  a non-buyer and an anonymous visitor cannot submit (not_purchased /
  signed_out, no rows); once approved, the PDP shows the review with
  five stars, "average 5.0 out of 5" and the reviewer's name.

- `packages/ai/src/ai.test.mjs` (5 tests, real PG): migration drift
  (exact columns for ai_jobs + ai_contents, RLS forced,
  org_isolation, 6 + 5 machine rows, 126 total); the test provider
  passes conformance (6 methods, all outputs parse, all tagged
  test: true) and is deterministic (same input, same output; image
  is an inline SVG data URI, video a 3-scene storyboard, speech
  audio null); a job walks queued -> running -> succeeded with its
  output + cost stored, queued -> succeeded is refused, a failed job
  records its error, and a job for an unregistered provider
  (azure-openai) cannot be created; content is born draft, cannot
  jump to published, walks draft -> approved -> published, and a
  rejected draft stays rejected; another org sees neither jobs nor
  contents and cannot move them.

- `apps/storefront/src/invoices.test.mjs` (5 tests, real HTTP + real
  PG): the account order page links to the invoice; first view
  issues one invoice with the exact order amounts (subtotal ₹19.99,
  shipping ₹0.99, tax ₹3.60, total ₹24.58, GST 18% (18.00%)); a
  second view is the same number and the DB holds exactly one row;
  another customer gets a 404 and an anonymous visitor gets the
  sign-in page; the admin orders list links to the invoice, void
  marks it VOIDED (audited) and a second void is a 404, another
  org's admin gets a 404. Follow-up 0029 (7 Nov, Harshal: worldwide
  launch): a GB order's invoice shows UK VAT 20% (20.00%) +
  Destination: GB and no GST, the IN order's shows GST 18% (18.00%)
  + Destination: IN and no VAT. Root suite total: **308 pass / 0
  fail** (2026-11-07 local). Scaffold check: **143 required files**.

- `apps/storefront/src/size-charts.test.mjs` (3 tests, real HTTP +
  real PG): a manual chart is born draft and stays off the PDP, a
  draft cannot jump to published, approve -> publish renders the
  table on the PDP (M, 96, 68); an AI draft leaves a succeeded
  ai_job and a [TEST]-tagged suggestion while the numbers stay the
  owner's; a product override wins over the category chart, bad
  rows are refused with the line named and nothing saved, another
  org's admin gets a 404. Root suite total: **307 pass / 0 fail**
  (2026-11-07 local). Scaffold check: **145 required files**.

- `apps/storefront/src/a-plus.test.mjs` (4 tests, real HTTP + real
  PG): drafting with AI creates a draft whose claims trace to real
  fields — banner headline is the product name, the comparison table
  holds the real price (₹19.99), SKU (ALPHA-1), brand and category,
  the brand story is [TEST]-tagged, and the ai_job walked queued ->
  running -> succeeded; a draft never renders on the PDP, approve
  -> publish renders the banner + comparison + story; publishing
  from draft is a 404; another org's admin gets a 404 and a missing
  product slug re-renders the form with a plain error. Root suite
  total: **312 pass / 0 fail** (2026-11-07 local). Scaffold check:
  **147 required files**.

- `apps/storefront/src/translations.test.mjs` (5 tests, real HTTP +
  real PG): enabling Hindi then drafting translates the product
  name to "[TEST:hi] Alpha" with a succeeded ai_job; a draft never
  renders on the PDP, approve -> publish renders the Hindi name
  with the language switcher, a language the store never enabled
  falls back to English, and without a language the store stays
  English by default; a second draft for the same field and
  language is refused with a plain error; publishing from draft is
  a 404 and another org's admin gets a 404; enabling the same
  language twice is idempotent (one Hindi row). Root suite total:
  **317 pass / 0 fail** (2026-11-07 local). Scaffold check: **149
  required files**.

- `apps/storefront/src/competitor-research.test.mjs` (5 tests, real
  HTTP + real PG): adding a competitor, recording a price
  observation (₹17.99) and drafting a price report compares it
  with our variant price (₹19.99) with a computed change and a
  [TEST]-tagged summary from a succeeded ai_job; a gap report
  lists the unlinked "Beta Widget" (₹14.99), and linking it to our
  product makes the next gap report say "No unmatched products
  found"; approve -> publish works and publishing from draft is a
  404; another org's admin gets a 404 on the report and on the
  competitor; recording a price for a missing product slug is a
  plain error. Root suite total: **322 pass / 0 fail** (2026-11-07
  local). Scaffold check: **151 required files**.

  Recovery note: the VM was replaced mid-slice and PostgreSQL was
  gone entirely — rebuilt from `DEV_SETUP.md` (archive.ubuntu.com
  mirrors, postgresql-16, recreate `commerce_test` + roles). The
  `commerce_app` role MUST be created with LOGIN (the test harness
  connects as it) — without it every test fails with `role
  "commerce_app" is not permitted to log in`.

- `apps/storefront/src/voice.test.mjs` (5 tests, real HTTP + real
  PG): drafting a Hindi voice description stores the product's own
  text ("Alpha. A sturdy alpha widget") as a draft with a succeeded
  ai_job and "no audio yet"; a draft never renders on the PDP,
  approve -> publish renders "Voice description (Hindi)" with the
  text and no dead audio player; a voice note is transcribed as
  "[TEST] Transcription of note-001", approve -> publish renders
  "Owner's note (Hindi)"; voice search POSTs an audio reference and
  303s to /search?q= with the transcribed query; publishing from
  draft is a 404 and another org's admin gets a 404. Root suite
  total: **327 pass / 0 fail** (2026-11-07 local). Scaffold check:
  **153 required files**.

- `apps/storefront/src/ad-optimisation.test.mjs` (5 tests, real
  HTTP + real PG): a Meta campaign with ₹500 spend, 5,000
  impressions, 50 clicks and zero conversions flags exactly one
  draft — "Spending without conversions" (underperforming); a
  Google campaign with ROAS 5.00 and CTR 0.50% flags both "Strong
  return" (budget_shift) and "Low click-through rate" (creative)
  and not underperforming; drafted ad copy for Alpha carries the
  real ₹19.99 price and a [TEST] tag from a succeeded ai_job;
  approve -> apply works, applying from draft is a 404, and
  another org's admin gets a 404; recording metrics for a missing
  campaign is a 404. Root suite total: **332 pass / 0 fail**
  (2026-11-07 local). Scaffold check: **155 required files**.
