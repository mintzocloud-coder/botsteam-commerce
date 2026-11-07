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
