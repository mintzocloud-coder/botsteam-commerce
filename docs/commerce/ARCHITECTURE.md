# ARCHITECTURE.md — Autonomous Commerce V2

Source: Master Spec MUSE-DS-COMMERCE-MASTER-001 (§0.3, §16.3, §23–25) and
Master Plan V2 (`MASTER_PLAN_V2.md`). Status: 2026-11-07 (P3-03 TESTED).

## 1. Shape
Monorepo, Node 24, framework-free HTTP servers, PostgreSQL 16, Drizzle
(schema mirror only — migrations are hand-written SQL), Zod validation.
No Shopify/WooCommerce/AutoDS/white-label builder at runtime. No SaaS /
subscription business — the platform is internal-only (owner-operated).

```
botsteam-commerce/
  apps/api/          Owner + storefront-facing API (29 OpenAPI paths)
  apps/storefront/   Server-rendered customer storefront (HTML, no client JS framework)
  packages/commerce-core/  Migrations, Drizzle schema, domain logic (pricing, sessions,
                             policy, budget, ledger, trace, validation, db-setup)
  packages/psp/      PSP provider interface + test-mode adapter (P3-01)
  packages/config/   Typed env config, fail-closed money rules
  packages/db/       Pool, health check, transactions, fixtures
  scripts/           check-scaffold.mjs (111 required files)
  docs/commerce/     This doc set (FEATURE_MATRIX is the coverage source of truth)
```

## 2. Tenancy and isolation
- One `organizations` row per tenant; every tenant table carries `org_id`
  (or resolves it via a join, e.g. payment_intents → order → store).
- Row Level Security ENABLED + FORCED on tenant tables; one
  `org_isolation` policy per table on transaction-local `app.org_id`.
  Unset org = sees nothing (fail-closed).
- PostgreSQL superusers bypass RLS even when FORCED — all tests and the
  API run as the non-superuser `commerce_app`; migrations run as the
  owner `commerce_test` (local) / `postgres` (CI).
- Deliberate exceptions (documented, not accidents):
  - `domains` and `payment_intent_refs`: RLS enabled, NOT forced — the
    table owner bypasses non-forced RLS, so a SECURITY DEFINER resolver
    can read them before org context exists (P2-01, P3-03/ADR-008).
  - `owner_sessions` / `customer_sessions`: enabled, NOT forced — the
    session token is the credential that discovers the org (P1-07).
- A SECURITY DEFINER resolver can NEVER read a FORCED table — verified
  live (P3-03): only superusers bypass forced RLS; `row_security=off`
  is a superuser-only escape. Unauthenticated resolution goes through
  a dedicated non-forced lookup table (ref pattern) or the request
  carries the org (session token).

## 3. Money
- Integer minor units everywhere; no floats for money. Currency is
  always carried with the amount. FX is pinned at entry time
  (P1-06 ledger: balance enforced per currency per journal at COMMIT).
- Checkout pricing is authoritative server-side (P3-02/ADR-007):
  `priceCheckout` recomputes from DB lines cross-checked against
  immutable variant quotes; the client can never supply a price.
- Payment state is server-verified only: `isPaidState` = captured /
  succeeded; authorized is NOT paid (P3-01). Webhooks verify HMAC on
  the raw body and apply only clean events (P3-03/ADR-008).

## 4. State machines
Table-driven (`state_transitions`; NULL from_status = initial). A
trigger enforces INSERT + UPDATE. Grand total 88 (P3-01). Adding a
machine updates the five asserting test files (budget, journal, theme,
vault, revisions). Price quotes are IMMUTABLE (trigger). Totals are
trigger-maintained; the app never writes them.

## 5. API
- Framework-free Node http. Writes are POST by convention (P3-02 added
  the first DELETEs; P3-03 added raw-body reading for the webhook
  route only). Bodies are read for POST only; DELETE carries none.
- Error mapping: 23505→409, 23503→400, 23514→400, 42501→403, P0001
  patterns in fixed order (budget/kill-switch/illegal-transition→409
  before does-not-exist→404). Cross-org reads are 404s; customers
  are 403 on owner routes.
- Every new route needs a PARAM_NAMES entry in `router.mjs` and an
  OpenAPI entry; the contract test pins router ↔ OpenAPI agreement.
- Auth: Bearer <redacted> owner sessions (hashes only); guest cart by
  cart_token cookie (hash only in DB, store-scoped, 24h); customer
  sessions 30 days (HttpOnly SameSite=Lax cookie).
- One span per authenticated request, recorded BEFORE the response
  (P1-12 trace). Anonymous requests get a header trace id, no span.

## 6. Storefront
- Server-rendered HTML (no client framework). Every DB/request value
  goes through `escapeHtml` (apostrophes render as `&#39;` — text
  assertions must match the escaped form).
- Routing: verified domain → store (P2-01 resolver); unverified/unknown
  host → 404, never a default store. `/preview/:storeId/...` renders
  a store before DNS, proved by an owner_session cookie.
- Pages publish FIRST, then the revision snapshots them (P2-11/12).
  Themes are data: tokens merge over defaults at render (empty/partial
  themes are real data).
- SEO: canonicals, sitemap/robots, JSON-LD (WebSite + Product),
  redirects (301/302), noindex rules (P2-10). Cache: public GETs
  `public, max-age=60` + `Vary: Host`; sitemap/robots 3600.

## 7. Suppliers / PSP (interfaces, not live connections)
- Supplier schema exists (suppliers, supplier_products, offers,
  purchases); no live connector — P4, BLOCKED_EXTERNAL on the first
  supplier account. Capability matrix: PROVIDER_GATES.md.
- PSP: interface + test adapter (P3-01). Real Razorpay/Stripe adapters
  are P3-04, BLOCKED_EXTERNAL on test keys (owner: keys later).

## 8. AI / automation (planned, P6)
Governance primitives already exist: policy engine (P1-08, fail-closed,
first-match), budgets + kill switch (P1-09, brake beats any allow),
audit journal (P1-05), trace (P1-12), outbox (P1-05). Agents,
orchestrator, control center UI and the autonomous loop are NOT built.

## 9. What is NOT here (honest limits)
No admin UI (API only). No CDN. No staging/production deployment yet
(local + CI only). No CSRF tokens on cart forms (SameSite=Lax is the
mitigation). No MFA. No rate limits. No browser E2E / a11y / load
tests. See KNOWN_GAPS.md.
