# Supplier Fallbacks — No-API Supplier Kit (Wave 0073)

## Why this exists

A supplier without a public API must never waste the owner's time. When a
supplier has no API (usdrop.ai was the first case: no public API found,
9 Nov 2026 — Shopify-app only), the panel must already have five ready
paths, each with a known status, so the owner picks one and moves on.

## The five paths

| # | Path | When to use | Readiness |
|---|------|-------------|-----------|
| 1 | **CSV / file import-export** | Supplier exports a catalog CSV, or accepts orders as a PO file | `ready` by test |
| 2 | **Official integrations** | Supplier offers a product feed (RSS/Atom/JSON/sitemap) or an inbound webhook | `ready` / `configured` |
| 3 | **Browser-assisted** | Only the supplier's dashboard can place the order | `ready` as a human-assisted path — never auto-executes |
| 4 | **Internal API (experimental)** | The supplier's dashboard was observed calling undocumented endpoints | `experimental` ONLY — never above, never for money |
| 5 | **Partner API request** | No path exists yet; ask the supplier for partner API access | tracked `draft → sent → waiting → granted / denied` |

## Registry

`supplier_fallbacks` — one row per (supplier, kind). Status vocabulary:
`ready | configured | experimental | not_available | blocked`.

Hard rules:

- An `internal_api` fallback can **never** move above `experimental`
  (enforced in code: `internal_api_never_ready`). It exists only to
  record what was observed so a future verified adapter can be built
  from it.
- Secrets live in the vault only. Config values must be `vault://` refs;
  anything that looks like a plaintext secret is refused.
- Unknowns stay unknown (null + a named reason), never zero, never guessed.

## Path 1 — CSV

- `validateCsvImport` is a **dry-run**: it validates rows, detects
  duplicate `supplier_sku` within the file AND against existing
  `supplier_products` for the supplier, and returns
  `{valid, validCount, errors: [{row, reason}], planned}`. It never writes.
- `commitCsvImport` creates/updates `supplier_products` +
  `supplier_offers` (respecting the `is_primary` rules) and writes a
  `supplier_csv_imports` row with the error report. Bad rows are named,
  never silently skipped.
- `exportSupplierOrders` exports pending (`draft` / `placed`) supplier
  purchases to CSV and writes a `supplier_order_exports` audit row with
  the content hash. Content is regenerated on demand from real rows.

## Path 2 — Feeds and webhooks

- `refreshSupplierFeed` fetches a feed (RSS/Atom/JSON feed, or sitemap
  product URLs) with an injectable fetch (10 s timeout in production)
  and applies **diff-based upserts** to `supplier_products` /
  `supplier_offers`. A failed fetch records the run as failed and
  **never deletes anything**.
- One scheduler job: `supplier_feed_refresh` (runs all active feeds).
- `receiveSupplierWebhook` is fail-closed without a config
  (`webhook_not_configured`). When a secret ref is configured, the
  HMAC-SHA256 signature is verified (secret resolved via an injectable
  `resolveSecret`; unresolvable secret fails closed with
  `webhook_secret_unresolvable`). Every event is logged in
  `supplier_webhook_events` with a `payload_hash` (sha256 of the raw
  body) — the raw payload itself is never stored.

## Path 3 — Browser-assisted tasks

Machine: `prepared → approved → executed_manually → confirmed / failed`.

- `prepareBrowserTask` builds the payload from a real supplier purchase
  row.
- Approval goes through the **existing ai-manager approval flow**. The
  first approve call creates + links the approval and returns
  `{task, approvalId, needsApproval: true}` **without throwing** —
  throwing in the caller's transaction would roll back the approval it
  just created. It throws `browser_task_needs_approval` (with
  `.approvalId`) only when an approval already exists and is still
  pending. The task walks to `approved` only once its linked approval
  is approved.
- There is **no auto-execution function anywhere**. The task waits for a
  human to execute it in the browser. `captcha_blocked`,
  `otp_required`, and `tos_blocked` are first-class stop reasons.
- Confirmation is human-only (`confirmBrowserTask` requires an actor).

## Path 4 — Internal API (experimental)

- `recordInternalEndpoint` logs an observed endpoint (method, URL
  pattern, observed-at, verification status). That is all this path does.
- `executeInternalEndpoint` **always throws**
  `internal_api_execution_refused`. The refusal is the tested behaviour.
- Nothing in this path touches money or live orders. It is labelled
  EXPERIMENTAL everywhere it renders.

## Path 5 — Partner API requests

- `createApiRequest` drafts an email from a template with **real
  supplier facts** filled in (supplier name, adapter, what integration
  is requested, contact).
- Lifecycle: `draft → sent → waiting → granted / denied`.
  `sendApiRequest` records the send only — it does not deliver email.
- `granted` requires a `vault://` ref
  (`api_request_granted_needs_vault_ref`); the credential value is
  never stored. Once granted, the fallback record flips to the real API
  adapter path.

## Admin and API surfaces

- Admin hub: `/admin/suppliers/fallbacks` — every supplier with the five
  paths, their statuses, what is ready, what is missing, and the next
  action.
- Detail: `/admin/suppliers/:id/fallbacks` — CSV upload + last import
  report + order export; feed/webhook configure + last refresh; browser
  task queue; internal-endpoint log (EXPERIMENTAL); API-request
  draft/send/resolve. All POSTs CSRF + `suppliers.fallbacks.manage` +
  audited.
- API: `GET /v1/suppliers/:id/fallbacks`,
  `POST /v1/suppliers/:id/fallbacks`,
  `POST /v1/suppliers/:id/fallbacks/:fallbackId/browser-tasks`,
  `POST /v1/suppliers/:id/fallbacks/:fallbackId/api-requests`
  (see `apps/api/openapi.json`, `suppliers` tag).

## Worked example — usdrop.ai (first case)

- 9 Nov 2026: no public API found (searched; platform connects via its
  Shopify app; product mall + automated order processing + US warehouse;
  no official REST API docs). Contact: info@suprans.in.
- Path 1 (CSV) is the first step: export the catalog from the usdrop
  dashboard, import it here. Orders stay browser-assisted (Path 3) until
  a partner API grant (Path 5) lands.
- Login credentials stay with the owner; the panel never asks for them
  and never stores them.

## Honest limits

- No live supplier was verified through any fallback in this wave (test
  provider / stubs only).
- No live Meta/WhatsApp/email transport is involved.
- `sendApiRequest` does not send email.
- Wishlist price-drop alerts remain NOT BUILT (no price-history table
  exists anywhere — same verdict as wave 0072).
- The internal-API path is observation-only by design and must never be
  used as a live integration.

## Harshal-side gates

- None for the kit itself. Per-supplier live use needs that supplier's
  CSV export, feed URL, webhook secret, or partner API grant.
