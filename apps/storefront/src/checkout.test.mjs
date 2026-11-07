import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { randomUUID } from "node:crypto";
import { createStorefrontServer } from "./server.mjs";
import { setupTestDb, teardownTestDb, asOrg, hasDb, skipReason } from "../../../packages/commerce-core/src/db-setup.mjs";

// Real-Postgres + real-HTTP tests for P2-06. Test files run serially
// (root test script: --test-concurrency=1) because every file resets
// the same disposable database.

let ctx;
let storefront;
let port;
const HOST = "checkout.example.test";
let orgId;
let storeId;
let widget;

test.before(async () => {
  if (!hasDb) return;
  ctx = await setupTestDb();
  orgId = randomUUID();
  await asOrg(ctx.app, orgId, async (c) => {
    await c.query("INSERT INTO organizations (id, slug, name) VALUES ($1, $2, $3)", [orgId, "checkout", "Checkout Org"]);
    const { rows: [brand] } = await c.query("INSERT INTO brands (org_id, slug, name) VALUES ($1, $2, $3) RETURNING id", [
      orgId,
      "checkout-brand",
      "Checkout Brand",
    ]);
    const { rows: [store] } = await c.query(
      "INSERT INTO stores (org_id, brand_id, slug, name, default_currency) VALUES ($1, $2, $3, $4, 'INR') RETURNING id",
      [orgId, brand.id, "checkout-store", "Checkout Store"],
    );
    storeId = store.id;
    await c.query("INSERT INTO domains (store_id, hostname, is_primary, verified_at) VALUES ($1, $2, true, now())", [
      store.id,
      HOST,
    ]);
    const { rows: [product] } = await c.query(
      "INSERT INTO products (store_id, brand_id, slug, name, status) VALUES ($1, $2, 'widget', 'Widget One', 'active') RETURNING id",
      [store.id, brand.id],
    );
    const { rows: [v] } = await c.query(
      "INSERT INTO product_variants (product_id, sku, price_minor, currency, status) VALUES ($1, $2, $3, 'INR', 'active') RETURNING id",
      [product.id, "WIDGET-1", 1999],
    );
    widget = v.id;
    // P3-02: the store ships to IN (₹4.99) and charges 18% GST there.
    // Placement prices from these rules — the live path proves the
    // pricing engine, not just the unit tests.
    await c.query(
      "INSERT INTO shipping_rules (org_id, store_id, country, rate_minor, currency) VALUES ($1, $2, 'IN', 499, 'INR')",
      [orgId, store.id],
    );
    await c.query(
      "INSERT INTO tax_rules (org_id, store_id, country, name, rate_bps, inclusive) VALUES ($1, $2, 'IN', 'GST', 1800, false)",
      [orgId, store.id],
    );
  });
  storefront = createStorefrontServer(ctx.app);
  port = await storefront.listen(0);
});

test.after(async () => {
  if (storefront) await storefront.close();
  if (ctx) await teardownTestDb(ctx);
});

let jar = {};
function request({ host = HOST, method = "GET", path, body }) {
  const headers = { host };
  if (jar[host]) headers.cookie = jar[host];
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
        const sc = res.headers["set-cookie"];
        if (sc) {
          const m = /cart_token=([^;]+)/.exec(Array.isArray(sc) ? sc[0] : sc);
          if (m) jar[host] = `cart_token=${m[1]}`;
        }
        resolve({ status: res.statusCode, location: res.headers.location, text: data });
      });
    });
    req.on("error", reject);
    if (payload) req.write(payload);
    req.end();
  });
}

const DETAILS = {
  name: "Asha Patel",
  email: "asha@example.in",
  phone: "9876543210",
  line1: "12 MG Road",
  line2: "",
  city: "Surat",
  state: "Gujarat",
  postal_code: "395001",
  country: "IN",
};

async function startCheckout() {
  await request({ method: "POST", path: "/cart/add", body: { variant_id: widget, quantity: "1" } });
  const initiated = await request({ method: "POST", path: "/cart/checkout", body: {} });
  assert.equal(initiated.status, 303);
  return initiated.location; // /checkout/:id
}

test("p2-06: the full guest flow — checkout page, place, confirmation", { skip: !hasDb && skipReason }, async () => {
  const checkoutPath = await startCheckout();
  const page = await request({ path: checkoutPath });
  assert.equal(page.status, 200);
  assert.match(page.text, /Widget One/);
  assert.match(page.text, /₹19\.99/);
  assert.match(page.text, /Full name/);
  const placed = await request({ method: "POST", path: `${checkoutPath}/place`, body: DETAILS });
  assert.equal(placed.status, 303);
  assert.match(placed.location, /^\/orders\/[0-9a-f-]{36}$/);
  const confirmation = await request({ path: placed.location });
  assert.equal(confirmation.status, 200);
  assert.match(confirmation.text, /Thank you/);
  assert.match(confirmation.text, /ORD-\d{6}/, "the order number is sequence-generated");
  assert.match(confirmation.text, /placed/);
  assert.match(confirmation.text, /₹29\.48/, "the priced order total: 1999 + 499 freight + 450 GST");
  assert.match(confirmation.text, /12 MG Road/);
  assert.match(confirmation.text, /Surat/);
  const db = await asOrg(ctx.app, orgId, async (c) => {
    const { rows: [order] } = await c.query("SELECT id, order_number, status, total_minor, freight_minor, tax_minor, discount_minor, price_quote_id, customer_id FROM merchant_orders WHERE store_id = $1", [storeId]);
    const { rows: lines } = await c.query("SELECT COUNT(*)::int AS n FROM merchant_order_lines WHERE order_id = $1", [order.id]);
    const { rows: [customer] } = await c.query("SELECT email, name FROM customers WHERE id = $1", [order.customer_id]);
    const { rows: addresses } = await c.query("SELECT COUNT(*)::int AS n FROM customer_addresses WHERE customer_id = $1", [order.customer_id]);
    const { rows: [cart] } = await c.query("SELECT status FROM carts WHERE store_id = $1", [storeId]);
    const { rows: audits } = await c.query("SELECT COUNT(*)::int AS n FROM audit_events WHERE entity_type = 'merchant_orders' AND action = 'order_placed'", []);
    const { rows: intents } = await c.query("SELECT COUNT(*)::int AS n FROM payment_intents WHERE order_id = $1", [order.id]);
    return { order, lines: lines[0].n, customer, addresses: addresses[0].n, cartStatus: cart.status, audits: audits[0].n, intents: intents[0].n };
  });
  assert.equal(db.order.status, "placed");
  assert.equal(db.order.total_minor, 2948, "the trigger-maintained priced total: 1999 + 499 + 450");
  assert.equal(db.order.freight_minor, 499, "freight from the IN shipping rule");
  assert.equal(db.order.tax_minor, 450, "18% GST on (1999 + 499)");
  assert.equal(db.order.discount_minor, 0);
  assert.ok(db.order.price_quote_id, "the order carries its price quote");
  assert.equal(db.lines, 1);
  assert.equal(db.customer.email, "asha@example.in");
  assert.equal(db.addresses, 1);
  assert.equal(db.cartStatus, "converted");
  assert.equal(db.audits, 1, "one audit row for the placement");
  assert.equal(db.intents, 0, "no fake payment intent — payment is P3");
});

test("p2-06: bad details are refused and no order is created; placing twice is idempotent", { skip: !hasDb && skipReason }, async () => {
  jar = {};
  const checkoutPath = await startCheckout();
  for (const bad of [
    { ...DETAILS, email: "not-an-email" },
    { ...DETAILS, name: "" },
    { ...DETAILS, country: "IND" },
    { ...DETAILS, line1: "" },
    // Well-formed, but the store has no shipping rule for US: the
    // market is closed and pricing refuses before any row is written.
    { ...DETAILS, country: "US" },
  ]) {
    const res = await request({ method: "POST", path: `${checkoutPath}/place`, body: bad });
    assert.equal(res.status, 400, JSON.stringify(bad));
  }
  const ordersBefore = await asOrg(ctx.app, orgId, async (c) => {
    const { rows } = await c.query("SELECT COUNT(*)::int AS n FROM merchant_orders");
    return rows[0].n;
  });
  const first = await request({ method: "POST", path: `${checkoutPath}/place`, body: DETAILS });
  assert.equal(first.status, 303);
  const second = await request({ method: "POST", path: `${checkoutPath}/place`, body: DETAILS });
  assert.equal(second.status, 303);
  assert.equal(second.location, first.location, "the second placement returns the first order");
  const ordersAfter = await asOrg(ctx.app, orgId, async (c) => {
    const { rows } = await c.query("SELECT COUNT(*)::int AS n FROM merchant_orders");
    return rows[0].n;
  });
  assert.equal(ordersAfter, ordersBefore + 1, "exactly one order for the checkout");
});

test("p2-06: unknown checkout/order are 404, and an order needs its own cart cookie", { skip: !hasDb && skipReason }, async () => {
  const missing = await request({ path: `/checkout/${randomUUID()}` });
  assert.equal(missing.status, 404);
  const missingOrder = await request({ path: `/orders/${randomUUID()}` });
  assert.equal(missingOrder.status, 404);
  // The order from the previous test exists, but without its cart cookie it is invisible.
  const orderId = await asOrg(ctx.app, orgId, async (c) => {
    const { rows } = await c.query("SELECT id FROM merchant_orders ORDER BY created_at DESC LIMIT 1");
    return rows[0].id;
  });
  const savedJar = jar;
  jar = {};
  const noCookie = await request({ path: `/orders/${orderId}` });
  assert.equal(noCookie.status, 404, "a guessed order UUID opens nothing without the cart cookie");
  jar = savedJar;
});

test("p2-06: an expired checkout shows the expired page, and re-initiation prunes it", { skip: !hasDb && skipReason }, async () => {
  jar = {};
  const checkoutPath = await startCheckout();
  const checkoutId = checkoutPath.split("/")[2];
  await asOrg(ctx.app, orgId, async (c) => {
    // Move the whole session back in time (the CHECK needs
    // expires_at > created_at, so both move together).
    await c.query(
      "UPDATE checkout_sessions SET created_at = now() - interval '2 hours', expires_at = now() - interval '1 hour' WHERE id = $1",
      [checkoutId],
    );
  });
  const expired = await request({ path: checkoutPath });
  assert.equal(expired.status, 200);
  assert.match(expired.text, /has expired/);
  const place = await request({ method: "POST", path: `${checkoutPath}/place`, body: DETAILS });
  assert.match(place.text, /has expired/);
  const restarted = await request({ method: "POST", path: "/cart/checkout", body: {} });
  assert.equal(restarted.status, 303);
  assert.notEqual(restarted.location, checkoutPath, "a fresh checkout replaces the expired one");
  const gone = await asOrg(ctx.app, orgId, async (c) => {
    const { rows } = await c.query("SELECT COUNT(*)::int AS n FROM checkout_sessions WHERE id = $1", [checkoutId]);
    return rows[0].n;
  });
  assert.equal(gone, 0, "the expired checkout was pruned");
});

test("p2-06: expired price quotes refuse the placement", { skip: !hasDb && skipReason }, async () => {
  jar = {};
  const checkoutPath = await startCheckout();
  const checkoutId = checkoutPath.split("/")[2];
  // Quotes are immutable (P1-03 trigger), so the expired state is
  // seeded directly: replace the fresh line with one whose quote
  // already expired.
  await asOrg(ctx.app, orgId, async (c) => {
    await c.query("DELETE FROM checkout_lines WHERE checkout_id = $1", [checkoutId]);
    const { rows: [quote] } = await c.query(
      "INSERT INTO price_quotes (variant_id, unit_price_minor, currency, valid_from, valid_until) VALUES ($1, 1999, 'INR', now() - interval '2 hours', now() - interval '1 minute') RETURNING id",
      [widget],
    );
    await c.query(
      "INSERT INTO checkout_lines (checkout_id, variant_id, quote_id, quantity, unit_price_minor, currency) VALUES ($1, $2, $3, 1, 1999, 'INR')",
      [checkoutId, widget, quote.id],
    );
  });
  const res = await request({ method: "POST", path: `${checkoutPath}/place`, body: DETAILS });
  assert.equal(res.status, 400);
  assert.match(res.text, /prices.*expired/);
});
