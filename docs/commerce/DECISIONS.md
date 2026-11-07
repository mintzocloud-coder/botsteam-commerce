# Decisions (ADRs)

## ADR-001 — Separate repository (2026-11-07, owner)
**Decision:** Build Commerce V2 in a NEW private repo `mintzocloud-coder/botsteam-commerce`, completely separate from `mintzocloud-coder/botsteam`.
**Context:** Master plan §37 says build in the existing BotsTeam repo. Owner overrode on 2026-11-07 09:10 IST: "Naya alag repo banao".
**Consequences:** BotsTeam repo stays untouched by this work; reuse is by deliberate copy of proven modules, not by shared tree. PR #3 / PRD branch remain reference only.

## ADR-002 — No Shopify / WooCommerce / AutoDS / SaaS (2026-11-07, owner, from master plan §0)
First-party storefronts, website builder, admin, catalog, cart, checkout, orders, ledger, tracking, analytics — all owned code. No subscription business; the product operates only the owner's own brands/stores.

## ADR-003 — Stack: TypeScript monolith + Temporal + Drizzle/Postgres (2026-11-07, master plan §3.2)
Well-modularized TypeScript monolith + durable async workers; Next.js SSR storefront; Node 24; Zod contracts; Drizzle migrations; Postgres transactions; server-only pricing/payment trust boundary. Split services only when load/ownership needs warrant it.

## ADR-004 — `packages/commerce` name is taken (2026-11-07, verified)
The BotsTeam repo's `packages/commerce` is legacy Telegram/listing tooling. The new commerce OS must use a distinct package/service home. Exact home decided in P0-04; do not overwrite or import that legacy package as the commerce core.

## ADR-005 — Money is fail-closed (2026-11-07, master plan §0, §10.5)
No spend, funding, live purchase, real ad, or production commerce without explicit owner-approved limits + documented authorization. Unconfigured budget = blocked. Emergency pause works independently of AI.
