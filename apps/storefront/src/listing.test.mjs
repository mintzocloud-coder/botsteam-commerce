import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { randomUUID } from "node:crypto";
import { createStorefrontServer } from "./server.mjs";
import { setupTestDb, teardownTestDb, asOrg, hasDb, skipReason } from "../../../packages/commerce-core/src/db-setup.mjs";

// Real-Postgres + real-HTTP tests for P2-04. Test files run serially
// (root test script: --test-concurrency=1) because every file resets
// the same disposable database.

let ctx;
let storefront;
let port;
const HOST = "listing.example.test";

test.before(async () => {
  if (!hasDb) return;
  ctx = await setupTestDb();
  const orgId = randomUUID();
  await asOrg(ctx.app, orgId, async (c) => {
    await c.query("INSERT INTO organizations (id, slug, name) VALUES ($1, $2, $3)", [orgId, "listing", "Listing Org"]);
    const { rows: [brand] } = await c.query("INSERT INTO brands (org_id, slug, name) VALUES ($1, $2, $3) RETURNING id", [
      orgId,
      "listing-brand",
      "Listing Brand",
    ]);
    const { rows: [store] } = await c.query(
      "INSERT INTO stores (org_id, brand_id, slug, name, default_currency) VALUES ($1, $2, $3, $4, 'INR') RETURNING id",
      [orgId, brand.id, "listing-store", "Listing Store"],
    );
    await c.query("INSERT INTO domains (store_id, hostname, is_primary, verified_at) VALUES ($1, $2, true, now())", [
      store.id,
      HOST,
    ]);
    // 15 active products, prices 100..1500 paise in steps of 100.
    for (let i = 1; i <= 15; i += 1) {
      const slug = `item-${String(i).padStart(2, "0")}`;
      const { rows: [product] } = await c.query(
        "INSERT INTO products (store_id, brand_id, slug, name, status) VALUES ($1, $2, $3, $4, 'active') RETURNING id",
        [store.id, brand.id, slug, `Item ${String(i).padStart(2, "0")}`],
      );
      await c.query("INSERT INTO product_variants (product_id, sku, price_minor, currency, status) VALUES ($1, $2, $3, 'INR', 'active')", [
        product.id,
        slug.toUpperCase(),
        i * 100,
      ]);
    }
    // One published page (in the nav) and one draft page (not in it).
    await c.query("INSERT INTO pages (org_id, store_id, slug, title, status) VALUES ($1, $2, 'about', 'About us', 'published')", [
      orgId,
      store.id,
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
        res.on("end", () => resolve({ status: res.statusCode, text: data }));
      },
    );
    req.on("error", reject);
    req.end();
  });
}

test("p2-04: the nav links Home, Shop and published pages — never a draft", { skip: !hasDb && skipReason }, async () => {
  const res = await get("/");
  assert.equal(res.status, 200);
  assert.match(res.text, /href="\/shop">Shop</);
  assert.match(res.text, /href="\/p\/about">About us</);
  assert.doesNotMatch(res.text, /\/p\/soon/);
});

test("p2-04: /shop paginates 12 per page across 2 pages", { skip: !hasDb && skipReason }, async () => {
  const page1 = await get("/shop");
  assert.equal(page1.status, 200);
  assert.match(page1.text, /Page 1 of 2/);
  assert.match(page1.text, /15 products/);
  assert.match(page1.text, /Next &rarr;/);
  for (let i = 1; i <= 12; i += 1) assert.match(page1.text, new RegExp(`Item ${String(i).padStart(2, "0")}`), `page 1 has item ${i}`);
  assert.doesNotMatch(page1.text, /Item 13/);
  const page2 = await get("/shop?page=2");
  assert.equal(page2.status, 200);
  assert.match(page2.text, /Page 2 of 2/);
  assert.match(page2.text, /Item 13/);
  assert.match(page2.text, /Item 15/);
  assert.match(page2.text, /&larr; Previous/);
  assert.doesNotMatch(page2.text, /Next &rarr;/);
});

test("p2-04: an out-of-range page clamps to the last page", { skip: !hasDb && skipReason }, async () => {
  const res = await get("/shop?page=99");
  assert.equal(res.status, 200);
  assert.match(res.text, /Page 2 of 2/);
  assert.match(res.text, /Item 15/);
});

test("p2-04: price filters keep only the matching range", { skip: !hasDb && skipReason }, async () => {
  const cheap = await get("/shop?max_price=500");
  assert.equal(cheap.status, 200);
  assert.match(cheap.text, /Item 01/);
  assert.match(cheap.text, /Item 05/);
  assert.doesNotMatch(cheap.text, /Item 06/);
  const pricey = await get("/shop?min_price=1000");
  assert.match(pricey.text, /Item 10/);
  assert.match(pricey.text, /Item 15/);
  assert.doesNotMatch(pricey.text, /Item 09/);
});

test("p2-04: sorting orders the grid; bad sort and bad prices fall back safely", { skip: !hasDb && skipReason }, async () => {
  const asc = await get("/shop?sort=price_asc");
  assert.ok(asc.text.indexOf("/products/item-01") < asc.text.indexOf("/products/item-12"), "cheapest first (both on page 1)");
  const desc = await get("/shop?sort=price_desc");
  assert.ok(desc.text.indexOf("/products/item-15") < desc.text.indexOf("/products/item-04"), "priciest first (both on page 1)");
  for (const path of ["/shop?sort=bogus", "/shop?min_price=abc", "/shop?page=abc"]) {
    const res = await get(path);
    assert.equal(res.status, 200, path);
    assert.match(res.text, /Page 1 of 2/, path);
  }
});

test("p2-04: search paginates too, and keeps its query in the pager", { skip: !hasDb && skipReason }, async () => {
  const page1 = await get("/search?q=item-1");
  assert.equal(page1.status, 200);
  assert.match(page1.text, /Search results for/);
  assert.match(page1.text, /Item 10/);
  assert.doesNotMatch(page1.text, /Item 02/);
  const all = await get("/search?q=item");
  assert.match(all.text, /Page 1 of 2/);
  assert.match(all.text, /page=2/, "the Next link keeps the query");
  const page2 = await get("/search?q=item&page=2");
  assert.match(page2.text, /Item 13/);
});
