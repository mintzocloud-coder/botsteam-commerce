// @botsteam-commerce/storefront — server-side HTML rendering.
//
// No framework, no templating dependency: plain functions that
// build strings. The one rule that matters: EVERY value that came
// from the database or the request goes through escapeHtml().
// A product named <script>alert(1)</script> must render as text,
// never as markup — pinned by the render tests.
import { DEFAULT_TOKENS } from "./theme.mjs";

export function escapeHtml(value) {
  return String(value ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
}

/** Integer minor units -> a formatted amount (₹1,999.00). */
export function formatPrice(minor, currency) {
  return new Intl.NumberFormat("en-US", { style: "currency", currency }).format(minor / 100);
}

function shell({ title, brand, tokens, body, nav }) {
  const t = tokens ?? DEFAULT_TOKENS;
  const navHtml = (nav ?? [])
    .map((n) => `<a href="${escapeHtml(n.href)}">${escapeHtml(n.label)}</a>`)
    .join(" &middot; ");
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(title)}</title>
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
</style>
</head>
<body>
<header><div class="container"><p><a href="/">${escapeHtml(brand ?? title)}</a></p><nav>${navHtml}</nav></div></header>
<main class="container">
${body}
</main>
</body>
</html>`;
}

/** A link to another page of the same listing, keeping q/filters/sort. */
function pageHref(base, params, page) {
  const sp = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) if (v !== "" && v !== null && v !== undefined) sp.set(k, String(v));
  sp.set("page", String(page));
  return `${base}?${sp.toString()}`;
}

function filterForm(base, { q, minPrice, maxPrice, sort }) {
  const opt = (value, label) => `<option value="${value}"${sort === value ? " selected" : ""}>${label}</option>`;
  return `<form method="get" action="${escapeHtml(base)}">
<p><label>Search <input type="search" name="q" value="${escapeHtml(q ?? "")}"></label>
<label>Min price (paise) <input type="number" name="min_price" min="0" value="${escapeHtml(minPrice ?? "")}"></label>
<label>Max price (paise) <input type="number" name="max_price" min="0" value="${escapeHtml(maxPrice ?? "")}"></label>
<label>Sort <select name="sort">${opt("newest", "Newest")}${opt("price_asc", "Price: low to high")}${opt("price_desc", "Price: high to low")}${opt("name_asc", "Name A–Z")}</select></label>
<button type="submit">Apply</button></p>
</form>`;
}

/** A paginated product listing (shared by /shop and /search). */
export function renderListing({ store, tokens, nav, heading, base, params, listing, currency }) {
  const { items, total, page, totalPages } = listing;
  const grid =
    items.length === 0
      ? `<p class="muted">No products matched.</p>`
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
    body: `<h1>${escapeHtml(heading)}</h1>${filterForm(base, params)}${grid}${pager}`,
  });
}

function productCard(product, currency) {
  return `<article class="card">
<a href="/products/${escapeHtml(product.slug)}"><h3>${escapeHtml(product.name)}</h3></a>
<p class="price">From ${escapeHtml(formatPrice(product.price_minor, currency))}</p>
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
export function renderHomePage({ store, tokens, nav, page, products, currency }) {
  const body = page
    ? renderBlocks(page.blocks, { products, currency })
    : `<h1>${escapeHtml(store.name)}</h1>
${products.length === 0 ? `<p class="muted">No products yet.</p>` : `<div class="grid">${products.map((p) => productCard(p, currency)).join("\n")}</div>`}`;
  return shell({ title: store.name, brand: store.name, tokens, nav, body });
}

/** A published page by slug. */
export function renderPage({ store, tokens, nav, page, products, currency }) {
  return shell({ title: `${page.title} — ${store.name}`, brand: store.name, tokens, nav, body: renderBlocks(page.blocks, { products, currency }) });
}

/** A product detail page. */
export function renderProductPage({ store, tokens, nav, product }) {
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
  const body = `<h1>${escapeHtml(product.name)}</h1>
${product.description ? `<p>${escapeHtml(product.description)}</p>` : ""}
<h2>Variants</h2>
<ul>${rows || `<li class="muted">No active variants.</li>`}</ul>
${addForm}`;
  return shell({ title: `${product.name} — ${store.name}`, brand: store.name, tokens, nav, body });
}

/** The guest cart page. */
export function renderCartPage({ store, tokens, nav, lines, totalMinor, currency, error }) {
  const rows = lines
    .map(
      (l) => `<li><a href="/products/${escapeHtml(l.product_slug)}">${escapeHtml(l.product_name)}</a> (${escapeHtml(l.sku)}) — ${escapeHtml(formatPrice(l.unit_price_minor, l.currency))} each
<form method="post" action="/cart/items/${escapeHtml(l.id)}/update" style="display:inline"><label>Qty <input type="number" name="quantity" value="${l.quantity}" min="1" style="width:4em"></label> <button type="submit">Update</button></form>
<form method="post" action="/cart/items/${escapeHtml(l.id)}/remove" style="display:inline"><button type="submit">Remove</button></form>
— ${escapeHtml(formatPrice(l.line_total_minor, l.currency))}</li>`,
    )
    .join("\n");
  const body =
    lines.length === 0
      ? `<h1>Your cart</h1><p class="muted">Your cart is empty.</p><p><a href="/shop">Browse the shop</a></p>`
      : `<h1>Your cart</h1>
<ul>${rows}</ul>
<p><strong>Total: ${escapeHtml(formatPrice(totalMinor, currency))}</strong></p>
<form method="post" action="/cart/checkout"><button type="submit">Proceed to checkout</button></form>`;
  return shell({
    title: `Your cart — ${store.name}`,
    brand: store.name,
    tokens,
    nav,
    body: `${error ? `<p class="muted">${escapeHtml(error)}</p>` : ""}${body}`,
  });
}

/** Search results — a listing, so filters/sort/pagination apply. */
export function renderSearchPage({ store, tokens, nav, q, params, listing, currency }) {
  if (!q) {
    // No query yet: say so honestly instead of dumping the catalog.
    return shell({
      title: `Search — ${store.name}`,
      brand: store.name,
      tokens,
      nav,
      body: `<h1>Search</h1>${filterForm("/search", params)}<p class="muted">Type something to search ${escapeHtml(store.name)}.</p>`,
    });
  }
  const heading = `Search results for “${q}”`;
  return renderListing({ store, tokens, nav, heading, base: "/search", params, listing, currency });
}

/** 404 inside a known store. */
export function renderNotFound({ store, tokens, nav, message }) {
  return shell({ title: `Not found — ${store.name}`, brand: store.name, tokens, nav, body: `<h1>Not found</h1><p class="muted">${escapeHtml(message)}</p>` });
}

/** 404 when no store serves the host. */
export function renderStoreNotFound() {
  return shell({
    title: "Store not found",
    brand: "Store not found",
    tokens: DEFAULT_TOKENS,
    nav: [],
    body: `<h1>Store not found</h1><p class="muted">No store serves this host.</p>`,
  });
}

/** The checkout page: order summary + the guest's details form. */
export function renderCheckoutPage({ store, tokens, nav, checkout, values, errors }) {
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
export function renderCheckoutExpiredPage({ store, tokens, nav }) {
  return shell({
    title: `Checkout expired — ${store.name}`,
    brand: store.name,
    tokens,
    nav,
    body: `<h1>This checkout has expired</h1><p class="muted">Checkouts last one hour. Your cart is still there — start checkout again from it.</p><p><a href="/cart">Back to your cart</a></p>`,
  });
}

/** The order confirmation page. */
export function renderOrderPage({ store, tokens, nav, order, lines, address }) {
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
    body: `<h1>Thank you — your order is placed</h1>
<p>Order <strong>${escapeHtml(order.order_number)}</strong> &middot; Status: ${escapeHtml(order.status)}</p>
<ul>${rows}</ul>
<p><strong>Total: ${escapeHtml(formatPrice(order.total_minor, order.currency))}</strong></p>
<h2>Shipping to</h2>
${addr}
<p class="muted">Payment is arranged after the order is placed — you will hear from the store about it.</p>`,
  });
}
