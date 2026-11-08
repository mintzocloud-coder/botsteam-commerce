# Production Readiness Audit — 8 Nov 2026

Audit-first, per Harshal's directive: code complete, feature working and
production-ready are three different statuses. This audit re-verifies what
is claimed, names what is not, and lists the gaps the Enterprise program
closes. Nothing here is assumed — every "verified" line names its evidence.

## Verified baseline (8 Nov 2026, ~00:20 IST)

- **Full suite: 433 pass / 0 fail / 0 skipped** (local, TEST_DATABASE_URL
  set, `npm test` serial). Scaffold check: **191 required files present**.
- **Staging smoke green**: storefront `/health` 200 (live + DB up),
  `/admin` without a session is the generic 404, api `/health` 200.
  Serving storefront **00009-fqj** + api **00008-bmc** (pipeline run
  42400986812, success).
- **Store-count limit check**: no application-level cap on the number of
  stores exists. `SELECT ... FROM stores ORDER BY name` carries no LIMIT;
  the per-page LIMITs in admin code apply to orders/products rows, not to
  stores. Finding (not a cap): the admin stores list is unpaginated —
  the portfolio dashboard will page it. The Multi-Store Engine's
  no-cap test will prove this with many stores.
- **Domains base exists**: a `domains` table with `hostname` +
  `is_primary` is already referenced by admin — domain/SSL management
  extends it, it does not start from zero.

## Verified feature matrix (built + tested + deployed)

| Area | Status | Evidence |
|---|---|---|
| Core schema, API, storefront, checkout, admin preview, SEO, revisions, E2E | DONE | P0–P2, suite green |
| PSP test adapter, server-side pricing, signed webhooks, capture verification, payment recovery, refunds + chargebacks, settlements | DONE | P3-01/02/03/05/06/07/08, suite green |
| Supplier adapter framework + capability matrix (gated, verified-only) | DONE | Migration 0036, suite green |
| Analytics foundation + reports (funnel, product, finance, cohorts, campaigns, quality) + custom reports + safe exports + AI dashboard | DONE | P5-01..13, suite green |
| AI Business Manager v1 (20 departments, policies, opportunities, plans, executions, approvals, alerts) | DONE | Migration 0038, suite green |
| AI v2 (memory, radar, experiments, risk, 23 /ai/* pages) | DONE | Migration 0040, suite 424/0 |
| AI v2.1 (orchestration, workflows, registry, True Profit, decisions, brief) | DONE | Migration 0041, suite 429/0 |
| AI v2.2 (budget burn, margin floor at creation, cash flow + runway, 9-step launch flow) | DONE | Migration 0042, suite 433/0, staging live |
| Phase 6 A–F/H/I (AI content, invoices, size charts, A+, translations, competitors, voice, ad optimisation) | DONE | Suite green; G dropped per Harshal |
| CSRF on 57 admin forms, signed CI/CD + canary pipeline, rollback drill | DONE | P8-01/02/03/04/05/06, staging live |
| Multi-store core (stores table, host routing, preview) | DONE | In production use on staging |

## Acceptance Test results (8 Nov 2026, suite 587/0)

The Autonomous Business Acceptance Test ran as 15 scripted passes —
`packages/commerce-core/src/acceptance.test.mjs` (10 engine passes)
+ `apps/storefront/src/acceptance-pages.test.mjs` (5 real-HTTP
passes) — inside the full suite: **587 pass / 0 fail / 0 skipped**
(log `~/workspace/acceptance-full-suite.log`). No new migration:
state total stays **470**, migrations stay **58**. Every requirement
below names its evidence; a pass is a passing test, not a claim.

| Req | Result | Evidence |
|---|---|---|
| 1. Search → supplier mapping | PASS | `acceptance-1`: `/search?q=` returns the product; the variant's primary offer exists (cost 1000 USD, adapter `test`, `create_order` verified_sandbox). Live supplier accounts stay BLOCKED_EXTERNAL — the mapping is proven through the verified test adapter only. |
| 2. Sandbox purchase → payment → fulfilment | PASS | `acceptance-2`: guest HTTP place → order 2748 (1999+499+250) → signed PSP webhooks authorized + captured (both 200, applied) → order `paid` + one `order.paid` signal → supplier purchase + fulfilment walked to `delivered`, order `delivered`, tracking event on record. |
| 3. Refunds / failed payments / stockout | PASS | `acceptance-3a`: full refund → order `refunded`, margin carries 2748, every journal balances, exactly one `order.refunded` signal. `acceptance-3b`: failed intent found stuck with the order still `placed`; capture failure is `retry-ready`; stale quote cancels cleanly, fresh quote refuses. `acceptance-3c`: 28 days of 1/day demand, 10 units on hand → stockout warning (10 days cover, 5-day lead) acknowledged + resolved; the order stays unpaid with zero payment intents; paying once + re-confirming charges exactly once (`alreadyPaid`). No stockout-order-cancellation engine exists — the pass proves detection + no-duplicate-charge, not a cancellation flow. |
| 4. AI opportunity + decision trail | PASS | `acceptance-4`: 6% rival move (+600 bps) opens an event + a forecast prediction (graded hit); opportunity → plan → alert step runs → explicit decision recorded with evidence; the trail holds both decisions (execution auto-record + explicit) and the audit rows (`opportunity_approved`, `plan_approved`, `plan_done`). |
| 5. Reconciliation + True Profit | PASS | `acceptance-5`: settlement batch imports matched (all deltas zero); margin complete, realised 999; the day reconciles — 2 orders checked, 2 matched, variance 0, no missing sources; True Profit recomputes to the same 999 from source rows; EUR→USD at the pinned 1.20 rate converts 2748 → 3298. |
| 6. Multi-country | PASS | `acceptance-6`: a USD order and an INR order each total 2748 from their own country's shipping + tax rules (INR stays INR, never converted from USD); both stores generate + approve + publish a returns policy with no missing facts and no placeholders. |
| 7. Failure recovery / duplicates / rollback | PASS | `acceptance-7`: re-confirm returns `alreadyPaid`; re-importing a settlement batch returns `duplicate: true`; a failed capture is `retry-ready` with the order still `placed`. Rollback is pipeline evidence, not a unit test: the deploy workflow runs the canary path and `scripts/rollback-staging.sh` moves traffic to the previous revision at 100% + verifies `/health` (asserted from the repo files; latest live drill: deploy run 42438461262). No outbox relay exists — the pass proves idempotent replays, not a relay run. |
| 8. Autonomous limits | PASS | `acceptance-8`: set_price 1100 below the 1200 floor refused (`margin_floor_violated`, cost 1000 + 2000 bps); launch_ad 9000 above the 5000 daily cap fails with the cap named, 4000 runs (created paused); a money step without approval fails `approval_required`; observe-only throws `ai_observe_only`. |
| 9. Multi-store create → launch → rollback | PASS | `acceptance-9`: niche → accept → configured → PSP (plaintext key refused, vault:// only) → all four policies approved + published → SEO → QA → tested → staged → live → republish → rollback to the previous revision, still live; the audit trail holds 5+ rows for the store. |
| §40.1 5,000-product round-trip | PASS | `acceptance-40-1`: 5,000 products export, 50 prices edited, re-import updates exactly those 50 (0 invalid), commit applies 50, exactly 50 variants at 2999. Benchmark: export 307 ms, validate 1101 ms, commit 1018 ms. |
| §40.2 Mobile shopper journey | PASS | `acceptance-40-2`: iPhone Safari UA — shop → search → PDP (add-to-cart control present) → cart → checkout → place → confirmation `placed`. Every POST returns 303; no dead controls. |
| §40.3 B2B quote → PO | PASS | `acceptance-40-3`: company registered (born `pending`) + approved → RFQ below MOQ 5 refused → RFQ 10 → quotation 19990 naming `store_price` → accepted → PO `PO-\d{6}` approved with a due date → converted order `ORD-\d{6}` 19990, `customer_id` NULL → history lists the PO as `fulfilled` linked to its order, outstanding 19990, nothing overdue, no D2C customer created. |

Honest limits of this run (unchanged from the gap analysis):
- The scripted passes run against the same code + migrations in the
  test harness + the deploy pipeline's staging smoke. They are not an
  interactive pass against the live staging URLs: no store is mapped
  to the bare staging host, so a live-staging storefront journey
  cannot run there today.
- Req 1's ceiling is the verified test adapter; a real supplier
  account is Harshal's action (BLOCKED_EXTERNAL).
- Req 7's rollback is proven by the canary deploys + the rollback
  script, not by a unit-testable assertion; the outbox has no relay.

## Acceptance-test gap analysis (Autonomous Business Acceptance Test)

The eight requirements from Harshal's directive, judged against what the
tests and staging actually prove today. "Covered" means a passing test
proves it; "partial" means the pieces exist but the end-to-end scripted
pass has not run; "gap" means it is not built. **Update 8 Nov 2026:
all nine requirements + all three §40 criteria now PASS in the
Acceptance Test above (suite 587/0). The per-requirement notes below
are the pre-test state, kept for the record.**

1. **Product search → real supplier mapping** — PARTIAL. Search,
   supplier capabilities and primary offers are tested; live supplier
   mapping exists only via the test adapter. Real supplier accounts are
   BLOCKED_EXTERNAL (Harshal's keys/accounts).
2. **Sandbox purchase → payment → order → fulfilment** — COVERED by
   tests (placeOrder, confirmPaidOrder, fulfilment machine, idempotent
   order creation). The scripted staging pass is still to run.
3. **Refunds, failed payments, supplier stockout** — PARTIAL. Refunds
   + chargebacks + stuck-payment recovery are tested and balanced.
   Supplier stockout detection is a GAP (Predictive Demand Engine).
4. **AI opportunity research + decision trail** — COVERED by tests
   (Radar rules, opportunities with score inputs, decisions with
   evidence, audit trail). The scripted staging pass is still to run.
5. **Financial reconciliation + profit accuracy** — COVERED by tests
   (settlement import validates PSP arithmetic; True Profit from
   source rows; finance report). Cross-currency rollup is a GAP
   (Financial Truth Engine).
6. **Multi-country currencies, taxes, shipping, policies** — PARTIAL.
   Tax rules per country, per-store currency and locales are tested.
   A second-currency end-to-end order with FX is a GAP.
7. **API failure recovery, duplicate-order prevention, rollback** —
   PARTIAL. Idempotency keys, outbox relay, SAVEPOINT-wrapped webhooks
   and the canary rollback drill are tested. A scripted PSP/supplier
   failure-recovery pass on staging is still to run.
8. **Autonomous action limits** — COVERED by tests (margin floor at
   plan creation, daily budget cap, money-step approval, observe-only
   blocks execution, workflow money actions refused at creation).
9. **Multi-store create → launch → rollback (added 8 Nov)** — GAP.
   The lifecycle machine, portfolio dashboard and per-store QA suite
   do not exist yet (Multi-Store Engine).

## Gaps the Enterprise + Multi-Store programs close

1. Live supplier mapping (needs Harshal's supplier accounts).
2. Stockout detection + demand forecasting (P1 module 6).
3. Cross-currency rollup with recorded FX rates (P0 module 4).
4. Second-currency end-to-end order (Acceptance Test §6).
5. Scripted staging passes for requirements 2, 4, 7 (Acceptance Test).
6. Scheduled proactive reporting (brief is on-demand today).
7. Twin / Self-Evaluation / QA & Recovery / Truth Engine (P0).
8. Multi-Store Engine lifecycle, portfolio, niche, brand, page
   builder, domain/SSL, per-store payments/QA/deploy/rollback,
   per-store finances/budgets, isolation proofs (Multi-Store Engine).
9. Agentic commerce gateway UCP/ACP (channel enrolment stays
   Harshal's decision; code never claims a live channel).
10. Live PSP test keys (P3-04), SP-API / Razorpay / Stripe live keys,
    Merchant Center, Search Console, live order pilot, production
    deploy — all BLOCKED_EXTERNAL on Harshal's accounts/keys/yes.

## Verdict

The platform is **built and tested** (587/0, staging live and green),
and the **Autonomous Business Acceptance Test passes 15/15** — every
requirement in §5 + all three §40 criteria, with evidence, on 8 Nov
2026. It is **verified working end-to-end** (code + migrations, real
HTTP + real Postgres + signed PSP webhooks).

It is **not yet live-production**: no live supplier account, no live
PSP keys, no production deploy, and no interactive pass on the live
staging URLs (no store mapped to the staging host). Those are
Harshal's accounts/keys/decision, not code gaps — the BLOCKED_EXTERNAL
list in "Gaps" still stands. No production-ready claim is made in this
audit beyond what the Acceptance Test proves.
