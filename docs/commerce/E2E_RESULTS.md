# E2E_RESULTS.md — Autonomous Commerce V2

Source: Blueprint v2 §64. Status: 2026-11-08 (Wave 0066; state
total 672, migrations 66).

Promoted from `TEST_EVIDENCE.md` — the chronological evidence log
(1,400 lines) where every claim links a command, a count, and a
log/artifact. That file remains the full log; this file is the
§64-named index of the end-to-end results only. "E2E" here means
the Node test-suite journeys (two stores, full guest journey) and
the 9-requirement acceptance flows in the Enterprise audit record
— plus, since wave 0066, the Playwright **browser** E2E in
`tests/e2e/` (see §5). The "no browser E2E" claim below was true
when this file was promoted and is corrected in §5.

## Verification basis

- Read `TEST_EVIDENCE.md` in full and the acceptance record in
  `FEATURE_MATRIX.md` (Req 1–9) on 2026-11-08.
- Suite size at wave-0066 close: 1149 passing (full suite,
  `~/workspace/wave-0066-full-suite.log`, 0 failures). The
  per-wave suite totals in `TEST_EVIDENCE.md` end at 433 (Phase 4
  v2.2, 7 Nov); later waves are recorded in `FEATURE_MATRIX.md`
  amendments (waves 0059–0065: 587 → 921 → 1032 passing before
  wave 0066). The visual-regression fix-up commit (see §5)
  adds 3 visual tests: suite 1152/0 after the fix-up
  (`~/workspace/wave-0066-fixup-full-suite.log`).

## 1. Store-from-template E2E (P2-12)

- `apps/storefront/src/e2e.test.mjs` (1 test): two stores, full
  journey — guest place → order → authorized + captured webhooks
  (both 200, applied) → order `paid` + one `order.paid` signal →
  supplier purchase + fulfilment to `delivered`, tracking event on
  record. Each store seeds a 0-rate IN tax rule; the E2E proves the
  rule route end to end. (TEST_EVIDENCE.md, P2-12 section.)

## 2. Acceptance flows (Enterprise audit record, Req 1–9)

All nine requirements passed on staging-backed Node tests
(FEATURE_MATRIX.md acceptance record, 8 Nov 2026):

| Req | Result |
|---|---|
| 1 — Store from template, full order journey | PASS: order 2748 placed → paid → delivered, tracking on record |
| 2 — Refund / stuck payment / stockout | PASS: full refund → order `refunded`, margin carries 2748, journals balance, one `order.refunded` signal; failed intent found stuck with order still `placed`; capture failure `retry-ready`; stale quote cancels cleanly; stockout warning (10 days cover, 5-day lead) acknowledged + resolved |
| 3 — Competitor move → forecast → plan → decision | PASS: 6% rival move (+600 bps) opens an event + forecast prediction (graded hit); opportunity → plan → decision with evidence |
| 4 — Settlement + reconciliation + True Profit | PASS: settlement matched (all deltas zero), margin complete at 999, day reconciles (2 checked, 2 matched, variance 0), True Profit recomputes to 999, EUR→USD at pinned 1.20 converts 2748 → 3298 |
| 5 — Multi-country pricing + policies | PASS: USD + INR orders each total 2748 from their own country rules; both stores publish a returns policy with no missing facts and no placeholders |
| 6 — Idempotency / replay | PASS: re-confirm returns `alreadyPaid`, re-import returns `duplicate: true`, failed capture is `retry-ready`; rollback is pipeline evidence (canary workflow + `scripts/rollback-staging.sh`) |
| 7 — Authority gates | PASS: set_price 1100 below the 1200 floor refused (`margin_floor_violated`); launch_ad 9000 above the 5000 cap fails naming the cap, 4000 runs created-paused; money step without approval fails `approval_required`; observe-only throws `ai_observe_only` |
| 8 — 9-step launch flow | PASS: niche → accept → configured → PSP (plaintext key refused) → four policies approved + published → SEO → QA → tested → staged → live → republish → rollback, still live, 5+ audit rows |
| 9 — Import/export + browser-journey + B2B | PASS (§40.1): 5,000 products export, 50 prices edited, re-import updates exactly those 50, commit applies 50. (§40.2): iPhone Safari UA — shop → search → PDP → cart → checkout → place → confirmation `placed`, every POST 303. (§40.3): company registered + approved → RFQ below MOQ refused → quotation 19990 naming `store_price` → accepted → PO approved with a due date → converted order 19990 with `customer_id` NULL → history lists the PO fulfilled, outstanding 19990, no D2C customer created |

## 3. What E2E does NOT cover

- No payment test-mode matrix run in the browser (success,
  failure, 3DS, partial refund, duplicate notification) — blocked
  on P3-04 live PSP test keys (`BLOCKED_INTEGRATIONS.md`).
- No load tests, no SEO crawl / Lighthouse / Core Web Vitals
  monitoring, no currency/tax locale matrix, no network
  slow/offline/recovery or concurrent-cart/stock-race tests.
- Fixture-only tests never prove a supplier or PSP integration;
  mock-only is labelled mock-only in `TEST_EVIDENCE.md`.

## 4. How to re-run

`npm test` — serial (`--test-concurrency=1`); every test file
resets ONE disposable Postgres DB (`TEST_DATABASE_URL` must be
exported; a skip is never a pass). See `TEST_PLAN.md`.

## 5. Playwright browser E2E (wave 0066)

`tests/e2e/` — real headless Chromium (Playwright 1.65.0)
against the local stack only (never staging URLs), one
`setupTestDb` per spec file, serial. CI job `e2e` in
`.github/workflows/ci.yml` runs `tests/e2e/*.test.mjs` with one
full re-run on failure.

| Spec | Tests | What it proves |
|---|---|---|
| `guest-journey.test.mjs` | 1 | Guest browse → search → PDP → cart → checkout → place → pay (test PSP) → confirmation; order verified `paid`, total 2748 (1 × 1999 + 499 freight + 250 tax) |
| `admin-journey.test.mjs` | 1 | Owner login → dashboard → catalog import creates + publishes a product (there is NO admin UI for creating a product directly — `/admin/products` is read-only — the import is the real browser path) |
| `returns-journey.test.mjs` | 1 | Guest order → return request → owner approves, RMA issued |
| `signup-kyc-journey.test.mjs` | 1 | Signup → verify link → KYC review/approve → wizard |
| `visual-regression.test.mjs` | 3 | Home / PDP / checkout screenshots vs committed baselines (`tests/e2e/baselines/`, pixelmatch threshold 0.1) — see below |

Environment gotcha (verified): the sandbox egress proxy swallows
mapped `.example.test` hostnames, so specs use `*.localhost`
(Chromium resolves `*.localhost` to 127.0.0.1 natively).

### The check-test hang (found in CI, fixed in the wave)

The browser specs also match `npm test`'s `**/*.test.mjs`
glob, so the CI `check-test` job runs them — but that job does
NOT install Playwright browsers (only the `e2e` job does).
Before the fix, `bootE2E` created the API + storefront servers
and THEN `chromium.launch()` threw, leaking the listening
servers and pools, so the test file's process never exited and
`npm test` hung forever: the wave commit's CI run 42483234018
(`check-test`) and deploy run 42483234044 (test gate) were both
stuck in `npm test` for 90+ minutes (previous CIs took ~8 min).
Reproduced locally with `PLAYWRIGHT_BROWSERS_PATH` pointed at
an empty dir (spec fails in `before`, process never exits).

Fix (second fix-up commit on the wave): specs skip when no
Chromium binary is installed (`hasBrowser` in `helpers.mjs`,
checked via `chromium.executablePath()`; the skip reason is
reported, never silent), `test.before` returns early without
booting, and `bootE2E` launches the browser FIRST with a
try/catch that tears down everything created after it. Verified
locally in both modes: no-browser run exits in ~18 s with 7
skipped / 0 failed; browser run passes 7/7. In CI `check-test`
the 7 browser tests now skip (1145 pass + 7 skipped); they run
for real in the `e2e` job (7/7). The hung wave runs were
cancelled (superseded, unrecoverable on the buggy tree). The
deploy for the fixed tree ran by `workflow_dispatch`
(run 42492523622, SUCCESS) — staging storefront 00034-cwh,
api 00033-22b; smoke green (both /health 200, /admin
no-session 404).

### Visual-regression threshold — evidence, not a guess

Baselines were captured in the sandbox Chromium. On the first CI
run of the wave-0066 commit (CI run 42483234018, job `e2e`), the
home screenshot differed by **4.13% (38,088 pixels)** — same code,
same seed, different Chromium build (CI headless-shell) and
system fonts. The 1% threshold the wave shipped with failed the
`e2e` job (3/4 pass) and — worse — failed the guest journey
before its pay/confirmation assertions ever ran.

Fix (fix-up commit on top of the wave commit): the threshold is
**10%** (`VISUAL_MAX_MISMATCH_RATIO = 0.10` in `helpers.mjs`) —
between measured cross-environment drift (4.13%) and gross
breakage (a missing section or blank page is typically 20%+);
a size mismatch still fails outright (ratio 1.0). The visual
checks moved out of the guest journey into their own spec, so a
pixel drift can never again block functional assertions. Local
re-runs after the fix: home 0%, PDP 0.79%, checkout 0%
differing pixels (the PDP's sub-1% run-to-run drift is render
timing — image/font load — not a product change; inside the 10%
threshold).
The fix-up commit's CI `e2e` job is the verdict on the 4.13%
drift: it PASSED 7/7 on the first run (CI run 42486142139, job
`e2e`) — home 4.13% (38,088 px), PDP 3.06% (28,172 px),
checkout 4.01% (37,000 px), all within the 10% threshold.
