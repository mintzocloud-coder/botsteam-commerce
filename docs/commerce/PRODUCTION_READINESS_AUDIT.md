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

## Acceptance-test gap analysis (Autonomous Business Acceptance Test)

The eight requirements from Harshal's directive, judged against what the
tests and staging actually prove today. "Covered" means a passing test
proves it; "partial" means the pieces exist but the end-to-end scripted
pass has not run; "gap" means it is not built.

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

The platform is **built and tested** (433/0, staging live and green).
It is **not yet production-ready** by Harshal's definition until the
Acceptance Test passes on staging — that is exactly what the Enterprise
program's final phase runs. No production-ready claim is made in this
audit.
