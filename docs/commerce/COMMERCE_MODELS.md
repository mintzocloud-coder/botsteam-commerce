# Commerce Models — B2B, Wholesale, Multi-Vendor, Reseller, Affiliate, Gifting, Omnichannel + AI Commerce Strategy Engine — Design (2026-11-08)

Harshal's directive (8 Nov 2026): audit the platform for cross-selling,
upselling, bundles, BOGO, subscriptions and wholesale; preserve what
works; implement the missing enterprise-grade selling models as modular,
feature-flagged extensions; build an AI Commerce Strategy Engine that
evaluates each product and market across selling models from real numbers.

## 0. Capability audit (verified by code inspection, 8 Nov 2026)

| Capability | Status | Evidence |
|---|---|---|
| Promotions engine: percentage / fixed / threshold discounts | WORKING — preserve | `promotions.mjs`, kinds list, evaluated at checkout |
| BOGO (`buy_x_get_y`) | WORKING at engine level — preserve | `promotions.mjs` kind + evaluation; no admin UI exposure yet |
| Bundles (`bundle_price`, complete-set pricing) | WORKING at engine level — preserve | `promotions.mjs` kind + evaluation; **bundle builder UI was carried, not built** |
| MOQ on supplier offers | EXISTS as data — extend | `supplierOffers.moq`, default 1; no enforcement at order time yet |
| Cross-sell / upsell recommendations | MISSING | No product cross-sell code exists (`ad_recommendations` is ad optimisation, not product recommendations) |
| Automated bundle creation | MISSING | Engine prices bundles; nothing creates them |
| Subscriptions (subscribe & save) | MISSING | Zero matches in code |
| Multi-vendor | MISSING | Zero matches; platform is single-owner multi-store |
| Reseller | MISSING | Zero matches |
| Affiliate | MISSING | Zero matches in commerce (Mintzo creator referral is a different product) |
| Wholesale / B2B (company accounts, RFQ, quotations, POs, payment terms) | MISSING | Zero matches |
| Wholesale dropshipping | MISSING | B2C dropshipping exists; B2B fulfilment does not |
| Corporate gifting | MISSING | Zero matches |
| Omnichannel | MISSING | Web storefront only; agent channels come from the Agentic program |
| Inventory-aware pricing | MISSING | Prices are set, not stock-aware |
| Discount guardrails | PARTIAL | Margin floor is enforced at action-plan creation (v2.2) but promotion evaluation does not check it |
| A/B testing | WORKING — reuse | Experimentation Lab (v2): winner only on enough samples |
| Customer-specific pricing | MISSING | One price per variant per store |
| Feature flags | BASE EXISTS — extend | `store_flags` table exists (P2-11); selling-model flags build on it |

## 1. Rules for this program

- **Preserve fully working modules**: the promotions engine (all five
  kinds), the Experimentation Lab, the margin floor, the finance engine,
  the supplier capability gate — none are rewritten; extensions call
  them.
- **Modular, feature-flagged**: every new selling model is an extension
  behind a flag (per org/store, in `store_flags`). A store with B2B off
  never sees a B2B code path. Flags are admin-managed and audited.
- **Real numbers only**: the Strategy Engine and every recommendation
  read landed costs, fulfilment constraints, CAC and contribution
  margins from the live reports — never invented figures, never a
  guessed margin.
- **Authorization**: B2B pricing, quotations, purchase orders, payment
  terms, wholesale fulfilment and any financial commitment need the
  approval workflow (below) + the standing authority rules. No
  autonomous money movement.
- **E2E tests before "complete"**: each module ships with functional
  end-to-end tests (create → configure → transact → reconcile) and is
  marked complete only when they pass on staging.

## 2. B2B wholesale core (first build)

- **Company accounts**: a B2B customer is a company (name, tax id,
  billing address, credit status), with contacts under it. Isolated
  from D2C customers by RLS + a company scope on every query.
- **Approval workflows**: company onboarding, credit limit, and large
  orders each walk an approval machine (pending → approved / rejected,
  with reason + audit). No B2B order ships while its approval is
  pending.
- **Customer-specific pricing**: price lists per company (or company
  tier) overriding the store price; a quote always shows which list
  applied and why.
- **MOQ**: the existing `supplierOffers.moq` is enforced at order time
  (below MOQ → refused with the reason), and companies can carry their
  own MOQ per product.
- **RFQ → quotation → purchase order**: a company requests a quote
  (RFQ with quantities); the owner/AI answers with a quotation (priced
  from real landed cost + margin floor, valid until a date); the company
  accepts → a purchase order; the PO becomes an order with payment
  terms attached.
- **Payment terms**: net-15 / net-30 / advance etc. per company; an
  order's due date and outstanding balance are tracked, and overdue
  terms block new POs until cleared or approved.
- **Wholesale fulfilment**: bulk pick/pack/ship flow, partial
  shipments, supplier direct-ship where the capability is verified.
- **Sales-agent workflows**: agents (people) own company accounts,
  log calls/visits, and earn commission on their companies' orders —
  commission computed from realised margin, never from revenue alone.

## 3. Selling-model extensions (D2C growth)

- **Cross-sell / upsell recommendations (real)**: computed from actual
  order co-occurrence (products bought together) + contribution margin
  of the recommended item. A recommendation with no order history
  behind it is labelled "no data", never presented as proven. Shown on
  PDP/cart; acceptance is measured and graded by the Self-Evaluation
  Engine.
- **Automated bundles**: the builder UI (carried from Phase 2) plus
  auto-creation — the engine proposes bundles from co-occurrence +
  margin, the owner approves, the existing `bundle_price` engine
  prices them. A bundle with a member below its margin floor is
  refused.
- **BOGO**: engine exists; this work exposes it in admin (create
  buy-X-get-Y, with guardrails) and wires it into checkout display.
- **Subscriptions (subscribe & save)**: per-product subscription
  plans (interval, discount within guardrails); recurring orders are
  created by the scheduler and charged through the PSP; a subscription
  is cancellable by the customer at any time and never bills after
  cancellation. Live recurring billing needs a live PSP — test PSP
  first, live keys are Harshal's.
- **Inventory-aware pricing**: price rules that respond to stock
  level (e.g. low stock → no discount; overstock → clearance within
  the floor). Every automatic change stays inside the margin floor
  and is logged; the owner can freeze it.
- **Discount guardrails**: promotion evaluation checks the margin
  floor — a discount that would push any line below cost + floor is
  refused at evaluation time, not discovered after the sale.
- **A/B testing**: reuse the Experimentation Lab for price, bundle
  and creative tests; winner only on enough samples.

## 4. Multi-vendor, reseller, affiliate, gifting, omnichannel

- **Multi-vendor**: vendor accounts on a store; vendors list products
  (their own offers + costs), orders split per vendor, commission per
  vendor computed from realised margin, vendor payouts reconciled like
  PSP settlements. Vendors never see each other's data (RLS).
- **Reseller**: reseller accounts with reseller price lists; resellers
  order at reseller prices within MOQ; their sales are tracked per
  reseller.
- **Affiliate**: referral links per affiliate, orders attributed by
  link (first-touch, recorded at order time), commission from realised
  margin, affiliate payouts reconciled. Distinct from Mintzo's creator
  referral (different product, different ledger).
- **Wholesale dropshipping**: B2B orders fulfilled direct from the
  supplier (verified `create_order` capability + the B2B approval
  chain); tracking flows back to the company.
- **Corporate gifting**: bulk gift orders with a recipient list, gift
  messages, per-recipient fulfilment, and one invoice for the company.
- **Omnichannel**: one inventory + one order book across channels —
  web storefront, agent channels (from the Agentic program: UCP/ACP),
  and manual/POS orders entered by the owner. A channel is a flag +
  a source on every order; stock is shared, never double-counted.

## 5. AI Commerce Strategy Engine

One engine, one question per product × market: **which selling model
makes the most money here, and what blocks the others?**

Inputs (all real, all from existing reports — no new guesses):
- **Real landed cost**: primary offer cost + freight + tax + PSP fees
  (product report + finance report + settlement data).
- **Fulfilment constraints**: supplier capabilities (verified only),
  regions, lead times, MOQ.
- **Customer acquisition cost**: campaign spend ÷ orders per channel
  (campaign report).
- **Contribution margin**: revenue − landed cost per unit (product
  report), per store/country.

Output per product × market: every applicable model (D2C, B2B
wholesale, multi-vendor, reseller, affiliate, subscription, gifting,
agent channel) ranked by expected contribution, each with its binding
constraint named (e.g. "B2B wins on margin but MOQ 50 exceeds the
supplier's verified volume") and a recommendation. The recommendation
is a plan, not an action — execution follows the approval rules. The
engine's own accuracy is graded by the Self-Evaluation Engine
(predicted vs realised contribution).

## 6. Integration

- **AI Business Manager**: `bundle_manager` department already exists;
  B2B/wholesale work lands in `supplier_manager`, `pricing_manager`,
  `finance_manager` and a new `b2b_manager` department id (added to
  the DEPARTMENTS check by migration, like the earlier 20).
- **Permissions**: B2B approvals reuse the approvals machine;
  per-model flags reuse `store_flags`; owner approval is required for
  quotations, POs, payment terms, vendor onboarding and payouts.
- **Finance engine**: every model reports into the Financial Truth
  Engine — per-model P&L (D2C vs B2B vs affiliate vs subscription),
  one reconciled truth.
- **Analytics**: per-model dashboards (orders, contribution, CAC,
  repeat rate) under `/admin/analytics`; agent-channel attribution
  from the Agentic program.
- **Deployment pipeline**: same push discipline (blob-verify, CI poll,
  canary deploy, smoke). Feature flags let a module ship dark and
  switch on per store.

## 7. Delivery order (inside the Enterprise program)

1. P0 first (Twin, Self-Evaluation, QA & Recovery, Truth Engine —
   the Strategy Engine reads Truth).
2. Multi-Store Engine (B2B pricing and company accounts are
   per-store/per-org).
3. **Commerce Models**: B2B core → selling-model extensions →
   multi-vendor/reseller/affiliate/gifting/omnichannel → Strategy
   Engine. Each module: migration + core + admin + E2E tests + docs.
4. Then Enterprise P1/P2, Agentic Commerce, and the Acceptance Test,
   which gains selling-model requirements (a B2B RFQ→PO flow, a
   bundle + BOGO order, a subscription order, a cross-sell
   recommendation shown and measured, a Strategy Engine evaluation
   with real numbers).

No spend, no live purchases, no real supplier orders, no live PSP
recurring billing without Harshal's explicit approved limits.
