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
import { withStoreTx, getPublishedPage, getActiveProducts, getProductBySlug, searchProducts } from "./catalog.mjs";
import {
  renderHomePage,
  renderPage,
  renderProductPage,
  renderSearchPage,
  renderNotFound,
  renderStoreNotFound,
} from "./render.mjs";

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
        const ctx = { store: { ...store, name: storeRow.name }, tokens, currency };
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
        if (url.pathname === "/search") {
          const q = (url.searchParams.get("q") ?? "").trim();
          const products = q ? await searchProducts(client, store.storeId, q) : [];
          return { status: 200, html: renderSearchPage({ ...ctx, q, products }) };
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
