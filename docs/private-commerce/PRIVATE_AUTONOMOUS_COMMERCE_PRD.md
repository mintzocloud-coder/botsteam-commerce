# Private Autonomous Commerce OS — Product & Engineering Specification

**Status:** Proposal; not production-ready. **Owner:** Internal business only. **Created:** 2026-11-07.  
**Parent system:** BotsTeam 2.0. **Business model:** Our own dropshipping profits, NOT subscription/SaaS resale. **Store strategy:** FIRST-PARTY CUSTOM COMMERCE ONLY — Shopify, WooCommerce, AutoDS and similar hosted/plug-in store platforms are explicitly excluded.

## 1. Mission and success criteria
Build a private, AI-operated multi-brand, multi-market dropshipping business. One owner sets business objectives, risk limits, account authorizations, market restrictions and budgets **once at onboarding**; daily prompts are optional, never required for operations. Specialist agents proactively initiate and assign tasks without user instructions. Specialist agents research products, vet suppliers, generate and deploy stores, create truthful marketing assets (including video), improve SEO, coordinate ads, route paid orders, support customers, reconcile financials and continuously optimize verified contribution profit. The system must demonstrate actions with evidence, not merely produce recommendations.

**Non-goals:** customer subscriptions, third-party account management SaaS, fake reviews, invented product claims, unauthorized website scraping, counterfeit products, covert customer impersonation, unrestricted financial transactions or bypassing marketplace/advertising terms.

**Metrics:** verified net contribution profit by order/store/channel, delivered orders, supplier-on-time rate, refund/chargeback rate, gross margin and contribution margin, CAC, ROAS/MER, checkout conversion, compliance incidents, automation failure rate and human interventions per 100 orders. Count return liabilities and true shipping cost, not just revenue.

## 2. Architecture
- **Control plane:** private owner dashboard; per-store configuration and target; approvals and entitlements; supplier/account secrets via managed vault; permission-scoped action adapters; audit events.
- **Event bus + workflow runtime:** Temporal or compatible durable worker orchestration, queues, retries, idempotency keys, dead-letter queue and compensation steps.
- **Agent brain:** one owner/orchestrator agent + specialized agents; tool outputs treated as untrusted; typed plans, policy checks, evidence storage, action ledger and verified postconditions.
- **Store layer:** build our own Next.js storefront rendering system from reusable brand templates and a fully owned, versioned Store Configuration API. Every store gets separate domain, brand, locale, catalog, theme tokens, shipping policies, tracking settings and feature flags. No Shopify, WooCommerce, AutoDS, white-label storefront engine or managed commerce backend.
- **First-party commerce core:** implement our own product/catalog/variant management, inventory projections, price/discount rules, carts, checkout session orchestration, merchant-order state machine, returns/refund rules, delivery notifications, customer accounts, analytics event collection and owner dashboard. Use standard open-source infrastructure and libraries without relying on another ecommerce *platform*.
- **Payment processing boundary:** integrate regulated payment service providers (for example Razorpay/Stripe subject to merchant approval) for PCI-sensitive payment collection; our backend initiates payment sessions, validates HMAC/signatures and PSP state server-side and consumes authenticated webhooks. Never store raw card data or accept browser-reported success as payment verification.
- **Commerce database:** PostgreSQL: stores, brands, categories, supplier_accounts, supplier_products, offers, product_variants, inventory_snapshots, landed_costs, orders, fulfillments, refunds, campaigns, assets, experiments, action_ledger, risk_policies, integration_credentials_refs and KPI snapshots. Strict store separation.
- **Storage:** durable private object storage for approved product photography and generated creative; provenance, rights and product-claim metadata.
- **External service connectors (not store platforms):** direct CJdropshipping official API (catalog, stock, cost, order creation, balance payment, tracking), shipping/carriers where available, licensed payment processor webhooks, analytics, email, AI image/video and ads. Only live-authorized credentials; use CJ sandbox first. Other owner-supplied suppliers require verified official API or permitted automation; prohibit bypassing rate limits, CAPTCHAs and account restrictions.
- **Ops:** GitHub branches + CI, preview deploy, synthetic tests, performance and accessibility gates, canary deployment, automatic rollback, alerts, secrets rotation, backup and incident response.

## 3. Agent team / responsibilities
| Agent | Duties | Execution boundary |
| --- | --- | --- |
| CEO / Profit Orchestrator | Pick opportunities, set experiments within owner budget, allocate work, supervise KPIs | No unauthorized financial commitments |
| Market Researcher | Demand signals, competitor analysis, market/country prioritization, evidence | No unsupported sales-volume claims |
| Supplier & Compliance Agent | Authorized feeds, price/stock/SLA/returns, shipping origin, samples, trademarks/safety | Hold uncertain suppliers and restricted goods |
| Store Factory Agent | Build niche/store via templates, branding, content, SEO and policies | Domain acquisition, legal/policy copy require factual review |
| Coding & QA Agent | Edit source, tests, preview, visual comparison, deploy and rollback | Never bypass CI/security/payments controls |
| Creative Studio Agent | Product images, original ad concepts, short-form video, audio/captions, multi-language versions | No fabricated product demonstration or unlicensed content |
| Pricing & Merchandising Agent | Costed prices, bundled offers, stock sync, assortment, cross-sell | Enforce profit floor, taxes, consumer price transparency |
| Marketing Agent | SEO, feed data, cart recovery, paid ad experiments, email/social | Within caps and consent; no fake engagement |
| Order & Fulfillment Agent | Paid order validation, supplier order, tracking, returns, reconciliation | Authorized supplier payment amount/caps only |
| Customer Care Agent | FAQs, shipping notifications, returns, escalation | Human escalation for disputes, legal/high-risk issues |
| Finance & Risk Agent | Fees, taxes, currency effects, true margin, reconciliation, fraud risk | No tax/legal conclusions without professional review |
| Watchdog Agent | Availability, SLA breaches, misrepresentations, spend anomalies and revert | Automated pause/hold permitted |

## 4. End-to-end workflows

### 4.1 Product discovery to publication
1. Collect permitted keyword/trend/supplier/catalog signals with timestamps and provenance.
2. Score candidate on demand evidence, competition, supplier reliability, shipping days, return risk, legal/IP risk and conservative contribution margin.
3. Query supplier availability and landed cost from authorized API; detect stock or price drift.
4. Require valid size/specs, honest product images, licenses/brand rights and country restrictions before a listing is eligible.
5. Generate brand-aligned product copy, schema, product page, image assets and demo videos; factual claims must trace to supplier/sample documentation.
6. QA for mobile speed, accessibility, real price/shipping/returns, checkout and consent; publish under policy within authorized store.
7. Track traffic, add-to-cart, checkout, conversions, fulfillment and returns; optimize or retire.

### 4.2 AI-generated website/code self-improvement
- Trigger: conversion drop, bug report, Lighthouse regression, SEO issue or a scheduled experiment.
- Create a typed change request with expected metric and rollback condition.
- Code agent opens a Git branch, changes **only** allowed paths, runs lint/type/unit/integration/e2e/a11y/security tests, screenshot/visual diffs and preview deployment.
- Policy engine decides whether change is auto-deployable. Low-risk, reversible appearance/content/UI changes can ship to staged traffic with configured canary; changes to checkout, payment, taxes, legal text, customer data or secrets require prior scoped authorization/human approval.
- Compare live metrics versus baseline; revert on failed guardrails; log commit, test results, deployment URL, postconditions and financial impact.
- Never let the model edit arbitrary production files or grant itself more privileges.

### 4.3 Video creative pipeline
- Brief -> claims & rights validation -> storyboard -> approved product reference images -> video-generation provider adapter -> subtitle/voice/localization/edit -> brand QA -> duplicate/claim screening -> channel aspect-ratio exports -> asset archive -> ad creative experiment.
- Use a provider-agnostic adapter; as of 2026-11, do **not** assume OpenAI's prior Sora 2 Videos API is available after its announced 2026-09-24 shutdown. Evaluate active supported providers such as Runway Dev or Google Gemini/Veo, permissions and current pricing.
- Truthful visualizations: never simulate impossible functions of a physical product or present AI-generated content as real customer testimony.

### 4.4 Order-to-delivery
1. Payment-provider signed webhook received -> verify signature, paid status, fraud/chargeback signals and idempotency.
2. Verify current supplier stock, supplier confirmation, delivered ETA, shipping origin, taxes/duties and unit economics.
3. If authorized supplier charge is within configured per-order/daily budget and margin/ETA/quality conditions, submit exactly once through official supplier API; otherwise queue exception.
4. Persist supplier order ID, delivery status, inventory reservation and tracking; notify customer with accurate expected delivery.
5. Handle lost parcels, out-of-stock, cancellations, refunds and returns; reconcile supplier invoices, processor fees and actual payment settlement.
6. Never claim fulfilled merely because a web order is paid; physical fulfillment requires supplier confirmation.

### 4.5 Marketing autonomous loop
- SEO + structured product feeds + consent-based lifecycle email/WhatsApp + approved social.
- Paid media only with owner-authorized overall and per-store/per-channel caps, exact daily/weekly spend limits, safety stops, pixel/consent compliance, and performance measurement.
- Experiment with a bounded number of creatives and landing-page variants; stop weak campaigns based on statistically responsible safeguards rather than single-day noise.
- Platform rules, account verification and rate limits remain mandatory.

## 5. Financial model and guardrails
**Order contribution profit = collected sales net of indirect taxes/refunds − supplier COGS − supplier fulfillment/shipping − payment/FX/marketplace processing fees − duties/taxes borne by merchant − attributable marketing − discounts − expected/actual return/chargeback losses.**

Keep fixed overhead separately for net business profit. Include delayed returns as liabilities or risk reserves. Stop publication/purchasing when supplier stock is stale, delivery promise is unverifiable, compliance fails or cost makes margin lower than configured floor.

Owner-defined policy keys (no live default approval):
- store_launch_limit, maximum_active_stores, permitted_countries, permitted_product_categories
- daily_ad_spend_limit, monthly_ad_spend_limit, per_campaign_limit, global_emergency_pause
- maximum_supplier_cost_per_order, supplier_daily_spend_cap, refund_auto_cap
- minimum_expected_contribution_margin_pct, minimum_supplier_confidence, maximum_delivery_days
- permitted_auto_deploy_paths, allow_code_auto_deploy, require_approval_for_payment_and_legal_changes

All unspecified money limits default to **blocked**, not unlimited. The owner may authorize bounded autonomy for repeat supplier purchases and ads. Out-of-policy actions need explicit review. Keep kill switch.

## 6. Action machine
`PROPOSED -> SIMULATED -> POLICY_CHECKED -> (APPROVED_BY_POLICY | NEEDS_HUMAN) -> EXECUTED -> VERIFIED`  
On failure: `FAILED`; compensating operation `REVERTED` when safe; disputes/manual exceptions `ESCALATED`.

An action record carries actor, store, preconditions, source provenance, cost estimate, approval decision, stable idempotency key, provider response, verification output and rollback reference. User prompt never changes security boundaries.

## 7. Multi-store strategy
- One central control plane; isolated per-brand domains, customer records, catalogs, supplier settings and creative libraries.
- Start with **one** profitable pilot store, not 50 simultaneous untested stores; next expand to 3 niche stores after one pilot processes real returns/refunds successfully.
- Support US/UK/EU or India only after verified payment settlement, import/duties, returns, consumer protection and supplier SLAs for that jurisdiction.
- Store factory can clone approved templates and rapidly configure a new site, but unique positioning, authentic business details, transparent shipping and consumer rights must be preserved.

## 8. Staged delivery / acceptance
**Stage 0 — Verify foundations:** current BotsTeam repo audit; working auth, policy engine, event workers, tests, secrets, staging deploy; reliable data fixture. No production claim from fixture-only tests.

**Stage 1 — One-store MVP:** First-party storefront and multi-tenant commerce core (catalog, cart, checkout-session and orders) from our own code; CJ sandbox supplier adapter; payment-provider test mode; verified signed webhooks, order state machine, price/freight quote, SEO and creative drafts, approval dashboard and test-order reconciliation. Pass 100 simulated orders with no duplicate supplier orders, no false-paid orders and verified rollback.

**Stage 2 — First production store:** payment gateway approval, registered seller/business pages, authorized supplier, confirmed shipping/returns, real test checkout; narrow bounded auto fulfillment, refund escalations and logs. Run security + operational review.

**Stage 3 — Multi-store factory:** 3 independent domains/brands, per-store isolation, auto product research, template generation, deploy validation, performance monitor, customer support and logistics. Demonstrate no cross-store secret/data leakage.

**Stage 4 — Creative/growth autopilot:** image/video provider integrations; structured SEO/content; ads connector behind spending policies; controlled A/B experiments; revenue & attribution reconciliation.

**Stage 5 — Optimize and scale:** centralized capital allocation, supplier reliability scoring, failovers, automated returns reconciliation, forecasts and additional regions/brands after operational evidence.

Acceptance requires **working provider calls, safe writes, verified order state, actual settlement evidence and end-to-end audit**, not marketing demos. No promise of guaranteed profit or completely zero human oversight.

## 9. Immediate engineering work units
1. Audit current source and tests; do not treat 96 planned BotsTeam modules as production-complete.
2. Implement the typed Store/Brand/SupplierOffer/ProfitLedger schemas with isolated access.
3. Define ActionPolicy engine, irreversible-action restrictions and audit ledger.
4. Implement first-party commerce APIs and sandbox adapters for supplier fulfillment, licensed PSPs, analytics and media. No third-party ecommerce backend.
5. Build a single fully custom Next.js storefront on our own catalog/cart/checkout/order APIs and CI/preview/rollback pipeline.
6. Build signed event ingestion and idempotent paid-order fulfillment orchestration.
7. Build product discovery + supplier validation + margin checks; forbid unsourced claims.
8. Add AI coding assistant flow for narrowly scoped storefront changes with tests.
9. Add image/video creative pipeline and structured content QA.
10. Add owner dashboard and verified daily P&L; expand only when all safety and business gates pass.

## 10. Prerequisites outside code
- Owner-controlled domain(s), payment merchant underwriting/KYC, authorized supplier account/API and funds/credit for fulfillment.
- Business legitimacy, shipping locations, returns/refunds/contact disclosures, tax registrations and consumer protection review per target market.
- Separate keys and budgets for model/video providers, analytics and ads.
- Human accountability for customer service escalations, chargebacks, fraud, physical delivery failures and legal compliance.

## 11. Current project reality
BotsTeam main README (checked 2026-11-07) describes a **non-production** implementation with durable development task/approval plumbing; external provider and production readiness gates remain open. This document is the target architecture and does **not** claim feature implementation, deployed stores, connected suppliers, existing payments or real revenue.

## 12. First-party commerce specification — mandatory constraint (2026-11-07)

The owner explicitly rejected Shopify, WooCommerce and similar platform dependencies. This is **not** a subscription-store business. Product management, site creation, customer purchase journey and operations must run on BotsTeam-owned application code. Infrastructure libraries/frameworks, licensed PSPs and suppliers are allowed.

### 12.1 Runtime boundaries
- **Storefront UI:** Next.js storefront router and server components; multi-store request routing maps verified domain -> tenant/store ID; ISR/cache invalidation per store.
- **Commerce API:** Node.js TypeScript service or modular monolith: `/api/v1/catalog`, `/api/v1/carts`, `/api/v1/checkout-sessions`, `/api/v1/orders`, `/api/v1/returns`, `/api/v1/fulfillment`, `/api/v1/stores`, `/api/v1/themes`, `/api/v1/experiments`, `/api/v1/owner`; Zod validation and explicit per-store RBAC.
- **Data:** PostgreSQL transactions; encrypted PII, store_id FKs, server-owned prices; atomic stock/price snapshots; cart and checkout revision numbers; payment ledger with unique provider references.
- **Payment provider:** payments verified from PSP API + signed webhook with idempotent update, not by thank-you page or a client token. Website checkout is our own UX; sensitive card entry can be hosted/secure-field by PSP.
- **Suppliers:** CJ first with API key/token, product/variant data, fresh freight quote, sandbox order creation, payment using pre-funded authorized CJ balance, tracking and disputes. Later add authorized supplier adapters with identical typed interface.
- **Operations:** safe AI-editable themes/components/pages; separate protected commerce/payment/identity core; staged Git/CI deployment, canary, rollback, performance/SEO/accessibility checks.

### 12.2 Domain entities
`Brand, Store, Domain, Page, ThemeVersion, Supplier, SupplierProduct, Product, Variant, PriceQuote, StockSnapshot, Cart, CartItem, CheckoutSession, Customer, CustomerAddress, MerchantOrder, MerchantOrderLine, PaymentIntent, PaymentEvent, SupplierPurchase, Fulfillment, TrackingEvent, ReturnRequest, Refund, ProfitLedgerEntry, Experiment, CreativeAsset, Deployment, AgentAction, AuditEvent, OwnerPolicy`.

All externally provided order/payment/tracking references must be unique per provider and merchant. Tenant isolation covers data, media, secrets and cache.

### 12.3 Payment-to-supplier state machine
`CART -> CHECKOUT_CREATED -> PSP_PAYMENT_PENDING -> PAYMENT_VERIFIED -> SUPPLIER_QUOTE_RECHECK -> APPROVED_FOR_PURCHASE -> SUPPLIER_ORDER_SUBMITTED -> SUPPLIER_PAYMENT_CONFIRMED -> FULFILLMENT_PENDING -> SHIPPED -> DELIVERED`.

Exception branches: `PAYMENT_FAILED`, `SUPPLIER_OUT_OF_STOCK`, `PRICE_DRIFT_HOLD`, `POLICY_REVIEW`, `FULFILLMENT_FAILED`, `CUSTOMER_CANCELED`, `RETURN_REQUESTED`, `REFUNDED`. Trigger a supplier purchase exactly once using an idempotency key and reconcile provider state after timeouts instead of blindly retrying. Before release, test webhooks out of order and duplicated, partial capture/refunds, currency conversions, supplier price changes and multi-store concurrency.

### 12.4 Store Factory agent
Input: allowed niche, target market, branding strategy and owner-defined profitability requirements.
Output: (1) custom brand/site config; (2) distinct store theme/page templates; (3) category/product taxonomy; (4) supplier-linked catalog and verified product data; (5) SEO/meta/schema; (6) payment/fulfillment/country eligibility; (7) responsive/cross-browser/accessibility test report; (8) preview deployment; (9) human review only for risk-sensitive account activation or expenditures; (10) verified production deployment under owner policy.

The agent can independently adjust reversible content, templates and tested frontend code. It must not silently modify financial, authorization, PCI/security, refund-policy or personal-data protections.

### 12.5 Absolute acceptance rules
- **Zero dependency** on Shopify/WooCommerce/AutoDS store APIs at runtime.
- No direct card-number storage. A gateway is still necessary.
- No supplier purchases without real verified capture, fresh inventory and price and owner-authorized spend caps.
- No generated store may impersonate a brand or invent stock, delivery promises or customer reviews.
- Profit reports distinguish real receipts and settled costs from estimates.
- First live store must pass payment verification, supplier payment, shipment tracking, cancellation/refund and recovery tests before auto-creating more stores.

### 12.6 Initial implementation backlog
1. Write first-party core schemas and API contracts, plus formal tenant access rules.
2. Build customer cart + checkout-session API and payment provider test adapter.
3. Add signed webhook ingestion and guarded paid-order transition.
4. Build CJ sandbox adapter, fresh freight quote and authorized funded-wallet purchase flow.
5. Implement page/theme/data-driven storefront factory.
6. Create owner dashboard for stores, margin per order, exceptions and kill switch.
7. Integrate product sourcing/content generator and safe self-editing frontend agent.
8. Integrate video generation provider and creative evaluation.
9. Test failover, reconciliation, permissions and customer support flows.

## 13. Autonomous AI Business Owner — non-negotiable operating mode (owner clarification, 2026-11-07)

### 13.1 What the owner wants
**Not** a prompt-response assistant or a dashboard that requires the human to pick every next task. Build an always-on **initiative-taking business owner** that independently:
- Observes configured source/supplier signals, search demand and stores on recurring/event-based workflows.
- Identifies which products are trending or promising, in which country, and which *existing* store fits; explains why the data supports (or does not support) the inference.
- Makes a complete **per-product and per-store contribution-profit model** using fresh supplier quote + shipping + fees/FX/taxes + promotion/CAC assumptions + return allowance; state assumptions, source timestamps, confidence and sensitivity analysis.
- Ranks opportunities by risk-adjusted expected contribution after measurable demand and operational feasibility checks.
- Forms an execution plan; assigns tasks to product/coding/SEO/media/ads/fulfillment agents; performs low-risk actions without waiting for commands; and uses owner-configured bounded delegation for spends and supplier purchases.
- Sends owner-initiated opportunity briefs, decisions taken, results and exceptions **via dashboard push, notifications and optional spoken briefing**. Conversational text/voice is a convenience, not the trigger for business work.
- Learns from verified past performance; revisits paused ideas, stops failing experiments, modifies listings and improves store pages within automated test and rollback constraints.

**Illustrative AI-initiated output:** 
> Opportunity: [verifiable product]. Source: [authorized supplier, quote timestamp]. Trend evidence: [source, date]. Suitable store: [existing brand]. Selling price range [A–B], delivered supplier cost [C], estimated fees [D], acquisition cost range [E–F], return allowance [G], expected contribution [range], break-even CAC [H], delivery [days], confidence [low/medium/high]. Decision: test/draft/launch/hold with reasons. Steps already completed: [research, assets, staging]. Authorized next actions: [publish/experiment/order] and stop conditions. Request approval only when the action crosses configured policy limits.

### 13.2 Event-driven initiative engine
Persistent signals (with timestamps, provider origins, error/latency status):
1. **Markets:** search volume/direction, competition, seasonal events, channel demand and ad auction prices where official sources permit; differentiate observed data from generated hypotheses.
2. **Suppliers:** newly added products, stock, live costs, shipping methods/ETAs, complaint/returns data and API limits.
3. **Stores:** traffic funnel, add-to-cart, checkout abandonment, conversion, ROAS/CAC, refunds, chargebacks, out-of-stock and product-level margin.
4. **Operations:** payment provider events, pending supplier orders, shipping exceptions, customer contacts, site availability, security and performance regressions.
5. **Finance:** bank/PSP settlement reconciliation, refunds, available authorized supplier wallet budget, paid ads and projected cash flow.

Use durable schedules plus webhooks, deduplicate by source+store+opportunity+time bucket, apply staleness and evidence checks and generate *ranked cases*, not generic scheduled chat outputs. Priority is proportional to expected owner value and urgency; rate-limit notifications.

### 13.3 Decision rights instead of daily commands
| Autonomy tier | Scope | Rule |
| --- | --- | --- |
| L0 Observe & advise | Research, cost models, insight digest, case preparation | Proactively automatic |
| L1 Reversible zero-cost work | SEO draft, product content, test code, QA, staging, notifications | Automatically execute if safe |
| L2 Owner-preauthorized bounded actions | Publish compliant product listings; run capped ad tests; execute paid-order supplier purchases after verification and within per-order/daily/country/merchant caps | Automatically execute with immutable audit and enforced guardrails |
| L3 Financial/security/legal exceptions | New/unbounded budgets, new payment credentials, policy/security changes, substantial refunds, risky inventory purchases, new jurisdiction compliance | Hold and request owner review |

No autonomy tier can override payment verification, secret scopes, consumer protection, data protection, provider terms, IP/trademark restrictions, or account permissions. Use independent execution-policy checks, not the same model's self-approval. Grant owner an emergency stop.

### 13.4 CEO decision loop / memory
`SENSE -> VALIDATE -> FORECAST -> PRIORITIZE -> DECIDE -> DELEGATE -> EXECUTE -> VERIFY -> LEARN -> BRIEF -> REPEAT`

The persistent decision log stores each opportunity's source data, rationale, assumptions, forecast version, options considered, policy tier, planned actions, actual actions, verified results and actual realized contribution profit. Agents must distinguish *predicted* trend and margin from *observed* demand and *settled* profit; use a confidence score and show why data is insufficient.

No "success" until independent postconditions confirm the product is live, the payment is captured, the supplier accepted/paid the order, shipment is real, etc.

### 13.5 Owner-facing UI
- **AI CEO Home:** What I found; What I decided; What I executed; What needs your attention; Profit today/7d/30d; cash exposure; issues needing action.
- **Opportunity cards:** evidence-backed trend, selected store, target country, market size evidence (if measured), costs/fees/expected net contribution, confidence, chosen experiment, artifacts and execution state.
- **Voice briefings:** synthesized Hindi/Gujarati/English explanation with transcript and sources; voice input optional and not required for discovery/execution. Confirm supported voice generation provider, consent and runtime cost before implementation.
- **Agent Activity:** agent task tree, job trace, action ledger, previews, supplier statuses, code change diffs and rollback.
- **Risk and Delegation:** owner-set thresholds, budget caps, high-risk review, kill switch and escalation queue.
- **Daily/weekly executive summaries:** sent only if useful, with activity and verified financial outcomes; immediate alerts for payment/supplier/compliance failures. No spamming generic recommendations.

### 13.6 Acceptance tests for initiative (not just chat)
- Run a pilot autonomously for seven consecutive days **without user prompts** in a controlled sandbox: recover from process restarts; find legitimate opportunities; generate source-backed and conservatively costed ranked recommendations; self-assign, complete and verify approved low-risk steps; alert only on real exceptions.
- Demonstrate that it selects the right candidate store and rejects a tempting product with bad supplier margin/shipping/reliability.
- Demonstrate that invalid trend data, no vendor quote or stale inventory leads to **hold**, not invented financials.
- Demonstrate owner sees actionable briefs and verified execution, not a daily list of homework.
- Demonstrate no unapproved monetary spend, no duplicate supplier purchase, no data leak across stores, reversible store code changes and reliable emergency stop.
- Promotion to production happens only after these plus the original payment/fulfillment readiness gates.

**Interpretation of Alippo benchmark:** Their published 2026-11-05 'AI-initiated task' shows proactive drafting with explicit owner approval before publishing. Our owner wants an equivalent initiative model plus pre-authorized policy-bounded auto execution. Instagram voice UI was reported by owner but is not independently verified as generally released; do not make competitor voice-release claims a technical dependency.

## 14. Enterprise-Grade Reporting and Autonomous Profit Intelligence (Owner Requirement: 2026-11-07)

### 14.1 Benchmark and scope
Target **Shopify Plus-equivalent breadth and deeper dropshipping-specific detail**, without implementing Shopify or using Shopify data dependencies. Public Shopify Plus analytics benchmark covers advanced sales, inventory, customers/cohorts, customizable dashboards and multi-store views; broader Shopify Analytics supports custom explorations, dimensions, filters and funnel reporting. All data on BotsTeam must come from our first-party events/records and authorized external provider integrations.

No vanity numbers presented as profit. Each metric must specify definition, time zone, currency, observed/estimated flag, source, update latency, aggregation period, and data-quality status. Reconcile totals and preserve historical price/fee assumptions instead of applying current supplier costs to old orders.

### 14.2 Owner dashboard pages
1. **Executive Command Center:** live orders by state, net sales, contribution profit (realized vs estimated), cash held/available, unsettled payouts, ad spending, refunds, loss exposure, urgent agent findings and exception queue.
2. **Store Portfolio:** brand/store/country/currency revenue, conversion, growth rates, contribution, CAC/ROAS/MER, customer retention, payment health, relative rankings and opportunity allocation; cross-store totals normalized by settlement date and FX.
3. **Traffic & User Behavior:** real sessions/users, bot exclusion, geography (permitted aggregate), traffic/referrer/UTM, device/browser/OS, landing/exit pages, scroll and performance, site search queries/no-results; privacy consent-aware collection.
4. **Conversion Funnels:** view-product -> add-to-cart -> begin-checkout -> shipping address -> shipping option -> payment attempt -> verified payment -> supplier success -> delivered; per step count, drop-off, segment and cohort.
5. **Product / SKU Performance:** view rate, CVR, AOV, units, net sales, return/cancellation rate, COGS, landed supplier cost, dynamic shipping, fees, discounts, attributable CAC, gross profit/contribution by SKU/variant, ABC classification, stock/sell-through.
6. **Supplier & Logistics:** provider, linked SKU, quote freshness, stock latency, order acceptance, supplier charge, supplier fulfillment failures, transit days p50/p90, on-time delivery, delivery region, disputes, loss/return cost and exception heatmaps.
7. **Orders / Payments:** every state transition, timestamp, gateway intent, authorized/captured/refunded status, ledger entries, supplier order/payment reference, tracking, settlement/payout reconciliation; fraud/chargeback exceptions without exposing sensitive card data.
8. **Financial & Unit Economics:** GMV vs gross/net sales vs realized payout vs contribution profit vs overhead-adjusted net profit; taxes, discount, COGS, shipping, gateway fees, FX, customs/duties, ad spend, refunds, chargeback losses, reserves and cash runway.
9. **Marketing Attribution:** channel/campaign/ad set/ad/creative/placement, UTM, funnel and value, platform-reported vs independently observed attributed sales, first/last-touch rules, blended CAC, ROAS, MER, creative fatigue, incrementality uncertainty.
10. **Customers / Cohorts:** first vs returning, cohort retention, purchase frequency, AOV, gross/estimated customer LTV (do not claim causal accuracy), RFM segmentation, repeat behavior, refund history and privacy-safe segments.
11. **Experiments / Site Engineering:** hypothesis, page/template version, feature flag, variant exposure, test population, click/conversion/performance, minimum detectable effect, test duration, rollback and data significance/certainty.
12. **AI CEO Decision Audit:** opportunity evidence, product recommendation and store chosen, expected margin and assumptions, confidence, policy checks, who/what acted, tool errors, code commits, cost and verification, realized outcome, counterfactuals when available.
13. **Reliability / Ops:** site availability, page latency, Core Web Vitals, checkout webhook success, payment reconciliation lag, supplier error rates, queue backlog, task retries, data-freshness SLA and incident log.

### 14.3 Mandatory granular drill-down dimensions
- **Commerce:** store, brand, domain, country, region, currency, category, product, SKU/variant, supplier, order, order item, buyer lifecycle, fulfillment provider, warehouse/origin and carrier.
- **Funnel:** device type, browser, OS, language, referral, UTM source/medium/campaign/content/term, landing page, experiment, date/hour, promotion/discount code.
- **Marketing:** channel, ad account, campaign, ad set, ad, creative version, placement, audience segment (privacy safe), attribution window/model.
- **Financial:** booking vs settlement date, transaction currency, functional currency, FX rate/time/source, tax component, payment instrument type (non-sensitive), payout batch, direct/allocated expense.
- **Automation:** AI agent, task, parent job, prompt/version reference, data source, policy tier, approval, tool/provider operation, deployment/version, outcome and rollback reference.

Every aggregate should drill down to underlying authorized individual records where recorded; not invent finer granularity than available. Use row-level permissions and PII minimization.

### 14.4 Core definitions and formulas (machine-tested)
- `Conversion Rate = sessions with verified purchase / eligible sessions` (make session window, bot filters, consent exclusions explicit; distinguish orders from purchasing sessions).
- `AOV = net merchandise revenue / paid orders` (specify treatment of shipping, returns, taxes and cancellations).
- `Gross Merchandise Value`, `Gross Sales`, `Net Sales`, `Captured Payment`, `Payout` are distinct; expose reconciliation.
- `Contribution Profit = net earned revenue excl. collected indirect tax - actual supplier product cost - supplier shipping/handling - payment/FX/platform fees - merchant-funded taxes/duties - discounts not already netted - attributable marketing - realized/estimated refund, chargeback and return costs`. Avoid double-counting rebates and discounts.
- `Contribution Margin = contribution profit / net earned revenue`; `ROAS = attributed revenue / reported ad spend`; `MER = net revenue / total marketing spend`. Mark attribution uncertainty and what spend is excluded.
- `CAC = acquisition spend / attributable new customers` by defined attribution assumptions; `LTV` model derived from historical cohorts with confidence and return data.
- `Break-even CAC = pre-acquisition contribution per incremental acquired customer` under stated assumptions, not an observed statistic.
- `On-Time Delivery = delivered orders at or before promised arrival / eligible delivered orders`, plus breach count for undelivered late orders separately.
- Recognize source-system clocks, currency conversions, time zone and refund lag. All percentages and rates denominator-verified in tests.

### 14.5 Ingestion, warehouse and data correctness
- **Event taxonomy:** first-party server events for catalog/order/payment/fulfillment/return/agent actions and consent-respecting client events for sessions/product views/cart/checkout.
- **Provider imports:** signed payment webhooks + PSP settlement reports, CJ API orders/tracking/prices, ad platforms via authorized APIs, carrier exceptions and accounting records.
- **Storage model:** immutable raw events -> validated normalized fact tables `fact_order_item, fact_payment_event, fact_supplier_purchase, fact_shipping_event, fact_ad_cost, fact_site_event, fact_agent_action, fact_experiment_exposure`; dimensions `dim_store, dim_product, dim_variant, dim_supplier, dim_campaign, dim_device, dim_time, dim_country, dim_currency`.
- Use Postgres initially with materialized aggregates; add ClickHouse/columnar warehouse only as data volume dictates. Implement schema registry, deduplication, watermark/late arrival handling, store-local time zones, reconciliation jobs, bot/duplicate filtering, lineage and data freshness labels.
- **Accuracy gates:** never mark a sale paid because browser returned success; never count an order as supplier-fulfilled until provider confirmation; never equate ad platform reported revenue with independently verified sales; distinguish estimated and settled supplier cost.
- **Data security:** pseudonymous analytics where feasible, privacy/consent enforcement, data minimization, retention policy, encryption and role-scoped exports.
- **Export and query:** CSV/XLSX/PDF/JSON; saved reports; filterable multi-column pivots; custom metrics/query builder with safe semantic-layer grammar; scheduled digests and event-driven anomaly alerts.

### 14.6 Proactive AI owner actions triggered by reports
The AI CEO evaluates reports on durable schedules + material events. Every detection creates an **evidence-backed case** with trigger, confidence, affected records, cost/profit impact, recommendation, authorized immediate action, verification task and stop criteria:
- Product conversions collapse on mobile -> inspect browser/device regressions, create tested safe UI patch, canary and revert if CVR/latency worsen.
- Paid product has supplier price jump -> recalc net contribution; pause/reprice listing within rules before new orders.
- High traffic / low conversion by locale -> review offer, speed and shipping; A/B test and track cohort.
- Ads spend above profitable CAC threshold -> reduce/pause within authorized budget.
- Supplier on-time p90 worsens -> hold new promotions, choose verified supplier alternative, communicate truthful ETA.
- Refund spikes for size/quality -> investigate compliant listing accuracy or unlist risky SKU.
- Improving contribution at one store vs another -> shift **pre-authorized** experiment capacity, not unlimited financial spend.
- Payment settlement mismatches supplier expense -> freeze risky automation, create reconciliation case, notify owner.

### 14.7 Acceptance tests
- Correct reconciliation from customer payment -> merchant order -> supplier purchase -> shipment -> refund -> settlement -> realized contribution with no duplicate counts.
- Per-store, per-product and per-order drilldown totals match portfolio aggregates under refunds, partial refunds, currency effects and time-zone cutovers.
- Event ingestion retries and out-of-order webhooks preserve exactly-once effects, unique source identity and lineage.
- Campaign attributed revenue vs actual verified orders clearly differentiated.
- AI CEO proactively detects injected profitability/checkout/supplier anomalies and safely initiates appropriate permitted actions **without any user prompt**.
- Dashboard reflects update lag and source status; fails closed to `unknown` instead of fabricated zero/estimated truth.
- Access-control test ensures cross-store PII, credentials, order data and AI memory never leak across stores.

### 14.8 Delivery sequence
1. **Foundation:** event instrumentation, state machine, verified payment/supplier order ledger, business metric definitions, raw/normalized store-isolated data.
2. **High-value reporting:** live store/order/financial/product/supplier dashboards, cost accuracy, payouts and exceptions.
3. **Growth analysis:** funnels, customer cohorts, marketing attribution, keyword/creative tests, saved custom dashboards.
4. **AI CEO intelligence:** automatic cross-dimensional anomaly diagnosis, recommendations, trusted independent execution and post-action ROI.
5. **Enterprise features:** robust historical segmentation, scheduled exports, semantic query builder, multi-country FX, SLA/real-time observability and forecasting.

**Do not claim feature parity before tests and production data source verification.** High-end functionality requires substantial engineering beyond the dashboard UI alone.

## 15. Universal Multi-Supplier Mandate (2026-11-07 owner override)

**This supersedes any earlier first-CJ or CJ-specific dependency assumptions.** Build a provider-agnostic Supplier Hub supporting owner-supplied supplier URLs, official APIs, OAuth/API keys, documented MCP, B2B EDI/SFTP/catalog feeds and **only explicitly permitted** browser account assistance. Provider capability and access must be validated per account and country. Shopify/WooCommerce/Wix/AutoDS are not dependencies of our custom commerce backend. CJdropshipping is optional. Never claim login alone confers autonomous ordering/payment. At least two independent supplier adapter probes and multi-vendor fulfillment/fee/returns tests are required for universal-integration acceptance.

See [Universal Supplier Integration V2](./UNIVERSAL_SUPPLIER_INTEGRATION_V2.md) and the owner-supplied single-file Muse Master Plan V2.0 for provider matrix, adapter SDK, account-consent workflow, 23 new supplier work items and 35 new tests. Preserve all explicit consent, API permission, money caps and no-CAPTCHA/OTP bypass requirements.
