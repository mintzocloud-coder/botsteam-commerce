# Storefront — first-party custom storefront

Own pages, own builder, no Shopify/WooCommerce. The storefront is
the public face of a store: it resolves the store from the request's
Host header, then renders that store's pages (P2-03 onward).

## Run

```sh
DATABASE_URL=postgresql://commerce_app:commerce_app@localhost:5432/commerce_test PORT=3101 npm start
```

`DATABASE_URL` is required (see `packages/config`). `PORT` defaults
to 3101.

## P2-01 — multi-domain routing

A storefront request arrives with only a Host header — no session,
no org context. The hostname IS what discovers the store.

- `resolve_store_by_domain(hostname)` (migration 0013) returns the
  store + org, or nothing. Exact match on a verified domain wins;
  else a single-level wildcard (`*.example.com` matches
  `a.example.com`, not `a.b.example.com`, not `example.com`).
  Unverified domains never route. Hostnames are normalized
  (lowercase, port stripped, one trailing dot stripped). No www
  magic — `www.shop.example.com` resolves only if registered.
- A host no store serves gets **404 `store_not_found`** — never a
  default store.
- Every response carries an `X-Trace-Id` (client-supplied when
  valid, else minted).

The response is currently a JSON stub naming the resolved store —
HTML rendering lands in P2-03. The routing contract is pinned by
`src/routing.test.mjs` (real HTTP + real Postgres).

## P2-03 — rendering

`GET /` renders the published `home` page's blocks (or a default
storefront when there is none); `GET /p/:slug` a published page;
`GET /products/:slug` a product detail page; `GET /search?q=` a
name/slug search. Only active products and published pages are
ever visible. Every database/request value is escaped before it
reaches the HTML. Prices format from integer minor units.
Category pages wait on the categories table (deferred from P1-02).

## P2-04 — navigation, filters, pagination

The header nav is built from the store's published pages (Home +
Shop + each page; drafts never appear). `GET /shop` lists all
active products with a filter form (search text, min/max price in
paise, sort) and 12 per page; `/search` shares the same listing.
Out-of-range pages clamp to the last page; bad sort/price/page
values fall back to defaults. An empty search says so honestly.

## P2-05 — cart

The guest cart is keyed by a cookie (raw token in the cookie,
SHA-256 hash stored; store-scoped). The PDP carries an add-to-
cart form; adding the same variant twice merges the quantities.
`GET /cart` shows the lines with quantity forms, remove buttons
and the total. "Proceed to checkout" creates the checkout
session and redirects to `/checkout/:id` (that page is P2-06).
Known gap: no CSRF token on the cart forms in v1 — SameSite=Lax
is the mitigation.

## P2-06 — guest checkout

`GET /checkout/:id` shows the order summary and the guest's
contact/shipping form. Placing the order creates the customer
(upsert by org + email), the shipping address, the order + lines
(order number from a sequence; total trigger-maintained), converts
the cart and writes an audit row — in one transaction. The order
sits at 'placed' with NO payment intent (payment is P3). Placing
twice returns the first order; expired checkouts and expired
quotes refuse the placement honestly. `GET /orders/:id` is the
confirmation, keyed to the cart cookie.

## P2-07 — customer account

An account in v1 is a browser session issued when an order is
placed (30 days, HttpOnly SameSite=Lax cookie). `/account`
shows the customer's details, addresses and orders; each order
opens to its lines, its fulfillment tracking timeline and its
returns (one open return per order). Addresses can be added and
the default moved. Sign-in by email link arrives with the
email-provider work.

## P2-08 — legal, FAQ, contact

Terms, privacy, returns and FAQ are **the owner's words**: they
are published pages (P2-02), and the storefront footer links
only the standard pages the owner actually published — a draft
or missing page never appears as a dead link, and no generic
legal text is invented for the store. (`/contact` is the one
interactive page: the form validates name/email/message and
stores the message in the inbox as provider `contact-form`,
durable and org-scoped; the owner reads it from the admin side.
No email is sent in v1, and there is no rate limit on the form
yet — a bot could spam the inbox; that is P8 hardening.)

## P2-09 — owner preview

`/preview/:storeId/...` renders the store before its domain is
live. The store is named in the URL and ownership is proved
with an `owner_token` cookie (the P1-11 owner session, hash
only in the DB). No verified domain is needed. A missing
session, another org's store, or a missing store is the same
404 as an unknown host — nothing about it ever leaks. The
storefront renders with a "Preview — this store is not live
yet" banner. Preview is read-only viewing: cart, checkout,
orders, account and every POST are 404s there, and the contact
form is disabled in preview (it would leave preview mode).

## P2-10 — SEO, redirects, cache, a11y

- **Canonical.** Every public page carries `<link rel="canonical">`
  for the store's primary *verified* domain (else the request
  host), with the clean path and no query string. Search results
  are `noindex, follow` with a bare `/search` canonical;
  cart/checkout/orders/account are `noindex, nofollow`; preview
  pages are noindex even though they carry the live canonical.
- **Redirects.** The owner manages `redirects` (source → target,
  301/302) through the API; the storefront checks them before
  its own routing (GET only, query string kept). A GET with a
  trailing slash or uppercase letters 301s to the clean lowercase
  path; POSTs are never rewritten.
- **Sitemaps.** `/robots.txt` allows everything except the
  transactional paths and names the sitemap. `/sitemap.xml`
  lists home, `/shop`, published pages and active products
  (capped at 5000 each).
- **Schema.** The home page carries WebSite JSON-LD; the product
  page carries Product JSON-LD (cheapest active variant price
  as a decimal, InStock/OutOfStock). `<` is escaped to `\u003c`
  inside the script tag, so a product name can never break out.
- **Cache / CDN.** Public GETs of public pages are
  `public, max-age=60` with `Vary: Host` (the store is resolved
  from the Host header — a shared cache must not serve store A's
  page for store B). Transactional, preview and error responses
  are `private, no-store`. No real CDN is provisioned — that is
  an external step; the storefront is CDN-ready (host-varying
  cache headers, no cookies on public GETs, no static assets in
  v1). No Core Web Vitals numbers exist yet: they need real
  traffic and a browser measurement, which no code change can
  produce.
- **A11y.** Skip-to-content link, `<main id="main">`,
  `:focus-visible` outline. Form controls already had labels.

## P2-11 — site revisions and feature flags

- **Revisions.** A site revision is an immutable snapshot of the
  store's whole site content — every theme and every page with
  its blocks. The owner creates a draft revision from the live
  content, publishes it (the snapshot replaces the live tables
  in one transaction), or rolls back to a published or superseded
  revision (which creates a *new* revision copying the old
  snapshot and publishes it — history is append-only, nothing is
  ever rewritten). Exactly one revision is published per store.
  The storefront reads the live tables, so a published revision
  is visible immediately.
- **Flags.** `store_flags` holds per-store on/off switches (the
  key is a lowercase slug; absent means the feature's default).
  In v1 the storefront consults exactly one flag, `contact-form`:
  off hides the contact form and its POST is a 404.

## Why domains is not FORCE RLS

`domains` is RLS-enabled but deliberately NOT forced (see migration
0013's header). The SECURITY DEFINER resolver must read it before
any org context exists, and the owner bypasses RLS only on a
non-forced table. The app role is still fully RLS-enforced, and
`org_id` is denormalized onto domains and pinned by a trigger, so
the resolver never needs to read the FORCED stores table.

## P2-12 — unique store-from-template E2E

`src/e2e.test.mjs` runs both servers against one pool and drives two
distinct branded stores from the wizard template through the whole
journey — wizard, domain verification, product, page publish, revision
1, guest cart/checkout/order — with cross-store isolation asserted at
every step. It is the item that proved the template actually goes live:
it caught the empty-tokens theme crash, the snapshot schema refusing
empty tokens, and the missing page-publish API. The storefront renders
a theme with missing tokens by merging the built-in defaults
(`resolveTokens` in `theme.mjs`); a stored theme is never required to
carry all six colors and both fonts.
