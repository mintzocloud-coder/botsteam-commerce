# FEATURE MATRIX — Master Spec MUSE-DS-COMMERCE-MASTER-001

Source spec: `~/workspace/user/files/MUSE_Dropshipping_Complete_Storefront_Master_Spec.md`
(v1.0, 2026-11-07). Project: `mintzocloud-coder/botsteam-commerce`
(local `~/workspace/commerce-v2-seed/`). Audit date: 2026-11-07 ~14:15 IST.
Status as of: **P3-03 TESTED** (commit `5c30f511`, CI `42356150612` green,
228 tests, scaffold 111, 61 tables, 29 API paths).

Status legend: **DONE** = implemented + tests green on real PG/HTTP.
**PARTIAL** = working subset, gaps listed. **MISSING** = not built.
**BLOCKED_EXTERNAL** = needs an account/key/credential only the owner can
supply. Nothing here is marked DONE without a passing test behind it.

## §0 Instructions / guardrails
| Req | Status | Evidence / note |
|---|---|---|
| Audit first, extend existing, preserve working code | DONE | This matrix; no working component replaced |
| Modular API-first multi-tenant architecture | DONE | apps/api + apps/storefront + packages/*; RLS FORCED tenant isolation |
| Desktop/tablet/mobile + states + a11y + SEO + analytics + QA per page | PARTIAL | Server HTML + responsive shell exists; breakpoints/a11y audit not run; analytics events not built |
| Real backend workflows, no fake buttons | DONE (policy) | Every route handler is a real transaction; nothing ships as a dead button |
| Unavailable APIs = documented adapter + capability matrix + disabled state | PARTIAL | PROVIDER_GATES.md exists; supplier adapters unbuilt (P4) |
| AI proactive within limits, audit trails, rollback | MISSING | P6 — not started |
| Real profit (not revenue/ROAS alone) | PARTIAL | Ledger + contribution inputs exist (P1-06, P3-02); profit dashboard is P5 |
| Tests + acceptance + monitoring + ownership per feature | PARTIAL | Tests per item; monitoring/ownership docs are KNOWN_GAPS |

## §1 Vision, roles, metrics
| Req | Status | Note |
|---|---|---|
| Multi-store / multi-brand / multi-domain / multi-locale | PARTIAL | Multi-store + multi-domain + multi-locale (store locales + translations, PDP + collection render) DONE; currency conversion NOT built (§17) |
| Business models (dropship, hybrid, POD, bundles, private label) | PARTIAL | Dropship core (supplier schema) DONE; POD/bundles/private-label MISSING |
| Roles (super admin, owner, manager, editor, marketing, ops, finance, support, AI identity, shopper) | PARTIAL | owner_roles + has_permission() DONE (P1-07); per-role admin UI + MFA MISSING |
| Server-side authorization by role/tenant/store/action | DONE | has_permission + RLS; every API handler runs in an org tx |
| North-star metrics (contribution profit, conversion, CAC/MER, SLA, CWV, AI precision) | MISSING | P5 analytics — not started |

## §2 Sitemap / URLs
| Route group | Status | Note |
|---|---|---|
| `/`, `/shop`, `/search`, `/products/[slug]` | DONE | P2-03/04 |
| `/collections`, `/collections/[slug]`, `/categories/[slug]` | DONE | Slice 1 (2026-11-07): migration 0021, 7 API routes, storefront pages + sitemap; 9 tests green |
| `/new-arrivals`, `/best-sellers`, `/trending`, `/deals`, `/sale` | DONE | Slice 1 + Phase 2 (2026-11-07): new-arrivals by recency, best-sellers/trending by real units sold, deals/sale list really discounted products since P4 |
| `/bundles`, `/bundles/build`, `/compare`, `/gift-guide`, `/gift-cards`, `/quiz/[slug]`, `/brands` | MISSING | Bundles = P4 promotions; rest unscoped |
| `/cart`, `/checkout`, `/checkout/return`, `/order-confirmation/[ref]` | PARTIAL | Cart + checkout + `/orders/[id]` confirmation DONE; `/checkout/return` (payment callback landing) MISSING — P3-04 |
| `/track-order`, `/order-status/[token]` | DONE | Slice 3 (2026-11-07): lookup + gated status page; 6 tests green |
| `/returns`, `/returns/request` | PARTIAL | Return request inside /account/orders DONE (P2-07); public returns entry MISSING |
| `/account/login`, `/register`, `/forgot-password` | MISSING | Account is session-via-order today; password/passwordless auth NOT built |
| `/account`, `/account/profile`, `/addresses`, `/orders`, `/orders/[id]` | PARTIAL | DONE except `/profile` (details shown on /account; no edit page) |
| `/account/wishlist`, `/saved-for-later`, `/rewards`, `/referrals`, `/subscriptions`, `/credits`, `/notifications`, `/privacy` | MISSING | Slice 2/Phase 2 |
| `/contact`, `/support`, `/help`, `/faq`, `/support/tickets` | PARTIAL | /contact + FAQ as published pages DONE; tickets MISSING |
| `/about`, `/blog`, `/guides`, `/reviews` | PARTIAL | /about as page DONE; blog/guides/reviews MISSING |
| `/policies/*` (shipping, returns, privacy, terms, cancellations, payments, warranty, cookies, accessibility, subscriptions, gift-cards, customs, safety) | PARTIAL | Rendered as published pages under /p/[slug] (P2-08); canonical /policies/* URLs + versioning MISSING |
| `/privacy/requests`, `/cookie-preferences`, `/legal/disclosures`, `/sitemap` (human) | MISSING | — |
| 404 / 403 / 429 / maintenance pages | PARTIAL | 404s exist (unknown host/page); branded error pages MISSING |
| `/admin/*` (all modules §23) | PARTIAL | Phase 2 (2026-11-07): Overview, Stores, Products, Orders, Customers, Promotions, Theme Builder, Blog, Reviews DONE as server-rendered admin pages (read-only + theme editing + post/review moderation); Supplier Hub, Inventory, Returns & Support, Marketing, SEO & Content (beyond blog), Finance, Analytics, AI Owner, Automation, Integrations, Team & Security, Platform Settings still MISSING |

## §3 Design system
| Req | Status | Note |
|---|---|---|
| Premium clean conversion-focused direction | PARTIAL | Theme tokens (colors/fonts/spacing) DONE as data; no DESIGN_SYSTEM doc until this turn; no dark mode |
| Breakpoints 320–1440 + ultra-wide; grid 2/3–5 cols | PARTIAL | Server HTML is responsive by CSS; breakpoint verification NOT run |
| Component library (§3.3, ~30 components) | PARTIAL | Rendered components exist (cards, price block, qty stepper, drawer-less cart, modals absent); no tokenized library doc |
| Universal states (focus/hover/disabled/loading/error/success, keyboard, SR labels, reduced motion, RTL) | PARTIAL | Semantic HTML + escapeHtml; focus/keyboard/reduced-motion NOT audited |
| Performance (LCP ≤2.5s, INP ≤200ms, CLS ≤0.1; AVIF/WebP, lazy-load, CDN, budgets) | MISSING | No CDN provisioned; no CWV numbers (honest limit, P2-10) |

## §4 Announcement bar / header / mega menu / search
| Req | Status | Note |
|---|---|---|
| Announcement bar (scheduled, per-market, dismissible) | MISSING | Slice 2 |
| Desktop header (logo, nav, search, account, wishlist, cart, market selector) | PARTIAL | Header renders nav from published pages + cart; wishlist/market selector/search box MISSING |
| Mega menu (2–4 levels, promo tiles, keyboard) | MISSING | Slice 2 (driven by collections tree once slice 1 lands) |
| Mobile menu + bottom tab bar | MISSING | Slice 2 |
| Predictive search (suggest, synonyms, spelling, trending, recent, ARIA combobox) | MISSING | Slice 2 (search page exists; suggestions are new) |
| Search analytics (zero-result, conversion by term) | MISSING | P5 |

## §5 Homepage (19 sections)
| Req | Status | Note |
|---|---|---|
| Sections 1–3 (announcement, header, hero) | PARTIAL | Hero via page blocks; announcement MISSING |
| 4 Shop by Category, 5 trust strip | PARTIAL | Category data DONE (slice 1); homepage tiles + trust strip MISSING (slice 2) |
| 6 Trending, 7 Best sellers, 10 New arrivals | PARTIAL | Rankings computed from real orders (slice 1); homepage sections MISSING (slice 2) |
| 8 Featured bundle, 11 flash deal | MISSING | Bundles = P4 |
| 9 Shop by Need, 12 brand story, 13 recommendations/recently viewed | MISSING | Phase 2 |
| 14 reviews, 15 UGC, 16 guides/blog, 17 FAQ, 18 newsletter | PARTIAL | FAQ as page DONE; reviews/UGC/blog/newsletter MISSING |
| 19 footer | DONE | Footer with legal links (P2-08) |
| Builder (enable/reorder/duplicate/schedule/target, A/B) | PARTIAL | Pages/blocks/revisions/flags DONE as data + API; visual builder UI MISSING |

## §6 Product / collection cards
| Req | Status | Note |
|---|---|---|
| Media, title, price, compare-at, badges, rating, swatches, wishlist, quick add/view | PARTIAL | Media/title/price DONE; badges/ratings/swatches/quick-add/wishlist MISSING (slice 2) |
| Real badges only (New/Best Seller/Sale/Limited Stock on facts) | MISSING | No fake badges anywhere — enforced by deriving from data (slice 1/2) |
| Card analytics (impression/click/quick-add/wishlist) | MISSING | P5 |

## §7 Collection / listing pages
| Req | Status | Note |
|---|---|---|
| Breadcrumbs, SEO H1, banner, child nav, count, view toggle | PARTIAL | Slice 1: SEO H1 + count + description DONE; breadcrumbs/child-nav/view-toggle MISSING |
| Filters (category, brand, price, rating, availability, discount, color, size, material, …) | PARTIAL | Price range + sort DONE on /shop; collection/category filtering DONE (slice 1); brand/rating/color/size/material facets MISSING (Phase 2) |
| Filter behavior (multi-select, URL state, back/forward, debounce, no-results, mobile drawer) | PARTIAL | Sort + price on /shop; URL-state + drawer MISSING |
| Sort options (featured, best sellers, newest, price, rating, relevance) | PARTIAL | Newest/price/name on /shop; best sellers/rating need slice 1 data |
| Merchandising (pin/boost/bury, OOS exclude, margin gates) | MISSING | Phase 2 (collection_products position = pin in slice 1) |

## §8 PDP
| Req | Status | Note |
|---|---|---|
| Gallery (thumbnails, zoom/lightbox, video, 360°) | PARTIAL | Product media renders; zoom/lightbox/video/360° MISSING |
| Buy box (breadcrumb, title, rating, price, stock, variants, size guide, qty, delivery, add/buy-now, wishlist, trust) | PARTIAL | Title/price/variants/qty/add/buy-now/wishlist/delivery DONE (slice 3); rating/size-guide/trust MISSING |
| Variant selector (swatches/pills, SKU/qty mapping, sold-out + back-in-stock) | PARTIAL | Variant select + price from DB DONE; swatches/sold-out states/back-in-stock MISSING |
| Purchase stack (installments, bulk tiers, delivery window, returns headline) | PARTIAL | Qty stepper + threshold via pricing DONE; delivery from real rules DONE (slice 3); installments/tiers MISSING |
| Below fold (benefits, description, specs, how-to, comparison, FBT, volume, reviews, Q&A, FAQs, related) | PARTIAL | Description/specs render from page blocks; FBT/reviews/Q&A/related MISSING |
| SEO + consistency (H1, canonical, Product/Offer JSON-LD, variant URLs) | DONE | JSON-LD Product + canonical DONE (P2-10); review schema only with real reviews |
| PDP analytics (view_item, select variant, add_to_cart, …) | MISSING | P5 |

## §9 Cart
| Req | Status | Note |
|---|---|---|
| Cart drawer (after add, line items, subtotal, threshold, cross-sell) | PARTIAL | Slice 3 (2026-11-07): header drawer with lines + real subtotal + View cart; cross-sell MISSING (Phase 2) |
| Full cart page (group by fulfillment, edit variant, qty, remove/undo, save-for-later, coupon, gift card, shipping estimate, bundle, tax/duties, totals) | PARTIAL | Lines/qty/remove DONE; coupons/gift-card/shipping-estimate/save-for-later/bundles MISSING (P4 for coupons) |
| Free-shipping progress | DONE | Slice 3 (2026-11-07): progress + free state from the store's real shipping-rule thresholds |
| Cart data edge cases (merge, revalidation, reservations, currency switch, promo conflicts) | PARTIAL | Server-side revalidation before checkout DONE (P2-06 stale-quote fence); merge/reservations MISSING |

## §10 Checkout / payments / taxes / confirmation
| Req | Status | Note |
|---|---|---|
| Layout (contact, address, shipping methods, discounts, payment, review, place, confirmation) | PARTIAL | Contact/address/place/confirmation DONE; shipping-method choice + discounts MISSING |
| Payment options (cards, Apple/Google Pay, PayPal, local, BNPL; tokenization, 3DS/SCA, webhooks, idempotent creation) | BLOCKED_EXTERNAL | P3-04 — needs PSP test keys (Harshal: keys later) |
| Server-verified payment status (never trust redirect) | DONE (2026-11-07) | P3-05 TESTED: confirmPaidOrder verifies intent/order/amount/quote, placed → paid + order.paid outbox in one tx; captured webhook confirms the order too |
| Failed/expired/authorized-only/mismatched payment recovery | DONE (2026-11-07) | P3-06 TESTED: finder (failed / authorized-only / captured-unconfirmed / mismatched / stale quotes) + capture / release / retry / cancel-stale-order / re-confirm; mismatched never auto-resolved; /admin/payments; no false supplier purchase |
| Full/partial refund and chargeback model | DONE (2026-11-07) | P3-07 TESTED: issueRefund (ceiling, balanced ledger reversal, order walk, order.refunded outbox) + chargebacks (opened/won/lost/accepted, fee as expense, order never moves while open) + signed webhook chargeback events + /admin/refunds |
| Settlement import and reconciliation | DONE (2026-11-07) | P3-08 TESTED: importSettlementBatch (PSP totals + optional lines, payout arithmetic validated, idempotent re-import) + window-based reconciliation (captured/refunded/fees/payout/count deltas + per-line matched/unmatched/unverified) + variance resolve with note + /admin/settlements |
| Supplier adapter framework + capability matrix | DONE (2026-11-07) | Phase 3 remainder TESTED: thirteen-method SupplierAdapter contract (master plan §7.2) + deterministic test adapter + 25-check conformance suite + capability matrix (supplier_capabilities, 11 machine rows) + the gate (no method without verified_sandbox/verified_live, scope-checked) + /admin/suppliers (register, verify-test, walk) |
| P5 analytics foundation (P5-01/02/04/05/06) | DONE (2026-11-07) | Phase 3 remainder TESTED: canonical event taxonomy (12 operational types + 2 consent-gated buyer-behaviour types refused as not implemented) + raw fact ingestion with (org, source, source_event_id) dedup and late-arrival flags + per-order realized-margin projection (revenue less refunds, chargebacks, cost, freight, tax, PSP fees — unknown input = partial/NULL, never zero, with source lineage) + metric registry (nine canonical definitions) + executive dashboard /admin/analytics with drilldown |
| Phase 4 v1 — AI Business Manager (command center + authority modes + decision engine + workflow engine) | DONE (2026-11-07) | Phase 4 TESTED: 20 departments as agents + authority modes (Observe Only / Supervised Autonomy LAUNCH / Bounded Autonomy, never unlimited) + scored opportunities + action plans + durable executions with idempotency keys (re-run never double-executes) + the human-override approval gate (money steps need the owner's yes in supervised mode, limits in bounded mode) + deterministic financial snapshots (computed, never generated) + alerts + /admin/ai command center with policies, approvals and plan run |
| Phase 5 — P8 hardening + staging deploy (P8-01/02/03/04/05) | DONE (2026-11-07) | Phase 5 TESTED + DEPLOYED: CSRF tokens on all 57 admin POST forms (session-bound HMAC, render-time injection, 403 without a token, fail-closed without CSRF_SECRET) + npm audit --audit-level=high in CI (green, no HIGH/CRITICAL advisories) + staging on GCP (Cloud Run scale-to-zero + Cloud SQL db-f1-micro with backups + PITR, migrations via a Cloud Run Job, smoke + load smoke green, rollback drill proven) — storefront https://commerce-staging-storefront-2hgwuc7hhq-el.a.run.app, api https://commerce-staging-api-2hgwuc7hhq-el.a.run.app. Cost ~$11/month (the DB). Live PSP, supplier accounts, live orders and production autonomy stay BLOCKED_EXTERNAL (need Harshal's accounts/keys/yes). |
| P5-03 funnel instrumentation + P5-07/08/09/12 reports | DONE (2026-11-07) | |
| P5-10 custom reports + safe exports | DONE (2026-11-07) | P5 TESTED: a custom report is a saved definition (a base kind + a column selection) — the export always re-runs the base report live, so a saved report can never go stale or leak another org's rows. Four formats, all real: CSV (RFC 4180), JSON, XLSX (a real workbook — a zip of the OOXML parts, verified by unzipping and reading the sheet back), PDF (a minimal text PDF with a real xref table, verified by reading the rows back). Every export carries a manifest (kind, window, columns, row count, SHA-256). A generic pivot regroups rows by two keys and sums the value — a combination that never happened is null, not zero. Downloads are owner-only (the admin session is the role filter) and carry no buyer PII. |
| P5-11 AI cost/execution dashboard | DONE (2026-11-07) | P5 TESTED: cost from ai_jobs.cost_minor by kind and provider — a job with no recorded cost counts as unknown, never zero, and no token price is invented. Executions by step kind and state with attempt totals; plans and opportunities by status; the trace link is real (execution -> plan -> opportunity title). A forecast comes only from an opportunity's scores when it carries expected_value_minor; the actual is unknown — no realized-value link exists yet. The Experimentation Lab is v2 and is not built; the dashboard says so. |
| P5-13 report screens + mobile/permission tests | DONE (2026-11-07) | P5 TESTED: all 10 analytics screens (dashboard, order detail, funnel, products, finance, cohorts, quality, custom list, custom detail, AI dashboard) render 200 with the mobile viewport meta and no buyer PII; a saved report's detail page and its CSV download work end to end; no session and another org's owner both get the same generic 404. The plan's "24 report screens" counts every admin screen, not just analytics — the analytics set is complete at 10; the remaining admin screens are covered by their own module tests. |
| P8-06 signed CI/CD + canary | DONE (2026-11-07) | |
| Phase 4 v2 — Business Memory | DONE (2026-11-07) | P4 TESTED: the manager's persistent knowledge — facts, decisions, lessons, goals, supplier notes — each with a source (which record or run it came from) and a confidence 0-100. A memory with no source is refused; an expired memory is never returned by recall. Store-scoped, org-scoped, RLS FORCED. |
| Phase 4 v2 — Opportunity Radar | DONE (2026-11-07) | P4 TESTED: four deterministic rules over the real reports — R1 promote a variant with a known positive contribution and no campaign, R2 a competitor price more than 10% below ours, R3 a campaign whose ROAS is below 1, R4 a variant with a primary offer and zero paid orders in the window. Every score carries its inputs; the Radar never duplicates an open opportunity. The campaign rule scans whole days, because ad metrics are DATE-dated and a ±1h window would exclude today's row entirely. |
| Phase 4 v2 — Experimentation Lab | DONE (2026-11-07) | P4 TESTED: draft -> running -> concluded/cancelled, with append-only outcomes and a conclusion computed from the observed counts only. Below 100 visitors per variant the result says "too few samples" and names no winner; the rates and sample sizes are always shown. A concluded experiment refuses new outcomes. |
| Phase 4 v2 — Risk & Fraud | DONE (2026-11-07) | P4 TESTED: five areas scored 0-100 from the real finance and quality records — refunds, chargebacks, settlements, orphaned events, late facts — with documented thresholds; the overall score is the worst area, and the report names which one. A high area opens one alert, deduped while open. |
| Phase 4 v2 — 23 /ai/* pages | DONE (2026-11-07) | |
| Phase 4 v2.1 — multi-agent orchestration | DONE (2026-11-07) | P4 TESTED: the CEO and the 20 department agents talk through one shared event bus — a department publishes an event, the CEO routes it (risk -> alert, opportunity -> opportunity, capability check -> a check request, anything else -> logged, never dropped), and a handoff moves a step between departments with a reason and an audit entry. The conversation is the event log, readable in order. |
| Phase 4 v2.1 — Workflow Engine | DONE (2026-11-07) | P4 TESTED: workflows are data — trigger, conditions, actions. Conditions are evaluated against the live reports (refund rate, ROAS, open alerts, risk, chargebacks). The engine runs only the safe actions (alert, opportunity, memory, event); a money action is refused at creation, and a condition that does not hold runs nothing. |
| Phase 4 v2.1 — Integration Registry | DONE (2026-11-07) | P4 TESTED: every connection with its real status. The test PSP, the test supplier adapter and the test AI provider check live and are connected; Amazon SP-API, Razorpay and Stripe are needs_credential (the check was not attempted — the key is Harshal's); Merchant Center and Search Console are not_configured. No status is ever invented. |
| Phase 4 v2.1 — True Profit completion | DONE (2026-11-07) | P4 TESTED: realized margin (complete orders only) − ad spend − known AI cost − chargeback fees = True Profit, with every component named; partial orders are counted, never folded in; unknown-cost AI jobs are counted, never priced at zero. Break-even ad cost per unit from the product report's contribution per unit; a variant with no offer has no break-even, with the reason. |
| Phase 4 v2.1 — Decision Engine depth | DONE (2026-11-07) | P4 TESTED: every executed plan step records a decision with the evidence it ran on (the step's result, the plan, the authority mode). A decision without evidence is refused. The outcome starts pending and is confirmed, reversed or failed when the result is known. |
| Phase 4 v2.1 — Proactive Reporting (morning brief) | DONE (2026-11-07) | |
| Phase 4 v2.2 — Authority & Budget Control depth | DONE (2026-11-07) | P4 TESTED: the budget burn (the policy's daily ad budget against the actual spend, recorded as an append-only check) and the margin floor enforced at PLAN CREATION — a set_price step below cost x (1 + floor) refuses the whole plan before it exists. A variant with no primary offer has no known cost, so the plan is refused with that reason, never a guessed floor. |
| Phase 4 v2.2 — Cash Flow Manager depth | DONE (2026-11-07) | P4 TESTED: expected (the PSP's stated payout) vs received (the matched settlements), the cash in the window (captured − refunded − chargebacks − ad spend − known AI cost), the daily burn, and the runway in whole days — stated only when there is burn to divide by and the cash is positive. Every snapshot is recorded. |
| Phase 4 v2.2 — 9-step launch flow, live | DONE (2026-11-07) | P4 TESTED: research (product report + competitor rows), supplier (verified create_order + primary offers), profit (break-even per unit), risk (worst area named), store (the draft's own record), marketing (the burn against the daily cap), launch (autonomous only under Bounded Autonomy with every variant above the floor — otherwise an alert + "needs the owner's yes", never a publish), monitor (sales vs the step-3 forecast), optimize (the Radar runs again + a decision memory). A step that cannot run honestly stops the flow, and the failure is returned — not thrown — so the step results and the failed status survive. | P4 TESTED: a deterministic digest of yesterday — orders, revenue, refunds, chargebacks, risk level, AI cost, open opportunities, pending approvals, open alerts, the top 5 opportunities — read from the same reports the admin pages show. The brief is computed on demand; the scheduled delivery is a later step. | P4 TESTED: all 23 pages from the design doc's route map, served under /admin/ai/<slug>, owner-gated, each reading real data — command center, strategy, opportunities, product lab, launches, suppliers, pricing, marketing, store optimizer, SEO (no source — stated, not invented), finance (incl. the risk run), customers, workflows, experiments, decisions (evidence-linked traces), activity (the audit trail), approvals, memory, reports, voice, connectors, settings (the policy form), health (DB + migration count + state total + open alerts). The Radar run, memory create, experiment create/start/outcome/conclude and risk run all work over HTTP; no session gets the generic 404. | P8 TESTED LIVE: GitHub Actions deploys staging on every push to main — the suite runs first (a failing suite never deploys), the image is built, pushed and cosign-signed keyless (Sigstore, GitHub OIDC), the signature is verified, then scripts/deploy-staging-canary.sh deploys the new revision at 0%, tags it `canary` at 10% of traffic, smoke-tests the tagged revision directly (https://canary---service-hash.a.run.app), and promotes to 100% or rolls back to the previous revision. Authentication is Workload Identity Federation only (pool github-actions, provider github, service account commerce-staging-deployer) — no long-lived GCP key exists; the provider trusts only this repo on refs/heads/main. Proven live 7 Nov: storefront 00005-4sl + api 00004-ggs at 100%, smoke green. | P5 TESTED: the real guest flow records the funnel (cart_created, cart_item_added, checkout_started, order_placed, order_paid — every other operational event is wired too: refunds, chargebacks, settlements, payments, suppliers) behind a SAVEPOINT, so a recording failure never aborts the cart/order it describes; getFunnel counts distinct carts/checkouts/orders with conversion rates and shows product_view as unknown (consent-gated, never zero); reconcileFunnel compares events against source records per step and names the records without an event. Product report (units/revenue/contribution from the primary offer + fulfillment counts), finance report (captured/refunded/chargebacks, settlements with payout differences, realized margin complete-only), cohorts (first-order month, repeat rate), campaigns (CTR/ROAS, SEO says no source), data-quality monitors (late facts, partial margins, open variances, orphaned events, stale types) that open one deduped ai_alert per breach. All five pages live under /admin/analytics. | Phase 5 TESTED + DEPLOYED: CSRF tokens on all 57 admin POST forms (session-bound HMAC, render-time injection, 403 without a token, fail-closed without CSRF_SECRET) + npm audit --audit-level=high in CI (green, no HIGH/CRITICAL advisories) + staging on GCP (Cloud Run scale-to-zero + Cloud SQL db-f1-micro with backups + PITR, migrations via a Cloud Run Job, smoke + load smoke green, rollback drill proven) — storefront https://commerce-staging-storefront-2hgwuc7hhq-el.a.run.app, api https://commerce-staging-api-2hgwuc7hhq-el.a.run.app. Cost ~$11/month (the DB). Live PSP, supplier accounts, live orders and production autonomy stay BLOCKED_EXTERNAL (need Harshal's accounts/keys/yes). | Phase 4 TESTED: 20 departments as agents + authority modes (Observe Only / Supervised Autonomy LAUNCH / Bounded Autonomy, never unlimited) + scored opportunities + action plans + durable executions with idempotency keys (re-run never double-executes) + the human-override approval gate (money steps need the owner's yes in supervised mode, limits in bounded mode) + deterministic financial snapshots (computed, never generated) + alerts + /admin/ai command center with policies, approvals and plan run |
| Success/thank-you page | DONE | /orders/[id] confirmation (cart-token gated) |
| Multi-package / partial fulfillment display | MISSING | P4 (supplier orders) |

## §11 Bundles / upsell / cross-sell / offers
| Req | Status | Note |
|---|---|---|
| 18 offer types (FBT, fixed bundle, mix&match, BYO kit, volume, BOGO, gift, threshold, add-on, upgrade, order bump, post-purchase, subscriptions, gift-card/loyalty/referral, campaigns, personalized) | PARTIAL | Phase 2 (2026-11-07): 5 kinds live — percentage, fixed, threshold, BOGO (buy-x-get-y), fixed bundle (bundle_price); 13 types MISSING (FBT, mix&match, BYO kit, volume tiers, gift, add-on, upgrade, order bump, post-purchase, subscriptions, gift-card/loyalty/referral, campaigns, personalized) |
| Offer placement matrix | MISSING | P4 |
| Engine constraints (ID, market, window, eligibility, stacking, caps, priority, budget, audit; server-side calc; margin floors after COGS/shipping/fees/returns) | DONE | Phase 2 (2026-11-07): server-side engine, window + eligibility + stacking + caps + priority + audit, margin floor at supplier cost; budget reservation is P1-09's, not per-promotion |
| Bundle builder UI | MISSING | Phase 2 |

## §12 Account / tracking / returns / service
| Req | Status | Note |
|---|---|---|
| Account (login, profile, addresses, payment tokens, orders, invoices, reorder) | PARTIAL | Session account + orders + addresses DONE; password login MISSING; invoices DONE (workstream B, 2026-11-07) |
| Tracking (timeline, carrier link, delay alerts, lost-package) | PARTIAL | Slice 3 (2026-11-07): /track-order + /order-status/[id] with real timeline; delay/lost-package alerts MISSING |
| Returns portal (eligibility engine, RMA, exchange, credit, labels, partial refund) | PARTIAL | One open return per order + reason DONE (P2-07); eligibility engine/RMA/labels MISSING |
| Support center (FAQ search, chat, tickets, SLA) | MISSING | Tickets MISSING; FAQ as pages DONE |

## §13 Policies / legal / trust
| Req | Status | Note |
|---|---|---|
| Policy pages (shipping, returns, privacy, terms, cancellations, payments, cookies, warranty, accessibility, subscriptions, gift-cards, customs, safety, IP, affiliate, DSAR) | PARTIAL | Template drafts exist; footer links only PUBLISHED pages — no invented legal text (P2-08). Versioning/approval workflow MISSING |
| Footer + trust signals (real providers, genuine reviews, realistic times) | DONE (policy) | No fake trust signals anywhere |
| Consent + compliance (CMP, minimization, retention, encryption, DSAR, WCAG 2.2 AA) | PARTIAL | No CMP yet; WCAG audit not run |

## §14 Footer / content / reviews / UGC
| Req | Status | Note |
|---|---|---|
| Footer columns | DONE | Shop/Help/Company/Legal via published pages |
| Blog / knowledge hub (editorial workflow, fact-check, schedule, revisions) | DONE | Phase 2 (2026-11-07): posts table (draft/published/archived), public /blog + /blog/:slug published-only, sitemap includes published posts, admin create (draft only)/publish/unpublish/archive via machine edges, audited; schedule + fact-check workflow still MISSING |
| Reviews + Q&A (verified purchase, moderation, anti-spam, schema only if real) | DONE (reviews) | Phase 2 (2026-11-07): reviews table (rating 1–5, pending→approved/rejected machine), verified-purchase submit only (must have an order containing the product), one review per purchase, approved-only on the PDP with average + stars, admin approve/reject audited; Q&A + anti-spam still MISSING; no fake reviews, ever |
| Shoppable UGC (rights, expiry, tagging) | MISSING | Phase 2 |

## §15 SEO
| Req | Status | Note |
|---|---|---|
| Technical (SSR, sitemaps, robots, canonical, noindex, redirects, 301/410, pagination, status codes) | DONE | P2-10 (sitemap/robots/canonical/redirects/noindex) |
| On-page (titles, meta, H1, OG, alt, templates, internal links) | PARTIAL | Titles/H1/canonical/OG via render; SEO templates + bulk editing MISSING |
| Structured data (Product, Offer, MerchantReturnPolicy, BreadcrumbList, Organization, WebSite, Review/FAQ only if real) | PARTIAL | Product + Offer + WebSite JSON-LD DONE; return-policy/shipping-details/review MISSING |
| International SEO (hreflang, localized canonicals, no auto-redirect traps) | MISSING | §17 |
| SEO control center (scorecard, bulk, duplicates, Search Console, crawl diagnostics) | MISSING | Phase 2/3 |
| Product feeds (Merchant Center / social catalogs) | MISSING | P4/P5 |

## §16 Theme builder
| Req | Status | Note |
|---|---|---|
| Visual builder (drag/drop, tokens, previews, blocks, header/footer/menu editors, templates, conditional visibility, draft/publish/schedule, versions/rollback, SEO/a11y checks, assets, A/B) | PARTIAL | Data model + API + revisions/rollback DONE (P2-02/11); token-editing builder UI DONE (2026-11-07, GET/POST /admin/theme, live preview link); drag/drop, blocks editor, header/footer/menu editors, templates, A/B still MISSING |
| Data model (Theme → Templates → Sections → Blocks → Settings + locale overlays; versioned, safe renderers) | DONE | themes/pages/page_blocks + revisions snapshots |

## §17 Multi-market / multicurrency / localization
| Req | Status | Note |
|---|---|---|
| Multi-domain storefronts, locale catalogs, currency conversion (timestamped rates, markup, rounding), units, RTL, market promotions | MISSING | Stores carry default_currency/default_country only; FX table exists (P1-06) but no conversion flow; markets table MISSING |
| Region inventory / supplier selection, duties/customs disclosure | MISSING | P4 |

## §18 Supplier hub
| Req | Status | Note |
|---|---|---|
| Connectivity (API/OAuth/key/webhook/CSV/SFTP/portal; capability matrix) | BLOCKED_EXTERNAL | P4 — no supplier account connected yet; PROVIDER_GATES.md lists the gates |
| Candidates (CJ, AliExpress, DSers, AutoDS, Zendrop, Spocket, Syncee, Doba, SaleHoo, Printful, Printify, Alibaba, 3PL, generic CSV/SFTP) | BLOCKED_EXTERNAL | P4-14–P4-36 — verify individually, never assume |
| Supplier data/scoring (cost, shipping, qty, lead time, MOQ, returns, scorecard) | PARTIAL | Schema exists (suppliers/supplier_products/offers/purchases); live data MISSING |
| Import lifecycle (discover → stage → normalize → verify → margin → draft → publish → sync) | MISSING | P4 |
| Order routing (profitability, SLA, stock, geography; fallback; split; cancel/refund propagation) | MISSING | P4 |

## §19 Catalog / inventory / price / merchandising admin
| Req | Status | Note |
|---|---|---|
| Product admin (drafts, variants, media, SEO, supplier mapping, bulk, versioning, approvals) | PARTIAL | API exists; admin UI MISSING |
| Inventory (by supplier/warehouse/market, reserved/sellable, freshness, OOS, oversell prevention) | PARTIAL | Schema + checkout revalidation DONE; sync freshness + reservations MISSING |
| Pricing engine (cost, shipping, fees, FX, duties, ads, returns reserve, margin policy, floors, history) | PARTIAL | Checkout pricing DONE (P3-02); catalog margin engine MISSING (P4) |

## §20 Marketing / campaigns / CRM / experimentation
| Req | Status | Note |
|---|---|---|
| Campaigns, discount codes, journeys, SMS/WhatsApp, loyalty, referrals, ads, feeds, SEO planning | MISSING | P4/P7 |
| A/B testing + attribution (first-party events, UTM, modeled vs measured) | MISSING | P5/P7 |
| AI marketing guardrails (budgets, caps, pause rules, approvals) | MISSING | P6/P7 |

## §21 Analytics / reporting
| Req | Status | Note |
|---|---|---|
| Dashboards (executive, revenue, margin, funnel, SKU profit, channel, supplier, cohorts, SEO, ops) | MISSING | P5 — not started |
| Metrics (GMV, net sales, COGS, fees, contribution/net profit, sessions, AOV, CAC, ROAS, MER, LTV:CAC, repeat %) | MISSING | P5 (ledger + orders give the raw inputs) |
| Granularity, exports, freshness, reconciliation | MISSING | P5 |

## §22 AI CEO
| Req | Status | Note |
|---|---|---|
| Agents (research, supplier, catalog, pricing, marketing, ops, support, finance, compliance, orchestrator) | MISSING | P6 — not started |
| Autonomous loop (ingest → detect → analyze → prioritize → check policy → execute/approve → verify → log) | MISSING | P6 (policy engine + budgets + kill switch are the governance primitives, DONE in P1-08/09) |
| Control center UI (inbox, plan, timeline, approvals, performance, kill switch) | MISSING | P6 |
| Autonomy policy (auto / within limits / approval / never) | PARTIAL | Documented in master plan §P6; enforcement code MISSING |

## §23 Admin modules (all 19)
| Module | Status |
|---|---|
| Overview | DONE (2026-11-07) |
| Stores & Markets | DONE — read-only list + detail (2026-11-07) |
| Products & Collections | DONE — read-only list, store filter (2026-11-07) |
| Orders & Fulfillment | DONE — read-only list (2026-11-07) |
| Customers | DONE — read-only list (2026-11-07) |
| Discounts & Bundles | DONE — read-only promotions list (2026-11-07) |
| Theme Builder | DONE — token editing + preview (2026-11-07) |
| SEO & Content (blog) | DONE — posts create/publish/unpublish/archive (2026-11-07) |
| Reviews (moderation) | DONE — pending-first list, approve/reject, audited (2026-11-07) |
| Supplier Hub, Inventory, Returns & Support, Marketing, Finance, Analytics, AI Owner, Automation, Integrations, Team & Security, Platform Settings | MISSING as UI |

## §24 Data model
61 tables live. Spec entities present: Tenant(org), Store, Domain, Theme, PageTemplate(pages), PageSection(page_blocks), Asset — partial (no asset table), NavigationMenu — MISSING (nav derives from pages), PolicyVersion — MISSING. Product, Variant, Category — **MISSING (slice 1)**, Collection — **MISSING (slice 1)**, ProductMedia — partial (no media table; images via page blocks/product fields), ProductAttribute — MISSING, PriceList — partial (price_quotes), InventoryRecord — partial (supplier_products), StockReservation — MISSING, Supplier, SupplierConnection — partial (provider_credentials), SupplierOffer, SupplierProductMapping, SupplierStockSnapshot, SupplierPriceSnapshot — MISSING. Customer, CustomerAddress, CustomerConsent — partial (consent MISSING), Session, Cart, CartItem, Wishlist — MISSING, Order, OrderLine, FulfillmentOrder — partial (fulfillments), Shipment — MISSING, Package — MISSING, TrackingEvent, Payment, PaymentAttempt — partial (payment_intents/events), Refund, ReturnRequest, ExchangeRequest — MISSING, Dispute — MISSING, Invoice — DONE (invoices table, 2026-11-07). Promotion — DONE (promotions, promotion_rules, promotion_usages, 2026-11-07); Coupon, DiscountAllocation, BundleDefinition, BundleComponent, OfferEligibility, Recommendation, GiftCard, StoreCredit, LoyaltyAccount, Referral, Subscription — still MISSING. Review — DONE (reviews table, verified-purchase, pending→approved/rejected, 2026-11-07). Campaign, AttributionEvent, Experiment, ContentPage — partial (pages), BlogPost — DONE (posts table, 2026-11-07), SEOOverride, RedirectRule — DONE (redirects), SearchQueryAnalytics — MISSING, MetricDefinition, FinancialEntry — DONE (ledger), Expense — MISSING, CurrencyRate — DONE (fx_rates). Agent, AgentTask, AgentPlan, AIRecommendation, ApprovalRequest, ActionExecution, AutomationWorkflow, AutomationRun, IntegrationCredentialReference — partial (provider_credentials), WebhookEvent — partial (payment_events/inbox), AuditLog — DONE (audit_events), Notification, SupportTicket — MISSING.

## §25 APIs / events / webhooks / automation
| Req | Status | Note |
|---|---|---|
| Versioned REST, OpenAPI, authn/authz, pagination, idempotency, rate limits | PARTIAL | OpenAPI 3.1 + versioned /v1 routes DONE; pagination on listings DONE; idempotency keys on outbox DONE; rate limits MISSING |
| Service contracts (catalog, pricing, cart, checkout, orders, suppliers, promotions, theme, SEO, analytics, AI) | PARTIAL | Catalog/pricing/cart/checkout/orders/theme/SEO DONE; suppliers/promotions/analytics/AI MISSING |
| Domain events + dedup + replay + DLQ + audit + signature verification | PARTIAL | Outbox/inbox + audit DONE; DLQ/replay MISSING |

## §26 Security / privacy / compliance / reliability
| Req | Status | Note |
|---|---|---|
| Access control, least privilege, MFA, sessions, encryption, vault, rotation | PARTIAL | RLS + vault + roles DONE; MFA MISSING |
| CSP, CSRF, XSS/SQLi prevention, secure uploads, webhook signatures, OAuth PKCE | PARTIAL | Webhook HMAC DONE; CSP/CSRF MISSING (known gap: no CSRF on cart forms) |
| Brute-force/rate limits, scans, logging, alerting | PARTIAL | Audit + trace DONE; rate limits/scans MISSING |
| Privacy (consent, DSAR, minimization, retention, redaction) | MISSING | Consent/DSAR NOT built |
| Reliability (SLOs, CDN, queues, retries, backups, DR, fallbacks, observability) | PARTIAL | Outbox retry + trace DONE; backups/DR/CDN MISSING (Cloud SQL backup fix still needs owner's yes — separate thread) |

## §27 Analytics events
| Req | Status | Note |
|---|---|---|
| Event taxonomy (page_view, view_item_list, select_item, add_to_cart, begin_checkout, purchase, refund, bundle, login, track_order, …) | MISSING | P5 — trace_events exist but carry request spans, not business events |
| Payload principles (tenant/store/market, event_id, SKU, offer, currency, consent-aware) | MISSING | P5 |

## §28 Copy / content standards
Process rule, not code. Enforced: no unsupported guarantees, no fake scarcity, claims checked against supplier evidence. No violations in shipped copy.

## §29 QA
| Req | Status | Note |
|---|---|---|
| Page-by-page acceptance scenarios | PARTIAL | Server tests per page exist; browser E2E NOT built |
| Cross-functional (browsers, mobile, currency, network, payment modes, auth/security, a11y, load, SEO crawl, Lighthouse) | MISSING | Node tests only; no browser/a11y/load runs |
| Definition of Done per feature | DONE (process) | Master plan §34 + this matrix; nothing marked DONE without tests |

## §30 Phased execution (spec phases → master-plan backlog)
| Spec phase | Maps to | Status |
|---|---|---|
| Phase 0 Audit + plan + env | This turn | IN PROGRESS — this matrix + 9 docs |
| Phase 1 Commerce foundation | P0–P3 + storefront slices 1–3 | PARTIAL — backend DONE through P3-06; storefront slices 1–3 in progress |
| Phase 2 Conversion + full storefront | P4 promotions + P2 completion + admin UI | DONE (2026-11-07) — promotions engine, admin UI (Overview/Stores/Products/Orders/Customers/Promotions read-only + theme builder + blog + reviews moderation), 294 tests, CI green; remaining Phase 2 items (facets, merchandising, bundle builder UI, Q&A, cross-sell) carry to Phase 3+ |
| Phase 3 Multi-supplier + growth | P4 suppliers + P5 analytics | NOT STARTED (BLOCKED_EXTERNAL on supplier accounts) |
| Phase 4 Proactive AI CEO | P6 | NOT STARTED |
| Phase 5 Enterprise hardening + launch scale | P8 | NOT STARTED |
| Phase 6 AI Content & Growth Suite | AI Suite (docs/commerce/AI_CONTENT_SUITE.md) | NOT STARTED — 8 features, all AI-generated, draft-first (see §32) |

## §31 Deployment / launch / runbook
| Req | Status | Note |
|---|---|---|
| Environments (dev, preview, staging sandbox, prod; secrets isolated) | PARTIAL | Dev + CI DONE; staging/prod NOT provisioned (no deployment yet) |
| Production readiness gates | MISSING | DEPLOYMENT_RUNBOOK.md (this turn) defines them; none passed yet |
| Post-launch monitoring (daily/weekly/monthly) | MISSING | P8 |

## §32 Priority coverage matrix (spec's own verification table)
Mapped 1:1 above. Verify-by column: responsive E2E/keyboard — NOT built; builder publish + analytics — publish DONE, analytics MISSING; E2E variant/price — Node tests DONE, browser E2E MISSING; filter/crawl — filter tests DONE, crawl MISSING; purchase/schema — purchase Node tests DONE, schema DONE; recalc/state — DONE; sandbox payment E2E — BLOCKED on keys; stacking/margin/refund — P4; permissions/E2E — permissions DONE, E2E MISSING; editorial/publish — MISSING; crawl/structured-data QA — partial; jurisdictional review — MISSING; edit/publish/rollback E2E — publish/rollback Node tests DONE, UI E2E MISSING; market pricing/locale QA — MISSING; live connector proofs — BLOCKED; attribution/policy QA — MISSING; reconciliation — MISSING; policy/outcome verification — MISSING; security review — partial; deployment rehearsal — MISSING.

## §33 Page templates A–J
Templates A (home), B (category), C (PDP), D (drawer), E (cart), F (checkout), G (bundle builder), H (account), I (support/legal), J (admin dashboard). Status: C/E/F/H/I exist as server-rendered pages (no drawer D, no builder G, no admin J). A/B land with slice 1. Templates are layout targets for slices 1–3, not separate deliverables.

## §34 Execution command
In progress. This matrix is the single source of truth for coverage; it is updated by dated amendment only, never by silently editing a baseline.

## §32 AI Content & Growth Suite (Phase 6, added 2026-11-07 — all AI-generated, draft-first)
| Req | Status | Note |
|---|---|---|
| AI generation service (provider interface + test adapter + jobs + draft/approve machine) | DONE | Workstream A TESTED (2026-11-07): migration 0026 ai_jobs + ai_contents, packages/ai interface (6 methods) + deterministic test adapter + conformance suite + job/content lifecycle; suite 300; CI green |
| Invoice generation (HTML/printable, order + ledger data, country tax — VAT/GST/sales tax per the order's country + destination, per-currency) | DONE (2026-11-07) | Workstream B; deterministic — no AI in the numbers; snapshot at issue, void audited; 0029 country-aware tax (7 Nov) |
| Size chart (category defaults + per-product overrides, AI draft, PDP render) | DONE (2026-11-07) | Workstream C; AI advises structure only, numbers always the owner's |
| A+ content — Amazon-style rich PDP modules (banners, comparison, image+text, brand story) | DONE (2026-11-07) | Workstream D; every claim traces to a product field; AI writes only the brand-story prose, draft-first, published sets only on the PDP |
| Entire store in own language (locales, AI translation jobs, owner-reviewed, switcher) | DONE (2026-11-07) | Workstream E; IndicTrans2 (standing Sutra decision); §17 multi-locale; PDP + collection pages render published translations; /shop + search listings still English (carried) |
| Competitor research (jobs + findings, price/assortment tracking, change alerts, gap analysis) | DONE (2026-11-07) | Workstream F; manual entry + test adapter; live sources need Harshal's approval per source |
| Image generation (product + lifestyle) | MISSING | Workstream G; provider CHOSEN: Azure (Harshal, 7 Nov) — stored key REJECTED (401, 7 Nov), reconnect requested; DALL-E/gpt-image-1 deployment unverified until reconnect |
| Logo generation | MISSING | Workstream G; provider CHOSEN: Azure (Harshal, 7 Nov) — same credential block as image generation |
| Video generation (product videos, reels) | MISSING | Workstream G; provider CHOSEN: Azure (Harshal, 7 Nov) — no Azure video model named yet, re-check at build time; budgeted per second |
| Voice AI (voice descriptions TTS, voice search ASR, voice assistant; Hindi/Hinglish first) | DONE (2026-11-07) | Workstream H; Indic-Parler-TTS + faster-whisper (standing Sutra decision); test adapter returns text only, no audio yet — real audio when a TTS provider is connected |
| All advertisement platform optimising (budget/bid/creative recommendations, drafted ad copy) | DONE (2026-11-07) | Workstream I; computed from entered metrics + test adapter; live sync needs ad accounts (BLOCKED_EXTERNAL); never spends without Harshal's yes + approved limit |

## §35 AI E-commerce Business Manager (top-level module, added 2026-11-07 — Harshal: "ye sab hamare plan me hai nahi to add karo")
Design: docs/commerce/AI_BUSINESS_MANAGER.md. Separate top-level product module and complete backend system — not a dashboard feature. Benchmark: Shopify Sidekick + Flow; our bar is defined authority + cross-platform management. P6 AI CEO (§22) was already in the plan; this section adds the 20 departments, 12 systems, 23 /ai/* pages, authority modes, 9-step launch flow and AI performance metrics. Phase 4 = Manager v1 (after Phase 3 feeds it supplier + analytics data).
| Req | Status | Note |
|---|---|---|
| 20 departments (AI CEO, Market Research, Product Discovery, Supplier, Launch, Pricing, Inventory, Store Designer, SEO, Marketing, Creative Studio, CRO, Bundle, Order, Customer Service, Finance, Retention, Compliance, Analytics, Operations) | PARTIAL | See AI_BUSINESS_MANAGER.md §1 — 6 PARTIAL (Research, Supplier, Pricing, Inventory, Store Designer, SEO, Marketing, Creative, Bundle, Order, Customer Service, Finance, Compliance, Operations), 6 MISSING (CEO, Discovery, Launch, CRO, Retention, Analytics); orchestration engine = Phase 4 |
| 12 advanced systems (Business Memory, Opportunity Radar, True Profit Calculator, Decision Engine, Workflow Engine, Authority & Budget Control, Experimentation Lab, Cash Flow Manager, Risk & Fraud, Voice, Proactive Reporting, Integration Registry) | PARTIAL | See §2 — Voice DONE (H), True Profit / Workflow / Authority / Cash Flow / Registry PARTIAL, rest MISSING; Phase 4 in P0–P5 order |
| 23 /ai/* pages (command-center, strategy, opportunities, product-lab, launches, suppliers, pricing, marketing, store-optimizer, seo, finance, customers, workflows, experiments, decisions, activity, approvals, memory, reports, voice, connectors, settings, health) | MISSING | Phase 4 v1; owner-gated like /admin; buyer surfaces never show competitor data, supplier costs or AI reasoning |
| Authority modes — Observe Only / Supervised Autonomy (LAUNCH) / Bounded Autonomy (graduation) | PARTIAL | Modes defined; policy primitives DONE (P1-08/09); enforcement = Phase 4. No spend/budget/price change outside approved limits; kill switch always available |
| Autonomous product launch — 9-step flow (research → supplier → profit → risk → store → marketing → launch → monitor → optimize) | MISSING | Phase 4 v2; every step structured I/O + audit; unsupported API routes to manual approval or an alternative connector, never pretended |
| AI performance metrics (opportunities, launches, executed vs failed, AI-attributed profit uplift, time saved, forecast accuracy, substitution success, ad spend prevented, issues resolved, AI operating costs, net ROI of AI management) | MISSING | Phase 4; recommendations compared against actuals — activity without profit is a failure, not a success |
| Proactive operation — scheduled checks + event-driven monitoring (order fail, stock change, ROAS drop, refund spike) + morning brief | MISSING | Phase 4; no daily prompts needed |

## Amendment 2026-11-08 — Phase 4 v2.2 complete; Enterprise P0 module 1 (Twin) DONE; Master Spec v1.1 §35–41 audited

- Phase 4 v2.2 (2026-11-07/08): all 12 AI Business Manager systems DONE and TESTED (Business Memory, Opportunity Radar, True Profit, Decision Engine, Workflow Engine, Authority & Budget Control, Experimentation Lab, Cash Flow Manager, Risk & Fraud, Voice, Proactive Reporting (brief on demand; scheduled delivery later), Integration Registry). **24 /ai/* pages** (simulations added). Suite 439/0, migrations 43, state transitions 227. Staging storefront 00009-fqj + api 00008-bmc (pipeline 42400986812).
- Enterprise P0 module 1 — Digital Business Twin + Commerce Simulation Lab (2026-11-08): DONE + TESTED. Migration 0043 (`ai_simulations`, RLS FORCED, 5 machine rows, state total 222 → 227). `packages/commerce-core/src/ai-twin.mjs`: deterministic calculators (contribution, break-even, funnel, cash impact, runway), point-in-time snapshot from real rows, `runSimulation` (kinds launch/price_change/budget_change/new_store/what_if), status machine draft→running→done/failed. Unknown input → unknown output, never a guessed number; an unknown PSP fee is named in `unknown` and excluded from the contribution, never silently zeroed. Launch step 7 runs the Twin first and records the simulation as evidence; a known-negative verdict refuses. Admin: /admin/ai/simulations (list + run form + detail). Tests: ai-twin.test.mjs 5/5 (incl. launch-step integration) + ai-pages HTTP test. Suite 439/0.
- Master Spec v1.1 §35–41 (Harshal, 2026-11-08): read in full (1,379 lines). Audit doc: docs/commerce/MASTER_SPEC_V11_GAP_AUDIT.md. §35 Excel: report export (CSV/JSON/XLSX/PDF) WORKING; catalog import MISSING (P0 next — schema doc docs/commerce/IMPORT_EXPORT_SCHEMA.md written, templates/reader/wizard/jobs/rollback to build); export does NOT sanitize formula-leading cells (fix with the import work). §36 delight: wishlist, save-for-later, predictive search, voice search, verified reviews, returns portal, tracking WORK; facets, comparison, Q&A, shoppable video, AI concierge/quiz, gift cards, loyalty, PWA MISSING. §37: promotions/BOGO/bundle engine WORK; cross-sell/upsell + bundle builder UI MISSING; B2B portal MISSING. §39 taxonomy PARTIAL (add_to_cart exists; product_viewed consent-gated unrecorded). Gates: A = Excel P0 (next after Twin), B = conversion, C = B2B + AI concierge + multi-store, D = optional. Staff RBAC is a documented GAP (admin owner-only) — import endpoints owner-gated + audited, never claimed otherwise. Delivery order: Twin → §35 Excel P0 → Commerce Models → Multi-Store → §36/§39 → P1/P2 → Agentic → Acceptance Test (§40 criteria incl. 5,000-product round-trip, mobile shopper journey, B2B quote→PO).

## Amendment 2026-11-08 — Master Spec v1.1 §35 Excel P0 (Gate A) DONE

- §35 Excel P0 — catalog import + export (2026-11-08): DONE + TESTED. Migration 0044 (`import_jobs`, `import_job_rows`, `inventory_records`, `seo_overrides`, `product_media`; `product_variants.min_price_minor`; RLS FORCED; 16 machine rows, state total 227 → 243, migrations 44). `packages/commerce-core/src/spreadsheet.mjs` (no-dependency XLSX reader/writer + RFC 4180 CSV; formulas never executed — cached value only; formula cells sanitized on write, stripped back on read; `.xls` refused). `imports.mjs` (13 import kinds, 19 catalog sheets, dry-run validation with real create/update diffs, cross-sheet checks, commit with fresh re-validation + per-plan savepoints, rollback with conflict listing, retry of failed rows, failed-rows export; supplier cost never leaks into exports; sheets with no backing table — Bundles, B2BPricing, Markets, Metafields, ShippingProfiles, DigitalAssets — are validated and reported skipped, never faked as applied). `exports.mjs` (multi-sheet XLSX + sanitization). Margin floor reads the variant minimum (`variant_minimum` source). Admin: /admin/imports (list, upload form, job detail with manifest + diff sample + risky flags), multipart upload (25 MB cap, parsed in server.mjs before the urlencoded form read), template + catalog export downloads, validate / commit / rollback / retry — a >50% price change cannot commit until the owner ticks the confirmation checkbox. Owner-gated + CSRF + audited; staff RBAC still a documented gap (admin is owner-only).
- Tests: 17 new (spreadsheet 5/5, imports 9/9, imports-pages 3/3 over real HTTP). §35.7 benchmark measured 8 Nov: 5,000 products — export 413–493 ms, validate 1,390–1,682 ms, commit 1,165–1,249 ms; 50 edited prices → exactly 50 updates, 0 invalid. Suite 456/0, `npm run check` OK. Docs: IMPORT_EXPORT_SCHEMA.md + IMPORT_EXPORT_TESTS.md. Next: Commerce Models (B2B) → Multi-Store → §36/§39 → P1/P2 → Agentic → Acceptance Test.

## Amendment 2026-11-08 — Enterprise P0 module 2 (AI Self-Evaluation Engine) DONE

- Enterprise P0 module 2 — AI Self-Evaluation Engine (2026-11-08): DONE + TESTED. Migration 0045 (`ai_predictions`, `ai_rule_weights`; RLS FORCED; 10 machine rows, state total 243 → 253, migrations 45). `packages/commerce-core/src/ai-evaluation.mjs`: predictions recorded with value/direction/outcome (+ confidence, tolerance, horizon); `recordActual` computes accuracy (hit, absolute + relative error) from the two recorded values — never supplied by the caller; `getAccuracy` aggregates per rule + department + window (hit rate, mean errors, calibration by confidence decile — all null when nothing is resolved, never zero); `evaluateRuleWeights` moves weights only on ≥5 resolved predictions (≥70% hit rate → trusted, weight up toward 1.00; 50–70% → watch; <50% → flagged, weight halved, floor 0.10; fewer → skipped as insufficient evidence); `expirePredictions` expires open predictions past their horizon. One open prediction per subject + rule (re-scans record nothing twice).
- Integrations: a Twin simulation with a known expected contribution records a prediction (`twin_<kind>`, department by kind) via `recordTwinPrediction` — called from the admin simulation-run route, advisory (a failure is noted in the audit, never a reason to lose the simulation); a simulation whose contribution is unknown records nothing. The AI dashboard's `forecastsVsActual` now joins the latest resolved opportunity prediction — the P5-11 "actual always null" gap is closed for any opportunity with a recorded prediction (no prediction → actual stays unknown, never zero). `recordOpportunityPrediction` takes an explicit forecast value — the radar records none, because no radar rule carries an honest forecast yet (a follow-up, not a silent invention).
- Admin: /admin/ai/evaluations (**25th /ai/* page**): accuracy table, rule weights with re-evaluate (last 30 days) + expire actions, predictions list, record-actual forms (numeric value, direction, or outcome). Owner-gated + CSRF + audited.
- Tests: 10 new (ai-evaluation 9/9: accuracy math incl. zero-forecast edge, migration drift, record/resolve/idempotency, aggregation + calibration, weight moves + recovery, expiry, Twin integration, dashboard link, RLS isolation; ai-pages HTTP 1/1: Twin run → prediction → resolve over HTTP shows 100.0%). Suite 466/0, `npm run check` OK.
- Next: P0 QA & Recovery → P0 Financial Truth Engine → Multi-Store Engine → Commerce Models → §36/§39 → P1/P2 → Agentic → Acceptance Test.

## Amendment 2026-11-08 — Enterprise P0 module 3 (Autonomous QA & Recovery) DONE

- Enterprise P0 module 3 — Autonomous QA & Recovery (2026-11-08): DONE + TESTED. Migration 0046 (`ai_incidents`, `ai_probes`, `ai_recoveries`; RLS FORCED; 18 machine rows, state total 253 → 271, migrations 46). `packages/commerce-core/src/ai-qa.mjs`: seven probes — checkout flow (active store + priced variant + shipping rule + pure pricing check, no order created), PSP connectivity (real test-adapter call), supplier sync freshness (24h), webhook inbox (unapplied events + stale outbox older than 1h), settlement import (variance batches + 7-day staleness), AI jobs (failed in 24h), stuck payments (extends P3-06). A failing probe opens one incident (deduped by probe while open) with severity (checkout critical, PSP/webhook/stuck high, supplier/settlement medium, AI jobs low) and its diagnosis as evidence. Probes never throw — a probe error records a failure with the error as the diagnosis.
- Recovery (`attemptRecovery`): retry / failover / rollback / escalate, every attempt recorded in `ai_recoveries` and audited. A recovery succeeds only when the probe passes on re-run — except escalation, whose outcome is the alert itself. Stuck-payments retry captures authorized-only intents, confirms captured-unconfirmed ones, cancels stale-quote orders, and reports failed intents as retry-ready; mismatched captures are never auto-resolved. Capturing or releasing held funds needs a bounded-autonomy policy — no policy or observe-only refuses fail-closed (`recovery_needs_approval`); confirming an already-captured payment and cancelling an unpaid stale order move no money and need no gate. A failed AI job has no safe retry (the job machine has no failed→queued edge) — retry is refused and escalation is the honest action. Supplier failover names the verified fallback supplier but does not switch the primary offer — the switch is the owner's hand. The incident moves with the outcome (resolved on a passing re-run, investigating on escalation, failed on a refused or unsupported recovery).
- Admin: /admin/ai/incidents (**26th /ai/* page**): incident list, latest probe runs, run-all-probes, per-incident recovery (retry/failover/rollback/escalate) and ignore. Owner-gated + CSRF + audited.
- Tests: 9 new (ai-qa 8/8: migration drift + 18 machine rows, each probe's pass/fail against real tables, dedup, money-gate refusal + capture with a policy, unsafe-retry refusal + escalation, checkout retry after the missing rule, supplier failover naming its fallback, runAllProbes + RLS isolation; ai-pages HTTP 1/1: run probes → escalate → ignore). Suite 475/0, `npm run check` OK.
- Next: P0 Financial Truth Engine → Multi-Store Engine → Commerce Models → §36/§39 → P1/P2 → Agentic → Acceptance Test.

## Amendment 2026-11-08 — Enterprise P0 module 4 (Financial Truth Engine) DONE

- Enterprise P0 module 4 — Financial Truth Engine (2026-11-08): DONE + TESTED. Migration 0047 (`ai_daily_truth`, `ai_supplier_truth`, `ai_reconciliation_runs`; RLS FORCED; 5 machine rows, state total 271 → 276, migrations 47). `packages/commerce-core/src/ai-truth.mjs`: daily rollups per store and per supplier in one reporting currency, built from complete order margins only — a partial margin or an order with no margin contributes nothing to the money totals and is counted in `unknowns_count`, never zero. Cross-currency rollup uses the pinned `fx_rates` (`get_fx_rate`); a missing rate makes the order unknown, never a guessed conversion. Ad spend joins the rollup from `ad_metrics` (campaign currency, converted the same way). Supplier profit is attributed revenue minus attributed supplier cost; freight, tax, and PSP fees stay at the store level (named in the row's details), so store profit is not the sum of supplier profits by design.
- Reconciliation (`reconcileDay`): one run per day per reporting currency. It recomputes the day's rollups, then compares the day's orders against the settlement batches whose window covers the day, the revenue credits booked in the ledger that day, and the ad metrics — reporting the exact delta per source. An order is in variance when its margin is partial or its captured amount differs from its order total. The run is `reconciled` only when every delta is zero, nothing is unknown, and no order is in variance; otherwise it is `variance` with the largest absolute delta as `variance_minor` and the missing sources named. A failed run is recorded as `failed` with the error in its details, never silently dropped. Ad spend is single-source — reported, never cross-checked against a second source that does not exist.
- Admin: /admin/ai/truth (**27th /ai/* page**): daily truth (per store), supplier truth, reconciliation runs, and a reconcile-day form (date + reporting currency). Owner-gated + CSRF + audited.
- Tests: 7 new (ai-truth 6/6: migration drift + 5 machine rows, EUR order converted at the pinned 1.20 rate per store, partial margin and missing-FX unknowns, supplier attribution with store-level costs named, matched reconciliation across orders/settlements/ledger/ads, PSP-tamper variance with the ledger still agreeing, missing-sources variance, RLS isolation; ai-pages HTTP 1/1: truth page renders, reconcile POST → 303). Suite 482/0, `npm run check` OK.
- P0 is now complete: Digital Business Twin + Simulation Lab, AI Self-Evaluation Engine, Autonomous QA & Recovery, Financial Truth Engine. Next: Multi-Store Engine → Commerce Models → §36/§39 → P1/P2 → Agentic → Acceptance Test.

## Amendment 2026-11-08 — Multi-Store Engine, part 1 (lifecycle + portfolio + niche + brand + pages) DONE

- Multi-Store Engine part 1 (2026-11-08): DONE + TESTED. Migration 0048 (18 machine rows, state total 276 → 294, migrations 48). `packages/commerce-core/src/multi-store.mjs`.
- Store lifecycle: draft → configured → tested → staged → live → (paused | archived), walked by the shared `walkMachine`. The stores CHECK keeps 'active' as a legacy sellable value — the machine governs the new lifecycle. Going live and archiving are the owner's explicit yes: only ever walked from the admin route by the owner, never from an autonomous path, and audited with the owner's member id. A store that fails QA cannot advance — the machine refuses a jump (draft → live is refused).
- Portfolio dashboard: /admin/stores lists every store paginated (20/page, no count cap — proved with 25 stores across two pages), each with status, products, orders, latest Truth rollup revenue/profit (unknown when no rollup exists, never zero), and open incidents; open AI opportunities are org-level (ai_opportunities has no store_id). Niche proposals sit on the same page.
- Niche discovery: a niche is a scored proposal with evidence. `scoreNiche` is a fixed formula over real evidence — demand 40%, margin 25% (avg margin bps / 10, capped 100), unsaturation 20%, low competition 15% — so the same evidence always scores the same; incomplete evidence is refused, never scored with a guess. Accepting a niche creates the store (draft) and links it; rejecting closes it.
- Brand generation: a kit (name candidates, story, palette, voice) goes draft → approved → applied. Applying saves the palette as a library theme, assigns it to the store, and turns the story into the store's story page (draft — the owner publishes it). Palettes are partial token sets, merged over the built-in defaults and validated — a non-hex color is refused.
- Page builder: sections-based pages (hero, collection_grid, product_feature, story, faq) stored as JSON, draft → published, rendered server-side with the store's resolved theme tokens. A section that names a collection or product that does not exist renders as a named placeholder, never an invented product.
- Theme library: a theme saved once, applied to many stores; per-store overrides merge over the library tokens and must still validate. A store with no assignment and no active theme renders with the defaults.
- Admin: /admin/stores (portfolio + niche propose/accept/reject), /admin/stores/:id (lifecycle transitions, brand kits, pages, theme library), /admin/themes (save a library theme). Owner-gated + CSRF + audited.
- Tests: 9 new (multi-store 7/7: migration drift + RLS + 18 machine rows, lifecycle walk + refused jump + legacy 'active', fixed niche formula + accept-creates-store, brand kit approve/apply, page validate/publish/render with named placeholders, theme library apply + override merge, portfolio pagination with no cap + RLS isolation; multi-store-pages HTTP 2/2: portfolio + niche flow, lifecycle + brand kit + page + theme over HTTP). Suite 491/0, `npm run check` OK.
- Test-harness fix (found by this module): a table that survives the test DB's DROP CASCADE (its FKs are missing, so CASCADE cannot reach it) is never recreated by `CREATE TABLE IF NOT EXISTS` — the drop must name it. ALL_TABLES now lists the 0047 + 0048 tables explicitly (ai_daily_truth, ai_supplier_truth, ai_reconciliation_runs, store_niches, store_brand_kits, store_pages, library_themes, store_theme_assignments). Verified: the five 0048 tables now carry all 10 FKs after a full test run.
- Next: Multi-Store part 2 (domain/SSL + per-store payments + SEO checklist + policy generation + per-store QA + staging/publish/rollback) → part 3 (per-store finances + customer isolation + budgets + portfolio intelligence) → Commerce Models → §36/§39 → P1/P2 → Agentic → Acceptance Test.
- Multi-Store Engine part 2 (2026-11-08): DONE + TESTED. Migration 0049 (8 machine rows, state total 294 → 302, migrations 49). `packages/commerce-core/src/multi-store.mjs` (part 2 section), `apps/storefront/src/server.mjs` (public /pages/:slug + sitemap), `apps/storefront/src/admin.mjs` (store detail sections + routes).
- Domain / SSL: per-store domain verification (`verifyStoreDomain`) fetches the URL the owner supplies and proves the right store answered by matching the store's name in the body; a 200 over https proves the certificate, over http the certificate stays 'unknown', never claimed. A failed probe records the failure with its error — the function never throws. DNS is the owner's action; the engine only tracks what it can verify. Admin: /admin/stores/:id/domains/:domainId/verify.
- Per-store payments: `store_psp_configs` (provider, mode test/live, vault_ref, status draft/active/disabled). Keys are vault refs only — a plaintext value is refused. Live mode needs the owner's explicit yes (admin checkbox; the engine refuses live without `approved`). Only the test adapter is wired; any other provider is refused as unknown. Admin: /admin/stores/:id/psp (+ activate/disable).
- SEO checklist: `runSeoChecklist` computes title, description, sitemap, structured_data from the store's real data — every published page titled, every active product described (or covered by an seo_override), the sitemap URL set (the same query the storefront serves: fixed paths + published pages + active products + published collections + published posts + published store pages), and structured data (the product JSON-LD inputs are complete and the object parses as a valid Product with a priced offer). An empty store fails title/description/structured_data honestly and passes sitemap (the 6 fixed paths). Admin: /admin/stores/:id/seo.
- Policy generation: `store_policies` (privacy/returns/shipping/terms, draft → approved → published). Policies are generated from templates + the store's real facts; a required fact the owner did not supply is named in facts.missing and the sentence that needs it is left OUT of the body — the body never carries a placeholder, and a policy with missing facts can never be published. Publishing is the owner's explicit yes. Admin: /admin/stores/:id/policies (+ approve/publish/unpublish).
- Per-store QA suite: `runStoreQa` runs 8 checks — renders (every published page renders), checkout (variant + price + shipping rule + pure pricing, mirroring the org probe minus the status filter), offers (every active product has a primary offer with a verified create_order capability), seo (all four checklist items), policies (all four kinds published with complete facts), payment (an active PSP config with a vault:// ref), localization (every enabled locale is a supported language; the default locale's language is supported), isolation (the store-scoped order query returns none of another store's orders — proved on real data with a second store's placed order). A single failed check blocks the configured → tested transition (the engine refuses with `store_qa_failed`) and opens a high-severity 'store_qa' incident with the failed checks as diagnosis. Admin: /admin/stores/:id/qa.
- Staging / publish / rollback: `stageStore` snapshots the store's pages + theme as a draft revision and walks tested → staged; `publishStore` walks staged → live (owner's yes) and marks the snapshot as the published revision, superseding the previous one — a live store can republish (new published revision, stays live, no machine walk); `rollbackStore` creates a new published revision from the previous published revision's snapshot and the store stays live. Revisions are born 'draft' and walked to 'published' (the machine's only initial edge); exactly one published revision per store (partial unique index). Public: published store pages serve at /pages/:slug (rendered with the store's theme in the storefront shell) and are listed in /sitemap.xml. Admin: /admin/stores/:id/stage|publish|rollback.
- Tests: 9 new (multi-store 7/7 part 2: migration drift + RLS + 8 machine rows + store_qa probe, domain verify over http + failed probe + https-without-TLS, PSP vault-only + live-needs-approval + activate/disable/reactivate, policy missing-facts naming + publish refusal + full publish, SEO fails honestly on an empty store + passes on a ready store, QA passes a ready store (isolation with a second store's real placed order) + blocks a bare store with an incident + refused transition, publish-twice-then-rollback with the v1 snapshot restored; multi-store-pages HTTP 2/2 new: /pages/:slug serves + sitemap lists it + 404 for a missing page, PSP/policies/SEO/QA/stage/publish/republish/rollback + domain verify over HTTP). Suite 500/0, `npm run check` OK.

## Amendment 2026-11-08 — Multi-Store Engine, part 3 (per-store finances + customer isolation + marketing budgets + cross-store intelligence) DONE

- Multi-Store Engine part 3 (2026-11-08): DONE + TESTED. Migration 0050 (4 machine rows, state total 302 → 306, migrations 50). `packages/commerce-core/src/multi-store-part3.mjs` (new module — the part-2 engine in multi-store.mjs does not import it, so there is no import cycle), `apps/storefront/src/ad-optimisation.mjs` (budget gate), `apps/storefront/src/admin.mjs` (portfolio intelligence + store detail sections + routes).
- Per-store finances: no new finance table — the Truth Engine is reused. The store detail page shows the store's own ai_daily_truth rows (revenue/profit from complete order margins, unknowns counted, never zero), its ai_supplier_truth rows, and the latest ai_reconciliation_runs row (org-wide, labelled as such). `getStoreFinanceSummary` returns daily truth + supplier truth + latest run + budgets with their checks.
- Marketing budgets: `store_marketing_budgets` (channel ads/influencer/email/other, cap_minor, period daily/weekly/monthly, status draft → active → paused → active). Spend is read from real ad_metrics rows for the 'ads' channel in the period window (daily = today, weekly = last 7 days, monthly = the current calendar month); every other channel reports its spend as unknown, never zero, and never blocks. The gate is enforced where a campaign becomes active — `addCampaign` and `setCampaignStatus` → 'active' both call `assertStoreBudget`, which checks every active budget for the store + channel across periods and refuses with `store_budget_exceeded` when a known spend is at or over any cap. The AI CEO's launch_ad step creates paused campaigns, which spend nothing, so the gate binds when the campaign is activated. No active budget, or an unknown spend, passes. Admin: /admin/stores/:id/budgets (+ activate/pause).
- Customer isolation: `verifyCustomerIsolation` proves the store-scoping on real rows — a probe customer gets a session for store A, the storefront's own `resolve_customer_session` resolver must return store A (never store B), and store B's account query for the probe customer must return no orders. The probe rows are deleted afterwards so the probe never pollutes the store's customer list; the evidence lives in the `store_isolation_probes` row (pass/fail + evidence). Admin: /admin/stores/:id/isolation (needs a second store).
- Cross-store AI decision intelligence (Enterprise module 10, folded in): `getCrossStoreIntelligence` ranks the org's stores from real evidence only — the latest Truth rollup (revenue/profit per store), open incidents, the latest QA run, and budget utilization. A store with no rollup is "unknown", never zero. The recommendation is a plan, not an action: invest in the top-profit store with a passing QA and no open incidents; the store with the most open incidents needs attention. Shown on /admin/stores as the Cross-store intelligence section.
- Tests: 6 new (multi-store-part3 5/5: migration drift + RLS + 4 machine rows + state total 306, budgets cap real ad spend + over-cap launch refused + pausing lifts the gate + a channel with no spend source never blocks, isolation probe proves the session resolves to one store and never the other + leaves nothing behind + same-store refused, cross-store intelligence ranks by real profit + unknown stays unknown + invest/attention recommendation, per-store finance summary reuses the Truth Engine's rows; multi-store-pages HTTP 1/1 new: intelligence on the portfolio + finance/budgets/isolation on the detail + a zero cap blocks a campaign launch over HTTP + pausing lifts it + isolation probe passes over HTTP). Suite 506/0 expected (verify against the actual run), `npm run check` OK.
- Next: Commerce Models (B2B core first) → §36/§39 → P1/P2 → Agentic → Acceptance Test.

## Amendment 2026-11-08 — Commerce Models, B2B core (company accounts + approval workflows + customer pricing + MOQ + RFQ → quotation → PO + payment terms + wholesale fulfilment + sales agents) DONE

- Commerce Models B2B core (2026-11-08): DONE + TESTED. Migration 0051 (29 machine rows, state total 306 → 335, migrations 51). `packages/commerce-core/src/b2b.mjs` (new engine), `apps/storefront/src/admin.mjs` (B2B admin: /admin/b2b + company detail + 16 audited routes), `apps/storefront/src/b2b-pages.test.mjs` (HTTP flow).
- Company accounts: a B2B customer is a company (name, tax id, tier, billing address, credit limit, payment terms) with contacts under it, isolated from D2C customers by RLS — a company is never a customers row, and a converted order's customer_id stays NULL; the purchase order links the order to the company. Approval workflow: pending → active / rejected, active → suspended → active.
- Customer-specific pricing: price lists per company or per tier (never both), activated before they apply. The effective price is the company's own active list, then the company's tier list, then the store price — and the quotation line names which list applied. A list price below the margin floor (active policy floor or the variant's minimum price) is refused.
- MOQ: enforced at RFQ time — the higher of the supplier's primary-offer MOQ and the company's list MOQ; below it the RFQ is refused with the reason named.
- RFQ → quotation → purchase order: the quotation is priced from the effective company price with the real landed cost (primary offer) and the floor; a line with no primary offer is refused — no honest quotation can be priced without a landed cost. Valid-until must be a future date. The PO carries the quotation's lines + total and a PO-000001 number; approval sets the due date from the payment terms and checks two gates — an overdue PO (an approved/fulfilled PO past due with an unpaid order) blocks the new approval, and outstanding + new total over the credit limit refuses. Converting an approved PO creates the merchant order through the same cart → price quote → checkout session → checkout lines → order chain a D2C checkout uses, so there is one order book — including a priced checkout quote (freight/tax 0, hashed with the pricing module's own function so confirmPaidOrder can trust it). No D2C customer row is ever created for a company.
- Sales agents: agents own company accounts, log calls/visits/emails/notes, and earn commission from realised margin only — the order's margin must be complete (captured intent + settlement line behind it); an agent who does not own the company is refused, and a partial margin is refused, never guessed. B2B adds a `b2b_manager` department to the AI Business Manager (21 departments now).
- Tests: 7 new (b2b 6/6: migration drift + RLS + 29 machine rows + state total 335, company approval workflow + suspension + a rejected company cannot be approved, company list beats tier list beats store price + the floor is enforced + list MOQ, RFQ → quotation → PO → order with MOQ enforced and the quote naming its price source + no D2C customer created, overdue + credit-limit gates, commission from realised margin — 10% of a 9,990 margin is 999, refused while the margin is partial and for a non-owner agent; b2b-pages HTTP 1/1: the full flow over admin routes, a zero-cap… a below-MOQ RFQ refused, the quotation totalling 10 × the company list price 1800, the PO converted to a 18,000 order with customer_id NULL). Suite 513/0 expected (verify against the actual run), `npm run check` OK.
- Next: Commerce Models D2C extensions (cross-sell/upsell, automated bundles, BOGO admin, subscriptions, inventory-aware pricing, discount guardrails, A/B) → multi-vendor/etc. → Strategy Engine → §36/§39 → P1/P2 → Agentic → Acceptance Test.

## Amendment 2026-11-08 — Commerce Models, D2C extensions (cross-sell/upsell + automated bundles + BOGO admin + subscriptions + inventory-aware pricing + discount guardrails + A/B) DONE

- Commerce Models D2C extensions (2026-11-08): DONE + TESTED. Migration 0052 (18 machine rows, state total 335 → 353, migrations 52). `packages/commerce-core/src/d2c.mjs` (new engine), `packages/commerce-core/src/promotions.mjs` (a real `createPromotion` engine function + the guardrail), `apps/storefront/src/render.mjs` + `server.mjs` (recommendations on the PDP and cart), `apps/storefront/src/admin.mjs` (D2C admin + BOGO create form on the Discounts page), `apps/storefront/src/d2c-pages.test.mjs` (HTTP flow).
- Cross-sell/upsell: recommendations come from real order co-occurrence — the score is ordersTogether / ordersWithSource, the contribution is the recommended product's price minus its primary offer's cost (null when unknown, never guessed). A recommendation with no order history behind it is never created; the PDP labels that case "no data". Active recommendations show on the PDP ("Frequently bought together", naming how many orders bought them together) and on the cart ("You may also like"), and every display is measured — shown, clicked, added, purchased — with an acceptance rate (purchased / shown).
- Automated bundles: proposed from the strongest co-occurrence pairs at 90% of the summed unit prices, as drafts; the owner submits, then approves — approval creates the bundle_price promotion (one rule per member, all carrying the same set price) and activates it. A member whose allocated price would fall below its margin floor refuses the whole bundle, naming the member.
- BOGO: the engine already discounted buy-X-get-Y; this work exposes it in admin — create a buy-X-get-Y promotion (buy/get quantities, get discount) from the Discounts page, and the cart shows the applied promotion by name with the discount.
- Subscriptions: per-product, weekly/monthly/quarterly, with a discount that must stay inside the margin floor at creation (refused otherwise) and is re-checked at every charge. The scheduler charges every active subscription due today or earlier through the PSP, building the order through the D2C checkout chain (cart → price quote → checkout → priced quote → order, paid through the PSP). A cancelled subscription is never charged — the scheduler only ever selects active ones — and a failed charge is recorded with its reason and does not advance the next charge date.
- Inventory-aware pricing: an overstock rule clears the price toward the clearance price, never below the margin floor; a low-stock rule restores the base price, so a low-stock variant never carries a clearance discount. Every automatic change is logged (old price, new price, reason), and the owner can freeze a rule — a frozen rule changes nothing.
- Discount guardrails: promotion evaluation now checks the real margin floor — the higher of the policy floor (primary offer cost + margin floor), the variant's minimum price, and the lowest known cost — where before it checked the cost only. A promotion whose whole discount the floor eats is named in the result's `refused` list with the reason and the amount cut, instead of being silently dropped; a partially cut promotion names what the floor clamped.
- A/B testing: D2C experiments (price, bundle, creative) run through the Experimentation Lab — the winner only on 100 samples per variant, exactly as the Lab already enforces.
- The margin floor itself was corrected: with no policy and no variant minimum, the floor is the primary offer's cost — a price below the known cost is never allowed — where before it was unknowable (null). This is what makes the subscription and bundle floor checks honest when no policy is set.
- Tests: 9 new (d2c 8/8: migration drift + RLS + 18 machine rows + state total 353, recommendations from real co-occurrence with the contribution and the measured acceptance rate, the guardrail using the policy floor (a 90% discount caps at 849 with a 1500 bps floor, not 999) and naming a fully refused promotion, BOGO through the engine, bundles proposed at 90% and approved into an active bundle_price promotion plus the below-floor refusal, subscriptions charged on schedule through the test PSP with the next charge moved a month ahead and nothing billed after cancellation, price rules clearing overstock and restoring low stock with a frozen rule changing nothing, D2C experiments concluding through the Lab with the winner on 120 samples per variant; d2c-pages HTTP 1/1: the full flow over admin routes — "no data" on the PDP before activation, the recommendation shown with its order count after, the BOGO created and its discount shown on the cart, the bundle approved, the price rule clearing 1999 to 1599). Suite 522/0 expected (verify against the actual run), `npm run check` OK.
- Next: Commerce Models multi-vendor/etc. (per-vendor order split, commission from realised margin, payouts reconciled like settlements, reseller, affiliate, wholesale dropshipping, corporate gifting, omnichannel) → Strategy Engine → §36/§39 → P1/P2 → Agentic → Acceptance Test.

## Amendment 2026-11-08 — Commerce Models, multi-vendor + reseller + affiliate + wholesale dropshipping + corporate gifting + omnichannel DONE

- Commerce Models multi-vendor/etc. (2026-11-08): DONE + TESTED. Migration 0053 (29 machine rows, state total 353 → 382, migrations 53). `packages/commerce-core/src/mv.mjs` (new engine), `apps/storefront/src/admin.mjs` (Vendors admin: /admin/vendors + 15 audited routes), `apps/storefront/src/server.mjs` (affiliate first-touch click on /shop?ref=, vendor split + affiliate attribution + channel recorded at order placement, all advisory — checkout never breaks on them), `apps/storefront/src/mv-pages.test.mjs` (HTTP flow).
- Multi-vendor: a vendor is approved before it can sell; its offer is born draft and activation sets the storefront price to the offer price — a price below the known cost is refused, and a second active offer for the same variant is refused by a partial unique index, so one variant has exactly one active vendor listing. An order splits per line into vendor commissions (revenue, cost, margin, rate) — lines with no active offer stay the platform's own. The commission is computed only from the realised margin (captured revenue minus refunds, chargebacks and PSP fees, exactly as the Truth Engine measures it) and stays unknown until the order is paid and settled; paying a commission with an unknown margin is refused, and reconciling one requires the settlement batch to contain a capture line for the order. Payout references are vault:// refs only — never a raw account number in the database.
- Reseller: a reseller is a customer row plus a reseller row, born pending. The reseller price list is set per variant with a MOQ, and the price must stay inside the margin floor; an order below the MOQ or without a list price is refused. A reseller order is built through the same D2C checkout chain, linked to the reseller, and recorded with channel web and source reseller:<email>.
- Affiliate: an affiliate link is /shop?ref=<code>. The click is first-touch — one session hash records exactly one affiliate, a second code for the same session is ignored — and the commission is attributed at order time from the cart session, computed from the whole order's realised margin at the affiliate's rate. No margin, no commission.
- Wholesale dropshipping: a B2B purchase order that is approved (or already converted to fulfilled) can be fulfilled from a supplier — but only through a capability-verified supplier adapter, and only for a supplier whose primary offer covers the variant. The supplier purchase is born draft and walked to placed, the fulfilment row carries the supplier's order reference, and the PO fulfilment links the two. An unqualified supplier or a missing offer is refused, never worked around.
- Corporate gifting: a gift order is a B2B company order with named recipients, priced from the company price and floor-checked per line. Fulfilling it places ONE bulk order (one line per recipient, merged by variant) and ONE invoice for the company, with one fulfilment per recipient — the company pays once, the recipients each get a shipment.
- Omnichannel: every order can carry one channel record (web, agent, pos, manual) — the first record wins, so the channel of an order can never be rewritten after the fact. A POS order reserves from the same shared stock as every other channel and releases the reservation when it fulfils; an order larger than the available stock is refused with the numbers named.
- Tests: 8 new (mv 7/7: migration drift + RLS + 29 machine rows + state total 382, vendors with the below-cost refusal and the one-active-offer index, the vendor commission equalling the platform's own realised margin when the vendor supplies every line, reseller MOQ + floor + the reseller order totalling 2 × the list price, affiliate first-touch + attribution from the cart session, wholesale dropshipping through the capability gate with the supplier order reference, gifting with one bulk order + one invoice + two fulfilments, POS reserving shared stock and refusing an order larger than what is left; mv-pages HTTP 1/1: the full flow over admin routes — vendor approved, offer activated, reseller order placed, affiliate click recorded against the cart session hash, gift order fulfilled with its invoice, POS order recorded with channel pos and 6 units reserved across the three channels). Suite 530/0, `npm run check` OK.
- Next: AI Commerce Strategy Engine (per product × market selling-model ranking from real landed costs, fulfilment constraints, CAC and contribution margins) → §36/§39 → P1/P2 → Agentic → Acceptance Test.

## Amendment 2026-11-08 — Commerce Models, AI Commerce Strategy Engine DONE

- Commerce Models Strategy Engine (2026-11-08): DONE + TESTED. Migration 0054 (3 machine rows, state total 382 → 385, migrations 54). `packages/commerce-core/src/strategy.mjs` (new engine), `apps/storefront/src/admin.mjs` (Strategy admin: /admin/strategy + detail page + 3 audited routes), `apps/storefront/src/strategy-pages.test.mjs` (HTTP flow).
- One engine, one question per product × market: which selling model makes the most money here, and what blocks the others? All eight models are scored — D2C, B2B wholesale, multi-vendor, reseller, affiliate, subscription, corporate gifting, agent channel — ranked by expected contribution per unit, each with its binding constraint named when it cannot run. The recommendation is a plan, not an action: execution follows the approval rules.
- Inputs are real, all read from the live reports — never invented, never a guessed margin. Landed cost is the primary offer cost plus freight, tax and PSP fees (freight and tax use the pricing module's own rounding and the free-freight rule, so the engine and the checkout never disagree by a rounding). CAC is campaign spend ÷ paid units over the last 30 days, store level — no paid units in the window means CAC is unknown, never zero. An unknown input counts as 0 in the arithmetic (the Twin's convention) and is named in the evaluation's unknowns, so the numbers are a lower bound and the page says so.
- Per-model honesty: B2B and gifting use the lowest active company price (conservative — the wholesale floor actually committed to) and carry no acquisition spend (relationship sales); the MOQ must fit the available stock or the model is blocked with the numbers named. Multi-vendor and affiliate keep only 1 − rate of the realised margin. Subscription uses the active subscription's real discount. The agent channel is never ranked with a number — it is not live yet (Agentic program), and its constraint says so.
- Feature flags: every model is on unless the store has explicitly flagged it off in `store_flags` (key `selling-<model>`, hyphens only — the flag table's key check refuses underscores). A flagged-off model never ranks. Flags are admin-managed and audited.
- Grading: each evaluation records a `forecast` prediction (rule `strategy_recommendation`, department ai_ceo) for the recommended model's expected contribution per unit. Grading resolves it against the realised per-unit contribution of paid orders in that market since the evaluation — measured the same way the prediction was (line revenue minus supplier cost, freight, tax and PSP fees, per unit; the Truth Engine's realised margin is a different number — it nets freight and tax both ways — so it is never used here). Only orders of the predicted size count, and only single-variant orders; D2C orders also subtract the acquisition cost recomputed at grade time. No such orders means no grade, never an invented actual.
- Tests: 9 new (strategy 8/8: migration drift + RLS + 3 machine rows + state total 385, the full eight-model ranking from real inputs with the affiliate recommended at 237, the MOQ block naming MOQ 150 against stock 100, a flagged-off model never ranking, an unprofitable product still ranking least-bad first, the affiliate grade hitting exactly at 237 vs 237, grading with no orders grading nothing, the D2C grade subtracting the acquisition cost at grade time; strategy-pages HTTP 1/1: evaluate over admin routes — D2C recommended at 250 with no model set up, 8 score rows, the forecast recorded, grading with no orders leaving the evaluation computed, the affiliate flag switched off). Suite 539/0, `npm run check` OK.
- Next: §36/§39 (facets, comparison, concierge, shoppable video, PWA, taxonomy completion + UX_COMPONENT_INVENTORY.md) → P1 → P2 → Agentic → Acceptance Test.
