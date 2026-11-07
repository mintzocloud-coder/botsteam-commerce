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

function shell({ title, tokens, body }) {
  const t = tokens ?? DEFAULT_TOKENS;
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
.grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(220px, 1fr)); gap: 16px; }
.card { background: var(--surface); border-radius: var(--radius); padding: 16px; }
.card a { color: var(--text); text-decoration: none; }
.price { color: var(--primary); font-weight: 700; }
.btn { display: inline-block; background: var(--primary); color: var(--bg); padding: 10px 18px; border-radius: var(--radius); text-decoration: none; }
.hero { padding: 48px 0; }
.muted { color: var(--muted); }
.text-center { text-align: center; }
.text-right { text-align: right; }
</style>
</head>
<body>
<header><div class="container"><p><a href="/">${escapeHtml(title)}</a></p></div></header>
<main class="container">
${body}
</main>
</body>
</html>`;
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
export function renderHomePage({ store, tokens, page, products, currency }) {
  const body = page
    ? renderBlocks(page.blocks, { products, currency })
    : `<h1>${escapeHtml(store.name)}</h1>
${products.length === 0 ? `<p class="muted">No products yet.</p>` : `<div class="grid">${products.map((p) => productCard(p, currency)).join("\n")}</div>`}`;
  return shell({ title: store.name, tokens, body });
}

/** A published page by slug. */
export function renderPage({ store, tokens, page, products, currency }) {
  return shell({ title: `${page.title} — ${store.name}`, tokens, body: renderBlocks(page.blocks, { products, currency }) });
}

/** A product detail page. */
export function renderProductPage({ store, tokens, product }) {
  const rows = product.variants
    .filter((v) => v.status === "active")
    .map((v) => `<li>${escapeHtml(v.sku)} — ${escapeHtml(formatPrice(v.price_minor, v.currency))}</li>`)
    .join("\n");
  const body = `<h1>${escapeHtml(product.name)}</h1>
${product.description ? `<p>${escapeHtml(product.description)}</p>` : ""}
<h2>Variants</h2>
<ul>${rows || `<li class="muted">No active variants.</li>`}</ul>`;
  return shell({ title: `${product.name} — ${store.name}`, tokens, body });
}

/** Search results. */
export function renderSearchPage({ store, tokens, q, products, currency }) {
  const body = !q
    ? `<h1>Search</h1><p class="muted">Type something to search ${escapeHtml(store.name)}.</p>`
    : products.length === 0
      ? `<h1>Search results for &ldquo;${escapeHtml(q)}&rdquo;</h1><p class="muted">No products matched.</p>`
      : `<h1>Search results for &ldquo;${escapeHtml(q)}&rdquo;</h1><div class="grid">${products.map((p) => productCard(p, currency)).join("\n")}</div>`;
  return shell({ title: `Search — ${store.name}`, tokens, body });
}

/** 404 inside a known store. */
export function renderNotFound({ store, tokens, message }) {
  return shell({ title: `Not found — ${store.name}`, tokens, body: `<h1>Not found</h1><p class="muted">${escapeHtml(message)}</p>` });
}

/** 404 when no store serves the host. */
export function renderStoreNotFound() {
  return shell({
    title: "Store not found",
    tokens: DEFAULT_TOKENS,
    body: `<h1>Store not found</h1><p class="muted">No store serves this host.</p>`,
  });
}
