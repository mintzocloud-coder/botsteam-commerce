# API_CONTRACTS.md — Autonomous Commerce V2

Source: Master Spec §24 / Blueprint v2 §64. Status: 2026-11-08
(Wave 0066; state total 672, migrations 66).

Promoted from the live contract: `apps/api/openapi.json`
("BotsTeam Autonomous Commerce V2 — First-party API", version
`1.0.0`). The JSON file is the contract of record; this document
is its human-readable index. If the two ever disagree, the JSON
wins and this file is stale — fix this file, never the JSON by
hand without a test (the contract test asserts router ↔ OpenAPI).

## Verification basis

- Read `apps/api/openapi.json` in full on 2026-11-08: **44 paths**.
- Money is always integer minor units; auth is a Bearer token
  (owner or customer) or an API key (`Bearer sk_…`, see the
  `ApiKeyAuth` scheme). The anonymous cart token is NOT accepted
  in v1 — carts are managed under a customer or owner session.
- Suite size at wave-0066 close: 1149
  passing (coordinator to confirm; the contract test is part of
  that suite).

## Conventions (from the contract's `info.description`)

- All money in integer minor units of the order/store currency.
- Errors are mapped per route; org isolation is enforced
  server-side (a cross-org read returns 404, a customer hitting
  an owner route gets 403 — covered by the API route tests).
- Webhooks arrive at `/webhooks/psp/{provider}`; only the `test`
  provider has a live endpoint. PSP webhooks are signature-
  verified and deduped in the signed webhook inbox (P3-03).

## Paths (44)

### Meta
| Path | Purpose |
|---|---|
| `/health` | Liveness (used by the staging smoke check) |
| `/docs` | Served API documentation |

### Budgets / policies / kill switches
| Path | Purpose |
|---|---|
| `/v1/budgets/{budgetId}/reserve` | Reserve against a budget |
| `/v1/policies/evaluate` | Evaluate a policy decision |
| `/v1/kill-switches` | List kill switches |
| `/v1/kill-switches/{switchId}/release` | Release a kill switch |

### Carts / checkout / orders / customers
| Path | Purpose |
|---|---|
| `/v1/carts` | Create a cart |
| `/v1/carts/{cartId}` | Read a cart |
| `/v1/carts/{cartId}/items` | Add / manage cart items |
| `/v1/carts/{cartId}/checkout` | Create a checkout session (place → pay → confirm-paid) |
| `/v1/orders/{orderId}` | Read an order |
| `/v1/customers/me` | The calling customer |

### Stores
| Path | Purpose |
|---|---|
| `/v1/stores` | List / create stores |
| `/v1/stores/{storeId}` | Read a store |
| `/v1/stores/{storeId}/products` | Store products |
| `/v1/stores/{storeId}/domains` | Store domains |
| `/v1/stores/{storeId}/flags` | Store feature flags |
| `/v1/stores/{storeId}/flags/{flagKey}` | One flag |
| `/v1/stores/{storeId}/announcements` | Announcements |
| `/v1/stores/{storeId}/announcements/{announcementId}/publish` | Publish |
| `/v1/stores/{storeId}/announcements/{announcementId}/unpublish` | Unpublish |
| `/v1/stores/{storeId}/collections` | Collections |
| `/v1/stores/{storeId}/collections/{collectionId}` | One collection |
| `/v1/stores/{storeId}/collections/{collectionId}/products` | Collection products |
| `/v1/stores/{storeId}/collections/{collectionId}/products/{productId}` | One collection product |
| `/v1/stores/{storeId}/collections/{collectionId}/publish` | Publish |
| `/v1/stores/{storeId}/collections/{collectionId}/unpublish` | Unpublish |
| `/v1/stores/{storeId}/pages/{pageId}/publish` | Publish a page |
| `/v1/stores/{storeId}/pages/{pageId}/unpublish` | Unpublish a page |
| `/v1/stores/{storeId}/promotions` | Promotions |
| `/v1/stores/{storeId}/promotions/{promotionId}` | One promotion |
| `/v1/stores/{storeId}/promotions/{promotionId}/activate` | Activate |
| `/v1/stores/{storeId}/promotions/{promotionId}/pause` | Pause |
| `/v1/stores/{storeId}/promotions/{promotionId}/archive` | Archive |
| `/v1/stores/{storeId}/redirects` | Redirects |
| `/v1/stores/{storeId}/revisions` | Site revisions |
| `/v1/stores/{storeId}/revisions/{revisionId}` | One revision |
| `/v1/stores/{storeId}/revisions/{revisionId}/publish` | Publish |
| `/v1/stores/{storeId}/revisions/{revisionId}/rollback` | Roll back |
| `/v1/stores/{storeId}/shipping-rules` | Shipping rules |
| `/v1/stores/{storeId}/shipping-rules/{country}` | One country's rule |
| `/v1/stores/{storeId}/tax-rules` | Tax rules |
| `/v1/stores/{storeId}/tax-rules/{country}` | One country's rule |

### Webhooks
| Path | Purpose |
|---|---|
| `/webhooks/psp/{provider}` | PSP webhook intake (signed, deduped) |

## What is NOT in this contract

- The storefront's server-rendered pages (`apps/storefront/src/server.mjs`)
  are not API routes; see `PAGE_TEMPLATE_CATALOG.md`.
- Admin pages (`/admin/*`, `/admin/ai/*`, `/admin/analytics/*`) are
  server-rendered HTML behind an owner session, not versioned API
  routes; see `UX_COMPONENT_INVENTORY.md`.
- Agent checkout (UCP/ACP) is served by the storefront/agentic
  routes, not by this OpenAPI file; see `ENTERPRISE_AUTONOMOUS_COMMERCE.md`
  and `agentic.mjs`.
- No route here is a live supplier, PSP, or ad-platform call: the
  `test` PSP adapter is the only verified live path. Live PSP and
  supplier accounts are BLOCKED_EXTERNAL; see `BLOCKED_INTEGRATIONS.md`.

## Change rule

A new owner route must land in `openapi.json` in the same change
as the route, with a route-by-route test on real HTTP, or the
contract test fails the suite.
