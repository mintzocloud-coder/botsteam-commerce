import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { randomUUID, createHash } from "node:crypto";
import { createStorefrontServer } from "./server.mjs";
import { setupTestDb, teardownTestDb, asOrg, hasDb, skipReason } from "../../../packages/commerce-core/src/db-setup.mjs";

// Real-Postgres + real-HTTP tests for Master Spec Phase 1 slice 3
// (PDP delivery + buy-now, cart free-shipping progress + save for
// later, header cart drawer, public order tracking). Test files run
// serially (--test-concurrency=1) because every file resets the
// same disposable database.

let ctx;
let storefront;
let port;
const HOST = "slice3.example.test";
let orgId;
let storeId;
let variantAlpha;
let variantBeta;
let orderId;
let orderNumber;
const ORDER_CART_TOKEN = "slice3-order-cart-token";

const jar = {};
function request({ method = "GET", path, body, extraCookie }) {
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

test.before(async () => {
  if (!hasDb) return;
  ctx = await setupTestDb();
  orgId = randomUUID();
  await asOrg(ctx.app, orgId, async (c) => {
    await c.query("INSERT INTO organizations (id, slug, name) VALUES ($1, $2, $3)", [orgId, "slice3-sf", "Slice 3 SF Org"]);
    const { rows: [brand] } = await c.query("INSERT INTO brands (org_id, slug, name) VALUES ($1, $2, $3) RETURNING id", [orgId, "slice3-sf-brand", "Slice 3 SF Brand"]);
    const { rows: [store] } = await c.query(
      "INSERT INTO stores (org_id, brand_id, slug, name, default_currency) VALUES ($1, $2, $3, $4, 'INR') RETURNING id",
      [orgId, brand.id, "slice3-sf-store", "Slice 3 SF Store"],
    );
    storeId = store.id;
    await c.query("INSERT INTO domains (store_id, hostname, is_primary, verified_at) VALUES ($1, $2, true, now())", [store.id, HOST]);
    const { rows: [pa] } = await c.query("INSERT INTO products (store_id, slug, name, status) VALUES ($1, $2, $3, 'active') RETURNING id", [store.id, "alpha", "Alpha"]);
    const { rows: [va] } = await c.query("INSERT INTO product_variants (product_id, sku, price_minor, currency, status) VALUES ($1, $2, 1999, 'INR', 'active') RETURNING id", [pa.id, "ALPHA-1"]);
    variantAlpha = va.id;
    const { rows: [pb] } = await c.query("INSERT INTO products (store_id, slug, name, status) VALUES ($1, $2, $3, 'active') RETURNING id", [store.id, "beta", "Beta"]);
    const { rows: [vb] } = await c.query("INSERT INTO product_variants (product_id, sku, price_minor, currency, status) VALUES ($1, $2, 2999, 'INR', 'active') RETURNING id", [pb.id, "BETA-1"]);
    variantBeta = vb.id;
    // Real shipping rules: IN is free (₹0) above ₹50.00; US costs ₹4.99 with no threshold.
    await c.query("INSERT INTO shipping_rules (org_id, store_id, country, rate_minor, free_above_minor, currency) VALUES ($1, $2, 'IN', 0, 5000, 'INR')", [orgId, store.id]);
    await c.query("INSERT INTO shipping_rules (org_id, store_id, country, rate_minor, free_above_minor, currency) VALUES ($1, $2, 'US', 499, NULL, 'INR')", [orgId, store.id]);
    // A placed order (customer priya@example.test) with a shipment + one tracking event.
    const { rows: [customer] } = await c.query("INSERT INTO customers (org_id, email, name, status) VALUES ($1, $2, $3, 'active') RETURNING id", [orgId, "priya@example.test", "Priya"]);
    const { rows: [quote] } = await c.query(
      "INSERT INTO price_quotes (id, variant_id, unit_price_minor, currency, valid_from, valid_until) VALUES ($1, $2, 1999, 'INR', now(), now() + interval '15 minutes') RETURNING id",
      [randomUUID(), variantAlpha],
    );
    const { rows: [cart] } = await c.query(
      "INSERT INTO carts (id, store_id, session_token_hash, currency, expires_at) VALUES ($1, $2, $3, 'INR', now() + interval '1 day') RETURNING id",
      [randomUUID(), store.id, createHash("sha256").update(ORDER_CART_TOKEN).digest("hex")],
    );
    await c.query("INSERT INTO cart_items (cart_id, variant_id, quantity, unit_price_minor, currency) VALUES ($1, $2, 1, 1999, 'INR')", [cart.id, variantAlpha]);
    const { rows: [checkout] } = await c.query(
      "INSERT INTO checkout_sessions (id, cart_id, currency, expires_at) VALUES ($1, $2, 'INR', now() + interval '1 hour') RETURNING id",
      [randomUUID(), cart.id],
    );
    await c.query(
      "INSERT INTO checkout_lines (id, checkout_id, variant_id, quote_id, quantity, unit_price_minor, currency) VALUES ($1, $2, $3, $4, 1, 1999, 'INR')",
      [randomUUID(), checkout.id, variantAlpha, quote.id],
    );
    orderNumber = `ORD-${String(Math.floor(Math.random() * 900000) + 100000)}`;
    const { rows: [order] } = await c.query(
      "INSERT INTO merchant_orders (id, store_id, checkout_id, customer_id, order_number, currency, total_minor) VALUES ($1, $2, $3, $4, $5, 'INR', 1999) RETURNING id",
      [randomUUID(), store.id, checkout.id, customer.id, orderNumber],
    );
    orderId = order.id;
    await c.query(
      "INSERT INTO merchant_order_lines (order_id, variant_id, quote_id, quantity, unit_price_minor, currency) VALUES ($1, $2, $3, 1, 1999, 'INR')",
      [order.id, variantAlpha, quote.id],
    );
    // Fulfillments hang off a supplier purchase (supplier -> purchase
    // -> fulfillment -> tracking events); the machine starts 'pending'.
    const { rows: [supplier] } = await c.query(
      "INSERT INTO suppliers (org_id, name, adapter) VALUES ($1, 'Test Supplier', 'custom_url') RETURNING id",
      [orgId],
    );
    const { rows: [purchase] } = await c.query(
      "INSERT INTO supplier_purchases (order_id, supplier_id, cost_minor, currency) VALUES ($1, $2, 1200, 'INR') RETURNING id",
      [order.id, supplier.id],
    );
    const { rows: [fulfillment] } = await c.query(
      "INSERT INTO fulfillments (order_id, supplier_purchase_id, tracking_number, carrier) VALUES ($1, $2, 'TRACK-123', 'Delhivery') RETURNING id",
      [order.id, purchase.id],
    );
    await c.query("UPDATE fulfillments SET status = 'packed' WHERE id = $1", [fulfillment.id]);
    await c.query("UPDATE fulfillments SET status = 'shipped', shipped_at = now() WHERE id = $1", [fulfillment.id]);
    await c.query(
      "INSERT INTO tracking_events (fulfillment_id, event_type, location, occurred_at) VALUES ($1, 'shipped', 'Surat', now() - interval '1 hour')",
      [fulfillment.id],
    );
  });
  storefront = createStorefrontServer(ctx.app);
  port = await storefront.listen(0);
});

test.after(async () => {
  if (storefront) await storefront.close();
  if (ctx) await teardownTestDb(ctx);
});

test("slice3: PDP shows real delivery options from shipping rules, plus buy-now and wishlist buttons", { skip: !hasDb && skipReason }, async () => {
  const pdp = await request({ path: "/products/alpha" });
  assert.equal(pdp.status, 200);
  assert.ok(pdp.body.includes("Ships to IN: ₹0.00 — free above ₹50.00"), "IN rule with threshold");
  assert.ok(pdp.body.includes("Ships to US: ₹4.99"), "US rule without threshold");
  assert.ok(!pdp.body.includes("Delivery in 2-3 days"), "no invented delivery window");
  assert.ok(pdp.body.includes('action="/cart/buy-now"'), "buy-now form");
  assert.ok(pdp.body.includes('action="/wishlist/add"'), "wishlist form");
});

test("slice3: buy-now adds to cart and jumps straight to checkout", { skip: !hasDb && skipReason }, async () => {
  const bought = await request({ method: "POST", path: "/cart/buy-now", body: { variant_id: variantAlpha, quantity: "1" } });
  assert.equal(bought.status, 303);
  assert.match(bought.location, /^\/checkout\/[0-9a-f-]+$/);
  const checkout = await request({ path: bought.location });
  assert.equal(checkout.status, 200);
  assert.ok(checkout.body.includes("Alpha"), "checkout shows the bought line");
});

test("slice3: cart shows free-shipping progress from the real threshold, then the free state", { skip: !hasDb && skipReason }, async () => {
  // The buy-now test left 1 alpha (₹19.99) in the cart: ₹30.01 short of ₹50.00.
  const cart = await request({ path: "/cart" });
  assert.equal(cart.status, 200);
  assert.ok(cart.body.includes("Add ₹30.01 more for free shipping to IN"), "remaining amount is real math");
  assert.ok(cart.body.includes("free above ₹50.00"), "threshold shown");

  // Add 2 more alphas (total ₹59.97) — past the threshold.
  await request({ method: "POST", path: "/cart/add", body: { variant_id: variantAlpha, quantity: "2" } });
  const over = await request({ path: "/cart" });
  assert.ok(over.body.includes("You have free shipping to IN."), "free state once past the threshold");
  assert.ok(!over.body.includes("Add ₹"), "no remaining amount once free");
});

test("slice3: save-for-later moves the line to the wishlist; the header drawer shows the cart", { skip: !hasDb && skipReason }, async () => {
  const home = await request({ path: "/" });
  assert.ok(home.body.includes("Cart (1)"), "header count is the line count");
  assert.ok(home.body.includes("Alpha"), "drawer lists the line");
  assert.ok(home.body.includes("₹59.97"), "drawer subtotal is real");

  const cart = await request({ path: "/cart" });
  const lineId = /\/cart\/items\/([0-9a-f-]+)\/save-for-later/.exec(cart.body)?.[1];
  assert.ok(lineId, "save-for-later button present");
  const saved = await request({ method: "POST", path: `/cart/items/${lineId}/save-for-later`, body: {} });
  assert.equal(saved.status, 303);

  const empty = await request({ path: "/cart" });
  assert.ok(empty.body.includes("Your cart is empty"), "line left the cart");
  const wish = await request({ path: "/account/wishlist" });
  assert.ok(wish.body.includes("Alpha"), "line landed on the wishlist");
});

test("slice3: /track-order shows the timeline on a match and the same not-found for a wrong email or number", { skip: !hasDb && skipReason }, async () => {
  const form = await request({ path: "/track-order" });
  assert.equal(form.status, 200);
  assert.ok(form.body.includes("Track your order"), "lookup form renders");

  const hit = await request({ method: "POST", path: "/track-order", body: { order_number: orderNumber, email: "priya@example.test" } });
  assert.equal(hit.status, 200);
  assert.ok(hit.body.includes(orderNumber), "order number shown");
  assert.ok(hit.body.includes("TRACK-123"), "tracking number shown");
  assert.ok(hit.body.includes("Delhivery"), "carrier shown");
  assert.ok(hit.body.includes("shipped"), "tracking event shown");
  assert.ok(!hit.body.includes("Delivery in"), "no invented ETA");

  const wrongEmail = await request({ method: "POST", path: "/track-order", body: { order_number: orderNumber, email: "someone-else@example.test" } });
  assert.ok(wrongEmail.body.includes("No order matches that number and email."), "wrong email: same message");
  assert.ok(!wrongEmail.body.includes("TRACK-123"), "wrong email leaks nothing");

  const wrongNumber = await request({ method: "POST", path: "/track-order", body: { order_number: "ORD-000000", email: "priya@example.test" } });
  assert.ok(wrongNumber.body.includes("No order matches that number and email."), "wrong number: same message");
});

test("slice3: /order-status is cart-token gated — the placing cart sees it, anyone else gets a 404", { skip: !hasDb && skipReason }, async () => {
  const gated = await request({ path: `/order-status/${orderId}`, extraCookie: `cart_token=${ORDER_CART_TOKEN}` });
  assert.equal(gated.status, 200);
  assert.ok(gated.body.includes(orderNumber), "placing cart sees the timeline");
  assert.ok(gated.body.includes("TRACK-123"), "tracking number shown to the placer");

  const stranger = await request({ path: `/order-status/${orderId}` });
  assert.equal(stranger.status, 404, "no cart token: 404, not a leak");
});
