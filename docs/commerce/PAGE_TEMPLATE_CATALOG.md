# PAGE_TEMPLATE_CATALOG.md — Autonomous Commerce V2

Source: Master Spec §38/§41 / Blueprint v2 §64. Status: 2026-11-08
(Wave 0066; state total 672, migrations 66).

Promoted from `UX_COMPONENT_INVENTORY.md` (generated from the
storefront source on 2026-11-08 with the §36/§39 build, migration
0055; every entry verified against `server.mjs`, `render.mjs`,
`catalog.mjs` and `admin.mjs`). That file remains the working
inventory; this file is the §64-named page-template catalog,
updated with the wave-0060 additions (19 homepage sections, new
routes). A template is WORKING only when its route, its backend
and its render all exist; a button with no backend is a dead
control and is listed as MISSING, never as working.

## Verification basis

- `UX_COMPONENT_INVENTORY.md` (107 lines) read in full, plus the
  wave-0060 amendment in `FEATURE_MATRIX.md` (PDP gallery,
  enriched cards, 19 homepage sections, routes `/bundles`,
  `/gift-guide`, `/gift-cards`, `/brands`, `/reviews`,
  `/policies/:kind`).

## 1. Storefront templates (public)

| Template / route | Status | Backed by |
|---|---|---|
| Home `/` | WORKING | Published `home` page blocks, or a default grid; 19 section types (trending, best sellers, bundles, new arrivals, reviews, shoppable video, trust, guides, newsletter, deals + category_grid) — all from real sources only |
| Shop `/shop` | WORKING | `listProducts` + `getFacets` (category, price bands, rating, availability, URL state) |
| Search `/search` (+ `/search/suggest`) | WORKING | Name/slug search + predictive suggest; `search_submitted` recorded |
| Compare `/compare` (+ add/remove) | WORKING | `ux_compare_lists`/`ux_compare_items`, max 4, guest session |
| Quiz `/quiz` (GET + POST) | WORKING | Concierge quiz — live catalog match, ranked by verified reviews |
| Product `/products/:slug` | WORKING | PDP: gallery (is_primary first, position order, alt text, honest empty state), variants, delivery, size chart, A+, voice, video, bundle, reviews, recommendations |
| Product reviews POST `/products/:slug/reviews` | WORKING | Verified-purchase reviews only |
| Collections `/collections`, `/collections/:slug` | WORKING | Published collections, merchandising position |
| Categories `/categories`, `/categories/:slug` | WORKING | Published categories |
| Blog `/blog`, `/blog/:slug` | WORKING | Published posts |
| `/new-arrivals`, `/best-sellers`, `/trending` | WORKING | Real order data (best sellers / trending); newest by date |
| `/deals`, `/sale` | WORKING | Really discounted products only; empty when no promotion runs |
| Bundles `/bundles` | WORKING | Approved bundles (wave 0060) |
| Gift guide `/gift-guide` | WORKING | Same `runQuiz` engine as `/quiz` (wave 0060) |
| Gift cards `/gift-cards` | WORKING | Gift-card page (wave 0060; purchase not built — see §3) |
| Brands `/brands` | WORKING | Brand listing (wave 0060) |
| Reviews `/reviews` | WORKING | Reviews listing (wave 0060) |
| Policies `/policies/:kind` | WORKING | Published policies only; draft/unknown → 404 (wave 0060) |
| Cart `/cart` (+ add, buy-now, items, coupon) | WORKING | Guest cart (cookie session), save-for-later, coupons |
| Bundle add `/cart/bundles/:id/add` (POST) | WORKING | Adds an approved bundle's members; records `bundle_added` |
| Checkout `/cart/checkout`, `/checkout/:id`, `/orders/:id` | WORKING | Checkout sessions, quotes, order confirmation; place → pay → confirm-paid (test PSP) |
| Track order `/track-order` | WORKING | Order lookup by number + email |
| Account `/account` (+ addresses, wishlist, order returns) | WORKING | Customer session; order history on `/account`; returns portal per order |
| Wishlist add/remove | WORKING | Guest merge by session hash |
| Contact `/contact` (GET + POST) | WORKING | Contact form (flag-gated); records `support_contacted` |
| Voice search `/voice-search` (POST) | WORKING | ASR transcription → `/search?q=` |
| Pages `/p/:slug`, `/pages/:slug` | WORKING | Published pages + multi-store page builder |
| Video engagement `/videos/:id/engaged` (POST) | WORKING | Records `video_engaged` (published videos only) |
| PWA `/manifest.webmanifest`, `/sw.js`, icons, `/offline` | WORKING | Manifest + worker (caches PWA assets + offline page only), solid-colour icons from the store theme |
| `/robots.txt`, `/sitemap.xml` | WORKING | Per-store robots + sitemap |

## 2. Admin templates (`/admin`, owner session, every POST CSRF-bound + audited)

Overview, Stores, Products, Orders, Customers, Discounts, Theme,
Blog, Reviews, Imports, B2B, D2C, Vendors, Strategy, Videos
(15 sections). Plus `/admin/ai/*` (23 pages: command center,
strategy, opportunities, product lab, launches, suppliers,
pricing, marketing, store optimizer, SEO, finance, customers,
workflows, experiments, decisions, activity, approvals, memory,
reports, voice, connectors, settings, health), `/admin/analytics`
(5 pages), and the wave-0064/0065 BI pages (health, lifecycle,
incubator, trend, market, portfolio, pricing, sentiment,
evaluation). Admin is owner-only; staff RBAC is a documented gap
(RBAC activated on the existing schema in wave 0060 — see
`DEPLOYMENT_RUNBOOK.md` / `KNOWN_GAPS.md`).

## 3. Missing templates (verified absent)

`/bundles/build`, `/gift-cards` purchase flow (page exists,
purchase not built), `/account/rewards`, `/account/subscriptions`,
`/account/saved-for-later`, `/account/credits`,
`/account/notifications`, `/account/privacy`. `/account/orders`
has no standalone list route — order history renders on
`/account` itself. Recently viewed (consent-aware), Q&A on PDP,
cart recovery (consent-based email/SMS) are MISSING — no code.
PWA opt-in push is NOT built (no push subscription, no sender).
