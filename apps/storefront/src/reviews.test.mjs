import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { randomUUID, randomBytes, createHash } from "node:crypto";
import { createStorefrontServer } from "./server.mjs";
import { setupTestDb, teardownTestDb, asOrg, hasDb, skipReason } from "../../../packages/commerce-core/src/db-setup.mjs";
import { sha256Hex } from "../../api/src/auth.mjs";

// Real-Postgres + real-HTTP tests for Master Spec Phase 2 reviews
// (migration 0025). Only customers who BOUGHT the product can
// review it, and only an owner-approved review is ever public. Test
// files run serially (--test-concurrency=1) because every file
// resets the same disposable database.

let ctx;
let storefront;
let port;
const HOST = "reviews.example.test";
let orgId;
let storeId;
let productSlug = "alpha";
const PRIYA_TOKEN = "priya-customer-token";
const ROHAN_TOKEN = "rohan-customer-token";

const jar = {};
function request({ method = "GET", path, extraCookie, body }) {
  const cookies = { ...jar };
  if (extraCookie) {
    const [k, v] = extraCookie.split("=", 2);
    cookies[k] = v;
  }
  const headers = { host: HOST };
  const cookieHeader = Object.entries(cookies).map(([k, v]) => `${k}=${v}`).join("; ");
  if (cookieHeader) headers.cookie = cookieHeader;
  let payload;
  if (body) {
    payload = new URLSearchParams(body).toString();
    headers["content-type"] = "application/x-www-form-urlencoded";
    headers["content-length"] = Buffer.byteLength(payload);
  }
  return new Promise((resolve, reject) => {
    const req = http.request({ hostname: "127.0.0.1", port, path, method, headers }, (res) => {
      let data = "";
      res.on("data", (chunk) => (data += chunk));
      res.on("end", () => {
        for (const set of res.headers["set-cookie"] ?? []) {
          const [pair] = set.split(";");
          const [k, v] = pair.split("=", 2);
          jar[k] = v;
        }
        resolve({ status: res.statusCode, body: data, headers: res.headers, location: res.headers.location });
      });
    });
    req.on("error", reject);
    if (payload) req.write(payload);
    req.end();
  });
}

const asPriya = (opts) => request({ ...opts, extraCookie: `customer_token=${PRIYA_TOKEN}` });
const asRohan = (opts) => request({ ...opts, extraCookie: `customer_token=${ROHAN_TOKEN}` });

test.before(async () => {
  if (!hasDb) return;
  ctx = await setupTestDb();
  orgId = randomUUID();
  await asOrg(ctx.app, orgId, async (c) => {
    await c.query("INSERT INTO organizations (id, slug, name) VALUES ($1, $2, $3)", [orgId, "reviews-org", "Reviews Org"]);
    const { rows: [brand] } = await c.query("INSERT INTO brands (org_id, slug, name) VALUES ($1, $2, $3) RETURNING id", [orgId, "reviews-brand", "Reviews Brand"]);
    const { rows: [store] } = await c.query(
      "INSERT INTO stores (org_id, brand_id, slug, name, default_currency) VALUES ($1, $2, $3, $4, 'INR') RETURNING id",
      [orgId, brand.id, "reviews-store", "Reviews Store"],
    );
    storeId = store.id;
    await c.query("INSERT INTO domains (store_id, hostname, is_primary, verified_at) VALUES ($1, $2, true, now())", [store.id, HOST]);
    const { rows: [product] } = await c.query("INSERT INTO products (store_id, slug, name, status) VALUES ($1, $2, $3, 'active') RETURNING id", [store.id, productSlug, "Alpha"]);
    const { rows: [variant] } = await c.query("INSERT INTO product_variants (product_id, sku, price_minor, currency, status) VALUES ($1, $2, 1999, 'INR', 'active') RETURNING id", [product.id, "ALPHA-1"]);
    // Priya bought Alpha (full chain); Rohan bought nothing.
    const { rows: [priya] } = await c.query("INSERT INTO customers (org_id, email, name, status) VALUES ($1, $2, $3, 'active') RETURNING id", [orgId, "priya@example.test", "Priya"]);
    const { rows: [rohan] } = await c.query("INSERT INTO customers (org_id, email, name, status) VALUES ($1, $2, $3, 'active') RETURNING id", [orgId, "rohan@example.test", "Rohan"]);
    const { rows: [quote] } = await c.query("INSERT INTO price_quotes (variant_id, unit_price_minor, currency, valid_until) VALUES ($1, 1999, 'INR', now() + interval '15 minutes') RETURNING id", [variant.id]);
    const { rows: [cart] } = await c.query(
      "INSERT INTO carts (id, store_id, session_token_hash, currency, expires_at) VALUES ($1, $2, $3, 'INR', now() + interval '1 day') RETURNING id",
      [randomUUID(), store.id, createHash("sha256").update("reviews-cart-token").digest("hex")],
    );
    await c.query("INSERT INTO cart_items (cart_id, variant_id, quantity, unit_price_minor, currency) VALUES ($1, $2, 1, 1999, 'INR')", [cart.id, variant.id]);
    const { rows: [checkout] } = await c.query("INSERT INTO checkout_sessions (cart_id, currency, expires_at) VALUES ($1, 'INR', now() + interval '1 hour') RETURNING id", [cart.id]);
    await c.query("INSERT INTO checkout_lines (checkout_id, variant_id, quote_id, quantity, unit_price_minor, currency) VALUES ($1, $2, $3, 1, 1999, 'INR')", [checkout.id, variant.id, quote.id]);
    const { rows: [order] } = await c.query(
      "INSERT INTO merchant_orders (store_id, checkout_id, customer_id, order_number, currency, total_minor) VALUES ($1, $2, $3, 'ORD-000001', 'INR', 1999) RETURNING id",
      [store.id, checkout.id, priya.id],
    );
    await c.query("INSERT INTO merchant_order_lines (order_id, variant_id, quote_id, quantity, unit_price_minor, currency) VALUES ($1, $2, $3, 1, 1999, 'INR')", [order.id, variant.id, quote.id]);
    await c.query(
      "INSERT INTO customer_sessions (org_id, customer_id, store_id, session_token_hash, expires_at) VALUES ($1, $2, $3, $4, now() + interval '30 days')",
      [orgId, priya.id, store.id, sha256Hex(PRIYA_TOKEN)],
    );
    await c.query(
      "INSERT INTO customer_sessions (org_id, customer_id, store_id, session_token_hash, expires_at) VALUES ($1, $2, $3, $4, now() + interval '30 days')",
      [orgId, rohan.id, store.id, sha256Hex(ROHAN_TOKEN)],
    );
  });
  storefront = createStorefrontServer(ctx.app);
  port = await storefront.listen(0);
});

test.after(async () => {
  if (storefront) await storefront.close();
  if (ctx) await teardownTestDb(ctx);
});

test("reviews: the PDP shows no reviews yet, and a buyer sees the form", { skip: !hasDb && skipReason }, async () => {
  const anon = await request({ path: "/products/alpha" });
  assert.equal(anon.status, 200);
  assert.match(anon.body, /No reviews yet\./);
  assert.match(anon.body, /Sign in to write a review/);
  assert.doesNotMatch(anon.body, /Write a review/);
  const buyer = await asPriya({ path: "/products/alpha" });
  assert.match(buyer.body, /Write a review/);
  const nonBuyer = await asRohan({ path: "/products/alpha" });
  assert.match(nonBuyer.body, /Only customers who bought this product can review it\./);
  assert.doesNotMatch(nonBuyer.body, /Write a review/);
});

test("reviews: a buyer submits — pending, invisible until approved", { skip: !hasDb && skipReason }, async () => {
  const submit = await asPriya({ method: "POST", path: "/products/alpha/reviews", body: { rating: "5", title: "Great tent", body: "Loved it." } });
  assert.equal(submit.status, 303);
  assert.equal(submit.location, "/products/alpha?review=submitted");
  const thanks = await asPriya({ path: "/products/alpha?review=submitted" });
  assert.match(thanks.body, /awaiting moderation/);
  const pdp = await asPriya({ path: "/products/alpha" });
  assert.match(pdp.body, /No reviews yet\./);
  assert.doesNotMatch(pdp.body, /Great tent/);
  const { rows: [row] } = await asOrg(ctx.app, orgId, async (c) => {
    const r = await c.query("SELECT status FROM reviews WHERE title = 'Great tent'");
    return r;
  });
  assert.equal(row.status, "pending");
});

test("reviews: the same purchase cannot be reviewed twice, and a bad rating is refused", { skip: !hasDb && skipReason }, async () => {
  const again = await asPriya({ method: "POST", path: "/products/alpha/reviews", body: { rating: "4", title: "Again", body: "Second try." } });
  assert.equal(again.status, 200);
  assert.match(again.body, /already reviewed this purchase/);
  const bad = await asPriya({ method: "POST", path: "/products/alpha/reviews", body: { rating: "6", title: "Bad", body: "Too many stars." } });
  assert.equal(bad.status, 200);
  assert.match(bad.body, /could not be saved/);
  const { rows } = await asOrg(ctx.app, orgId, async (c) => {
    const r = await c.query("SELECT id FROM reviews");
    return r;
  });
  assert.equal(rows.length, 1);
});

test("reviews: a non-buyer and an anonymous visitor cannot submit", { skip: !hasDb && skipReason }, async () => {
  const rohan = await asRohan({ method: "POST", path: "/products/alpha/reviews", body: { rating: "5", title: "Never bought", body: "Fake." } });
  assert.equal(rohan.status, 200);
  assert.match(rohan.body, /Only customers who bought this product can review it\./);
  const anon = await request({ method: "POST", path: "/products/alpha/reviews", body: { rating: "5", title: "Anon", body: "Fake." } });
  assert.equal(anon.status, 200);
  assert.match(anon.body, /Sign in to write a review/);
  const { rows } = await asOrg(ctx.app, orgId, async (c) => {
    const r = await c.query("SELECT id FROM reviews");
    return r;
  });
  assert.equal(rows.length, 1);
});

test("reviews: once approved, the PDP shows the review and the average", { skip: !hasDb && skipReason }, async () => {
  await asOrg(ctx.app, orgId, async (c) => {
    await c.query("UPDATE reviews SET status = 'approved' WHERE title = 'Great tent'");
  });
  const pdp = await request({ path: "/products/alpha" });
  assert.equal(pdp.status, 200);
  assert.match(pdp.body, /Reviews \(1\) — average 5\.0 out of 5/);
  assert.match(pdp.body, /★★★★★/);
  assert.match(pdp.body, /Great tent/);
  assert.match(pdp.body, /Loved it\./);
  assert.match(pdp.body, /Priya/);
});
