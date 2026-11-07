# SEO_RULES.md — storefront SEO

Source: Master Spec §15, §2.7. Status: 2026-11-07 (P3-03 TESTED).
Implemented in P2-10 (`apps/storefront/src/seo.mjs`).

## Implemented and tested
- **Canonicals:** one canonical per indexable entity; primary VERIFIED
  domain when present, else the request host; clean lowercase path.
- **URL normalization:** GET trailing-slash / uppercase URLs 301 to
  the clean lowercase form. POSTs are never rewritten.
- **Robots:** search pages `noindex, follow`; cart/checkout/orders/
  account/preview `noindex, nofollow`.
- **Sitemap / robots:** `/robots.txt` + `/sitemap.xml` (home, shop,
  published pages, active products; LIMIT 5000 each;
  `public, max-age=3600`).
- **Redirects:** `redirects` table + owner API; duplicate source =
  `redirect_exists` 409; GET-only lookup, query string kept.
- **Structured data:** JSON-LD WebSite + Product (cheapest active
  variant price as decimal; `<` escaped `\u003c`).
- **Cache:** public GETs `public, max-age=60` + `Vary: Host`;
  301s public-3600, 302s private.
- **A11y hooks that serve SEO:** skip link, `<main id="main">`,
  `:focus-visible`.

## Rules for new routes (slices 1–3 must follow)
- Unique canonical per indexable entity; configurable SEO aliases
  and 301 redirects — never two indexable URLs for one entity
  (collections vs categories: one kind per route, §7 of the matrix).
- Protect checkout/account from indexing. Never index faceted /
  filtered URL variants — canonical to the unfiltered collection.
- Variant URLs: canonical to the product, never an indexable
  explosion of variant URLs.
- Sold-out / discontinued products: keep the page with an honest
  state or 410 + redirect to the replacement — never a fake
  in-stock claim.
- Structured data must never contradict visible page data. Review /
  AggregateRating schema ONLY for genuine eligible reviews.
- Hreflang only when localized variants actually exist (§17 — not
  built yet; do not emit hreflang for a single-locale store).
- Titles / meta / H1 unique per page; alt text required on images
  (builder enforces alt text on publish where it controls content).

## Not built (honest limits)
- No real CDN provisioned; no CWV numbers yet (needs real traffic).
- No SEO control center (scorecard, bulk titles, duplicates,
  Search Console, crawl diagnostics) — Phase 2/3.
- No product feeds (Merchant Center / social catalogs) — P4/P5.
- No MerchantReturnPolicy / OfferShippingDetails JSON-LD yet.
