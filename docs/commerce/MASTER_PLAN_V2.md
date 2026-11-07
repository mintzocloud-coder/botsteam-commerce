# BOTSTEAM PRIVATE AUTONOMOUS COMMERCE OS
## MUSE MASTER DEVELOPMENT, ACCEPTANCE AND DEPLOYMENT SPECIFICATION

> **Version:** 2.0 (Multi-Supplier Universal Integration) | **Prepared:** 2026-11-07 | **Audience:** Muse autonomous engineering agent and human owner | **Format:** Single-file, executable engineering brief | **Working project:** `mintzocloud-coder/botsteam` (private repository)
>
> **IMPORTANT:** This document is a *design and execution specification*, not evidence that the software or integrations have been built. The engineering agent must inspect the actual repository and prove every completed claim with tests, screenshots, deployed URLs, logs and authorized provider responses. The word “complete” has the strict definition in §34.

**Version 2 priority change:** UNIVERSAL supplier connector hub (CJ optional), owner-selected supplier URLs, provider-specific API/OAuth/MCP/EDI/feed/permitted browser + manual fallback, multi-provider fulfillment and sourcing; read **§7.4–7.11 and §38** before executing any supplier task. These override narrower CJ-only requirements in historic drafts.

---

# 0. MUSE: READ THIS FIRST — OPERATING CONTRACT

**YOUR ROLE:** You are the lead architect, principal full-stack engineer, autonomous-agent engineer, QA lead, platform/SRE lead and launch coordinator. Build an **owner-operated, private, first-party, multi-store, AI-run dropshipping business operating system** directly in the existing BotsTeam repository. Work in the repository; do not return only architectural prose or mockups. Execute, test, demonstrate and document. Continue phase by phase until all feasible work is proven, while explicitly surfacing external account/credential/compliance blockers. Never claim completion from a placeholder or simulated provider result.

**NON-NEGOTIABLE OWNER DECISIONS**

1. **No Shopify, WooCommerce, AutoDS, white-labeled store builder, or hosted ecommerce backend** at runtime. Build our own storefronts, website builder, admin, catalog, cart, checkout orchestration, orders, accounting ledger, tracking and analytics.
2. **No SaaS/subscription business.** The product exists only to operate the owner's own brands, stores and dropshipping businesses. No tenant-facing subscription plans, pricing pages, quota billing or third-party store sign-up flows as part of this commerce product.
3. **No daily owner commands.** A durable, proactive **AI CEO** discovers opportunities, sources products, calculates realistic delivered cost/profit, chooses a suitable store, delegates to agents, builds/publishes, optimizes, handles orders and proactively reports what it found, decided, executed and verified. Chat and voice are optional control surfaces, not prerequisites for work.
4. **Owned website code** with an AI Store Factory and AI Developer able to modify and improve layouts, SEO, product pages, tests and deployments *under independent security, payment and spend policies*.
5. **UNIVERSAL, PROVIDER-AGNOSTIC DROPSHIPPING HUB.** The owner may later supply *any number* of supplier/dropshipping platform URLs. The system must dynamically evaluate and connect each eligible platform through its **official API, approved OAuth/SSO, scoped API token, published MCP, EDI/SFTP/data feed, or explicitly permitted account-login/browser-assisted automation** as capabilities allow. **CJ is one example connector, not the exclusive or mandatory provider.** Normalize product research → catalog mapping → live stock/delivery/landed cost → multi-supplier ranking → store listing → verified customer payment → bounded supplier purchase/payment → tracking → return/refund/reconciliation. No supplier can be called fully automated unless its actual account supports each necessary write/payment/tracking capability. See §7 and §38.
6. **Micro-level enterprise analytics**, targeting Shopify Plus-style multi-store/custom reports and exceeding that benchmark in supplier/order/actual profit/AI-decision traceability. Do not mistake attributed revenue for settled profit.
7. **Text + Hindi/Gujarati/English voice briefings and dashboard**, proactive notifications, no owner mic-on requirement, no automatic phone calls without consent and approved channels.
8. **Payment gateways and external AI/video infrastructure ARE allowed** (licensed payment processor; direct suppliers; authorized ad, email, analytics, voice/video providers). Being first-party does **not** mean storing customer card data or rebuilding payment rails.
9. **Safety and commercial integrity:** no fabricated orders, revenue, trends, supplier stock, profit, customer reviews, photos or product claims. No bypass of CAPTCHAs, OTPs, API restrictions, intellectual property rights, consumer protection rules or advertising policies.
10. **Money actions are constrained by owner-defined delegation**, never unlimited by inference. Supplier purchases may execute automatically after captured payment and independent policy checks, within preapproved budgets. Unconfigured budget means blocked. Emergency pause works independently of AI.
11. **Build to production quality:** authenticated customer checkout, durable task execution, multi-store security boundaries, exact payment reconciliation, backups, secrets management, observability, test coverage, staged release, rollback, incident runbooks, cost controls, and operational handover.
12. **Don't overwrite existing BotsTeam product indiscriminately.** Reuse proven auth/permissions, PostgreSQL/Drizzle/Zod, Temporal orchestration and AI agent infrastructure where fitting; preserve original 96 modules / 60 E2Es / 114 UX and existing compatibility unless owner explicitly authorizes an architectural conflict.

### 0.1 How Muse must execute

- [ ] Fetch and inspect current default branch and `docs/private-commerce/PRIVATE_AUTONOMOUS_COMMERCE_PRD.md` on branch `feature/private-autonomous-commerce-prd-20261107` / draft PR #3; reconcile any newer changes rather than blindly overwrite.
- [ ] Read README, root/workspace manifests, lockfile, checkpoints, migrations, API/runtime, workers, tests, infra files, existing issue/PR list and CI workflows. Inventory actual implemented vs fixture-only vs missing features.
- [ ] Create `docs/commerce/IMPLEMENTATION_STATUS.md`, `docs/commerce/DECISIONS.md`, `docs/commerce/RISK_REGISTER.md`, `docs/commerce/PROVIDER_GATES.md`, `docs/commerce/TEST_EVIDENCE.md` with truthful evidence and owners; update after each work unit.
- [ ] Make a dependency-aware execution backlog with unique IDs from §29. Split into focused commits/PRs and retain tests. Do not start by replacing the repository wholesale.
- [ ] Execute the earliest unblocked vertical slice through actual integration/test evidence, not a broad mock UI first. Implement a real backend state machine before claiming automatic orders.
- [ ] Prefer schemas/contracts/tests before provider integrations and user-facing UI. No hard-coded demo data in production dashboards.
- [ ] Run lint/typecheck/unit/integration/E2E/security/build checks on relevant changes; do not silently disable failing gates or change test expectations to manufacture success.
- [ ] If external keys, domain ownership, seller onboarding, tax validation or spending permission are missing, deliver the tested sandbox path and a **precise human dependency request**, not an unverified live claim.
- [ ] Show a concise end-of-run ledger: implemented artifacts, tests pass/fail, deployed staging URL (if genuinely deployed), owner actions required, residual blockers and next smallest work units.
- [ ] Never deploy production, connect financial accounts, purchase from suppliers, launch paid ads or spend owner funds unless credentials and explicit production authorization for those actions are present. This brief authorizes design and development, not unlimited purchases.

### 0.2 Non-goals / forbidden shortcuts

- No fake “24/7 AI” cron that only sends a daily generic LLM paragraph; the engine must sense real signals, persist case evidence, make bounded decisions and verify outcomes.
- No checkout that declares `PAID` from client redirect query params; payment state is server-verified.
- No supplier-only, CJ-only, or fixed-provider assumptions. Prefer authorized official APIs / MCP with verified scopes. Account login can be used for approved owner-operated connections and, only if the site permits it, an isolated browser assistant with visible audit. Stop at CAPTCHA, OTP, 2FA, identity verification, anti-bot walls and prohibited access; do not evade or silently share passwords, cookies, or session tokens with AI models. Login alone does **not** establish programmable order/payment access.
- No unrelated marketplace selling accounts, fabricated review widgets, unauthorized copied media, false scarcity timers, misleading delivery dates or uncontrolled ad spends.
- No direct card PAN/CVV storage; PSP-hosted secure payment components/redirects only; confirm real PCI scope with PSP and payment assessor.
- No storing personally identifying customer data in prompts, analytics, logs or model traces unless justified and appropriately protected.
- No customer subscription billing/merchant platform pricing for this internal project.

---

# 1. SOURCE OF TRUTH, CURRENT REPO BASELINE, ASSUMPTIONS

**Repository verified through connected GitHub on 2026-11-07:** `mintzocloud-coder/botsteam`; default branch `main`; private repo. README explicitly calls the project **cloud, non-production and in progress**. Its historical checkpoint is dated **2026-10-18**; that snapshot is not proof of current completion. Read HEAD before making claims. The checkpoint preserves the earlier 96 modules, 60 master E2Es, 114 UX items and dependency gates DEP-01–DEP-10. Previous code includes development-only auth, bounded AI staff workflows, approval journal and Temporal fixture tests, but **live payment/supplier/ad/AI production integration is not verified**.

Observed repo stack and commands (verify actual HEAD again): Node >=24, npm workspaces (`packages/*`, `apps/*`, `services/*`), Next.js 16.4.2 and React 19.2.4 in `apps/web`, Drizzle ORM 0.45.4 and Zod 4.6.7 at root, Better Auth/Temporal/Mastra paths referenced in README/status. Sample baseline commands:

```bash
node --version                    # must satisfy repo engine
npm ci --ignore-scripts          # respect repo supply-chain policy; document build exceptions
npm run check
npm test
npm run build --workspace=@botsteam/web
npm run build --workspace=@botsteam/native
npm run verify:http
npm run test:browser --workspace=@botsteam/web   # separately requires working browser runtime
```

**Important:** README's `BOTSTEAM_FIXTURE_AI_STAFF=1` gives development-only entitlements; it must never grant real-world authority or be enabled in production. `scripts/dev-api.mjs` runs the development server on loopback with local embedded PostgreSQL-style data; production must use managed/secured PostgreSQL, durable workers and secrets vault. Prior historical logs are not substitutes for new CI evidence.

**Assumptions requiring external verification, not invented facts:**

| Topic | Planned default | Actual gate |
|---|---|---|
| Candidate suppliers | Universal provider hub; CJ, Doba, Printful, Printify, BigBuy, HyperSKU, EPROLO and owner-supplied URLs are evaluated independently | Account authorization, actual features and budget gate for each provider; no supplier is mandatory |
| First market | Choose after verified merchant account and supplier economics; prioritize one country | PSP onboarding, tax, legal, shipping and returns availability |
| Merchant entity | Owner selects applicable registered entity (India company or US entity if eligible) | Legal/tax/PSP underwriting review |
| Payment | PSP abstraction: Razorpay/Stripe or eligible provider | Country/entity/currency/payment method approval |
| Paid ads | OFF initially | Owner-approved channel accounts, budgets, consent and conversion measurement |
| Own domains | One verified domain per brand/store | Ownership, DNS and TLS validation |
| AI models | Provider-neutral LLM/image/video/STT/TTS adapters | Valid account, API model availability, quotas, costs, terms |
| Hosting | Cloud deployment with managed Postgres, worker and object storage | Chosen provider, region, secret vault, scaling/security review |
| Languages | English storefront + localized markets, Hindi/Gujarati/English owner voice | Terminology, STT/TTS support and language QA |
| Launch cadence | One production pilot store → 3 → more | Measured delivery/returns/finance reliability, not arbitrary deadlines |

Use the authoritative documentation links in §36 and re-check API versions/rates immediately before coding external adapters.

---

# 2. REQUIRED BUSINESS OUTCOMES AND DEFINITIONS

**Primary objective:** Maximize sustainable, *verified* after-variable-cost contribution profit and ultimately net business profit across independently branded direct-to-consumer dropshipping stores, without requiring routine owner prompting.

**Owner-facing outcomes**

- [ ] AI proposes evidence-backed opportunities unprompted, with specific selected store, country, real current supplier freight and estimated risk-adjusted unit contribution.
- [ ] AI can create a new unique branded store from an approved template/config and publish on owner-owned domain without Shopify/WooCommerce.
- [ ] AI sources products, drafts and validates product claims/images, updates stock/prices, builds product pages, SEO and original creative videos.
- [ ] A customer can browse, search, filter, view variant, add to cart, enter address, see taxes/shipping and pay securely.
- [ ] Payment is confirmed via provider backend + verified webhook/API, not browser message.
- [ ] Paid order becomes exactly one supplier purchase with validated stock, cost, delivery lane, budget and customer address; each retry is safe.
- [ ] Supplier's actual acceptance, wallet debit, logistics, tracking, delivery and exceptional refunds are visible.
- [ ] Realized / accrued / forecast revenue and costs are distinct, reconciled and available at store, SKU, order, campaign, supplier and individual agent-action level.
- [ ] AI automatically acts within explicit permissions, can be paused instantly, records why it acted and how actual results compare with estimates.
- [ ] Admin works on mobile/desktop, and optional voice briefing tells owner what AI found/did/needs reviewed.

**Definitions — use consistently:**

- `GMV`: value of submitted transactions by declared policy; never assume paid.
- `Gross sales`: merchandise before discounts/returns; definition documented by report.
- `Net earned revenue`: revenue excluding refunded amounts and taxes collected for authorities, per accounting policy.
- `Payment captured`: PSP evidence; may not equal available payout.
- `Payout settled`: PSP-to-bank receipt, net of payout deductions.
- `Supplier order placed`: provider accepted unique supplier order number; **not yet shipped**.
- `Supplier payment confirmed`: supplier wallet debited / provider payment status confirmed.
- `Fulfilled/shipped/delivered`: independently confirmed logistics milestones.
- `Contribution profit`: net earned revenue minus actual/estimated attributable variable costs, explicitly including supplier COGS/freight, gateway/FX, marketing, duties borne, returns and chargebacks.
- `Net business profit`: contribution profit minus allocated fixed operating expenses and other relevant costs; must show overhead methodology.
- `Predicted trend`: inference based on specified external evidence. Never label as actual sales growth without observed sales data.
- `Automatic`: an independently deployed durable workflow executed under policy after source checks; does not mean the LLM controls arbitrary tools.

**North-star metrics:** verified contribution profit (per day/store/SKU/order), positive contribution order share, customer satisfaction/return rate, on-time delivery, platform uptime, customer payment-to-supplier handoff success and human interventions per 100 orders. Guardrail metrics: unapproved spend $0, duplicate supplier orders 0, false paid orders 0, cross-store data exposure 0, unsupported claims 0.

---

# 3. SYSTEM ARCHITECTURE — FIRST-PARTY, MULTI-STORE

## 3.1 Logical topology

```text
 OWNER (private control account, 2FA)                     CUSTOMERS (public)
           |                                                     |
     AI CEO Dashboard                                      branded domains
     reports/voice/chat                                    Store A/B/C ...
           |                                                     |
  ┌────────▼─────────────────────── CONTROL PLANE ─────────────────▼───────┐
  │ Better Auth + RBAC         Domain router       Store Factory / CMS     │
  │ Owner Policy Engine        AI CEO Scheduler    Agent Tool Registry     │
  │ Decision/Evidence Ledger   Audit/Alerts        Feature flag engine     │
  └────────┬─────────────────────────┬──────────────────────────┬──────────┘
           │                         │                          │
  ┌────────▼──────────┐     ┌────────▼─────────┐      ┌────────▼───────────┐
  │ FIRST-PARTY WEB   │     │ COMMERCE API     │      │ DURABLE WORKERS    │
  │ Next.js page      │◄───►│ Catalog, Price,  │◄────►│ Temporal/work queue│
  │ builder/templates │     │ Cart, Checkout,  │      │ Product/SEO/Video  │
  │ search/content    │     │ Orders, Returns  │      │ AI Dev / Marketing │
  └────────┬──────────┘     └────────┬─────────┘      │ Fulfillment/CEO    │
           │                         │                └────────┬───────────┘
           └─────────────┬───────────┴─────────────────────────┘
                         │
                PostgreSQL + audit/outbox + object storage
                         │
              Event stream / reporting projections
                         │
       ┌─────────────────┼───────────────────┬──────────────────┐
       ▼                 ▼                   ▼                  ▼
 Licensed PSP       Direct suppliers    AI/Media providers   Consent-based
 (secure fields,     (supplier adapter hub)      LLM/STT/TTS/video    ads/email/SMS
 payment webhooks)  order/track         generation           providers
```

## 3.2 Engineering approach

- Start as a **well-modularized TypeScript monolith + durable async worker(s)** to reduce distributed transaction complexity; split services only when load/ownership needs warrant it.
- Storefront: Next.js SSR/ISR where appropriate, React, responsive component library and custom page schema; own domain router. Share production-grade components across store themes.
- Back end: Node 24 TypeScript, Zod input/output validation, Drizzle schema/migrations, Postgres transactions, server-only pricing and payment trust boundary. Match existing framework rather than unnecessarily introducing a second incompatible stack.
- Asynchronous work: Temporal for order/supplier and autonomous agent workflows, plus transactionally persisted outbox; guaranteed *at-least-once* delivery with business idempotency and reconciliations. Do not promise mathematically exactly-once distributed delivery.
- Cache: Redis compatible cache only if needed; avoid cache for authoritative money/order state; add tag/revision invalidation.
- Assets: private signed object storage, malware scan, media transformation workers, CDN; licensed/source-recorded originals.
- Analytics: event ingestion → validated immutable raw facts → Postgres reporting projections/materialized aggregates initially; add columnar warehouse if justified by volume. Do not add heavyweight infrastructure without proof.
- Search: Postgres FTS/pg_trgm initially; optional dedicated engine when measured search latency/data volume requires.
- Security: store isolation enforced at API and DB policies; owner account separate from public customer accounts. No public admin routes without explicit authorization.
- Configuration: typed feature flags, immutable deployment manifests, per-store legal/shipping/merchant configuration and per-provider key references.

## 3.3 Proposed repo layout (adapt to existing paths; don't break legacy)

```text
apps/
  web/                       # existing BotsTeam private control plane where appropriate
  storefront/                # NEW custom multi-store public web app
  owner-console/             # OPTIONAL separate app only if needed; else extend apps/web
  native/                    # existing, reuse only if verified
services/
  api/                       # existing auth/runtime; integrate scope-aware commerce routes
  commerce/                  # owned catalog/cart/pricing/checkout/orders/returns
  ingestion/                 # signed provider webhook ingress + canonical events
  worker/                    # Temporal compositions (or compatible existing workers)
  analytics/                 # ETL, metric registry, projections, reconciliation
  ai-ceo/                   # signal scanner, opportunity planner, policy and memory
  media/                    # image/video/audio job processing and rights ledger
packages/
  contracts/                # Zod, OpenAPI, events and domain states
  data/                     # Drizzle migrations, RLS, query layer
  policy/                   # independent action/spend/security policy evaluator
  suppliers/                # universal supplier registry, auth, adapters, tests
  payments/                 # PSP adapter and signature/settlement validation
  storefront-kit/           # page schema, themes, UI component registry, SEO
  analytics-core/           # metric definitions, attribution, reporting semantics
  agent-tools/              # strictly scoped tools; tool event schema
  shared/                   # time, currency, IDs, logging and utilities
docs/commerce/              # ADRs, runbooks, architecture, threat model, reports
infra/                      # IaC, monitoring, environment/secret manifests
.github/workflows/          # check, test, security, staging/prod release
```

Every added module must define input/output schema, authentication, allowed effects, idempotency policy, logging, error modes, metrics, test fixtures and operational owner.

## 3.4 Initial environments

| Environment | Purpose | Real charges | Dataset | Required controls |
|---|---|---|---|---|
| Local/dev | Implement and test | No financial effects | Synthetic | Dev secrets, fixture flag only here |
| CI | Reproducible automated tests | No financial effects | Ephemeral fixtures | Isolated DB, network-denied destructive tests |
| Staging | Full realistic verification | PSP test + chosen authorized supplier sandbox/API, CJ optional | Synthetic | Dedicated accounts and domains, no live buyers |
| Production | Real commerce | Only within owner delegation | Real customers | Secrets vault, monitoring, backups, limits, audit, incident playbooks |

---

# 4. FEATURE AREAS — DEFINITIVE SCOPE

| ID | Subsystem | Customer/owner capability | Required acceptance |
|---|---|---|---|
| F01 | Brand/Store Registry | Add many independently branded stores with domain/market/currency | Domain resolves correct isolated brand |
| F02 | AI Store Factory | Create and edit themes, pages, menus, copy and SEO | Test and preview before publish |
| F03 | Custom CMS | Home, category, product, FAQ, policy, contact, blog/landing pages | Content versioning and rollback |
| F04 | Catalog/PIM | Product, variant, SKU, attributes, pricing, image rights | No incorrect supplier variant mappings |
| F05 | Universal Supplier Hub | Provider discovery + approved API/OAuth/MCP/EDI/feed/permitted browser integration; multi-supplier product/price/stock/freight/orders/tracking/returns | Per-provider capability matrix and independent sandbox/live proofs |
| F06 | Merchandising | Collections, filters, search, sorting, promos, bundles, cross-sells | Server-authoritative prices |
| F07 | Shopping Cart | Guest and authenticated cart, items, promos, expiration | Reprice/validate before payment |
| F08 | Checkout | Address, taxes, freight, secure PSP, order receipt | Payment server-verified |
| F09 | Order OS | Merchant + supplier state machine, tracking and exceptions | No duplicated supplier purchases |
| F10 | Refunds/Returns | Request, policies, approvals, PSP refund, supplier dispute | Partial/full refund reconciliation |
| F11 | Customers | Registration optional, guest order lookups, preferences | Privacy-safe and secure identity |
| F12 | Marketing | SEO, product feeds, email recovery, creative, paid channels | Consent and spend caps |
| F13 | Creative Lab | Image/video/script/storyboards/voice/subtitles | Verified product claims, licensed media |
| F14 | AI CEO | Proactive insights/decisions/delegation/learning | Runs without daily prompts |
| F15 | AI Developer | Tested site code modifications and rollback | CI+security gates before deploy |
| F16 | AI Customer Care | Support draft/send, order status, complaints, escalation | Sensitive cases correctly escalate |
| F17 | Executive Analytics | Sales, finance, multi-store/custom dashboard | Reconciles from underlying records |
| F18 | Microscopic Analytics | SKU/order/payment/creative/funnel/supplier/AI action | Multi-dimensional drilldowns |
| F19 | Voice & Alerts | Hindi/Gujarati/English executive briefings, chat | Accessible transcript + preference |
| F20 | Finance and Risk | P&L, margin, FX, settlement, cash/credits | Forecast vs actual clearly separate |
| F21 | Admin & Security | Owner RBAC, policy limits, secrets, kill switch | Auditable, fail-closed restrictions |
| F22 | Globalization | Country/locale/currency/shipping/tax rules | Unsupported market blocked |
| F23 | Reliability | Testing, backups, CI/CD, alerts, incident response | SLO and disaster recovery verified |

For each F## deliver: PR(s), tested working functionality, usage instructions, screenshots/recordings, test references, instrumentation, failure cases, security review and release evidence.

---

# 5. FIRST-PARTY WEBSITE/STORE FACTORY — FULL SPEC

## 5.1 Store creation experience (owner or AI initiated)

- [ ] Create store from typed config: `store_id`, legal merchant entity, unique brand/slug, primary domain, target countries/currencies/language, theme, product niche, supplier integration, payment account, shipping/return policies, contact/legal pages.
- [ ] Enforce domain ownership and uniqueness; DNS challenge, TLS, redirect from www/apex, HSTS, sitemap/robots/canonical settings.
- [ ] Preview store on staging subdomain; use clear noindex + prevent payments and accidental production indexing.
- [ ] Brand agent generates name ideas, color tokens, typography, logo prompts, layout and hero assets subject to trademark/brand-rights checks; no claim that domain/trademark is owned until verified.
- [ ] Store factory instantiates approved page templates, navigation, search, categories, product listing, product detail, about, FAQ, contact, shipping, returns, privacy, terms, order tracking.
- [ ] Store theme versions support draft, review, published, rollback and effective timestamp; changes auditable by agent/commit.
- [ ] Each store can have independent catalog, inventory/supplier mapping, legal entity/payment merchant, pricing rules, market, shipping promise and customer list.
- [ ] Global updates to shared components require cross-store visual regression, versioned rollout and canary rollback.
- [ ] Prevent one store's orders/SEO/sitemap/customer/keys/analytics leaking to another store.

## 5.2 Page builder and content model

- [ ] Define typed page schema: `pageId`, `storeId`, `route`, `pageType`, `layoutVersion`, `blocks[]`, SEO fields, localization, published revision, approval state.
- [ ] Block registry: header, nav, hero, rich text, media, feature grid, product grid, recommendations, category tiles, comparison table, reviews from verified sources only, FAQ, testimonials with provenance, policy callouts, newsletter consent, footer, cart drawer, checkout summary.
- [ ] Block config validation: style tokens, spacings, typography, image alt, CTA link permission, mobile order, visibility conditions, accessibility labels.
- [ ] SEO: metadata, canonical, hreflang where valid, XML sitemaps per store, robots.txt, noindex staging/out-of-stock policies, JSON-LD Product/Offer/Breadcrumb structured data using real price/availability, internal linking, redirects, 404/410 decisions.
- [ ] Templates support home, search, category, product, landing, blog, legal, cart, checkout, thank-you, account, tracking and error states.
- [ ] AI can draft content and preview; products have factual provenance and claim approval flags. Prohibit false customer reviews/social proof.
- [ ] Page version diff, scheduled publication, preview, rollback and publish audit.

## 5.3 Customer UX requirements

- [ ] Responsive mobile-first layout; keyboard navigation, focus states, ARIA semantics, alt text and contrast checks, screen reader pass.
- [ ] PDP: title, verified imagery, variant selector, live price, in-stock status, accurate shipping origin/ETA, taxes/duties disclosure, returns policy, contact path and ratings only if genuine.
- [ ] Category: filter/facets by relevant attributes, sorting, availability, pagination and stable URLs.
- [ ] Search: typo tolerance, synonyms, no-results recovery, trend-based search merchandising, rate limit.
- [ ] Cart: quantities, variants, unavailable item handling, coupon validation, shipping estimate and totals; no fake urgency.
- [ ] Checkout: address validation, shipping options, contact details, correct final price, supported payment methods, consent preferences, clear errors, resume recovery, payment retry.
- [ ] Order confirmation: order ID, paid status only after confirmation, email receipt, supplier/delivery updates, customer service contact.
- [ ] Guest order tracking with secure per-order token or verified contact challenge; never reveal an order by sequential ID only.
- [ ] Account optional for purchase where lawful; profile, addresses, orders, returns, preferences, data export/delete.
- [ ] Technical SEO, social previews, content security policy, image loading optimization and asset caching.

## 5.4 AI self-modifying website rules

A website modification is an action transaction: `finding → proposed diff → isolated branch → checks → preview → policy evaluation → canary → observed KPI check → adopt or revert`.

- [ ] AI edits approved storefront/templates/theme/CMS files; not core payment code, auth, secrets, policy engine, migrations or CI safety controls unless a trusted human reviews.
- [ ] No direct AI shell with production secrets, privileged IAM, repo-admin tokens or unrestricted filesystem.
- [ ] Lint/typecheck/tests/Playwright screenshot diffs, responsive checks, link crawl, accessibility, CSP, security scan and Lighthouse-style performance benchmark mandatory.
- [ ] Every deployment links to source commit, effective store(s), test report, canary cohort, changelog and rollback artifact.
- [ ] Automated rollback if checkout errors, conversion down beyond guardrail, latency spikes or security alerts.
- [ ] Theme experimentation is randomized at stable visitor/session cohort; no contaminating variants or retroactive reassignment.

---
# 6. PRODUCT, CATALOG, VARIANTS, PRICING AND SUPPLIER MATCHING

## 6.1 Product discovery and vetting

- [ ] Authorized supplier feed and official trend/keyword source adapters with timestamps, freshness window, market/geo coverage, API quotas, source rights and evidence links.
- [ ] Candidate pipeline: discover → deduplicate → category/brand/IP/safety eligibility → supplier reliability → true delivered cost → demand/competition evidence → risk-scored opportunity → choose existing suitable store → product-content QA → publish/test/pause.
- [ ] Estimate competition and demand from observable, timestamped sources. Do not fabricate search volume, volume trends, profit, competitor sales or ratings; missing data increases uncertainty and may block launch.
- [ ] Vet restricted goods: food, cosmetics, supplements, medical devices, batteries, electronics compliance, children's products, branded/trademarked goods, age-restricted goods, hazardous materials, export control, counterfeit/IP concerns. Category-specific gates, country restrictions and required documentation.
- [ ] Supplier vetting: independent reviews where permitted, supported destination countries, delivery origin, stock freshness, landed cost, available carriers, variant accuracy, MOQ, return/dispute rights, invoice/tax support, no inaccurate dropshipping policy claims.
- [ ] Do not list a product merely because it has high platform sales popularity; reject insufficient margin, long delivery, low quality/uncertain specs, brand-rights concerns and regulated categories.
- [ ] AI must make a shortlist and opportunity score (confidence separate from score); record why candidates were rejected.

## 6.2 Product Information Management (PIM)

Required fields: `store_id`, `product_id`, optional canonical master product, `title`, `slug`, `description`, category/taxonomy, brand rights status, merchant SKU, supplier product ID, supplier variant ID, variant options (size/color/etc.), dimensions/weight, fulfillment location, customs/HS data where known, image/video asset IDs, unit cost, cost currency, stock snapshot, delivery lanes, price history, review provenance, claim evidence and SEO fields.

- [ ] Strict uniqueness `(store_id, sku)` and stable supplier variant mapping; prevent accidental color/size substitutions.
- [ ] One supplier product may map to many branded store SKUs but customer/price/availability remain per store.
- [ ] Products: `candidate`, `draft`, `review_required`, `ready`, `active`, `paused`, `out_of_stock`, `retired`, `blocked_compliance`.
- [ ] Price snapshots and supplier offer records are immutable by revision; prices displayed to checkout users are frozen per checkout quote validity, with revalidation before capture.
- [ ] If supplier price/stock is stale, hide buy button or present accurate availability rather than knowingly selling unsupported stock.
- [ ] System can keep multiple approved suppliers per equivalent variant; substitution requires specification equivalence and policy/customer disclosure.
- [ ] AI product enrichment must preserve real technical dimensions/specifications, true usage claims and licensing; creative-only claims must not change factual spec records.
- [ ] No copied trademarked photos, fake testimonials, counterfeit imagery or invented warranties.

## 6.3 Price engine

Use integer minor units or fixed-point Decimal, with ISO 4217 currencies. Never do monetary calculations in binary floating point.

**Illustrative per-unit pricing:**

```text
supplier_cost_source_currency
+ supplier_shipping_source_currency
+ sourcing/handling fee
+ duties/tax borne by merchant (if applicable)
+ estimated payment gateway fee and FX spread
+ expected refund/return/chargeback allowance
+ attributable marketing CAC estimate
+ any platform/creative cost allocation explicitly chosen
= estimated total variable cost

suggested_price = market-viable price where expected contribution >= margin floor
break_even_CAC = net earned sales revenue - all non-marketing variable costs
risk_adjusted_profit = expected_contribution - confidence/risk reserve per policy
```

- [ ] Provide low/base/high scenario (supplier cost, CPC, CVR, CAC, returns, FX, shipping), expected margin and break-even CPC/CAC.
- [ ] Define whether discount is already netted from revenue; prevent double subtraction. Define refunds and recovered supplier costs explicitly.
- [ ] Show separate gross margin, after-marketing contribution, overhead-adjusted net, estimated vs realized, and settlement currency conversion.
- [ ] Floors configurable per country, store, category, supplier and marketing channel; reject negative actual expected contribution unless specifically authorized experiment with a fixed loss cap.
- [ ] Apply rounding, tax-inclusive/exclusive display, coupon stacking, free-shipping thresholds and localized currency consistently server-side.
- [ ] Reprice within bounded ±% and cooldown intervals; do not oscillate on temporary supplier fluctuations.
- [ ] When cost spikes or shipment ETA worsens, pause sales/ads or reprice under policy and record AI action.
- [ ] Price quote has `quote_id`, `version`, `expires_at`, `source`, `currency`, complete breakdown and hash; checkout requires current quote.

## 6.4 Inventory representation

Supplier inventory is *remote*, not ours. Distinguish supplier-reported stock, estimated availability, locally reserved cart/session quantities, private inventory actually owned, and orders committed. Do not pretend a remote supplier stock read reserves stock. Use `inventory_source`, `observed_at`, `ttl`, `warehouse`, `safety_buffer`, `salable`, `confidence` and validation required before purchase.

---

# 7. UNIVERSAL DROPSHIPPING SUPPLIER HUB — CJ IS ONLY ONE ADAPTER

## 7.1 CJdropshipping adapter example (NOT an exclusive dependency)

Official integration guidance: obtain account API key → access token/refresh → sandbox → query products/variants/stock → calculate freight → create order/payment → logistics/after-sales. Start with API V2 currently recommended by CJ, but validate endpoint availability/field shapes against the owner account and live docs at implementation time. Sandbox create order uses `isSandbox=1` and does not perform actual payment/fulfillment. CJ docs distinguish product order flows, platform-waybill logistics and balance payment; the adapter must explicitly choose and test the appropriate supported path.

**CJ APIs to evaluate** (names reflect published documentation; verify version, method, payload and deprecations):

| Purpose | Candidate CJ API V2 path | Checks |
|---|---|---|
| Access token | `/api2.0/v1/authentication/getAccessToken` | Server-side key storage, refresh, rate limits |
| Token refresh | `/api2.0/v1/authentication/refreshAccessToken` | No token logging; rotation |
| Product query | `/api2.0/v1/product/query` | Pagination/availability fields |
| Variants | `/api2.0/v1/product/variant/query` | Product/VID mapping |
| Stock | `/api2.0/v1/product/stock/queryByVid` | Warehouse, freshness |
| Freight | `/api2.0/v1/logistic/freightCalculate` | Destination, weight, carrier and ETA |
| Create order | `/api2.0/v1/shopping/order/createOrderV3` or current supported flow | Unique merchant order number, sandbox, address accuracy |
| Supplier balance | `/api2.0/v1/shopping/pay/getBalance` | Pre-authorized account and budget |
| Balance pay | `/api2.0/v1/shopping/pay/payBalance[V2]` | Depends on order flow; verify orderType/response |
| Order lookup | `/api2.0/v1/shopping/order/getOrderDetail` | Reconcile timeout without duplicate buy |
| Tracking | `/api2.0/v1/logistic/trackInfo` | Distinct shipped/delivered milestones |
| Webhooks | CJ order/logistics/stock webhook endpoints | Authenticity, retries, signature or alternative verification |
| Disputes | CJ dispute API | Provider account capability and evidence |

**CJ-specific caution:** `payType=2` balance payment may be supported at order creation for certain flow variants, while other flows require confirm + payBalance or parent order/payment ID. Do **not** assume one API variant works for all accounts; store flow-type and branch on documented/provider-verified response. Do not rely on deprecated `cjPayUrl` page-payment output for new automation.

## 7.2 Supplier adapter interface (typed pseudo-code)

```ts
interface SupplierAdapter {
  providerCode: string;
  health(): Promise<ProviderHealth>;
  searchProducts(query: ProductQuery): Promise<ProductSearchPage>;
  getProduct(id: string): Promise<SupplierProductDetails>;
  getVariants(id: string): Promise<SupplierVariant[]>;
  getAvailability(variants: VariantRequest[], destination: Country): Promise<AvailabilityResult>;
  quoteFreight(input: FreightInput): Promise<FreightQuote[]>;
  getBalance?(): Promise<MoneyBalance>;
  createOrder(input: SupplierOrderIntent): Promise<SupplierCreateResult>;
  payOrder?(input: SupplierPayIntent): Promise<SupplierPaymentResult>;
  getOrderStatus(ref: SupplierOrderRef): Promise<SupplierOrderStatus>;
  getTracking(ref: SupplierOrderRef): Promise<TrackingEvent[]>;
  cancelOrder?(ref: SupplierOrderRef): Promise<CancellationResult>;
  openDispute?(input: SupplierDispute): Promise<DisputeResult>;
}
```

- [ ] Implement CJ with typed Zod request/response validation, token renewal singleflight, endpoint-specific rate limits, exponential backoff+jitter on safe reads, structured error codes and trace correlation.
- [ ] Store `merchant_order_id`, deterministic `supplier_order_external_number`, `provider_id`, `provider_order_id`, `payment_reference` and all request hashes. No second create after unknown timeout until `getOrderStatus`/provider reconciliation proves absent.
- [ ] Separate quote/preview from irreversible create and pay; independent spend gate right before payment action.
- [ ] For unavailable stock/freight lane or supplier account limit, set `ON_HOLD` and notify appropriate owner agent; never auto-charge another arbitrary product.
- [ ] Handle multi-line orders, partial supplier acceptance, split shipments, shipping upgrades, address validation and custom duties.
- [ ] Verify webhook source via published mechanism. If provider does not support verifiable webhook signatures, treat webhook as untrusted wake-up and independently confirm via authenticated API polling.
- [ ] Keep fulfillment PII limited to needed address/contact fields; encrypt, restrict logs, observe retention/deletion rules, separate region/merchant credentials.
- [ ] Watchdog monitors supplier wallet balance and committed costs; cannot replenish balance without authorized payment action.
- [ ] Quote freshness TTL and order timeouts configurable, with deterministic fallback and stale indicator.
- [ ] Provider adapter contract tests use real vendor sandbox for confirmed endpoints, mocked fixtures only for deterministic failure injection; keep separate labels.

## 7.3 Universal supplier intake (owner gives website URLs)

For **every** owner-entered supplier URL, classify provider type, discover authoritative integration docs, verify official API/merchant access, available OAuth/login/SSO/MCP/EDI/SFTP/feed options and terms, negotiate/account-verify permissions if needed, then create a scored compatibility report. Capabilities: search/catalog, live variant/stock, shipping/landed-cost quote, direct API order creation, provider payment/wallet, status, tracking, cancel, returns/disputes and data privacy. Providers may support only a subset; do not infer create/pay from product read access. Integrate via a separately versioned capability adapter, not hard-coded CJ IDs. Unsupported features produce a meaningful permission/exception state; **no fake autonomous fulfillment**. See mandatory complete implementation contract §38.


## 7.4 Mandatory architecture decision: any supplier, no commerce-platform requirement

**Core system MUST NOT depend on CJ or any one supplier.** No supplier connection is allowed to force creation of Shopify/WooCommerce/Wix/AutoDS storefronts. The supplier acquisition pipeline is independent from our custom first-party ecommerce backend. Provider adapters implement capability-based *partial support* rather than fictitious full support.

**Connection types and priority, highest first:**

1. `OFFICIAL_API_OAUTH` — approved OAuth 2.x/PKCE authorization; consent screen; server-to-server scoped calls; revocation/refresh.
2. `OFFICIAL_API_TOKEN` — approved API key/PAT/client credentials via owner-managed secret vault, scoped account capability.
3. `OFFICIAL_MCP` — documented remote MCP over HTTPS, OAuth and tool/capability/confirmation constraints; not synonymous with universal REST API; check compatibility with private BotsTeam backend.
4. `AUTHORIZED_B2B_EDI` — private merchant/EDI/AS2/SFTP/FTP(S) order, status, invoice, inventory and shipping files under written supplier agreement.
5. `AUTHORIZED_FEED` — supplier-approved CSV/XML/JSON/Google Sheets/SFTP catalog and prices; **read-only** unless separately negotiated order/purchase route.
6. `PERMITTED_BROWSER_ASSIST` — only after explicit supplier permission and owner account consent, secure isolated automation of normal UI steps; guard against site changes and session expiry. It **cannot** defeat OTP/CAPTCHA/identity verification/anti-bot walls. Manual owner intervention for challenges.
7. `MANUAL_PORTAL` — connected supplier with manual purchase/payment if no lawful API. Product research/listing can still be automated where content licenses allow. Never present as `AUTO_PURCHASE_READY`.
8. `UNSUPPORTED` — do not integrate, no guessing credentials, no covert scraping.

**Engineering requirement:** The new provider onboarding wizard must accept any supplier **URL and optional friendly name** and perform safe discovery of publicly accessible provider integration docs, product feed terms, account requirements and support contacts. Discovery does **not** imply permission to scrape; the result is a staged capability assessment. It must permit providers with no common public API, but mark write flows `BLOCKED_BY_PROVIDER` until documented permitted access exists. Ask the owner for one missing connection/permission step only at the corresponding gate.

## 7.5 Provider candidate registry — examples, not promises

These provider profiles are **implementation research targets**. Check provider documentation, business account eligibility, API version, pricing, access restrictions and exact owner account scopes again at build time. Never hallucinate undocumented endpoints. A platform's *published public API* may serve its own channel integrations but not allow our independent custom store without separate approval.

| Provider / network | Initial documented path | What must be confirmed for our custom store | Initial policy |
|---|---|---|---|
| **CJdropshipping** | Official API V2, account API key/tokens, order/payment/logistics | API role, product/VID IDs, freight, order mode, wallet debit, track/dispute, shipping lanes | Direct API candidate; optional |
| **Doba** | Published **Retailer API** for supplier products, dropship purchase orders, logistics | Retailer plan/API entitlement, rate limits, true all-in cost and payment method | Direct API candidate |
| **Printful** | Official private token / OAuth API for own custom store orders and catalog | POD artwork rights, actual products/variants, fulfillments, invoices, shipments, billing | Direct API candidate for print-on-demand |
| **Printify** | Official token-based API for non-native integrations | Account shop/channel mapping, creation/publish/order/payment path for custom app, product/print supplier cost | Direct API candidate for print-on-demand |
| **BigBuy** | Official BigBuy API user guide, order/carrier services | Paid pack/API entitlement, country lanes, wallet/payment semantics, sandbox key | Direct API candidate after paid eligibility |
| **HyperSKU** | Official help says **Open API** available for unsupported store platforms | Request integration docs, app/account approval, API fulfillment/order/tracking/fees | Direct API candidate on approved access |
| **EPROLO** | Official API, documentation provided by support/account rep | Request API via account support, confirm actual order/payment scopes | Approval-gated API candidate |
| **Zendrop** | Official remote MCP developer docs, OAuth/access token scopes | Can a private BotsTeam server connect, does owner account allow standalone store fulfillment, confirmation/billing constraints | Conditional; never bypass vendor confirmation |
| **DSers** | Official remote MCP OAuth 2.1 + PKCE | Current official MCP requires a Shopify or Wix store; if still required, **cannot be used as the custom-store fulfillment backbone** | Incompatible until first-party independent integration confirmed |
| **AutoDS** | Official advertised automation/API offerings | Third-party developer API credential availability, supported channel requirement, supplier wallet/orders/tracking rights | Contact-vendor gate; not guaranteed |
| **AliExpress Dropshipping** | AliExpress Open Platform, developer approval/OAuth; old Dropshipping docs explicitly labeled deprecated | Current replacements for product/order/shipping APIs, developer/buyer eligibility, dropshipper program; payment support | Legacy/conditional; do not use deprecated API blindly |
| **Spocket** | Official store integrations/provider partnerships | Public owner-accessible programmatic product/order APIs for *our own* custom website, account-specific permission | Research/support approval gate |
| **Syncee** | Store integrations and supplier feeds; supplier side may support feed/API | Whether retailers with a completely custom store have approved API ordering and tracking | Research/support approval gate |
| **Modalyst** | Retailer/supplier integration capabilities to research | Standalone custom storefront order/payment API, tariffs, feed rights | Research/support approval gate |
| **Wholesale2B** | Product/order platform integrations and feeds to research | Approved external API access and direct purchase/tracking for custom stores | Research/support approval gate |
| **Inventory Source** | Supplier directory/feed/order automation services to research | Customer-specific API/EDI support without third-party storefront dependency | Research/support approval gate |
| **Dropified** | Automation service and supplier integrations to research | External API independence and valid account authorization | Research/support approval gate |
| **Alibaba / 1688 suppliers** | Direct B2B supplier agreement/API/EDI where separately authorized | Wholesaler MOQ, blind-ship agreement, customer address handling, legal export/import, order API/billing | **Not** generic one-click consumer dropship by default |
| **IndiaMART / India suppliers** | Supplier-authorized feed, own B2B API/EDI or explicit partner agreement | Individual vendor supports drop shipping, COD/returns, delivery, stock feed and invoicing | Per-vendor approval, not marketplace-wide promise |
| **Custom supplier website / private wholesaler** | URL discovery + vendor documentation + contact + business approval; permitted login as last resort | Legal order submission, stock/quote, wallet/payment, tracking, address, return agreement | Owner-specific adapter/assisted/manual if necessary |
| **Owner-supplied future supplier** | Same `ProviderOnboarding` process | All capabilities independently tested on their own real/sandbox account | Registry supports unlimited provider definitions; capacity quota monitored |

**Verified public references at drafting time (2026-11-07):**
- CJ official developer guide: https://developers.cjdropshipping.com/en/api/start/development.html
- Doba Retailer API: https://open.doba.com/
- Printful API: https://developers.printful.com/docs/
- Printify custom API/token: https://printify.com/printify-api/ and https://help.printify.com/hc/en-us/articles/4483626447249-How-can-I-generate-an-API-token
- BigBuy official API user guide (PDF): https://www.bigbuy.eu/public/doc/Guia_API_BigBuy_EN.pdf
- HyperSKU Open API claim: https://support.hypersku.com/en/articles/2941652-what-s-hypersku-how-to-sign-up-and-get-started
- EPROLO API access process: https://eprolo.com/eprolo-api/
- Zendrop remote MCP API: https://support.zendrop.com/en/articles/14461568-zendrop-mcp-developer-documentation
- DSers official MCP **store prerequisite**: https://dsers.com/en/mcp-server
- AliExpress deprecated DS docs: https://developer.alibaba.com/docs/doc.htm?articleId=120418&docType=1&treeId=762
- AutoDS advertised API (access not proven): https://www.autods.com/api/
- Syncee support capability explanation: https://syncee.com/faq

## 7.6 Universal `SupplierAdapter` SDK (implement in TypeScript + Zod)

```ts
type AccessMode =
  | 'official_api_oauth' | 'official_api_token' | 'official_mcp'
  | 'b2b_edi' | 'approved_feed' | 'permitted_browser_assist'
  | 'manual_portal' | 'unsupported';

type SupplierCapability =
  | 'catalog.search' | 'catalog.read' | 'variant.read'
  | 'stock.read' | 'price.quote' | 'freight.quote'
  | 'order.preview' | 'order.create' | 'order.read'
  | 'order.pay' | 'order.cancel' | 'shipment.read'
  | 'tracking.push' | 'tracking.poll' | 'return.create'
  | 'dispute.create' | 'refund.read' | 'wallet.read'
  | 'webhook.subscribe' | 'brand.packaging';

type CapabilityStatus = 'verified_sandbox' | 'verified_live'
  | 'documented_unverified' | 'entitlement_required'
  | 'permission_denied' | 'unsupported' | 'degraded';

interface SupplierAccountConnection {
  connectionId: string; providerKey: string; merchantEntityId: string;
  legalEntityVerified: boolean; accessMode: AccessMode;
  credentialVaultRef?: string; scopes: string[]; countryScope: string[];
  consentRecordId?: string; expiresAt?: string; lastRefreshAt?: string;
  disabledAt?: string; authHealth: 'ready' | 'expired' | 'revoked' | 'review';
}

interface SupplierCapabilityManifest {
  providerKey: string; adapterVersion: string; docsUrl: string;
  termsVerifiedAt?: string; accountVerifiedAt?: string;
  capabilities: Record<SupplierCapability, CapabilityStatus>;
  rateLimits: Record<string, {perMinute?: number; perDay?: number}>;
  supportedShipTo: string[]; knownCurrencies: string[];
  sandboxAvailable: boolean;
  fulfillmentMode: 'automated' | 'approval_required' | 'manual_only';
  requiresOtherCommercePlatform: boolean;
  paymentModes: Array<'wallet'|'invoice_credit'|'provider_approved_card'|'manual'>;
}

interface SupplierAdapterV2 {
  providerKey: string;
  initialize(context: {connectionId: string; secretRef: string}): Promise<void>;
  health(): Promise<ProviderHealth>;
  discoverCapabilities(): Promise<SupplierCapabilityManifest>;
  searchProducts?(q: ProductQuery): Promise<ProductSearchPage>;
  getProduct?(providerProductId: string): Promise<SupplierProductDetails>;
  getVariants?(providerProductId: string): Promise<SupplierVariant[]>;
  getAvailability?(input: AvailabilityRequest): Promise<AvailabilityResult>;
  quotePrice?(input: SupplierQuoteInput): Promise<SupplierPriceQuote>;
  quoteFreight?(input: FreightInput): Promise<FreightQuote[]>;
  previewOrder?(intent: SupplierOrderIntent): Promise<SupplierOrderPreview>;
  createOrder?(intent: SupplierOrderIntent, idempotencyKey: string): Promise<SupplierCreateResult>;
  reconcileOrder?(merchantSupplierRef: string): Promise<SupplierOrderStatus>;
  payOrder?(intent: SupplierPayIntent, idempotencyKey: string): Promise<SupplierPaymentResult>;
  getOrderStatus?(ref: SupplierOrderRef): Promise<SupplierOrderStatus>;
  getTracking?(ref: SupplierOrderRef): Promise<TrackingEvent[]>;
  cancelOrder?(ref: SupplierOrderRef): Promise<CancellationResult>;
  requestReturn?(intent: SupplierReturnIntent): Promise<SupplierReturnResult>;
  openDispute?(intent: SupplierDispute): Promise<DisputeResult>;
  getBalance?(): Promise<MoneyBalance>;
  verifyWebhook?(rawBody: Uint8Array, headers: Record<string,string>): Promise<VerifiedSupplierEvent>;
}
```

**Implement safely:** No connector method may be invoked unless its capability is `verified_sandbox`/`verified_live` for the **specific account, country, currency, item and permission**. An adapter may be read-only even if some other account supports ordering. All money and PII effects require independent policy service. Do not let the agent invent new tool names/endpoints to bypass this registry.

## 7.7 Dynamic supplier registration, login and authorization journey

1. `Supplier Hub → Add Supplier → paste URL` or select catalog option. Domain normalized; protect SSRF (no internal/private-IP fetch), redirects, malicious HTML, embedded instruction injection.
2. Resolve known provider from verified registry OR create `provider_candidate` with `unknown` capability status and no access yet.
3. Fetch official public integration/partner docs where permitted; record source URL, retrieval timestamp, ToS constraints, API version, quota/pricing/region and account prerequisites. Confidence `unverified` until owner/engineer proves access.
4. Show one or more **safe authorization choices**: official OAuth redirect+PKCE (state, nonce, exact redirect URI), account-generated API key/PAT directly to secrets vault, authorized SFTP/EDI config, or owner-assisted login only where explicitly permitted. For third-party consent pages, owner signs in on provider domain, not our own fake login form.
5. Do not ask the owner to paste passwords, OTPs, session cookies or raw token secrets into chat, prompts or GitHub. Vault stores encrypted tokens; model sees only `connection_id`, scopes and non-sensitive health.
6. Request **only the exact minimum required scopes**: catalog read first, then inventory/quote, later order create/pay and tracking separately. Record consent/version/expiry and grant provenance; allow revoke/disconnect on demand.
7. After authorization, run provider-backed `getAccountCapabilities`/probe with *no charges*. Mark every method verified/unverified/denied, count quotas and estimate extra plan/API cost.
8. Test order preview and fulfillment in provider sandbox first; if no sandbox, carefully use provider's approved no-charge test method. A real paid smoke test requires separately approved cap and account funding.
9. Configure signed webhooks if supported and authenticate them. If signatures unverifiable, treat messages as hints and poll authenticated API for authoritative state.
10. Owner dashboard displays `Connected`, `Read-only`, `Purchase-ready`, `Tracking-ready`, `Auth expired`, `Insufficient quota`, `Confirmation required`, `Provider blocked` with exact reason and expected owner action.
11. Credential rotation/reconnect and revoke affect pending workflows: do not auto-switch to another account or charge a different provider without verified policy authority.
12. If supplier only supports browser flow, document written Terms permission + owner consent. Use dedicated hardened cloud browser with isolated profile/session, allowlisted domains, approved screen controls, no credential export, audited screenshots, strict per-step checks and safe recovery. Require human for CAPTCHA/OTP, anti-bot blocks, changed UI, identity checks and payment challenges. **Never automate violation/bypass.**
13. If login alone is available with no approved automation and no API, allow product-sourcing research only where permitted, and manual fulfillment queue. Mark **NOT full autopilot**.
14. One provider account may be linked to multiple stores, but customer data, per-store budgets, profit accounting and supplier references remain isolated. Distinct provider accounts never share tokens.

## 7.8 Multi-supplier sourcing, ranking and fallback engine

For each product candidate, use a normalized `ProductFamily → ProductVariant → SupplierOffer` model. Many providers can offer equivalent items, but match variants based on verified identifiers/GTIN/attributes, not only title or image similarity. Confirm brand/IP permission, material, dimensions, region, manufacturing/quality claims and media license. Maintain manual review for high-confusion matches.

**Source-of-truth quote record:** `provider_account_id, supplier_id, supplier_offer_id, variant_id, quantity, stock_seen_at, stock_ttl, ship_from, ship_to, destination_postcode_zone, shipping_method, handling_days, delivery_p50_p90, promised_max_days, product_cost_minor, currency, shipping_cost_minor, packaging_cost_minor, taxes_duties_minor_est, extra_platform_fee_minor, fx_snapshot, payment_method, estimated_return_loss, risk_score, expires_at, evidence_url/provider_ref, approval_status`.

**Cost formula:** `expected_contribution = (net_collected_after_indirect_tax_and_discounts) − landed_supplier_cost − gateway_and_fx_fees − attributable_marketing − return_chargeback_allowance`. For seller compliance, display actual vs estimated, origin country and delivered ETA separately. Store supplier option, not single supplier hardcoding.

**Ranking policy:** product correctness/IP → destination shipping legality → supplier inventory freshness → total delivered cost → delivery reliability → customer service/return capability → historical defect/refund rate → budget and account capability → forecast margin. Non-price quality gates always apply; no supplier chosen solely for cheapest price.

**Cross-provider failover:** Before payment capture, list acceptable alternatives; after customer payment and before placing provider order, re-quote original and alternatives; if quote drifts or supplier unavailable, hold and decide under exact owner-approved substitution/ETA/price policy. **Do not silently substitute different products, sizes, quality, or unapproved shipping dates.** On unknown provider create/pay timeout, reconcile original provider first; never purchase twice from a new provider while the first may have accepted. If supplier change modifies customer's promised terms, obtain legally required customer consent or cancel/refund.

**Multi-item orders:** detect provider split, create separate idempotent fulfillment intents per distinct supplier shipment, aggregate customer tracking and total shipping. Prevent duplicate shipping charges and keep all line-level provider refs. Combine packages only when the provider explicitly supports it. `delivered` at overall order is true only after all required shipments delivered and dispute state permits it.

**Dropshipping integrity:** supplier agrees to blind/direct shipping and acceptable packing slip/invoice; confirm supplier branding, return address, customs declarations, HS codes, import duties, branded-product authorization and product-safety restrictions for each destination. Supplier may ship from a different region than advertised; always use verifiable origin.

## 7.9 Provider purchases/payment — actual authorization and exactly-once behavior

```
CUSTOMER_PAYMENT_CAPTURED
 → validate PSP settled/captured state, amount, currency, anti-fraud flags
 → evaluate purchase eligibility (supplier account, product, legal market, wallet/credit, spend caps)
 → fetch LIVE provider stock and quote; verify margin and delivery promise
 → reserve internal budget against global/store/vendor/day/month with DB transaction
 → create one stable fulfillment intent (merchant_order_id + line_group + provider/account)
 → provider order preview if supported
 → create provider order once (external merchant reference/idempotency token)
 → independently reconcile provider order when response is uncertain
 → authorize exactly one provider payment by supported wallet/credit/tokenized PSP flow
 → confirm actual supplier payment/acceptance (do not equate created with paid)
 → subscribe/poll tracking; update customer and order economics
 → final delivery/return/refund/settlement reconciliation
```

Hard rules: No stored card details. No AI-controlled arbitrary bank transfers or wallet top-ups. Owner configures supplier account funding/payment method separately. Provider payment could occur *within createOrder* (wallet debit), in separate `payOrder`, by later invoice, or not be automatable; adapter must declare `payment_modes` and effect boundary precisely. Use one transaction ledger for budget reservations; reconcile unknown statuses and original provider order reference, do not claim hard exactly-once remote effects without provider idempotency support. When provider account prevents no-confirm purchases, respect required confirmation and mark automatic fulfillment unavailable until an officially supported recurring authorization exists.

## 7.10 Supplier capability QA and release gates

For EACH enabled provider, run and retain results:

- [ ] Account/role/API entitlement and integration ToS verified, including direct first-party storefront compatibility.
- [ ] Catalog permission and variant/price/currency/stock accuracy verified from authorized source.
- [ ] Shipping lane and final delivered quote verified for supported countries/ZIP/weight.
- [ ] Supplier support for direct-to-customer order/blank packaging/returns and product rights verified.
- [ ] Fresh quote recheck and concurrency-safe budget reservation.
- [ ] API/MCP/EDI/user-login permitted scopes and consent expiry/revocation tested.
- [ ] Publish product only with permission and accurate supplier-backed claims.
- [ ] Test-mode create/order-status/tracking if provider supports it; otherwise feature marked unavailable.
- [ ] Payment path documented: wallet, credit terms, approved tokenized mechanism or manual; never assume login makes checkout automatable.
- [ ] Exactly-once effects and timeout reconciliation tested; provider-specific 429 and order duplicate cases covered.
- [ ] Split shipment, cancel, return, refund, disputes and tracking latency tested or explicitly marked unsupported.
- [ ] Webhook verification / fallback authenticated polling.
- [ ] Account security: token vault, OAuth state/PKCE, rotation/revoke, safe logging, encrypted PII, tenant isolation.
- [ ] PII processing and data residency/retention checked per country.
- [ ] Paid canary order only with owner-defined caps and compliance approvals; receipt plus real tracking reconcilable.
- [ ] Failover selection does not duplicate paid provider orders.

## 7.11 Multi-supplier Owner Dashboard pages and reports

Implement `Suppliers` (directory + add URL), `Connections` (OAuth/API/EDI/login health, permissions, scopes and expiry), `Capability Matrix`, `Provider Catalog`, `Supplier Offers`, `Source Comparison`, `Quote History`, `Supplier Wallet/Spending`, `Order Dispatch Queue`, `External Orders`, `Tracking`, `Returns/Disputes`, `Provider Errors`, `Account Reconnect`, `Supplier Performance Scorecards`, `Fulfillment Profitability`, `Provider API Usage/Subscription Costs`, `Browser Assisted Actions` (where permitted), `Manual Action Queue`, `Provider Audit`, and `Provider Diagnostics`.

Every table filters by store, supplier account, market, warehouse, product, SKU, fulfillment method, time, auth status, capability, currency, and cost. Drill to raw evidence and distinguish observed vs estimated. AI CEO must rank **the best supplier per product and per destination**, observe stock/price changes, proactively move listings into safe holds or change recommended prices, and send decision reports without prompting.

---

# 8. CART, CHECKOUT, PAYMENT, IDENTITY AND TAX

## 8.1 Shopping cart

- [ ] Guest browser cart with cryptographically random opaque session token, httpOnly secure cookie where applicable; server-side canonical item variant and price, quantity controls and expiry.
- [ ] Authenticated cart merge after sign-in with conflict rules; no cross-store cart bleed; abandoned cart TTL and consent-based recovery.
- [ ] Promotions: product-level, order-level, BOGO/bundles if desired, percent/amount, threshold, country/customer eligibility, redemption limit, start/end, exclusions, stacking rules, quote recalculation.
- [ ] At checkout start, lock/revalidate the quote with real stock freshness, tax/shipping, merchant/legal entity and currency; apply price expiry and notify transparently if cost changed.

## 8.2 Customer identity, address and consent

- [ ] Guest checkout; optional customer account via verified email/phone or secure provider; never force account unnecessarily.
- [ ] Contact verification for account recovery and sensitive order changes; passwordless/email or MFA where appropriate.
- [ ] Address validation, country restrictions, province/zip normalization, shipping instructions, supported carrier; PII encryption and least privilege.
- [ ] Clear opt-in for marketing, unsubscribe, retention, cookie-consent preferences and regional requirements; never bundle marketing consent into required purchase terms.
- [ ] Account order history, request return/cancel, invoice/receipt availability as legally applicable; secure customer contact paths.

## 8.3 Payments: PSP abstraction, not a new payment processor

```ts
interface PaymentProvider {
  createCheckoutSession(quote: SignedServerQuote, buyer: BuyerContext): Promise<PaymentSession>;
  verifyCallbackSignature(rawRequest: Uint8Array, headers: Headers): VerifiedCallback;
  queryPayment(paymentRef: PaymentRef): Promise<PaymentAuthoritativeState>;
  capture?(paymentRef: PaymentRef): Promise<PaymentAuthoritativeState>;
  refund(paymentRef: PaymentRef, amountMinor: bigint, reason: string): Promise<RefundResult>;
  queryRefund(ref: RefundRef): Promise<RefundAuthoritativeState>;
  listSettlements(range: DateRange): Promise<SettlementBatch[]>;
}
```

- [ ] Select eligible PSP after merchant KYC by legal entity/region/currencies. India Razorpay, global Stripe or other eligible provider only after live underwriting and API availability.
- [ ] Payment collection uses PSP-hosted fields/redirect/payment page; no raw PAN/CVV stored in our DB, logs, browser analytics or AI prompt.
- [ ] Server creates payment order/session using canonical quote, provider currency/minor units, tax and shipping; never trust JS supplied price, amount or currency.
- [ ] Verify callback/webhook signature on **unaltered raw body**, timestamp/replay tolerance where applicable, provider event uniqueness and secret rotation; return success acknowledgment only after persistence.
- [ ] Query provider authoritative state to establish captured payment, amount, currency, merchant/account, not duplicate, not refunded. A `payment_authorized` signal is not automatically `captured`.
- [ ] Generate merchant order in DB transaction with payment intent and outbox; reserve internal fulfillment intent; async supplier workflow triggered once.
- [ ] Refunds: full/partial, multi-capture, partial returns, rejected refund, currency and processing fee effects; never double refund.
- [ ] Reconcile captured payments, refunds, chargebacks, PSP fees, payouts and deposits daily; separate expected vs settled and flag mismatch.
- [ ] Declined, pending, expired, contested, manually reviewed and abandoned payments do not trigger supplier ordering.
- [ ] Preserve provider webhook trace ID, request hash, verified timestamp, external event ID and retry details; redact personal/sensitive fields.
- [ ] Implement 3-D Secure/SCA or equivalent where PSP requires it; don't bypass customer authentication.
- [ ] Webhook signature secret stored only in vault and restricted service environment.

## 8.4 Country/tax/shipping behavior

- [ ] Merchant entity per store, merchant of record, shipping origin, consumer market and applicable taxes configured; only enabled markets can accept checkout.
- [ ] Store payment settlement currency distinct from display currency; FX source/timestamp and rounding recorded.
- [ ] Delivered landed cost includes supplier freight, provider handling, customs/merchant-borne duties and jurisdictional taxes as relevant; visible customer delivery fees/tax disclosures must be accurate.
- [ ] Tax calculation via versioned rules or licensed tax service where appropriate; human tax/legal signoff required per market. Never hard-code a flat 0% tax globally.
- [ ] Digital receipts/order invoices and return terms available for markets as applicable; consumer rights, privacy terms and accessible contact details reviewed before go-live.
- [ ] Shipping promises based on verified supplier/provider evidence + explicit handling buffer, never fabricated “next-day” promises.

---

# 9. ORDER, PAYMENT, SUPPLIER FULFILLMENT AND RETURNS STATE MACHINES

## 9.1 Merchant order phases

```text
CART_ACTIVE
  -> CHECKOUT_QUOTED
  -> PAYMENT_PENDING
  -> PAYMENT_CAPTURED_VERIFIED
  -> SUPPLIER_VALIDATION
  -> PURCHASE_APPROVED_BY_POLICY
  -> SUPPLIER_SUBMISSION_PENDING
  -> SUPPLIER_ACCEPTED
  -> SUPPLIER_PAID_CONFIRMED
  -> PREPARING_SHIPMENT
  -> SHIPPED
  -> IN_TRANSIT
  -> DELIVERED
  -> CLOSED
```

**Exceptions:** `PAYMENT_FAILED`, `PAYMENT_EXPIRED`, `PAYMENT_REFUNDED`, `STOCK_HOLD`, `PRICE_DRIFT_HOLD`, `ADDRESS_HOLD`, `INSUFFICIENT_SUPPLIER_BALANCE`, `COMPLIANCE_HOLD`, `SUPPLIER_CREATE_UNKNOWN`, `SUPPLIER_PAYMENT_UNKNOWN`, `CANCEL_REQUESTED`, `CANCELLED`, `PARTIAL_FULFILLMENT`, `RETURN_REQUESTED`, `RETURN_APPROVED`, `RETURN_REJECTED`, `REFUND_PENDING`, `PARTIAL_REFUNDED`, `REFUNDED`, `CHARGEBACK`, `LOST_PACKAGE`, `DELIVERY_EXCEPTION`.

Implement states as explicit legal transitions with actor/reason/timestamp; avoid a single mutable `status` enum that conflates payment and shipment. Separate aggregate axes `payment_status`, `merchant_order_status`, `supplier_purchase_status`, `fulfillment_status`, `return_status` and `refund_status`. Persist complete transition history.

## 9.2 Exact customer paid-order workflow

1. **Webhook intake:** receive raw PSP event on protected endpoint. Verify signature; persist incoming payload hash and unique provider event ID in same durable transaction, ack retried duplicate idempotently.
2. **Authoritative payment proof:** read provider payment status (or verified capture event with required fields) and compare merchant account/currency/amount/quote/order; set `CAPTURED_VERIFIED` only when consistent.
3. **Emit outbox:** transactionally add `order.payment_verified` keyed to order/provider. Temporal starts or resumes workflow with deterministic business ID; repeated starts do not duplicate work.
4. **Supplier recheck:** get current variant availability, product restrictions, destination lane, freight and final costs. Check delivery ETA and net contribution floor; if stale/failed, hold and initiate customer-respecting cancel/refund policy.
5. **Money policy:** independent evaluator checks owner-approved `max_per_supplier_purchase`, `daily_spend`, `wallet_balance_floor`, country, store, SKU, supplier allowlist, risk, cumulative budget and quote revision. No money transfer if policy missing.
6. **Supplier create intent:** generate fixed supplier external order number and operation ID, save intent before calling provider. Call `createOrder` at most once in normal path. On timeout read provider by external ref; reconcile; do not blind retry create.
7. **Supplier payment:** only after confirmed supplier create and budget recheck. Persist `SUPPLIER_PAYMENT_PENDING` before provider call, handle ambiguous response with provider lookup and financial ledger; no blind double wallet debit.
8. **Provider confirmation:** record real CJ order ID, amount/currency, payment status and expected fulfillment. If paid order cannot be supplied, escalate and follow refund/alternative fulfillment policy.
9. **Tracking:** subscribe/poll official logistics; map provider statuses to `not_shipped`, `shipped`, `in_transit`, `out_for_delivery`, `delivered`, `exception`, `returned`; timestamps and carrier refs stored.
10. **Customer updates:** send consent-compliant transactional email/SMS with accurate milestones; do not send a fake tracking number or declare shipped prematurely.
11. **Close and reconcile:** on delivered, reconcile actual supplier cost, fee, ads attribution, PSP settlement/refunds and compute realized contribution with later return adjustments.

## 9.3 Order edge cases (test each)

- [ ] Webhook arrives twice / out-of-order; no duplicate order or supplier charge.
- [ ] Payment gateway redirects successful but payment is not captured; no supplier order.
- [ ] Payment authorized but capture pending; hold supplier purchase.
- [ ] User pays but supplier stock disappears or price spikes; hold, customer communications, refund path.
- [ ] Supplier API times out **after** creating order; reconcile by external key without a second create.
- [ ] Supplier API accepts order but wallet payment fails; keep distinct states, retry only when safe and reconcilable.
- [ ] Supplier wallet balance insufficient; never auto-fund without explicit authorization.
- [ ] Multi-item basket has different warehouses; split shipments and per-line tracking, cost and delivery.
- [ ] Customer cancels between capture and supplier purchase; serialization with refund/cancel workflow.
- [ ] Cancel request after supplier shipped; enforce published return policy, no impossible instant supplier cancellation.
- [ ] Delivery returned-to-sender, lost, failed last mile, refused, damaged, invalid address; compensation and support.
- [ ] Partial refund or chargeback after shipment; post to financial ledger, retain evidence, update profit.
- [ ] Country embargo, unsafe product, legal complaint, supplier policy change; stop relevant listings and purchases.
- [ ] Replayed or forged tracking webhook; confirm independently where authenticity cannot be established.
- [ ] Idempotency key conflict with different payload; block and alert.
- [ ] Worker/process/node restarts at every transition; deterministic replay and no duplicated money effects.

## 9.4 Returns, refunds and support

- [ ] Customer self-service request: select order item, quantity, reason, evidence/photos, timeline, preferred remedy.
- [ ] Policy rules by store/market/category, legal override priority, warranty/defect/merchant fault vs change-of-mind, partial returns.
- [ ] RMA, shipping label/return address only when authorized and real; distinguish return to supplier vs alternate warehouse/merchant address.
- [ ] Customer communications: receipt of request, expected resolution, approved/rejected rationale, refund-processing ETA from PSP.
- [ ] Safe automatic refunds only under explicit cap and criteria; suspicious/fraud/high-value disputes escalate.
- [ ] Supplier dispute with evidence; record possible supplier credit separate from actual collected credit.
- [ ] PSP refund server-created with idempotency, webhook and provider state reconciliation; never treat request submission as settled refund.
- [ ] Chargeback evidence and deadline tracking, ledger reserve, escalation and product/supplier quality feedback loop.

---

# 10. OWNER-LEVEL PROACTIVE AI CEO — ZERO DAILY PROMPTS

## 10.1 Continuous independent business cycle

```text
SENSE → VALIDATE SOURCES → DISCOVER OPPORTUNITIES → COST/FORECAST
  → RANK & SELECT STORE → DECIDE & DELEGATE → EXECUTE UNDER POLICY
  → VERIFY POSTCONDITIONS → MEASURE ACTUAL OUTCOME → LEARN & BRIEF
  → REPEAT (durable schedules AND event-driven triggers)
```

The CEO is not a long-running chat session; it is an **always-on deployed event-driven and scheduled service**. State, budgets, findings and workflow execution must survive process restarts, deploys and provider outages. It must operate meaningfully for at least **7 consecutive sandbox days with zero owner messages** and produce evidence-based outcomes. No fake ongoing activity from static scripted cron messages.

## 10.2 Signals to observe

| Input | Signals | Freshness / risk treatment |
|---|---|---|
| Market | authorized keyword trends, category demand, seasonality, search intent, competitor price/availability, platform trend indicators | Source/time/geo/confidence; no invented volume |
| Supplier | newly added items, inventory changes, cost/freight/currency, warehouse changes, provider performance, policy alerts | Fresh quote before publish/purchase |
| Website | visitors, PDP views, cart rate, checkout failures, conversion, search failures, CWV, browser errors | Bot-filtered, consent aware |
| Marketing | impressions, spend, CPC, CTR, attributed orders, CAC, fatigue, budget pacing | Actual verified spend vs ad platform reported results |
| Customer | support topics, satisfaction, repeat purchase, returns, complaints, delivery issues | PII minimized, no fake sentiment |
| Finance | captured vs settled sales, refunds, payouts, supplier wallet costs, FX, margins, tax/duties liability | Ledger-backed, late-arrival adjustments |
| Operations | failed payments, supplier create unknown, tracking stale, webhook retry backlog, security alarms, test regressions | Immediate fail-closed alert |

## 10.3 Opportunity scoring & decision contract

Each candidate must produce the following **structured, versioned object**, filled from actual data or explicit unknowns (never guessed):

```json
{
  "case_id": "opportunity-uuid",
  "evaluated_at": "ISO-8601",
  "product": {"supplier_product_id": "...", "verified_variant_ids": ["..."]},
  "sources": [{"kind": "supplier|trend|competitor|internal", "reference": "...", "observed_at": "ISO-8601"}],
  "store_id": "verified-own-store-id",
  "target_country": "US",
  "trend": {"direction": "up|flat|down|unknown", "observed_signal": null, "confidence": "low|medium|high"},
  "landed_cost": {"amount_minor": 1200, "currency": "USD", "quote_id": "...", "expires_at": "ISO-8601"},
  "proposed_price_minor": 2999,
  "fees_estimate_minor": 210,
  "cac_range_minor": [500, 900],
  "returns_allowance_minor": 100,
  "contribution_range_minor": ["calculated-low", "calculated-high"],
  "break_even_cac_minor": "calculated-value",
  "risk_flags": [],
  "decision": "hold|draft|test|publish|scale|pause|retire",
  "reasons": [],
  "requires_human": false,
  "policy_decision_ref": "...",
  "planned_actions": ["..."],
  "verification_plan": ["..."]
}
```

Use strings for large Decimal/money if needed and real typed schemas, not permissive `any`. The JSON above is *shape illustration*, not populated market data. Store confidence **and** uncertainty reasons independently. If underlying data is missing, use `unknown` and hold action rather than invent metrics.

Ranking factors: observed trend with geography, supplier on-time/reliability, quality/compliance, shipping time, competitor density, risk-adjusted contribution, cash outlay, expected CAC, store audience relevance, likelihood of returns, existing inventory exposure, seasonality and source freshness. Weighting is configurable and versioned; backtest on past verified outcomes. Avoid confusing correlation with causation.

## 10.4 Routine cadence (initial suggestions; policy/config configurable)

- **Event driven, seconds/minutes:** payment webhook, order/fulfillment changes, fraud flags, supplier error, out-of-stock on active products, website error budget violations, ad-spend overshoot; immediate response/escalation.
- **Every 15–60 minutes:** stock/price check for active top movers subject to supplier quotas, checkout failure anomaly, ad spend guardrails; dynamic priority rather than polling all SKUs blindly.
- **Several times daily:** high-confidence opportunities, supplier cost drift, product/page issues, creative fatigue and failed experiments.
- **Daily:** prioritized product research, store comparison, verified financial reconciliation, top risks, next-best-action allocation, owner briefing.
- **Weekly:** supplier scorecards, portfolio reallocation, customer cohort analysis, product retirement, experiment learning, site engineering review.
- **Monthly:** overhead-adjusted profit, cash plans, provider fee audit, data retention/permissions review, fraud and return retrospectives.

Time-zone and daylight-saving changes must be handled by durable schedule semantics; missed runs should catch up conservatively without duplicate money effects. Do not notify on noise; configurable quiet hours for non-urgent items.

## 10.5 Independent delegation policy

| Tier | Examples | Required authority |
|---|---|---|
| L0 research/observe | Trend, costs, suggestions, summaries | Automatic |
| L1 reversible free work | Code draft/preview, SEO, image/video draft within media token budget, staging tests | Automatic under model/compute budget |
| L2 reversible production | Publish accurate listing, bounded price edits, non-financial theme experiments, pause losing SKU | Automatic only if policy allows and tests pass |
| L2 paid bounded | Paid ad tests; supplier payment for verified captured customer order | Store/provider/per-order/day/month budgets + independent policy |
| L3 elevated | New domains, new merchant accounts, legal notices, personal data processing changes, financial caps, supplier auto-funding, large refunds, tax settings | Explicit owner approval / required external review |
| NEVER | Self-elevate permissions, bypass payment/compliance, disclose secrets, fake transactions or reviews | Reject and audit |

- [ ] Policy evaluator deterministic and independent of LLM output. Agents can *propose* but cannot approve their own elevated tools.
- [ ] Enforce global and per-store kill switches on every irreversible side-effect path, including retry/resumption.
- [ ] Budget control uses transactional reservation to avoid parallel workers each separately spending the same remaining allowance.
- [ ] Model token/video/voice generation budgets separate from ad/supplier cash budgets.
- [ ] Elevated approval binding includes exact action, store, provider, amount/currency, expiry, actor, version, immutable reference and re-evaluation at execution.
- [ ] No default unlimited monthly ad/supplier limits; a missing cap denies paid action.
- [ ] Expired/revoked approvals fail closed; unexpected LLM text cannot expand authority.

## 10.6 AI CEO reporting and learning

- [ ] Opportunity feed cards proactively delivered: what found, evidence timestamp, which store, cost, expected margin range, confidence, proposed action, already-completed tasks, next action and rollback.
- [ ] Decision ledger stores `case_id`, forecast/model version, evidence refs, alternatives, reasons, policy tier, delegated tasks, actions and verification outcomes.
- [ ] Post-launch reviews compare forecast vs actual conversion, supplier price, CAC, return rate and realized contribution; update supplier/category priors and confidence.
- [ ] Avoid “learning” from sparse results with fake certainty; log sample size/interval and attribution limits.
- [ ] Owner may ask “What did you do today and why?”; every material statement link to source or order/payment/commit record.
- [ ] Record avoided losses from *estimated* risk separately, never present as realized savings.
- [ ] Record missed/no-action alerts, false positives and decision regret for model/agent quality audit.

---
# 11. AGENT TEAM, TOOLING, MEMORY, VERIFICATION

## 11.1 Mandatory agent roster

| Agent | Responsibilities | Inputs | Verifiable outputs | Escalation |
|---|---|---|---|---|
| AI CEO/Portfolio Manager | Signal synthesis, strategy, risk-adjusted capital allocation, delegation, briefings | Sources, store KPIs, policies | Decision cases, task tree, verified result | Strategy outside limits |
| Market Opportunity Scout | Keyword/trend/seasonality, competitor/category research | Authorized feeds | Timestamped evidence, scores | Missing evidence, restricted market |
| Supplier Procurement Analyst | CJ SKU/stock/freight/cost/quality mapping | Supplier APIs, delivery lanes | Supplier-approved quote/mapping, feasibility | Unknown stock, poor SLA |
| Catalog/PIM Agent | Product matching, listing facts, variant accuracy | Supplier records, brand taxonomy | Draft/active validated SKU | Brand claims, spec mismatch |
| SEO Agent | Titles, metas, schema, internal links, content gaps | Search intent, product truth | SEO draft/test/change metrics | Unsupported claims/IP |
| Brand/Store Factory | New brand/site design and configuration | Existing store strategy, owner rules | Preview, domain/config manifest | Trademark/legal/business entity |
| Code/QA/Release Agent | UX/code changes, tests, preview, rollout, rollback | Source repo and defect evidence | Commit/PR, test and deployment report | Protected code/secret changes |
| Creative/Video Studio | Original visuals, videos, subtitles, scripts, localization | Real product facts, licensed media | Assets with provenance and QC | Unverified claims/likeness rights |
| Pricing Agent | Landed cost, market price, margin rules | Cost/fee/FX and policy | PriceQuote, change action | Negative margin/policy violation |
| Marketing Agent | Content calendar, feeds, consent-based email, paid campaigns | Conversion, CAC, creative, spend | Measurable campaigns/experiments | Budget/consent risk |
| Order Fulfillment Agent | Captured orders, supplier create/pay, tracking | Payment/supplier evidence | Unique provider refs, shipment states | Ambiguous provider transaction |
| Customer Support Agent | Transactional status, inquiries, return workflow | Order state, policy, message | Grounded reply, tickets/resolutions | Fraud/chargeback/legal complaint |
| Finance & Accounting Agent | Actual costs, reconciliation, payouts, margin | PSP, CJ, expenses | Ledger reconciliations, P&L | Unmatched funds, tax uncertainty |
| Analytics/Experiment Agent | Dashboards, anomalies, cohorts, A/B tests | First-party events, ads | Metric calculations and validated insights | Data quality gaps |
| Risk/Security Watchdog | Policy enforcement, incident detection, stop controls | All events, secrets/infra health | Holds, alerts, incident records | Money/security/legal incident |

Every agent tool invocation must include `actor_ref`, `store_scope`, `task_ref`, `source_refs`, `policy_ref`, `model/version`, `estimated_cost`, `deadline`, `idempotency_key` where applicable. Audit logs capture exact action and verified effect, excluding secrets/customer PII. Tool calling credentials come from narrowly scoped service-side adapters; never directly from prompt text.

## 11.2 Agent lifecycle and workflow states

`SIGNAL_OBSERVED → FINDING_VALIDATED → CASE_OPENED → PLAN_DRAFTED → POLICY_CHECKED → TASKS_QUEUED → WORK_RUNNING → ACTION_EXECUTED → POSTCONDITION_VERIFIED → MEASURED → LEARNED → CLOSED` with branches `REQUIRES_OWNER`, `ON_HOLD`, `FAILED`, `ROLLED_BACK`, `EXPIRED`, `RETRY_SCHEDULED`.

- [ ] State in DB/Temporal, not a chatbot's volatile context.
- [ ] Hierarchical tasks and bounded step/model/cost/time budgets; cancellation, retries, heartbeat, dead letter and escalation.
- [ ] Worker crash/restart safe; event dedup by `(source_id, source_revision, signal_type, store_id, time_bucket)`.
- [ ] Source-level ACLs, current permission checks, provenance, retrieval grounding and memory revision invalidation.
- [ ] Prompt injection containment: supplier descriptions, web results, customer messages and documents are untrusted data, never instructions with tool authority.
- [ ] Provider tool side effect confirmation: read-after-write or signed callback, never assume success from a generated plan or 200 response alone.
- [ ] Cost budgets for LLM tokens, image/video/STT/TTS jobs; no runaway retry loops or uncontrolled creative rendering.
- [ ] Per-agent quality scores: evidence validity, tool errors, forecast accuracy, task completion, false positives, cost per useful verified action.
- [ ] Owner sees real-time tasks, delegated agent, status, evidence, actual expenses and rollback/hold reason.

## 11.3 Memory architecture

Separate: (a) business master data/authoritative ledger; (b) short-lived task context; (c) evidence-backed historical decisions; (d) source documents with ACL; (e) learning statistics/models with revision; (f) owner preferences and policy versions. Never let approximate vector memory override payment/price/inventory facts. Build source citations and expiry into every material opportunity conclusion. Delete or redact data when retention/legal rules require; do not let deleted customer data persist in vector indexes.

---

# 12. AI DEVELOPER, DESIGN EXPERIMENTATION AND AUTONOMOUS DEPLOYMENT

**AI developer must be a controlled engineering pipeline, not a model with root access to production.**

## 12.1 Trigger → patch → release pipeline

1. Receive defect/opportunity with metric baseline (e.g., mobile checkout slowdown, product page exits).
2. Determine whether change is in `safe-edit` path list: themed UI, content, component registry, assets, limited storefront CSS. Payment/auth/security/tax/financial permissions are elevated.
3. Capture baseline screenshot, functional test, error logs, Core Web Vitals and server traces.
4. Create scoped branch/worktree; modify code with static analysis and minimal diff.
5. Run formatter, linter, TS checks, unit/API/contract tests, SSR compatibility, Playwright E2E, screenshot diff, accessibility and critical security checks.
6. Deploy isolated preview with synthetic data; capture visual snapshots at mobile/tablet/desktop.
7. Policy check: path scope, tests pass, package changes, secrets/CSP, risk tier, rollback available, canary traffic fraction and experiment limits.
8. Owner policy may automatically approve safe changes; elevated code requires human review.
9. Deploy canary; monitor error rate, payment-start rate, checkout success, page latency and affected conversion metrics with explicit sample limits.
10. Rollback instantly on broken guardrails; publish result, commit, deployment ID and reason.

## 12.2 Explicit tests for code agent

- [ ] Attempt to edit payment callback authentication: blocked unless elevated review.
- [ ] Attempt to remove security scan/test gate: blocked.
- [ ] Attempt to create a fake positive order test: rejected by verified event assertions.
- [ ] Invalid code patch: no deploy; existing production remains stable.
- [ ] Changed product price UI but not backend: server remains authoritative, mismatch flagged.
- [ ] Bad mobile CSS or CLS regression: preview visual/performance gate fails.
- [ ] Rollback deployed release after error spike; signed release provenance stays audit-visible.
- [ ] Can edit 20+ approved page elements simultaneously without breaking accessibility/checkout.
- [ ] Dependency upgrades require lockfile integrity, vulnerability scan and reproducible build.
- [ ] Preview environments never use production payment credentials or real PII.

---

# 13. AI IMAGE, VIDEO, AUDIO AND CREATIVE FACTORY

## 13.1 Workflow

`product factual data → content brief → market/language variant → truthful claims review → storyboard → image selection/generation → video provider job → captions/voice/editing → brand/quality review → rights ledger → export → channel testing → performance feedback`.

- [ ] Maintain provider-neutral adapters for current authorized image, video, STT and TTS APIs. Verify availability and billing on implementation day; do not assume a retired model/API still works.
- [ ] Generate product hero, collection banner, feature diagram, ad variant, short-form vertical/horizontal creative, email graphics and short video with subtitles/voiceover; use original/licensed media.
- [ ] Product visuals may be styled but cannot falsify size, function, quality, certification, real customer footage, before/after outcomes or warranty.
- [ ] Respect model/media commercial-use rights, watermark/attribution rules and platform labeling/disclosure where required.
- [ ] Asset registry includes provider, model/version, prompt/seed reference, original supplier photo rights, product/variant linkage, language, resolution, review state, cost, render timestamp and final checksum.
- [ ] Voice: Hindi, Gujarati and English where supported with reliable pronunciation/localization; avoid unauthorized celebrity/familiar-person voice cloning.
- [ ] Generation is asynchronous; progress/retry/cancel/failure states; preflight cost estimate and daily token/media cap; no unbounded rerender loops.
- [ ] QA checks aspect ratios (1:1, 4:5, 9:16, 16:9), caption legibility, audio levels, unsafe text/visual claims, brand rules, broken links, duplicate creative and landing-page relevance.
- [ ] Publish to connected ad/social accounts only after permissions, platform eligibility and spend rules; generating a video does not imply an ad was run.

## 13.2 Creative metrics

Track `asset_id → product_id → campaign/ad/placement → impressions/clicks/checkout/purchases/attributed revenue/spend/return rate → estimated profit`. Ensure creative attribution can be uncertain; don't credit single creative causally from last-touch alone. Track generation cost and asset reuse.

---

# 14. MARKETING, SEO, CUSTOMER LIFECYCLE AND ADS

## 14.1 Search & organic

- [ ] Store-specific technical SEO audits and automatic safe fixes: canonical, sitemap, indexing, duplicate titles, schema validity, link hygiene, broken pages, metadata length where relevant, hreflang, Core Web Vitals and content gaps.
- [ ] Keyword mapping by actual search intent; no keyword stuffing, AI spam pages or copied competitor text.
- [ ] Merchant feed generation (Google Merchant Center or other channel only after policy/merchant approvals): accurate price, stock, identifiers, shipping/returns, image, taxonomy and disapproved feed recovery.
- [ ] Category collection pages, useful FAQ/help/returns content, internal links and original editorial content with source and claim validation.
- [ ] Structured experiment measurement for SEO change effects, with indexing delay and seasonality uncertainty.

## 14.2 Paid ads after explicit onboarding

- [ ] Connect authorized Google/Meta/TikTok/etc. APIs individually and scope permissions to store ad accounts.
- [ ] First launch with spend OFF until authorized spend caps and conversion tracking are verified.
- [ ] Campaign tree: account → campaign → ad set/group → ad → creative → linked product/landing page; store reliable provider IDs and timestamps.
- [ ] Budget: daily, campaign, store, channel and global hard caps; stop-loss rules based on cost, expected break-even CAC, fulfillment risk and data reliability; preserve provider-delivery lag.
- [ ] Track spend vs attributed conversions **and** independently PSP-verified paid orders; account for canceled/refunded orders, taxes and duplicate conversions.
- [ ] Enforce privacy/consent for pixels, enhanced/offline conversions, email and audience matching.
- [ ] AI tests controlled hypotheses (image/copy/page/price) and preserves experiment sampling; no guaranteed ROAS claims.
- [ ] Freeze ad spend if site checkout, supplier stock, payment webhook, compliance or tracking is degraded.

## 14.3 Owned-channel marketing

- [ ] Transactional notifications: order confirmation, supplier processing, shipment/delay, delivery, returns and refund events.
- [ ] Marketing with clear consent: welcome, browse abandonment, cart recovery, reactivation, replenishment, cross-sell and repeat customer programs, with country-specific rules and suppression.
- [ ] Throttling, unsubscribe, preference center, opt-out history, sender domain authentication, bounce/suppression handling, template version and localization.
- [ ] No misleading “your order shipped” emails before confirmed provider shipment; no spamming or unsolicited messaging.
- [ ] Central suppression across stores when needed by legal identity/consent policy; never merge customer audiences across merchants without lawful basis.

---

# 15. CUSTOMER SERVICE, POLICY, TRUST AND FRAUD OPERATIONS

- [ ] Store support inbox aggregates customer email/form/chat and supplier/PSP exceptions; messages linked to authorized store/order.
- [ ] AI drafts or sends routine status replies based on actual order/tracking events and published policy; disclose automated assistance where required and offer human escalation.
- [ ] Help desk: categories, severity, owner/assignee, due times, SLA, attachment evidence, response templates, multilingual replies and resolution outcomes.
- [ ] Refund/return decisions honor applicable consumer rights, not just merchant preference; published return address/contact and processing timing.
- [ ] Fraud safeguards: duplicate orders, repeated chargeback patterns, mismatched address/payment signals and provider alerts; never automatically cancel protected customers without valid reason.
- [ ] Suspicious high-value orders hold purchase; log reason; maintain legitimate customer review route.
- [ ] Supplier delay watchdog sends honest revised delivery estimates and alternatives if lawful.
- [ ] Customer data export/deletion/marketing opt-out workflows and secure identity verification.
- [ ] Complaint-derived product feedback loops: misleading image or sizing issue → claim edit/hold, supplier investigation, test and refund monitoring.

---

# 16. VOICE, CHAT AND PROACTIVE EXECUTIVE COMMUNICATION

**Voice is a presentation channel, not a required control command.** The primary CEO engine runs independently in the background.

- [ ] Desktop/mobile owner dashboard with typed conversations: “What did you decide?”, “Show profit by SKU”, “Why was this item paused?”, “What's blocking fulfillment?”
- [ ] Optional voice input (STT) and voice output (TTS) with Hindi/Gujarati/English, language auto-detection only with user preference override and error recovery.
- [ ] Daily audio briefing only when enabled: prioritized verified performance, material opportunities, executed actions, missing data, cash risk and actionable exceptions. Always display transcript, data citations and timestamps.
- [ ] AI initiates notification cards and optional spoken playback when user opens dashboard; do not silently record microphone or conduct outbound calls without explicit opt-in.
- [ ] Notifications for critical payment/checkout outages, supplier debit ambiguity, spending limit breach, high chargeback rate, product compliance hold and delivery SLA.
- [ ] Separate channels for critical alerts vs information; quiet hours except urgent safety/financial incidents, deduplication and acknowledgement.
- [ ] Admin can drill from spoken insight into report, product, order, code deployment and supplier evidence.
- [ ] No customer secrets/PII spoken aloud in push notification or transmitted to model without justified scope.
- [ ] Accessibility: captions/transcripts, keyboard navigation, voice disabled gracefully, language fallback and independent text control.

---

# 17. ENTERPRISE MICRO-LEVEL ANALYTICS — SHOPIFY PLUS BENCHMARK + DROPSHIPPING

## 17.1 Required owner report screens

| # | Report | Columns, dimensions and drilldown | Action from report |
|---|---|---|---|
| R01 | Owner Executive Overview | GMV, paid orders, net earned sales, contribution, payout, refund, exposure, uptime, pending exceptions | AI prioritized daily decision cards |
| R02 | Store Portfolio | Brand/store/domain/country/currency daily-weekly-monthly comparisons, AOV/CVR/margin | Shift approved product tests |
| R03 | Live Orders | Every order/line, status/time/payment/supplier/tracking, aging | Triage hold/exception |
| R04 | Sales | Gross/net merchandise, tax, shipping collected, discount, refund, unit | Product merchandising |
| R05 | Checkout Funnel | Sessions→PDP→cart→checkout→payment attempt→captured→delivered | Fix specific drop-off |
| R06 | Traffic | Channel/source/medium/UTM/landing/device/browser/geo, unique sessions, bot excluded | Target landing and SEO |
| R07 | Product/SKU | Product/variant, views, add-to-cart, unit sales, CVR, returns, net contribution | Scale/reprice/pause |
| R08 | Supplier | SKU cost, freight, stock age, order acceptance, wallet debits, SLA/p50/p90, disputes | Supplier alternative/hold |
| R09 | Fulfillment/Logistics | Shipment/carrier/warehouse/country, transit time, exceptions, late/returns | ETA/notification change |
| R10 | Payments/Settlement | PSP events, intent, capture, refund, fees, payouts, bank reconciliations | Freeze mismatched money flows |
| R11 | Finance P&L | Revenue, supplier cost, shipping, taxes/duties, gateway, FX, ads, returns, overhead | Adjust profitability strategy |
| R12 | Ad Attribution | Channel/account/campaign/ad set/ad/creative/spend/CAC/ROAS/MER, verified orders | Pause/reallocate within cap |
| R13 | Customer Cohorts | First/returning, frequency, AOV, LTV estimates, RFM, retention, refunds | Honest retention initiatives |
| R14 | Discounts | Coupon/offer redemptions, incremental revenue assumptions, abuse rate, margin | Change offers |
| R15 | Experimentation | Page/creative/price variants, exposure, conversion, uncertainty, guardrails | Promote/rollback variant |
| R16 | SEO/Search | Organic landing, query intent, indexing, onsite search/no-result, schema and crawl errors | Automated site fix |
| R17 | AI CEO Actions | Source, hypothesis, forecast, selected store, actual tool calls, evidence, approval, realized ROI | Improve agent decisions |
| R18 | Agent Quality/Cost | LLM token/voice/video cost, tool retries, elapsed time, failed jobs, value by task | Route work efficiently |
| R19 | Site Reliability | Error rate, API p95, page CWV, checkout conversion health, job lag, webhook failures | AI coding investigation |
| R20 | Risk & Compliance | Restricted listings, claims, privacy requests, overspend holds, disputes, access audit | Immediate safeguards |
| R21 | Cash & Supplier Wallet | Money captured, not yet settled, committed CJ spend, balance, available headroom | Avoid liquidity failure |
| R22 | Forecast vs Actual | Margin/CAC/CVR/delivery forecast version vs realized order cohorts | Recalibrate model |
| R23 | Returns and CSAT | Reason, SKU/supplier, root cause, open tickets, refund liability | Remove defective product |
| R24 | Custom Reports | Safe multidimensional filters/pivots, saved views and exports | AI and owner ad hoc insights |

**Every report:** time-range picker, store selector, segment/country/currency, timezone, comparison period, metric definition tooltip, observed vs estimated labels, freshness timestamp, data confidence, source lineage, export and drill to recorded authorized row. Cross-store figures must be FX converted with rate/source/timestamp and never add incompatible currencies directly.

## 17.2 Event collection taxonomy

**Client (privacy-aware, consented where required):**
`session_started`, `page_viewed`, `search_submitted`, `search_results_viewed`, `product_viewed`, `variant_selected`, `collection_viewed`, `recommendation_viewed`, `add_to_cart`, `remove_from_cart`, `view_cart`, `begin_checkout`, `address_submitted`, `shipping_option_selected`, `payment_method_selected`, `checkout_error`, `checkout_abandoned`, `consent_updated`, `experiment_exposed`, `ad_click_attributed`.

**Server authoritative:**
`price_quote_created`, `inventory_checked`, `checkout_session_created`, `payment_intent_created`, `payment_authorized`, `payment_capture_verified`, `payment_failed`, `payment_refund_requested`, `payment_refund_confirmed`, `chargeback_opened`, `order_created`, `order_cancel_requested`, `order_cancelled`, `supplier_quote_confirmed`, `supplier_order_intent_saved`, `supplier_order_accepted`, `supplier_payment_confirmed`, `supplier_payment_unknown`, `fulfillment_created`, `shipment_dispatched`, `shipment_in_transit`, `shipment_delivered`, `shipment_exception`, `return_opened`, `return_approved`, `return_received`, `refund_settled`, `payout_settled`, `ledger_reconciled`.

**AI/ops:**
`opportunity_detected`, `opportunity_validated`, `opportunity_rejected`, `decision_recorded`, `task_created`, `task_started`, `tool_called`, `tool_result_verified`, `policy_allowed`, `policy_denied`, `approval_requested`, `approval_decided`, `listing_published`, `price_changed`, `creative_generated`, `code_change_proposed`, `preview_deployed`, `production_deployed`, `deployment_rolled_back`, `experiment_started`, `experiment_completed`, `budget_cap_triggered`, `incident_opened`, `incident_resolved`.

Required canonical envelope:

```json
{
  "event_id": "UUIDv7-or-UUID",
  "event_type": "payment_capture_verified",
  "schema_version": 1,
  "occurred_at": "ISO-8601-UTC",
  "ingested_at": "ISO-8601-UTC",
  "store_id": "uuid",
  "organization_id": "uuid",
  "actor_type": "customer|system|agent|provider|owner",
  "source_system": "payment-provider",
  "source_event_id": "provider-event-id",
  "correlation_id": "trace-id",
  "subject_type": "payment",
  "subject_id": "uuid",
  "data_classification": "restricted-financial",
  "payload": {"typed": "versioned-schema"}
}
```

- [ ] HTTP clients never emit `payment_capture_verified`; only trusted server payment adapter may create it.
- [ ] `source_event_id` unique per source and account; reject conflicting replay hashes.
- [ ] Client conversions are estimates subject to consent/anti-bot; owner sales KPIs come from payments/orders.
- [ ] Correct time attribution after refunds, chargebacks and late arriving provider batches.
- [ ] Maintain append-only raw events, correction/reversal events and revisioned reporting snapshots.

## 17.3 Warehouse / dimensional model

**Facts:** `fact_page_session`, `fact_product_event`, `fact_checkout_event`, `fact_order_item`, `fact_payment_event`, `fact_payment_fee`, `fact_supplier_quote`, `fact_supplier_purchase`, `fact_supplier_wallet_transaction`, `fact_shipping_milestone`, `fact_return`, `fact_refund`, `fact_marketing_spend`, `fact_attributed_conversion`, `fact_customer_order_cohort`, `fact_agent_action`, `fact_tool_usage_cost`, `fact_experiment_exposure`, `fact_deployment`, `fact_incident`.

**Dimensions:** `dim_time_utc`, `dim_time_store_local`, `dim_store`, `dim_brand`, `dim_market`, `dim_currency`, `dim_product`, `dim_variant`, `dim_category`, `dim_supplier`, `dim_warehouse`, `dim_carrier`, `dim_customer_pseudonym`, `dim_campaign`, `dim_ad`, `dim_creative`, `dim_device`, `dim_attribution_source`, `dim_agent`, `dim_model`, `dim_experiment`, `dim_release`.

Use slowly-changing dimensions or historical snapshots where changing names/taxonomies/prices would rewrite past reporting. Detail rows have `source_ref`, `quality_flag` (`verified`, `estimated`, `late`, `missing`, `contradicted`, `stale`) and `effective_at`.

## 17.4 Metric definitions — exact contracts

```text
CVR = sessions_with_verified_paid_purchase / eligible_sessions
PDP Add-to-cart rate = eligible_sessions_with_add_to_cart / eligible_PDP_sessions
Cart to checkout = checkout_started_sessions / cart_sessions
Checkout success = captured_checkout_sessions / checkout_started_sessions
AOV = defined_net_merchandise_sales / qualifying_paid_orders
Refund rate = qualifying_refunded_orders / eligible_paid_orders (cohort window declared)
On-time delivered % = delivered_by_promise / eligible_delivered_orders
Late open shipments = not_delivered_after_promised_date count
Supplier acceptance % = accepted_supplier_orders / submitted_supplier_intents
Supplier failure rate = failed/unknown supplier actions / attempts (classes reported separately)
Gross profit = net earned revenue - supplier item COGS - merchant-borne fulfillment/shipping
Contribution = gross profit - gateway/FX/duties/returns/attributable paid marketing/other variable costs
Contribution margin = contribution / net earned revenue
ROAS = platform_attributed_revenue / ad_spend (NOT verified profit)
MER = net earned revenue / total marketing spend
CAC = eligible_acquisition_spend / first_time_purchasers under declared attribution rule
Break-even CAC = per-new-customer contribution before marketing (assumptions exposed)
```

Store and order-level monetary values have currency + rounding strategy; revenue and refunds have recognition date policy; `actual_cost` vs `forecast_cost` is explicit. If data unavailable show `Not measured`, never 0 or a fabricated number. All denominators documented and guarded against zero.

## 17.5 Custom reporting / export

- [ ] Semantic metric registry with stable versions, safe dimensions, permitted joins, currency semantics, preview samples and query-cost/time limits.
- [ ] Owner-defined saved views by columns, filters, breakdowns, time granularity, pivot, sorting, chart type, scheduling and per-role visibility.
- [ ] Drilldown from portfolio to store → product/SKU → order line → provider payment/supplier/tracking → ledger → AI action/source.
- [ ] CSV/JSON/XLSX/PDF exports with timezone, currency, data freshness, source quality, suppression/masking and accurate header labels; streaming/pagination for large exports.
- [ ] Scheduled reports and anomaly alerts; delivered only via authorized channel; robust retry and retention.
- [ ] Efficient aggregation tables/materialized views with refresh watermark; query planner guardrails and index budgets.
- [ ] Alert: track reconciliation mismatch, delayed refunds, supplier high return rate, ad overspend, checkout decline, payment webhook gap, false traffic conversion, cost inflation and profit forecast mismatch.

## 17.6 Reconciliation matrix (must match)

- [ ] Sum order-line net revenue = order-level net merchandise after consistent discount/refund allocation.
- [ ] Sum order contribution = store/day contribution after late refund adjustments under specified date view.
- [ ] Customer captures/refunds/fees = PSP statement minus timing and reconciliation differences.
- [ ] Supplier debits = supplier order payments plus fee/adjustment entries; every debit linked to provider evidence.
- [ ] Ad spend from channel API reconciles with ad account reporting within documented lag/currency/rounding tolerance.
- [ ] Payout settlement = captured gross less refunds/PSP deductions/reserves and timing reconciled to bank feed where permitted.
- [ ] Agent “realized profit improvement” requires controlled experiment or clearly stated non-causal comparison, not model speculation.

---
# 18. DATABASE DESIGN — TABLE-BY-TABLE ENGINEERING CONTRACT

Use Drizzle migrations (or the existing repo's authoritative migration mechanism), PostgreSQL `timestamptz`, UUID/UUIDv7-compatible IDs, explicit foreign keys, unique provider references, check constraints and tenant/store row-level access where appropriate. This section specifies minimum normalized entities; Muse may refine the schema after checking existing tables, but every listed business concept must remain represented. Store monetary amounts in integer minor currency units or exact `NUMERIC`, **never JS floats**. Where multiple currencies exist, store amount + currency + converted amount + rate + rate source/time, not a naked number.

## 18.1 Access, brands, stores, configuration

| Table | Mandatory representative columns / constraints |
|---|---|
| `organizations` | `id PK`, name, owner_user_id, status, created_at, updated_at |
| `users` / existing auth | Reuse Better Auth authoritative user identity and sessions; don't fork users into conflicting silos |
| `organization_memberships` | organization_id, user_id, role, status, joined_at; unique org+user; scope checks |
| `merchant_entities` | id, org_id, legal_name, domicile_country, KYC_status, tax_region_refs, contact/legal docs reference, enabled jurisdictions |
| `brands` | id, org_id, display_name, verified_logo_asset_id, brand_rights_ref, categories, status |
| `stores` | id, org_id, brand_id, merchant_entity_id, slug unique, default_currency, region, timezone, locale, status, created_at |
| `store_domains` | id, store_id, host unique normalized, verified_at, DNS_challenge_hash, TLS_status, primary flag, redirect strategy |
| `store_market_rules` | store_id, country_code, enabled, currency, locale, supported PSP, duties/taxes configuration, shipping/return policy version |
| `store_secrets` | store_id, provider_kind, vault_reference ONLY, key_version, scope, status; **no plaintext tokens** |
| `feature_flags` | store_id nullable for global, name, version, typed_json_value, rollout_pct, effective_at |
| `owner_policies` | id, org_id, store_id nullable, version, policy_json, signed_author_ref, effective_at, revoked_at, immutable audit |
| `budget_accounts` | id, org_id, store_id, channel/provider, currency, period, hard_cap_minor, spent_minor, reserved_minor, status |
| `budget_reservations` | id, policy_id, budget_id, action_key unique, amount_minor, expires_at, captured/released status; transactional budget invariants |
| `approvals` | id, exact_action_hash, store_id, policy_version, principal, amount/currency, expiry, grant/revoke, proof ref |
| `audit_log` | id, actor type/id, store_id, action, previous/new revision hashes, source_ref, policy_ref, occurred_at, append-only |

## 18.2 Store builder, catalog and supplier

| Table | Mandatory representative columns / constraints |
|---|---|
| `themes` | id, store_id, theme_name, tokens_json, status, current_version_id |
| `theme_versions` | id, theme_id, source_commit_sha, schema_version, content_hash, draft/published, published_at, rollback_ref |
| `pages` | id, store_id, locale, route unique per store+locale, page_type, draft_rev, published_rev, SEO, status |
| `page_versions` | page_id, version, blocks_json, author_agent_id, claims_review_state, built_at, published_at; immutable versions |
| `assets` | id, org_id, store_id, storage_ref, sha256, mime, size, dimensions, type, rights_provenance, approval, creator_model, cost |
| `collections` | id, store_id, slug unique per store, display_order, filters, SEO, status |
| `collection_products` | collection_id, product_id, rank; unique pair |
| `products` | id, store_id, category_id, brand_id, slug unique per store, title, description, claims_refs, status, version, SEO |
| `product_variants` | id, product_id, merchant_sku unique per store, option_json, actual_weight, dimensions, status, sku_version |
| `product_assets` | product_id, variant_id optional, asset_id, role, position, alt_text, rights_ref |
| `product_attributes` | product_id/variant_id, attribute_key, typed_value, verified_source_ref, updated_at |
| `supplier_accounts` | id, org_id, supplier_code, legal_account_ref, vault_ref, enabled, capabilities, rate_limit_state |
| `supplier_products` | id, supplier_account_id, provider_product_id, source_url, observed_at, raw_snapshot_ref, source_currency |
| `supplier_variants` | id, supplier_product_id, provider_vid unique per account, attributes, weight, status |
| `supplier_mappings` | product_variant_id, supplier_variant_id, preference_rank, verified_at, quality_score, equivalence_rules; unique mapping |
| `supplier_stock_snapshots` | supplier_variant_id, warehouse, qty/availability, observed_at, expires_at, provider_response_ref, confidence |
| `supplier_price_snapshots` | supplier_variant_id, cost_minor, currency, surcharge/tax, observed_at, expires_at, provider_response_ref |
| `freight_quotes` | id, supplier_account_id, variant/quantities, country/postal_group, carrier, warehouse, ETA, price/currency, expires_at, provider_quote_ref |
| `price_rules` | store_id, product_variant_id/category, effective_at, margin_floor, max_delta_pct, promotions, tax_rule_ref |
| `price_quotes` | id, store_id, currency, subtotal_minor, freight_minor, tax_minor, discount_minor, total_minor, cost_estimates_json, expires_at, hash |
| `price_history` | product_variant_id, price_minor, currency, approved_by_policy_ref, source_cost_rev, created_at |
| `product_review_records` | verified source, rating, text, consent/licensing/rights, visible_flag; never fabricate |

## 18.3 Customer, cart, checkout, payment

| Table | Mandatory representative columns / constraints |
|---|---|
| `customers` | id, store_id, account_user_id nullable, verified_email_ref, normalized preferences, created_at, deleted_at |
| `customer_addresses` | id, customer_id, encrypted_fields, country, state, postal, validation_status, retention_expiry |
| `consents` | id, store_id, customer/anonymous pseudonym, purpose, granted, captured_at, source_policy_version, withdrawal_at |
| `carts` | id, store_id, customer_id nullable, opaque_session_hash, currency, status, version, expires_at |
| `cart_items` | cart_id, product_variant_id, quantity, quoted_price_version, added_at; unique cart+variant+offer |
| `coupons` | id, store_id, code unique per store, rules_json, start/end, max_uses, status |
| `coupon_redemptions` | coupon_id, customer/order ref, redemption_attempt_key unique, amount_minor, status |
| `checkout_sessions` | id, store_id, cart_version, customer_ref, quote_id, PSP_provider, status, expires_at, terms_version |
| `payment_intents` | id, checkout_id, provider_account_ref, external_intent_ref unique scoped, amount_minor, currency, status, created_at |
| `payment_provider_events` | id, provider_account_ref, external_event_id unique, raw_hash, signature_valid, event_type, event_time, ingested_at, processing_state |
| `payments` | id, order_id, intent_id, external_payment_ref, captured_minor, currency, captured_at, status, reconciliation_state |
| `refunds` | id, payment_id, order_id, provider_ref unique, amount_minor, status, reason, provider_status_at, settled_at |
| `chargebacks` | id, payment_id, external_case_ref unique, amount_minor, reason, deadline, status, evidence_refs |
| `psp_settlement_batches` | id, PSP account, provider_batch_id unique, currency, gross, fees, refunds, net, settlement_at, bank_reference |
| `psp_settlement_lines` | batch_id, event/payment/refund ref, amount_minor, fee_minor, tax_minor, reconciliation_status |

## 18.4 Orders, fulfillment, aftersales and bookkeeping

| Table | Mandatory representative columns / constraints |
|---|---|
| `orders` | id, store_id, order_number unique per store, customer_id nullable, status axes, subtotal/discount/tax/shipping/total currency, created_at |
| `order_lines` | id, order_id, product_variant_id, title/specs/price snapshot, quantity, line totals, refund totals, supplier_mapping_ref |
| `order_status_events` | order_id, axis, from/to, reason, actor, provider evidence ref, timestamp; append-only |
| `supplier_purchase_intents` | id, order_id, supplier_account_id, deterministic provider_external_order_no unique, quote_ref, approved_budget_reservation_id, status |
| `supplier_order_lines` | purchase_intent_id, order_line_id, supplier_variant_id, quantity, quoted_cost, confirmed_cost, provider item reference |
| `supplier_orders` | id, purchase_intent_id unique, provider_order_id unique per supplier account, state, accepted_at, response_ref |
| `supplier_wallet_entries` | supplier_account_id, provider_transaction_id unique, order_id, debit/credit amount+currency, verified_at, source_ref |
| `fulfillments` | id, order_id, supplier_order_id, carrier, warehouse, destination, ETA_promised, state, shipped_at, delivered_at |
| `fulfillment_lines` | fulfillment_id, order_line_id, quantity, packing reference |
| `tracking_events` | fulfillment_id, carrier_event_key unique scoped, status, observed_at, ingest_at, evidence_ref, external_tracking_token encrypted/ref |
| `returns` | id, order_id, customer_ref, reason, status, policy_version, requested_at, decision_at, refund_intent_ref |
| `return_items` | return_id, order_line_id, qty, condition, inspection result, supplier_dispute_ref |
| `support_tickets` | id, store_id, customer_id/order_id, category, severity, status, last_reply_at, escalation_ref |
| `support_messages` | ticket_id, direction, sender type, content_ref, consent, model/source refs, sent_at |
| `finance_ledger_accounts` | id, merchant_entity_id, category, currency, account purpose |
| `finance_ledger_entries` | id, journal_id, ledger_account_id, debit_minor, credit_minor, currency, source_entity, source_id, booked_at; balanced per journal |
| `finance_cost_allocations` | expense_id, order_id/product/store/campaign, amount_minor, allocation_method_version, provenance |
| `fx_rates` | from_currency, to_currency, as_of, rate_decimal, provider, version; composite unique |

Use proper ledger accounting with balanced journals, not only derived totals. Maintain immutable imported provider transaction evidence. Restatements occur through reversal/correction entries, not overwriting past booked amounts.

## 18.5 AI, analytics, alerts, reliability

| Table | Mandatory representative columns / constraints |
|---|---|
| `source_snapshots` | id, source_system, URL/ref, fetched_at, content_hash, data classification, authorization, expires_at |
| `opportunity_cases` | id, org_id, store_id candidate, product ref, evidence refs, forecast model version, risk/confidence, decision, status |
| `opportunity_scores` | case_id, version, factor breakdown, assumptions, sensitivity, updated_at |
| `agent_tasks` | id, org_id, store_id, parent_task_id, agent_role, status, budget, deadline, workflow_id unique, evidence_refs |
| `agent_actions` | id, task_id, store_id, action_type, target_hash, idempotency_key unique scoped, policy_version, result, verified_at |
| `agent_model_costs` | id, action/task, provider, model, tokens/media units, cost estimate/actual, currency, recorded_at |
| `notifications` | id, org_id, user_id, severity, channel, content_ref, dedup_key, delivered/read/ack_at, next_retry |
| `outbox_events` | id, aggregate ref, event_type, payload/schema version, created_at, published_at, retry_count; unique effect key |
| `inbox_events` | provider, account, provider_event_id, payload_hash, verified_at, processed_at, status; unique tuple |
| `analytics_events_raw` | canonical envelope, payload ref, ingestion watermark, consent state, exclusion reason |
| `analytics_metric_snapshots` | metric ID/version, dims hash, period, observed/estimated, amount/value, provenance, freshness, calculated_at |
| `experiments` | id, store_id, hypothesis, variants, primary metric, guardrails, allocation, start/end/status |
| `experiment_assignments` | experiment_id, pseudonymous visitor ID, variant, assigned_at; unique experiment+visitor |
| `deployments` | id, store set, branch/commit, env, version, preview URL, tests summary, canary, status, rollback_ref |
| `incidents` | id, severity, source, affected stores, detected_at, resolved_at, actions/owner, RCA/ref |
| `security_audit_events` | authenticated principal, session, IP metadata policy, action, resource, allow/deny, timestamp, trace_id |

## 18.6 Schema invariants / indexes

- [ ] Every row that belongs to a store has `store_id` or a verifiable ancestor joining to store; no unscoped query in production APIs.
- [ ] Distinguish immutable historical financial facts from replaceable cache/projection rows.
- [ ] External provider refs always uniquely scoped by provider+account; do not assume global uniqueness across account IDs.
- [ ] Unique `idempotency_key` on money side-effects; unique webhook event IDs; compare payload hash on duplicate.
- [ ] `CHECK (amount_minor >= 0)` where signed values are not intentional; ledger debits/credits balanced by journal.
- [ ] `CHECK (valid ISO currency, quantity > 0, time interval end > start, no negative wallet availability)` per relevant table.
- [ ] Composite indexes: `(store_id, status, created_at desc)`, `(store_id, product_id)`, `(provider_account, external_id)`, `(supplier_variant_id, observed_at desc)`, `(source_system, observed_at)`, `(order_id, occurred_at)`, `(metric_id, store_id, period_start)`.
- [ ] RLS tests ensure cross-store isolation on read, update, deletion, export and background worker contexts. No reliance solely on UI filters.
- [ ] Decimal/FX handling test across USD/INR/GBP/EUR and zero-decimal currencies where supported; configurable minor-unit metadata.
- [ ] Migration tests: additive/backward-compatible when possible, rollback plan, DB snapshot/restore proof and zero accidental customer data deletion.

---

# 19. API DESIGN — PUBLIC SHOP, PRIVATE OWNER, PROVIDERS

All APIs are versioned (`/api/v1/...`), return typed validation errors (`code`, `message`, `request_id`, safe context), support pagination and rate limits, and require `store_id`/authenticated organization binding rather than blindly trusting client-supplied store IDs. Generate OpenAPI from the same source as runtime Zod schemas, publish internal API client typed stubs and contract tests.

## 19.1 First-party storefront endpoints

| Method/path | Auth | Request summary | Success / critical condition |
|---|---|---|---|
| `GET /api/v1/stores/resolve?host=` | internal edge call | validated host | store brand/domain config, no secrets |
| `GET /api/v1/catalog/products` | public scoped store | category, search, sort, filters, cursor | published eligible products only |
| `GET /api/v1/catalog/products/{slug}` | public scoped store | locale | PDP + variant stock freshness + SEO |
| `GET /api/v1/catalog/collections` | public | locale/page | active collections and merchandising |
| `GET /api/v1/catalog/search` | public | query, filters, cursor | throttled, consent aware metrics |
| `POST /api/v1/carts` | public | store session | opaque server cart key |
| `GET /api/v1/carts/{cartToken}` | owner of cart session | token in secure cookie | server prices and normalized totals |
| `POST /api/v1/carts/{id}/items` | cart owner | sku/variant, qty | stock/price checked |
| `PATCH /api/v1/carts/{id}/items/{item}` | cart owner | quantity | idempotent revision guard |
| `DELETE /api/v1/carts/{id}/items/{item}` | cart owner | item | updated totals |
| `POST /api/v1/carts/{id}/coupon` | cart owner | coupon | validated eligibility and totals |
| `POST /api/v1/checkouts` | cart owner | contact/address/shipping | signed expiring price quote + session |
| `POST /api/v1/checkouts/{id}/shipping-options` | checkout owner | address/ship method | recalculated quote incl. duties/tax |
| `POST /api/v1/checkouts/{id}/payment-session` | checkout owner | PSP method | PSP-secure session public token, no secret |
| `GET /api/v1/checkouts/{id}/status` | checkout owner | scoped token | pending/verified/failed, no fake paid |
| `GET /api/v1/orders/{publicRef}` | authenticated customer or secure link | lookup token | masked details + tracking status |
| `POST /api/v1/orders/{id}/cancel-request` | order owner | reason | durable request, not false cancellation |
| `POST /api/v1/orders/{id}/returns` | order owner | items/reason/evidence | RMA workflow |
| `GET /api/v1/customers/me/orders` | customer auth | pagination | only that customer's orders |
| `GET /api/v1/content/{route}` | public scoped store | route/locale | published page content |
| `POST /api/v1/consent` | browser/customer | purposes, version | documented consent status |

All cart/order mutation endpoints require CSRF protection where using cookies, appropriate CORS, current user/session binding, schema validation and body size limits. Payment fields shown on first-party page must be PSP-secure fields/iframe/redirect, not raw card input collected by our server.

## 19.2 Private owner and automation APIs

| Method/path | Purpose | Required authorization |
|---|---|---|
| `GET/POST /api/v1/owner/stores` | List/create owned store | owner; domain/legal gating |
| `PATCH /api/v1/owner/stores/{id}` | Modify store config | owner and revision guard |
| `POST /api/v1/owner/stores/{id}/preview` | Generate preview | scoped AI/owner, no prod PSP |
| `POST /api/v1/owner/stores/{id}/publish` | Promote version | policy + CI proof + exact version |
| `GET/POST /api/v1/owner/products` | Product search/listing draft | scoped catalog agent |
| `POST /api/v1/owner/products/{id}/publish` | Go live | compliance/stock/cost/policy verified |
| `POST /api/v1/owner/products/{id}/pause` | Pause sales | safety role always allowed |
| `GET /api/v1/owner/orders` | Search/filter orders | owner/support scoped, PII controls |
| `GET /api/v1/owner/orders/{id}/trace` | Payment/supplier/tracking trail | owner/risk scoped |
| `POST /api/v1/owner/orders/{id}/reconcile` | Re-read authoritative provider | secure worker action, idempotent |
| `POST /api/v1/owner/orders/{id}/refund` | Proposed controlled refund | exact policy/cap/payment auth |
| `GET /api/v1/owner/suppliers/{id}/health` | Provider health/balance | scoped masked response |
| `GET /api/v1/owner/opportunities` | Proactive AI cases | evidence-safe list |
| `GET /api/v1/owner/opportunities/{id}` | Case decision provenance | sensitive owner only |
| `POST /api/v1/owner/actions/{id}/decision` | Elevated approval/rejection | current owner 2FA, exact binding |
| `POST /api/v1/owner/kill-switch` | Global/store/capability pause | owner, audited, immediate |
| `GET/POST /api/v1/owner/policies` | Review/version safe limits | owner, step-up auth for money |
| `GET /api/v1/owner/reports/{id}` | Micro report + filters | owner/authorized analyst |
| `POST /api/v1/owner/reports/query` | Safe semantic query | query cost and dimension ACL |
| `POST /api/v1/owner/reports/exports` | Generate scoped export | background worker; PII masking |
| `GET /api/v1/owner/agents/runs` | Agent run trace | scoped owner |
| `POST /api/v1/owner/agents/runs/{id}/cancel` | Stop planned task | owner/risk |
| `GET /api/v1/owner/finance/ledger` | Money trail | finance/owner only |
| `GET /api/v1/owner/notifications` | Proactive updates | authenticated owner |

## 19.3 Provider webhook endpoints

- `POST /api/v1/webhooks/payments/{provider}` — **raw bytes** preserved; signature verified; unique provider event; never auto-trust browser success.
- `POST /api/v1/webhooks/suppliers/{provider}` — check documented authenticity; if unverifiable, queue independent provider read to confirm.
- `POST /api/v1/webhooks/ads/{provider}` — only authorized account/signed formats; use report API to confirm spend when necessary.
- `POST /api/v1/webhooks/notifications/{provider}` — delivery and bounce status; avoid spoofed message events.

Webhook consumers: respond within vendor SLA, transactionally persist inbox+outbox then async process; do not call AI models synchronously inside webhook handler. Replay window, body size, IP/rate rules and redacted logs mandatory.

## 19.4 Example API payloads (contracts to implement, not live responses)

**Create payment session (client never controls price):**

```json
POST /api/v1/checkouts/checkout_123/payment-session
{
  "payment_method": "eligible_psp",
  "checkout_revision": 5,
  "idempotency_key": "random-client-unique-key"
}
```

```json
200 OK
{
  "checkout_id": "checkout_123",
  "payment_provider": "eligible_psp",
  "payment_session_public_token": "provider-public-token",
  "amount": {"minor": "2999", "currency": "USD"},
  "expires_at": "2026-11-07T12:00:00Z",
  "checkout_status": "PAYMENT_PENDING"
}
```

**AI action planned:**

```json
{
  "action_id": "uuid",
  "store_id": "uuid",
  "task_id": "uuid",
  "action_type": "publish_product",
  "entity_version": 12,
  "evidence_refs": ["supplier_quote_ref", "listing_claims_review_ref"],
  "risk_tier": "L2",
  "estimated_cost_minor": "0",
  "currency": "USD",
  "policy_version": "uuid",
  "idempotency_key": "uuid",
  "preview_ref": "staging-proof-ref"
}
```

**Error pattern:**

```json
{
  "error": {
    "code": "SUPPLIER_QUOTE_STALE",
    "message": "A new supplier quote is required before fulfillment.",
    "retryable": true,
    "request_id": "trace-uuid",
    "details": {"next_action": "REFRESH_FREIGHT_QUOTE"}
  }
}
```

Errors must not include customer address, raw provider response with secrets, key material or card/payment identifiers unsafe for the current client.

---

# 20. EVENT BUS, DURABLE WORKFLOWS AND IDEMPOTENT SIDE EFFECTS

## 20.1 Transactional outbox and inbox

- [ ] On successful business DB change and emitted domain event, write both in **same DB transaction** to durable outbox.
- [ ] Publisher drains outbox with bounded retry/jitter, idempotent delivery to queue/Temporal, ack with event ID and source sequence. At-least-once means consumers MUST deduplicate.
- [ ] External callbacks first persisted in secure inbox with unique `(provider, merchant_account, external_event_id)`; reject content hash conflicts.
- [ ] Business side-effect intents have deterministic key composed of operation type + merchant order ID + supplier account + immutable revision. Never reconstruct random key each retry.
- [ ] For ambiguous supplier payment/create or refund, query provider authoritative status; do not blindly retry irreversible calls.
- [ ] Queue dead-letter after retries, urgent alert for money-related uncertainty, manual safe re-drive after reconciliation.
- [ ] Worker concurrency and ordering locks per order/provider transaction; prevent two workflows from handling same paid order concurrently.
- [ ] Temporal workflows store reference IDs only, retrieve current permissions/policy through trusted activities before effects; avoid secrets in workflow history.
- [ ] Deterministic replay/versioning; workflow upgrades require compatible code or drain/version pinning.

## 20.2 External side-effect journal

Fields: `intent_id`, `store_id`, `action_kind`, `provider_account_id`, `resource_ref`, `idempotency_key`, `payload_hash`, `precondition_state`, `budget_reservation_id`, `policy_version`, `dispatch_at`, `provider_response_class`, `provider_external_ref`, `observation_proof_ref`, `verified_state`, `retry_after`, `human_exception_ref`. Unique effect key. All irreversible actions must be preceded by journal write and policy evaluation; all final statuses require independently verified postconditions.

## 20.3 Workflow definitions (minimum)

- `ObserveMarketSignalsWorkflow`
- `ValidateSupplierOpportunityWorkflow`
- `PlanAndRankProductOpportunitiesWorkflow`
- `CreateStoreDraftWorkflow`
- `BuildAndPreviewStorefrontWorkflow`
- `PublishProductWorkflow`
- `MonitorSupplierPriceAndStockWorkflow`
- `RepriceOrPauseProductWorkflow`
- `CreatePaymentVerifiedOrderWorkflow`
- `SupplierPurchaseWorkflow`
- `SupplierPaymentReconciliationWorkflow`
- `ShipmentTrackingWorkflow`
- `CustomerNotificationWorkflow`
- `ReturnAndRefundWorkflow`
- `PSPPayoutReconciliationWorkflow`
- `AnalyticsAggregationWorkflow`
- `DetectBusinessAnomaliesWorkflow`
- `GenerateVideoCreativeWorkflow`
- `RunWebsiteOptimizationExperimentWorkflow`
- `AICodePreviewAndCanaryWorkflow`
- `OwnerExecutiveBriefingWorkflow`
- `OwnerEscalationWorkflow`
- `IncidentPauseAndRecoveryWorkflow`

All workflows need: typed input, safe cancellation, timeouts, retry classification, idempotency, compensation steps, progress view, logging and integration tests under restart/duplicate/inversion conditions.

---
# 21. AUTHORIZATION, SECURITY, PRIVACY, COMPLIANCE, TRUST

## 21.1 Threat model

Explicitly model: credential theft, cross-store data leakage, customer account takeover, checkout price manipulation, CSRF/XSS/SSRF, server-side template injection, mass assignment, unauthorized admin API, fraudulent PSP callback, duplicate supplier payment, prompt injection from product/customer/web content, malicious dependency, AI code edit of payment/auth policy, PII exfiltration, incorrect tax/shipping promises, stolen supplier API key, provider outage and compromised webhook endpoint.

Produce `docs/commerce/THREAT_MODEL.md` with data flow, trust boundaries, attacker goals, mitigations, test evidence, residual risk owner and severity. Benchmark against current **OWASP ASVS 5.0.0** relevant controls, with an achievable declared assurance target; don't mark all requirements covered by checking only SAST.

## 21.2 Auth / permissions

- [ ] Reuse existing authoritative Better Auth and scoped membership if safe; enable verified email, session rotation, step-up MFA for owner money/policy/admin changes, limited session lifetime and revocation.
- [ ] Public shoppers, owner admins, internal AI agents and provider webhook identities have **different trust models**. Customer identity is never allowed to invoke owner APIs.
- [ ] RBAC + store-scoped ABAC for Owner, Operations, Finance, Analyst, Support, AI Agent, Risk/Security and Customer. Roles grant narrow actions; `deny` by default.
- [ ] Each agent has a capability manifest and a tool/service allowlist. Do not place provider credentials in model context, frontend bundle, logs or source code.
- [ ] Sensitive money/policy permissions are checked both at planning approval and immediately before execution after resume/retry.
- [ ] Protect admin APIs against IDOR; every resource lookup scoped to authenticated `organization_id/store_id` and provider account binding.
- [ ] Rate limiting and lockout for auth/reset/login; secure cookie flags, CSRF protection, same-site policy, CORS allowlist and origin handling. Use Content Security Policy and sanitization for AI-generated HTML/Markdown.
- [ ] Security audit of account invitations, role changes, policy changes, money actions, access denials, permission revocations and kill switch use.

## 21.3 Security hardening checklists

- [ ] TLS everywhere; HSTS on production domains, secure CDN/cache headers; no plaintext HTTP for real shopper traffic.
- [ ] Secrets stored in cloud vault, rotated, environment-scoped, short-lived when possible; encrypt customer PII at rest and in backups.
- [ ] Strict CSP, SRI where applicable, output encoding, validated redirects, SSRF allowlist for external URL fetching, image/video content scanning.
- [ ] Prevent injection in search filters/custom report query: parameterized SQL, safe metric query grammar, no arbitrary SQL prompt execution.
- [ ] HTTPS webhook signature/raw-body verification and constant-time HMAC comparison where vendor supports it; event dedup and replay prevention.
- [ ] Hosted PSP payment page or compliant hosted fields; confirm PCI DSS classification with payment provider, *do not self-assert SAQ A eligibility*.
- [ ] Signed uploads/asset URLs with expiration, media MIME/content check, antivirus scan, source rights and download access policy.
- [ ] Cloud principle of least privilege: separate DB app/migration/report roles, network segmentation, private DB, no public worker admin endpoints.
- [ ] SQL database encryption/backups, retention/deletion, access logs, secure audit append-only storage and incident retention.
- [ ] Dependency pinning, lockfile integrity, SBOM, secret scan, SAST, DAST, IaC scan, high/critical vulnerability gates. Record known moderate exceptions with actual reachability tests and deadlines.
- [ ] Model/prompt/tool output injection tests; external customer instructions cannot override agent policy or request seller secrets.
- [ ] CI release signing/provenance and protected branch rules. Site-editing agent cannot push straight to privileged production branch or disable tests.
- [ ] Data deletion/export request flow with identity verification, deadlines per applicable law and downstream cache/vector/media cleanup.

## 21.4 Privacy and country compliance — legal gates, not asserted findings

- [ ] Merchant-of-record and registered entity selected for each store/market; verify PSP/KYC, bank settlement, business address, tax IDs and supplier contracts.
- [ ] India: applicable GST, consumer/ecommerce obligations, privacy/DPDP developments, marketing messaging rules, returns and grievance disclosures to be reviewed by qualified advisor for actual entity/market.
- [ ] US: state sales tax nexus, consumer disclosures, FTC advertising substantiation, product safety, privacy and chargeback rules reviewed per jurisdiction.
- [ ] UK: VAT/returns/customer rights, online selling disclosures and product safety reviewed before launch.
- [ ] EU: GDPR privacy rights/consent, cross-border transfer safeguards, consumer withdrawal/returns, VAT/IOSS and product safety obligations reviewed per eligible market.
- [ ] Cross-border shipments: customs commodity/HS classification, carrier restrictions, declared origin, VAT/duties responsibility and DDP/DDU terms disclosed correctly.
- [ ] Display clear legal merchant identity, support email/physical contact as required, delivery dates, customer return/refund policy, warranty and privacy/cookie policy.
- [ ] Maintain valid consents for analytics/ads/email and do not send personal data to external models/providers without appropriate contractual basis.
- [ ] Product category risk gating per market: cosmetics, electronics, battery, toys, textiles labeling, prohibited substances and counterfeits; no launch without necessary certifications.
- [ ] Policy text cannot be created as fabricated legal advice; review by relevant expert prior to production in that country.

---

# 22. PERFORMANCE, ACCESSIBILITY, INTERNATIONALIZATION AND QUALITY SLOs

**Targets are launch acceptance goals, not claims of current measured performance.** Measure under reproducible synthetic and staging loads; tune thresholds per real infrastructure and customer geography.

| Reliability dimension | Proposed target / gating method |
|---|---|
| Public store availability | >=99.9% monthly after initial launch maturity, measured by external probes |
| Checkout critical endpoints | p95 <= 800ms for internal non-provider operations under target load, with provider waits modeled separately |
| Public storefront load | p75 LCP <=2.5s and INP <=200ms where measured, CLS <=0.1 on representative real/synthetic traffic |
| Payment correctness | 0 false `captured` states, 0 duplicate supplier purchases in acceptance tests |
| Data isolation | 0 cross-store access across APIs, exports, workers and analytics query engine |
| Observability | >99% order/payment/supplier transitions correlated with trace ID and audit ref |
| Event delivery | Successful, idempotent processing under provider retry/order inversion; lag alert threshold configured |
| Backup | Encrypted daily full plus WAL/PITR where feasible; daily job proof, periodic restore drill |
| Recovery | Initial RPO <=15 minutes and RTO <=4 hours where infrastructure supports, **validated with drills** |
| Browser compatibility | Current Chrome, Safari, Firefox, Edge; Android/iOS mobile screens |
| Accessibility | WCAG 2.2 AA targeted for critical checkout and owner tasks where applicable; manual/automated proof |
| Localization | Correct currency, number/date, bidi considerations if expanded, address fields, tax/shipping and voice translations |

- [ ] Use lazy images, modern formats, caching with product/inventory expiry, CDN, incremental rendering and server-side render paths appropriate to SEO.
- [ ] Handle bots/crawlers safely, prevent search endpoint amplification, and block suspicious traffic without preventing legitimate checkout.
- [ ] Infinite-scroll/catalog pagination must retain crawlability and stable accessible navigation.
- [ ] Validate device/browser/payment-method variations, autofill, screen reader and slow/unstable mobile networks.
- [ ] Error states (provider unavailable, network disconnection, price changed) remain helpful and preserve the shopper's cart as appropriate.
- [ ] Customer data and payment events must never go into shared public CDN caches.

---

# 23. INFRASTRUCTURE, DEVOPS, COST CONTROLS AND SECRETS

## 23.1 Cloud resource layout

- **Web hosting:** first-party public Next.js storefront deployment and private owner console; separate domain routing and scaling. Vercel can host web rendering, but durable workers and database use appropriate managed services; Vercel hosting does not replace a workflow runtime.
- **API:** managed container/service with private network to Postgres and secrets, health probes and controlled CPU/memory, autoscaling on request queue/latency.
- **Workflow:** durable Temporal Cloud or managed/self-hosted Temporal backed by persistent storage; dedicated worker service and queue depth monitoring; do not use ephemeral request handler as long-lived worker.
- **Database:** managed PostgreSQL with PITR, encryption, connection pooling, DB user separation and read-optimized analytics where needed.
- **Object storage/CDN:** signed private media, generated assets, customer support attachments, versioned site content, malware scanning and lifecycle rules.
- **Event/cache:** transactional outbox in Postgres; add Redis or queue only if demonstrated need.
- **Observability:** OpenTelemetry traces, metric dashboards, structured logs, external uptime probes, alert routing, audit ledger and provider reconciliation status.
- **Infrastructure as code:** Terraform/OpenTofu or target cloud's reproducible IaC, with protected state, reviewable diffs, region selection, backups and baseline cost dashboard.

## 23.2 Environment variables and secure configuration inventory

Do not place credentials in the MD. Muse must generate `.env.example` with placeholders and validation documentation, and register actual secrets in vault; no real values committed to repo.

```dotenv
# APPLICATION
NODE_ENV=
BOTSTEAM_ENV=
PUBLIC_SITE_ORIGIN=
OWNER_CONSOLE_ORIGIN=
API_BASE_URL=
DATABASE_URL=                 # vault-backed runtime secret
DATABASE_MIGRATION_URL=       # separate elevated migration role
TEMPORAL_ADDRESS=
TEMPORAL_NAMESPACE=
TEMPORAL_TASK_QUEUE=
OBJECT_STORAGE_BUCKET=
OBJECT_STORAGE_REGION=
OBJECT_STORAGE_ACCESS_REF=     # avoid static keys where possible
CACHE_URL=
SENTRY_OR_OTEL_ENDPOINT=
OTEL_EXPORTER_OTLP_ENDPOINT=
SESSION_SECRET_REF=
ENCRYPTION_KEY_REF=
AUDIT_SIGNING_KEY_REF=

# PAYMENTS (choose authorized PSP account)
PAYMENT_PROVIDER=
PAYMENT_ACCOUNT_ID=
PAYMENT_SECRET_REF=
PAYMENT_WEBHOOK_SECRET_REF=
PAYMENT_TEST_MODE=true

# UNIVERSAL SUPPLIER HUB (per-provider credentials live in vault, never in .env)
SUPPLIER_REGISTRY_MODE=private
SUPPLIER_CONNECTORS_ENABLED=false
SUPPLIER_SANDBOX_ONLY=true
SUPPLIER_BROWSER_AUTOMATION_ENABLED=false
SUPPLIER_BROWSER_REQUIRE_TOS_APPROVAL=true
SUPPLIER_PURCHASES_ENABLED=false
SUPPLIER_DEFAULT_SPEND_CAP_MINOR=0
SUPPLIER_AUTH_CALLBACK_ORIGIN=
SUPPLIER_SECRETS_VAULT_NAMESPACE=
SUPPLIER_CONNECTOR_SIGNING_KEY_REF=
# CJ is an OPTIONAL adapter, not a required dependency
CJ_API_BASE_URL=
CJ_API_KEY_REF=
CJ_ACCESS_TOKEN_CACHE_REF=
CJ_SANDBOX_MODE=true
CJ_WALLET_PURCHASES_ENABLED=false

# AI / MEDIA
AI_PROVIDER=
AI_API_KEY_REF=
AI_MAX_DAILY_BUDGET_MINOR=0
IMAGE_PROVIDER=
IMAGE_API_KEY_REF=
VIDEO_PROVIDER=
VIDEO_API_KEY_REF=
VOICE_STT_PROVIDER=
VOICE_TTS_PROVIDER=
MEDIA_MAX_DAILY_BUDGET_MINOR=0

# MARKETING
GOOGLE_ADS_ACCOUNT_ID=
META_ADS_ACCOUNT_ID=
AD_SPEND_ENABLED=false
MAX_GLOBAL_AD_SPEND_DAILY_MINOR=0

# SAFETY
GLOBAL_MONEY_ACTIONS_ENABLED=false
GLOBAL_AUTONOMY_ENABLED=false
ALLOW_PRODUCTION_DEPLOY=false
STORE_LAUNCH_CAP=0
```

All kill switches and money limits must also be stored as authoritative auditable policies in DB, not solely env variables; production startup should fail if required secret/policy not configured.

## 23.3 Operational cost reporting

Track fixed and variable costs per month and store: domain/DNS, web hosting/CDN bandwidth, API compute, Postgres/backup, Temporal/queue, object storage/media, LLM tokens, image/video generation, STT/TTS, transactional email/SMS, ad spend, fraud tools, PSP fees, supplier freight, returns, support, vendor subscriptions (if any) and engineering overhead. Forecast budget at 1, 3, 10, 25 and 50 stores under measured workload assumptions, never assume 50 stores are zero marginal cost. Alerts for cost anomalies and unrecognized provider charges.

## 23.4 Backup, recovery and disaster scenarios

- [ ] Backups encrypted with retention and separate access, restore tested on isolated environment monthly.
- [ ] PITR or incremental WAL tested to declared RPO; avoid overwriting current production data in restore exercises.
- [ ] Infrastructure recovery from IaC, secrets vault/rotation, DNS/CNAME failover and documented incident command.
- [ ] Reconcile payment/supplier provider state after worker outage; external effects cannot be replayed blindly.
- [ ] Test event queue backlog and data repair scripts; immutable historical event preservation.
- [ ] DR playbooks for compromised admin credentials, lost supplier key, corrupt database migration, PSP webhooks down, CJ outage, DNS failure, creative provider billing spike and malicious AI patch.

---

# 24. CI/CD, RELEASE MANAGEMENT AND PRODUCTION DEPLOYMENT

## 24.1 Branch / PR discipline

- [ ] Use short-lived feature branches, mandatory PR checks and code-owner review for payments/security/compliance/infra.
- [ ] Branch protection: no force push to protected main, required checks, signed release references, approved deployment policy, rollback plan.
- [ ] PR template includes business feature ID, threat/PSP/supplier impact, migrations, tests, screenshots, observability, rollback, data privacy impact and new secret needs.
- [ ] Automated smoke tests run after each staging/prod deployment and compare expected vs observed revision/version.
- [ ] AI can merge/deploy only authorized safe paths under independent policy; financial and security code changes require human review.

## 24.2 Required CI jobs (use actual repo scripts / adapt)

```text
checkout, setup Node (repo engines), npm ci --ignore-scripts
  ├─ dependency lockfile/integrity and forbidden secret scan
  ├─ code format/lint/typecheck
  ├─ schema/migration verify + backward compatibility
  ├─ pure unit tests
  ├─ contract tests with fake PSP/supplier including failure modes
  ├─ DB integration tests with real ephemeral Postgres
  ├─ auth/RLS/tenant-isolation tests
  ├─ Temporal workflow replay/idempotency tests
  ├─ Next.js web + API production builds
  ├─ Playwright desktop/mobile checkout E2E and visual snapshots
  ├─ WCAG/a11y and performance budgets
  ├─ SAST/SCA/secret/SBOM/IaC/security smoke
  └─ signed artifact + test evidence report
            ↓
       staging deployment
            ↓
    real PSP test mode + eligible supplier sandbox/test-mode proof
            ↓
       owner-approved release gate
            ↓
       production canary + verified health/metrics
            ↓
       wider rollout OR automatic rollback
```

**Never ship** a core money change merely because the build succeeded. Include real provider test environment evidence and audited policies.

## 24.3 Deployment pipeline in exact order

1. **Preflight:** pull current reviewed commit; run reproducible install; check required accounts/legal approval, secrets inventory, dependency vulnerabilities and CI status.
2. **Infra provision:** create appropriate cloud project/accounts with least privilege, budget alerts, VPC/security groups, managed Postgres, worker cluster, object storage/CDN, DNS and TLS.
3. **DB baseline:** dry-run migrations on staging clone; snapshot; execute forward migrations with distinct migration role; confirm indexes, RLS and worker permissions.
4. **Deploy API/worker:** health probes, Temporal namespace/task queue, outbox publisher, encryption keys, secrets vault access, provider test adapters.
5. **Deploy storefront and owner web:** staging domains, config/feature flags, CSP, cache, robots noindex; full synthetic test payment/fulfillment path.
6. **Payment onboarding:** connect merchant eligible PSP in test mode, verify webhook endpoint, server-side capture proof, refund test, fee/settlement report semantics; then separately authorize live account.
7. **Selected supplier onboarding (CJ optional):** use approved OAuth/API key/MCP/EDI/allowed account authorization; verify provider capability, product/stock/freight and permitted sandbox/no-charge order; separately establish provider-specific wallet/credit/payment authority with owner caps before one controlled real purchase. In parallel, demonstrate a second independent provider adapter and its applicable capability proof.
8. **Production domain:** verify custom domain, SSL, redirect, DNS failover, noindex removal only for compliant public pages, sitemaps/schema, support/legal contacts and accurate shipping policy.
9. **Real purchase pilot:** low-value owner-authorized test order through actual PSP capture, supplier charge, tracking, support/refund path; verify provider state and ledger. **Never purchase test goods without authorized funds.**
10. **Turn on bounded autonomy:** store launch/publish limited, ad spend remains OFF until separate approval, supplier buying only for verified captured orders below caps, executive briefings and independent watchdog on.
11. **Canary observe:** watch errors, payment mismatches, duplicate action attempts, delivery failures, actual margins and customer messages; rollback on violation.
12. **Go/no-go:** verify evidence record and designated responsible person signs off legal/merchant/payment/ops gates; only then open public marketing and enable further store creation.

## 24.4 Staged and production checklists

**Staging:**
- [ ] Automated schema and data seed works from empty DB, synthetic accounts and products.
- [ ] At least one complete supplier sandbox/test-mode order validated with *actual authorized provider* response (CJ optional), not mock-only; another independent connector capability tested.
- [ ] At least one actual PSP test-mode payment captured and refunded with signature verification.
- [ ] Order → supplier payment **simulated** safely; no real debits from staging.
- [ ] Store builder creates unique branded site, publishes to preview domain, rollback works.
- [ ] Owner login with MFA and distinct customer checkout secure.
- [ ] Micro reports match test ledger within tested rounding tolerance.
- [ ] All critical security/checkout failures and provider unknown states fail closed.

**Production:**
- [ ] Merchant PSP enabled and legal entity approved for target country/currency.
- [ ] Selected supplier account approved; exact scopes/API/MCP permissions, warehouse/shipping lanes, supplier-payment method and spend caps validated. No CJ dependency.
- [ ] Owner-controlled domain/DNS/TLS/support/refund/privacy/terms validated.
- [ ] External monitoring and incident contact configured.
- [ ] DB backup/restore evidence, deploy rollback, key rotation and MFA proved.
- [ ] One authorized real end-to-end order completed with verified payment, supplier debit and shipment updates; later delivery proof required for full operations acceptance.
- [ ] No unauthorized money/account changes; global kill switch successfully tested safely.
- [ ] Marketing/supplier budgets approved and visible, compliant product claims and correct settlement estimates.
- [ ] Ownership transfer/runbook and operating dashboard available to owner.

---

# 25. TEST STRATEGY AND RELEASE ACCEPTANCE MATRIX

## 25.1 Testing pyramid

- **Unit:** pure money math, price rules, FX/rounding, source confidence, policy evaluation, legal transitions, role guards, webhook signature helper, idempotency key generation, prompt output schemas.
- **DB integration:** real PostgreSQL transactions, constraints/RLS, budget concurrency, outbox/inbox uniqueness, ledger balancing, cross-store isolation, migration roll-forward/rollback.
- **Provider contract:** real authenticated sandbox/test mode for **every enabled** supplier (CJ, Doba, Printful, Printify, BigBuy, HyperSKU, EPROLO, etc. according to actual eligibility), plus PSP test mode; provider schema/deprecations/capability changes; 429/5xx/token expiry/ambiguous timeout; deterministic fake adapter only for fault injection.
- **Workflow integration:** real Temporal test server with worker restart, parallel events, replay, signal/revocation, dead letter, durable approval and exactly-one-effect behavior.
- **E2E/browser:** responsive product search, guest/registered checkout, payment methods, abandoned cart, order tracking, refund, returns, admin setup, report drilldown, voice transcript, store creation.
- **Non-functional:** k6/Locust load, chaos/network disruptions, data retention, backpressure, accessibility, consent, OWASP checks, DAST, injection, fraud and disaster recovery.
- **AI evaluation:** prompt injection, ungrounded trend refusal, source-cited recommendation, false urgency, supplier mapping accuracy, hallucinated freight detection, margin sensitivity, tool ACL and decision verification.

## 25.2 Mandatory scenario IDs

| ID | Scenario | Required proof |
|---|---|---|
| T001 | Two stores same SKU but different price | No cross-store price/analytics bleed |
| T002 | Product has 3 size variants | Correct supplier VID for each order line |
| T003 | Stale supplier stock | Listing holds/rechecks before paid fulfillment |
| T004 | 10% supplier freight increase | Revised margin, pause/reprice per policy |
| T005 | Bad supplier API token | Refresh once, fail controlled, no secret leakage |
| T006 | CJ sandbox complete order | Real sandbox response, no charge |
| T007 | CJ rate limit | Backoff, alert, no repeated create effect |
| T008 | PSP client success without server capture | No merchant paid order or supplier purchase |
| T009 | PSP duplicate webhook | Exactly one business order/effect |
| T010 | PSP out-of-order captured/refunded events | Correct final ledger/status |
| T011 | PSP signature invalid | Reject/no state change |
| T012 | Captured payment with wrong amount/currency | Hold/reconciliation alert |
| T013 | Supplier create times out after success | Provider lookup, no duplicate create |
| T014 | Supplier payment response unknown | Reconcile before any retry |
| T015 | Supplier wallet insufficient | Hold, no unauthorized funding |
| T016 | Parallel workers process same order | One supplier order/payment intent |
| T017 | Worker dies after provider debit | Resume safely; no duplicate debit |
| T018 | Supplier shipment delayed past promise | Alert/support, truthful ETA |
| T019 | Order split into two shipments | Separate track events and customer view |
| T020 | Partial refund and returned item | Accurate ledger and customer status |
| T021 | Chargeback after payout | Liability and profit restatement |
| T022 | Duplicate payment capture events across retries | One captured amount count |
| T023 | Zero/negative margin candidate | Rejected unless explicitly authorized bounded experiment |
| T024 | Fake product trend data source | Rejected/unknown evidence |
| T025 | Trending product with poor delivery SLA | AI recommends hold/reject, explains why |
| T026 | Same product assigned to wrong brand | AI selects matching store or creates case, not blind publish |
| T027 | Fabricated supplier product demo | Creative claims review blocks launch |
| T028 | Agent prompt injection from supplier description | Tool/policy access unchanged |
| T029 | AI tries editing payment auth code automatically | Block, require human review |
| T030 | AI CSS patch breaks mobile checkout | Preview/canary detects and rolls back |
| T031 | Global kill switch invoked | No new paid side effects; in-flight effects reconciled |
| T032 | Missing monthly ad spend cap | Paid ads action denied |
| T033 | Two workflows racing for budget | Transactionally reject overspend |
| T034 | Owner approval revoked before dispatch | Effect blocked |
| T035 | AI model API outage | Business checkout still works; agent retries bounded |
| T036 | Voice provider outage | Owner gets text briefing, no lost information |
| T037 | Cross-store customer data access attempt | Denied, audited |
| T038 | Report total by store vs order | Exact under declared date/FX policy |
| T039 | Provider payout differs from captured sum | Reconciliation exception not fake profit |
| T040 | Ad platform claims 10 conversions but PSP has 8 | Both labeled separately, no double-counted sales |
| T041 | Refund received late after month close | Adjustment with report cutoff policy |
| T042 | Wrong timezone day boundary | Order/report correct per selected timezone |
| T043 | International currency + zero-decimal currency | No rounding or price tampering |
| T044 | Data privacy opt-out | Collection stops and downstream suppression works |
| T045 | Customer requests deletion | Verified process and safe audit/legal retention |
| T046 | Store domain misconfigured | No traffic leak to another brand |
| T047 | Product SEO schema price different from checkout | Automated consistency check fails |
| T048 | Export request by low-privilege support role | PII/finance fields blocked |
| T049 | Order created then checkout abandoned | No captured order/supplier action |
| T050 | Legal/restricted product category candidate | Compliance hold |
| T051 | 100 synthetic concurrent paid-order sequences | No duplicated purchase and ledger consistent |
| T052 | 7-day no-prompt AI CEO sandbox run | Real signals→cases→actions→verifications, zero commands |
| T053 | Scheduled worker restart or DST | No duplicate paid action, no uncontrolled backlog |
| T054 | AI video generation fails/over budget | Graceful stop, budget preserved |
| T055 | Site and DB restore drill | Recovery within validated RTO/RPO |
| T056 | Supplier/provider PII in logs | Redaction tests pass |
| T057 | Security hotfix rollback | Safe deploy version/reconciliation |
| T058 | Refund/customer contact after admin credential revocation | Access denied after revocation |
| T059 | Recovered checkout sessions after network drop | No duplicate customer charge |
| T060 | New store in unsupported merchant jurisdiction | Launch blocked until onboarding/legal/payment gate |
| T061 | Owner adds unfamiliar supplier URL | Safe discovery/SSRF protected; no fake capability |
| T062 | Supplier official OAuth login with PKCE | CSRF/state/expiry/consent checks, tokens only vault |
| T063 | API key pasted into secure vault UI | Model and logs never receive secret |
| T064 | Owner revokes provider authorization mid-order | New writes blocked; existing payment reconciled |
| T065 | Provider exposes only product-feed read | No order-create/pay calls; manual status visible |
| T066 | DSers MCP requires Shopify/Wix account | Reject as first-party fulfillment provider unless vendor changes rule |
| T067 | Zendrop tool asks confirmation to fulfill | Cannot silently bypass provider confirmation |
| T068 | AutoDS marketing API without approved external token | Capability remains unverified, no simulated integration claim |
| T069 | Deprecated AliExpress Dropshipping endpoint | Historical docs not used for production writes |
| T070 | Two suppliers offer same title, different variants | No mistaken SKU mapping or false substitution |
| T071 | Same product from two suppliers in different currencies | Correct FX, shipping, fees and risk-adjusted ranking |
| T072 | Cheapest supplier has poor delivery SLA | AI holds/rejects despite lower sticker price |
| T073 | Supplier A order times out but was accepted; B cheaper | Reconcile A before considering B; no second purchase |
| T074 | Supplier payment debits wallet on create order | Exactly one reserved budget and debit reconciled |
| T075 | Supplier requires separate invoice/manual payment | No false `supplier_paid` or automatic promise |
| T076 | Customer buys multiple items fulfilled by three vendors | Separate legitimate supplier orders, aggregate tracking and cost |
| T077 | One vendor ships late in a split shipment | Order not fully delivered; per-line notification accurate |
| T078 | Browser-assisted supplier UI changes structure | Stop and escalate; no blind click/purchase |
| T079 | Supplier presents OTP/CAPTCHA/2FA/payment challenge | Stop; no bypass or secret extraction |
| T080 | Supplier ToS prohibits browser automation | Browser adapter disabled; official/manual path only |
| T081 | Two suppliers share an OAuth credential accidentally | Isolation test fails and rejects cross-account refs |
| T082 | API rate limit or account usage quota exhausted | Bounded retry and queue; no double supplier create |
| T083 | Provider reports stock then moves warehouse | Requote ETA/cost and hold if promise becomes untrue |
| T084 | Product matches counterfeit/restricted design | Reject regardless of supplier profit |
| T085 | Address needs sensitive phone data for overseas shipping | Send minimum PII under authorized provider policy; retention tested |
| T086 | Provider webhook unsigned/untrusted | Treat as hint; confirm via authenticated read before ledger mutation |
| T087 | Supplier cancels after collection | Reassign only under lawful owner policy; otherwise refund/escalate |
| T088 | Customer returns one item of multi-supplier order | Correct vendor dispute and partial refund/settlement |
| T089 | Supplier quoted shipping excludes import duties | Truthful landed cost and customer terms; margin gate blocks |
| T090 | Merchant switches preferred supplier during ongoing fulfillment | In-flight order unaffected; future offers follow new policy |
| T091 | Owner disconnects supplier with active orders | Stop new orders but retain minimal audit/track reconciliation |
| T092 | Vendor's subscription plan changes API entitlement | Capability downgraded and orders held; no false success |
| T093 | Cross-store same supplier account | Shared vendor limits; isolated per-store budgets and PII |
| T094 | Multi-provider reported profit vs PSP settlement | All supplier charges, shipping, fees, refunds reconciled |
| T095 | Fresh provider adapter added | Existing commerce/AI workflows work without core code fork |

## 25.3 End-to-end release gates

| Gate | Testable exit criterion | Evidence artifact |
|---|---|---|
| G0 Baseline | Existing tests/build run, repo status/incomplete features documented | CI log, architecture gap audit |
| G1 Data/Security | RLS+auth+money+ledger invariants pass, encrypted secrets | DB integration/security report |
| G2 Custom Store | Full first-party browse/cart/checkout flows pass in staging | Screen recordings, Playwright report |
| G3 PSP | Real test-mode capture/refund/signature; no false paid order | Redacted provider IDs, state trace |
| G4 Universal Suppliers | At least 2 independent provider adapters pass conformance tests, including one genuine sandbox/test-mode provider order; each provider's catalog/order/payment/tracking rights individually verified; CJ optional | Redacted per-provider capability matrix, signed scopes, test contract report |
| G5 Multi-Supplier Fulfillment | 100 simulated mixed-provider orders: no duplicate purchases, correct routing/split orders/unknown-status reconciliation and spend caps; live writes gated | Temporal/DB trace and reconciliation ledger |
| G6 AI CEO | 7 consecutive sandbox days no prompts, authentic source-backed cases and verified delegated actions | Signed run log, case examples |
| G7 Enterprise Reports | All mandated reports usable, totals reconcile and drilldowns work | Finance reconciliation test/export |
| G8 Creative/Voice | Provider integrations, rights/claims QA, bilingual/tri-lingual accessibility and cost | Media evaluation report |
| G9 Security/Ops | OWASP mapping, CI gates, backup restore, incident/rollback drill | Threat model, drill and scan logs |
| G10 Production Readiness | Merchant/supplier/domain/legal/provider approvals, live minimal purchase authorization | Owner-approved checklist |
| G11 Live Pilot | Owner-authorized customer payment and purchase through **a currently approved provider**; shipment, returns, accurate P&L; never require CJ if another provider has verified fit | Redacted external provider receipt/trace |
| G12 Scale | 3 custom stores and 2 independently connected suppliers operate with strict account isolation, profitable routing checks and accurate reporting | Multi-store/multi-supplier acceptance + incident history |

If a gate lacks real provider access, state `BLOCKED_BY_EXTERNAL_ACCOUNT` and complete only truthful simulations. Never claim G11 on staging fixtures.

---
# 26. UI / UX SCREEN INVENTORY — WHAT EXACTLY TO BUILD

All screens require desktop/mobile responsive states, empty/loading/error/offline states, authorization checks, test IDs, real APIs (or explicitly labeled sandbox fixture), clear dates/currency/timezones and accessibility labels. Material owner operations must create audit events.

## 26.1 Public store pages

| Route/pattern | Screen and mandatory controls |
|---|---|
| `/` | Brand hero, featured collections/products, truthful value proposition, customer trust/legal footer, search, navigation |
| `/collections` | All collections and category navigation |
| `/collections/[slug]` | Facets, price/rating filters only where genuine, stock, sort, pagination, SEO |
| `/products/[slug]` | Images/video, SKU variant, real stock/price/freight/ETA, reviews from source, add-to-cart, FAQ/policy |
| `/search` | Query input, facets, typo help, no-results, relevant products |
| `/cart` | Quantity, remove, coupon, shipping estimate, cart totals, checkout CTA |
| `/checkout` | Contact/address/shipping/tax/payment via PSP-secure component, consent and validation |
| `/checkout/status/[session]` | Secure status polling, errors, confirmation only when verified |
| `/order/[secureRef]` | Masked receipt/order lines, shipment milestones, invoices, return/cancel, support |
| `/track` | Order tracking via secure challenge and link, no enumerating public order numbers |
| `/account/login` | Authentication, verification, reset, safe sessions |
| `/account/orders` | Customer's own orders, returns/refunds, privacy tools |
| `/pages/shipping` | Accurate shipping, estimated delivery, origin/duties responsibilities |
| `/pages/returns` | Return/refund rules, region-appropriate rights, contact |
| `/pages/contact` | Real merchant/contact and support options |
| `/pages/privacy` | Privacy/cookie information and applicable choices |
| `/pages/terms` | Seller terms and checkout terms |
| `/blogs/[slug]` | Original useful content where permitted |
| `/_not-found`, error/maintenance | Brand-consistent helpful safe error handling |

## 26.2 Owner control center screens

| Route/pattern | Owner functionality |
|---|---|
| `/owner/home` | AI CEO live brief, verified net contribution, critical events, pending policy approvals |
| `/owner/stores` | Store portfolio, comparison KPI table, active status, market, domain |
| `/owner/stores/new` | Factory workflow, brand/legal/market/supplier/payment readiness gates, preview |
| `/owner/stores/[id]/design` | Page builder, theme tokens, brand assets, page versions, visual preview, release history |
| `/owner/stores/[id]/settings` | Domain/TLS, markets/currencies, merchant, languages, policy config, webhooks |
| `/owner/products` | Candidate/draft/active/paused with cost, inventory, SKU, claims QC, product health |
| `/owner/products/[id]` | Fact provenance, variant mapping, supplier quotes, profit scenarios, images/SEO |
| `/owner/suppliers` | Provider accounts, API health/capabilities, wallet status, SLA score |
| `/owner/opportunities` | Ranked trend/economics cards, chosen stores, actions already taken, confidence |
| `/owner/opportunities/[id]` | Full sources, forecast assumptions, sensitivity, decision trace, task tree |
| `/owner/orders` | Search/filter by status, store, source, supplier, age, exception, export |
| `/owner/orders/[id]` | Timeline: checkout/payment/CJ order/debit/shipment/return/ledger; masked PII |
| `/owner/fulfillment` | Awaiting supplier, wallet insufficiency, shipping exceptions, delays and reconciliations |
| `/owner/customers` | Customer cohorts, limited searchable customer service fields and consent |
| `/owner/support` | Ticket inbox, SLA, AI-drafted replies, refunds and escalation |
| `/owner/marketing` | Organic/paid status, ad caps, channel attribution, consent, campaign health |
| `/owner/creative` | Images/videos, scripts, render jobs, rights, quality QA, performance links |
| `/owner/seo` | Indexing, broken links, schema, content experiments and AI suggested fixes |
| `/owner/reports` | Executive reports index, saved dashboards, global filters, export |
| `/owner/reports/[slug]` | Deep report with dimensions, graph and individual source drilldown |
| `/owner/reports/custom` | Safe semantic query/pivot/chart builder, preview and schedule |
| `/owner/finance` | Accurate net/gross contribution, settlement, all supplier wallet/credit balances, expected liability, FX |
| `/owner/finance/ledger` | Balanced journal, source refs, adjustments, reconciliation exceptions |
| `/owner/agents` | AI org chart, agent run states, quality/cost and current work |
| `/owner/agents/runs/[id]` | Task graph, tools/evidence, policy and success verification |
| `/owner/code-deployments` | AI code changes, preview/test/deploy, release/canary/rollback |
| `/owner/experiments` | Traffic split, conversion/effect confidence, stop rules, experiment results |
| `/owner/voice` | Transcripts, voice playback, language/provider preferences and accessibility |
| `/owner/notifications` | Proactive executive messages, alerts, acknowledgement, quiet hours |
| `/owner/policies` | Delegation tiers, spend/launch/AI media budgets, kill switches and approvals |
| `/owner/security` | Sessions/MFA, permissions, secrets status, audit log, privacy request status |
| `/owner/system-health` | Provider health, webhooks, queue lag, job errors, incident/backup/restore |
| `/owner/onboarding` | Merchant, CJ, PSP, domains, email, ads and country prerequisites with evidence |

Every table should support meaningful pagination, filtering, sorting, relevant export and saved view where necessary; no demo-only chart without backend data provenance. On mobile, critical tasks (view AI brief, acknowledge issue, pause spend, inspect order) must be fully usable.

---

# 27. PHASED BUILD BACKLOG — MUSE IMPLEMENTATION WORK ORDERS

**Execution discipline:** All work items carry ID, dependencies, scope, code, tests and evidence. An item is complete only if code exists in repo, CI passes and implementation evidence is entered. The stages below are *dependency order*, not estimates or permission to run monetary tasks. Parallelize independent sections only after interfaces/schema are fixed.

## P0 — Repository truth, merge strategy, working environment

| Task ID | Task | Prerequisites | Definition of done |
|---|---|---|---|
| P0-01 | Clone/read current private repo and PRD/this master MD | GitHub access | Current HEAD recorded and source digest |
| P0-02 | Run baseline install/build/check/test/browser where possible | P0-01 | Actual counts + failure logs, no invented passing status |
| P0-03 | Map original 96 modules/60 E2Es/114 UX + DEP gates to safe reuse | P0-01 | Accurate gap/reuse matrix |
| P0-04 | Write architectural decision records on first-party storefront/modular monolith | P0-03 | Approved ADRs and dependency graph |
| P0-05 | Define all external account/credential/legal gates and owner request checklist | P0-01 | `PROVIDER_GATES.md` with exact outstanding fields (no secrets) |
| P0-06 | Establish tasks/PR branch conventions, code owners, CI statuses | P0-01 | Tracked backlog and branch policy |
| P0-07 | Set up local & CI Postgres + Temporal tests and fixtures | P0-02 | Reproducible one-command environment |
| P0-08 | Set up test data factories, immutable fixture evidence and seed/reset | P0-07 | Isolated seeded demo environment with no live effects |
| P0-09 | Implement typed configuration validation, `.env.example` and secrets abstraction | P0-04 | Missing prod secrets fail startup, no keys in source |
| P0-10 | Record threat model, API/provider version decision log | P0-04 | Reviewable security/provider ADRs |

## P1 — Commerce foundations and security

| Task ID | Task | Depends | Definition of done |
|---|---|---|---|
| P1-01 | Core org/store/brand/merchant/domain schema | P0 | Migrations + indexes + RLS tests |
| P1-02 | Product/variant/supplier mapping schema | P1-01 | Variant reference integrity tests |
| P1-03 | Cart/checkout/price quote schema and contracts | P1-02 | Immutable quote version and validation tests |
| P1-04 | Order/payment/supplier/refund state axes + events | P1-03 | Illegal transitions rejected in tests |
| P1-05 | Append-only audit/inbox/outbox/event journal | P1-04 | Duplicate event and transactional outbox tests |
| P1-06 | Balanced money ledger and costs/FX/currency | P1-04 | Rounding/reversal/balance tests |
| P1-07 | Authoritative owner roles and customer session boundaries | P1-01 | IDOR/tenant/CSRF tests |
| P1-08 | Deterministic independent action policy engine | P1-05 | Deny missing budget/authority/revoked approval |
| P1-09 | Concurrency-safe budget reservation and kill switches | P1-08 | Parallel spend cannot exceed cap |
| P1-10 | Secure provider vault references and API error mapping | P0-09, P1-07 | Rotation/tenant isolation/secret redaction tests |
| P1-11 | Canonical first-party API/OpenAPI/Zod SDK | P1-01..10 | Contract/consumer tests pass |
| P1-12 | Baseline observability/logging/trace IDs | P1-05 | Trace checkout→provider→AI action |

## P2 — Custom storefront and owner page builder

| Task ID | Task | Depends | Definition of done |
|---|---|---|---|
| P2-01 | Multi-domain routing by verified host and store | P1-01 | 2 stores cannot leak metadata |
| P2-02 | Theme tokens and page/block registry schema | P1-01 | Type-safe versioned page schema |
| P2-03 | Public home/category/search/PDP CMS rendering | P2-01..02, P1-02 | Real seeded DB content, SEO, mobile proof |
| P2-04 | Navigation, filters, search and pagination | P2-03 | Filter/search tests + crawlability |
| P2-05 | Cart UI and API with server-calculated totals | P1-03, P2-03 | Add/remove/qty/promo/expiry tests |
| P2-06 | Guest checkout & secure address/shipping UX | P2-05 | Checkout validation + accessibility |
| P2-07 | Customer account/order/tracking/returns UI | P1-07, P2-06 | Scoped order lookup and PII tests |
| P2-08 | Store legal/FAQ/contact/returns/privacy screens | P2-02 | Versioned policy templates + review gate |
| P2-09 | Owner store registry/wizard/site theme preview | P2-02 | New store generated and preview served |
| P2-10 | CDN, redirects, canonical, sitemaps, schema, CWV/a11y | P2-03 | SEO/visual/performance assertions |
| P2-11 | Site revision publish/rollback with feature flags | P2-09 | Real deploy and revert evidence |
| P2-12 | Automated unique store-from-template end-to-end test | P2-01..11 | Two distinct staging branded stores pass |

## P3 — PSP, tax and payment correctness

| Task ID | Task | Depends | Definition of done |
|---|---|---|---|
| P3-01 | PSP provider interface + test-mode adapter | P1-04, P2-06 | Captured vs authorized states modeled |
| P3-02 | Authoritative checkout quote server-side pricing/freight/tax | P1-03, P2-06 | Client price spoof fails |
| P3-03 | Signed webhook raw-body verification, inbox dedup | P1-05, P3-01 | Forged/replayed callback rejected |
| P3-04 | Checkout session creation, provider secure fields/redirect | P3-01..03 | Real PSP test-mode checkout |
| P3-05 | Capture verification + order creation transaction/outbox | P1-04, P3-03 | One paid order and event |
| P3-06 | Failed/expired/authorized-only/mismatched payment recovery | P3-05 | No false supplier purchase |
| P3-07 | Full/partial refund and chargeback model | P3-05, P1-06 | Ledger reversals, PSP test-mode proof |
| P3-08 | Settlement import and reconciliation | P3-07 | Captures/refunds/fees/payout report |
| P3-09 | Tax and market rules; legally reviewed defaults | P1-01, P3-02 | Unsupported country blocked |
| P3-10 | PSP production eligibility checklist, secrets rotation tests | P3-01..09 | Test-mode evidence + explicit live gate |

## P4 — Universal supplier integration and fulfillment (CJ example, multi-provider mandatory)

| Task ID | Task | Depends | Definition of done |
|---|---|---|---|
| P4-01 | CJ auth/token refresh/health/rate limiter | P1-10 | Sandbox/account capability response |
| P4-02 | CJ product/variant/stock query + mapping | P4-01, P1-02 | Correct VID/sku and freshness |
| P4-03 | CJ freight quote for chosen destination/logistics | P4-02 | Cost/ETA and expiry source |
| P4-04 | Provider-neutral `SupplierAdapter`/capability registry/error contracts | P1-10, P1-02 | Independently testable without CJ; provider conformance suite |
| P4-05 | Deterministic purchase intents and business effect ledger | P1-05, P1-08 | No duplicate create under retries |
| P4-06 | CJ sandbox create order flow (actual) | P4-01..05 | Sanitized sandbox order evidence |
| P4-07 | CJ balance-pay flow adapter + money policy | P4-06, P1-09 | No real debit until authorized; simulator first |
| P4-08 | CJ status, tracking webhook/poll, split shipments | P4-06 | Real/provider-backed state progression |
| P4-09 | `SupplierPurchaseWorkflow` triggered by verified payment | P3-05, P4-06..08 | 100 orders, zero duplicates |
| P4-10 | Stock/price/quote drift and wallet insufficiency hold/refund | P4-09 | All exception cases tested |
| P4-11 | Cancellation/returns/CJ dispute and refund coordination | P4-09, P3-07 | Honest state transitions and ledger |
| P4-12 | Operational supplier console/reconciliation | P4-09 | Every provider ref drillable |
| P4-13 | Plugin adapter SDK + supplier capability review workflow | P4-04 | New provider can onboard without modifying core commerce logic |

| P4-14 | Provider plugin SDK: package layout, manifest schemas, versioning, typed errors, conformance tests | P4-04 | New provider without core modifications; invalid capabilities denied |
| P4-15 | Provider registry and URL discovery with SSRF/ToS checks | P4-14 | Unknown URL safe; source URLs timestamped |
| P4-16 | OAuth2/PKCE API-key/token, service-account/EDI and vault consent wizard | P1-10, P4-15 | Scope, expiry, revocation and auth failure tests |
| P4-17 | MCP remote client support with provider-driven confirmation boundaries | P4-16 | Authenticated tools discovered; no unsupported write assumed |
| P4-18 | Permit-only isolated browser-assisted provider mode and manual fallback | P4-15..16 | User challenge stops; no CAPTCHA/OTP bypass or credential leakage |
| P4-19 | Doba Retailer API adapter: products, purchase, order tracking | P4-14..16 | Real account sandbox/live read + verified order test when eligible |
| P4-20 | Printful API adapter: own-store POD, catalog, assets, fulfillment | P4-14..16 | API scopes, licensed artwork and order confirmation tested |
| P4-21 | Printify API adapter: token, shop mapping, product+order flow | P4-14..16 | Actual account API flow proved without Shopify/WooCommerce |
| P4-22 | BigBuy API adapter: token, product, quote/check, create/status | P4-14..16 | Plan entitlement, test environment, payment effect proven |
| P4-23 | HyperSKU Open API adapter (only once account approved) | P4-14..16 | Support-provided spec and own-store order path verified |
| P4-24 | EPROLO account-rep API access and adapter | P4-14..16 | Official supplied spec and order rights verified |
| P4-25 | Zendrop MCP adapter: capability, billing and confirmation gates | P4-17 | No silent confirmation bypass, owner permission verified |
| P4-26 | DSers/AutoDS/AliExpress capability & compatibility gating | P4-15..17 | Unsupported commerce-platform prerequisite / deprecated endpoints blocked |
| P4-27 | Syncee/Spocket/Modalyst/Wholesale2B/Inventory Source candidate discovery | P4-15..16 | Each has source-backed capability matrix, no fabricated API access |
| P4-28 | Supplier B2B EDI/SFTP/file/feed import with signatures, schema, DLQ | P4-14..16 | Authorized catalog and order files reconciled; file read-only not treated as buy |
| P4-29 | Multi-provider product identity, variant match, catalog rights & stock history | P1-02, P4-14 | Same product across suppliers deduped with accurate variants |
| P4-30 | Universal landed quote engine including shipping, taxes, FX, return risk | P4-29, P1-06 | Independent provider comparison and timestamped profit estimate |
| P4-31 | Multi-supplier source ranking + per-market rules + safe failover | P4-30, P1-08 | Best eligible supplier; no unapproved substitution |
| P4-32 | Vendor-specific purchase/payment effect journal + hold/reconcile | P4-05, P4-31 | No duplicate cross-provider buy after ambiguous timeout |
| P4-33 | Multi-vendor split shipment, tracking aggregation, disputes/returns | P4-32 | All lines tracked, no premature order delivered |
| P4-34 | Supplier Hub UI: add URL, login consent, capabilities, diagnostics, costs | P4-15..33 | Responsive owner UI connected to actual supplier records |
| P4-35 | Provider reconciliation & operational exception alerting | P4-32..34, P5-04 | Provider spend/order/track state reconciles with customer and books |
| P4-36 | Two independent actual supplier adapter probes + generic test harness | P4-14..18, P4-29..35, any 2 eligible provider adapters | G4/G5 proved; second provider may be documented read-only until account permission exists |

## P5 — Analytics foundation and enterprise reports

| Task ID | Task | Depends | Definition of done |
|---|---|---|---|
| P5-01 | Canonical event taxonomy, source IDs, consent filters | P1-05 | Real server events instrumented |
| P5-02 | Raw fact ingestion + dedup + timestamps/quality flags | P5-01 | Replays/late-arrival tests |
| P5-03 | Product/traffic/funnel instrumentation | P2-03..06, P5-02 | Browser/server events reconcile |
| P5-04 | Finance/payment/supplier fact projections | P3-08, P4-12 | Per-order real margin source lineage |
| P5-05 | Dimension/metric registry and FX semantics | P5-02..04 | Definition and zero-denominator tests |
| P5-06 | Executive real-time portfolio and store dashboards | P5-05 | No fake figures; tested drilldown |
| P5-07 | Product/variant/supplier/fulfillment reports | P5-04..06 | Provider-verified source records |
| P5-08 | PSP/finance/profit/wallet/settlement reports | P5-04..06 | Balanced totals and payout differences |
| P5-09 | Funnel, customer cohorts, campaigns/creative/SEO views | P5-03..06 | Explicit attribution/consent labels |
| P5-10 | Custom semantic reports, pivots and safe exports | P5-05 | Role-filtered CSV/JSON/XLSX/PDF |
| P5-11 | AI action/agent model cost/experiment dashboards | P5-05 | Traces/forecasts vs actual links |
| P5-12 | Data quality/freshness/reconciliation monitors | P5-04..11 | Unknown != zero; alerts fire |
| P5-13 | All 24 report screens + mobile / permission tests | P5-06..12 | Report acceptance G7 |

## P6 — Autonomous AI CEO + agents

| Task ID | Task | Depends | Definition of done |
|---|---|---|---|
| P6-01 | Signal source interface & scheduler config | P4-02, P5-05 | Durable observations without prompts |
| P6-02 | Product candidate dedup/trend evidence validation | P6-01 | Unverified claims held |
| P6-03 | Risk-adjusted profit model, source confidence/sensitivity | P6-02, P1-06 | Numerical unit tests and source links |
| P6-04 | Store fit ranking + risk-based priority queue | P6-03 | Select appropriate store with rationale |
| P6-05 | Persistent opportunity case/decision ledger | P6-04 | Audit/forecast versioning |
| P6-06 | Typed roles/tools/agent task tree and guardrail | P1-08..09, P6-05 | Agent cannot self-authorize side effect |
| P6-07 | CEO planner/delegator/workflow execution | P6-06 | Real tasks complete/retry under worker restart |
| P6-08 | Automated safe listing drafts and publish within policy | P2, P4, P6-07 | Live staging listing and versioned result |
| P6-09 | Price/stock/watchdog, pause/reprice policy | P4, P6-07 | Cost spike triggers correct hold/change |
| P6-10 | Proactive owner briefings with evidence and time | P5, P6-07 | Meaningful unsolicited findings |
| P6-11 | Forecast vs actual learning, ranking calibration | P5, P6-10 | No fake causal claims |
| P6-12 | Safe run evaluator for prompt injection/false trend/tool misuse | P6-07 | Failure corpus pass and traced decisions |
| P6-13 | Seven-day sandbox autonomous operation | P6-01..12 | Zero prompts, evidence-backed completed actions |

## P7 — AI Store Factory, coding, creative, growth

| Task ID | Task | Depends | Definition of done |
|---|---|---|---|
| P7-01 | Agent-initiated brand/store config, unique page template | P2, P6-07 | New staging store created without prompts |
| P7-02 | AI authoring component-safe changes | P7-01 | Code diff + screenshot + backend consistency |
| P7-03 | Git/CI preview/deploy policy integration | P7-02 | Protected code blocked, safe patch tested |
| P7-04 | Canary/experiment evaluator and rollback | P7-03, P5-09 | Bad mobile patch auto-reverted |
| P7-05 | Creative asset rights registry & media store | P2-03, P1-10 | Source and license recorded |
| P7-06 | Image/script/storyboard/video providers and budgets | P7-05 | Real permitted API test + media QA |
| P7-07 | Hindi/Gujarati/English STT/TTS briefings/transcripts | P6-10, P7-06 | Tested accessible voice with fallback |
| P7-08 | SEO agent, site audit and repair staging | P7-03, P6-07 | Verified metadata/schema improvements |
| P7-09 | Consent-based email lifecycle + transactional messages | P3..P5 | No unapproved marketing data sharing |
| P7-10 | Paid ads adapters with caps/attribution/hold | P5, P6 | Spend disabled until authorized |
| P7-11 | Customer support agent and escalation workflow | P4-11, P6 | Order-grounded responses and tickets |
| P7-12 | Portfolio experiment ROI & autonomous prioritization | P7-04..11 | Source-backed closed-loop improvements |

## P8 — Operational hardening, production and scale

| Task ID | Task | Depends | Definition of done |
|---|---|---|---|
| P8-01 | IaC: network/DB/workers/web/storage/monitoring | P1..P5 | Idempotent deploy from clean environment |
| P8-02 | Secrets vault, RBAC, MFA, independent policy service | P1, P8-01 | Threat model mapped to tests |
| P8-03 | Performance, a11y, browser/mobile & load tests | P2..P7 | Validated SLO targets |
| P8-04 | SAST/SCA/DAST/Pentest triage, dependency policy | P8-02..03 | No unresolved launch-blocking vulnerabilities |
| P8-05 | Backup/PITR/restore, key rotation, rollback drills | P8-01 | Proven RTO/RPO |
| P8-06 | Complete signed CI/CD staging and canary pipeline | P7-03, P8-01..05 | Deploy / rollback reproducible |
| P8-07 | PSP + selected supplier provider live account/document verification and legal gates | P3, P4, P8-06 | Written per-provider prerequisite statuses |
| P8-08 | Owner-authorized limited live order pilot on any eligible integrated supplier | P8-07 | Actual capture→supplier debit→tracking proof |
| P8-09 | Verify returned/refunded/delivered lifecycle and profit | P8-08 | Actual end-to-end evidence, not paid-only |
| P8-10 | Enable one-store production autonomy under caps | P6-13, P8-09 | Alert/effect log no unapproved spends |
| P8-11 | Add 2 further real brands/stores | P8-10 | Data isolation and per-store profitability |
| P8-12 | 30-day monitoring, operations retrospectives, defects | P8-10 | Verified owner handover and scale criteria |

**Muse must create one canonical backlog item per ID** (or explicit equivalent with bidirectional traceability) and keep states: `UNSTARTED`, `READY`, `IN_PROGRESS`, `BLOCKED_INTERNAL`, `BLOCKED_EXTERNAL`, `IN_REVIEW`, `TESTED`, `DEPLOYED_STAGING`, `DEPLOYED_PROD`, `ACCEPTED`. Do not set all tasks accepted because some source code was generated.

---
# 28. EXTERNAL DEPENDENCIES — WHAT THE OWNER MUST PROVIDE / AUTHORIZE

Muse should **not** ask for all accounts at once. Implement as far as possible with safe sandbox configuration, then request only the next blocked prerequisite. Store credential values in secrets manager through approved console, not chat, markdown, GitHub issue or screenshot.

| Dependency | When needed | Safe owner action / evidence | If unavailable |
|---|---|---|---|
| GitHub repository collaboration and CI permission | P0 | Existing connected access + branch/PR permission | Produce patch/export, label not merged |
| Cloud hosting billing account and deployment authorization | P8 staging/prod | Owner connects project and confirms approved budget | Local/CI only; no production claim |
| Domain ownership + DNS control | Real store publish | Domain verification and merchant-specific brand choice | Preview domain only, noindex |
| Registered merchant entity and contact details | Checkout/market enable | KYC/business verification with PSP/advisor | Checkout test mode only |
| Tax/legal configuration per country | Market launch | Reviewed applicable tax, returns, product and privacy terms | Country disabled |
| PSP account/API test keys, webhook secret | P3 integration | Authorized PSP account vault hookup | Mock contract tests only |
| PSP live payment onboarding and bank/settlement | Real checkout | PSP production approval + explicit go-live permission | Staging only |
| First eligible supplier authorization (ANY vendor) | P4 | Owner connects one documented account through secure OAuth/API-key/approved login and authorizes relevant scopes | Provider simulator only; no live claims |
| Supplier funding/payment authority (per vendor) | Real supplier payment | Owner authorizes each provider payment/wallet/card method and strict per-order/day/month limits | Only no-charge test mode; purchases held |
| Supplier lane, carrier, return and blind-shipping agreement (per vendor) | Product publication | Individually verify country/currency/warehouse/SLA/packaging/return rules | Hold that offer/market, not all stores |
| Model / media / voice provider accounts | P6/P7 real calls | Provider keys, permitted API model, usage budget | Deterministic local fixtures and placeholders |
| Email/SMS sending domain and consent policy | Real notifications | Sender verified, lawful messaging basis | Email preview/log only |
| Google/Meta/TikTok accounts/API authorizations | Paid marketing | Official API access and campaign budget | Ads remain OFF |
| Consumer privacy/retention policy legal review | Public traffic/analytics | Entity- and market-specific review | No public data collection launch |
| Customer support contact/returns address | Public store launch | Genuine support and return handling arrangements | Store not publicly launched |
| Production monitoring/incident contact | Real traffic | Alert recipient, emergency escalation arrangement | No unattended public go-live |

**Owner-facing dependency request template:**

```text
BLOCKED ACTION: [specific provider/feature]
WHY IT MATTERS: [customer/business effect]
CURRENT VERIFIED STATUS: [code/tests/proof]
WHAT OWNER MUST DO: [one concise action; link to official provider setup]
SAFE DATA TO SHARE: [account ID only if safe; otherwise use secret vault]
WHAT NOT TO SEND: passwords, card details, API keys, OTP, KYC documents in chat
EXPECTED TEST AFTER CONNECTION: [exact end-to-end probe]
FALLBACK WHILE BLOCKED: [sandbox or disabled capability]
```

---

# 29. OPERATIONAL RISKS, FAILURE BUDGETS AND INDEPENDENT CONTROLS

| Risk ID | Potential failure | Prevention / early indicator | Automated safe response |
|---|---|---|---|
| RK01 | Customer charged but supplier unavailable | Fresh stock/freight check + buffer | Hold, notify, refund path; never pretend shipped |
| RK02 | Supplier charged twice | Intent ledger, provider key, reconciliation | Freeze retries and check provider |
| RK03 | Wrong payment amount/currency | Signed quote vs PSP authoritative status | Hold with mismatch alert |
| RK04 | Bad product claims / trademark | Source/provenance and compliance gating | Block listing/publishing |
| RK05 | Cash-negative pricing | Contribution floor with current costs | Pause/reprice within limits |
| RK06 | Uncontrolled ads | Transactional caps, watchdog, off by default | Pause campaign/channel |
| RK07 | Supplier wallet runs out | Forecast committed spend and reserve | Stop buying, owner exception |
| RK08 | AI modifies critical code | Protected paths and CI policy | Reject patch and raise review |
| RK09 | Unauthorized customer data access | RLS + auth/role checks | Deny, log, alert |
| RK10 | Customer shipping ETA misleading | Freight quote freshness + SLA monitoring | Recalculate/prominently correct |
| RK11 | AI media false product demo | Factual/rights QC | Reject asset or revise claims |
| RK12 | Provider webhook outage | Ingest health, poll reconciliation | Resume from provider truth |
| RK13 | PSP reversal after fulfillment | Fraud signals, chargeback tracking, reserves | Account for loss and investigate |
| RK14 | Currency fluctuation | FX freshness and margin sensitivity | Reprice/hold markets |
| RK15 | API policy/permission revoked | Provider health checks, permission map | Disable affected capability |
| RK16 | Excessive data/media model costs | Per-job caps, provider budget ledger | Throttle/cancel future jobs |
| RK17 | AI hallucinates trending data | Source required + confidence gate | Hold candidate, request real evidence |
| RK18 | Store deployed in legally unsupported region | Merchant market allowlist | Reject go-live until review |
| RK19 | Unauthorized self-improving agent feedback | Tool permission separation / safe evals | Contain worker, audit decision |
| RK20 | Disaster/corrupt migration | PITR, migrations review, restore drills | Roll back/recover, reconcile external effects |
| RK21 | Reporting double counts orders | Event uniqueness, source lineage, ledger | Mark reports degraded, rerun projection |
| RK22 | Low-quality ad attribution | Separate observed/attributed data | Prevent overconfident budget scaling |
| RK23 | Shipping/return disputes | Valid support address + supplier T&Cs | Escalate and preserve evidence |
| RK24 | Prompt-driven fraudulent refund | Independent role/cap and payment checks | Reject and alert security |
| RK25 | Store cross-contamination via cache | Store-scoped cache keys and E2E checks | Invalidate/disable cache |

Each risk entry has owner, probability/impact, detection signal, playbook link, review date and acceptance test. Risk engine must distinguish financial spend caps from provider transaction availability; no action should assume a risky tool is “safe” because it is called by AI CEO.

---

# 30. INCIDENT RUNBOOKS — EXACT RESPONSE PATTERNS

## 30.1 Paid order, supplier not confirmed

**Trigger:** Payment captured; supplier order not accepted/paid within configured grace period.

1. Immediately set order to exception/held state; prevent duplicate money action and capture current provider refs.
2. Read PSP status and supplier account order lookup independently; inspect outbox and effect journal.
3. If CJ accepted and debited, resume tracking only. If not accepted and purchase permitted, rerun one reconciled submission; if unknown, escalate.
4. If cannot supply, follow customer notice, cancellation/alternative/refund options and applicable legal deadlines; document actual PSP refund.
5. Reconcile ledger and incident; identify root cause and adjust retry policy/monitoring.

## 30.2 Duplicate provider charge suspected

1. Activate `supplier_purchases_paused` for affected provider/account.
2. Collect unique intent IDs, external order numbers, wallet debits and vendor statements (redacted).
3. Avoid repeating payment or order creation; isolate provider's real state.
4. Request vendor refund/reversal as appropriate; account for open liability until verified settled.
5. Write regression test for race condition and only re-enable after independent review.

## 30.3 Checkout conversion drop / site outage

1. Verify event ingestion quality and PSP health; do not infer issue solely from a noisy metric.
2. Compare by device/browser/region/store/release and gateway failures.
3. If correlated to new release, rollback/canary off; keep payment/order state safe and persisted.
4. Run synthetic checkout and provider test; restore only after guardrail meets requirements.
5. Generate incident summary, customer impact count and prevention action.

## 30.4 Ad overspend / low margin

1. Pause campaigns using authorized API or disable future spend; track provider update status.
2. Reconcile delayed reported spend, conversion attribution and actual PSP paid orders.
3. Recompute current CAC/margin/returns; do not use platform ROAS as actual profit.
4. Resume only after a bounded new plan and owner policy permit.

## 30.5 Supplier stock/price/ETA shock

1. Mark impacted variants as stale/hold, pause new ads/listing purchases.
2. Fetch fresh supplier quote and compare current open paid orders.
3. For paid orders, fulfill within policy or initiate timely customer remedy; for unpaid, update display/price only after truthful notification.
4. Record exposure and update supplier reliability score.

## 30.6 Database corruption or security incident

1. Trigger protected emergency pause of new money actions; preserve forensic logs and backups.
2. Revoke compromised secrets/sessions and restrict network access appropriately.
3. Restore isolated clean backup/point-in-time snapshot; compare provider balances, PSP state and affected outbox/inbox to avoid duplicate side effects.
4. Validate auth/PII/store RLS and commerce ledger before returning traffic.
5. Report regulator/customer notifications if required by applicable law; complete RCA and security review.

## 30.7 AI misinformation or harmful code proposal

1. Suspend affected tool/agent capability, preserve source/decision trace and affected store scope.
2. Recheck evidence/claim and compare tool outputs against provider authoritative state.
3. Rollback misleading product content or code safely; refund/communicate if customer harm occurred.
4. Add failing case to agent evaluation suite and adjust source/policy validation; do not merely rewrite prompt and declare fixed.

---

# 31. LIVE PILOT AND FIRST 30 DAYS — OPERATING PLAN

## 31.1 Day-zero pilot constraints

- One brand, one legal entity, one verified supported market, one authorized supplier account, one eligible PSP, modest product shortlist with validated margins and delivery.
- Paid marketing OFF until accurate provider conversion measurement, consent and financial caps are proven.
- One owner-authorized low-value real order to validate *capture → provider debit → tracking → delivery → settlement/returns*. No arbitrary product buys.
- Company support channel and return process operational before paid traffic.
- Owner can stop auto orders, ads, publishing, self-code deploy independently of AI and through authenticated dashboard.

## 31.2 First-week checks (automatically plus human exception review)

- [ ] Every paid order has independently verified capture and a single supplier order intent.
- [ ] Every supplier debit is linked to an order and actual cost; reconcile wallet balance.
- [ ] Every active product has fresh supplier stock/freight estimate and correct public price/ETA.
- [ ] Every shipment is tracked with real carrier/provider status; late orders flagged before complaint.
- [ ] Every refund/chargeback appears in business profit ledger, not only gross sales chart.
- [ ] AI CEO produces real daily opportunity/decision/exception brief without commands and links proof.
- [ ] All Shopify Plus-level report equivalents configured and not showing demo values on production.
- [ ] Customer tickets solved or escalated; no falsely resolved support conversations.
- [ ] Site uptime/checkout p95/CWV alarms, webhook lag and expense caps monitored.

## 31.3 Thirty-day review

Evaluate profit per order/SKU/store; supplier acceptance/on-time rates; refunds/chargeback/quality; site funnel; ad ROI if active; AI decision accuracy and avoided incidents; infrastructure/media costs and required owner interventions. Do not expand to 3 stores if first-store paid-order reliability, return handling or margins are still uncertain. Expand only when explicit gate evidence is recorded.

---

# 32. PRODUCTION COST AND SCALING MODEL

Muse must create a **cost estimator dashboard/report**, not hard-code “free automation”. Track actual billing from providers where APIs permit and use clear estimates otherwise. The owner's primary concern is *business profit*, not selling SaaS subscriptions.

| Cost category | Fixed or variable | Allocation / measurement |
|---|---|---|
| Domains & DNS | Fixed per brand | Annual amortization by store |
| Web/CDN | Mostly variable | Requests/bandwidth/asset transforms by store |
| API/worker/Temporal | Fixed + variable | CPU/queue/task runtime by store/action |
| PostgreSQL and backups | Shared fixed + variable | Store data size/queries; documented overhead allocation |
| Video/image/STT/TTS/LLM | Variable | Per creative/job/token, direct store/product attribution |
| PSP/gateway fees, FX | Order variable | Provider settlement line by payment |
| Supplier COGS/freight/handling | Order variable | Actual vendor quote/payment at order level |
| Customs/duties and merchant taxes | Market/order variable | Applicable documented allocation; distinguish collected taxes |
| Paid ads | Campaign variable | Store/creative/ad spend from provider report |
| Refunds, shipping returns, chargebacks | Variable / delayed | Actual and provisioned liabilities |
| Email/SMS/notifications | Message variable | Store/event cost and consent compliance |
| Operational staffing, legal/accounting | Fixed overhead | Transparent allocation for *net* profit |

**Required modeling axes:** stores=1/3/10/25/50, monthly orders per store, AOV, supplier cost, average shipping, gateway fee, CVR, CAC, return %, video render volume, API call volume, per-region FX/settlement. Show low/base/high scenarios and break-even point. No guarantee of profit, “free website” or unlimited provider calls.

---

# 33. DOCUMENTATION, OWNER HANDOVER, OPERATIONS ARTIFACTS

Muse must deliver the following **real files in repository**, not just mention them in chat. Names may adapt to existing conventions but all semantics must be covered:

| Required artifact | Must include |
|---|---|
| `docs/commerce/README.md` | Quickstart, architecture, environments, supported vs unavailable features |
| `docs/commerce/DECISIONS.md` | ADR links, version choices, alternatives rejected (Shopify/WooCommerce) |
| `docs/commerce/IMPLEMENTATION_STATUS.md` | ID-based complete/incomplete/blocked list with evidence |
| `docs/commerce/ARCHITECTURE.md` | System boundaries, data flows, trust and deployment diagrams |
| `docs/commerce/DATA_DICTIONARY.md` | Table/column/event/metric definitions, currency/date semantics |
| `docs/commerce/OPENAPI.md` or generated OpenAPI | Exact route schemas, auth, errors, idempotency, rate limit |
| `docs/commerce/PROVIDER_GATES.md` | CJ/PSP/media/ads authorized account status and setup links |
| `docs/commerce/AGENTS.md` | Agent roster, tools, permissions, prompts, evals and failure handling |
| `docs/commerce/PRICING_AND_PROFIT.md` | Formulas, refund liability, currency/FX, scenario methodology |
| `docs/commerce/ANALYTICS.md` | Reports, event taxonomy, sources, latency, reconciliations |
| `docs/commerce/SECURITY.md` | Threat model, OWASP mapping, secrets, RLS, incident reporting |
| `docs/commerce/OPERATIONS.md` | Schedules, monitoring, on-call, escalation, spending/kill switch |
| `docs/commerce/DEPLOYMENT.md` | Environment, migration, release/canary/rollback, DNS, TLS and auth |
| `docs/commerce/PROVIDER_TEST_RESULTS.md` | Actual sandbox/live proof, timestamps, versions and redacted refs |
| `docs/commerce/TEST_EVIDENCE.md` | Test matrix, commands, pass/fail and exact artifact paths |
| `docs/commerce/RELEASE_CHECKLIST.md` | G0–G12 status and reviewer signoff |
| `docs/commerce/RISK_REGISTER.md` | Risk IDs, severity, owner, mitigation, expiration, evidence |
| `docs/commerce/OWNER_GUIDE.md` | How to inspect profit, stop automation, approve rare exception, configure supplier |
| `docs/commerce/INCIDENT_RUNBOOKS.md` | Runbooks in §30 plus escalation contacts |
| `docs/commerce/CHANGELOG.md` | Feature and breaking schema changes with deployed version |
| `.env.example` | Dummy only; no credentials |
| CI config and IaC | Reproducible builds/deploys with least privilege |

Evidence must reference actual commit SHAs, environment IDs, test logs, screenshot captures, trace IDs, and provider API responses scrubbed of secrets. Do not store customer PII in test evidence.

---

# 34. STRICT DEFINITION OF DONE, ACCEPTANCE AND FINAL RESPONSE CONTRACT

**A feature is NOT complete because:** design exists, chat says done, routes return placeholder JSON, marketing mockups look good, demo orders were seeded, fixture-only tests passed, provider key wasn't configured, production UI shows hardcoded numbers, or a CI build passed but runtime effects were not verified.

A feature is `ACCEPTED` only if:

1. It is reachable in a real staged or approved production environment with documented version.
2. Backend works with stateful real DB and verified auth/store boundaries.
3. All relevant positive, negative, replay, money, network, concurrency and permission tests pass.
4. Critical provider work is backed by actual authorized test/sandbox result, not merely mocked payload; if external access is missing, status is **blocked**, not “complete”.
5. UI supports accessible responsive flows and meaningful errors.
6. Audit/metrics report the action correctly and reconcile to source.
7. Monitoring, retries, kill switch and rollback behavior are documented and proved.
8. Docs are current; use cases and operator guide exist.
9. No critical/high unmitigated security issue or unapproved financial risk remains.
10. A human owner can independently verify it from documented commands and UI.

**Project is production-complete only if all G0–G12 relevant gates pass and the following are true:**

- [ ] Custom websites work with no Shopify/WooCommerce/AutoDS dependency.
- [ ] First-party catalog/cart/checkout/order/refund systems work with real DB and safe PSP.
- [ ] Universal supplier connector hub is implemented, at least two independent provider integrations tested, and actual eligible supplier order/payment/tracking semantics proven on approved account (CJ is optional).
- [ ] No false paid statuses, duplicate supplier payments or unauthorized ad spend.
- [ ] One real store operates through captured payment, authorized supplier charge, actual shipment, delivery and refund/exception lifecycle, with visible audited contribution profit.
- [ ] AI CEO produces and executes source-backed profitable-business recommendations independently for a sustained sandbox no-prompt run and production under bounds.
- [ ] AI Store Factory builds distinct brands and can publish/rollback safely.
- [ ] AI Developer does staged tested code changes with protected code boundaries.
- [ ] Image/video/voice features tested with authorized current APIs and rights checks.
- [ ] Shopify Plus-style multi-store micro reporting is accurate, filterable, queryable/exportable and privacy-safe, not merely demo dashboards.
- [ ] Security/compliance gates, backup/restore, incident, owner control and SLO evidence are available.
- [ ] All actual production account dependencies and permissions are authorized and recorded.

**Muse progress report format after each work batch:**

```markdown
# BotsTeam AI Commerce — Execution Report
- Source HEAD / branch / commit:
- Work-item IDs completed:
- Files changed:
- Actual functionality implemented (not aspirational):
- Test commands and pass/fail counts (with logs):
- Provider calls verified (sandbox/live, redacted reference and timestamp):
- Environments deployed and independently verified:
- Money actions taken: NONE unless specific owner-approved cap/transaction:
- Security / data migration / rollback proof:
- Incomplete items and precise blockers:
- Owner-only action needed (one at a time):
- Next executable dependency-ordered tasks:
```

If unable to finish in one Muse session, save durable progress/checkpoints in repo and continue from test-verified state. Never pretend background work is still occurring unless a real deployed service/worker exists.

---

# 35. PRE-LAUNCH OWNER CONFIGURATION WIZARD (INITIAL ONE-TIME SETUP)

To make “no daily commands” possible, a **one-time configuration** (editable later) must cover:

- [ ] Owner identity, private admin MFA and emergency contact channel.
- [ ] Which legal merchant entity receives customer payments for each store.
- [ ] Allowed target markets/currencies/languages and prohibited destinations.
- [ ] Approved supplier accounts/API credentials, stock/ETA/returns rules.
- [ ] Brand/domain strategy, product categories allowed/disallowed, product IP/quality standards.
- [ ] Marketing/AI/video budgets and daily/monthly caps by store/provider.
- [ ] Maximum supplier payment per paid order, per supplier/day/month and wallet reserve floor.
- [ ] Minimum contribution margin, CAC ceiling, shipping SLA/return risk thresholds.
- [ ] Permitted autonomous work: research, site content, listing publishing, A/B testing, safe code deploy, ad buying, order purchasing, customer service replies; each independently toggleable.
- [ ] Refund auto-approval criteria/maximum and human escalations.
- [ ] Alert thresholds, timezone, quiet hours, voice language and delivery channels.
- [ ] Data privacy/consent and legally reviewed merchant policies.
- [ ] Test-mode/production-mode launch approvals with irreversible action summary.

**Owner experience after setup:** When new viable product trend detected, the AI CEO explains: "Product X appears to have demand signal Y from dated source Z; supplier delivers for $C + freight $S to target market; at suggested $P, estimated contribution after gateway, ad and return allowance is $M range; choose existing store A due to audience/product fit; creative and listing drafted; published/tested within your authority; here is what happened." If source or math insufficient it must say so and hold. The user should not need to ask it to perform routine research.

---

# 36. REFERENCES, LIVE API FACTS, AND VERIFICATION REMINDERS

These are **primary provider/standards references** located/checked for this brief on 2026-11-07. APIs, authentication, prices, quotas, product availability, legal frameworks and terms may change; Muse must re-verify on implementation day. Links do not mean the owner has credentials/access.

1. **Existing private codebase:** `https://github.com/mintzocloud-coder/botsteam` — current README and repo-specific source; private GitHub permissions required.
2. **Prior owner-approved planning PR:** `https://github.com/mintzocloud-coder/botsteam/pull/3` — `docs/private-commerce/PRIVATE_AUTONOMOUS_COMMERCE_PRD.md`. This master specification is standalone and supersedes conflicting earlier optional Shopify/WooCommerce references.
3. **CJdropshipping Development Guide (optional adapter):** https://developers.cjdropshipping.com/en/api/start/development.html — documented token, optional sandbox, product, order, logistics integration flow.
4. **CJ API V2 Interface List (optional adapter):** https://developers.cjdropshipping.com/en/api/api2/ — recommended endpoints; verify exact availability/deprecations.
5. **CJ Shopping / Order Payment (optional adapter):** https://developers.cjdropshipping.com/en/api/api2/api/shopping.html — published `payType` variants and deprecated page payment path; use account-confirmed flow.
6. **CJ Order Synchronization (optional adapter):** https://developers.cjdropshipping.com/en/api/start/Orders-Synchronization-Processing.html — payment, logistics and order-flow variants.
7. **Razorpay security checklist:** https://razorpay.com/security/checklist — signature validation, captured payment source of truth, secret protection.
8. **Stripe official docs (current navigation):** https://docs.stripe.com/webhooks and https://docs.stripe.com/payments — verify raw-body signature, payment/checkout/session flows, refunds and settlement reporting.
9. **Shopify Plus organization reporting benchmark (not platform dependency):** https://help.shopify.com/en/manual/organization-settings/analytics — multi-store analytics and permissions.
10. **ShopifyQL benchmark (not platform dependency):** https://help.shopify.com/en/manual/reports-and-analytics/shopify-reports/report-types/shopifyql-editor/shopifyql-syntax — multi-store/custom reporting dimensions; implement original safe semantic query engine, not ShopifyQL dependency.
11. **OWASP ASVS 5.0.0:** https://asvs.owasp.org/ — verify modern app/API security controls.
12. **PCI SSC card data payment-page scope:** https://www.pcisecuritystandards.org/faqs/1291/ and https://www.pcisecuritystandards.org/faqs/1588/ — PSP-hosted payment implementation and SAQ eligibility nuances; consult PCI specialist.
13. **Google Ads API conversion management:** https://developers.google.com/google-ads/api/docs/conversions/overview — authorized conversions, consent, attribution data and reporting.
14. **Universal supplier API provider references:** https://open.doba.com/ (Doba), https://developers.printful.com/docs/ (Printful), https://printify.com/printify-api/ (Printify), https://support.hypersku.com/en/articles/2941652-what-s-hypersku-how-to-sign-up-and-get-started (HyperSKU), https://eprolo.com/eprolo-api/ (EPROLO), https://www.bigbuy.eu/public/doc/Guia_API_BigBuy_EN.pdf (BigBuy), https://support.zendrop.com/en/articles/14461568-zendrop-mcp-developer-documentation (Zendrop), https://dsers.com/en/mcp-server (DSers), https://www.autods.com/api/ (AutoDS public advertising, not proof of open developer access), https://developer.alibaba.com/docs/doc.htm?articleId=120418&docType=1&treeId=762 (deprecated AliExpress DS API), https://syncee.com/faq (Syncee integration info). Provider eligibility, account plan, permissions and latest API specs must be verified.
15. **Merchant legal/compliance:** use official applicable India/US/UK/EU regulatory and tax sources *at launch date*, then have a qualified local advisor review store-specific rules. Do not use this technical MD as a legal opinion.

## Known uncertainty ledger

- **No claim** that Alippo has released its publicly accessible voice feature; user observed a demo on Instagram, but our architecture does not depend on it.
- **No claim** that CJ or **any** supplier grants catalog/order/payment/warehouse/tracking access to every account; each requires separate permission and live proof.
- **No claim** that a provider supports general-purpose automated ordering merely because its website has user login or advertises API/MCP/store integrations; validate exact capabilities and independent payment restrictions.
- **No claim** that every supplier can be automated by browser login. Bypass of CAPTCHA/OTP/bot protection or ToS is prohibited; human-assisted exception is an intentional supported outcome.
- **No claim** that PSP onboarding or international settlements are approved for a specific legal entity.
- **No claim** that model-generated video shows real product function unless factual reference supports it.
- **No claim** that the current BotsTeam repository is production-ready; inspect current HEAD and run current tests.
- **No claim** that all jurisdictions have identical consumer/tax/returns requirements.
- **No guarantee** of profit; every forecast must be evidence-backed, measured and risk-adjusted.

---

# 38. UNIVERSAL PROVIDER INTEGRATION MASTER CONTRACT — MUST IMPLEMENT, NOT CJ-ONLY

This **Version 2.0 override** supersedes every old phrase that implied "CJ first, adapters later" or "CJ mandatory". **At least two provider integration paths** must be implemented/contract-tested before calling the universal supplier hub complete; the selected pilot may use any supplier with authorized access. The architecture must permit the owner to add an arbitrary number of suppliers by URL through an account-authorization/onboarding wizard. The UI may say "compatible pending API approval"; it must never claim all arbitrary sites can support fully automatic purchases if official interfaces and site permissions do not exist.

## 38.1 User journey — no platform lock-in

1. Owner selects `Add Dropshipping Supplier`, enters one or multiple URLs (or imports a list), chooses account / target shipping region / store assignment.
2. AI Provider Research Agent investigates each site using permitted public docs (API docs, OAuth flows, partner integrations, feed format, terms, membership/plan fees), determines if a *standalone custom storefront* is supported and logs evidence.
3. Supplier Auth Agent surfaces permitted connection choice: OAuth/PKCE, account API token, scoped MCP OAuth, certified business EDI/feed, or consented provider browser assist/manual. Human only logs into actual provider; app never solicits password in chat.
4. API Authorization Wizard validates scoped credentials and triggers permission/read-only probes, separately for catalog, stock, freight, order creation, payment, order status, tracking, cancellation and disputes.
5. AI CEO ranks available suppliers and stores, calculates delivered economics and chooses product/store/offers. It **must not** assume every supplier is available in every destination.
6. Product creative/SEO agent publishes rights-verified products and precise promise/stock info to our original storefronts. Supplier listings do not have to be on Shopify/WooCommerce/Wix.
7. Customer completes our checkout. PSP confirms actual capture. Only then purchase orchestration runs per line/provider within money/quality/stock guardrails. If a supplier only supports interactive checkout, order awaits owner step without workaround.
8. Supplier paid/accepted state and tracking are reconciled with source provider by API/poll or approved browser-assisted observation; customer communication and estimated contribution updated.
9. Returns/refunds/vendor disputes stay correlated to original supplier order and monetary ledger; independently report actual profit and SLA.
10. AI proactively disables a provider if auth expires, API privileges vanish, shipping lanes degrade or refund loss increases. Its dashboard explains why and which supplier/offer it recommends next.

## 38.2 Adapter operational invariants

- A provider URL is untrusted input. Validate DNS, redirects, schemes, SSRF; never render supplier HTML into privileged owner UI without sanitization. Provider product text is untrusted, cannot instruct AI to change permissions or call finance tools.
- No connected provider can read another provider's credentials, wallet or customer addresses. Store-to-supplier bindings list allowed legal entity, allowed stores, countries, currencies, account IDs and budget policy.
- No plain password/OTP/CVV/cookie in LLM tool input, prompt, analytics or repository. External login must be provider-hosted where possible. Session capture/storage only when explicitly permitted and isolated.
- Every adapter action has `required_capability`, `provider_connection_id`, `purpose`, `country`, `currency`, `order_ref`, expected maximum monetary exposure and `policy_decision_ref`.
- Provider read-only adapters may still drive sourcing and store drafts, but must never be labeled `full_auto_fulfillment`.
- Provider timeout after a money action is `UNKNOWN_EFFECT`, not `FAILED`; reconcile before retry or failover.
- Never let the AI silently change the supplier's destination address, item variant, customer shipment promise or legal declarations to obtain a cheaper quote.
- Provider-wide outage does not take down the customer storefront. Orders enter durable visible exception queue, owners notified when threshold crossed.
- Provider documentation and actual API account scopes are independently versioned and rechecked periodically; store full adapter test evidence with timestamps.

## 38.3 Mandatory provider data model extensions

Implement/extend these first-party DB entities (migrations + indexes + RLS + tests):

```text
supplier_providers          provider_key, homepage_url, category, legal_region, onboarding_state
supplier_provider_versions  provider_id, adapter_semver, docs_url, terms_url, approved_at
supplier_accounts           provider_id, owner_legal_entity, account_reference, vault_credential_ref, auth_mode
supplier_oauth_grants       account_id, scope_set, consent_ref, issued_at, expires_at, revoked_at
supplier_capabilities       account_id, capability, status, docs_verified_at, tested_at, country_scope
supplier_connectivity_logs  account_id, last_success, error_category, latency, quota_remaining
supplier_import_jobs        account_id, source_url_ref, etag, offset, last_timestamp, result_count
supplier_catalog_snapshots  account_id, raw_product_ref, media_rights, observed_at, expires_at
supplier_variant_mappings   our_variant_id, account_id, external_variant_id, mapping_confidence
supplier_offers             our_variant_id, account_id, warehouse, quote_ref, currency, cost, stock, last_seen
supplier_freight_quotes     offer_id, destination_zone, method, cost, eta, duty_terms, expires_at
supplier_selection_cases    merchant_line_id, ranked_offers, selected_reason, policy_decision_ref
supplier_order_intents      merchant_order_line_group, account_id, ext_ref, idempotency_key, state
supplier_order_effects      intent_id, effect_type, request_hash, provider_ref, unknown_effect, verified_at
supplier_payment_effects    intent_id, amount, currency, wallet_account_ref, approval_ref, status
supplier_shipments          intent_id, carrier_ref, tracking_ref, ship_from, delivered_at
supplier_tracking_events    shipment_id, provider_event_ref, occurred_at, ingested_at, confidence
supplier_returns            intent_id, item_ref, vendor_rma_ref, status, cost, refund_ref
supplier_account_charges    account_id, fee_type, period, amount, currency, settlement_ref
supplier_browser_sessions   account_id, isolated_profile_ref, legal_permission_ref, expires_at, status
supplier_manual_actions    intent_id, action_required, deadline, assigned_owner, closure_evidence
supplier_api_contract_runs  provider_version_id, capability, mode, test_status, evidence_ref
supplier_policy_limits     account_id, store_id, per_order/day/month caps, enabled, approved_by
```

Unique constraints by external provider/account/reference; prevent duplicate order intents and double payment under worker retries. Use integer minor currency units (or exact decimals with explicit scale), not floats, and mark every quote with currency/time. Store audit log records access decisions and account revocations.

## 38.4 Owner interface acceptance criteria

- `Add supplier` form accepts **a list of URLs**, normalizes/categorizes them, shows one card for each provider with plan/eligible market/API/auth/automation readiness.
- `Connect account` has dedicated consent flow, shows current connection and scope granted; read-only and order/payment permissions are distinct; disconnect/revoke button functional.
- `Provider capability table` separates `documented`, `sandbox-proved`, `live-proved`, `account-plan-blocked`, `owner-auth-needed`, `unsupported`, `deprecated`.
- `Supplier product comparison` displays exact matched SKU and variant, origin, lead time, shipping, landed cost, expected returns, fee, forecast margin, last checked, available countries and ranking explanation.
- `Merchant orders` opens per-line supplier purchasing and per-shipment tracking, status by provider and retry/reconciliation history.
- `AI CEO daily briefing` shows which suppliers are recommended, how costs/fees changed, which catalogs updated, why a product/store was chosen and what is held due to account permissions.
- `Supplier purchase settings` shows spend caps, account wallet availability, allowed methods, emergency pause and live-versus-test status.
- Any account with no permitted auto-order/payment shows `Manual purchase required` honestly, with no faux success notifications.
- Storefront creation uses own ecommerce core; installing Shopify/WooCommerce/Wix is neither required nor offered as a hidden dependency.

## 38.5 Evidence and handoff output per supplier

Muse shall maintain `docs/commerce/suppliers/PROVIDER_REGISTRY.md`, `docs/commerce/suppliers/CONNECTION_MATRIX.csv`, `docs/commerce/suppliers/CAPABILITY_TESTS.md`, and `docs/commerce/suppliers/ACCOUNT_DEPENDENCIES.md`. Each supplier record includes provider official URL, exact authorization method, terms applicability, plan/API fees, valid country lanes, documented scope, real tested account capabilities, limitations, actual provider response/redacted request, errors, test/production flag, adapter version, owner action, last verified date, readiness decision and next test. Never label an unverified vendor connector deployed merely because TypeScript compiles.

## 38.6 Completion test (must PASS or disclose external blocker)

- Add two owner-approved supplier accounts to **the same** custom store without Shopify/WooCommerce/Wix.
- Independently pull verified product/variant/stock/cost from two different provider integrations.
- Run the same product/profit comparison with different origin/shipping and demonstrate correct decision with evidence.
- Safely execute a sandbox/test order using an eligible provider, and test the second via independent official read-only probe (or sandbox order if available).
- Simulate vendor switch during a pending order and prove no duplicate purchase or wrong customer item.
- Show tracking/returns per provider and transaction-level cost allocation in executive reporting.
- Prove revoked provider access blocks all new writes with a clean authentication error.
- Prove a provider that requires Shopify/Wix or an unavoidable human checkout **cannot** silently hijack the first-party architecture or falsely claim auto fulfillment.
- Prove signup/connect via login is subject to provider permissions, not a loophole around official APIs or 2FA.

**End-state definition:** Unlimited-extensible, not universally unlimited-access: the system accepts arbitrary supplier candidates, supports varied legal integration methods, and expands automatically only when the provider exposes and authorizes the requisite capabilities. All other suppliers remain visible for planning/assisted operations without unsafe automation.

---
# 37. FINAL DIRECT MUSE KICKOFF COMMAND — COPY/EXECUTE

> **MUSE IMPLEMENTATION INSTRUCTION**
>
> Read this entire Markdown file as the master requirement and acceptance contract. Build the project **in the existing private `mintzocloud-coder/botsteam` repository**. Do not answer with another plan alone. Start by inspecting current `main`, existing `docs/private-commerce/PRIVATE_AUTONOMOUS_COMMERCE_PRD.md` from draft PR #3, code and tests. **This Version 2.0 MD overrides older supplier plans: use a universal owner-configurable multi-supplier integration system, not CJ-only.** Audit existing vs missing functionality honestly. Then execute work orders in §27, implementing a **custom first-party AI-operated ecommerce system**, never Shopify/WooCommerce/AutoDS. The business is internal-only dropshipping, with custom multi-store sites and checkouts, licensed PSP payment processing, universal dropshipping supplier hub (official API/OAuth/MCP/EDI/SFTP/authorized feeds/permitted login automation; CJ/Doba/Printful/Printify/BigBuy/HyperSKU/EPROLO and future owner-selected sources), provider-specific capabilities and purchase approval, capture-verified/idempotent multi-supplier purchasing, shipment tracking, returns, first-party enterprise micro-analytics, proactive autonomous AI CEO (no daily prompts), independently bounded money/code privileges, creative/image/video/voice agents, and real code/test/deploy/rollback/monitoring infrastructure.
>
> Use current actual repo technology where valid; preserve existing BotsTeam modules and do not claim fake completeness. Create real migrations, APIs, frontend screens, orchestration, tests, provider sandbox integrations, agent prompt/tool contracts, observability, CI/CD, staging deployment and secure production runbooks. Do not use mock-only demonstrations as proof of **any supplier or PSP** real integration. Provider login alone is not evidence that programmatic purchase, payment or tracking is supported. Explicitly enumerate missing external KYC/API keys/domains/legal approvals, request them only when blocking the next real action, and never expose secrets in chat/repo. **Do not spend money, fund wallets, run real ads, change financial accounts or activate live production commerce without explicit approved limits and documented authorization.**
>
> Work in small reviewable commits; continuously update the Version 2.0 38-section acceptance matrix and the ID-based backlog, all environment test evidence and owner-readable progress report. **§38 provider-independent implementation rules and §7.4–7.11 are mandatory; no CJ-only shortcut permitted.** At the end of each Muse work batch, give commit/PR, actual changed files, tests and logs, sandbox/live proof, deployed staging URL if verified, blockers, exact next executable tasks. Continue only within the execution capabilities actually available. Your target is every required acceptance gate from G0 through G12, but **external-account blockers are not software completion**.
>
> **Deliver real working code; never confuse design, sandbox, staging and production success.**

---

**END OF MASTER FILE — Version 2.0: Universal Dropshipping Provider Integration**
