// @botsteam-commerce/storefront — server-side HTML rendering.
//
// No framework, no templating dependency: plain functions that
// build strings. The one rule that matters: EVERY value that came
// from the database or the request goes through escapeHtml().
// A product named <script>alert(1)</script> must render as text,
// never as markup — pinned by the render tests.
import { DEFAULT_TOKENS } from "./theme.mjs";
import { websiteJsonLd, productJsonLd } from "./seo.mjs";

export function escapeHtml(value) {
  return String(value ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
}

/** Integer minor units -> a formatted amount (₹1,999.00). */
export function formatPrice(minor, currency) {
  return new Intl.NumberFormat("en-US", { style: "currency", currency }).format(minor / 100);
}

export function shell({ title, brand, tokens, body, nav, legal, chrome, preview, canonical, robots, jsonLd }) {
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
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<link rel="manifest" href="/manifest.webmanifest">
<meta name="theme-color" content="${t.colors.primary}">
<title>${escapeHtml(title)}</title>
${canonical ? `<link rel="canonical" href="${escapeHtml(canonical)}">` : ""}
${robots ? `<meta name="robots" content="${escapeHtml(robots)}">` : ""}
${jsonLd ? `<script type="application/ld+json">${JSON.stringify(jsonLd).replace(/</g, "\\u003c")}</script>` : ""}
<style>
:root { --bg: ${t.colors.background}; --surface: ${t.colors.surface}; --text: ${t.colors.text}; --muted: ${t.colors.muted}; --primary: ${t.colors.primary}; --accent: ${t.colors.accent}; --radius: ${t.spacing.radius}; --max: ${t.spacing.containerMaxWidth}px; }
body { margin: 0; background: var(--bg); color: var(--text); font-family: ${t.fonts.body}; }
h1, h2, h3 { font-family: ${t.fonts.heading}; }
.container { max-width: var(--max); margin: 0 auto; padding: 0 16px; }
header { background: var(--surface); border-bottom: 1px solid var(--muted); }
header a { color: var(--text); text-decoration: none; }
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
${announcementHtml}<header><div class="container"><p><a href="/">${escapeHtml(brand ?? title)}</a></p><form class="search" action="/search" method="get" role="search"><label class="skip-link" for="q">Search products</label><input id="q" name="q" type="search" placeholder="Search products\u2026" autocomplete="off"><div id="suggest" role="listbox" hidden></div><button type="submit">Search</button></form><nav>${navHtml}${collectionsLink}${compareQuizLinks}${categoryMenu} &middot; <a href="/account/wishlist">Wishlist${wishlistCount > 0 ? ` (${wishlistCount})` : ""}</a> &middot; <details class="cart-drawer"><summary>Cart${cartCount > 0 ? ` (${cartCount})` : ""}</summary>${(c.cartLines ?? []).length === 0 ? `<p class="muted">Your cart is empty.</p>` : `<ul>${(c.cartLines ?? []).map((l) => `<li><a href="/products/${escapeHtml(l.product_slug)}">${escapeHtml(l.product_name)}</a> &times; ${l.quantity} — ${escapeHtml(formatPrice(l.line_total_minor, l.currency))}</li>`).join("")}</ul><p><strong>Subtotal: ${escapeHtml(formatPrice(c.cartTotalMinor ?? 0, c.currency ?? "INR"))}</strong></p>`}<p><a href="/cart">View cart</a></p></details></nav></div></header><script>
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
${(legal ?? []).length ? `<footer><div class="container"><nav>${(legal ?? []).map((n) => `<a href="${escapeHtml(n.href)}">${escapeHtml(n.label)}</a>`).join(" &middot; ")}</nav></div></footer>` : ""}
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

function productCard(product, currency) {
  const discountHtml =
    product.discount_minor > 0
      ? ` <del>${escapeHtml(formatPrice(product.price_minor, currency))}</del> <strong>${escapeHtml(formatPrice(product.discounted_price_minor, currency))}</strong>`
      : `From ${escapeHtml(formatPrice(product.price_minor, currency))}`;
  return `<article class="card">
<a href="/products/${escapeHtml(product.slug)}"><h3>${escapeHtml(product.name)}</h3></a>
<p class="price">${discountHtml}</p>
</article>`;
}

function renderBlock(block, ctx) {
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
    default:
      return "";
  }
}

function renderBlocks(blocks, ctx) {
  return blocks.map((b) => renderBlock(b, ctx)).join("\n");
}

/** Home: the published 'home' page's blocks, or a default storefront. */
export function renderHomePage({ store, tokens, nav, legal, chrome, preview, canonical, robots, page, products, currency }) {
  const jsonLd = canonical ? websiteJsonLd(store.name, canonical) : undefined;
  const body = page
    ? renderBlocks(page.blocks, { products, currency })
    : `<h1>${escapeHtml(store.name)}</h1>
${products.length === 0 ? `<p class="muted">No products yet.</p>` : `<div class="grid">${products.map((p) => productCard(p, currency)).join("\n")}</div>`}`;
  return shell({ title: store.name, brand: store.name, tokens, nav, legal, chrome, preview, canonical, robots, jsonLd, body });
}

/** A published page by slug. */
export function renderPage({ store, tokens, nav, legal, chrome, preview, canonical, robots, page, products, currency }) {
  return shell({ title: `${page.title} — ${store.name}`, brand: store.name, tokens, nav, legal, chrome, preview, canonical, robots, body: renderBlocks(page.blocks, { products, currency }) });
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

export function renderProductPage({ store, tokens, nav, legal, chrome, preview, canonical, robots, product, reviews = [], reviewSummary = null, reviewForm = null, sizeChartHtml = "", aPlusHtml = "", voiceHtml = "", languageSwitcherHtml = "", recommendationsHtml = "", videosHtml = "", bundleHtml = "" }) {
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
  const deliveryHtml =
    (product.shippingRules ?? []).length === 0
      ? ""
      : `<h2>Delivery</h2><ul>${product.shippingRules.map((r) => `<li>Ships to ${escapeHtml(r.country)}: ${escapeHtml(formatPrice(r.rate_minor, r.currency))}${r.free_above_minor !== null && r.free_above_minor !== undefined ? ` — free above ${escapeHtml(formatPrice(r.free_above_minor, r.currency))}` : ""}</li>`).join("")}</ul><p class="muted">Delivery times depend on the supplier and are shown at checkout.</p>`;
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
<p><label>Review</label><br><textarea name="body" rows="4" cols="60"></textarea></p>
<p><button type="submit">Submit review</button></p>
</form>`
        : `<p>${reviewMessages[reviewForm.error] ?? reviewMessages.signed_out}</p>`;
  const compareForm = `<form method="post" action="/compare/add"><input type="hidden" name="product_id" value="${escapeHtml(product.id)}"><button type="submit">Add to compare</button></form>`;
  const body = `<h1>${escapeHtml(product.name)}</h1>
${languageSwitcherHtml}
${discountHtml}
${product.description ? `<p>${escapeHtml(product.description)}</p>` : ""}
<h2>Variants</h2>
<ul>${rows || `<li class="muted">No active variants.</li>`}</ul>
${addForm}
${buyNowForm}
${wishlistForm}
${compareForm}
${deliveryHtml}
${sizeChartHtml}
${aPlusHtml}
${voiceHtml}
${videosHtml}
${bundleHtml}
${reviewList}
${reviewFormHtml}
${recommendationsHtml}`;
  return shell({ title: `${product.name} — ${store.name}`, brand: store.name, tokens, nav, legal, chrome, preview, canonical, robots, jsonLd, body });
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
export function renderCheckoutPage({ store, tokens, nav, legal, chrome, checkout, values, errors }) {
  const rows = checkout.lines
    .map(
      (l) => `<li>${escapeHtml(l.product_name)} (${escapeHtml(l.sku)}) &times; ${l.quantity} — ${escapeHtml(formatPrice(l.line_total_minor, l.currency))}</li>`,
    )
    .join("\n");
  const v = values ?? {};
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
<p class="muted">Payment is arranged after the order is placed.</p>`,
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

/** The order confirmation page. */
export function renderOrderPage({ store, tokens, nav, legal, chrome, order, lines, address }) {
  const rows = lines
    .map(
      (l) => `<li>${escapeHtml(l.product_name)} (${escapeHtml(l.sku)}) &times; ${l.quantity} — ${escapeHtml(formatPrice(l.line_total_minor, l.currency))}</li>`,
    )
    .join("\n");
  const addr = address
    ? `<p>${escapeHtml(address.line1)}${address.line2 ? `<br>${escapeHtml(address.line2)}` : ""}<br>${escapeHtml(address.city)}${address.state ? `, ${escapeHtml(address.state)}` : ""} ${escapeHtml(address.postal_code ?? "")}<br>${escapeHtml(address.country)}</p>`
    : "";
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
<h2>Shipping to</h2>
${addr}
<p class="muted">Payment is arranged after the order is placed — you will hear from the store about it.</p>`,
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
export function renderAccountPage({ store, tokens, nav, legal, chrome, customer, addresses, orders, errors, values }) {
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
<form method="post" action="/account/sign-out"><button type="submit">Sign out</button></form>`,
  });
}

/** One order in the account: lines, tracking timeline, returns. */
export function renderAccountOrderPage({ store, tokens, nav, legal, chrome, order, lines, fulfillments, returns, error }) {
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

/** The public tracking lookup form (and its result). */
export function renderTrackOrderPage({ store, tokens, nav, legal, chrome, order, error }) {
  const timeline = order
    ? `<h2>Order ${escapeHtml(order.order_number)}</h2>
<p>Status: ${escapeHtml(order.status)} — ${escapeHtml(formatPrice(order.total_minor, order.currency))}</p>
${order.fulfillments.length === 0 ? `<p class="muted">No shipments yet — the order has not been packed.</p>` : order.fulfillments.map((f) => `<section><h3>Shipment${f.tracking_number ? ` — ${escapeHtml(f.tracking_number)}` : ""}${f.carrier ? ` (${escapeHtml(f.carrier)})` : ""}</h3><p>Status: ${escapeHtml(f.status)}</p>${f.events.length === 0 ? `<p class="muted">No tracking updates yet.</p>` : `<ul>${f.events.map((e) => `<li>${escapeHtml(e.event_type)}${e.location ? ` — ${escapeHtml(e.location)}` : ""} — ${escapeHtml(new Date(e.occurred_at).toLocaleString())}</li>`).join("")}</ul>`}</section>`).join("")}`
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
<form method="post" action="/track-order"><p><label>Order number <input type="text" name="order_number" required></label></p><p><label>Email used at checkout <input type="email" name="email" required></label></p><p><button type="submit">Track order</button></p></form>
${timeline}`,
  });
}

/** The gated order-status page (same timeline as the lookup, cart-token gated). */
export function renderOrderStatusPage({ store, tokens, nav, legal, chrome, order }) {
  return renderTrackOrderPage({ store, tokens, nav, legal, chrome, order, error: null });
}
