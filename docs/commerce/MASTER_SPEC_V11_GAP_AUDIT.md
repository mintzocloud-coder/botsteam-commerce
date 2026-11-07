# Master Spec v1.1 — Sections 35–41 Gap Audit (8 Nov 2026)

Read: `~/workspace/user/files/MUSE_Master_Plan_v1_1.md` in full (1,379
lines, §0–41). This audit covers Part II (§35–41) against the live
codebase, verified by code inspection and route/table greps — not by
memory. Part I (§1–34) is the spec the platform was already built
against (Phases 0–6, AI Business Manager v1/v2/v2.1/v2.2, Enterprise
P0 in progress); its gaps are tracked in
`docs/commerce/PRODUCTION_READINESS_AUDIT.md`.

## §35 Enterprise spreadsheet catalog import/export — P0

| Requirement | Status | Evidence |
|---|---|---|
| Report export CSV/JSON/XLSX/PDF | WORKING — preserve | `exports.mjs`: real OOXML XLSX writer (STORED, hand-rolled CRC32), RFC 4180 CSV, PDF; manifest with SHA-256 |
| Catalog import (.xlsx/.csv): create/update/upsert/variants/stock/price/SEO/media/supplier/translations/categories/bundles/B2B tiers | MISSING | No import code, no XLSX reader, no import route |
| Canonical worksheet templates (Products, Variants, Prices, Inventory, Images, SEO, Bundles, B2BPricing, Suppliers, Markets, Translations, ReadMe) | MISSING | No template generator |
| Import wizard (store/type → upload → preview → mapping presets → matching keys → dry-run → row errors → before/after diff → approval → transactional commit → manifest/rollback/retry) | MISSING | No wizard, no import job table |
| Async chunked processing, progress %, cancellation, resume, short-lived file storage, failed-row-only export | MISSING | No job infrastructure for imports (outbox relay exists for events, not for file jobs) |
| Validation: typing, currencies, duplicates, bundle cycles, missing parents, bad supplier relations, CSV-injection sanitization, SSRF-safe image URLs, formula cells (cached values only, never execute) | MISSING | No import validation; export does NOT sanitize formula-leading cells today — fix with the import work |
| Export: filtered/by store/market/brand/supplier, changed-since, out-of-stock, errors, drafts, SEO-incomplete, bundles | PARTIAL | Report export is filtered by kind/window; catalog-shaped export does not exist |
| Round-trip: re-import exported file, only intended fields change, unknown columns warned not reinterpreted | MISSING | No import path at all |
| Scheduled exports, expiring download URLs, supplier feeds (SFTP/CSV/API), delta detection, price-shock/stock alerts | MISSING | No scheduler for exports; supplier feeds are capability-gated adapters, not file feeds |
| Bulk-edit grid sharing import backend logic | MISSING | No grid |
| Roles (viewer/exporter, editor, publisher, pricing approver, administrator) + cost-price exposure per role | GAP | Admin is owner-only (`owner_token`); no staff roles exist. Import endpoints are owner-gated + audited; staff RBAC is a documented later phase, not silently claimed |
| Audit (actor, IP/session, approval, before/after, scope, timestamp, correlation ID) | PARTIAL | Audit events exist (`audit_events`, `actor_ref`); import-specific entries come with the import job |

## §36 Customer-delight UX

| Requirement | Status | Evidence |
|---|---|---|
| Wishlist (add/remove/list, guest merge) | WORKING — preserve | `wishlist_items` table + `/wishlist/*` + `/account/wishlist` |
| Save-for-later | WORKING — preserve | Cart route + render |
| Predictive search (suggest, thumbnails/prices) | WORKING — preserve | `/search/suggest` |
| Voice search | WORKING — preserve | `/voice-search` POST + `transcribeSearchQuery` |
| Verified reviews + PDP (gallery, variants, size chart, A+, voice, delivery) | WORKING — preserve | Reviews (verified-purchase only), size charts, A+ prose, PDP render |
| Returns portal (request under an order) | WORKING — preserve | `/account/orders/:id/returns` + refunds/chargebacks |
| Order tracking | WORKING — preserve | `/track-order` |
| Faceted filters (counts, multi-select, range, URL state) | MISSING | No `facet` code; carried from Phase 2 |
| Product comparison | MISSING | No `/compare` route |
| Recently viewed (consent-aware) | MISSING | No code |
| Q&A on PDP | MISSING | Carried from Phase 2 |
| Shoppable video (hotspots, captions, mute-first, A/B vs static) | MISSING | Voice audio exists; no video gallery |
| AI shopping concierge + guided quiz (gift/occasion/price/fit) | MISSING | No storefront concierge; AI manager is owner-facing |
| Gift cards, loyalty points/tiers, reorder, subscriptions (customer-facing) | MISSING | No code (subscriptions are in the Commerce Models plan) |
| Cart recovery (consent-based email/SMS) | MISSING | No journeys; email/SMS sending is not built |
| PWA (manifest, service worker, install, opt-in push) | MISSING | No manifest/service worker |
| Accessibility audit (WCAG 2.2 AA) | NOT RUN | Mobile viewport meta on admin analytics; no audit evidence |

## §37 Conversion and revenue expansion

| Requirement | Status | Evidence |
|---|---|---|
| Promotions engine (5 kinds incl. BOGO + bundle_price) | WORKING — preserve | `promotions.mjs` |
| Cross-sell / upsell recommendations (PDP/cart/thank-you) | MISSING | In Commerce Models plan (real co-occurrence + margin) |
| Bundle builder UI (`/bundles/build`) | MISSING | Engine exists; UI carried from Phase 2 |
| Volume tiers, gifts-with-purchase, mix-and-match, build-a-kit | PARTIAL | `threshold_discount` + `buy_x_get_y` exist; tiered unit pricing and gift-with-purchase do not |
| Discount guardrails (margin floor at evaluation) | PARTIAL | Floor enforced at plan creation, not at promotion evaluation |
| B2B wholesale portal (§37.2: signup/verification, company accounts, RFQ/quotes, POs, MOQ/multiples, tier prices, payment terms, proforma, tax docs, bulk shipments, B2B Excel) | MISSING | In Commerce Models plan (B2B core); B2B Excel rides on §35 import |
| Multi-site / portfolio (§37.3: shared catalog, independent domains/themes/policies/payments, explicit store targeting + dry-run for cross-store changes) | PARTIAL | Multi-store core exists; explicit targeting + dry-run in Multi-Store Engine plan |

## §38 UX page/component inventory

Routes verified present: `/`, `/shop`, `/search` (+ `/search/suggest`),
`/collections`, `/categories`, `/products/:slug`, `/collections/:slug`,
`/blog`, `/new-arrivals`, `/best-sellers`, `/trending`, `/deals`,
`/sale`, `/cart`, `/cart/checkout`, `/track-order`, `/account`,
`/account/addresses`, `/account/wishlist`, `/account/orders/:id/returns`,
`/contact`, `/voice-search`, admin under `/admin`.

Routes verified missing: `/compare`, `/quiz`, `/bundles`,
`/bundles/build`, `/gift-guide`, `/gift-cards`, `/brands`,
`/account/orders` list detail (verify), `/account/rewards`,
`/account/subscriptions`, `/returns`, `/policies/*`,
`/reviews`, `/account/saved-for-later`, `/account/credits`,
`/account/notifications`, `/account/privacy`. Every new button gets a
functional backend or an explicitly disabled state — no dead controls.

## §39 UX measurement

| Requirement | Status |
|---|---|
| Funnel events (cart_created, cart_item_added, checkout_started, order_placed, payment, refunds, settlements) | WORKING |
| `search_submitted`, `filter_applied`, `product_viewed`, `variant_selected`, `add_to_cart`, `bundle_viewed`, `bundle_added`, `recommendation_clicked`, `video_engaged`, `support_contacted` | PARTIAL — `add_to_cart` exists as `cart_item_added`; `product_viewed` exists but is consent-gated and UNRECORDED; the rest are missing |
| Funnel by category/product/region/device/source; search-failure and returns-driver analysis | PARTIAL — funnel + cohorts exist; search analytics missing |
| Experiments with hypothesis, stable assignment, guardrails, rollback | WORKING — Experimentation Lab (v2) |

## §40 Gates

- **Gate A (foundation):** Excel import/export P0 + responsive browsing
  + tracking + security. Excel is the next build after the Twin.
- **Gate B (conversion):** bundles, cross-sell/upsell, advanced search,
  comparison, reviews, video, offers, metrics, A/B. Folds into the
  Commerce Models program + a UX build after it.
- **Gate C (B2B + AI):** B2B portal, tier-price spreadsheet, AI
  concierge, personalization with opt-out, retention, multi-store
  rollout. Folds into Commerce Models + Multi-Store Engine + a
  concierge module.
- **Gate D (enhancements):** voice/visual search (voice search already
  exists; visual search is new), advanced PWA, guided gifting,
  gamified loyalty. Optional; after Gates A–C.

## §41 Deliverables

- `FEATURE_MATRIX.md` — exists in `docs/commerce/`; update for §35–41
  (this audit is the source).
- `IMPORT_EXPORT_SCHEMA.md` — NEW, with the Excel build.
- `IMPORT_EXPORT_TESTS.md` — NEW, with the Excel build.
- `UX_COMPONENT_INVENTORY.md` — NEW, with the UX build.
- `B2B_PRICING_RULES.md` — NEW, with the B2B build.
- Release notes + production readiness report — update
  `PRODUCTION_READINESS_AUDIT.md` at each program milestone.

## Delivery order (updated)

1. Finish P0 Twin (suite green → simulations admin → push/deploy).
2. **§35 Excel P0** — canonical templates + XLSX/CSV reader + import
   wizard (dry-run, mapping, approval, transactional commit,
   rollback, failed-row export) + catalog export + jobs + audit.
   Acceptance: §35.7 tests (two-country import, round-trip edit,
   5,000-row benchmark, duplicate/invalid rows, rollback, injection).
3. Commerce Models (§37.1/37.2 + B2B Excel on the §35 import).
4. Multi-Store Engine (§37.3).
5. §36 delight + §39 measurement (facets, comparison, concierge,
   video, PWA, taxonomy completion).
6. Enterprise P1/P2, Agentic Commerce, Acceptance Test (now also
   covers §40 criteria 1–3: 5,000-product round-trip, mobile
   shopper journey, B2B quote→PO).

No spend, no live purchases, no real supplier orders, no live PSP
recurring billing without Harshal's explicit approved limits. Staff
RBAC is a documented gap, not a silent claim.
