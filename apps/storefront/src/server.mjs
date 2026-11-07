// @botsteam-commerce/storefront — the storefront server.
//
// Routing: resolve the store from the Host header (P2-01), then
// dispatch by path inside that store's org context:
//   GET /                  home (the published 'home' page, or a default)
//   GET /p/:slug           a published page
//   GET /products/:slug    a product detail page (active products only)
//   GET /search?q=...      name/slug search (no pagination yet — P2-04)
// Everything is HTML. A host no store serves gets a 404 page, never
// a default store. Category pages wait on the categories table
// (deferred from P1-02) — tracked for a later item.
import http from "node:http";
import { coerceTraceId } from "@botsteam-commerce/commerce-core";
import { resolveStore } from "./resolve.mjs";
import { getActiveTheme, resolveTokens } from "./theme.mjs";
import { withStoreTx, getPublishedPage, getActiveProducts, getProductBySlug, getNavPages, listProducts } from "./catalog.mjs";
import {
  renderHomePage,
  renderPage,
  renderProductPage,
  renderSearchPage,
  renderListing,
  renderNotFound,
  renderStoreNotFound,
} from "./render.mjs";

/** Parse the listing params (q, price bounds, sort, page) from a URL. */
function parseListingParams(url) {
  const intParam = (name) => {
    const raw = url.searchParams.get(name);
    if (raw === null || raw === "") return null;
    const n = Number.parseInt(raw, 10);
    return Number.isInteger(n) ? n : null;
  };
  return {
    q: (url.searchParams.get("q") ?? "").trim(),
    minPrice: intParam("min_price"),
    maxPrice: intParam("max_price"),
    sort: url.searchParams.get("sort") ?? "newest",
    page: intParam("page") ?? 1,
  };
}

function sendHtml(res, status, html, traceId) {
  res.writeHead(status, {
    "content-type": "text/html; charset=utf-8",
    "content-length": Buffer.byteLength(html),
    "x-trace-id": traceId,
  });
  res.end(html);
}

export function createStorefrontServer(pool) {
  const server = http.createServer(async (req, res) => {
    const traceId = coerceTraceId(req.headers["x-trace-id"]);
    try {
      const store = await resolveStore(pool, req.headers.host ?? "");
      if (!store) {
        sendHtml(res, 404, renderStoreNotFound(), traceId);
        return;
      }
      const url = new URL(req.url, "http://localhost");
      const result = await withStoreTx(pool, store.orgId, async (client) => {
        // The store row (name + default currency) for the shell.
        const { rows: [storeRow] } = await client.query("SELECT name, default_currency FROM stores WHERE id = $1", [store.storeId]);
        const theme = await getActiveTheme(client, store.orgId, store.storeId);
        const tokens = resolveTokens(theme);
        const currency = storeRow.default_currency;
        const navPages = await getNavPages(client, store.storeId);
        const nav = [
          { href: "/", label: "Home" },
          { href: "/shop", label: "Shop" },
          ...navPages.map((p) => ({ href: `/p/${p.slug}`, label: p.title })),
        ];
        const ctx = { store: { ...store, name: storeRow.name }, tokens, nav, currency };
        if (url.pathname === "/") {
          const page = await getPublishedPage(client, store.storeId, "home");
          const products = await getActiveProducts(client, store.storeId);
          return { status: 200, html: renderHomePage({ ...ctx, page, products }) };
        }
        const pageMatch = /^\/p\/([^/]+)$/.exec(url.pathname);
        if (pageMatch) {
          const page = await getPublishedPage(client, store.storeId, decodeURIComponent(pageMatch[1]));
          if (!page) return { status: 404, html: renderNotFound({ ...ctx, message: "This page does not exist." }) };
          const products = await getActiveProducts(client, store.storeId);
          return { status: 200, html: renderPage({ ...ctx, page, products }) };
        }
        const productMatch = /^\/products\/([^/]+)$/.exec(url.pathname);
        if (productMatch) {
          const product = await getProductBySlug(client, store.storeId, decodeURIComponent(productMatch[1]));
          if (!product) return { status: 404, html: renderNotFound({ ...ctx, message: "This product does not exist." }) };
          return { status: 200, html: renderProductPage({ ...ctx, product }) };
        }
        if (url.pathname === "/shop") {
          const params = parseListingParams(url);
          const listing = await listProducts(client, store.storeId, { ...params, perPage: 12 });
          return { status: 200, html: renderListing({ ...ctx, heading: "Shop", base: "/shop", params, listing }) };
        }
        if (url.pathname === "/search") {
          const params = parseListingParams(url);
          const listing = await listProducts(client, store.storeId, { ...params, perPage: 12 });
          return { status: 200, html: renderSearchPage({ ...ctx, q: params.q, params, listing }) };
        }
        return { status: 404, html: renderNotFound({ ...ctx, message: "This page does not exist." }) };
      }, traceId);
      sendHtml(res, result.status, result.html, traceId);
    } catch (err) {
      console.error(err);
      const payload = "<!doctype html><title>Error</title><h1>Something went wrong</h1>";
      res.writeHead(500, { "content-type": "text/html; charset=utf-8", "content-length": Buffer.byteLength(payload), "x-trace-id": traceId });
      res.end(payload);
    }
  });
  return {
    server,
    listen: (port) =>
      new Promise((resolveListen) => server.listen(port, () => resolveListen(server.address().port))),
    close: () => new Promise((resolveClose) => server.close(() => resolveClose())),
  };
}
