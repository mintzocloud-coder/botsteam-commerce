# Implementation Status — Commerce V2

**Updated:** 2026-11-07 (P0 start). **Repo:** `mintzocloud-coder/botsteam-commerce` (private, created 2026-11-07, separate from `mintzocloud-coder/botsteam` on owner order).

## Repo truth (verified 2026-11-07 via GitHub API)
- Reference base `mintzocloud-coder/botsteam` (private): main HEAD `a83f03773ea5`; 519 tree entries; root `botsteam-2`, Node >=24, npm workspaces, drizzle-orm 0.45.4, zod 4.6.7. README: "Cloud, non-production implementation of the approved 96-module specification. In progress, not engineering-complete."
- Checkpoint `checkpoints/engineering.json` (2026-10-18): `PHASE_A_CODING_IN_PROGRESS`; 96 modules / 60 E2E / 114 UX / DEP-01–DEP-10; `full_modules_completed_verified: []`; `full_product_complete: false`.
- Draft PR #3 OPEN on the BotsTeam repo: "BotsTeam Autonomous Commerce V2 — Proactive AI Owner + Universal Dropshipping Supplier Hub" (branch `feature/private-autonomous-commerce-prd-20261107`, HEAD `ae183499be39`). PRD (42,939 bytes) + `UNIVERSAL_SUPPLIER_INTEGRATION_V2.md` (6,628 bytes) live on that branch only, NOT on main. Both copied into this repo under `docs/private-commerce/` for reference.
- **Name collision found:** the BotsTeam repo's `packages/commerce/` is legacy Telegram/listing tooling (albums, telegram-fetch, publication queue, quarantine) — NOT the new commerce OS. Do not copy it wholesale. The new OS needs its own package/service home (decide in P0-04 ADRs).

## Gates G0–G12
| Gate | State | Evidence |
|---|---|---|
| G0 Baseline | IN_PROGRESS | This file + repo truth above; baseline build/test still to run |
| G1 Data/Security | UNSTARTED | — |
| G2 Custom Store | UNSTARTED | — |
| G3 PSP | BLOCKED_BY_EXTERNAL_ACCOUNT | No PSP account connected |
| G4 Universal Suppliers | UNSTARTED | — |
| G5 Multi-Supplier Fulfillment | UNSTARTED | — |
| G6 AI CEO | UNSTARTED | — |
| G7 Enterprise Reports | UNSTARTED | — |
| G8 Creative/Voice | UNSTARTED | — |
| G9 Security/Ops | UNSTARTED | — |
| G10 Production Readiness | UNSTARTED | — |
| G11 Live Pilot | BLOCKED_BY_EXTERNAL_ACCOUNT | Needs owner-authorized live order; no supplier/PSP connected |
| G12 Scale | UNSTARTED | — |

## What is actually built here (2026-11-07)
- Repo + scaffold only: README, package.json (Node >=24, drizzle/zod), `.env.example`, CI (`ci.yml`: npm ci → check → test), scaffold check script + 2 scaffold tests, this docs set, master plan + PRD copies.
- **No commerce code, no supplier adapter, no PSP integration, no storefront exists yet.** Any claim otherwise is false.

## Dated notes
- 2026-11-07: repo created separately per owner order; P0-01 repo truth recorded. P0-02 baseline build/test next.
- 2026-11-07 ~09:35 IST: P0-02 TESTED (scaffold + CI green run 42335276633). P0-03 TESTED — `REUSE_MATRIX.md`: 96 modules → REUSE 28 / ADAPT 46 / EXCLUDED 22; code inventory from reference main `a83f0377` (447 blobs). Key findings: the register is spec-only (every row "Not started / Not tested"); 22 modules excluded (8 SaaS billing + 14 others); nothing importable as-is — even REUSE items need file-level verification; `packages/policy` (3 files), `packages/contracts` (3), `packages/control` (4), `packages/observability` (4), `packages/ui` (1) are thin fixture-level code; real foundation code exists in `packages/identity` (12), `packages/data` (6), `services/workers` (42), `apps/web` (91). P0-06 TESTED (`CONTRIBUTING.md`). Remaining P0: P0-04 (dependency graph + commerce package home), P0-07/08 (Postgres + Temporal fixtures, seed/reset), P0-09 (typed config validation), P0-10 (threat model).
- 2026-11-07 ~09:50 IST: P0-04 TESTED (ADR-006 + `DEPENDENCY_GRAPH.md`). P0-09 TESTED — first real code: `packages/config` (Zod env schema, 4 fail-closed cross-field money rules, 10 tests). P0-10 TESTED (`THREAT_MODEL.md` v1: 18 threats T01–T18 mapped to RK01–RK25 + version log). Remaining P0: P0-07/08 only — need Postgres + Temporal dev-server decision (no local Temporal provisioned yet); P0-08 depends on P0-07.
- 2026-11-07 ~09:45 IST: P0-07 Postgres half TESTED — local PG 16.15 started, disposable `commerce_test` DB, `packages/db` (Pool + health check + transactions), CI `postgres:16` service added. Temporal half OPEN (no `temporal` CLI, Docker daemon not running, no workflow code yet — dev-server smoke test lands with the first workflow in P1; see `DEV_SETUP.md`). P0-08 TESTED — fixture framework (`fixtures.mjs`: deterministic fixed-ID rows, idempotent seed, TRUNCATE reset, counts returned; 2 fixture tests green on real PG). P0 now has ONE open half: P0-07 Temporal.
- 2026-11-07 ~10:00 IST: P1-01 TESTED — `packages/commerce-core`: 6 tables (organizations, brands, stores, domains, merchants, organization_members) + RLS ENABLED + FORCED with `org_isolation` policy per table + one-primary-domain partial unique index + Zod insert schemas. 7 tests green on real PG (drift check, RLS forced, policies, Drizzle round-trip, constraints, RLS isolation orgA/orgB/unset, Zod rejections). P1 has begun; next is P1-02 (product/variant/supplier mapping schema).
- 2026-11-07 ~10:15 IST: P1-02 TESTED — `packages/commerce-core` +8 tables (suppliers, supplier_products, products, product_variants, product_options, product_option_values, variant_option_values, supplier_offers) + RLS FORCED + one-primary-offer partial unique index + integer-minor money (float price = validation error) + adapter enum (CJ/Doba/Printful/Printify/BigBuy/HyperSKU/EPROLO/Zendrop/custom_url; Shopify is NOT an adapter). 7 tests green on real PG; shared `src/db-setup.mjs` helper; test files run serially (`--test-concurrency=1`) because every file resets the same disposable DB. Root suite: **34 pass / 0 fail / 0 skipped**. Deferred explicitly: categories, inventory_snapshots, landed_costs. Next: P1-03 (cart/checkout/price quote schema).
- 2026-11-07 ~10:15 IST (infra): the VM was REPLACED mid-round — PostgreSQL was gone entirely (not just stopped). Reinstalled `postgresql-16` via apt; the Azure/Cogent mirrors hung (apt-get update stuck 7 min at 0% CPU, empty lists) — switched `/etc/apt/sources.list.d/ubuntu.sources` to `archive.ubuntu.com` and update finished in 32s. Recreated `commerce_test` DB + `commerce_app` role. See `DEV_SETUP.md` for the recovery recipe.
- 2026-11-07 ~10:30 IST: P1-03 TESTED — `packages/commerce-core` +5 tables (carts, cart_items, price_quotes, checkout_sessions, checkout_lines) + RLS FORCED. Money rules in the DB, not just the app: quotes are IMMUTABLE (trigger raises on UPDATE/DELETE — a new price means a new quote row); line totals are GENERATED columns (unit × qty); checkout totals are maintained by a trigger from the lines (app never writes them; payment recomputes from lines in P1-04); session tokens stored as SHA-256 hashes only; customer_ref stays opaque until the Customer entity (P1-07). 8 tests green on real PG. Root suite: **41 pass / 0 fail / 0 skipped**. Next: P1-04 (order/payment/supplier/refund state axes + events).
- 2026-11-07 ~10:45 IST: P1-04 TESTED — `packages/commerce-core` +9 tables (state_transitions + merchant_orders/lines, payment_intents/events, supplier_purchases, fulfillments, tracking_events, return_requests, refunds) + RLS FORCED on the 9 tenant tables. State machines are TABLE-DRIVEN (`state_transitions`, 56 seeded rows; from_status NULL = initial status; no RLS — global config, SELECT-only). Money fences in the DB: payment intent amount/currency must equal the order total (full payment only); cumulative refunds can never exceed the order total; order lines immutable; payment + tracking events append-only; one active payment intent per order. 10 tests green on real PG incl. a full lifecycle walk (placed → paid → processing → fulfilled → delivered → partially_refunded). Root suite: **51 pass / 0 fail / 0 skipped**. Next: P1-05 (audit/inbox/outbox/event journal).
- 2026-11-07 ~11:00 IST: P1-05 TESTED — `packages/commerce-core` +3 tables (audit_events, inbox_messages, outbox_messages) + RLS FORCED. Audit is append-only; inbox idempotency via UNIQUE (org, provider, message_id); outbox via UNIQUE (org, idempotency_key) + `claim_outbox_messages()` relay claim (FOR UPDATE SKIP LOCKED, only due pending rows, attempts counted; failed rows need an explicit reset to pending before re-claim). Inbox/outbox reuse the table-driven machine (+14 rows → 70 total). 10 tests green on real PG. Root suite: **61 pass / 0 fail / 0 skipped**. Next: P1-06 (balanced money ledger + FX).
- 2026-11-07 ~11:15 IST: P1-06 TESTED — `packages/commerce-core` +4 tables (fx_rates, ledger_journals, ledger_accounts, ledger_entries) + RLS FORCED on the 3 tenant tables. Double-entry in the DB: balance enforced PER CURRENCY per journal by a DEFERRABLE constraint trigger at COMMIT; ledger amounts are BIGINT minor units; entry currency must equal its account currency; FX pinned at entry time (fx_rate + base_amount_minor = ROUND(amount × rate); reporting-currency entries carry no FX fields); entries append-only (corrections are reversing journals). `get_fx_rate()` returns the latest currently-valid pinned rate. 10 tests green on real PG. Root suite: **71 pass / 0 fail / 0 skipped**. Next: P1-07 (owner roles + customer session boundaries).
- 2026-11-07 ~11:35 IST: P1-07 TESTED — `packages/commerce-core` +6 tables (customers, customer_addresses, customer_sessions, owner_roles, role_permissions, role_assignments) + RLS (forced on 5; sessions enabled-but-not-forced by design — see below). `has_permission()` (owners can do everything; others only what their roles grant) and `resolve_customer_session()` (SECURITY DEFINER; the token hash is the credential that discovers the org). The customer link is now REAL: carts/orders carry customer_id UUID FKs (ON DELETE SET NULL — deleting a customer anonymizes history instead of deleting it). 11 tests green on real PG. Root suite: **82 pass / 0 fail / 0 skipped**. Next: P1-08 (deterministic policy engine).
- 2026-11-07 ~11:50 IST: P1-08 TESTED — `packages/commerce-core` +2 tables (policies, policy_decisions) + RLS FORCED. `evaluate_policy()` — first matching policy wins by priority (total order: priority, created_at, id); no match = deny (fail-closed); every evaluation is written to policy_decisions (append-only) by the function. Condition language: and/or/not + leaf {field, op, value} (= != < <= > >= in not_in) over 6 known context fields; unknown fields/ops/wrong types never match (false, never a raise). A caller evaluating another org without switching app.org_id RAISES (caller bug — never a silent deny or a decision logged under the wrong org). JS entry point `evaluatePolicy()` in `src/policy.mjs`. 13 tests green on real PG. Root suite: **95 pass / 0 fail / 0 skipped**. Next: P1-09 (budget reservation + kill switches).
- 2026-11-07 ~12:05 IST: P1-09 TESTED — `packages/commerce-core` +3 tables (budgets, budget_reservations, kill_switches) + RLS FORCED. Money is held BEFORE it is spent: reserve_budget() locks part of a budget for one reference (row-locked, checks available + kill switch + active budget); held → consumed (spent) or released/expired (free again) via the table-driven machine (+3 rows → 73 transitions total). Kill switches are the emergency brake, independent of the AI: while engaged, reserve raises AND evaluate_policy returns deny ('kill switch active: <scope>') — the brake beats any allow policy; releasing needs a named member. 9 tests green on real PG. Root suite: **104 pass / 0 fail / 0 skipped**. Next: P1-10 (provider vault refs + error mapping).
- 2026-11-07 ~12:20 IST: P1-10 TESTED — `packages/commerce-core` +2 tables (provider_credentials, provider_error_map). Secrets NEVER live in the DB: credential rows hold only a vault:// reference (CHECK refuses anything else) plus metadata; supplier credentials must name their supplier, non-supplier credentials must not. Revoke/expire via the table-driven machine (+2 rows → 75 transitions total); revoking needs a named member. Error mapping: every provider code → retryable/rejected/uncertain_write/blocked; unmapped → blocked (fail-closed); 14 starter rows seeded (UNVERIFIED against live provider docs — check each at integration time in P2). The error map is global (no RLS) and the app role has SELECT only. 9 tests green on real PG. Root suite: **113 pass / 0 fail / 0 skipped**. Next: P1-11 (first-party API/OpenAPI/Zod SDK).
- 2026-11-07 ~12:40 IST: P1-11 TESTED — `apps/api` (new workspace package) + `owner_sessions` table (migration 0011). 12 routes, no framework: health (with DB ping), products, carts + items + checkout, orders, customers/me, policy evaluate, budget reserve, kill-switch engage/release. Auth is Bearer owner/customer session tokens (raw tokens never stored — SHA-256 hashes only); every handler runs in one transaction with app.org_id set, so RLS confines every read/write. Prices always come from the variant in the DB — the client can never supply a price. OpenAPI 3.1 document + Zod wire schemas (router validates, SDK parses) + a contract test pinning router <-> OpenAPI agreement. Boundary: the anonymous cart token is NOT accepted by the API in v1 (carts are managed under a customer/owner session); cart-token auth arrives with the storefront (P2). Also fixed in 0011: the session-org triggers (P1-07 check_session_org + new check_owner_session_org) now set-and-restore app.org_id from the row itself, so org-less admin UPDATEs no longer fail a false mismatch (SECURITY DEFINER would not have fixed it — RLS still applies to the function owner). 9 API tests green on real HTTP + real PG. Root suite: **122 pass / 0 fail / 0 skipped**. Next: P1-12 (observability/trace IDs).
- 2026-11-07 ~13:00 IST: P1-12 TESTED — observability (migration 0012 + `packages/commerce-core/src/trace.mjs`). One trace ID threads a request through everything it touched: the API accepts a client-supplied X-Trace-Id (or mints one), echoes it on every response, carries it as transaction-local app.trace_id, records one span per authenticated request in `trace_events` (append-only, duration generated from the timestamps), and stamps it on the audit rows the request wrote (reserve/engage/release). Spans are recorded ONLY for authenticated requests (org known); anonymous requests still get a trace ID in the header but no DB span, keeping the span table strictly tenant-scoped. 9 tests green (6 core + 3 API) on real PG + real HTTP. Root suite: **131 pass / 0 fail / 0 skipped**. **P1 COMPLETE — all 12 items TESTED.** Next: P2.
- 2026-11-07 ~13:15 IST: P2-01 TESTED — multi-domain routing (migration 0013 + `apps/storefront`). The hostname IS what discovers the store: `resolve_store_by_domain()` returns the store + org (exact verified match wins, else a single-level wildcard; unverified domains never route; no www magic; unknown hosts get 404, never a default store). Two structural choices, both the P1-07 sessions pattern: `domains` is RLS-enabled but NO LONGER FORCED (the SECURITY DEFINER resolver reads it before any org context exists — verified `ALTER TABLE ... NO FORCE ROW LEVEL SECURITY` works on PG 16), and `org_id` is denormalized onto domains and pinned by a trigger (the resolver reads domains ONLY, never the FORCED stores table). The storefront server is a routing stub for now (JSON naming the resolved store; HTML rendering lands in P2-03). 7 tests green on real PG + real HTTP. Root suite: **138 pass / 0 fail / 0 skipped**. Next: P2-02 (theme tokens + page/block schema).
- 2026-11-07 ~13:30 IST: P2-02 TESTED — theme tokens + page/block schema (migration 0014 + `apps/storefront/src/theme.mjs`). The look and structure are DATA, not code: themes (tokens — 6 hex colors, 2 fonts, spacing — at most one active per store, zero active renders with built-in defaults), pages (lowercase kebab slugs, unique per store, table-driven status machine: draft→published→draft/archived, draft→archived; 5 rows → 80 state transitions total), page_blocks (hero/product_grid/text/image/spacer, one block per position, settings fenced by a Zod discriminated union). 9 tests green (8 core + 1 storefront) on real PG. Root suite: **147 pass / 0 fail / 0 skipped**. Next: P2-03 (home/category/search/PDP rendering).
- 2026-11-07 ~13:45 IST: P2-03 TESTED — home/category/search/PDP rendering (`apps/storefront/src/catalog.mjs` + `src/render.mjs` + a real dispatcher in `src/server.mjs`). The storefront is HTML now: `/` renders the published home page's blocks (or a default storefront), `/p/:slug` a published page, `/products/:slug` a product detail page, `/search?q=` a name/slug search. Only active products and published pages are ever visible; draft products/pages are 404s. Every database/request value goes through escapeHtml — a product named `<script>alert(1)</script>` renders as text, never markup. Prices format from integer minor units (₹19.99 for 1999 paise). Category pages wait on the categories table (deferred from P1-02) — tracked for a later item; search pagination is P2-04's job. 5 tests green on real PG + real HTTP. Root suite: **152 pass / 0 fail / 0 skipped**. Next: P2-04 (navigation/filters/search/pagination).
- 2026-11-07 ~14:00 IST: P2-04 TESTED — navigation/filters/search/pagination (`listProducts` in catalog.mjs + the listing renderer + `/shop`). The header nav is built from the store's own published pages (Home + Shop + each page; drafts never appear). `/shop` and `/search` share one listing: a filter form (search text, min/max price in paise, sort — newest / price low→high / high→low / name A–Z), 12 products per page, and prev/next links that keep the query, filters and sort. Out-of-range pages clamp to the last page instead of erroring; bad sort/price/page values fall back to defaults instead of 500s. A search with no query says so honestly instead of dumping the catalog. 6 tests green on real PG + real HTTP. Root suite: **158 pass / 0 fail / 0 skipped**. Next: P2-05 (cart UI/API).
- 2026-11-07 ~14:15 IST: P2-05 TESTED — cart UI/API (`apps/storefront/src/cart.mjs` + the cart page + PDP add form). The guest cart is keyed by a cookie: the raw token lives in the cookie, only its SHA-256 hash is stored; a token from one store never opens another store's cart. The PDP carries an add-to-cart form (variant select + quantity); adding the same variant twice merges the quantities. The cart page shows lines, lets the guest change quantities and remove lines, and totals from the database price — never from the request. "Proceed to checkout" creates the checkout session (quotes + lines, total by the trigger) and redirects to `/checkout/:id`; a second initiation returns the same checkout. The `/checkout/:id` page itself is P2-06's job — the seam is the redirect, tested end to end. Known gap: no CSRF token on the cart forms in v1 — the SameSite=Lax cookie is the mitigation (a cross-site POST carries no cookie, so it can only start a new empty cart); a token arrives with the customer-account/hardening work. 5 tests green on real PG + real HTTP. Root suite: **163 pass / 0 fail / 0 skipped**. Next: P2-06 (guest checkout UX).
- 2026-11-07 ~14:30 IST: P2-06 TESTED — guest checkout UX (migration 0015 + `apps/storefront/src/checkout.mjs`). `/checkout/:id` shows the order summary and the guest's contact/shipping form. Placing the order runs one transaction: the customer is upserted by (org, email), the shipping address is stored, the order + lines are created from the checkout lines (order number from a global sequence, `ORD-000001`…; the total is trigger-maintained), the cart converts to 'converted', and an audit row is written. The order sits at 'placed' with NO payment intent — payment is P3's job, and no fake intent is ever created. Fences: the checkout must belong to the store and be unexpired; its price quotes must still be valid (expired quotes refuse the placement — the guest restarts checkout and gets fresh prices); placing twice returns the first order; the confirmation page is keyed to the cart cookie, so a guessed order UUID opens nothing. An expired checkout is pruned when checkout is re-initiated (its cart_id UNIQUE would otherwise block the guest forever). 5 tests green on real PG + real HTTP. Root suite: **168 pass / 0 fail / 0 skipped**. Next: P2-07 (customer account/order/tracking/returns UI).
- 2026-11-07 ~16:45 IST: P2-11 TESTED — site revision publish/rollback + flags (`apps/api/src/revisions.mjs` + migration 0017). A site revision is an immutable snapshot of a store's whole site content — every theme (name + tokens + is_active) and every page (slug + title + status) with its blocks nested under the page slug — captured from the live tables and validated against the Zod snapshot schema. API (owner only, 22 OpenAPI paths now): `GET/POST /v1/stores/:storeId/revisions` (create a draft from live content), `GET /v1/stores/:storeId/revisions/:revisionId` (detail with snapshot), `POST .../publish` (supersede the live revision, apply the snapshot to the live tables in one transaction, mark published), `POST .../rollback` (create a NEW revision copying the target's snapshot and publish it at once — the old revisions stay as the audit trail; only a published or superseded revision can be rolled back to). Status runs on the table-driven machine (draft → published → superseded, draft → archived; 84 state transitions total, asserted in the four core test files); exactly one published revision per store (partial unique index); revision numbers are per-store, serialized by locking the store row. Applying a snapshot replaces the store's themes/pages/blocks and walks each page from draft to its snapshot status through the machine (the trigger refuses anything else). Flags: a `store_flags` table (key is a lowercase slug, one per store, RLS FORCED) with `GET /v1/stores/:storeId/flags` and `POST /v1/stores/:storeId/flags/:flagKey` (upsert); the storefront reads the store's flags into context and in v1 consults exactly one — `contact-form` (absent = enabled; off hides the form on GET and 404s the POST). 5 tests green (2 API + 3 storefront) on real PG + real HTTP. Root suite: **200 pass / 0 fail / 0 skipped**. Next: P2-12 (unique store-from-template E2E).
- 2026-11-07 ~16:15 IST: P2-10 TESTED — CDN/redirects/canonical/sitemaps/schema/CWV/a11y (`apps/storefront/src/seo.mjs` + migration 0016). Redirects: a `redirects` table (org_id + store_id, source_path → target_path, 301/302, one source per store, RLS FORCED) with owner API routes `GET/POST /v1/stores/:storeId/redirects` (duplicate source is `redirect_exists` 409) and a storefront lookup before routing (GET only, query string kept). URL normalization: a GET with a trailing slash or uppercase letters 301s to the clean lowercase path; POSTs are never rewritten. Canonical: every public page carries `<link rel="canonical">` for the primary VERIFIED domain (else the request host) with the clean path and no query string; search is `noindex, follow` with a bare /search canonical, cart/checkout/orders/account are `noindex, nofollow`, and preview pages are noindex even though they carry the live canonical. `/robots.txt` allows everything except the transactional paths and names the sitemap; `/sitemap.xml` lists home, /shop, published pages and active products (capped at 5000 each). JSON-LD: WebSite on the home page, Product on the PDP (cheapest active variant price as a decimal, InStock/OutOfStock), with `<` escaped to `\u003c` so a product name can never break out of the script tag. Cache: public GETs of public pages are `public, max-age=60` with `Vary: Host` (the store is resolved from Host — a shared cache must not serve store A's page for store B); transactional, preview and error responses are `private, no-store`; sitemap/robots are `public, max-age=3600`. A11y: skip-to-content link, `<main id="main">`, `:focus-visible` outline; the variant select and quantity input already had labels. Honest limits, not gaps in disguise: no real CDN is provisioned (an external step — the storefront is CDN-ready: host-varying cache headers, no cookies on public GETs, no static assets in v1); no Core Web Vitals numbers exist yet (they need real traffic + a browser measurement, which no code change can produce — the code owns the prerequisites: inline CSS, system fonts, no render-blocking resources, no images in v1). 10 tests green (9 storefront + 1 API) on real PG + real HTTP. Root suite: **195 pass / 0 fail / 0 skipped**. Next: P2-11 (site revision publish/rollback + flags).
- 2026-11-07 ~15:30 IST: P2-09 TESTED — owner store registry/wizard/preview. API: `GET /v1/stores` (registry with domain/page/product counts), `POST /v1/stores` (the wizard — brand + store + primary domain + default theme + draft home page + the four legal pages as clearly-labelled template drafts, one transaction), `GET /v1/stores/:storeId` (detail), `POST /v1/stores/:storeId/domains` (add a domain, unverified; is_primary moves the primary). Storefront: `/preview/:storeId/...` renders the store before DNS, proved by an `owner_token` cookie; a missing session, another org's store or a missing store is the same 404 as an unknown host. Preview is read-only (cart/checkout/orders/account + all POSTs are 404s; the contact form is disabled there) and carries a "not live yet" banner. No new migration: the wizard reuses the P1-01/P2-02 tables, preview reuses the P1-11 owner-session resolver. 8 tests green (4 API + 4 storefront) on real PG + real HTTP. Root suite: **185 pass / 0 fail / 0 skipped**. Next: P2-10 (CDN/redirects/canonical/sitemaps/schema/CWV/a11y).
- 2026-11-07 ~15:05 IST: P2-08 TESTED — legal/FAQ/contact/returns/privacy screens (`apps/storefront/src/legal.mjs`). Terms, privacy, returns and FAQ are the owner's words: they are published pages (P2-02), and the storefront footer links only the standard pages the owner actually published — a draft or missing page never appears as a dead link, and no generic legal text is invented for the store. `/contact` is the one interactive page: the form validates name/email/message and stores the message in the inbox as provider `contact-form` (durable, org-scoped, idempotent by message_id); the owner reads it from the admin side. No email is sent in v1. The shell footer renders on every page. 4 tests green on real PG + real HTTP. Root suite: **177 pass / 0 fail / 0 skipped**. Next: P2-10 (CDN/redirects/canonical/sitemaps/schema/CWV/a11y).
- 2026-11-07 ~14:45 IST: P2-07 TESTED — customer account/order/tracking/returns UI (`apps/storefront/src/account.mjs`). An account in v1 is a browser session, not a password: placing an order issues a 30-day customer session (token in a HttpOnly SameSite=Lax cookie, hash only in the DB — the P1-07 resolver), and `/account` shows the customer's details, addresses and orders. Each order opens to its lines, its fulfillment tracking timeline (carrier, tracking number, events in time order — "Not shipped yet" when there is none) and its returns. A return is requested with a reason; only one open return per order. Addresses can be added and the default moved (the old default is unset in the same transaction). Sign-out deletes the session. Sign-in by email link arrives with the email-provider work; until then the account page says so honestly. Every account read is scoped by the session's customer AND the store — another customer's order is a 404. 5 tests green on real PG + real HTTP. Root suite: **173 pass / 0 fail / 0 skipped**. Next: P2-09 (owner store registry/wizard/preview).

## 2026-11-07 ~17:45 IST — P2-12 TESTED (unique store-from-template E2E)

- New file `apps/storefront/src/e2e.test.mjs` runs BOTH servers (API via
  `createApiServer` + SDK client, storefront via `createStorefrontServer`)
  against the same pool and drives two distinct branded stores — Atlas
  Outdoors (atlas.example.test, Atlas Tent ₹49.99) and Beacon Home
  (beacon.example.test, Beacon Lamp ₹29.99) — through the full journey:
  wizard `createStore` → unverified domain 404s → SQL domain verification
  → product seed → publish the 5 template pages → revision 1 published →
  home/PDP/shop/sitemap/robots/JSON-LD → guest cart → checkout → order
  confirmation → account page → redirect 301 → contact-form flag off/on.
  Isolation asserted throughout: each /shop shows only its own product,
  sitemaps carry no foreign host, Atlas's cart cookie is empty on Beacon's
  host, Atlas's order 404s on Beacon's host, each store holds exactly 1
  published revision, and a 2nd Atlas revision (terms title change) leaves
  Beacon untouched.
- The E2E caught three real gaps and fixed them: (1) the wizard's
  empty-tokens default theme crashed every storefront render — `resolveTokens`
  now deep-merges the theme's tokens over DEFAULT_TOKENS before validating
  (a non-hex color still fails), pinned by theme tests; (2) the revision
  snapshot schema demanded full tokens, so capturing a revision of a
  wizard store 500d — the snapshot's tokens are now a deep-partial schema
  (`partialThemeTokensSchema`, bad values still refused); (3) the page
  state machine had NO API driver — a store could never go live. New owner
  routes `POST /v1/stores/:storeId/pages/:pageId/publish` and `/unpublish`
  (draft→published, published→draft; wrong state 409 `page_not_draft` /
  `page_not_published`; audit page_published / page_unpublished); the
  launch order matters: pages publish first, then the revision snapshots
  them — a revision captured while pages are drafts would un-publish
  them when published. API is now 24 OpenAPI paths.
- Suite 202/202 green on real PostgreSQL; scaffold 97 required files.
  Known gaps carried: store status 'draft' still does not gate the
  storefront; wizard API-only; domain verification (DNS) not built;
  category pages wait on the categories table; no CSRF token on cart
  forms (SameSite=Lax); sign-in by email link not built.

- 2026-11-07 ~13:20 IST: P3-01 TESTED — PSP provider interface + test-mode
  adapter (`packages/psp/` + migration 0018). The interface is the master
  plan §8.3 seven-method contract (`createCheckoutSession`,
  `verifyCallbackSignature`, `queryPayment`, `capturePayment`,
  `refundPayment`, `queryRefund`, `listSettlements`) with
  `assertProviderShape` and `runProviderConformance` as the gate any real
  adapter passes before it may replace the test one. The machine now
  models authorized vs captured: `processing → authorized → captured /
  cancelled / failed` (4 new rows; 88 state transitions total, asserted
  in the five test files that pin the total — budget, journal, theme,
  vault, revisions — plus the per-entity payment_intents count 10 → 14 in
  orders.test.mjs). `isPaidState` is the single paid rule: captured /
  succeeded only, authorized is NOT paid (capturedAmountMinor 0). The
  provider CHECK gains 'test' and the status CHECK gains
  'authorized'/'captured'; the one-active-per-order partial index now
  treats an authorized intent as active (it holds funds). The test-mode
  adapter is a real adapter, not a mock: it implements the full
  interface against the real payment_intents / payment_events / refunds
  tables, walks the machine one legal step at a time, and enforces the
  real DB fences (session amount/currency always from the order row —
  the interface takes no amount at all; cumulative refunds ≤ order total
  via the ceiling trigger, mapped to `refund_exceeds_total`; one active
  intent per order). Capture is idempotent (second capture returns the
  same state, writes no second event); capture of anything not
  authorized is refused with `payment_not_authorized`. Webhook
  verification is HMAC-SHA256 over the unaltered raw body, constant-time
  compare, 5-minute replay tolerance, event id required — verified only
  when all three hold (stateless; replay dedup is P3-03's inbox job).
  `simulateCustomerPayment` is test-only (never exposed via any API
  route) and drives the customer side the way a real PSP's hosted page
  would. The webhook secret is passed in by the caller, never from the
  DB. One real bug caught by the tests: the first refund insert tried
  status 'succeeded' directly and the machine refused it — refunds are
  born 'pending' and walk to 'succeeded' in the same tx. 3 new tests
  (15-check conformance + paid-rule/schema unit checks + secret guard)
  green on real PG. Full suite: 206 pass / 0 fail / 0 skipped;
  scaffold 104 required files. Known limits carried: no real
  Razorpay/Stripe adapter yet (P3-04, needs PSP test keys); no provider
  redirect URL in the session (P3-04); no order-status gate on session
  creation (P3-05); `listSettlements` reports [] until P3-08; capture
  failure simulation not in the test provider yet (P3-06). Next: P3-02
  (server-side quote pricing/freight/tax).

- 2026-11-07 ~13:45 IST: P3-02 TESTED — authoritative server-side
  pricing (`packages/commerce-core/src/pricing.mjs` + migration 0019).
  `priceCheckout` derives every amount from server data: line prices
  cross-checked against their immutable variant quotes (a line whose
  price differs from its quote, or whose quote expired, refuses
  pricing), freight from the store's shipping rule for the destination
  country, tax from the store's tax rule. No rule for a country =
  the market is closed (fail-closed, F22); a missing tax rule is 0
  tax recorded as tax_rule_id NULL so the absence is auditable, never
  a silent global 0% (P3-09 adds legally-reviewed defaults).
  Discount is 0 (promotions arrive with P4). The quote is
  tamper-evident (SHA-256 over the canonical inputs); `verifyQuote`
  recomputes it against the checkout's current lines for P3-05's
  capture verification. The order now carries freight/tax/discount +
  price_quote_id, and the total trigger computes lines + freight +
  tax − discount (a second trigger keeps the total right when the
  components themselves are updated). placeOrder prices before
  writing anything — a refused placement leaves no customer, no
  address, no order. Owner API: 6 routes (GET/POST/DELETE shipping
  + tax rules; 28 OpenAPI paths); a shipping rule's currency must
  match the store's currency. 7 engine tests + 1 API test green on
  real PG + real HTTP. Full suite: 214 pass / 0 fail / 0 skipped;
  scaffold 108 required files. Bugs caught by the tests (real,
  fixed in the item): (1) the API pricing domain read snake_case
  fields from a camelCase input — the INSERT got rate_minor NULL
  and the DB refused it; (2) the checkout/account/E2E place flows
  needed rule seeds — every store that places an order now seeds
  its rules, proving the market gate on the live path. Known limits
  carried: no price preview on the checkout page yet (the
  confirmation is the receipt — P3-04 can add the preview); no
  rule effective-dating (change = delete + recreate); tax rules
  have no currency column (tax is always computed in the order
  currency). Next: P3-03 (signed webhook verification + inbox dedup).

- 2026-11-07 ~14:00 IST: P3-03 TESTED — signed webhook inbox
  (`apps/api/src/webhooks.mjs` + migration 0020). POST
  /webhooks/psp/:provider is the API's one unauthenticated route:
  the provider signs the raw body, it does not hold a Bearer <redacted>
  The HMAC is verified on the UNALTERED raw bytes with the P3-01
  primitive (5-minute replay tolerance, event id required, header
  event id must equal the body's), before the body is even parsed.
  A verified event is recorded in payment_events and applied to the
  intent through the machine only when its type drives a legal
  transition from the CURRENT status AND its amount/currency match
  the intent; anything else is still recorded with applied=false and
  apply_error naming the reason, and the intent does not move.
  A redelivery (same intent + event id) returns 200 duplicate and
  writes nothing — the UNIQUE (payment_intent_id, provider_event_id)
  is the backstop under concurrency, the SELECT is the fast path.
  The endpoint answers 200 for every verified event it received,
  even one it refused to apply, so the provider stops retrying.
  The hard part was org resolution: a webhook knows the provider
  ref, not the org, and payment_intents is RLS FORCED — a SECURITY
  DEFINER resolver cannot read it (verified live: both the plain
  resolver and a row_security=off variant fail with "query would be
  affected by row-level security policy", because only superusers
  bypass forced RLS). So the ref lives in a dedicated
  payment_intent_refs table, RLS enabled but deliberately NOT forced
  (the domains precedent, P2-01), maintained by a trigger on
  payment_intents, and the resolver reads only that table. 14 tests
  green on real PG + real HTTP. Full suite: 228 pass / 0 fail / 0
  skipped; scaffold 111 required files. The API now depends on
  @botsteam-commerce/psp (lock diff: one line). Known limits
  carried: only the 'test' provider exists (real Razorpay/Stripe
  adapters are P3-04, needs PSP test keys); refund events are
  recorded but not applied (the refund flow drives them, P3-07);
  the webhook secret is one env var per provider (per-org secrets
  arrive with the real adapters). Next: P3-04 waits on PSP test
  keys (Harshal: "keys baad me") — P3-05 is next after the keys.

- 2026-11-07 ~14:30 IST: Master Spec Phase 1 slice 1 TESTED — collections + categories
  (migration 0021 + `apps/api/src/collections.mjs` + storefront
  `collections.mjs`). One taxonomy table serves both routes: kind
  'collection' renders at /collections/[slug], kind 'category' at
  /categories/[slug] — one kind per route, so one entity never has
  two indexable URLs. Merchandising is manual in v1
  (collection_products.position; pin = low position); rule-based
  collections arrive with the promotions work (P4). The status
  machine mirrors pages (draft -> published -> draft/archived),
  state_transitions total is now 93 (five asserting files updated).
  A product can only join a collection of its own store — enforced
  twice: the API checks the product's store, and a DB trigger
  refuses a cross-store membership even by raw SQL. Best sellers /
  trending rank by REAL order lines (units sold, last 30 days for
  trending); a product with no sales does not appear. /deals and
  /sale render honestly empty until P4 gives a product a real
  discount — no compare-at field exists yet, so no discount is ever
  invented. Owner API: 7 routes (36 OpenAPI paths), SDK methods,
  audits collection_created/published/unpublished. Sitemap lists
  collection/category URLs + the merchandised routes. 9 tests green
  (4 API + 5 storefront) on real PG + real HTTP. Full suite: 237
  pass / 0 fail / 0 skipped; scaffold 116 required files. Bugs the
  tests caught: products has no org_id column (org resolves via
  store); state_transitions' column is `entity`, not `entity_type`;
  the API wire is snake_case (the domain first returned camelCase);
  RLS-forced audit reads need org context in the test itself.
  Next: slice 2 (global shell — announcement bar, header/mega menu,
  wishlist, predictive search).

- 2026-11-07 ~15:30 IST: Master Spec Phase 1 slice 2 TESTED — global shell
  (migration 0022 + `apps/api/src/announcements.mjs` +
  `apps/storefront/src/wishlist.mjs`). The announcement bar is the
  owner's words on a schedule: published AND inside its window
  (starts_at/ends_at NULL = open) AND not dismissed by that browser
  (cookie dismiss_ann_<id>, 1 year). The header now carries a search
  box (GET /search, with live suggestions from /search/suggest — top
  5 products + top 5 collections, nothing invented: no "popular
  searches" without query analytics), a Categories menu (published
  categories only) + Collections link, and Wishlist/Cart counts.
  The wishlist is one row per (store, owner, product); the owner is
  the SHA-256 hash of the customer session token when signed in,
  else of the guest cart token — no raw token ever stored; adding
  twice is a no-op; on sign-in the guest rows merge onto the
  customer hash (conflicts drop). Owner API: 4 routes for
  announcements (39 OpenAPI paths), SDK methods, audits
  announcement_created/published/unpublished. State machine rows
  now total 98 (five asserting files updated). Cache rule changed:
  a request carrying a cart or customer cookie is never served from
  the public cache — the header counts are personal. 6 tests green
  (2 API + 4 storefront) on real PG + real HTTP. Full suite: 243
  pass / 0 fail / 0 skipped; scaffold 121 required files. Bugs the
  tests caught: every new API route needs its own PARAM_NAMES entry
  (the announcements list/create routes 400d without one); the
  router only imports body schemas from schemas.mjs (response
  schemas are not imported there); render function signatures
  ending in `legal }` (no trailing comma) silently miss a
  mechanical threading replace — check both signatures AND shell
  calls; a bare /hidden/ regex matched the suggest script's
  `box.hidden` — assert on the draft's link/title, not a substring.
  Next: slice 3 (PDP/cart/checkout hardening + tracking).

- 2026-11-07 ~16:15 IST: Master Spec Phase 1 slice 3 TESTED — PDP/cart/
  checkout hardening + tracking (`apps/storefront/src/tracking.mjs`).
  The PDP lists delivery from the store's REAL shipping rules
  (country + rate + free-above threshold; no invented ETA — "Delivery
  times depend on the supplier and are shown at checkout"), plus a
  Buy now form (add to cart -> create checkout -> straight to the
  checkout page). The cart page shows free-shipping progress from
  the real threshold ("Add ₹30.01 more for free shipping to IN")
  and the free state once past it, and a Save for later button per
  line (the line moves to the wishlist). The header cart link is now
  a <details> drawer: lines + real subtotal + View cart. Tracking:
  GET /track-order (form) + POST /track-order (order number + email;
  a wrong number and a wrong email give the SAME "No order matches
  that number and email" — no enumeration oracle) renders the real
  fulfillment + tracking_events timeline in the response; GET
  /order-status/[id] renders the same timeline behind the SAME
  cart-token gate as /orders/[id] (an order id alone opens nothing
  — order numbers are sequential and guessable; a signed-in customer
  uses /account/orders/[id]). A shipment with no tracking events
  says "No tracking updates yet", never a made-up date. 6 tests
  green (new slice3.test.mjs) on real PG + real HTTP. Full suite:
  249 pass / 0 fail / 0 skipped; scaffold 123 required files. Bugs
  the tests caught: a const used inside the cart page's body
  template must be declared BEFORE the body (TDZ — the progress
  block was inserted before `return shell` but after `const body`);
  fulfillments need a supplier purchase (supplier -> purchase ->
  fulfillment -> tracking events) and are born 'pending' (walk to
  shipped); the shell test's "Cart</a>" assertion went stale when
  the cart link became a drawer. Next: Phase 2 (promotions engine
  first — it unblocks /deals, /sale, discounts and the cart coupon).

- 2026-11-07 ~17:45 IST: Master Spec Phase 2 promotions engine (P4)
  TESTED — migration 0023 (promotions + promotion_rules +
  promotion_usages, all RLS FORCED; carts.coupon_code; the
  promotions machine is ENFORCED by a database trigger — born
  'draft', only the 6 seeded transitions move it; state total
  98 -> 104, asserted in five files). Engine
  `packages/commerce-core/src/promotions.mjs`: five offer kinds
  (percentage, fixed, threshold, buy-x-get-y, bundle_price),
  scope product/collection/category/cart, margin floor at the
  variant's lowest known supplier cost, stacking best-first
  (non-stackable once, stackable add on top), caps counted from
  usage rows, coupon codes invisible until presented. priceCheckout
  now discounts through the engine — P3-02's discount-always-0
  limit is CLOSED — and a coupon that stopped being valid between
  cart and checkout refuses pricing (fail-closed) instead of
  silently charging full price; placeOrder records one usage row
  per applied promotion in the order's own transaction. Owner API:
  6 routes (create/list/get/activate/pause/archive) with
  kind-invariant validation (bundle members must share one set
  price; targets must exist in the store) — 43 OpenAPI paths.
  Storefront: /deals + /sale list REALLY discounted products
  (struck-through price + sale price; honestly empty while no
  promotion runs), the PDP shows the sale on the cheapest
  variant, the cart takes a coupon (apply/remove, plain-language
  refusal for a wrong code, total after discount shown). 21 tests
  green (11 engine + 4 API + 6 storefront) on real PG + real HTTP.
  Full suite: 270 pass / 0 fail / 0 skipped; scaffold 129
  required files. Bugs the tests caught: (1) a coded promotion
  applied to every cart until the engine learned a coupon only
  applies when its code is presented; (2) the commerce-core
  create schema missed storeId, so the target check never matched
  (parsed.storeId was undefined); (3) nested MIN() inside MAX()
  is a Postgres 42803 — the discounted-products query is two
  levels (cheapest price per rule, then best discount); (4)
  percentage discounts allocate per line, so totals are sums of
  per-line floors (25% of 6997 = 1748, not 1749); (5) RLS-forced
  reads without org context see nothing (the end-to-end test's
  order query needed asOrg); (6) storefront redirects are 303,
  not 302. Next: Phase 2 admin UI + theme builder UI +
  blog/reviews.

- 2026-11-07 ~18:15 IST: Phase 2 promotions CI GREEN (run
  42362840435, head 39d96fcb) after a real debugging round. The
  first push FAILED CI on exactly one test — the end-to-end
  coupon order recorded no promotion usage — while the local
  suite passed 270/270 twice and the file passed 5x in isolation.
  A diagnostic dump (owner pool, RLS bypass) in the test proved
  the usage table was EMPTY while the order carried discount 599:
  the insert never ran. Root cause was NOT the engine (its
  discount comes only from its own applied list, so discount 599
  proves the evaluation ran) — the push itself had missed
  `apps/storefront/src/checkout.mjs`, the one file holding the
  `recordPromotionUsages` call in placeOrder, because the push
  helper takes an explicit file list and it was left off. CI ran
  the stale slice-3 checkout.mjs (discount from the pushed
  pricing.mjs, no usage recording). Fixed by pushing the missed
  file; re-run green. Lesson (149): after every push, compare the
  pushed tree's blob SHAs against local `git hash-object` for
  every touched file — a file left off the list fails silently.

## Master Spec Phase 2 remainder — DONE (2026-11-07)

- **Admin UI (slice A, commit `7d8a7c30`)**: server-rendered pages in `apps/storefront` under `/admin`, host-independent, gated by the `owner_token` cookie resolved by `resolve_owner_session()` (SECURITY DEFINER over owner_sessions). Missing/expired session = the same generic 404 as an unknown host. Dashboard shows real counts (stores, products, orders, customers) + revenue summed PER CURRENCY; stores list/detail, products, orders, customers, promotions — all read-only, store filters, org-scoped via `withOrgTx`. Writes audited via `writeAdminAudit`.
- **Theme builder (slice B, commit `93d9cfdf`)**: GET/POST `/admin/theme?store=`; submitted fields merge over `resolveTokens(activeTheme)`, validated by `themeTokensSchema`; UPDATE the active theme or INSERT 'Default' when none; invalid → re-render with submitted values + plain-language error; success → audit `theme_updated` + 303 to `?saved=1`; preview link `/preview/:storeId`.
- **Blog (slice C, commit `bbd07c71`)**: migration 0024 `posts` (org/store, kebab slug UNIQUE per store, plain-text body, draft/published/archived, published_at); public `/blog` + `/blog/:slug` published-only, sitemap includes published posts; admin create (draft only) / publish / unpublish / archive via `transitionPost` machine-edge checks, audited.
- **Reviews (slice D, commit `072ce4da`)**: migration 0025 `reviews` (rating 1–5, title/body, status pending/approved/rejected, UNIQUE per purchase); verified-purchase submit only — the customer must have an order containing the product (any status), one review per purchase, pending until an owner approves; PDP shows approved reviews only with average + stars; admin approve/reject via machine edges, audited (`review_approved`/`review_rejected`).
- Suite **294 pass / 0 fail**, scaffold **135**, state_transitions **113 rows**. Known gap carried to P8: no CSRF token on admin/cart forms (SameSite=Lax mitigation).

## Phase 6 — AI Content & Growth Suite — ADDED (2026-11-07)

Harshal added 8 AI-generated features to the program: competitor
research, image/logo/video generation, voice AI, invoice generation,
entire store in own language, all ad platform optimising, size chart,
Amazon-style A+ content. Design: `docs/commerce/AI_CONTENT_SUITE.md`
(workstreams A–I, build order foundation → invoice → size chart →
A+ → language → competitor research → image/logo/video → voice → ad
optimisation). CORRECTION 7 Nov ~21:20 IST: text generation is NOT available —
the stored Azure OpenAI credential (`custom.azure-openai`) is
rejected (401 on every call incl. gpt-5-mini chat; `api-key` header
confirmed attached, so it is the key, not the request). Reconnect
requested from Harshal. Image/video provider CHOSEN: Azure (Harshal,
7 Nov) — DALL-E/gpt-image-1 deployments unverified until the key is
replaced. The open-model path follows the standing Sutra decisions
(Sarvam-30B, IndicTrans2, Indic-Parler-TTS, faster-whisper).
Workstreams A–B done; C–F, H–I unstarted; G blocked on the Azure
reconnect.

## Phase 6 workstream A — AI generation service — TESTED (2026-11-07)

- **Migration 0026** (`ai_jobs` + `ai_contents`, both RLS ENABLED +
  FORCED with org_isolation, grants to commerce_app): jobs are born
  'queued' (queued -> running -> succeeded/failed, queued/running ->
  cancelled — 6 rows); contents are born 'draft' (draft -> approved ->
  published, draft/approved -> rejected — 5 rows). State total 113 ->
  124, asserted in NINE files (the eight Phase 2 files + the new
  ai.test.mjs drift test).
- **`packages/ai/`**: provider interface, six methods (generateText,
  generateImage, generateVideo, speak, transcribe, translate) +
  `assertProviderShape` + conformance suite; the test adapter is
  deterministic (same input, same output) and tags every output
  [TEST] — text echoes the prompt, images are inline SVG data URIs,
  video returns a 3-scene storyboard, speech returns the text with
  audioBase64 null, transcribe/translate echo with a [TEST] tag. The
  registry is fail-closed: only 'test' can be queued today; a real
  adapter joins with its vault:// credential ref, never before.
- **Lifecycle** (`jobs.mjs`): createAiJob / transitionAiJob (output,
  error, costMinor on the move) / createAiContent /
  transitionAiContent — all machine-edge checked, wrong moves return
  null, cross-org rows invisible via RLS.
- 5 tests green on real PG; suite **300 pass / 0 fail**, scaffold
  **141**. Commit `89f46add`, CI green. Next: workstream B (invoice).

## Phase 6 workstream B — Invoice generation — TESTED (2026-11-07)

- **Migration 0027** (`invoices`, RLS ENABLED + FORCED with
  org_isolation, grants to commerce_app; `invoice_number_seq`):
  one row per order at most (UNIQUE order_id), invoice_number
  unique across the system (INV-000001, INV-000002, …). The amounts
  are snapshotted at issue time — subtotal, freight, tax, discount,
  total, currency — plus the tax rule's name and rate, so the invoice
  never changes afterwards. No GSTIN is stored: no merchant carries
  one yet, and an invoice must never invent a tax registration
  number. Machine rows issued (NULL -> issued) and voided
  (issued -> voided): state total 124 -> 126, asserted in NINE
  files.
- **Migration 0029 (7 Nov, Harshal: worldwide launch)** —
  `tax_country` on invoices (the priced quote's destination
  country) + the destination on the printed invoice, so the invoice
  shows the tax of the ORDER'S country — a GB order shows UK VAT
  20%, an IN order shows GST 18% — never GST-only language. 5
  tests green (was 4); suite 308 pass / 0 fail.
- **`apps/storefront/src/invoices.mjs`**: `getOrCreateInvoice`
  (first view issues, idempotent; a 23505 race re-reads the other
  view's invoice instead of a second number), `getInvoiceDetail`,
  `voidInvoice` (machine-edge check), `renderInvoiceHtml`
  (standalone printable document: lines, freight/tax/discount,
  per-currency totals, tax rule name + rate, VOIDED banner).
  Routes: GET /account/orders/:id/invoice (buying customer only —
  another customer 404, anonymous gets the sign-in page) and GET
  /admin/orders/:id/invoice + POST void (audited invoice_voided);
  the account order page and the admin orders list link to it.
  No AI is involved anywhere here.
- **Tests**: `invoices.test.mjs`, 4 tests green on real PG + real
  HTTP — order page links to the invoice; first view issues one
  invoice with the exact amounts (subtotal ₹19.99, shipping ₹0.99,
  tax ₹3.60, total ₹24.58, GST 18% (18.00%)); second view is the
  same number, one row; another customer 404; admin list links,
  void marks VOIDED, second void 404, another org 404. TDD catch:
  the invoice sequence is global and survives a table reset, so the
  test captures the issued number instead of asserting INV-000001
  (a setval fix was tried and refused — commerce_app has no UPDATE
  on the sequence, correctly). Suite **304 pass / 0 fail**;
  scaffold **143**. Commit `f951c7b9`, CI green. Next: workstream
  C size chart.

## Phase 6 workstream C — Size charts — TESTED (2026-11-07)

- **Migration 0028** (`size_charts` + `size_chart_rows` +
  `product_size_charts`, all RLS ENABLED + FORCED with
  org_isolation, grants to commerce_app): a chart is born 'draft'
  (draft -> approved -> published, draft/approved -> rejected —
  5 rows). State total 126 -> 131, asserted in NINE files.
  Measurements are a jsonb object of label -> non-negative number
  (chest_cm, length_cm, …); the keys carry their own unit, so the
  renderer never claims a unit the chart did not state.
- **`apps/storefront/src/size-charts.mjs`**: `parseSizeChartRows`
  (one size per line, `M | chest_cm=96, length_cm=68`, with a
  plain-language error naming the bad line), `createSizeChart`,
  `draftSizeChartWithAi` (the AI advises which sizes and which
  measurements to include, from the product name and category —
  it never supplies the numbers; the ai_job is the audit trail),
  `transitionSizeChart` (machine-edge check),
  `assignSizeChartToProduct` (upsert), `getSizeChartForProduct`
  (product override wins, else the category's published chart,
  else nothing — drafts never resolve), `renderSizeChartSection`.
  PDP: the product page renders the published chart's table.
  Admin: list + new form (rows textarea + "Draft with AI"
  checkbox) + detail (rows, AI suggestion, assign form,
  approve/publish/reject), all audited.
- **Tests**: `size-charts.test.mjs`, 3 tests green on real PG +
  real HTTP — manual chart born draft, off the PDP, draft cannot
  jump to published, approve -> publish renders the table (M, 96,
  68); AI draft leaves a succeeded ai_job and a [TEST]-tagged
  suggestion while the numbers stay the owner's; product override
  wins over the category chart, bad rows refused with the line
  named and nothing saved, another org 404. TDD catches: the
  admin dispatch passed the action name ("approve") as the target
  status — the machine only knows "approved", so the route now
  maps action -> status like the posts route; and the ai_jobs
  machine is queued -> running -> succeeded, so the draft walks
  both edges. Suite **307 pass / 0 fail**; scaffold **145**.
  Commit `9531f742`, CI green. Next: workstream D A+ content.

## Phase 6 workstream D — A+ content — TESTED (2026-11-07)

- **No new migration.** An A+ set is an `ai_contents` row (kind
  `a_plus`, subject_type `product`, subject_id the product) — the
  draft -> approved -> published / rejected machine from workstream
  A applies unchanged, so no new state rows: state total stays
  **131**, asserted in NINE files.
- **`apps/storefront/src/a-plus.mjs`**: `draftAPlusContent`
  (loads the product + brand + category + active variants, builds
  the prompt from the real facts, creates the ai_job and walks
  queued -> running -> succeeded with the test provider; the banner
  headline is the product name, the comparison rows are the real
  price / brand / category / SKU, the AI writes only the
  brand-story prose — the body is validated by `aPlusBodySchema`
  before it is stored), `getPublishedAPlus` (published sets only;
  a body that no longer validates never renders — fail-closed),
  `transitionAPlus` (org-scoped + machine-edge check),
  `renderAPlusSection` (banner, comparison, image_text,
  brand_story — every value escaped).
- **PDP + admin**: the product handler threads the published set
  as pre-rendered HTML (same pattern as the size chart);
  /admin/a-plus lists, drafts (by product slug), shows the AI
  draft note + job status + a preview, and approves / publishes /
  rejects — all audited. 4 tests green on real PG + real HTTP.
  Suite **312 pass / 0 fail**; scaffold **147**.

## Phase 6 workstream E — Entire store in your own language — TESTED (2026-11-07)

- **Migration 0030** (`store_locales` + `translations`, RLS
  ENABLED + FORCED with org_isolation, grants to commerce_app):
  a store enables languages — English plus the 22 scheduled
  languages IndicTrans2 covers (Bodo, Dogri, Konkani, Maithili,
  Manipuri, Santali have 3-letter codes, so the locale regex is
  2-3 letters, including the test provider's translate input).
  A translation is born 'draft' (draft -> approved -> published,
  draft/approved -> rejected — 5 rows). State total 131 -> 136,
  asserted in NINE files. One live translation per (subject,
  field, locale): the partial unique index frees the slot when
  the old one is rejected, so the owner can re-draft.
- **`apps/storefront/src/translations.mjs`**: `enableLocale`
  (idempotent), `setDefaultLocale`, `resolveLocale` (requested
  when enabled, else the store default, else 'en' — a store with
  enabled languages but no explicit default stays English),
  `draftTranslation` (language must be enabled first; the source
  text comes from the product / collection / page / post row; the
  ai_job walks queued -> running -> succeeded; the body is
  validated before it is stored), `getPublishedTranslation` /
  `getPublishedProductTexts` / `applyProductTranslations`
  (published only — drafts never resolve),
  `transitionTranslation` (org-scoped + machine-edge check),
  `renderLanguageSwitcher` (English + enabled languages; hidden
  when the store has no non-English language).
- **Storefront + admin**: the PDP renders the published name +
  description with a switcher; collection pages render the
  translated title + product names with a switcher. /shop, search
  and other listings still render English — carried to the next
  slice (same one-query helper). /admin/locales enables languages
  and sets the default; /admin/translations lists, drafts (by
  subject slug), shows the source + translation + job status, and
  approves / publishes / rejects — all audited. 5 tests green on
  real PG + real HTTP. Suite **317 pass / 0 fail**; scaffold
  **149**.

## Phase 6 workstream F — Competitor research — TESTED (2026-11-07)

- **Migration 0031** (`competitors` + `competitor_products` +
  `competitor_prices` + `competitor_reports`, RLS ENABLED + FORCED
  with org_isolation, grants to commerce_app): a named competitor
  (name + website), active/paused is a plain owner flag; their
  assortment as the owner enters it (price in minor units, optional
  link to OUR product when it is the same item — unlinked items are
  the gap); price observations as an append-only log (manual or
  test source); reports born 'draft' (draft -> approved ->
  published, draft/approved -> rejected — 5 rows). State total
  136 -> 141, asserted in NINE files.
- **`apps/storefront/src/competitor-research.mjs`**:
  `addCompetitor` / `setCompetitorStatus` / `addCompetitorProduct`
  / `linkCompetitorProduct` / `recordPrice` /
  `draftCompetitorReport` / `transitionCompetitorReport`
  (org-scoped + machine-edge check). A price_check needs a product
  + at least one recorded observation and compares our variant
  price with the latest observation, computing the change against
  the previous one (a first observation says so plainly); an
  assortment report needs at least one entered product; a gap
  report lists the unlinked items and says plainly when there are
  none. Every number in the findings comes from stored rows; the
  AI writes only the summary prose from those findings (job walks
  queued -> running -> succeeded, [TEST]-tagged). Reports are
  admin-only — a buyer never sees competitor data.
- **Admin**: /admin/competitors (list + add), detail page with the
  assortment (add + link), price observations (record), reports
  (draft by kind + product slug), /admin/competitor-reports/:id
  (summary + findings + job status, approve / publish / reject) —
  all audited. Live connectors follow only when Harshal approves
  a source — no scraping against a site's terms. 5 tests green on
  real PG + real HTTP. Suite **322 pass / 0 fail**; scaffold
  **151**.

## Phase 6 workstream H — Voice AI — TESTED (2026-11-07)

- **Migration 0032** (`voice_assets`, RLS ENABLED + FORCED with
  org_isolation, grants to commerce_app): a spoken thing attached
  to a subject — kind 'tts' (a voice description of a product /
  page / post / store) or 'voice_note' (the owner's spoken note,
  transcribed by ASR); language (2-3 letter locale, Hindi first);
  transcript (the text spoken / transcribed); audio_url (NULL
  until a real TTS provider is connected); born 'draft' (draft ->
  approved -> published, draft/approved -> rejected — 5 rows).
  State total 141 -> 146, asserted in NINE files. The speech
  input language regex is widened to 2-3 letters so the 22
  scheduled languages (Bodo, Dogri, Konkani, Maithili, Manipuri,
  Santali) work for voice too.
- **`apps/storefront/src/voice.mjs`**: `draftVoiceDescription`
  (the spoken text is the given text, or the subject's own text —
  product name + description — by default; job kind 'speech'
  walks queued -> running -> succeeded), `draftVoiceNote` (job
  kind 'transcribe' from an audio reference),
  `transcribeSearchQuery` (no asset row — the search URL is the
  result, the job is the trail), `getPublishedVoiceAssets`
  (published only — drafts never resolve),
  `transitionVoiceAsset` (org-scoped + machine-edge check),
  `renderVoiceSection` (transcript + language; the audio player
  renders only when an audio_url exists).
- **Storefront + admin**: the PDP renders published voice
  descriptions ("Voice description (Hindi)") and voice notes
  ("Owner's note"); /search carries a voice-search form
  (POST /voice-search transcribes and 303s to /search?q=...).
  /admin/voice lists, drafts (by subject slug, kind + language),
  shows the transcript + job status + audio state, and approves /
  publishes / rejects — all audited. Real audio arrives when a
  TTS provider (Indic-Parler-TTS) is connected. 5 tests green on
  real PG + real HTTP. Suite **327 pass / 0 fail**; scaffold
  **153**.

## Phase 6 workstream I — Ad optimisation — TESTED (2026-11-07)

- **Migration 0033** (`ad_campaigns` + `ad_metrics` +
  `ad_recommendations`, RLS ENABLED + FORCED with org_isolation,
  grants to commerce_app): a campaign on a platform (meta /
  google / other) with its daily budget as a fact; one metrics row
  per campaign per day (upsert — the owner corrects a day's
  numbers); recommendations born 'draft' (draft -> approved ->
  applied, draft/approved -> rejected — 5 rows). State total
  146 -> 151, asserted in NINE files.
- **`apps/storefront/src/ad-optimisation.mjs`**: `addCampaign` /
  `setCampaignStatus` (a plain owner flag) / `recordMetrics` /
  `generateRecommendations` / `draftAdCopy` /
  `transitionRecommendation` (org-scoped + machine-edge check).
  The rules are COMPUTED from stored metrics: spending with zero
  conversions -> underperforming; CTR below 1% on 1000+
  impressions -> creative; ROAS above 3 -> budget_shift ("consider
  raising the budget" — the engine never changes a budget itself).
  One open recommendation per kind per campaign, so re-running the
  engine does not spam the owner. Ad copy is the one AI-written
  piece: drafted from the product's real facts (published A+
  content when it exists), job walks queued -> running ->
  succeeded, [TEST]-tagged. Applying means doing it by hand on
  the platform — nothing here changes a campaign, a budget, or a
  spend.
- **Admin**: /admin/ads (list + add), detail page with metrics
  (record), recommendations (generate + draft ad copy),
  /admin/ad-recommendations/:id (title + rationale + suggested
  action + job status, approve / mark applied / reject) — all
  audited. Phase 3 P5 analytics does not exist yet, so the engine
  works on entered metrics; live sync follows only when Harshal
  connects an ad account. 5 tests green on real PG + real HTTP.
  Suite **332 pass / 0 fail**; scaffold **155**. **Phase 6 is
  now complete** (A, B, C, D, E, F, H, I done; G dropped per
  Harshal 7 Nov 17:23 IST).

## AI E-commerce Business Manager — added to the plan (2026-11-07, no code)

Harshal's direction: "ye sab hamare plan me hai nahi to add karo".
Design doc `docs/commerce/AI_BUSINESS_MANAGER.md`; FEATURE_MATRIX
§35; BACKLOG module entry. Honest verdict: the P6 AI CEO core was
already in the plan (master plan §10, matrix §22, Phase 4) — new
here are the 20 departments, the 12 advanced systems, the 23
`/ai/*` pages, the authority-mode ladder (Supervised Autonomy at
launch, Bounded Autonomy by graduation), the 9-step autonomous
launch flow, and the AI performance metrics. Status: Voice DONE
(Phase 6 H); True Profit / Workflow / Authority / Cash Flow /
Registry PARTIAL; everything else MISSING. This is a plan
addition only — no code was written, no suite/scaffold change.
Sequencing stands: Phase 3 (in progress, P3-05 next) → Phase 4 =
Manager v1 → Phase 5 hardens it.

## P3-05 — Capture verification + order creation/outbox — TESTED (2026-11-07)

- **`packages/commerce-core/src/order-capture.mjs`** (no new
  migration — orders, intents and outbox already existed; no new
  state transitions): `confirmPaidOrder` is the single confirmation
  path. It verifies, before it trusts: the intent belongs to the
  order; the intent status is PAID (captured/succeeded — authorized
  alone is NOT paid, the list must match the PSP package's
  `isPaidState`); the captured amount equals the order total minor
  for minor unit; the priced quote still verifies
  (`verifyQuote` recomputes the tamper-evident hash against the
  checkout's current lines, so a stale/expired quote refuses
  confirmation). On success, in the SAME transaction: the order
  walks placed -> paid, one `order.paid` outbox message is
  enqueued (destination `supplier-fulfillment`, idempotency key
  `order_paid:<orderId>`), and an audit row records it (actor
  `system`). Idempotent: a second confirmation returns the
  existing order and writes nothing twice.
- **Order-status gate:** `createPaymentSession` refuses to start a
  payment for any order that is not 'placed' — a paid or cancelled
  order can never be charged twice (the one-active-intent partial
  index backstops it). The gate is business logic, so it lives
  here, not in the adapter.
- **Webhook hook (P3-03):** a captured event that applies ALSO
  confirms the order in the same transaction. A confirmation
  failure never fails the webhook and never changes the receipt
  (the provider said the capture happened); it is recorded in the
  event payload and left for P3-06 recovery, while the order stays
  'placed'. The receipt still reports the intent outcome only.
- **No API route:** no buyer or owner endpoint confirms an order
  directly. The remaining callers are the P3-04 checkout return
  flow (when it lands) and P3-06 recovery.
- 6 tests green on real PG (`order-capture.test.mjs`: happy path
  with outbox + audit, idempotent re-confirm, authorized-only
  refused, amount mismatch refused, gate on paid/cancelled,
  stale quote refused) + the P3-03 captured-webhook test now
  proves the webhook path end to end over real HTTP (intent
  captured -> order paid -> one order.paid outbox row). Suite
  **338 pass / 0 fail**; scaffold **157**. Next: P3-06
  (failed/expired/authorized-only/mismatched recovery).

## P3-06 — Failed/expired/authorized-only/mismatched payment recovery — TESTED (2026-11-07)

- **`packages/commerce-core/src/payment-recovery.mjs`** (no new
  migration — orders, intents and outbox already existed; no new
  state transitions; the one-active-per-order index already
  treats authorized as active, 0018): `findStuckPayments` is the
  ops view over all four stuck states — failed, authorized-only,
  captured-unconfirmed, mismatched — plus placed orders whose
  priced quote no longer verifies (stale quotes, checked one
  order at a time). `recoverPayment` is the single action entry
  point; every action is audited (actor `system`).
- **capture** (authorized-only): captures the hold through the
  provider, then confirms through P3-05 in the same transaction —
  a failed confirmation rolls the capture back too. **confirm**
  (captured-unconfirmed): re-runs P3-05's verification for a
  capture whose webhook confirmation failed earlier. **release**
  (authorized-only): voids the hold through the provider
  (fail-closed — refuses with `provider_cannot_void` when the
  provider cannot void), so the buyer can start a new session.
  **retry** (failed): verifies the order is placed and no active
  intent remains, then says the path is open — the buyer starts
  a new session at checkout. **cancel-stale-order** (expired
  quote): cancels the placed order (audited, reason
  quote_expired) so the buyer re-places from the cart at fresh
  prices — it never silently re-prices an order the buyer
  already saw, and it refuses when the quote still verifies.
- **Mismatched captures are NEVER auto-resolved**: captured
  money that does not equal the order total refuses every
  recovery action with `needs_manual_review` — the money is
  taken, not held, and confirming it would be a false supplier
  purchase. Ops resolves it by hand (over-capture: refund via
  P3-07; shortfall: collect or release). This is the definition
  of done: no false supplier purchase.
- **Test provider**: `simulateCaptureFailure` (authorized ->
  failed, the capture-failure simulation P3-01 promised) and
  `voidAuthorization` (test-only, walks authorized -> cancelled).
- **Admin**: GET /admin/payments lists all five groups with
  per-row actions; POST /admin/payments/recover runs the
  recovery and audits it (actor `owner`). Capture/release need
  `PSP_TEST_WEBHOOK_SECRET` — the page says so plainly when it
  is missing. The storefront now depends on
  `@botsteam-commerce/psp` (package-lock regenerated).
- 8 tests green on real PG + real HTTP (6 module:
  finder, capture recovery, release, capture failure, stale
  quote, mismatched; 2 admin: page lists the authorized-only
  payment, release over HTTP). Suite **346 pass / 0 fail**;
  scaffold **160**. Next: P3-07 (full/partial refund and
  chargeback model).

## P3-07 — Full/partial refund and chargeback model — TESTED (2026-11-07)

- **Migration 0034** (`chargebacks`, RLS ENABLED + FORCED with
  org_isolation, grants to commerce_app; provider_chargeback_id
  UNIQUE so a redelivered PSP webhook cannot open the same
  dispute twice): 6 new machine rows — paid / processing ->
  partially_refunded (part-refunds before fulfilment were
  impossible in the machine until now) + chargebacks NULL ->
  opened, opened -> won / lost / accepted. State total **151 ->
  157**, asserted in NINE files. The payment_events vocabulary
  also gains chargeback.opened / won / lost (the webhook records
  every PSP event, including disputes).
- **`packages/commerce-core/src/refunds.mjs`**: `issueRefund` is
  the single refund path — the provider does the PSP refund, and
  in the same transaction the ledger gets its reversal, the
  order walks to refunded / partially_refunded, an
  `order.refunded` outbox message tells the supplier side to
  stop fulfilment, and an audit row records it. The ceiling is
  checked twice: the app refuses anything above what is left
  (succeeded refunds + opened/lost/accepted chargebacks), and
  the DB trigger (check_refund_ceiling, P1-04) backstops it.
- **Chargebacks** (bank-initiated, never ours): `recordChargeback`
  opens the dispute and posts the reversal NOW (debit refunds +
  debit chargeback-fees + credit cash) — the money is gone from
  the PSP's perspective — but the order status NEVER moves
  while a dispute is open (there is no refunded -> paid edge to
  walk back). `resolveChargeback` won posts the exact
  counter-reversal and the order never moved; lost / accepted
  walk the order like a refund and send the supplier
  stop-signal. The bank's fee is an expense, not part of the
  order total; the chargeback amount counts against the same
  refund ceiling as refunds.
- **Ledger reversals** are balanced journals in the order
  currency (reporting currency = order currency, so no FX
  fields — P1-06): debit `refunds` (a revenue account — a debit
  reduces revenue) + credit `cash`. Accounts are system accounts,
  created on first use per org + currency. A journal that does
  not balance is refused in JS and by the DB's deferrable
  balance trigger at COMMIT.
- **Webhook hook (P3-03)**: chargeback.opened / won / lost
  events are handled in the same transaction — opened records
  the dispute, won/lost resolve it by provider id. A failure is
  recorded in the event row, never fatal. Two Postgres lessons
  from this work: a failed statement aborts the whole
  transaction (25P02), so the chargeback branch AND the P3-05
  confirm hook now run behind SAVEPOINTs, and
  `recordChargeback` checks for an existing provider id BEFORE
  inserting (the UNIQUE index stays as the backstop for a
  concurrent race). Also: `ALL_TABLES` in db-setup.mjs now
  includes chargebacks — the test reset drops it, so fixed
  provider ids in tests cannot collide across runs.
- **Admin**: GET /admin/refunds lists refunds + chargebacks with
  per-row resolve buttons (Won / Lost / Accept) and a new-refund
  form (order number + amount in major units, parsed as a
  string, never a float + reason); POST /admin/refunds/issue
  and POST /admin/chargebacks/:id/resolve, both audited (actor
  `owner`). Refunds need `PSP_TEST_WEBHOOK_SECRET` — the page
  says so plainly when it is missing.
- 11 tests green on real PG + real HTTP (7 module: migration
  drift + state total 157, full refund, partial refund, ceiling
  + placed-order refusal, chargeback open/won, chargeback lost
  + duplicate, chargeback ceiling; 1 webhook: signed
  chargeback.opened + redelivery refused; 3 admin: page lists
  the opened chargeback, issue refund over HTTP, resolve won
  over HTTP). Suite **357 pass / 0 fail**; scaffold **163**.
  Next: P3-08 (settlement import and reconciliation).

## P3-08 — Settlement import and reconciliation — TESTED (2026-11-07)

- **Migration 0035** (`settlement_batches` + `settlement_lines`,
  RLS ENABLED + FORCED with org_isolation, grants to
  commerce_app): 3 new machine rows — settlement_batches NULL
  -> matched / variance, variance -> resolved. State total
  **157 -> 160**, asserted in NINE files (each breakdown now
  sums to 160).
- **`packages/commerce-core/src/settlements.mjs`**:
  `importSettlementBatch` is the single import path — it
  validates the batch (Zod schema + the PSP's own arithmetic:
  payout must equal captured - refunded - fees; rangeStart
  before rangeEnd; when lines are present they must sum to the
  batch totals), upserts it by (org, provider, batch_id), and
  reconciles it in the same transaction. A re-import updates
  the stored totals and re-runs the reconciliation instead of
  duplicating — our side may have moved since (a late refund).
  `computeOurTotals` is OUR side of the window: captured
  events, succeeded refunds, chargeback fees, and the count of
  captured events. `reconcileSettlementBatch` re-runs it later;
  `resolveSettlementVariance` resolves a variance by hand with
  a note (audited; a resolved batch is never re-reconciled
  automatically).
- **Line reconciliation**: each line is matched against our
  records — a capture line against the payment event (same
  provider event id + amount), a refund line against the
  refunds row (succeeded + same amount), a chargeback_fee line
  against the chargeback's fee. 'fee' / 'adjustment' lines
  (PSP processing fees) have no record on our side, so they
  reconcile as 'unverified' — they do not force a variance on
  their own, but they are shown. A batch is 'matched' only
  when every total delta is zero AND no line is unmatched.
- **Two honest limits, by design**: (1) the window is by OUR
  record time, while a PSP settles days later — a variance can
  mean "timing" rather than "wrong", and ops resolves it with
  a note; (2) no ledger posting here — the capture / refund /
  chargeback postings already exist (P3-05 / P3-07), and the
  payout is the net cash movement the bank statement confirms;
  posting it without the sale journals would double-count.
  Sale journals are P5-04.
- **Test provider**: `simulateSettlementBatch` (test-only,
  never via API) builds the batch the PSP *would* report for a
  window, from our own records — one line per captured event,
  one per succeeded refund, one per chargeback fee — with an
  `overrides` hook to tamper with the totals for variance
  tests. `listSettlements` still returns [] — the test PSP
  settles nothing, and that is a true report, not a stub.
- **Admin**: GET /admin/settlements (batches with deltas) +
  detail page (deltas + lines + resolve / re-reconcile forms) +
  POST /admin/settlements/generate (test settlement from our
  records) + POST /admin/settlements/import (a PSP report by
  hand, amounts in major units) + POST
  /admin/settlements/:id/resolve + POST
  /admin/settlements/:id/reconcile — all audited (actor
  `owner`).
- 8 tests green on real PG + real HTTP (5 module: migration
  drift + state total 160, simulated batch matched, tampered
  batch variance (totals + unmatched line) + bad arithmetic
  refused, re-import idempotent, late refund -> variance ->
  resolve locks it; 3 admin: page + forms, generate over HTTP
  reconciles clean, tampered import over HTTP -> variance ->
  resolve). Suite **365 pass / 0 fail**; scaffold **166**.
  Next: supplier adapter framework + capability matrix, then
  P5 analytics.

## Supplier adapter framework + capability matrix — TESTED (2026-11-07)

- **Migration 0036** (`supplier_capabilities`, RLS ENABLED +
  FORCED with org_isolation, grants to commerce_app): one row
  per (org, supplier, capability); scope is the verified
  coverage (countries + currencies); proof is the evidence
  (sandbox run id, docs URL, owner note) — never a credential.
  11 new machine rows — NULL -> unverified, unverified ->
  verified_sandbox / unsupported / failed, verified_sandbox ->
  verified_live / failed / unsupported, verified_live -> failed
  / unsupported, failed -> verified_sandbox, unsupported ->
  verified_sandbox. State total **160 -> 171**, asserted in
  ELEVEN files (each breakdown now sums to 171 — the grep this
  time used the CURRENT total, so the P3-07 drift test and the
  P3-08 drift test were both caught). The migration also
  extends the P1-02 suppliers.adapter CHECK to include 'test'
  (0002 is frozen once pushed, so the change lives here).
- **`packages/supplier/`** (new package, PSP pattern):
  `index.mjs` defines the thirteen-method contract (master plan
  §7.2: health, searchProducts, getProduct, getVariants,
  getAvailability, quoteFreight, getBalance, createOrder,
  payOrder, getOrderStatus, getTracking, cancelOrder,
  openDispute), the capability per method, `assertAdapterShape`,
  `createGatedAdapter` (every method first passes the gate),
  and `createSupplierAdapter` (only "test" exists — the eight
  named providers are KNOWN codes but have no adapter; asking
  for one throws `supplier_adapter_not_built`, never a fake
  adapter). `test-provider.mjs` is the deterministic reference
  adapter: a fixed catalog (2 products, 4 variants), fixed
  stock, fixed freight quotes, a fixed lifecycle, and
  createOrder idempotent on its idempotency key (a repeat call
  returns the SAME provider order — no second supplier order is
  ever created). `conformance.mjs` runs the contract (25 checks
  raw, 27 with the gate) and returns one result per behaviour.
- **The gate** (master plan §7.2 rule + §38.2): no method may be
  invoked unless its capability is verified_sandbox or
  verified_live for the specific account, country and currency.
  `requireCapability` (commerce-core) throws
  `capability_not_verified` otherwise, and honours the scope
  the verification covered. `createGatedSupplierAdapter` wires
  that gate into an adapter — callers MUST go through it. A
  timeout after a money action is UNKNOWN_EFFECT, not FAILED:
  the createOrder result carries `effect` ("created" |
  "unknown"); an unknown effect must be reconciled via
  getOrderStatus before any retry — the wrapper never retries a
  money call on its own. An adapter may be read-only and still
  drive sourcing; it must never be labelled
  full_auto_fulfillment.
- **commerce-core** (`supplier-capabilities.mjs`):
  `registerSupplier` (creates the supplier + one explicit
  'unverified' row per capability), `listSupplierCapabilities`
  (the full thirteen-row matrix), `walkCapability`
  (machine-edge-checked, records verified_at/verified_by on a
  verified move, audited), `requireCapability` (the gate),
  `createGatedSupplierAdapter` (the enforcement point).
- **Admin**: GET /admin/suppliers (register form: name +
  adapter) + detail page (the thirteen-row matrix with scope,
  proof, verified date; a walk form per capability; a
  "Run conformance + verify test adapter" button for the test
  adapter, which marks all thirteen capabilities
  verified_sandbox when the suite passes) + POST
  /admin/suppliers/register + POST
  /admin/suppliers/:id/capabilities + POST
  /admin/suppliers/:id/verify-test — all audited (actor
  `owner`).
- **Live adapters are BLOCKED_EXTERNAL** (they need supplier
  accounts). §38.3's remaining entities (provider versions,
  OAuth grants, connectivity logs, import jobs, catalog
  snapshots, variant mappings) land with the first live
  adapter, not as empty tables now. The fulfillment wiring
  (order.paid outbox -> gated adapter createOrder) is P4.
- 10 tests green (4 adapter: full conformance, gate, factory
  refusals, idempotency key required; 4 module: migration drift
  + state total 171, register seeds thirteen unverified, machine
  walk + refused jump to live, gate refuses / honours scope /
  lets a gated adapter through; 2 admin: register over HTTP,
  verify-test + hand walk over HTTP). Suite **373 pass / 0
  fail**; scaffold **173**. Next: P5 analytics.

## P5 analytics foundation (P5-01/02/04/05/06) — TESTED (2026-11-07)

- **Migration 0037** (`analytics_facts` + `order_margins` +
  `metric_definitions`, RLS ENABLED + FORCED with org_isolation,
  grants to commerce_app): facts are append-only, deduped by
  (org, source, source_event_id) — a re-delivery inserts nothing
  and is reported as a duplicate; margins are recomputed
  projections (one row per org + order); the definitions table
  holds only an org's own additions and overrides. **No machine
  rows — state total stays 171** (the drift test asserts exactly
  that).
- **P5-01 — canonical event taxonomy** (`analytics.mjs`
  ANALYTICS_EVENT_TYPES): twelve operational types (order_placed,
  order_paid, order_refunded, payment_captured, payment_failed,
  chargeback_opened, chargeback_resolved, settlement_imported,
  settlement_variance, settlement_resolved, supplier_registered,
  capability_verified) + two buyer-behaviour types (page_view,
  product_view) marked consent-gated and NOT IMPLEMENTED —
  recording one is refused with `analytics_event_not_implemented`.
  Operational events need no consent; they are the system's own
  records of what it did.
- **P5-02 — raw fact ingestion** (`recordAnalyticsEvent`):
  validates the type against the taxonomy, requires a source
  event id, flags late arrival (occurred more than 24h before
  receipt), and returns `{ duplicate: true }` on a re-delivery.
  A fact is never updated in place.
- **P5-04 — finance/payment/supplier fact projections**
  (`computeOrderMargin`): per-order realized margin from real
  records only — captured intents, succeeded refunds,
  lost/accepted chargebacks (+ fees), the primary supplier offer
  per variant, the order's freight + tax, and the PSP fees the
  settlement lines report for the order's capture events. **The
  P5-12 rule — unknown != zero**: any input with no record makes
  the margin NULL and the row 'partial' (a PSP that has not
  reported yet is unknown, not zero; a settlement line with fee 0
  is a known zero). An offer in another currency is unknown, not
  converted by guess (FX conversion of supplier cost is a P5-05
  follow-up). The lineage lists the intent, refund, chargeback,
  offer and settlement-line ids behind every input, plus what is
  missing.
- **P5-05 — dimension/metric registry** (`METRIC_DEFINITIONS` in
  code + `listMetrics` merging org rows): nine canonical metrics
  (revenue, orders_paid, average_order_value, refund_rate,
  chargeback_rate, realized_margin, margin_rate,
  settlements_matched, settlements_variance), each with its unit
  and zero-denominator rule. Definitions live in code so an org
  created after the migration sees them too.
- **P5-06 — executive dashboard** (`getExecutiveDashboard` +
  /admin/analytics): revenue, orders paid, average order value,
  refund and chargeback rates, realized margin + margin rate
  (complete margins only, partial rows counted separately so the
  unknown is visible), settlements matched/variance, and a
  per-order drilldown to /admin/analytics/orders/:id (margin
  detail with every input and its lineage). Everything is
  computed live from real records for the window — margins are
  recomputed before aggregating, never read stale. Rates are
  zero when their denominator is zero.
- 9 tests green (7 module: drift + state total 171, taxonomy
  refusals + dedup + late flag, complete margin 1998, partial
  margin NULL, refund reflected + dashboard aggregates,
  empty-window zero rates, nine canonical metrics; 2 admin:
  dashboard renders real numbers, margin detail shows inputs).
  Suite **382 pass / 0 fail**; scaffold **176**. Remaining
  P5: P5-03 funnel instrumentation, P5-07..P5-13 reports.

## Phase 4 v1 — AI Business Manager — TESTED (2026-11-07)

- **Migration 0038** (8 tables, RLS ENABLED + FORCED with
  org_isolation, grants to commerce_app): ai_agents (20
  departments, CHECK), ai_policies (authority mode + limits),
  ai_opportunities (source, title, scores), ai_action_plans
  (steps JSONB), ai_executions (plan FK, step index/kind, state,
  attempts, idempotency key UNIQUE per org), ai_approvals
  (execution FK, action, risk, summary, decided by/at),
  ai_financial_snapshots (period, currency, revenue, orders,
  margin, refund rate), ai_alerts (trigger, severity, status).
  33 new machine rows — state total **171 -> 204**, asserted in
  THIRTEEN files (the grep this time used the CURRENT total, and
  the breakdown strings were repaired twice — a stale literal in
  the message hides the real expected value). The remaining §8
  tables (ai_memories, ai_experiments, ai_events) are v2.
- **Authority modes** (design §3, launch = Supervised
  Autonomy): Observe Only refuses every plan (`ai_observe_only`);
  Supervised Autonomy runs low-risk steps automatically and
  holds money steps (set_price, launch_ad,
  place_supplier_order) for an approved approval; Bounded
  Autonomy runs money steps inside the policy limits (price
  within bounds, ad budget within the daily cap, supplier on the
  approved list, destination in the allowed regions) and sends
  anything outside to approval. Never full unlimited access.
- **The workflow engine** (`executePlan`): a plan must be
  approved; it walks to executing, then runs each step through
  an ai_executions row keyed `plan:<id>:step:<i>` — a re-run
  replays succeeded steps instead of re-executing them (proven:
  the alert step was created exactly once across two runs), and
  a failed plan walks back to approved for a retry after the
  owner approves. A money step without an approval in
  supervised mode fails with `approval_required` AND creates the
  pending approval — the owner decides it, then the plan runs.
- **Step handlers are deterministic**: create_draft_listing
  writes an ai_contents draft (never published); pause_ad_campaign
  pauses a campaign; create_alert opens an alert; set_price
  updates a variant price; launch_ad creates a campaign that
  starts PAUSED (it never spends on its own); place_supplier_order
  goes through the capability gate — a plan with an unverified
  createOrder is refused AT CREATION (`capability_not_verified`),
  and the gated adapter runs the order (proven end-to-end with
  the test adapter, effect "created").
- **Financial snapshots are deterministic**
  (`takeFinancialSnapshot`): computed from the P5 dashboard for
  the period — revenue, orders, realized margin, refund rate —
  never generated by a model. The command center
  (`getCommandCenter`) counts active agents, open/approved
  opportunities, pending approvals, open/critical alerts, the
  latest snapshot and the recent executions.
- **Admin** (/admin/ai): command center (authority mode,
  latest snapshot, approvals waiting, open alerts,
  opportunities, recent executions) + /admin/ai/policies
  (authority mode + limits form) + opportunity/plan/approval/
  alert detail pages with approve/run/decide/acknowledge/resolve
  actions — all audited (actor `owner` for decisions, `ai_ceo`
  for plan runs). The 23 `/ai/*` top-level pages from the design
  doc are v2 — the manager lives under /admin for now, the same
  pattern as every other admin surface.
- 10 tests green (8 module: drift + state total 204, agents +
  policy, opportunity machine, the supervised approval gate +
  no double-execution, bounded limits + observe-only, a snapshot
  computed from real records, command-center counts, alert
  lifecycle; 2 admin: command center renders, policy saves +
  approval decided over HTTP). Suite **392 pass / 0 fail**;
  scaffold **179**. Remaining: v2 (Business Memory,
  Opportunity Radar, Experimentation Lab, the 23 /ai/* pages),
  then Phase 5 hardening (kill switch, rollback drills).

## Phase 5 — P8 hardening + staging deploy — TESTED + DEPLOYED (2026-11-07)

- **P8-02 CSRF (closes the carried gap)**: `apps/storefront/src/csrf.mjs`
  — the token is an HMAC of the owner session token under
  CSRF_SECRET (bound to the session, no DB column, unforgeable
  without the secret). server.mjs injects it into every admin
  POST form at render time (a regex on the returned HTML — 57
  forms, one place, no page function changed); handleAdmin
  validates it before ANY dispatch (missing secret = 500 fail
  closed, wrong token = 403). 4 new tests (3 module: deterministic,
  wrong-session/tampered/wrong-secret refused, missing secret throws;
  1 HTTP: a POST without the token and one with a wrong token are
  403 and write no audit row). All 14 admin-POST test files inject
  the token in their request helper. The cart/checkout forms are
  the follow-up (they carry the cart session token, which can bind
  a token the same way).
- **P8-04 dependency policy**: `npm audit --audit-level=high` runs
  in CI (commit c1969a84, CI green — no HIGH/CRITICAL advisory).
  The audit endpoint is blocked by this VM's egress proxy, so the
  local run cannot verify it; GitHub Actions reaches the registry
  directly, and the CI run is the gate.
- **P8-01 staging IaC**: Dockerfile (one image, SERVICE picks
  storefront/api/migrate) + `scripts/migrate.mjs` (applies the 38
  migrations in order, records each in schema_migrations, a re-run
  is a no-op — tested: 38 applied, second run 0 applied) +
  `scripts/deploy-staging.sh` (idempotent: Artifact Registry repo,
  Cloud SQL db-f1-micro 10 GB SSD asia-south1 with automated
  backups + PITR, DB + user, secrets in Secret Manager, Cloud
  Build image, migrations as a Cloud Run Job, both services
  scale-to-zero) + `scripts/smoke-staging.sh` + `scripts/load-smoke.mjs`
  + `scripts/rollback-staging.sh` (P8-05). Deployed:
  storefront https://commerce-staging-storefront-2hgwuc7hhq-el.a.run.app
  (revision 00003-9ms), api https://commerce-staging-api-2hgwuc7hhq-el.a.run.app
  (revision 00002-bgh). Smoke green (storefront /health 200,
  /admin without a session 404, api /health 200). Load smoke: 100
  requests, 10 concurrent, 0 failures, p50 1453 ms / p95 3754 ms
  (cold starts + db-f1-micro; inside the 5 s budget). Rollback
  drill proven: traffic shifted 00003 -> 00002 (serving), then
  back to 00003, smoke green again. Cost: ~$11/month for the
  Cloud SQL instance — the only recurring cost; Cloud Run and
  Cloud Build sit inside their free tiers at this volume.
- **Three deploy bugs, all fixed with regression cover**: (1) the
  jobs create flag is `--set-cloudsql-instances`, not
  `--add-cloudsql-instances` (the AGENTS.md lesson, re-learned);
  (2) the storefront entry point compared checkDb's `{ ok: true }`
  object to the string `"ok"` and exited at every startup — the
  suite never ran the entry point, so a new test spawns both entry
  points for real (`tests/entrypoint.test.mjs`); (3) Cloud Run's
  frontend intercepts `/healthz` and answers its own 404 before
  the container sees the request (proven on both services) — the
  storefront health endpoint is now `/health`, like the API.
- **Still BLOCKED_EXTERNAL (P8-07..12)**: live PSP + supplier
  account verification, the authorized live order pilot, returns/
  refund/delivery verification, one-store production autonomy,
  +2 stores, 30-day monitoring — all need Harshal's accounts,
  keys or explicit yes. Nothing live spends money: every money
  switch in config defaults OFF.
- Suite **399 pass / 0 fail**; scaffold **191**. Commits:
  CSRF+CI `c1969a84`, deploy kit `2c36d135`, jobs flag fix
  `e4f390f8`, entry-point fix `68d8d585`, /health rename
  `81f2e7b8` — all CI green.

## P5-03 funnel instrumentation + P5-07/08/09/12 reports — TESTED (2026-11-07)

- **P5-03**: the taxonomy gains three operational funnel events
  (`cart_created`, `cart_item_added`, `checkout_started`) — the
  same line as `order_placed`: the system's own transaction
  records, not passive browsing. `recordEventSafe` (funnel.mjs)
  records behind a SAVEPOINT inside the caller's transaction, so
  a recording failure never aborts the cart, checkout or order;
  the gap it leaves is exactly what `reconcileFunnel` reports.
  Wired: cart add / checkout start (storefront cart.mjs, orgId
  passed from the call sites), placeOrder (`order_placed`),
  confirmPaidOrder (`order_paid`, fresh transition only),
  issueRefund / chargebacks, settlement import/resolve, the PSP
  webhook's captured/failed transitions, supplier register /
  capability verify. `getFunnel` counts DISTINCT carts,
  checkouts and orders per step with conversion rates
  (zero denominator -> 0); `product_view` stays unknown with
  the consent reason stated. `reconcileFunnel` compares each
  step's events against its source records (cart_items,
  checkout_sessions, merchant_orders) and lists up to 5 record
  ids without an event.
- **P5-07 product report**: per variant — units (quantity, not
  lines), revenue, supplier name, and a *contribution* (revenue
  less the primary offer). Freight, tax and PSP fees live at
  order level and are never allocated to a variant; a variant
  with no primary offer (or one in another currency) is unknown,
  never zero. Fulfillment counts by status + orders without any
  fulfillment.
- **P5-08 finance report**: per PSP provider — captured minor
  and count; refunded and lost/accepted chargebacks (amount +
  fees); settlements with expected payout vs payout difference;
  realized margin from complete rows only, partial rows counted.
- **P5-09 cohorts + campaigns**: cohorts by first-order month
  (customers, repeat customers, repeat rate, orders, revenue);
  campaigns from ad_metrics (CTR null without impressions, ROAS
  null without spend); SEO has no source connected and says so.
- **P5-12 data quality**: five monitors — late facts (24h),
  partial margins, open settlement variances (breach), orphaned
  order_paid events (breach), stale event types (24h). A breach
  opens one ai_alert per trigger, deduped while it stays open.
- **Admin**: /admin/analytics/funnel, /products, /finance,
  /cohorts, /quality (with a Run-checks POST that opens alerts
  and audits the run), linked from the analytics dashboard.
- **Bugs found by the tests (all fixed)**: placeOrder recorded
  `order_placed` before `priced` was initialized (a ReferenceError
  that 400'd every placement — the funnel test caught it);
  merchant_orders has no org_id column (the org comes via
  stores); supplier_offers has no supplier_id (via
  supplier_products); product-report units must sum quantities,
  not count lines; state machines refuse direct inserts at a
  non-initial status (seed with the initial status, then walk).
- Suite **409 pass / 0 fail**; scaffold **191**. Commit
  `91452736`, CI green.

## P5-10 custom reports + safe exports — TESTED (2026-11-07)

- **Migration 0039** (`custom_reports`, RLS FORCED): a saved
  definition — name, kind, config JSONB (columns). No machine
  rows: the state total stays 204. Suite total is now 39
  migrations.
- **`exports.mjs`**: `createCustomReport` (upsert by (org, name)),
  `listCustomReports`, `getCustomReport`, `deleteCustomReport`;
  `pivotRows` (rowKey/colKey/valueKey — a missing combination is
  null, never zero); `exportReport` (re-runs the base report live,
  applies the saved column selection, renders CSV/JSON/XLSX/PDF
  and returns the bytes + a SHA-256 + a manifest). The XLSX
  writer is a real zip (STORED entries, hand-rolled CRC-32);
  the PDF writer is a minimal text PDF with a real xref table.
  No export carries buyer PII — none of the base reports has a
  customer email column to leak, and the test proves it for all
  six kinds.
- **Admin**: /admin/analytics/custom (list + create), /admin/
  analytics/custom/:id (detail + the four download links),
  /admin/analytics/export (the download — server.mjs gained a
  `bytes` branch in the admin result handling, with a
  content-disposition and the export's own content type).
- **Bugs found by the tests (all fixed)**: a literal NUL byte
  slipped into exports.mjs from a template separator (grep said
  "binary file" — replaced with an explicit "\u0000"); the admin
  pages used three helper names that do not exist
  (`orgDisplayName`, `adminNav`, `formatMinor`) — the real ones
  are `getOrgName`, a plain breadcrumb link, and a local `fmt`;
  the migrate test asserted "38 total/applied" and is now 39.

## P5-11 AI dashboard — TESTED (2026-11-07)

- **`ai-dashboard.mjs`**: cost by kind and provider from
  ai_jobs.cost_minor (known total + the count of jobs without a
  cost, stated as unknown); executions by step kind and state
  with attempt totals; plans and opportunities by status; the
  trace (execution -> plan -> opportunity title, 20 most recent);
  forecast vs actual (forecast only from scores'
  expected_value_minor, actual always null with the reason);
  experiments: `not_built` with the v2 note.
- **Admin**: /admin/analytics/ai, linked from the analytics
  dashboard and from the AI command center's reports.

## P5-13 report screens — TESTED (2026-11-07)

- One inventory test GETs all 10 analytics screens and asserts
  200 + the mobile viewport meta + no buyer email in the body;
  a second test creates a saved report, opens its detail page,
  downloads its CSV (attachment + the real rows), and proves a
  missing session and another org's owner both get the generic
  404. Suite **417 pass / 0 fail**; scaffold **191**.

## P8-06 signed CI/CD + canary — TESTED LIVE (2026-11-07)

- **GCP**: service account `commerce-staging-deployer`
  (run.admin, artifactregistry.writer, secretmanager.
  secretAccessor; serviceAccountUser on the runtime compute SA,
  set via the IAM REST API because the VM's egress proxy drops
  the Content-length header on that gcloud call — 411); WIF
  pool `github-actions` + OIDC provider `github`
  (issuer token.actions.githubusercontent.com, attribute
  condition: this repo AND refs/heads/main); the SA trusts the
  principalSet for the repo.
- **Workflow** `.github/workflows/deploy-staging.yml`: test gate
  (npm ci + check + test on the same Postgres service CI uses),
  WIF auth, docker build + push, cosign sign (keyless) +
  verify (certificate identity pinned to this workflow on main),
  `scripts/deploy-staging-canary.sh`, then the live smoke.
- **Canary script**: migrations via the existing job, deploy
  --no-traffic, tag `canary` + 10% traffic, smoke the tag URL
  (storefront /health 200 + /admin without a session 404; api
  /health 200), promote to 100% or roll back to the previous
  revision. The tag URL is proven: `https://canary---<service>-
  <hash>.a.run.app` serves exactly that revision. A tag
  experiment during the build accidentally set the serving
  revision to 0% — restored to 100% and the smoke re-run green;
  the script never uses `--to-revisions X=0` on its own.
- **Live proof**: image `app:ac195457...`, storefront
  00005-4sl + api 00004-ggs at 100%, smoke green, migration
  0039 applied.

## Phase 4 v2 — Business Memory, Radar, Lab, Risk, 23 pages — TESTED (2026-11-07)

- **Migration 0040** (ai_memories, ai_experiments, ai_experiment_outcomes;
  RLS FORCED): 5 new machine rows (ai_experiments draft/running/
  concluded/cancelled) — the state total is now **209**; migrations
  now **40**. The 14 test files that asserted the 204 total were
  updated to 209 with the 0040 rows named in the accounting string.
- **`ai-memory.mjs`**: recordMemory (kind CHECK, a source is
  required, confidence 0-100), recallMemories (by kind/store/
  min-confidence, expired never returned), forgetMemory.
- **`ai-experiments.mjs`**: create/transition/recordOutcome/
  concludeExperiment + getExperiment. The conclusion is computed
  from the observed outcomes: below 100 visitors per variant no
  winner is named; otherwise the higher observed rate wins, with
  both rates, both sample sizes and the difference in the result.
  `walkMachine` is now exported from ai-manager.mjs so the lab
  can walk the same state machine.
- **`ai-radar.mjs`**: scanOpportunities — R1/R2/R3/R4 as above,
  deduped by source while an opportunity is open. The campaign
  window is day-aligned (the DATE-dated metrics trap: a ±1h
  window excludes today's row — found by the test, fixed in the
  module, not the test). R2 is one row per product + competitor,
  not one per variant. The R1 campaign link is a name heuristic
  and is stated as one.
- **`ai-risk.mjs`**: assessRisk + fireRiskAlerts. Thresholds are
  documented in the module; the overall score is the worst area.
- **Admin**: all 23 pages under /admin/ai/<slug> (one dispatcher,
  one renderer per page), the experiment detail page, and the POST
  routes for the Radar run, the risk run, memory create and the
  experiment lifecycle. The command center now links the sections.
  The health page reads schema_migrations only when the table
  exists (the test database applies the files directly — a missing
  table is stated, not invented).
- **Tests**: ai-v2.test.mjs (4) + ai-pages.test.mjs (3). Suite
  **424 pass / 0 fail**; scaffold **191**.

## Phase 4 v2.1 — orchestration, workflows, registry, True Profit, decisions, brief — TESTED (2026-11-07)

- **Migration 0041** (ai_events, ai_workflows, ai_integrations,
  ai_decisions; RLS FORCED): 6 new machine rows (ai_workflows) —
  the state total is now **215**; migrations now **41**. The 14
  test files that asserted the 209 total were updated to 215.
- **`ai-orchestration.mjs`**: publishAgentEvent (department must
  be one of the 20), routeAgentEvent (risk -> alert, opportunity
  -> opportunity, capability check -> a request, anything else ->
  logged only), routeUnprocessedEvents, handoffStep (two different
  known departments + a reason + an audit entry), getAgentConver-
  sation. The routing is deterministic — the CEO does not invent
  a score; an opportunity from an event carries the event's own
  payload as its score inputs.
- **`ai-workflows.mjs`**: createWorkflow (a money action is
  refused at creation; an unknown operator or metric is refused),
  transitionWorkflow, runWorkflow (conditions evaluated against
  the live finance/campaign/quality/risk/supplier numbers; a
  condition that does not hold runs nothing; a blocked metric is
  reported, not guessed).
- **`ai-integrations.mjs`**: registerIntegration (upsert by
  (org, name)), listIntegrations, checkIntegration (only the
  three test/local kinds run a live check; a credential-gated
  kind is needs_credential, an unconfigured one is
  not_configured), seedRegistry (the 8 real connections).
- **`ai-profit.mjs`**: getTrueProfit + getBreakEvenAdCost.
- **`ai-decisions.mjs`**: recordDecision (evidence required),
  setDecisionOutcome, listDecisions. executePlan now records a
  decision per succeeded step (the hook defaults the department
  to ai_ceo — the step has no department field, and "CEO" is not
  a department id; the first version of the hook used "CEO" and
  would have failed every step).
- **`ai-brief.mjs`**: getMorningBrief (yesterday in UTC, with an
  optional asOf so a brief for a past date can be recomputed).
  A missing currency in the first version made the dashboard
  return zero orders — caught by the test, fixed in the module.
- **Admin**: the workflows page gained the workflow list + create
  form + detail page; the connectors page gained the registry
  (seed + per-integration check); the decisions page gained the
  decision records + confirm/reverse; the reports page gained the
  morning brief; the finance page gained True Profit + break-even;
  the activity page gained the agent conversation + publish form
  + route-all. POST routes for all of them.
- **Tests**: ai-v21.test.mjs (4) + ai-pages.test.mjs (+1). The
  profit test caught two real gaps: a margin without a settlement
  line is partial (the test now seeds withSettlement), and the
  payment_events table is append-only (the brief test reads "as
  of" tomorrow instead of rewriting history). Suite **429 pass /
  0 fail**; scaffold **191**.

## Phase 4 v2.2 — Authority & Budget depth, Cash Flow depth, 9-step launch flow — TESTED (2026-11-07)

- **Migration 0042** (ai_budget_checks, ai_cashflow_snapshots,
  ai_launch_flows; RLS FORCED): 7 new machine rows
  (ai_launch_flows) — the state total is now **222**; migrations
  now **42**. The 14 test files that asserted the 215 total were
  updated to 222.
- **`ai-budgets.mjs`**: checkBudgetBurn (the policy's daily cap
  vs the actual spend, recorded append-only), checkMarginFloor
  (cost from the primary offer, floor = cost x (1 + floor bps),
  passes null when the cost is unknown), enforceMarginFloorForPlan
  (hooked into createActionPlan — a set_price step below the
  floor refuses the plan at creation), listBudgetChecks.
- **`ai-cashflow.mjs`**: getCashFlow (expected vs received,
  cash, daily burn, runway — null when there is no burn or the
  cash is not positive), listCashFlowSnapshots. The runway is
  cash / daily burn in whole days.
- **`ai-launch.mjs`**: createLaunchFlow (the 9 steps, all
  pending), getLaunchFlow, transitionLaunchFlow, runLaunchStep
  (one step, with the step's own result saved + an audit entry),
  runLaunchFlow (all remaining steps in order; a failure is
  RETURNED, not thrown — throwing would roll the transaction back
  and the flow would still say "running" with no record of what
  happened; the test caught this). Step 7 is the only autonomous
  path and needs Bounded Autonomy + every variant above the
  floor; anything else opens an alert and records "needs the
  owner's yes". Step 5 needs a product. The supplier step reads
  the capability matrix per supplier (listSuppliers has no
  capabilities field — the first version read it and crashed).
- **Admin**: the launches page gained the launch-flow list +
  create form + detail page with the 9 steps; the settings page
  gained the budget burn + check history; the finance page gained
  the cash-flow snapshots. POST routes for create/start/pause/
  cancel/run, budget check, cash-flow snapshot.
- **Tests**: ai-v22.test.mjs (3) + ai-pages.test.mjs (+1). The
  budget test caught the margin-floor hook's real shape (the
  floor needs a settlement line for a complete margin, and the
  test seeds withSettlement); the launch test caught the Radar's
  return shape (created is a list, not a count) and the
  transaction-rollback trap above. Suite **433 pass / 0 fail**;
  scaffold **191**.
