# UX Component Inventory — Master Spec v1.1 §38/§41

Generated from the storefront source on 2026-11-08 (with the §36/§39
build, migration 0055). Every entry was verified against
`apps/storefront/src/server.mjs`, `render.mjs`, `catalog.mjs` and
`admin.mjs` — not from memory. A component is WORKING only when its
route, its backend and its render all exist; a button with no backend
is a dead control and is listed as MISSING, never as working.

## Storefront routes (public)

| Route | Status | Backed by |
|---|---|---|
| `/` | WORKING | Published `home` page blocks, or a default grid |
| `/shop` | WORKING | `listProducts` + `getFacets` (category, price bands, rating, availability, URL state) |
| `/search` (+ `/search/suggest`) | WORKING | Name/slug search + predictive suggest; `search_submitted` recorded |
| `/compare` (+ `/compare/add`, `/compare/remove`) | WORKING | `ux_compare_lists`/`ux_compare_items`, max 4, guest session |
| `/quiz` (GET + POST) | WORKING | Concierge quiz — live catalog match, ranked by verified reviews |
| `/products/:slug` | WORKING | PDP: variants, delivery, size chart, A+, voice, video, bundle, reviews, recommendations |
| `/products/:slug/reviews` (POST) | WORKING | Verified-purchase reviews only |
| `/collections`, `/collections/:slug` | WORKING | Published collections, merchandising position |
| `/categories`, `/categories/:slug` | WORKING | Published categories |
| `/blog`, `/blog/:slug` | WORKING | Published posts |
| `/new-arrivals`, `/best-sellers`, `/trending` | WORKING | Real order data (best sellers / trending); newest by date |
| `/deals`, `/sale` | WORKING | Really discounted products only; empty when no promotion runs |
| `/cart`, `/cart/add`, `/cart/buy-now`, `/cart/items/:id/*`, `/cart/coupon` | WORKING | Guest cart (cookie session), save-for-later, coupons |
| `/cart/bundles/:id/add` (POST) | WORKING | Adds an approved bundle's members; records `bundle_added` |
| `/cart/checkout`, `/checkout/:id`, `/orders/:id` | WORKING | Checkout sessions, quotes, order confirmation |
| `/track-order` | WORKING | Order lookup by number + email |
| `/account`, `/account/addresses`, `/account/wishlist`, `/account/orders/:id/returns` | WORKING | Customer session; order history on `/account`; returns portal per order |
| `/wishlist/add`, `/wishlist/remove` | WORKING | Guest merge by session hash |
| `/contact` (GET + POST) | WORKING | Contact form (flag-gated); records `support_contacted` |
| `/voice-search` (POST) | WORKING | ASR transcription → `/search?q=` |
| `/p/:slug`, `/pages/:slug` | WORKING | Published pages + multi-store page builder |
| `/videos/:id/engaged` (POST) | WORKING | Records `video_engaged` (published videos only) |
| `/manifest.webmanifest`, `/sw.js`, `/icons/icon-192.png`, `/icons/icon-512.png`, `/offline` | WORKING | PWA: manifest, worker (caches PWA assets + offline page only), solid-colour icons from the store theme |
| `/robots.txt`, `/sitemap.xml` | WORKING | Per-store robots + sitemap |

## §36 delight components

| Component | Status | Evidence |
|---|---|---|
| Wishlist (add/remove/list, guest merge) | WORKING | `wishlist_items` + `/wishlist/*` + `/account/wishlist` |
| Save-for-later | WORKING | Cart route + render |
| Predictive search (suggest, thumbnails/prices) | WORKING | `/search/suggest` |
| Voice search | WORKING | `/voice-search` POST + `transcribeSearchQuery` |
| Verified reviews + PDP (gallery, variants, size chart, A+, voice, delivery) | WORKING | Reviews (verified-purchase only), size charts, A+ prose, PDP render |
| Returns portal (request under an order) | WORKING | `/account/orders/:id/returns` + refunds/chargebacks |
| Order tracking | WORKING | `/track-order` |
| Faceted filters (counts, multi-select, range, URL state) | WORKING | `getFacets` in `catalog.mjs` — category counts, quartile price bands, rating (4★/3★), availability; counts computed with every other filter applied |
| Product comparison | WORKING | `/compare` — up to 4 products, real prices/ratings/stock, no invented specs |
| Shoppable video (muted-first, captions, engagement) | WORKING | `ux_product_videos` (draft → approved → published) + PDP player + `video_engaged`; A/B vs static is NOT built (Experimentation Lab exists, no video experiment yet) |
| AI shopping concierge + guided quiz (gift/occasion/price/fit) | WORKING | `/quiz` + `ux_quiz_sessions` — live catalog match, ranked by verified reviews; the session stores answers + result ids |
| PWA (manifest, service worker, install, opt-in push) | PARTIAL | Manifest + worker + icons + offline page WORKING; opt-in push is NOT built (no push subscription, no sender) |
| Recently viewed (consent-aware) | MISSING | No code |
| Q&A on PDP | MISSING | No code |
| Gift cards, loyalty points/tiers, reorder, subscriptions (customer-facing) | MISSING | No code (subscriptions exist engine-side via Commerce Models; no customer-facing surface) |
| Cart recovery (consent-based email/SMS) | MISSING | No journeys; email/SMS sending is not built |
| Accessibility audit (WCAG 2.2 AA) | NOT RUN | Mobile viewport meta on admin analytics; no audit evidence |

## §39 measurement — event taxonomy

`ANALYTICS_EVENT_TYPES` in `packages/commerce-core/src/analytics.mjs`
is the canonical registry. `implemented: false` means the system does
not record the event yet.

| Event | Status | Notes |
|---|---|---|
| `cart_created`, `cart_item_added`, `checkout_started`, `order_placed`, `order_paid`, `order_refunded`, `payment_captured`, `payment_failed`, `chargeback_opened`, `chargeback_resolved`, `settlement_imported`, `settlement_variance`, `settlement_resolved`, `supplier_registered`, `capability_verified` | WORKING | The system's own transaction records |
| `search_submitted` | WORKING | Recorded on `/shop` and `/search` with a query (2026-11-08) |
| `filter_applied` | WORKING | Recorded when any listing filter is present (2026-11-08) |
| `variant_selected` | WORKING | Recorded on the PDP when `?variant=` names a real variant (2026-11-08) |
| `bundle_viewed` | WORKING | Recorded when an approved bundle renders on the PDP (2026-11-08) |
| `bundle_added` | WORKING | Recorded on `POST /cart/bundles/:id/add` (2026-11-08) |
| `recommendation_clicked` | WORKING | Recorded when a PDP loads via a `?rec=` link that names a real recommendation for that product (2026-11-08) |
| `video_engaged` | WORKING | Recorded on first play via `POST /videos/:id/engaged` (2026-11-08) |
| `support_contacted` | WORKING | Recorded on contact-form submit (2026-11-08) |
| `add_to_cart` | WORKING as `cart_item_added` | Same action, the canonical name |
| `page_view`, `product_view` | NOT RECORDED — consent-gated | Passive browsing stays unrecorded: there is no consent flow yet, and recording it without one would break the P5 privacy rule. The funnel's first step is therefore unknown, never zero. |

## Admin sections (`/admin`, owner session, every POST CSRF-bound + audited)

Overview, Stores, Products, Orders, Customers, Discounts, Theme, Blog,
Reviews, Imports, B2B, D2C, Vendors, Strategy, Videos (15 sections).
Videos (2026-11-08): list + add (draft) + approve → publish / reject,
via `ux_product_videos` and the `walkMachine` edges.

## Still missing (§38 routes verified absent)

`/bundles`, `/bundles/build`, `/gift-guide`, `/gift-cards`, `/brands`,
`/returns`, `/policies/*`, `/reviews`, `/account/rewards`,
`/account/subscriptions`, `/account/saved-for-later`, `/account/credits`,
`/account/notifications`, `/account/privacy`. `/account/orders` has no
standalone list route — order history renders on `/account` itself.
Every button on a working page has a functional backend or an
explicitly disabled state; no dead controls were found in the §36/§39
build.

## Notes

- Staff RBAC is a documented GAP (admin is owner-only) — never
  claimed otherwise.
- The price filter used to vanish on page 2 (pagination emitted
  `minPrice=` which the parser ignores). Fixed in this build via a
  URL-name map in `render.mjs`.
- The quiz budget is typed in major currency units and converted to
  minor on the server (×100, the codebase's standing convention).
