# BotsTeam Autonomous Commerce V2

Private, owner-operated, first-party multi-store AI dropshipping business OS.

- **No Shopify, WooCommerce, AutoDS, white-labeled store builder, or hosted ecommerce backend.** Our own storefronts, website builder, admin, catalog, cart, checkout orchestration, orders, accounting ledger, tracking and analytics.
- **No SaaS / subscription business.** This product exists only to operate the owner's own brands, stores and dropshipping businesses. No tenant-facing subscription plans or third-party store sign-ups.
- **Proactive AI CEO.** Discovers opportunities, sources products, calculates delivered cost/profit, chooses a store, delegates to agents, builds/publishes, optimizes, handles orders and proactively reports — without daily owner commands.
- **Universal multi-supplier hub.** CJ is one optional adapter, not the provider. Doba, Printful, Printify, BigBuy, HyperSKU, EPROLO, Zendrop + any owner-supplied supplier URL, via official API / OAuth / MCP / EDI / feed / permitted browser assist / manual fallback.
- **Payment gateways allowed** (licensed PSP: Razorpay / Stripe). No customer card data stored; PSP-hosted payment components only.

## Status

**P0 — in progress (2026-11-07).** This repo was created separately from `mintzocloud-coder/botsteam` on the owner's order ("pura alag hi develop karna hai", 7 Nov 2026). The BotsTeam repo is the reference base for reuse — it is NOT this repo's upstream.

- Master execution spec: [`docs/commerce/MASTER_PLAN_V2.md`](docs/commerce/MASTER_PLAN_V2.md) (38 sections, P0–P8 backlog, gates G0–G12). That file is the acceptance contract.
- Prior product spec (proposal, on the BotsTeam repo's draft PR #3 branch): [`docs/private-commerce/PRIVATE_AUTONOMOUS_COMMERCE_PRD.md`](docs/private-commerce/PRIVATE_AUTONOMOUS_COMMERCE_PRD.md).
- Live status: [`docs/commerce/IMPLEMENTATION_STATUS.md`](docs/commerce/IMPLEMENTATION_STATUS.md). Nothing here is production-ready until gates G0–G12 pass with evidence.

## Money rules (non-negotiable)

No spend, wallet funding, live purchases, real ads, or production commerce without explicit owner-approved limits and documented authorization. Supplier / PSP accounts are external blockers, not software completion. Never commit secrets; see `.env.example`.

## Verify

```sh
node --version   # >= 24
npm ci --ignore-scripts
npm run check
npm test
```

## Stack (per master plan §3.2)

TypeScript monolith + durable workers (Temporal), Next.js storefront, Drizzle ORM + PostgreSQL, Zod contracts. No second incompatible stack without an ADR in [`docs/commerce/DECISIONS.md`](docs/commerce/DECISIONS.md).
