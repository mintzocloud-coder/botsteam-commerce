// @botsteam-commerce/storefront — server-side HTML rendering.
//
// No framework, no templating dependency: plain functions that
// build strings. The one rule that matters: EVERY value that came
// from the database or the request goes through escapeHtml().
// A product named <script>alert(1)</script> must render as text,
// never as markup — pinned by the render tests.
import { DEFAULT_TOKENS } from "./theme.mjs";
import { websiteJsonLd, productJsonLd } from "./seo.mjs";
import { SUPPORTED_LOCALES } from "@botsteam-commerce/commerce-core";

export function escapeHtml(value) {
  return String(value ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
}

/** Integer minor units -> a formatted amount (₹1,999.00). */
export function formatPrice(minor, currency) {
  return new Intl.NumberFormat("en-US", { style: "currency", currency }).format(minor / 100);
}

/**
 * hreflang tags for a page, built from the store's REAL
 * store_locales rows + SUPPORTED_LOCALES (validation.mjs).
 * `locales` are store_locales rows ({ locale, is_default });
 * `canonical` is the page's canonical URL (no query string).
 * The default locale points at the canonical itself; every other
 * enabled locale points at `canonical?lang=<code>` — the same
 * ?lang= scheme the language switcher uses. An x-default tag
 * always points at the canonical. A store with one locale only
 * emits a SINGLE self-referencing hreflang (x-default) — never
 * locales the store does not have, never an invented locale.
 * No canonical -> no tags. Unknown locale codes are dropped.
 */
export function buildHreflangTags(locales, canonical, defaultLocale = "en") {
  if (!canonical || typeof canonical !== "string") return [];
  const supported = new Set(SUPPORTED_LOCALES.map((l) => l.code));
  const enabled = (locales ?? []).filter((l) => l && supported.has(l.locale));
  // A store with no store_locales rows still HAS one locale: the
  // resolved default (resolveLocale falls back to "en"). That
  // single locale emits one self-referencing x-default tag — the
  // store never emits a locale it does not have, and never emits
  // nothing. An unsupported default emits nothing rather than a
  // made-up tag.
  if (enabled.length === 0) {
    return supported.has(defaultLocale) ? [{ locale: "x-default", href: canonical }] : [];
  }
  if (enabled.length === 1) return [{ locale: "x-default", href: canonical }];
  const def = enabled.find((l) => l.is_default) ?? enabled.find((l) => l.locale === "en") ?? enabled[0];
  const tags = enabled.map((l) => ({
    locale: l.locale,
    href: l.locale === def.locale ? canonical : `${canonical}?lang=${l.locale}`,
  }));
  tags.push({ locale: "x-default", href: canonical });
  return tags;
}

export function shell({ title, brand, tokens, body, nav, legal, chrome, preview, canonical, robots, jsonLd, hreflang }) {
  const t = tokens ?? DEFAULT_TOKENS;
  const navHtml = (nav ?? [])
    .map((n) => `<a href="${escapeHtml(n.href)}">${escapeHtml(n.label)}</a>`)
    .join(" &middot; ");
  const c = chrome ?? {};
  const announcements = c.announcements ?? [];
  const navCategories = c.navCategories ?? [];
  const navCollections = c.navCollections ?? [];
  const wishlistCount = c.wishlistCount ?? 0;
  const cartCount = c.cartCount ?? 0;
  const announcementHtml = announcements
    .map(
      (a) => `<div class="announcement" data-announce="${escapeHtml(a.id)}"><p>${escapeHtml(a.message)}${a.cta_href ? ` <a href="${escapeHtml(a.cta_href)}">${escapeHtml(a.cta_label ?? "Learn more")}</a>` : ""} <button type="button" data-dismiss-announce="${escapeHtml(a.id)}" aria-label="Dismiss announcement">&times;</button></p></div>`,
    )
    .join("\n");
  const categoryMenu =
    navCategories.length === 0
      ? ""
      : `<details class="nav-menu"><summary>Categories</summary><ul>${navCategories.map((cat) => `<li><a href="/categories/${escapeHtml(cat.slug)}">${escapeHtml(cat.title)}</a></li>`).join("")}</ul></details>`;
  const collectionsLink = navCollections.length === 0 ? "" : ` &middot; <a href="/collections">Collections</a>`;
  const compareQuizLinks = ` &middot; <a href="/compare">Compare</a> &middot; <a href="/quiz">Gift quiz</a>`;
  const shopLinks = ` &middot; <a href="/deals">Deals</a> &middot; <a href="/bundles">Bundles</a> &middot; <a href="/new-arrivals">New arrivals</a> &middot; <a href="/reviews">Reviews</a> &middot; <a href="/brands">Brands</a>`;
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<link rel="manifest" href="/manifest.webmanifest">
<meta name="theme-color" content="${t.colors.primary}">
<title>${escapeHtml(title)}</title>
${canonical ? `<link rel="canonical" href="${escapeHtml(canonical)}">` : ""}
${(hreflang ?? []).map((h) => `<link rel="alternate" hreflang="${escapeHtml(h.locale)}" href="${escapeHtml(h.href)}">`).join("\n")}
${robots ? `<meta name="robots" content="${escapeHtml(robots)}">` : ""}
${jsonLd ? `<script type="application/ld+json">${JSON.stringify(jsonLd).replace(/</g, "\\u003c")}</script>` : ""}
<style>
:root { --bg: ${t.colors.background}; --surface: ${t.colors.surface}; --text: ${t.colors.text}; --muted: ${t.colors.muted}; --primary: ${t.colors.primary}; --accent: ${t.colors.accent}; --radius: ${t.spacing.radius}; --max: ${t.spacing.containerMaxWidth}px; }
body { margin: 0; background: var(--bg); color: var(--text); font-family: ${t.fonts.body}; }
h1, h2, h3 { font-family: ${t.fonts.heading}; }
.container { max-width: var(--max); margin: 0 auto; padding: 0 16px; }
header { background: var(--surface); border-bottom: 1px solid var(--muted); position: sticky; top: 0; z-index: 20; }
header a { color: var(--text); text-decoration: none; }
.mobile-nav { display: none; }
@media (max-width: 640px) {
  .mobile-nav { display: flex; position: fixed; left: 0; right: 0; bottom: 0; z-index: 20; background: var(--surface); border-top: 1px solid var(--muted); justify-content: space-around; padding: 10px 4px calc(10px + env(safe-area-inset-bottom)); }
  .mobile-nav a { color: var(--text); text-decoration: none; font-size: 14px; }
  body { padding-bottom: 52px; }
}
.gallery { display: grid; grid-template-columns: repeat(auto-fill, minmax(160px, 1fr)); gap: 12px; }
.gallery img { max-width: 100%; border-radius: var(--radius); }
.badge { display: inline-block; background: var(--accent); color: var(--bg); border-radius: var(--radius); padding: 2px 8px; margin-right: 6px; font-size: 13px; }
.stars { color: var(--primary); letter-spacing: 1px; }
nav { padding: 8px 0; }
.grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(220px, 1fr)); gap: 16px; }
.card { background: var(--surface); border-radius: var(--radius); padding: 16px; }
.card a { color: var(--text); text-decoration: none; }
.price { color: var(--primary); font-weight: 700; }
.btn { display: inline-block; background: var(--primary); color: var(--bg); padding: 10px 18px; border-radius: var(--radius); text-decoration: none; }
.hero { padding: 48px 0; }
.muted { color: var(--muted); }
.text-center { text-align: center; }
.text-right { text-align: right; }
.pagination { margin: 24px 0; }
.pagination a { color: var(--accent); }
:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
.skip-link { position: absolute; left: -9999px; }
.announcement { background: var(--primary); color: var(--bg); text-align: center; padding: 8px 16px; }
.announcement a { color: var(--bg); }
.announcement button { background: none; border: none; color: var(--bg); cursor: pointer; font-size: 18px; }
.search { display: flex; gap: 8px; padding: 8px 0; position: relative; }
.search input { flex: 1; padding: 8px; border: 1px solid var(--muted); border-radius: var(--radius); }
#suggest { position: absolute; top: 100%; left: 0; right: 0; background: var(--surface); border: 1px solid var(--muted); border-radius: var(--radius); z-index: 10; }
#suggest a { display: block; padding: 8px 12px; }
.nav-menu { display: inline-block; }
.nav-menu ul { list-style: none; margin: 0; padding: 8px 0; }
.skip-link:focus { position: static; }
</style>
</head>
<body>
<a class="skip-link" href="#main">Skip to content</a>
${announcementHtml}<header><div class="container"><p><a href="/">${escapeHtml(brand ?? title)}</a></p><form class="search" action="/search" method="get" role="search"><label class="skip-link" for="q">Search products</label><input id="q" name="q" type="search" placeholder="Search products\u2026" autocomplete="off"><div id="suggest" role="listbox" hidden></div><button type="submit">Search</button></form><nav>${navHtml}${collectionsLink}${compareQuizLinks}${shopLinks}${categoryMenu} &middot; <a href="/account/wishlist">Wishlist${wishlistCount > 0 ? ` (${wishlistCount})` : ""}</a> &middot; <details class="cart-drawer"><summary>Cart${cartCount > 0 ? ` (${cartCount})` : ""}</summary>${(c.cartLines ?? []).length === 0 ? `<p class="muted">Your cart is empty.</p>` : `<ul>${(c.cartLines ?? []).map((l) => `<li><a href="/products/${escapeHtml(l.product_slug)}">${escapeHtml(l.product_name)}</a> &times; ${l.quantity} — ${escapeHtml(formatPrice(l.line_total_minor, l.currency))}</li>`).join("")}</ul><p><strong>Subtotal: ${escapeHtml(formatPrice(c.cartTotalMinor ?? 0, c.currency ?? "INR"))}</strong></p>`}<p><a href="/cart">View cart</a></p></details></nav></div></header><nav class="mobile-nav" aria-label="Mobile"><a href="/">Home</a><a href="/shop">Shop</a><a href="/deals">Deals</a><a href="/account/wishlist">Wishlist</a><a href="/cart">Cart${cartCount > 0 ? ` (${cartCount})` : ""}</a></nav><script>
(function () {
  document.querySelectorAll("[data-dismiss-announce]").forEach(function (btn) {
    btn.addEventListener("click", function () {
      var id = btn.getAttribute("data-dismiss-announce");
      document.cookie = "dismiss_ann_" + id + "=1; path=/; max-age=31536000";
      var bar = document.querySelector('[data-announce="' + id + '"]');
      if (bar) bar.remove();
    });
  });
  var input = document.getElementById("q");
  var box = document.getElementById("suggest");
  if (!input || !box) return;
  var timer = null;
  input.addEventListener("input", function () {
    clearTimeout(timer);
    var q = input.value.trim();
    if (q.length < 2) { box.hidden = true; box.innerHTML = ""; return; }
    timer = setTimeout(function () {
      fetch("/search/suggest?q=" + encodeURIComponent(q))
        .then(function (r) { return r.json(); })
        .then(function (data) {
          var html = "";
          (data.products || []).forEach(function (p) { html += '<a role="option" href="/p/' + p.slug + '">' + p.name + "</a>"; });
          (data.collections || []).forEach(function (col) { html += '<a role="option" href="/' + (col.kind === "category" ? "categories" : "collections") + "/" + col.slug + '">' + col.title + "</a>"; });
          box.innerHTML = html;
          box.hidden = html === "";
        })
        .catch(function () { box.hidden = true; });
    }, 150);
  });
  input.addEventListener("keydown", function (e) { if (e.key === "Escape") { box.hidden = true; } });
  document.addEventListener("click", function (e) { if (!box.contains(e.target) && e.target !== input) box.hidden = true; });
  if ("serviceWorker" in navigator) {
    navigator.serviceWorker.register("/sw.js").catch(function () { /* offline support is best-effort */ });
  }
})();
</script>
${preview ? `<div class="container"><p><strong>Preview</strong> — this store is not live yet. Only the owner can see this page.</p></div>` : ""}
<main class="container" id="main">
${body}
</main>
${(legal ?? []).length || c.localeSwitcherHtml ? `<footer><div class="container"><nav>${(legal ?? []).map((n) => `<a href="${escapeHtml(n.href)}">${escapeHtml(n.label)}</a>`).join(" &middot; ")}</nav>${c.localeSwitcherHtml ?? ""}<p class="muted">Prices in ${escapeHtml(c.currency ?? "INR")} — the store's currency. Country and language follow the picker above; no other currencies are offered.</p></div></footer>` : ""}
</body>
</html>`;
}

/** Listing query keys: engine names -> URL names. Pagination used to
 * emit `minPrice=` (the engine's key), which the parser ignores, so
 * a price filter silently vanished on page 2 — the map fixes that. */
const LISTING_PARAM_NAMES = { minPrice: "min_price", maxPrice: "max_price", categories: "category", ratingMin: "rating", availability: "avail" };

function listingSearchParams(params, overrides = {}) {
  const merged = { ...params, ...overrides };
  const sp = new URLSearchParams();
  for (const [k, v] of Object.entries(merged)) {
    if (v === "" || v === null || v === undefined) continue;
    const name = LISTING_PARAM_NAMES[k] ?? k;
    if (Array.isArray(v)) {
      for (const item of v) sp.append(name, String(item));
    } else {
      sp.set(name, String(v));
    }
  }
  return sp;
}

/** A link to another page of the same listing, keeping q/filters/sort. */
function pageHref(base, params, page) {
  const sp = listingSearchParams(params);
  sp.set("page", String(page));
  return `${base}?${sp.toString()}`;
}

/** A listing link with some filters replaced (null/undefined clears). */
function facetHref(base, params, overrides) {
  const sp = listingSearchParams(params, overrides);
  sp.delete("page");
  return `${base}?${sp.toString()}`;
}

function filterForm(base, { q, minPrice, maxPrice, sort, categories = [], ratingMin = null, availability = null }, facets = null) {
  const opt = (value, label) => `<option value="${value}"${sort === value ? " selected" : ""}>${label}</option>`;
  const selectedCats = new Set(categories);
  const categoryHtml =
    !facets || facets.categories.length === 0
      ? ""
      : `<fieldset><legend>Category</legend>${facets.categories
          .map(
            (c) => `<label><input type="checkbox" name="category" value="${escapeHtml(c.slug)}"${selectedCats.has(c.slug) ? " checked" : ""}> ${escapeHtml(c.title)} (${c.n})</label>`,
          )
          .join(" ")}</fieldset>`;
  const priceHtml = !facets
    ? ""
    : minPrice !== null || maxPrice !== null
      ? `<p>Price: ${minPrice !== null ? `from ${escapeHtml(formatPrice(minPrice, facets.currency ?? "USD"))}` : ""}${maxPrice !== null ? ` to ${escapeHtml(formatPrice(maxPrice, facets.currency ?? "USD"))}` : ""} <a href="${escapeHtml(facetHref(base, { q, minPrice, maxPrice, sort, categories, ratingMin, availability }, { minPrice: null, maxPrice: null }))}">Clear price</a></p>`
      : facets.priceBands.length === 0
        ? ""
        : `<fieldset><legend>Price</legend>${facets.priceBands
            .map(
              (b) => `<a href="${escapeHtml(facetHref(base, { q, minPrice, maxPrice, sort, categories, ratingMin, availability }, { minPrice: b.min, maxPrice: b.max }))}">${escapeHtml(formatPrice(b.min, facets.currency ?? "USD"))} – ${escapeHtml(formatPrice(b.max, facets.currency ?? "USD"))} (${b.count})</a>`,
            )
            .join(" &middot; ")}</fieldset>`;
  const ratingHtml =
    !facets || facets.ratings.every((r) => r.count === 0)
      ? ""
      : `<fieldset><legend>Rating</legend>${facets.ratings
          .filter((r) => r.count > 0)
          .map(
            (r) =>
              ratingMin === r.minRating
                ? `<strong>${r.minRating}★ &amp; up (${r.count})</strong> <a href="${escapeHtml(facetHref(base, { q, minPrice, maxPrice, sort, categories, ratingMin, availability }, { ratingMin: null }))}">Clear</a>`
                : `<a href="${escapeHtml(facetHref(base, { q, minPrice, maxPrice, sort, categories, ratingMin, availability }, { ratingMin: r.minRating }))}">${r.minRating}★ &amp; up (${r.count})</a>`,
          )
          .join(" &middot; ")}</fieldset>`;
  const availHtml =
    !facets || facets.availability.every((a) => a.count === 0)
      ? ""
      : `<fieldset><legend>Availability</legend>${facets.availability
          .map(
            (a) =>
              availability === a.key
                ? `<strong>${a.key === "in" ? "In stock" : "Out of stock"} (${a.count})</strong> <a href="${escapeHtml(facetHref(base, { q, minPrice, maxPrice, sort, categories, ratingMin, availability }, { availability: null }))}">Clear</a>`
                : `<a href="${escapeHtml(facetHref(base, { q, minPrice, maxPrice, sort, categories, ratingMin, availability }, { availability: a.key }))}">${a.key === "in" ? "In stock" : "Out of stock"} (${a.count})</a>`,
          )
          .join(" &middot; ")}</fieldset>`;
  return `<form method="get" action="${escapeHtml(base)}">
<p><label>Search <input type="search" name="q" value="${escapeHtml(q ?? "")}"></label>
<label>Min price (paise) <input type="number" name="min_price" min="0" value="${escapeHtml(minPrice ?? "")}"></label>
<label>Max price (paise) <input type="number" name="max_price" min="0" value="${escapeHtml(maxPrice ?? "")}"></label>
<label>Sort <select name="sort">${opt("newest", "Newest")}${opt("price_asc", "Price: low to high")}${opt("price_desc", "Price: high to low")}${opt("name_asc", "Name A–Z")}</select></label>
<button type="submit">Apply</button></p>
${categoryHtml}${priceHtml}${ratingHtml}${availHtml}</form>`;
}

/** A paginated product listing (shared by /shop and /search). */
export function renderListing({ store, tokens, nav, legal, chrome, preview, canonical, robots, heading, base, params, listing, currency, intro, emptyMessage, hideFilters, languageSwitcherHtml = "", facets = null }) {
  const { items, total, page, totalPages } = listing;
  const grid =
    items.length === 0
      ? `<p class="muted">${escapeHtml(emptyMessage ?? "No products matched.")}</p>`
      : `<div class="grid">${items.map((p) => productCard(p, currency)).join("\n")}</div>`;
  const pager =
    totalPages <= 1
      ? ""
      : `<p class="pagination">Page ${page} of ${totalPages} &middot; ${total} product${total === 1 ? "" : "s"}${
          page > 1 ? ` &middot; <a href="${escapeHtml(pageHref(base, params, page - 1))}">&larr; Previous</a>` : ""
        }${page < totalPages ? ` &middot; <a href="${escapeHtml(pageHref(base, params, page + 1))}">Next &rarr;</a>` : ""}</p>`;
  return shell({
    title: `${heading} — ${store.name}`,
    brand: store.name,
    tokens,
    nav,
    legal,
    chrome,
    preview,
    canonical,
    robots,
    body: `<h1>${escapeHtml(heading)}</h1>${languageSwitcherHtml}${intro ? `<p>${escapeHtml(intro)}</p>` : ""}${hideFilters ? "" : filterForm(base, params, facets ? { ...facets, currency: currency ?? "USD" } : null)}${grid}${pager}`,
  });
}

/** Collections / categories overview: one tile per published collection with its real product count. */
export function renderCollectionsOverview({ store, tokens, nav, legal, chrome, preview, canonical, robots, heading, base, kind, collections }) {
  const tiles =
    collections.length === 0
      ? `<p class="muted">No ${kind === "category" ? "categories" : "collections"} yet.</p>`
      : `<div class="grid">${collections
          .map(
            (c) => `<article class="card">
<a href="${base}/${escapeHtml(c.slug)}"><h3>${escapeHtml(c.title)}</h3></a>
<p class="muted">${c.product_count} product${c.product_count === 1 ? "" : "s"}</p>
${c.description ? `<p>${escapeHtml(c.description)}</p>` : ""}
</article>`,
          )
          .join("\n")}</div>`;
  return shell({
    title: `${heading} — ${store.name}`,
    brand: store.name,
    tokens,
    nav,
    legal,
    chrome,
    preview,
    canonical,
    robots,
    body: `<h1>${escapeHtml(heading)}</h1>${tiles}`,
  });
}

export function renderBlogList({ store, tokens, nav, legal, chrome, preview, canonical, robots, posts }) {
  const list =
    posts.length === 0
      ? `<p class="muted">No posts yet.</p>`
      : `<div class="grid">${posts
          .map(
            (p) => `<article class="card">
<a href="/blog/${escapeHtml(p.slug)}"><h3>${escapeHtml(p.title)}</h3></a>
${p.published_at ? `<p class="muted">${escapeHtml(new Date(p.published_at).toISOString().slice(0, 10))}</p>` : ""}
</article>`,
          )
          .join("\n")}</div>`;
  return shell({
    title: `Blog — ${store.name}`,
    brand: store.name,
    tokens,
    nav,
    legal,
    chrome,
    preview,
    canonical,
    robots,
    body: `<h1>Blog</h1>${list}`,
  });
}

export function renderBlogPost({ store, tokens, nav, legal, chrome, preview, canonical, robots, post }) {
  const paragraphs = post.body
    .split(/\n\s*\n/)
    .map((para) => `<p>${escapeHtml(para.trim())}</p>`)
    .join("\n");
  return shell({
    title: `${post.title} — ${store.name}`,
    brand: store.name,
    tokens,
    nav,
    legal,
    chrome,
    preview,
    canonical,
    robots,
    body: `<h1>${escapeHtml(post.title)}</h1>
${post.published_at ? `<p class="muted">${escapeHtml(new Date(post.published_at).toISOString().slice(0, 10))}</p>` : ""}
${paragraphs}`,
  });
}

/** Stars from VERIFIED reviews only — no rating is ever invented:
 * without an approved review there is no star row at all. */
export function renderStars(average, count) {
  if (average === null || average === undefined || !count) return "";
  const full = Math.round(Number(average));
  return `<p><span class="stars" aria-label="${Number(average).toFixed(1)} out of 5">${"★".repeat(Math.max(0, Math.min(5, full)))}${"☆".repeat(5 - Math.max(0, Math.min(5, full)))}</span> ${Number(average).toFixed(1)} (${count} verified review${count === 1 ? "" : "s"})</p>`;
}

/**
 * A product card (Blueprint §6.1). The signature stays
 * (product, currency): every enrichment rides on the product
 * object itself — thumbnail_url (primary product_media),
 * discount_minor / discounted_price_minor (a real active
 * promotion), average_rating / review_count (approved reviews
 * only), has_verified_review, units_sold (real order lines),
 * default_variant_id (first active variant, for quick-add).
 * A field that is absent simply renders nothing — a card never
 * invents a photo, a badge, a rating or stock.
 */
export function productCard(product, currency) {
  const discountHtml =
    product.discount_minor > 0
      ? ` <del>${escapeHtml(formatPrice(product.price_minor, currency))}</del> <strong>${escapeHtml(formatPrice(product.discounted_price_minor, currency))}</strong>`
      : `From ${escapeHtml(formatPrice(product.price_minor, currency))}`;
  const thumb = product.thumbnail_url
    ? `<a href="/products/${escapeHtml(product.slug)}"><img src="${escapeHtml(product.thumbnail_url)}" alt="${escapeHtml(product.thumbnail_alt ?? product.name)}" style="max-width:100%" loading="lazy"></a>`
    : "";
  const badges = [
    product.discount_minor > 0 ? `<span class="badge">Save ${escapeHtml(formatPrice(product.discount_minor, currency))}</span>` : "",
    product.units_sold > 0 ? `<span class="badge">Best seller</span>` : "",
    product.has_verified_review ? `<span class="badge">Verified purchase</span>` : "",
  ]
    .filter(Boolean)
    .join(" ");
  const quickAdd = product.default_variant_id
    ? `<form method="post" action="/cart/add" style="display:inline"><input type="hidden" name="variant_id" value="${escapeHtml(product.default_variant_id)}"><input type="hidden" name="quantity" value="1"><button type="submit">Quick add</button></form>`
    : "";
  const wishlist = `<form method="post" action="/wishlist/add" style="display:inline"><input type="hidden" name="product_id" value="${escapeHtml(product.id)}"><button type="submit">Save to wishlist</button></form>`;
  return `<article class="card">
${thumb}
<a href="/products/${escapeHtml(product.slug)}"><h3>${escapeHtml(product.name)}</h3></a>
${badges ? `<p>${badges}</p>` : ""}
${renderStars(product.average_rating, product.review_count)}
<p class="price">${discountHtml}</p>
<p>${quickAdd} ${wishlist}</p>
</article>`;
}

/**
 * One homepage section (Blueprint §5.1 — 19 types). The five
 * original types (hero, product_grid, text, image, spacer) plus
 * the ten Wave 0060 types below: trending, best_sellers, bundles,
 * new_arrivals, reviews, shoppable_video, trust, guides,
 * newsletter, deals — and category_grid for §5.1 #4. Every type
 * renders ONLY real data handed in through ctx by the server
 * (real order lines, approved reviews, approved bundles,
 * published posts/videos, active promotions); an empty source
 * renders an honest empty state, never invented content.
 * NOTE: page_blocks.type is CHECK-constrained in migration 0014
 * to the five original types — the new types render today from
 * the default homepage and from unit-passed page objects, and
 * become persistable once that CHECK is widened (migration work,
 * not storefront code).
 */
export function renderBlock(block, ctx) {
  const s = block.settings ?? {};
  switch (block.type) {
    case "hero":
      return `<section class="hero">
<h1>${escapeHtml(s.heading ?? "")}</h1>
${s.subheading ? `<p>${escapeHtml(s.subheading)}</p>` : ""}
${s.ctaLabel && s.ctaHref ? `<p><a class="btn" href="${escapeHtml(s.ctaHref)}">${escapeHtml(s.ctaLabel)}</a></p>` : ""}
${s.imageUrl ? `<p><img src="${escapeHtml(s.imageUrl)}" alt="" style="max-width:100%"></p>` : ""}
</section>`;
    case "product_grid": {
      const products = (ctx.products ?? []).slice(0, s.limit ?? 8);
      return `<section>
${s.title ? `<h2>${escapeHtml(s.title)}</h2>` : ""}
<div class="grid">${products.map((p) => productCard(p, ctx.currency)).join("\n")}</div>
</section>`;
    }
    case "text":
      return `<section class="text-${escapeHtml(s.align ?? "left")}"><p>${escapeHtml(s.body ?? "").replace(/\n/g, "<br>")}</p></section>`;
    case "image":
      return `<figure><img src="${escapeHtml(s.src ?? "")}" alt="${escapeHtml(s.alt ?? "")}" style="max-width:100%">${s.caption ? `<figcaption>${escapeHtml(s.caption)}</figcaption>` : ""}</figure>`;
    case "spacer":
      return `<div style="height:${Number(s.heightPx ?? 24)}px"></div>`;
    case "category_grid": {
      const categories = ctx.categories ?? [];
      if (categories.length === 0) return `<section><h2>${escapeHtml(s.title ?? "Shop by category")}</h2><p class="muted">No categories yet.</p></section>`;
      return `<section><h2>${escapeHtml(s.title ?? "Shop by category")}</h2><div class="grid">${categories
        .map(
          (c) => `<article class="card"><a href="/categories/${escapeHtml(c.slug)}"><h3>${escapeHtml(c.title)}</h3></a><p class="muted">${c.product_count} product${c.product_count === 1 ? "" : "s"}</p>${c.description ? `<p>${escapeHtml(c.description)}</p>` : ""}</article>`,
        )
        .join("\n")}</div></section>`;
    }
    case "trending": {
      const items = ctx.trending ?? [];
      if (items.length === 0) return `<section><h2>${escapeHtml(s.title ?? "Trending")}</h2><p class="muted">Nothing is trending yet — trending products appear here once customers start buying in the last 30 days.</p></section>`;
      return `<section><h2>${escapeHtml(s.title ?? "Trending")}</h2><div class="grid">${items.map((p) => productCard(p, ctx.currency)).join("\n")}</div><p><a href="/trending">See all trending</a></p></section>`;
    }
    case "best_sellers": {
      const items = ctx.bestSellers ?? [];
      if (items.length === 0) return `<section><h2>${escapeHtml(s.title ?? "Best sellers")}</h2><p class="muted">No best sellers yet — products appear here once customers buy them.</p></section>`;
      return `<section><h2>${escapeHtml(s.title ?? "Best sellers")}</h2><div class="grid">${items.map((p) => productCard(p, ctx.currency)).join("\n")}</div><p><a href="/best-sellers">See all best sellers</a></p></section>`;
    }
    case "bundles": {
      const bundles = ctx.bundles ?? [];
      if (bundles.length === 0) return `<section><h2>${escapeHtml(s.title ?? "Bundles")}</h2><p class="muted">No bundles yet — approved bundles appear here at their set price.</p></section>`;
      return `<section><h2>${escapeHtml(s.title ?? "Bundles")}</h2>${renderBundleSection(bundles, { currency: ctx.currency })}<p><a href="/bundles">See all bundles</a></p></section>`;
    }
    case "new_arrivals": {
      const items = ctx.newArrivals ?? [];
      if (items.length === 0) return `<section><h2>${escapeHtml(s.title ?? "New arrivals")}</h2><p class="muted">No new arrivals yet.</p></section>`;
      return `<section><h2>${escapeHtml(s.title ?? "New arrivals")}</h2><div class="grid">${items.map((p) => productCard(p, ctx.currency)).join("\n")}</div><p><a href="/new-arrivals">See all new arrivals</a></p></section>`;
    }
    case "reviews": {
      const reviews = ctx.reviews ?? [];
      if (reviews.length === 0) return `<section><h2>${escapeHtml(s.title ?? "What customers say")}</h2><p class="muted">No verified reviews yet — only customers who bought a product can review it, and only approved reviews are shown.</p></section>`;
      return `<section><h2>${escapeHtml(s.title ?? "What customers say")}</h2><ul>${reviews
        .map(
          (r) => `<li>${renderStars(r.rating, 1)}<p>${escapeHtml(r.body)}</p><p class="muted">— ${escapeHtml(r.customer_name ?? "A customer")} on <a href="/products/${escapeHtml(r.product_slug)}">${escapeHtml(r.product_name)}</a></p></li>`,
        )
        .join("\n")}</ul><p><a href="/reviews">See all reviews</a></p></section>`;
    }
    case "shoppable_video": {
      const videos = ctx.videos ?? [];
      if (videos.length === 0) return "";
      return `<section>${renderVideosSection(videos)}</section>`;
    }
    case "trust": {
      // The owner's own promises, from the block settings only —
      // a promise the owner did not write is never rendered.
      const lines = Array.isArray(s.lines) ? s.lines.filter((l) => typeof l === "string" && l.trim().length > 0) : [];
      if (lines.length === 0) return "";
      return `<section><h2>${escapeHtml(s.title ?? "Why shop with us")}</h2><ul>${lines.map((l) => `<li>${escapeHtml(l)}</li>`).join("")}</ul></section>`;
    }
    case "guides": {
      const guides = ctx.guides ?? [];
      if (guides.length === 0) return `<section><h2>${escapeHtml(s.title ?? "Guides")}</h2><p class="muted">No guides published yet.</p></section>`;
      return `<section><h2>${escapeHtml(s.title ?? "Guides")}</h2><div class="grid">${guides
        .map(
          (g) => `<article class="card"><a href="/blog/${escapeHtml(g.slug)}"><h3>${escapeHtml(g.title)}</h3></a>${g.published_at ? `<p class="muted">${escapeHtml(new Date(g.published_at).toISOString().slice(0, 10))}</p>` : ""}</article>`,
        )
        .join("\n")}</div></section>`;
    }
    case "newsletter": {
      return `<section><h2>${escapeHtml(s.heading ?? "Stay in the loop")}</h2>${s.text ? `<p>${escapeHtml(s.text)}</p>` : ""}
<form method="post" action="/newsletter"><p><label>Email <input type="email" name="email" required></label> <button type="submit">Subscribe</button></p></form>
<p class="muted">One email at a time, no spam — and no email is ever sent by this store until it connects a mail provider. Your address is stored only as a signup request.</p></section>`;
    }
    case "deals": {
      const deals = ctx.deals ?? [];
      if (deals.length === 0) return `<section><h2>${escapeHtml(s.title ?? "Deals")}</h2><p class="muted">No discounted products right now — discounts appear here when the store runs a real promotion.</p></section>`;
      return `<section><h2>${escapeHtml(s.title ?? "Deals")}</h2><div class="grid">${deals.map((p) => productCard(p, ctx.currency)).join("\n")}</div><p><a href="/deals">See all deals</a></p></section>`;
    }
    default:
      return "";
  }
}

function renderBlocks(blocks, ctx) {
  return blocks.map((b) => renderBlock(b, ctx)).join("\n");
}

/** Home: the published 'home' page's blocks, or the default
 * storefront. `sections` is the server-loaded real data for the
 * Wave 0060 block types (trending, best sellers, bundles, new
 * arrivals, reviews, videos, guides, deals, categories) — the
 * default layout renders the full §5.1 order from it, and a
 * published page's blocks read the same ctx. */
export function renderHomePage({ store, tokens, nav, legal, chrome, preview, canonical, robots, hreflang, page, products, currency, sections = {} }) {
  const jsonLd = canonical ? websiteJsonLd(store.name, canonical) : undefined;
  const ctx = { products, currency, ...sections };
  const defaultBlocks = [
    { type: "hero", settings: { heading: store.name, subheading: "Browse the shop — every price is real, every review is from a verified buyer.", ctaLabel: "Shop now", ctaHref: "/shop" } },
    { type: "category_grid", settings: {} },
    { type: "trending", settings: {} },
    { type: "best_sellers", settings: {} },
    { type: "bundles", settings: {} },
    { type: "text", settings: { body: "Looking for a gift? Answer three questions and we will match real products from this store.", align: "center" } },
    { type: "new_arrivals", settings: {} },
    { type: "deals", settings: {} },
    { type: "reviews", settings: {} },
    { type: "shoppable_video", settings: {} },
    { type: "guides", settings: {} },
    { type: "newsletter", settings: {} },
  ];
  const body = page
    ? renderBlocks(page.blocks, ctx)
    : `${renderBlocks(defaultBlocks, ctx)}<section><h2>Shop by occasion</h2><p><a href="/gift-guide">Find the right gift</a> — the gift finder matches real products to your answers.</p></section>`;
  return shell({ title: store.name, brand: store.name, tokens, nav, legal, chrome, preview, canonical, robots, hreflang, jsonLd, body });
}

/** A published page by slug. */
export function renderPage({ store, tokens, nav, legal, chrome, preview, canonical, robots, hreflang, page, products, currency, sections = {} }) {
  return shell({ title: `${page.title} — ${store.name}`, brand: store.name, tokens, nav, legal, chrome, preview, canonical, robots, hreflang, body: renderBlocks(page.blocks, { products, currency, ...sections }) });
}

/** A product detail page. */
export function renderRecommendationsSection(recommendations, { sourceLabel = "Frequently bought together", currency = "USD" } = {}) {
  if (!recommendations || recommendations.length === 0) {
    return `<h2>${escapeHtml(sourceLabel)}</h2><p class="muted">No purchase history yet — recommendations will appear once customers buy products together.</p>`;
  }
  const rows = recommendations
    .map(
      (r) => `<li><a href="/products/${escapeHtml(r.recommended_slug)}?rec=${escapeHtml(r.id)}">${escapeHtml(r.recommended_name)}</a>${r.recommended_price_minor !== null && r.recommended_price_minor !== undefined ? ` — ${escapeHtml(formatPrice(r.recommended_price_minor, currency))}` : ""} <span class="muted">(bought together in ${Number(r.orders_together)} order${Number(r.orders_together) === 1 ? "" : "s"})</span></li>`,
    )
    .join("\n");
  return `<h2>${escapeHtml(sourceLabel)}</h2><ul>${rows}</ul><p class="muted">Recommendations come from real orders, never from guesswork.</p>`;
}

/** Shoppable video (§36): muted-first players, one per published
 * video. The play beacon is best-effort — a blocked beacon never
 * breaks playback. */
export function renderVideosSection(videos) {
  if (!videos || videos.length === 0) return "";
  const players = videos
    .map(
      (v) => `<figure>
<video controls preload="none" muted playsinline${v.thumbnail_url ? ` poster="${escapeHtml(v.thumbnail_url)}"` : ""} data-video-id="${escapeHtml(v.id)}" style="max-width:100%">
<source src="${escapeHtml(v.video_url)}" type="video/mp4">
Your browser does not play this video.
</video>
<figcaption><strong>${escapeHtml(v.title)}</strong>${v.caption ? ` — ${escapeHtml(v.caption)}` : ""}</figcaption>
</figure>`,
    )
    .join("\n");
  return `<h2>Video</h2>${players}<script>
(function () {
  var sent = {};
  document.querySelectorAll("video[data-video-id]").forEach(function (el) {
    el.addEventListener("play", function () {
      var id = el.getAttribute("data-video-id");
      if (sent[id]) return;
      sent[id] = true;
      fetch("/videos/" + encodeURIComponent(id) + "/engaged", { method: "POST" }).catch(function () {});
    });
  });
})();
</script>`;
}

/** An approved bundle on the PDP (§36/§37): the set price is the
 * D2C bundle's real set price — the members, the sum and the saving
 * are all shown, never a made-up discount. */
export function renderBundleSection(bundles, { currency = "USD" } = {}) {
  if (!bundles || bundles.length === 0) return "";
  return bundles
    .map((b) => {
      const sum = b.members.reduce((s, m) => s + Number(m.price_minor), 0);
      const saving = sum - Number(b.set_price_minor);
      return `<section><h2>Buy together — ${escapeHtml(b.name)}</h2>
<ul>${b.members.map((m) => `<li><a href="/products/${escapeHtml(m.product_slug)}">${escapeHtml(m.product_name)}</a> — ${escapeHtml(formatPrice(m.price_minor, m.currency))}</li>`).join("\n")}</ul>
<p>Separately: ${escapeHtml(formatPrice(sum, currency))}. Together: <strong>${escapeHtml(formatPrice(b.set_price_minor, currency))}</strong>${saving > 0 ? ` — you save ${escapeHtml(formatPrice(saving, currency))}` : ""}.</p>
<form method="post" action="/cart/bundles/${escapeHtml(b.id)}/add"><button type="submit">Add bundle to cart</button></form></section>`;
    })
    .join("\n");
}

/** Product comparison (§36): one column per product, real prices,
 * real ratings, real stock — no invented spec rows. */
export function renderComparePage({ store, tokens, nav, legal, chrome, preview, canonical, robots, products, currency, error = "" }) {
  const body =
    products.length === 0
      ? `<h1>Compare</h1>${error ? `<p class="muted">${escapeHtml(error)}</p>` : ""}<p class="muted">Nothing to compare yet — open a product and choose “Add to compare”.</p><p><a href="/shop">Browse the shop</a></p>`
      : `<h1>Compare (${products.length} of ${4})</h1>
${error ? `<p class="muted">${escapeHtml(error)}</p>` : ""}
<table><thead><tr><th></th>${products.map((p) => `<th><a href="/products/${escapeHtml(p.slug)}">${escapeHtml(p.name)}</a></th>`).join("")}</tr></thead><tbody>
<tr><th>Price from</th>${products.map((p) => `<td>${escapeHtml(formatPrice(p.price_minor, currency))}</td>`).join("")}</tr>
<tr><th>Variants</th>${products.map((p) => `<td>${p.variant_count}</td>`).join("")}</tr>
<tr><th>Rating</th>${products.map((p) => `<td>${p.average_rating !== null && p.average_rating !== undefined ? `${Number(p.average_rating).toFixed(1)} out of 5 (${p.review_count} review${p.review_count === 1 ? "" : "s"})` : "No reviews yet"}</td>`).join("")}</tr>
<tr><th>Stock</th>${products.map((p) => `<td>${p.stock_status === "in_stock" ? "In stock" : p.stock_status === "out_of_stock" ? "Out of stock" : "Unavailable"}</td>`).join("")}</tr>
<tr><th></th>${products.map((p) => `<td><form method="post" action="/compare/remove"><input type="hidden" name="product_id" value="${escapeHtml(p.id)}"><button type="submit">Remove</button></form></td>`).join("")}</tr>
</tbody></table>
<p class="muted">Prices are the lowest active variant; ratings are verified reviews only.</p>`;
  return shell({ title: `Compare — ${store.name}`, brand: store.name, tokens, nav, legal, chrome, preview, canonical, robots, body });
}

/** The concierge quiz (§36): gift/occasion/price/fit. The budget is
 * typed in the store currency's major units and converted to minor
 * on the server — the form never asks for paise or cents. */
export function renderQuizPage({ store, tokens, nav, legal, chrome, preview, canonical, robots, categories, currency, values = {}, errors = [], result = null }) {
  const v = { recipient: values.recipient ?? "someone_else", occasion: values.occasion ?? "birthday", budget: values.budget ?? "", categorySlug: values.categorySlug ?? "" };
  const occasionOpt = (value, label) => `<option value="${value}"${v.occasion === value ? " selected" : ""}>${label}</option>`;
  const errorHtml = errors.length === 0 ? "" : `<p class="muted">${errors.map((e) => escapeHtml(e)).join("<br>")}</p>`;
  const form = `<h1>Find the right gift</h1>
<p>Answer three questions and we will match real products from this store — ranked by verified reviews, never by guesswork.</p>
${errorHtml}
<form method="post" action="/quiz">
<p><label>Who is it for? <select name="recipient"><option value="someone_else"${v.recipient === "someone_else" ? " selected" : ""}>Someone else</option><option value="myself"${v.recipient === "myself" ? " selected" : ""}>Myself</option></select></label></p>
<p><label>Occasion <select name="occasion">${occasionOpt("birthday", "Birthday")}${occasionOpt("wedding", "Wedding")}${occasionOpt("festival", "Festival")}${occasionOpt("just_because", "Just because")}${occasionOpt("other", "Other")}</select></label></p>
<p><label>Maximum budget (${escapeHtml(currency)}) <input type="number" name="budget" min="0" step="1" value="${escapeHtml(v.budget)}" placeholder="Leave empty for any price"></label></p>
<p><label>Category <select name="category"><option value="">Any category</option>${categories.map((c) => `<option value="${escapeHtml(c.slug)}"${v.categorySlug === c.slug ? " selected" : ""}>${escapeHtml(c.title)}</option>`).join("")}</select></label></p>
<p><button type="submit">Find matches</button></p>
</form>`;
  let resultHtml = "";
  if (result) {
    const { products, session } = result;
    void session;
    resultHtml =
      products.length === 0
        ? `<h2>No matches</h2><p class="muted">Nothing in this store fits those answers right now — try a higher budget or any category. No product was invented to fill the gap.</p>`
        : `<h2>Matches (${products.length})</h2>
<p class="muted">Matched on your answers, ranked by verified reviews.</p>
<div class="grid">${products
          .map(
            (p) => `<article class="card">
<a href="/products/${escapeHtml(p.slug)}"><h3>${escapeHtml(p.name)}</h3></a>
<p class="price">From ${escapeHtml(formatPrice(p.price_minor, currency))}</p>
<p class="muted">${p.average_rating !== null && p.average_rating !== undefined ? `${Number(p.average_rating).toFixed(1)} out of 5 (${p.review_count} review${p.review_count === 1 ? "" : "s"})` : "No reviews yet"}</p>
</article>`,
          )
          .join("\n")}</div>`;
  }
  return shell({ title: `Gift quiz — ${store.name}`, brand: store.name, tokens, nav, legal, chrome, preview, canonical, robots, body: `${form}${resultHtml}` });
}

/** The PDP gallery (§5/§6): product_media in is_primary-first,
 * position order (the server orders the rows that way). Alt text
 * comes from the row; a product with no media gets an honest
 * empty state, never a stock photo. */
export function renderProductGallery(media, productName) {
  if (!media || media.length === 0) {
    return `<section><h2>Photos</h2><p class="muted">No photos for this product yet.</p></section>`;
  }
  const images = media.filter((m) => m.media_type === "image" || !m.media_type);
  if (images.length === 0) {
    return `<section><h2>Photos</h2><p class="muted">No photos for this product yet.</p></section>`;
  }
  return `<section><h2>Photos</h2><div class="gallery">${images
    .map(
      (m) => `<figure><img src="${escapeHtml(m.source_url)}" alt="${escapeHtml(m.alt_text ?? productName)}" loading="lazy"><figcaption>${escapeHtml(m.alt_text ?? "")}</figcaption></figure>`,
    )
    .join("\n")}</div></section>`;
}

export function renderProductPage({ store, tokens, nav, legal, chrome, preview, canonical, robots, hreflang, product, reviews = [], reviewSummary = null, reviewForm = null, sizeChartHtml = "", aPlusHtml = "", voiceHtml = "", languageSwitcherHtml = "", recommendationsHtml = "", videosHtml = "", bundleHtml = "", media = [], fitHtml = "", creatorHtml = "", s67Html = "" }) {
  const active = product.variants.filter((v) => v.status === "active");
  const rows = active
    .map((v) => `<li>${escapeHtml(v.sku)} — ${escapeHtml(formatPrice(v.price_minor, v.currency))}</li>`)
    .join("\n");
  const variantField =
    active.length > 1
      ? `<label>Variant <select name="variant_id">${active.map((v) => `<option value="${escapeHtml(v.id)}">${escapeHtml(v.sku)} — ${escapeHtml(formatPrice(v.price_minor, v.currency))}</option>`).join("\n")}</select></label>`
      : active.length === 1
        ? `<input type="hidden" name="variant_id" value="${escapeHtml(active[0].id)}">`
        : "";
  const addForm =
    active.length === 0
      ? `<p class="muted">No active variants.</p>`
      : `<form method="post" action="/cart/add"><p>${variantField} <label>Quantity <input type="number" name="quantity" value="1" min="1" style="width:4em"></label> <button type="submit">Add to cart</button></p></form>`;
  const jsonLd = canonical ? productJsonLd(product, canonical, product.availabilityByVariantId ?? {}) : undefined;
  const wishlistForm = `<form method="post" action="/wishlist/add"><input type="hidden" name="product_id" value="${escapeHtml(product.id)}"><button type="submit">Save to wishlist</button></form>`;
  // Delivery (Wave 0062): the promise range for the product's
  // primary supplier offer, when the server computed one —
  // "Estimated delivery: <from> – <to>". No promise means the
  // existing static line, plus the reason (e.g. lead time
  // unknown) instead of a guessed date.
  const promise = product.deliveryPromise ?? null;
  const promiseHtml = promise?.promisedFrom
    ? `<p><strong>Estimated delivery: ${escapeHtml(promise.promisedFrom)} – ${escapeHtml(promise.promisedTo)}.</strong></p><p class="muted">Estimate from the supplier's lead time and the transit estimate for your country — not a carrier guarantee.</p>`
    : promise?.reason
      ? `<p class="muted">No delivery estimate for this product yet (${escapeHtml(promise.reason)}).</p>`
      : "";
  const deliveryHtml =
    (product.shippingRules ?? []).length === 0 && !promise?.promisedFrom
      ? ""
      : `<h2>Delivery</h2>${promiseHtml}${(product.shippingRules ?? []).length === 0 ? "" : `<ul>${(product.shippingRules ?? []).map((r) => `<li>Ships to ${escapeHtml(r.country)}: ${escapeHtml(formatPrice(r.rate_minor, r.currency))}${r.free_above_minor !== null && r.free_above_minor !== undefined ? ` — free above ${escapeHtml(formatPrice(r.free_above_minor, r.currency))}` : ""}</li>`).join("")}</ul>`}${promise?.promisedFrom ? "" : `<p class="muted">Delivery times depend on the supplier and are shown at checkout.</p>`}`;
  const buyNowForm =
    active.length === 0
      ? ""
      : `<form method="post" action="/cart/buy-now"><p>${variantField} <label>Quantity <input type="number" name="quantity" value="1" min="1" style="width:4em"></label> <button type="submit">Buy now</button></p></form>`;
  const discountHtml =
    product.discount && product.discount.discountMinor > 0
      ? `<p><strong>On sale${product.discount.name ? ` — ${escapeHtml(product.discount.name)}` : ""}: save ${escapeHtml(formatPrice(product.discount.discountMinor, product.variants[0]?.currency ?? "USD"))} on the cheapest variant.</strong></p>`
      : "";
  const reviewMessages = {
    submitted: "Thanks — your review is awaiting moderation.",
    not_purchased: "Only customers who bought this product can review it.",
    already_reviewed: "You already reviewed this purchase.",
    invalid: "That review could not be saved — check the rating (1–5) and write something.",
    signed_out: "Sign in to write a review — only customers who bought this product can review it.",
  };
  const reviewList =
    reviewSummary && reviewSummary.count > 0
      ? `<h2>Reviews (${reviewSummary.count}) — average ${Number(reviewSummary.average).toFixed(1)} out of 5</h2>
<ul>${reviews
        .map(
          (r) => `<li><p>${"★".repeat(r.rating)}${"☆".repeat(5 - r.rating)}${r.title ? ` <strong>${escapeHtml(r.title)}</strong>` : ""}</p>
<p>${escapeHtml(r.body)}</p>
<p class="muted">— ${escapeHtml(r.customer_name ?? "A customer")}, ${escapeHtml(new Date(r.created_at).toISOString().slice(0, 10))}</p></li>`,
        )
        .join("\n")}</ul>`
      : `<h2>Reviews</h2><p class="muted">No reviews yet.</p>`;
  const reviewFormHtml = !reviewForm
    ? ""
    : reviewForm.submitted
      ? `<p><strong>${reviewMessages.submitted}</strong></p>`
      : reviewForm.canReview
        ? `<h3>Write a review</h3>
<form method="post" action="/products/${escapeHtml(product.slug)}/reviews">
<p><label>Rating <select name="rating">${[5, 4, 3, 2, 1].map((n) => `<option value="${n}">${n} out of 5</option>`).join("")}</select></label></p>
<p><label>Title <input type="text" name="title" size="40"></label></p>
<p><label for="review-body">Review</label><br><textarea id="review-body" name="body" rows="4" cols="60"></textarea></p>
<p><button type="submit">Submit review</button></p>
</form>`
        : `<p>${reviewMessages[reviewForm.error] ?? reviewMessages.signed_out}</p>`;
  const compareForm = `<form method="post" action="/compare/add"><input type="hidden" name="product_id" value="${escapeHtml(product.id)}"><button type="submit">Add to compare</button></form>`;
  const body = `<h1>${escapeHtml(product.name)}</h1>
${languageSwitcherHtml}
${renderProductGallery(media, product.name)}
${discountHtml}
${product.description ? `<p>${escapeHtml(product.description)}</p>` : ""}
<h2>Variants</h2>
<ul>${rows || `<li class="muted">No active variants.</li>`}</ul>
${addForm}
${buyNowForm}
${wishlistForm}
${compareForm}
${deliveryHtml}
${/* Wave 0067 (Builder A): preorder/backorder availability + digital-delivery disclosure, computed in server.mjs. */ ""}
${s67Html}
${sizeChartHtml}
${aPlusHtml}
${voiceHtml}
${videosHtml}
${bundleHtml}
${fitHtml}
${creatorHtml}
${reviewList}
${reviewFormHtml}
${recommendationsHtml}`;
  return shell({ title: `${product.name} — ${store.name}`, brand: store.name, tokens, nav, legal, chrome, preview, canonical, robots, hreflang, jsonLd, body });
}

/** The guest cart page. */
export function renderCartPage({ store, tokens, nav, legal, chrome, lines, totalMinor, currency, error, shippingRules, discountMinor, appliedPromotions, couponCode, couponError, recommendationsHtml = "" }) {
  const discount = discountMinor ?? 0;
  const couponMessages = {
    coupon_not_found: "That coupon code does not exist.",
    coupon_not_applicable: "That coupon does not apply to this cart.",
    coupon_used_up: "That coupon has reached its usage limit.",
    coupon_min_subtotal: "That coupon needs a higher cart total.",
    coupon_expired: "That coupon has expired.",
    coupon_empty_cart: "Add something to your cart before applying a coupon.",
  };
  const couponHtml =
    lines.length === 0
      ? ""
      : couponCode
        ? `<p>Coupon <strong>${escapeHtml(couponCode)}</strong> applied${discount > 0 ? ` — you save ${escapeHtml(formatPrice(discount, currency))}` : ""}. <form method="post" action="/cart/coupon/remove" style="display:inline"><button type="submit">Remove coupon</button></form></p>`
        : `<form method="post" action="/cart/coupon"><p><label>Coupon code <input type="text" name="code" autocomplete="off"></label> <button type="submit">Apply coupon</button></p></form>`;
  const couponErrorHtml = couponError
    ? `<p class="muted">${escapeHtml(couponMessages[couponError] ?? "That coupon could not be applied.")}</p>`
    : "";
  const rows = lines
    .map(
      (l) => `<li><a href="/products/${escapeHtml(l.product_slug)}">${escapeHtml(l.product_name)}</a> (${escapeHtml(l.sku)}) — ${escapeHtml(formatPrice(l.unit_price_minor, l.currency))} each
<form method="post" action="/cart/items/${escapeHtml(l.id)}/save-for-later" style="display:inline"><button type="submit">Save for later</button></form>
<form method="post" action="/cart/items/${escapeHtml(l.id)}/update" style="display:inline"><label>Qty <input type="number" name="quantity" value="${l.quantity}" min="1" style="width:4em"></label> <button type="submit">Update</button></form>
<form method="post" action="/cart/items/${escapeHtml(l.id)}/remove" style="display:inline"><button type="submit">Remove</button></form>
— ${escapeHtml(formatPrice(l.line_total_minor, l.currency))}</li>`,
    )
    .join("\n");
  const freeRules = (shippingRules ?? []).filter((r) => r.free_above_minor !== null && r.free_above_minor !== undefined);
  const progressHtml = freeRules
    .map((r) => {
      const remaining = r.free_above_minor - totalMinor;
      return remaining <= 0
        ? `<p>You have free shipping to ${escapeHtml(r.country)}.</p>`
        : `<p>Add ${escapeHtml(formatPrice(remaining, r.currency))} more for free shipping to ${escapeHtml(r.country)} (free above ${escapeHtml(formatPrice(r.free_above_minor, r.currency))}).</p>`;
    })
    .join("\n");
  const body =
    lines.length === 0
      ? `<h1>Your cart</h1><p class="muted">Your cart is empty.</p><p><a href="/shop">Browse the shop</a></p>`
      : `<h1>Your cart</h1>
<ul>${rows}</ul>
<p>Subtotal: ${escapeHtml(formatPrice(totalMinor, currency))}</p>
${discount > 0 ? `<p>Discount${appliedPromotions?.length ? ` (${appliedPromotions.map((a) => escapeHtml(a.name)).join(", ")})` : ""}: −${escapeHtml(formatPrice(discount, currency))}</p>` : ""}
${discount > 0 ? `<p><strong>Total after discount: ${escapeHtml(formatPrice(totalMinor - discount, currency))}</strong></p>` : `<p><strong>Total: ${escapeHtml(formatPrice(totalMinor, currency))}</strong></p>`}
${couponHtml}
${couponErrorHtml}
${progressHtml}
${recommendationsHtml}
<form method="post" action="/cart/checkout"><button type="submit">Proceed to checkout</button></form>`;
  return shell({
    title: `Your cart — ${store.name}`,
    brand: store.name,
    tokens,
    nav,
    chrome,
    robots: "noindex, nofollow",
    body: `${error ? `<p class="muted">${escapeHtml(error)}</p>` : ""}${body}`,
  });
}

/** Search results — a listing, so filters/sort/pagination apply. */
export function renderSearchPage({ store, tokens, nav, legal, chrome, preview, canonical, robots, q, params, listing, currency, facets = null }) {
  if (!q) {
    // No query yet: say so honestly instead of dumping the catalog.
    return shell({
      title: `Search — ${store.name}`,
      brand: store.name,
      tokens,
      nav,
      legal,
    preview,
    canonical,
    robots,
      body: `<h1>Search</h1>${filterForm("/search", params, facets ? { ...facets, currency: currency ?? "USD" } : null)}<p class="muted">Type something to search ${escapeHtml(store.name)}.</p><form action="/voice-search" method="post"><p><label>Voice search <input type="text" name="audio_ref" size="30" placeholder="Audio reference"></label> <button type="submit">Search by voice</button></p></form><p class="muted">Give the reference of a recorded query — it is transcribed and searched.</p>`,
    });
  }
  const heading = `Search results for “${q}”`;
  return renderListing({ store, tokens, nav, legal, chrome, preview, canonical, robots, heading, base: "/search", params, listing, currency, facets });
}

/** 404 inside a known store. */
export function renderNotFound({ store, tokens, nav, legal, chrome, preview, canonical, robots, message }) {
  return shell({ title: `Not found — ${store.name}`, brand: store.name, tokens, nav, legal, chrome, preview, canonical, robots, body: `<h1>Not found</h1><p class="muted">${escapeHtml(message)}</p>` });
}

/** 404 when no store serves the host. */
export function renderStoreNotFound() {
  return shell({
    title: "Store not found",
    brand: "Store not found",
    tokens: DEFAULT_TOKENS,
    nav: [],
    legal: [],
    robots: "noindex, nofollow",
    body: `<h1>Store not found</h1><p class="muted">No store serves this host.</p>`,
  });
}

/** The checkout page: order summary + the guest's details form. */
export function renderCheckoutPage({ store, tokens, nav, legal, chrome, checkout, values, errors, dutyEstimate = null }) {
  const rows = checkout.lines
    .map(
      (l) => `<li>${escapeHtml(l.product_name)} (${escapeHtml(l.sku)}) &times; ${l.quantity} — ${escapeHtml(formatPrice(l.line_total_minor, l.currency))}</li>`,
    )
    .join("\n");
  const v = values ?? {};
  // Duty (Wave 0062): shown as a separate estimate next to the
  // total when the caller computed one (the country is only known
  // once the form below is filled). The DDP/DDU disclosure is
  // always shown: tax is included in the total above, duty never
  // is — the order total is unchanged by the estimate.
  const dutyHtml =
    dutyEstimate && dutyEstimate.dutyMinor !== null && dutyEstimate.dutyMinor !== undefined
      ? `<p>Estimated duty: <strong>${escapeHtml(formatPrice(dutyEstimate.dutyMinor, checkout.session.currency))}</strong>${dutyEstimate.note ? ` — ${escapeHtml(dutyEstimate.note)}` : ""}</p>`
      : dutyEstimate
        ? `<p class="muted">No duty estimate for this destination${dutyEstimate.note ? ` (${escapeHtml(dutyEstimate.note)})` : ""}.</p>`
        : "";
  const field = (name, label, type = "text", required = true) =>
    `<p><label>${label} <input type="${type}" name="${name}" value="${escapeHtml(v[name] ?? "")}"${required ? " required" : ""}></label></p>`;
  return shell({
    title: `Checkout — ${store.name}`,
    brand: store.name,
    tokens,
    nav,
    chrome,
    robots: "noindex, nofollow",
    body: `<h1>Checkout</h1>
<h2>Your order</h2>
<ul>${rows}</ul>
<p><strong>Total: ${escapeHtml(formatPrice(checkout.session.total_minor, checkout.session.currency))}</strong></p>
${dutyHtml}
<p class="muted">Duties estimated separately; DDP/DDU depends on the supplier and destination — the estimate shown is not a final customs charge.</p>
${errors?.length ? `<p class="muted">${errors.map((e) => escapeHtml(e)).join("<br>")}</p>` : ""}
<form method="post" action="/checkout/${escapeHtml(checkout.session.id)}/place">
${field("name", "Full name")}
${field("email", "Email", "email")}
${field("phone", "Phone", "tel", false)}
${field("line1", "Address line 1")}
${field("line2", "Address line 2", "text", false)}
${field("city", "City")}
${field("state", "State", "text", false)}
${field("postal_code", "Postal code", "text", false)}
${field("country", "Country (2-letter code, e.g. IN)")}
<p><button type="submit">Place order</button></p>
</form>
<h2>Payment — test mode</h2>
<p>After you place the order, you pay <strong>${escapeHtml(formatPrice(checkout.session.total_minor, checkout.session.currency))}</strong> on the next step with the store's test payment provider. No real money moves and no card is charged: live card payments are not connected yet, and this page never asks for card details.</p>`,
  });
}

/** The expired-checkout page. */
export function renderCheckoutExpiredPage({ store, tokens, nav, legal, chrome }) {
  return shell({
    title: `Checkout expired — ${store.name}`,
    brand: store.name,
    tokens,
    nav,
    chrome,
    robots: "noindex, nofollow",
    body: `<h1>This checkout has expired</h1><p class="muted">Checkouts last one hour. Your cart is still there — start checkout again from it.</p><p><a href="/cart">Back to your cart</a></p>`,
  });
}

/** The order confirmation page. `payment` is the test-PSP state
 * from getPaymentState: while the order is placed-but-unpaid the
 * page offers the test payment step; once paid it says so. The
 * old "payment is arranged after the order is placed" copy is
 * gone — payment now happens here, in test mode, before the
 * order can be called paid. */
export function renderOrderPage({ store, tokens, nav, legal, chrome, order, lines, address, payment = null }) {
  const rows = lines
    .map(
      (l) => `<li>${escapeHtml(l.product_name)} (${escapeHtml(l.sku)}) &times; ${l.quantity} — ${escapeHtml(formatPrice(l.line_total_minor, l.currency))}</li>`,
    )
    .join("\n");
  const addr = address
    ? `<p>${escapeHtml(address.line1)}${address.line2 ? `<br>${escapeHtml(address.line2)}` : ""}<br>${escapeHtml(address.city)}${address.state ? `, ${escapeHtml(address.state)}` : ""} ${escapeHtml(address.postal_code ?? "")}<br>${escapeHtml(address.country)}</p>`
    : "";
  const paymentHtml =
    !payment || order.status === "paid" || payment.paymentStatus === "paid"
      ? `<p><strong>Payment received (test payment — no real money moved).</strong></p>`
      : payment.paymentStatus === "failed"
        ? `<p><strong>Payment failed — you have not been charged.</strong> <a href="/orders/${escapeHtml(order.id)}/pay">Try the test payment again</a>.</p>`
        : `<p><strong>Payment pending.</strong> <a href="/orders/${escapeHtml(order.id)}/pay">Pay ${escapeHtml(formatPrice(order.total_minor, order.currency))} now (test payment — no real money moves)</a>.</p>`;
  return shell({
    title: `Order ${order.order_number} — ${store.name}`,
    brand: store.name,
    tokens,
    nav,
    chrome,
    robots: "noindex, nofollow",
    body: `<h1>Thank you — your order is placed</h1>
<p>Order <strong>${escapeHtml(order.order_number)}</strong> &middot; Status: ${escapeHtml(order.status)}</p>
<ul>${rows}</ul>
<p><strong>Total: ${escapeHtml(formatPrice(order.total_minor, order.currency))}</strong></p>
${paymentHtml}
<h2>Shipping to</h2>
${addr}`,
  });
}

/** The test-payment step for one placed order. The form drives
 * the test provider only: "Pay" authorizes + captures + confirms
 * (the order becomes paid); "Simulate a failed payment" fails the
 * intent so the retry path can be exercised — neither charges a
 * real card, and the page says so. */
export function renderPaymentPage({ store, tokens, nav, legal, chrome, order, payment, error = "" }) {
  const paid = order.status === "paid" || payment?.paymentStatus === "paid";
  const body = paid
    ? `<h1>Payment received</h1><p>Order <strong>${escapeHtml(order.order_number)}</strong> is paid (test payment — no real money moved).</p><p><a href="/orders/${escapeHtml(order.id)}">Back to your order</a></p>`
    : `<h1>Pay for order ${escapeHtml(order.order_number)}</h1>
<p>Total: <strong>${escapeHtml(formatPrice(order.total_minor, order.currency))}</strong></p>
<p>This store takes <strong>test payments only</strong> — the test provider simulates a card payment. No real money moves, no card details are collected, and live payments are not connected yet.</p>
${payment?.paymentStatus === "failed" ? `<p><strong>Your last test payment failed — you have not been charged.</strong> You can try again; a retry never charges twice.</p>` : ""}
${payment?.paymentStatus === "authorized" ? `<p><strong>Your payment is authorized (funds held, not taken).</strong> Paying again captures the held payment.</p>` : ""}
${error ? `<p class="muted">${escapeHtml(error)}</p>` : ""}
<form method="post" action="/orders/${escapeHtml(order.id)}/pay"><input type="hidden" name="outcome" value="pay"><button type="submit">Pay ${escapeHtml(formatPrice(order.total_minor, order.currency))} (test)</button></form>
<form method="post" action="/orders/${escapeHtml(order.id)}/pay"><input type="hidden" name="outcome" value="fail"><button type="submit">Simulate a failed payment</button></form>
<p><a href="/orders/${escapeHtml(order.id)}">Back to your order</a></p>`;
  return shell({
    title: `Pay — ${store.name}`,
    brand: store.name,
    tokens,
    nav,
    chrome,
    robots: "noindex, nofollow",
    body,
  });
}

/** The account page when there is no customer session yet. */
export function renderAccountSignInPage({ store, tokens, nav, legal, chrome }) {
  return shell({
    title: `Your account — ${store.name}`,
    brand: store.name,
    tokens,
    nav,
    chrome,
    robots: "noindex, nofollow",
    body: `<h1>Your account</h1>
<p class="muted">Your account lives in this browser: place an order and it is created for you automatically — no password, no separate sign-up. Sign-in by email arrives later.</p>
<p><a href="/shop">Browse the shop</a></p>`,
  });
}

/** The account overview: the customer, addresses, orders. */
export function renderAccountPage({ store, tokens, nav, legal, chrome, customer, addresses, orders, errors, values, loyaltyHtml = "" }) {
  const v = values ?? {};
  const addressRows = addresses
    .map(
      (a) => `<li>${escapeHtml(a.label ?? "Address")} — ${escapeHtml(a.line1)}${a.line2 ? `, ${escapeHtml(a.line2)}` : ""}, ${escapeHtml(a.city)}${a.state ? `, ${escapeHtml(a.state)}` : ""} ${escapeHtml(a.postal_code ?? "")}, ${escapeHtml(a.country)}${a.is_default ? " <strong>(default)</strong>" : ` <form method="post" action="/account/addresses/${escapeHtml(a.id)}/default" style="display:inline"><button type="submit">Make default</button></form>`}</li>`,
    )
    .join("\n");
  const orderRows = orders
    .map(
      (o) => `<li><a href="/account/orders/${escapeHtml(o.id)}">${escapeHtml(o.order_number)}</a> — ${escapeHtml(o.status)} — ${escapeHtml(formatPrice(o.total_minor, o.currency))}</li>`,
    )
    .join("\n");
  return shell({
    title: `Your account — ${store.name}`,
    brand: store.name,
    tokens,
    nav,
    chrome,
    robots: "noindex, nofollow",
    body: `<h1>Your account</h1>
<p>${escapeHtml(customer.name ?? "")} &middot; ${escapeHtml(customer.email)}</p>
${errors?.length ? `<p class="muted">${errors.map((e) => escapeHtml(e)).join("<br>")}</p>` : ""}
<h2>Addresses</h2>
<ul>${addressRows || `<li class="muted">No addresses yet.</li>`}</ul>
<form method="post" action="/account/addresses">
<p><label>Label <input type="text" name="label" value="${escapeHtml(v.label ?? "")}"></label>
<label>Address line 1 <input type="text" name="line1" value="${escapeHtml(v.line1 ?? "")}" required></label>
<label>Address line 2 <input type="text" name="line2" value="${escapeHtml(v.line2 ?? "")}"></label>
<label>City <input type="text" name="city" value="${escapeHtml(v.city ?? "")}" required></label>
<label>State <input type="text" name="state" value="${escapeHtml(v.state ?? "")}"></label>
<label>Postal code <input type="text" name="postal_code" value="${escapeHtml(v.postalCode ?? "")}"></label>
<label>Country (2-letter code) <input type="text" name="country" value="${escapeHtml(v.country ?? "")}" required></label>
<button type="submit">Add address</button></p>
</form>
<h2>Orders</h2>
<ul>${orderRows || `<li class="muted">No orders yet.</li>`}</ul>
${loyaltyHtml}
<form method="post" action="/account/sign-out"><button type="submit">Sign out</button></form>`,
  });
}

/** One order in the account: lines, tracking timeline, returns. */
export function renderAccountOrderPage({ store, tokens, nav, legal, chrome, order, lines, fulfillments, returns, error, exchangesHtml = "" }) {
  const lineRows = lines
    .map(
      (l) => `<li>${escapeHtml(l.product_name)} (${escapeHtml(l.sku)}) &times; ${l.quantity} — ${escapeHtml(formatPrice(l.line_total_minor, l.currency))}</li>`,
    )
    .join("\n");
  const tracking = fulfillments
    .map((f) => {
      const events = (f.events ?? [])
        .map((e) => `<li>${escapeHtml(e.event_type)}${e.location ? ` — ${escapeHtml(e.location)}` : ""} — ${escapeHtml(new Date(e.occurred_at).toISOString())}</li>`)
        .join("\n");
      return `<li>${escapeHtml(f.status)}${f.carrier ? ` via ${escapeHtml(f.carrier)}` : ""}${f.tracking_number ? ` — tracking ${escapeHtml(f.tracking_number)}` : ""}<ul>${events || `<li class="muted">No tracking events yet.</li>`}</ul></li>`;
    })
    .join("\n");
  const returnRows = returns.map((r) => `<li>${escapeHtml(r.status)} — ${escapeHtml(r.reason)}</li>`).join("\n");
  const hasOpen = returns.some((r) => r.status === "requested" || r.status === "approved");
  const returnForm = hasOpen
    ? `<p class="muted">A return is already open for this order.</p>`
    : `<form method="post" action="/account/orders/${escapeHtml(order.id)}/returns"><p><label>Reason for return<br><textarea name="reason" rows="3" cols="50" required></textarea></label></p><p><button type="submit">Request a return</button></p></form>`;
  return shell({
    title: `Order ${order.order_number} — ${store.name}`,
    brand: store.name,
    tokens,
    nav,
    chrome,
    robots: "noindex, nofollow",
    body: `<h1>Order ${escapeHtml(order.order_number)}</h1>
<p>Status: ${escapeHtml(order.status)} &middot; Total: ${escapeHtml(formatPrice(order.total_minor, order.currency))}</p>
${error ? `<p class="muted">${escapeHtml(error)}</p>` : ""}
<h2>Items</h2>
<ul>${lineRows}</ul>
<h2>Tracking</h2>
<ul>${tracking || `<li class="muted">Not shipped yet — no tracking information.</li>`}</ul>
<h2>Returns</h2>
<ul>${returnRows || `<li class="muted">No return requests.</li>`}</ul>
${returnForm}
${exchangesHtml}
<p><a href="/account/orders/${escapeHtml(order.id)}/invoice">Download invoice</a></p>`,
  });
}

/** The wishlist page: saved products with their real prices. */
export function renderWishlistPage({ store, tokens, nav, legal, chrome, items, currency }) {
  const rows =
    items.length === 0
      ? `<p class="muted">Your wishlist is empty. Save products you like and they will wait for you here.</p>`
      : `<div class="grid">${items
          .map(
            (i) => `<article class="card">
<a href="/p/${escapeHtml(i.slug)}"><h3>${escapeHtml(i.name)}</h3></a>
<p class="price">${escapeHtml(formatPrice(i.price_minor, currency))}</p>
<form method="post" action="/wishlist/remove"><input type="hidden" name="product_id" value="${escapeHtml(i.id)}"><button type="submit">Remove</button></form>
</article>`,
          )
          .join("\n")}</div>`;
  return shell({
    title: `Wishlist — ${store.name}`,
    brand: store.name,
    tokens,
    nav,
    legal,
    chrome,
    robots: "noindex, nofollow",
    body: `<h1>Wishlist</h1>${rows}`,
  });
}

export function renderContactPage({ store, tokens, nav, legal, chrome, preview, canonical, robots, page, values, errors, sent, contactFormOff }) {
  const blocks = page ? page.blocks.map((b) => renderBlock(b, { currency: store.default_currency })).join("") : "";
  // In preview the form is disabled: a preview POST would leave
  // preview mode, and the owner is only viewing the page.
  const form = preview
    ? `<p class="muted">The contact form is disabled in preview.</p>`
    : contactFormOff
    ? `<p class="muted">The contact form is currently unavailable.</p>`
    : sent
    ? `<p>Thank you — your message is with the store. We will reply to ${escapeHtml(values.email)}.</p>`
    : `<form method="post" action="/contact">
        ${errors.length ? `<p class="error">${errors.map(escapeHtml).join("<br>")}</p>` : ""}
        <label>Name <input name="name" value="${escapeHtml(values.name)}" maxlength="200" required></label>
        <label>Email <input name="email" type="email" value="${escapeHtml(values.email)}" maxlength="320" required></label>
        <label>Message <textarea name="message" maxlength="5000" required>${escapeHtml(values.message)}</textarea></label>
        <button type="submit">Send message</button>
      </form>`;
  return shell({
    title: `Contact — ${store.name}`,
    brand: store.name,
    tokens,
    nav,
    legal,
    chrome,
    preview,
    canonical,
    robots,
    body: `<h1>Contact ${escapeHtml(store.name)}</h1>${blocks}${form}`,
  });
}

/** The public tracking lookup form (and its result). `trackForm` renders the tracking-number + order-number form (GET /track) instead of the order-number + email form (POST /track-order). */
export function renderTrackOrderPage({ store, tokens, nav, legal, chrome, order, error, trackForm = false }) {
  // Delivery promises (Wave 0062): the promised range per order
  // line, from the records made at placement — with the recorded
  // outcome once the line was delivered. No promises means no
  // section at all, never a guessed date.
  const promisesHtml =
    order?.promises?.length > 0
      ? `<h2>Estimated delivery</h2><ul>${order.promises
          .map(
            (p) =>
              `<li>Estimated delivery: ${escapeHtml(p.promisedFrom)} – ${escapeHtml(p.promisedTo)}${p.outcome === "on_time" && p.actualDeliveredAt ? ` — delivered ${escapeHtml(new Date(p.actualDeliveredAt).toISOString().slice(0, 10))}, on time` : p.outcome === "late" && p.actualDeliveredAt ? ` — delivered ${escapeHtml(new Date(p.actualDeliveredAt).toISOString().slice(0, 10))}, late` : p.outcome === "pending" ? " — not delivered yet" : ""}</li>`,
          )
          .join("")}</ul>`
      : "";
  const timeline = order
    ? `<h2>Order ${escapeHtml(order.order_number)}</h2>
<p>Status: ${escapeHtml(order.status)} — ${escapeHtml(formatPrice(order.total_minor, order.currency))}</p>
${promisesHtml}
${order.fulfillments.length === 0 ? `<p class="muted">No shipments yet — the order has not been packed.</p>` : order.fulfillments.map((f) => `<section><h3>Shipment${f.tracking_number ? ` — ${escapeHtml(f.tracking_number)}` : ""}${f.carrier ? ` (${escapeHtml(f.carrier)})` : ""}</h3><p>Status: ${escapeHtml(f.statusLabel ?? f.status)}</p>${f.ndrCase ? `<p><strong>Delivery issue: ${escapeHtml(f.ndrCase.reasonLabel ?? f.ndrCase.reason)}</strong> — the delivery could not be completed. We are trying to reach you; please check your messages or contact support with your order number.</p>` : ""}${f.events.length === 0 ? `<p class="muted">No tracking updates yet.</p>` : `<ul>${f.events.map((e) => `<li>${escapeHtml(e.label ?? e.event_type)}${e.location ? ` — ${escapeHtml(e.location)}` : ""} — ${escapeHtml(new Date(e.occurred_at).toLocaleString())}</li>`).join("")}</ul>`}</section>`).join("")}`
    : "";
  return shell({
    title: `Track your order — ${store.name}`,
    brand: store.name,
    tokens,
    nav,
    legal,
    chrome,
    robots: "noindex, nofollow",
    body: `<h1>Track your order</h1>
${error ? `<p class="muted">${escapeHtml(error)}</p>` : ""}
${trackForm
  ? `<form method="get" action="/track"><p><label>Tracking number <input type="text" name="tracking_id" required></label></p><p><label>Order number <input type="text" name="order_ref" required></label></p><p><button type="submit">Track shipment</button></p></form>`
  : `<form method="post" action="/track-order"><p><label>Order number <input type="text" name="order_number" required></label></p><p><label>Email used at checkout <input type="email" name="email" required></label></p><p><button type="submit">Track order</button></p></form>`}
${timeline}`,
  });
}

/** The gated order-status page (same timeline as the lookup, cart-token gated). */
export function renderOrderStatusPage({ store, tokens, nav, legal, chrome, order }) {
  return renderTrackOrderPage({ store, tokens, nav, legal, chrome, order, error: null });
}

/** --- Wave 0060 missing routes (a4) --- */

/** /bundles: approved D2C bundles only, at their real set price
 * (set_price_minor — the same price the bundle_price promotion
 * carries). Draft / rejected bundles never appear. */
export function renderBundlesPage({ store, tokens, nav, legal, chrome, preview, canonical, robots, bundles, currency }) {
  const body =
    bundles.length === 0
      ? `<h1>Bundles</h1><p class="muted">No bundles yet — approved bundles appear here at their set price.</p>`
      : `<h1>Bundles</h1>${renderBundleSection(bundles, { currency })}`;
  return shell({ title: `Bundles — ${store.name}`, brand: store.name, tokens, nav, legal, chrome, preview, canonical, robots, body });
}

/** /gift-cards: gift cards do NOT exist as a purchasable product
 * yet. This page says so plainly and offers no purchase flow —
 * selling a fake gift card would be the worse outcome. */
export function renderGiftCardsPage({ store, tokens, nav, legal, chrome, preview, canonical, robots, currency, giftCard = null, code = null, order = null, lookup = null, error = "" }) {
  const purchaseForm = `<h2>Buy a gift card</h2>
<p>Gift cards are charged through the test payment provider only — no real money moves, no card details are collected. The card is minted after the test payment captures.</p>
${error ? `<p class="muted">${escapeHtml(error)}</p>` : ""}
<form method="post" action="/gift-cards/purchase"><p><label>Amount (${escapeHtml(currency ?? store.default_currency ?? "USD")}) <input name="amount" type="text" inputmode="decimal" placeholder="25.00" required></label>
<label>Currency <input name="currency" type="text" value="${escapeHtml(currency ?? store.default_currency ?? "USD")}" maxlength="3" required></label>
<label>Your email <input name="email" type="email" placeholder="you@example.com"></label>
<button type="submit">Buy gift card (test payment)</button></p></form>
<h2>Check a gift card balance</h2>
<form method="post" action="/gift-cards/lookup"><p><label>Gift card code <input name="code" type="text" placeholder="GC-…" required></label> <button type="submit">Look up balance</button></p></form>`;
  const codeHtml = giftCard && code
    ? `<h2>Your gift card — save this code now</h2><p><strong>Gift card code: ${escapeHtml(code)}</strong></p><p>This code is shown <strong>once</strong> — it is never stored and never shown again. Balance: ${escapeHtml(formatPrice(giftCard.balanceMinor, giftCard.currency))} &middot; Order: ${escapeHtml(order?.orderNumber ?? "")} (paid, test payment — no real money moved).</p>`
    : "";
  const lookupHtml = lookup
    ? `<h2>Gift card balance</h2><p>Balance: <strong>${escapeHtml(formatPrice(lookup.card.balanceMinor, lookup.card.currency))}</strong> of ${escapeHtml(formatPrice(lookup.card.initialMinor, lookup.card.currency))} &middot; Status: ${escapeHtml(lookup.card.status)}${lookup.card.isExpired ? " (expired)" : ""}</p>${lookup.transactions.length === 0 ? "<p>No transactions yet.</p>" : `<ul>${lookup.transactions.map((t) => `<li>${escapeHtml(t.kind)} ${t.amountMinor > 0 ? "+" : ""}${t.amountMinor} — balance ${t.balanceAfter} — ${escapeHtml(new Date(t.createdAt).toISOString().slice(0, 10))}</li>`).join("")}</ul>`}`
    : "";
  return shell({
    title: `Gift cards — ${store.name}`,
    brand: store.name,
    tokens,
    nav,
    legal,
    chrome,
    preview,
    canonical,
    robots,
    body: `<h1>Gift cards</h1>${codeHtml}${lookupHtml}${purchaseForm}<p>If you want to give someone a gift instead, try the <a href="/gift-guide">gift finder</a> — it matches real products in this store to the person and the occasion.</p>`,
  });
}

/** /visual-search: upload a PNG, get ranked products with similarity-estimate scores (no ML). */
export function renderVisualSearchPage({ store, tokens, nav, legal, chrome, preview, canonical, robots, currency, results = null, error = "" }) {
  const resultHtml = !results
    ? ""
    : results.results.length === 0
      ? `<p>No matching products found${results.skipped > 0 ? ` (${results.skipped} product image${results.skipped === 1 ? "" : "s"} could not be read and were skipped)` : ""}.</p>`
      : `<h2>Matches</h2><p>Scores are ${escapeHtml(results.scoreLabel)}.</p><ul>${results.results.map((r) => `<li>${r.product ? `<a href="/products/${escapeHtml(r.product.slug)}">${escapeHtml(r.product.name)}</a>` : escapeHtml(r.product_id)} — similarity estimate ${(Number(r.score) * 100).toFixed(1)}% (colour ${(Number(r.breakdown.histogram) * 100).toFixed(1)}%, perceptual hash ${(Number(r.breakdown.ahash) * 100).toFixed(1)}%)</li>`).join("")}</ul>${results.skipped > 0 ? `<p class="muted">${results.skipped} product image${results.skipped === 1 ? "" : "s"} could not be read and were skipped — never given an invented score.</p>` : ""}<p class="muted">${results.candidates} product image${results.candidates === 1 ? "" : "s"} compared.</p>`;
  return shell({
    title: `Search by image — ${store.name}`,
    brand: store.name,
    tokens,
    nav,
    legal,
    chrome,
    preview,
    canonical,
    robots,
    body: `<h1>Search by image</h1>
<p>Upload a PNG photo and we will find visually similar products in this store. Scores are similarity estimates (colour histogram + perceptual hash, no ML model). Your upload is not stored as a product asset and no image of yours is kept.</p>
${error ? `<p class="muted">${escapeHtml(error)}</p>` : ""}
<form method="post" action="/visual-search" enctype="multipart/form-data"><p><label>Image (PNG only, up to 10 MB, up to 4000px per side) <input type="file" name="image" accept=".png,image/png" required></label> <button type="submit">Search</button></p></form>
${resultHtml}`,
  });
}

/** /brands: the org's brands, with this store's real product count
 * per brand. A brand with no products here still lists honestly. */
export function renderBrandsPage({ store, tokens, nav, legal, chrome, preview, canonical, robots, brands }) {
  const tiles =
    brands.length === 0
      ? `<p class="muted">No brands yet.</p>`
      : `<div class="grid">${brands
          .map(
            (b) => `<article class="card"><h3>${escapeHtml(b.name)}</h3><p class="muted">${b.product_count} product${b.product_count === 1 ? "" : "s"} in this store</p></article>`,
          )
          .join("\n")}</div>`;
  return shell({ title: `Brands — ${store.name}`, brand: store.name, tokens, nav, legal, chrome, preview, canonical, robots, body: `<h1>Brands</h1>${tiles}` });
}

/** /reviews: approved (verified-purchase) reviews across the
 * store, newest first. Pending or rejected reviews never appear. */
export function renderReviewsPage({ store, tokens, nav, legal, chrome, preview, canonical, robots, reviews }) {
  const list =
    reviews.length === 0
      ? `<p class="muted">No verified reviews yet — only customers who bought a product can review it, and only approved reviews are shown.</p>`
      : `<ul>${reviews
          .map(
            (r) => `<li>${renderStars(r.rating, 1)}${r.title ? `<p><strong>${escapeHtml(r.title)}</strong></p>` : ""}<p>${escapeHtml(r.body)}</p><p class="muted">— ${escapeHtml(r.customer_name ?? "A customer")} on <a href="/products/${escapeHtml(r.product_slug)}">${escapeHtml(r.product_name)}</a>, ${escapeHtml(new Date(r.created_at).toISOString().slice(0, 10))}</p></li>`,
          )
          .join("\n")}</ul>`;
  return shell({ title: `Reviews — ${store.name}`, brand: store.name, tokens, nav, legal, chrome, preview, canonical, robots, body: `<h1>Reviews</h1><p class="muted">Every review below is from a verified purchase, approved by the store.</p>${list}` });
}

/** /policies/:kind: ONLY a published store_policy renders. A
 * draft/approved-but-unpublished policy is a 404 — the public
 * never sees policy text the owner has not published. */
export function renderPolicyPage({ store, tokens, nav, legal, chrome, preview, canonical, robots, kind, policy }) {
  const label = { privacy: "Privacy policy", returns: "Returns policy", shipping: "Shipping policy", terms: "Terms of service" }[kind] ?? kind;
  const paragraphs = policy.body
    .split(/\n\s*\n/)
    .map((para) => `<p>${escapeHtml(para.trim())}</p>`)
    .join("\n");
  return shell({
    title: `${label} — ${store.name}`,
    brand: store.name,
    tokens,
    nav,
    legal,
    chrome,
    preview,
    canonical,
    robots,
    body: `<h1>${escapeHtml(label)}</h1>${paragraphs || `<p class="muted">This policy has no text yet.</p>`}`,
  });
}
