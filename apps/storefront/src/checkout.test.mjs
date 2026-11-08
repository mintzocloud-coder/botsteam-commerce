import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { randomUUID, createHash } from "node:crypto";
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

test("wave-0063: loyalty redemption at placement — points + gift card + store credit reduce the due, and re-placing spends nothing twice", { skip: !hasDb && skipReason }, async () => {
  jar = {};
  // The buyer already exists (placeOrder upserts by org+email, so
  // this is the same customer the placement will use), with an
  // active loyalty program, 999 earned points, a ₹10 gift card
  // and ₹5 of store credit. The paid order below earns the points
  // honestly: 5 x ₹19.99 = ₹99.95 at 100 points per ₹10.
  const { code: giftCardCode, customerId } = await asOrg(ctx.app, orgId, async (c) => {
    const { rows: [customer] } = await c.query(
      "INSERT INTO customers (org_id, email, name) VALUES ($1, $2, $3) ON CONFLICT (org_id, email) DO UPDATE SET name = EXCLUDED.name RETURNING id",
      [orgId, DETAILS.email, DETAILS.name],
    );
    const { createLoyaltyProgram, activateLoyaltyProgram, purchaseGiftCard, grantStoreCredit, earnPointsForOrder } =
      await import("../../../packages/commerce-core/src/cx-loyalty.mjs");
    await createLoyaltyProgram(c, orgId, { storeId, pointsPer1000Minor: 100, pointsValueMinor: 1 });
    await activateLoyaltyProgram(c, orgId, storeId);
    const { code } = await purchaseGiftCard(c, orgId, storeId, { amountMinor: 1000, currency: "INR" });
    await grantStoreCredit(c, orgId, storeId, customer.id, 500, "manual", "wave-0063-test");
    const { rows: [cart] } = await c.query(
      "INSERT INTO carts (store_id, session_token_hash, currency, expires_at) VALUES ($1, $2, 'INR', now() + interval '1 day') RETURNING id",
      [storeId, createHash("sha256").update(`wave-0063-earn-cart-${randomUUID()}`).digest("hex")],
    );
    const { rows: [checkout] } = await c.query(
      "INSERT INTO checkout_sessions (cart_id, currency, expires_at) VALUES ($1, 'INR', now() + interval '1 hour') RETURNING id",
      [cart.id],
    );
    const { rows: [cpq] } = await c.query(
      `INSERT INTO checkout_price_quotes (org_id, checkout_id, store_id, currency, country, subtotal_minor, freight_minor, tax_minor, discount_minor, total_minor, expires_at, hash)
       VALUES ($1, $2, $3, 'INR', 'IN', 9995, 0, 0, 0, 9995, now() + interval '1 hour', $4) RETURNING id`,
      [orgId, checkout.id, storeId, createHash("sha256").update(`wave-0063-earn-cpq-${randomUUID()}`).digest("hex")],
    );
    const { rows: [seq] } = await c.query("SELECT nextval('order_number_seq') AS n");
    const { rows: [order] } = await c.query(
      `INSERT INTO merchant_orders (store_id, checkout_id, order_number, status, currency, freight_minor, tax_minor, discount_minor, price_quote_id, customer_id)
       VALUES ($1, $2, $3, 'placed', 'INR', 0, 0, 0, $4, $5) RETURNING id`,
      [storeId, checkout.id, `ORD-EARN-${seq.n}`, cpq.id, customer.id],
    );
    const { rows: [quote] } = await c.query(
      "INSERT INTO price_quotes (variant_id, unit_price_minor, currency, valid_from, valid_until) VALUES ($1, 1999, 'INR', now(), now() + interval '1 day') RETURNING id",
      [widget],
    );
    await c.query(
      "INSERT INTO merchant_order_lines (order_id, variant_id, quote_id, quantity, unit_price_minor, currency) VALUES ($1, $2, $3, 5, 1999, 'INR')",
      [order.id, widget, quote.id],
    );
    await c.query("UPDATE merchant_orders SET status = 'paid' WHERE id = $1", [order.id]);
    const earned = await earnPointsForOrder(c, orgId, storeId, order.id);
    assert.equal(earned.pointsEarned, 999);
    return { code, customerId: customer.id };
  });

  const checkoutPath = await startCheckout();
  const placed = await request({
    method: "POST",
    path: `${checkoutPath}/place`,
    body: { ...DETAILS, gift_card_code: giftCardCode, store_credit_minor: "500", loyalty_points: "400" },
  });
  assert.equal(placed.status, 303, placed.text.slice(0, 500));
  const orderId = placed.location.split("/")[2];
  const db = await asOrg(ctx.app, orgId, async (c) => {
    const { rows: [order] } = await c.query(
      "SELECT total_minor, discount_minor FROM merchant_orders WHERE id = $1",
      [orderId],
    );
    const { lookupGiftCardByCode, getStoreCreditBalance, getLoyaltyAccount } =
      await import("../../../packages/commerce-core/src/cx-loyalty.mjs");
    return {
      order,
      card: await lookupGiftCardByCode(c, orgId, giftCardCode),
      credit: await getStoreCreditBalance(c, orgId, storeId, customerId),
      points: (await getLoyaltyAccount(c, orgId, storeId, customerId)).pointsBalance,
    };
  });
  // Gross 2948 (1999 + 499 freight + 450 GST) - 400 points
  // - 1000 gift card - 500 store credit = 1048 due via test PSP.
  assert.equal(db.order.total_minor, 1048);
  assert.equal(db.order.discount_minor, 1900);
  assert.equal(db.card.status, "redeemed");
  assert.equal(db.card.balanceMinor, 0);
  assert.equal(db.credit, 0);
  assert.equal(db.points, 599, "999 earned - 400 redeemed");
  // Re-placing the same checkout returns the same order and spends
  // nothing twice — the card stays redeemed, the credit stays 0,
  // the points stay 599, and the totals do not move.
  const repl = await request({
    method: "POST",
    path: `${checkoutPath}/place`,
    body: { ...DETAILS, gift_card_code: giftCardCode, store_credit_minor: "500", loyalty_points: "400" },
  });
  assert.equal(repl.status, 303);
  assert.equal(repl.location, placed.location);
  const db2 = await asOrg(ctx.app, orgId, async (c) => {
    const { rows: [order] } = await c.query(
      "SELECT total_minor, discount_minor FROM merchant_orders WHERE id = $1",
      [orderId],
    );
    const { lookupGiftCardByCode, getStoreCreditBalance, getLoyaltyAccount } =
      await import("../../../packages/commerce-core/src/cx-loyalty.mjs");
    return {
      order,
      card: await lookupGiftCardByCode(c, orgId, giftCardCode),
      credit: await getStoreCreditBalance(c, orgId, storeId, customerId),
      points: (await getLoyaltyAccount(c, orgId, storeId, customerId)).pointsBalance,
    };
  });
  assert.equal(db2.order.total_minor, 1048);
  assert.equal(db2.order.discount_minor, 1900);
  assert.equal(db2.card.balanceMinor, 0);
  assert.equal(db2.credit, 0);
  assert.equal(db2.points, 599);
});
