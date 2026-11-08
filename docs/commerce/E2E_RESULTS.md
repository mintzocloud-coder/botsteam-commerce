# E2E_RESULTS.md — Autonomous Commerce V2

Source: Blueprint v2 §64. Status: 2026-11-08 (Wave 0066; state
total 672, migrations 66).

Promoted from `TEST_EVIDENCE.md` — the chronological evidence log
(1,400 lines) where every claim links a command, a count, and a
log/artifact. That file remains the full log; this file is the
§64-named index of the end-to-end results only. "E2E" here means
the Node test-suite journeys (two stores, full guest journey) and
the 9-requirement acceptance flows in the Enterprise audit record —
there is **no browser E2E** (Chrome/Safari/Firefox/Edge,
iOS/Android). That gap is stated in `TEST_PLAN.md` and is not
closed by this file.

## Verification basis

- Read `TEST_EVIDENCE.md` in full and the acceptance record in
  `FEATURE_MATRIX.md` (Req 1–9) on 2026-11-08.
- Suite size at wave-0066 close: 1149
  passing (coordinator to confirm). The per-wave suite totals in
  `TEST_EVIDENCE.md` end at 433 (Phase 4 v2.2, 7 Nov); later waves
  are recorded in `FEATURE_MATRIX.md` amendments (waves 0059–0065:
  587 → 921 → 1032 passing before wave 0066).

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

- No browser E2E (see `TEST_PLAN.md` "Not built yet").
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
