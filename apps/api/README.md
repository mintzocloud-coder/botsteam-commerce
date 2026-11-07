# @botsteam-commerce/api — First-party API

The contract the storefront, the owner dashboard, and the AI CEO call.
No framework — Node's built-in `http` + a small route table.

## Run

```sh
PORT=3100 DATABASE_URL=postgresql://commerce_app:commerce_app@localhost:5432/commerce_test node src/index.mjs
```

## Auth

`Authorization: Bearer <token>` — an owner session token or a customer
session token. Only SHA-256 hashes are stored; raw tokens are never
logged. The token hash is the credential that discovers the org (the
resolvers are SECURITY DEFINER functions, called before the org is
known).

**Boundary (P1-11):** the anonymous cart token (`carts.session_token_hash`)
is NOT accepted by the API in v1. Carts are created and managed under a
customer or owner session. Cart-token auth arrives with the storefront
service (P2) — the forced carts table cannot support a token resolver
today (FORCE RLS blocks even a SECURITY DEFINER owner).

## Endpoints

| Method | Path | Auth | Notes |
| --- | --- | --- | --- |
| GET | /health | none | Includes a DB ping; 503 when the DB is down. |
| GET | /v1/stores | owner | Registry: the caller's stores with domain/page/product counts. |
| POST | /v1/stores | owner | Wizard: brand + store + domain + theme + draft pages in one transaction. |
| GET | /v1/stores/:storeId | owner | One store with domains, theme, pages and counts. |
| POST | /v1/stores/:storeId/domains | owner | Add a domain (unverified); is_primary moves the primary. |
| GET | /v1/stores/:storeId/redirects | owner | List the store's redirects. |
| POST | /v1/stores/:storeId/redirects | owner | Add a redirect (301/302); duplicate source is a 409. |
| GET | /v1/stores/:storeId/revisions | owner | List the store's site revisions, oldest first. |
| POST | /v1/stores/:storeId/revisions | owner | Snapshot the live content as a draft revision. |
| GET | /v1/stores/:storeId/revisions/:revisionId | owner | One revision with its snapshot. |
| POST | /v1/stores/:storeId/revisions/:revisionId/publish | owner | Publish a draft: applies its snapshot to the live site. |
| POST | /v1/stores/:storeId/revisions/:revisionId/rollback | owner | Roll back: new revision from the old snapshot, published at once. |
| GET | /v1/stores/:storeId/flags | owner | List the store's feature flags. |
| POST | /v1/stores/:storeId/flags/:flagKey | owner | Set a feature flag (upsert). |
| GET | /v1/stores/:storeId/products | owner, customer | Customers see active products only; owners see all. |
| POST | /v1/carts | owner, customer | Customers create their own; owners may create for a customer. |
| GET | /v1/carts/:cartId | owner, customer | Customers see only their own carts. |
| POST | /v1/carts/:cartId/items | owner, customer | Price always comes from the variant in the DB — never from the client. |
| POST | /v1/carts/:cartId/checkout | owner, customer | Freezes prices into quotes; total is trigger-maintained from the lines. |
| GET | /v1/orders/:orderId | owner, customer | Customers see only their own orders. |
| GET | /v1/customers/me | customer | The caller's own record. |
| POST | /v1/policies/evaluate | owner | Calls evaluate_policy for the caller's org. |
| POST | /v1/budgets/:budgetId/reserve | owner | reserve_budget; 409 on insufficient budget or an active kill switch. |
| POST | /v1/kill-switches | owner | Engage a kill switch. |
| POST | /v1/kill-switches/:switchId/release | owner | Release; needs the caller's member identity. |

Errors are always `{error: {code, message}}` with a stable machine-readable
code: `unauthenticated` (401), `forbidden` (403), `not_found` (404),
`validation_error` (400), `conflict` / `redirect_exists` / `revision_not_draft` / `revision_not_rollbackable` / `insufficient_budget` /
`kill_switch_active` / `cart_not_active` / `cart_empty` (409),
`internal_error` (500).

## Tracing

Every request carries a trace ID. Send one as `X-Trace-Id` (printable
ASCII, 1–128 chars) or the server mints one and echoes it on the
response. The API records one span per authenticated request in
`trace_events` (operation, status, error code, duration) and stamps
the trace ID on the audit rows the request wrote (budget reserve,
kill-switch engage/release). One ID replays the whole story:
`SELECT * FROM trace_events WHERE trace_id = $1` plus
`SELECT * FROM audit_events WHERE trace_id = $1`. Spans are recorded
before the response goes out, so the trace is complete when the
client reads it. Anonymous requests (health, 401s) get a trace ID
in the header but no database span.

## Contract

`openapi.json` (OpenAPI 3.1) documents every route (24 paths). The test
`src/api.test.mjs` pins router <-> OpenAPI agreement: a route missing
from the document (or a documented route missing from the router)
fails the suite. Zod wire schemas live in `src/schemas.mjs` — the
router validates requests against them and the SDK parses responses
with them.

## Known gaps (not omissions — later items)

- No rate limiting yet (P2 hardening).
- No owner/customer login or token issuance endpoint — sessions are
  created out-of-band in v1; issuance lands with the auth flows (P2).
- No store-assortment table — a store lists the org's products (v1).
- Page publish/unpublish are the launch seam: `POST
  /v1/stores/:storeId/pages/:pageId/publish` (draft → published) and
  `.../unpublish` (published → draft). Publish the template pages
  BEFORE snapshotting a launch revision — a revision captures page
  statuses, so one captured while pages are drafts would un-publish
  them when published.
- The cart stays `active` after checkout creation; it converts when
  an order is placed from the checkout (P2).
