import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { randomUUID } from "node:crypto";
import { createStorefrontServer } from "./server.mjs";
import { setupTestDb, teardownTestDb, asOrg, hasDb, skipReason } from "../../../packages/commerce-core/src/db-setup.mjs";

// Real-Postgres + real-HTTP tests for P2-03. Test files run serially
// (root test script: --test-concurrency=1) because every file resets
// the same disposable database.

let ctx;
let storefront;
let port;
const HOST = "render.example.test";

test.before(async () => {
  if (!hasDb) return;
  ctx = await setupTestDb();
  const orgId = randomUUID();
  await asOrg(ctx.app, orgId, async (c) => {
    await c.query("INSERT INTO organizations (id, slug, name) VALUES ($1, $2, $3)", [orgId, "render", "Render Org"]);
    const { rows: [brand] } = await c.query("INSERT INTO brands (org_id, slug, name) VALUES ($1, $2, $3) RETURNING id", [
      orgId,
      "render-brand",
      "Render Brand",
    ]);
    const { rows: [store] } = await c.query(
      "INSERT INTO stores (org_id, brand_id, slug, name, default_currency) VALUES ($1, $2, $3, $4, 'INR') RETURNING id",
      [orgId, brand.id, "render-store", "Render Store"],
    );
    await c.query("INSERT INTO domains (store_id, hostname, is_primary, verified_at) VALUES ($1, $2, true, now())", [
      store.id,
      HOST,
    ]);
    // Products: two active, one draft, one with a hostile name.
    const products = [
      ["widget", "Widget One", "A fine widget.", "active", "WIDGET-1", 1999],
      ["gadget", "Gadget Two", null, "active", "GADGET-1", 2999],
      ["secret", "Secret Draft", null, "draft", "SECRET-1", 999],
      ["xss", "<script>alert(1)</script>", null, "active", "XSS-1", 499],
    ];
    for (const [slug, name, description, status, sku, price] of products) {
      const { rows: [product] } = await c.query(
        "INSERT INTO products (store_id, brand_id, slug, name, description, status) VALUES ($1, $2, $3, $4, $5, $6) RETURNING id",
        [store.id, brand.id, slug, name, description, status],
      );
      await c.query("INSERT INTO product_variants (product_id, sku, price_minor, currency, status) VALUES ($1, $2, $3, 'INR', 'active')", [
        product.id,
        sku,
        price,
      ]);
    }
    // Published home page: hero + product grid + text.
    const { rows: [home] } = await c.query(
      "INSERT INTO pages (org_id, store_id, slug, title, status) VALUES ($1, $2, 'home', 'Home', 'published') RETURNING id",
      [orgId, store.id],
    );
    const blocks = [
      ["hero", 0, { type: "hero", heading: "Welcome to Render Store", subheading: "Fine things, fairly priced.", ctaLabel: "Shop now", ctaHref: "/search?q=widget" }],
      ["product_grid", 10, { type: "product_grid", title: "Best sellers", limit: 10 }],
      ["text", 20, { type: "text", body: "We ship across India.", align: "center" }],
    ];
    for (const [type, position, settings] of blocks) {
      await c.query("INSERT INTO page_blocks (org_id, page_id, type, position, settings) VALUES ($1, $2, $3, $4, $5::jsonb)", [
        orgId,
        home.id,
        type,
        position,
        JSON.stringify(settings),
      ]);
    }
    // A published about page and a draft page.
    const { rows: [about] } = await c.query(
      "INSERT INTO pages (org_id, store_id, slug, title, status) VALUES ($1, $2, 'about', 'About us', 'published') RETURNING id",
      [orgId, store.id],
    );
    await c.query("INSERT INTO page_blocks (org_id, page_id, type, position, settings) VALUES ($1, $2, 'text', 0, $3::jsonb)", [
      orgId,
      about.id,
      JSON.stringify({ type: "text", body: "A family-run store.", align: "left" }),
    ]);
    await c.query("INSERT INTO pages (org_id, store_id, slug, title, status) VALUES ($1, $2, 'soon', 'Coming soon', 'draft')", [
      orgId,
      store.id,
    ]);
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
        res.on("end", () => resolve({ status: res.statusCode, contentType: res.headers["content-type"], text: data }));
      },
    );
    req.on("error", reject);
    req.end();
  });
}

test("p2-03: home renders the published page's blocks — and only active products", { skip: !hasDb && skipReason }, async () => {
  const res = await get("/");
  assert.equal(res.status, 200);
  assert.match(res.contentType, /text\/html/);
  assert.match(res.text, /Welcome to Render Store/);
  assert.match(res.text, /Fine things, fairly priced/);
  assert.match(res.text, /Best sellers/);
  assert.match(res.text, /Widget One/);
  assert.match(res.text, /Gadget Two/);
  assert.match(res.text, /₹19\.99/, "the price is formatted from minor units (1999 paise)");
  assert.match(res.text, /We ship across India/);
  assert.doesNotMatch(res.text, /Secret Draft/, "draft products never render");
});

test("p2-03: a published page renders; draft and missing pages are 404", { skip: !hasDb && skipReason }, async () => {
  const about = await get("/p/about");
  assert.equal(about.status, 200);
  assert.match(about.text, /A family-run store/);
  for (const path of ["/p/soon", "/p/nope", "/nope"]) {
    const res = await get(path);
    assert.equal(res.status, 404, path);
    assert.match(res.text, /Not found/, path);
  }
});

test("p2-03: PDP shows the product, its description and its variants", { skip: !hasDb && skipReason }, async () => {
  const res = await get("/products/widget");
  assert.equal(res.status, 200);
  assert.match(res.text, /Widget One/);
  assert.match(res.text, /A fine widget/);
  assert.match(res.text, /WIDGET-1/);
  assert.match(res.text, /₹19\.99/);
  for (const path of ["/products/secret", "/products/nope"]) {
    const missing = await get(path);
    assert.equal(missing.status, 404, path);
  }
});

test("p2-03: search matches names and slugs; empty and missing queries are honest", { skip: !hasDb && skipReason }, async () => {
  const hit = await get("/search?q=widget");
  assert.equal(hit.status, 200);
  assert.match(hit.text, /Widget One/);
  assert.doesNotMatch(hit.text, /Gadget Two/);
  const miss = await get("/search?q=nomatch");
  assert.equal(miss.status, 200);
  assert.match(miss.text, /No products matched/);
  const empty = await get("/search");
  assert.equal(empty.status, 200);
  assert.match(empty.text, /Type something to search/);
});

test("p2-03: hostile content is escaped, never markup", { skip: !hasDb && skipReason }, async () => {
  const res = await get("/");
  assert.doesNotMatch(res.text, /<script>alert\(1\)<\/script>/, "no raw script tag in the output");
  assert.match(res.text, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/, "the name renders as escaped text");
});
