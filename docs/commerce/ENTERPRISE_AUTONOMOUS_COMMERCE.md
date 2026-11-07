# Enterprise Autonomous Commerce System — Design (2026-11-08)

Harshal's directive (8 Nov 2026, Devanagari): the platform is no longer a
dropshipping website with an AI manager — it becomes an **Enterprise
Autonomous Commerce System**. Three focuses: (1) AI that learns from business
results, not just executes tasks; (2) commercially powerful — multiple stores,
marketplaces, suppliers and sales channels optimized together; (3) real-world
reliability — the system detects, diagnoses and recovers from problems
itself, and measures actual profit.

Sequencing is audit-first. Harshal is right: code complete, feature working
and production-ready are three different statuses. Nothing new is called done
until the Autonomous Business Acceptance Test (§5) passes on staging.

## 0. Audit baseline (what exists, verified 7–8 Nov 2026)

- Suite **433 pass / 0 fail**, scaffold **191**, migrations **42**, state
  total **222**. Staging live: storefront 00009-fqj + api 00008-bmc, smoke
  green. Pipeline run 42400986812 success.
- Built and tested: P0–P2 core, P3 PSP/pricing/webhooks/capture/recovery/
  refunds/chargebacks/settlements, supplier adapter framework + capability
  matrix, P5 analytics (funnel, product/finance/cohort/campaign/quality
  reports, custom reports + safe exports, AI dashboard), Phase 4 AI Business
  Manager v1 + v2 + v2.1 + v2.2 (20 departments, memory, radar, experiments,
  risk, orchestration, workflows, integration registry, True Profit,
  decisions, morning brief, budget burn, margin floor at plan creation,
  cash flow + runway, 9-step launch flow), Phase 6 A–F/H/I (AI content,
  invoices, size charts, A+, translations, competitors, voice, ad
  optimisation). CSRF on 57 admin forms. Signed CI/CD + canary pipeline.
- Honest gaps the audit must close (not assumed away):
  - Live supplier mapping exists only via the **test** adapter; real
    supplier accounts are BLOCKED_EXTERNAL (Harshal's accounts/keys).
  - Multi-currency: currency is per store/org; there is **no FX conversion**
    and no cross-currency rollup yet. The Financial Truth Engine owns this.
  - Stockout detection: no inventory-level alerts yet — Predictive Demand
    Engine owns it.
  - Proactive reporting is on-demand (morning brief computed when opened);
    scheduled delivery is not built.
  - Agent checkout (UCP/ACP) does not exist — §4 builds it.
  - White-label multi-merchant SaaS does not exist — module 15 builds the
    engine; commercial launch as SaaS remains Harshal's separate decision
    (the current deployment stays private first-party).

## 1. The 15 advanced modules

Design rules carried over from all earlier phases: money in integer minor
units; RLS ENABLED+FORCED on every tenant table; deterministic finance —
the model never invents a figure, unknown is stated never zeroed; fail-closed
(money actions refused without policy/evidence/approval); append-only audit;
every module ships with tests + admin pages + docs; never rebuild a working
module — extend it.

### P0

**1. Digital Business Twin.** A simulation of the entire business built from
real state: products + primary offers + costs, orders + margins, ad
campaigns + metrics, settlements + payouts, policies + budgets. Before any
action is taken, the Twin computes the possible outcomes of that action
(price change, budget change, supplier switch, new launch) from the same
deterministic formulas the reports use (contribution per unit, break-even,
funnel conversion, cash impact). A Twin run never writes anything and never
publishes anything — it returns projected numbers with the inputs that
produced them, so a wrong projection can be traced.

**2. AI Self-Evaluation Engine.** The AI grades its own forecasts and
decisions continuously. Every opportunity score, radar prediction,
experiment winner, demand forecast and brief number is recorded with its
prediction; when the actual outcome arrives (order, margin, campaign
result), accuracy is computed (hit rate, error, calibration) per rule,
per department, per time window. A rule whose accuracy falls below its
threshold is flagged and its weight is lowered — the system learns which
of its own judgements to trust. No accuracy claim without a recorded
actual.

**3. Autonomous QA & Recovery.** The system probes itself: checkout flow,
PSP connectivity, supplier sync freshness, webhook inbox, settlement
import, AI job failures, stuck payments (extends P3-06). A probe failure
opens an incident with severity, diagnosis (which layer failed, with the
evidence), and a safe recovery: idempotent retry, failover to a verified
fallback, or a clean rollback — never a blind retry of a money call.
Recovery actions are recorded and audited; anything money-moving still
needs the authority rules (margin floor, budget cap, approval).

**4. Financial Truth Engine.** One reconciled profitability view across
all stores, suppliers, advertising and payouts. Builds on the finance
report + True Profit: every payout matched to its settlement batch,
every ad spend matched to its campaign, every supplier cost matched to
its offer, variances surfaced as breaches with the exact records that
disagree. Cross-currency rollup uses a recorded FX rate per date (never
an assumed rate); a missing rate makes the rollup "unknown", never a
guessed conversion. This is the number the morning brief and the Twin
both read — one source of truth, not three.

### P1

**5. Competitor Intelligence Radar.** Extends Phase 6 F (competitor prices)
and the v2 Opportunity Radar: competitor assortment, prices, positioning
and promotions monitored over time (manual + test sources first; live
scraping only with Harshal's yes). Price moves beyond a threshold open
opportunities with the evidence attached; the Radar's own accuracy is
graded by module 2.

**6. Predictive Demand Engine.** Demand, stockouts, returns and cash
requirements forecast from real orders, funnel and seasonality in the
data. A forecast carries its inputs and its confidence; a stockout
warning names the variant, the days of cover left, and the supplier lead
time. Cash requirement feeds the Cash Flow Manager's runway.

**7. Automated Supplier Negotiation.** Quotations, volume discounts and
better terms negotiated through authorized channels only — the supplier
adapter's verified capabilities are the gate (same rule as
place_supplier_order). Every negotiation step is recorded; no commitment
is made without the owner's approval and the margin floor.

**8. AI Creative Performance Lab.** Systematic testing of ad and
landing-page creatives: variants, traffic split, winner only on enough
samples (same rule as the Experimentation Lab — MIN_SAMPLES_PER_VARIANT).
A creative never spends without the ad budget cap and Harshal's explicit
yes.

**9. Customer Lifetime Value Engine.** Repeat purchases, retention and
customer-level economics: CLV per customer cohort, churn signals, and
retention actions ranked by expected value. No buyer PII in any report —
cohorts only.

**10. Cross-Store Optimization.** Products and budget allocated to the
best-performing store/country by measured contribution, not by guess.
Reallocation is a plan (margin floor + budget cap apply); the owner
approves before money moves.

### P2

**11. Autonomous Brand Builder.** Brand positioning, product packaging
and merchandising consistency: brand story (A+), store theme tokens,
locale/translation coverage and competitor positioning checked together;
inconsistencies (e.g. a store page still in English while the locale is
live) open as fixable items, never silently rewritten.

**12. Supplier Quality Intelligence.** Defect, delivery, refund and
sample quality tracked per supplier: on-time rate, defect rate from
returns, refund rate per supplier product. A supplier whose quality
falls below threshold loses its verified status for new orders until
reviewed.

**13. AI Profit Allocation Engine.** The available budget distributed
across competing growth opportunities by expected value per rupee,
bounded by the margin floor and the daily budget. Allocation is a
recommendation + a plan; execution follows the existing approval rules.

**14. Commerce Simulation Lab.** New pricing, advertising and supplier
scenarios run before execution. **Shares the Twin's infrastructure
(§2) — one simulation engine, two uses:** the Twin simulates the
business as it is; the Lab simulates named scenarios against it. No
duplicate system.

**15. White-Label SaaS Engine.** The platform as an independent SaaS
product for multiple merchants: merchant provisioning, per-merchant
isolation (RLS per org already exists — this extends it to signup,
branding, limits and billing hooks), white-label theming. Built as an
engine; turning it on commercially is Harshal's separate decision.

## 2. Shared simulation infrastructure (Twin + Lab, one engine)

- `ai-simulations` table: scenario definition (name, kind twin/lab,
  inputs JSONB, base snapshot reference), results JSONB, status, audit.
- Snapshot: a point-in-time read of the real state the simulation ran
  on (products, offers, orders, ads, settlements, policies) — so a
  result can be reproduced and challenged.
- Deterministic calculators only: contribution, break-even, funnel
  conversion, cash impact, runway — the same formulas as reports.
  Nothing stochastic, nothing invented; an input that is unknown makes
  the output "unknown" with the reason.
- The Launch Flow (v2.2) calls the Twin before step 7: a launch whose
  Twin projection fails the margin floor never reaches the owner-ask
  step as "ready".

## 3. How the AI gets smarter (the learning loop)

1. Every AI output that makes a claim about the future is recorded as a
   prediction (module 2). 2. Actuals arrive through orders, settlements,
   ad metrics. 3. Accuracy is computed per rule/department/window.
   4. Low-accuracy rules lose weight and are flagged for review.
   5. The Twin's projections are graded the same way — a Twin that is
   wrong often says so. The loop is visible on one admin page: predictions
   vs actuals, accuracy trend, and which rules were down-weighted.

## 4. AI-to-AI Commerce (UCP + ACP)

Researched 8 Nov 2026 (sources in the report; specs are live standards,
not marketing):

**UCP — Universal Commerce Protocol (Google + Shopify, launched 11 Jan
2026; spec 2026-08-25 current).** Open standard, Apache 2.0. The store
publishes a JSON profile at `/.well-known/ucp` (version, services,
payment handlers, signing keys; no redirects; public cache ≥ 60 s).
Flow: Discovery → Negotiation (agent sends its profile URL in a
`UCP-Agent` header) → Transaction (checkout over REST/MCP/A2A/embedded)
→ Payment (handlers separate from instruments; AP2 mandates for consent
proof). Capabilities: Checkout (root), Cart, Catalog (live variants,
inventory, pricing), Identity Linking. Prices in smallest currency unit.
Merchant stays merchant of record. Google's checkout rollout is US-first
(Canada/Australia later) and needs Google approval + a Merchant Center
account; `Google-UCP-Prober/1.0` health checks mark agent traffic.

**ACP — Agentic Commerce Protocol (OpenAI + Stripe, launched 29 Sep
2025; stable 2026-04-17, beta).** Three parts: product feed, checkout
spec, delegated payment spec (SharedPaymentToken — scoped to one
merchant, one max amount, one short window, single use). The merchant
hosts five endpoints: create / update / retrieve / complete / cancel a
checkout session; emits signed order webhooks; performs validation,
fulfilment options, tax and accept/decline. Merchant stays merchant of
record. Out of scope: PSP auth/capture, returns, tax config, fraud.
Note: in-chat Instant Checkout was scaled back Mar 2026 toward
discovery; Shopify merchants now complete on their own store checkout.

**What we build (protocol-aligned, test-first, no fake compliance):**
- **AI Shopping Gateway**: `/.well-known/ucp` profile (UCP 2026-08-25
  shape) + ACP product feed, served from the real catalog — live
  variants, inventory and pricing only; nothing invented.
- **Agent-ready Checkout**: ACP's five checkout-session endpoints over
  our existing server-side checkout (placeOrder, verifyQuote, tax,
  fulfilment options), plus UCP checkout capability over REST. Payment
  via the PSP test adapter first; a SharedPaymentToken-style delegated
  token is accepted only from a verified payment provider, never a raw
  card through the agent.
- **Machine-readable Product Catalog**: structured attributes,
  availability and accurate offers (schema.org JSON-LD on product
  pages + the ACP feed + UCP Catalog capability), all derived from the
  same product/offer rows the storefront renders.
- **AI Discovery Analytics**: traffic, orders and conversion split by
  AI channel (UCP-Agent header / ACP agent id), on the analytics
  dashboard — agent sessions counted, never attributed without evidence.
- **Agent Identity & Consent**: agent identity recorded per session
  (profile URL / agent id), customer authorization explicit, payment
  security via the delegated token only, permissions per capability.
  No agent gets owner rights; no agent checkout bypasses the margin
  floor, tax or fraud rules.
- **Honest limits**: actual support depends on each AI channel and on
  merchant eligibility (Google approval, Merchant Center, Stripe);
  enrolment with a channel is Harshal's decision, not something code
  can claim. The gateway is built and tested; "live on Google/ChatGPT"
  is claimed only after a real channel enrolment + a real agent order.

## 5. Autonomous Business Acceptance Test (runs before any "production-ready" claim)

Eight requirements, each with a scripted pass on staging (test PSP +
test supplier adapter; no real money):

1. **Product search → real supplier mapping**: a product found in
   search maps to a verified supplier offer with a live cost.
2. **Sandbox purchase → payment → order → fulfilment**: end-to-end on
   staging with the test PSP and test supplier, order created, paid,
   fulfilled.
3. **Refunds, failed payments, supplier stockout**: refund issued and
   ledger balanced; a failed payment recovered or cleanly cancelled; a
   stockout detected and the order handled without a duplicate charge.
4. **AI opportunity research + decision trail**: an opportunity found
   by the Radar, a plan created, decisions recorded with evidence, the
   full trail readable.
5. **Financial reconciliation + profit accuracy**: settlement import
   reconciled to the payout, True Profit recomputed from source rows,
   variance zero or explained.
6. **Multi-country currencies, taxes, shipping, policies**: an order
   in a second currency/country with the right tax rule, shipping and
   policy applied.
7. **API failure recovery, duplicate-order prevention, rollback**:
   a failed PSP/supplier call recovered idempotently; a retried order
   creates exactly one order; a bad deploy rolls back via the canary
   path.
8. **Autonomous action limits**: a plan below the margin floor refused;
   an ad action above the daily budget refused; a money action without
   approval refused; observe-only mode blocks execution.

Each requirement gets a pass/fail with evidence (order ids, amounts,
trail links). Anything failing is a gap, not a footnote.

## 6. Delivery order

1. **Audit** (this round): suite + scaffold + staging re-verified;
   acceptance gaps listed; this doc.
2. **P0** (Twin + Sim Lab shared infra → Self-Evaluation → QA &
   Recovery → Financial Truth Engine). Migration 0043 onwards.
3. **P1** (Radar → Demand → Negotiation → Creative Lab → CLV →
   Cross-Store).
4. **P2** (Brand Builder → Supplier Quality → Profit Allocation →
   White-Label SaaS Engine).
5. **Agentic Commerce** (gateway + ACP endpoints + UCP profile +
   catalog + analytics + identity/consent).
6. **Acceptance Test** on staging → verified feature matrix →
   deployment report → push/deploy/report.

Every module: migration + core module + admin pages + tests + docs,
pushed with blob-verify + CI poll + canary deploy, same as all earlier
rounds. No spend, no live purchases, no real supplier orders without
Harshal's explicit approved limits.
