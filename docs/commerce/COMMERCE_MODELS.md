# Commerce Models — B2B, Wholesale, Multi-Vendor, Reseller, Affiliate, Gifting, Omnichannel + AI Commerce Strategy Engine — Design (2026-11-08)

## AMENDMENT 2026-11-08 (Wave 0066, Builder F — §64 doc correction)

The §0 capability audit below was written 8 Nov 2026 BEFORE the
build. It is now STALE: B2B core (migration 0051), D2C extensions
(0052) and multi-vendor / reseller / affiliate / gifting /
omnichannel (0053) are DONE + TESTED + ACCEPTED (acceptance
Req 9 / §40.3 + the 15/15 acceptance test). The §0 table has been
corrected to the verified built state; §§2–5 remain the design
spec the build implemented. Honest limits that still stand: live
recurring billing needs a live PSP; commission payout execution
is statements-only; bundle builder UI was carried, auto-creation
is `proposeBundles` + owner approval.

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
| Bundles (`bundle_price`, complete-set pricing) | WORKING at engine level — preserve | `promotions.mjs` kind + evaluation; auto-creation is `proposeBundles` (`d2c.mjs`) + owner approval |
| MOQ on supplier offers | ENFORCED at order time | `getEffectiveMoq` (`b2b.mjs`): max(supplier primary-offer MOQ, company list MOQ); below-MOQ refused (`b2b_below_moq`) |
| Cross-sell / upsell recommendations | DONE (migration 0052) | `computeRecommendations` (`d2c.mjs`) from actual order co-occurrence + contribution margin; "no data" labelled, never presented as proven |
| Automated bundle creation | DONE (migration 0052) | `proposeBundles` from co-occurrence + margin; owner approves (`approveBundle`); `bundle_price` engine prices them; a bundle with a member below its margin floor is refused |
| Subscriptions (subscribe & save) | DONE (migration 0052) | `d2c_subscriptions` + `createSubscription` (weekly/monthly/quarterly) + `runSubscriptionCharges`; live recurring billing needs a live PSP |
| Multi-vendor | DONE (migration 0053) | `mv_vendors`, `mv_vendor_offers`, `mv_vendor_commissions`; orders split per vendor; vendors never see each other's data (RLS) |
| Reseller | DONE (migration 0053) | `mv_resellers`, `mv_reseller_price_lists`, `mv_reseller_orders`; resellers order at reseller prices within MOQ |
| Affiliate | DONE (migration 0053) | `mv_affiliates`, `mv_affiliate_clicks`, `mv_affiliate_orders`; first-touch attribution recorded at order time; commission from realised margin |
| Wholesale / B2B (company accounts, RFQ, quotations, POs, payment terms) | DONE (migration 0051) | `b2b_companies`, `b2b_price_lists`, `b2b_rfqs`, `b2b_quotations`, `b2b_purchase_orders`; RFQ → quotation → PO with payment terms, credit limits, MOQ; full rules in `B2B_PRICING_RULES.md` |
| Wholesale dropshipping | DONE (migration 0051/0053) | B2B orders fulfilled direct from the supplier (verified `create_order` capability + B2B approval chain); tracking flows back to the company |
| Corporate gifting | DONE (migration 0053) | `mv_gift_orders`, `mv_gift_recipients`; bulk gift order, one invoice for the company, one fulfilment per recipient |
| Omnichannel | DONE (migration 0053) | `mv_order_channels`; one inventory + one order book across web storefront, agent channels (UCP/ACP), manual/POS orders; channel is a flag + source on every order |
| Inventory-aware pricing | DONE (migration 0052) | `d2c_price_rules` + `applyPriceRules`; every automatic change stays inside the margin floor and is logged; owner can freeze it (`freezePriceRule`) |
| Discount guardrails | DONE | Margin floor enforced at action-plan creation AND at promotion evaluation — a discount that would push any line below cost + floor is refused at evaluation time |
| A/B testing | WORKING — reuse | Experimentation Lab (v2): winner only on enough samples; `createD2cExperiment` (`d2c.mjs`) |
| Customer-specific pricing | DONE (migration 0051) | Price lists per company or tier, precedence company → tier → store price (`getCompanyPrice`); a quote shows which list applied |
| Feature flags | DONE | `store_flags` table (P2-11); selling-model flags per org/store; a store with B2B off never sees a B2B code path |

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
