// @botsteam-commerce/storefront — SEO helpers (P2-10).
//
// Canonical, sitemap, robots, JSON-LD. No external service is
// involved: a real CDN is an external provisioning step (the
// storefront is CDN-ready — host-varying cache headers, no
// cookies on public GETs, no static assets in v1), and Core Web
// Vitals numbers need real traffic + a browser measurement,
// which no code change can produce. What this module does is
// the part the code owns: correct URLs, correct metadata, and
// honest cache headers (set by the server).

/** The canonical host for a store: its primary VERIFIED domain, else the request host. */
export async function getCanonicalHost(client, storeId, requestHost) {
  const { rows: [row] } = await client.query(
    "SELECT hostname FROM domains WHERE store_id = $1 AND is_primary AND verified_at IS NOT NULL",
    [storeId],
  );
  return row?.hostname ?? stripPort(requestHost);
}

export function stripPort(host) {
  const colon = host.lastIndexOf(":");
  return colon > -1 ? host.slice(0, colon) : host;
}

/** Canonical URL for a public page: canonical host + clean path, no query string. */
export function buildCanonical(host, pathname) {
  return `https://${host}${pathname}`;
}

/** robots.txt: everything allowed except the transactional paths. */
export function buildRobotsTxt(canonicalHost) {
  return [
    "User-agent: *",
    "Allow: /",
    "Disallow: /cart",
    "Disallow: /checkout",
    "Disallow: /orders",
    "Disallow: /account",
    `Sitemap: https://${canonicalHost}/sitemap.xml`,
    "",
  ].join("\n");
}

/** Sitemap XML for a store's public URLs (home, shop, published pages, active products). */
export function buildSitemap(canonicalHost, paths) {
  const urls = paths.map((p) => `  <url><loc>https://${canonicalHost}${escapeXml(p)}</loc></url>`).join("\n");
  return `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${urls}\n</urlset>\n`;
}

function escapeXml(value) {
  return value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

/** JSON-LD for the home page. */
export function websiteJsonLd(storeName, canonicalUrl) {
  return { "@context": "https://schema.org", "@type": "WebSite", name: storeName, url: canonicalUrl };
}

/** JSON-LD for a product page. Price is decimal from integer minor units.
 * Availability comes from the real inventory (availabilityByVariantId:
 * variant id -> true/false for tracked variants). An untracked variant
 * carries no availability claim — the field is omitted, never
 * invented. Previously this hardcoded InStock for any active variant. */
export function productJsonLd(product, canonicalUrl, availabilityByVariantId = {}) {
  const active = product.variants.filter((v) => v.status === "active");
  const cheapest = active.length ? active.reduce((a, b) => (a.price_minor <= b.price_minor ? a : b)) : null;
  const data = {
    "@context": "https://schema.org",
    "@type": "Product",
    name: product.name,
    url: canonicalUrl,
  };
  if (product.description) data.description = product.description;
  if (!cheapest) {
    data.offers = { "@type": "Offer", availability: "https://schema.org/OutOfStock" };
    return data;
  }
  const offer = {
    "@type": "Offer",
    price: (cheapest.price_minor / 100).toFixed(2),
    priceCurrency: cheapest.currency,
  };
  const known = availabilityByVariantId[cheapest.id];
  if (known === true) offer.availability = "https://schema.org/InStock";
  else if (known === false) offer.availability = "https://schema.org/OutOfStock";
  data.offers = offer;
  return data;
}
