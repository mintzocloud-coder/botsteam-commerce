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

## ADR-006 — Commerce package home + monorepo layout (2026-11-07, P0-04)
**Decision:** The commerce OS core lives in new packages, never in a
`packages/commerce` directory (ADR-004 collision) and never as a copy of the
legacy Telegram/listing tree.
- `packages/commerce-core` — pure domain: Zod schemas, order/payment/supplier
  state machines, money/ledger math, policy types. No I/O, no framework deps
  except Zod. (P1)
- `packages/config` — typed environment config, fail-closed money defaults
  (built in P0-09).
- `packages/supplier-hub` — provider-neutral adapter SDK + capability
  registry (P4).
- `packages/ai-ceo` — agent orchestration + decision ledger (P6).
- `packages/analytics` — event taxonomy + metric definitions (P5).
- `services/api` — HTTP commerce API (P1-11, P2/P3).
- `services/workers` — Temporal workflows (P1/P6).
- `apps/storefront` — Next.js storefront (P2). `apps/owner` — owner console
  (P6/P7). No generic `apps/web`.
**Dependency rules (enforced by a lint script in P1, CI-gated):**
commerce-core and config depend on no internal package; supplier-hub, ai-ceo
and analytics depend only on commerce-core + config; services depend on
packages; apps reach services only through HTTP contracts (never direct DB,
never service internals); no cycles; no imports from the legacy BotsTeam repo.
See `DEPENDENCY_GRAPH.md`.

## ADR-007 — Server-side pricing trust boundary (2026-11-07, P3-02)
**Decision:** The price a customer pays is computed server-side only.
`priceCheckout` takes a checkout id + destination country and derives
everything from the DB: line prices cross-checked against immutable
variant quotes, freight from the store's shipping rule, tax from the
store's tax rule. There is no input anywhere for a client-supplied
price, freight, tax or total. The quote is tamper-evident (SHA-256
over the canonical inputs) and `verifyQuote` re-checks it before any
capture (P3-05).
**Context:** Master plan §8.4 + F08/F22: only enabled markets accept
checkout; tax via versioned rules, never a hard-coded flat 0%.
**Consequences:** A country with no shipping rule is not shippable
(fail-closed). A missing tax rule is 0 tax with tax_rule_id NULL on
the quote — auditable absence, not a silent global 0%; P3-09 adds
legally-reviewed defaults. A shipping rule's currency must equal the
store's currency. Rule changes are delete + recreate (no
effective-dating in v1). The checkout page shows the lines subtotal;
the priced total appears on the confirmation (the receipt) until
P3-04 adds a pre-place preview.

## ADR-008 — Webhook inbox: verify, record, apply-only-if-clean (2026-11-07, P3-03)
**Decision:** POST /webhooks/psp/:provider is the API's one
unauthenticated route. The provider's HMAC is verified on the
unaltered raw body (P3-01 primitive) before the body is parsed.
Every verified event is recorded in payment_events; it is applied
to the intent machine only when its type drives a legal transition
from the CURRENT status AND its amount/currency match the intent.
Anything else is recorded with applied=false and apply_error, and
the intent does not move. A redelivery returns 200 duplicate.
The endpoint answers 200 for every verified event it received, so
the provider stops retrying a delivery it will never accept.
**Context:** Master plan §8.3: preserve the provider trace id,
request hash, verified timestamp, external event id and retry
details; redact personal/sensitive fields (the webhook schema is
the allowlist — unknown fields are stripped before storage).
**Consequences:** Org resolution for an unauthenticated webhook
goes through payment_intent_refs, a dedicated table that is RLS
enabled but deliberately NOT forced (the domains precedent): a
SECURITY DEFINER resolver cannot read the RLS-forced
payment_intents table at all — verified live, only superusers
bypass forced RLS. The ref table holds ids only, no PII, and
answers only exact (provider, ref) matches. Refund events are
record-only until P3-07. The webhook secret is one env var per
provider in v1; per-org secrets arrive with the real adapters.
