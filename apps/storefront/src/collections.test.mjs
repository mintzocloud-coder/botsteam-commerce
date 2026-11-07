import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { randomUUID, createHash } from "node:crypto";
import { createStorefrontServer } from "./server.mjs";
import { setupTestDb, teardownTestDb, asOrg, hasDb, skipReason } from "../../../packages/commerce-core/src/db-setup.mjs";

// Real-Postgres + real-HTTP tests for Master Spec Phase 1 slice 1
// (collections, categories and merchandised listings on the
// storefront). Test files run serially (--test-concurrency=1)
// because every file resets the same disposable database.

let ctx;
let storefront;
let port;
const HOST = "collections.example.test";

async function seedOrder(c, storeId, variantId, priceMinor, qty, orderNumber) {
  const { rows: [quote] } = await c.query(
    "INSERT INTO price_quotes (id, variant_id, unit_price_minor, currency, valid_from, valid_until) VALUES ($1, $2, $3, 'INR', now(), now() + interval '15 minutes') RETURNING id",
    [randomUUID(), variantId, priceMinor],
  );
  const { rows: [cart] } = await c.query(
    "INSERT INTO carts (id, store_id, session_token_hash, currency, expires_at) VALUES ($1, $2, $3, 'INR', now() + interval '1 day') RETURNING id",
    [randomUUID(), storeId, createHash("sha256").update(`coll-${orderNumber}`).digest("hex")],
  );
  await c.query("INSERT INTO cart_items (cart_id, variant_id, quantity, unit_price_minor, currency) VALUES ($1, $2, $3, $4, 'INR')", [cart.id, variantId, qty, priceMinor]);
  const { rows: [checkout] } = await c.query(
    "INSERT INTO checkout_sessions (id, cart_id, currency, expires_at) VALUES ($1, $2, 'INR', now() + interval '1 hour') RETURNING id",
    [randomUUID(), cart.id],
  );
  await c.query(
    "INSERT INTO checkout_lines (id, checkout_id, variant_id, quote_id, quantity, unit_price_minor, currency) VALUES ($1, $2, $3, $4, $5, $6, 'INR')",
    [randomUUID(), checkout.id, variantId, quote.id, qty, priceMinor],
  );
  const { rows: [order] } = await c.query(
    "INSERT INTO merchant_orders (id, store_id, checkout_id, order_number, currency) VALUES ($1, $2, $3, $4, 'INR') RETURNING id",
    [randomUUID(), storeId, checkout.id, orderNumber],
  );
  await c.query(
    "INSERT INTO merchant_order_lines (order_id, variant_id, quote_id, quantity, unit_price_minor, currency) VALUES ($1, $2, $3, $4, $5, 'INR')",
    [order.id, variantId, quote.id, qty, priceMinor],
  );
}

test.before(async () => {
  if (!hasDb) return;
  ctx = await setupTestDb();
  const orgId = randomUUID();
  await asOrg(ctx.app, orgId, async (c) => {
    await c.query("INSERT INTO organizations (id, slug, name) VALUES ($1, $2, $3)", [orgId, "coll-sf", "Collections SF Org"]);
    const { rows: [brand] } = await c.query("INSERT INTO brands (org_id, slug, name) VALUES ($1, $2, $3) RETURNING id", [orgId, "coll-sf-brand", "Collections SF Brand"]);
    const { rows: [store] } = await c.query(
      "INSERT INTO stores (org_id, brand_id, slug, name, default_currency) VALUES ($1, $2, $3, $4, 'INR') RETURNING id",
      [orgId, brand.id, "coll-sf-store", "Collections SF Store"],
    );
    await c.query("INSERT INTO domains (store_id, hostname, is_primary, verified_at) VALUES ($1, $2, true, now())", [store.id, HOST]);
    const products = {};
    for (const [slug, name, price] of [["alpha", "Alpha", 1999], ["beta", "Beta", 2999], ["gamma", "Gamma", 999]]) {
      const { rows: [product] } = await c.query("INSERT INTO products (store_id, slug, name, status) VALUES ($1, $2, $3, 'active') RETURNING id", [store.id, slug, name]);
      const { rows: [variant] } = await c.query(
        "INSERT INTO product_variants (product_id, sku, price_minor, currency, status) VALUES ($1, $2, $3, 'INR', 'active') RETURNING id",
        [product.id, slug.toUpperCase(), price],
      );
      products[slug] = { id: product.id, variantId: variant.id, price };
    }
    // Published collection "summer": beta (position 1) before alpha (2).
    const { rows: [summer] } = await c.query(
      "INSERT INTO collections (org_id, store_id, kind, slug, title, description, status) VALUES ($1, $2, 'collection', 'summer', 'Summer', 'Summer picks', 'published') RETURNING id",
      [orgId, store.id],
    );
    await c.query("INSERT INTO collection_products (collection_id, product_id, position) VALUES ($1, $2, 2)", [summer.id, products.alpha.id]);
    await c.query("INSERT INTO collection_products (collection_id, product_id, position) VALUES ($1, $2, 1)", [summer.id, products.beta.id]);
    // Published category "clothing" with gamma only.
    const { rows: [clothing] } = await c.query(
      "INSERT INTO collections (org_id, store_id, kind, slug, title, status) VALUES ($1, $2, 'category', 'clothing', 'Clothing', 'published') RETURNING id",
      [orgId, store.id],
    );
    await c.query("INSERT INTO collection_products (collection_id, product_id) VALUES ($1, $2)", [clothing.id, products.gamma.id]);
    // A draft collection is never visible.
    const { rows: [hidden] } = await c.query(
      "INSERT INTO collections (org_id, store_id, kind, slug, title, status) VALUES ($1, $2, 'collection', 'hidden', 'Hidden', 'draft') RETURNING id",
      [orgId, store.id],
    );
    await c.query("INSERT INTO collection_products (collection_id, product_id) VALUES ($1, $2)", [hidden.id, products.alpha.id]);
    // Real sales: beta 3 units, alpha 1 unit, gamma 0.
    await seedOrder(c, store.id, products.beta.variantId, 2999, 3, "ORD-COLL-1");
    await seedOrder(c, store.id, products.alpha.variantId, 1999, 1, "ORD-COLL-2");
  });
  storefront = createStorefrontServer(ctx.app);
  port = await storefront.listen(0);
});

test.after(async () => {
  if (storefront) await storefront.close();
  if (ctx) await teardownTestDb(ctx);
});

function get(path) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { hostname: "127.0.0.1", port, path, method: "GET", headers: { host: HOST } },
      (res) => {
        let data = "";
        res.on("data", (chunk) => (data += chunk));
        res.on("end", () => resolve({ status: res.statusCode, text: data }));
      },
    );
    req.on("error", reject);
    req.end();
  });
}

test("ms-collections: /collections overview lists published collections with real counts, never the draft", { skip: !hasDb && skipReason }, async () => {
  const res = await get("/collections");
  assert.equal(res.status, 200);
  assert.match(res.text, /<h1>Collections<\/h1>/);
  assert.match(res.text, /href="\/collections\/summer"><h3>Summer<\/h3>/);
  assert.match(res.text, /2 products/);
  assert.doesNotMatch(res.text, /\/collections\/hidden/);
  assert.doesNotMatch(res.text, />Hidden</);
  const cats = await get("/categories");
  assert.equal(cats.status, 200);
  assert.match(cats.text, /href="\/categories\/clothing"><h3>Clothing<\/h3>/);
  assert.match(cats.text, /1 product</);
  assert.doesNotMatch(cats.text, /summer/);
});

test("ms-collections: a collection page lists its members in merchandising position order, with its description", { skip: !hasDb && skipReason }, async () => {
  const res = await get("/collections/summer");
  assert.equal(res.status, 200);
  assert.match(res.text, /<h1>Summer<\/h1>/);
  assert.match(res.text, /Summer picks/);
  assert.ok(res.text.indexOf("Beta") < res.text.indexOf("Alpha"), "beta (position 1) renders before alpha (position 2)");
  assert.doesNotMatch(res.text, /Gamma/);
  const cat = await get("/categories/clothing");
  assert.equal(cat.status, 200);
  assert.match(cat.text, /Gamma/);
  assert.doesNotMatch(cat.text, /Beta/);
});

test("ms-collections: kind and status gate the routes — a category slug under /collections is a 404, a draft is a 404", { skip: !hasDb && skipReason }, async () => {
  const wrongKind = await get("/collections/clothing");
  assert.equal(wrongKind.status, 404);
  const draft = await get("/collections/hidden");
  assert.equal(draft.status, 404);
  const missing = await get("/collections/nope");
  assert.equal(missing.status, 404);
  const catWrongKind = await get("/categories/summer");
  assert.equal(catWrongKind.status, 404);
});

test("ms-collections: /new-arrivals, /best-sellers and /trending rank from real data; /deals and /sale are honestly empty", { skip: !hasDb && skipReason }, async () => {
  const arrivals = await get("/new-arrivals");
  assert.equal(arrivals.status, 200);
  assert.match(arrivals.text, /<h1>New arrivals<\/h1>/);
  assert.match(arrivals.text, /Alpha/);
  const best = await get("/best-sellers");
  assert.equal(best.status, 200);
  assert.match(best.text, /<h1>Best sellers<\/h1>/);
  assert.ok(best.text.indexOf("Beta") < best.text.indexOf("Alpha"), "beta (3 sold) ranks above alpha (1 sold)");
  assert.doesNotMatch(best.text, /Gamma/, "gamma has no sales and does not appear");
  const trending = await get("/trending");
  assert.equal(trending.status, 200);
  assert.ok(trending.text.indexOf("Beta") < trending.text.indexOf("Alpha"));
  const deals = await get("/deals");
  assert.equal(deals.status, 200);
  assert.match(deals.text, /No discounted products right now/);
  const sale = await get("/sale");
  assert.equal(sale.status, 200);
  assert.match(sale.text, /No discounted products right now/);
});

test("ms-collections: sitemap lists collection and category URLs plus the merchandised routes", { skip: !hasDb && skipReason }, async () => {
  const res = await get("/sitemap.xml");
  assert.equal(res.status, 200);
  assert.match(res.text, /\/collections\/summer/);
  assert.match(res.text, /\/categories\/clothing/);
  assert.match(res.text, /\/best-sellers/);
  assert.doesNotMatch(res.text, /\/collections\/hidden/);
});
