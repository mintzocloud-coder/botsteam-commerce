import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { randomUUID } from "node:crypto";
import { createStorefrontServer } from "./server.mjs";
import { setupTestDb, teardownTestDb, asOrg, hasDb, skipReason } from "../../../packages/commerce-core/src/db-setup.mjs";

// Real-Postgres + real-HTTP tests for P2-07. Test files run serially
// (root test script: --test-concurrency=1) because every file resets
// the same disposable database.

let ctx;
let storefront;
let port;
const HOST = "account.example.test";
let orgId;
let storeId;
let widget;

test.before(async () => {
  if (!hasDb) return;
  ctx = await setupTestDb();
  orgId = randomUUID();
  await asOrg(ctx.app, orgId, async (c) => {
    await c.query("INSERT INTO organizations (id, slug, name) VALUES ($1, $2, $3)", [orgId, "account", "Account Org"]);
    const { rows: [brand] } = await c.query("INSERT INTO brands (org_id, slug, name) VALUES ($1, $2, $3) RETURNING id", [
      orgId,
      "account-brand",
      "Account Brand",
    ]);
    const { rows: [store] } = await c.query(
      "INSERT INTO stores (org_id, brand_id, slug, name, default_currency) VALUES ($1, $2, $3, $4, 'INR') RETURNING id",
      [orgId, brand.id, "account-store", "Account Store"],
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
    // P3-02: the store ships to IN at a 0 rate so placements can price.
    // (Pricing math is covered by the pricing tests; these are account tests.)
    await c.query(
      "INSERT INTO shipping_rules (org_id, store_id, country, rate_minor, currency) VALUES ($1, $2, 'IN', 0, 'INR')",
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

const jar = {};
function request({ host = HOST, method = "GET", path, body }) {
  const cookies = Object.entries(jar[host] ?? {})
    .map(([k, v]) => `${k}=${v}`)
    .join("; ");
  const headers = { host };
  if (cookies) headers.cookie = cookies;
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
        for (const cookie of Array.isArray(sc) ? sc : sc ? [sc] : []) {
          const m = /^(cart_token|customer_token)=([^;]*)/.exec(cookie);
          if (m) {
            jar[host] ??= {};
            if (m[2]) jar[host][m[1]] = m[2];
            else delete jar[host][m[1]];
          }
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

async function placeAnOrder() {
  await request({ method: "POST", path: "/cart/add", body: { variant_id: widget, quantity: "1" } });
  const initiated = await request({ method: "POST", path: "/cart/checkout", body: {} });
  const placed = await request({ method: "POST", path: `${initiated.location}/place`, body: DETAILS });
  assert.equal(placed.status, 303);
  return placed.location.split("/")[2]; // order id
}

test("p2-07: placing an order issues the account session; the account shows it", { skip: !hasDb && skipReason }, async () => {
  const noSession = await request({ path: "/account" });
  assert.equal(noSession.status, 200);
  assert.match(noSession.text, /place an order/);
  assert.doesNotMatch(noSession.text, /Asha Patel/);
  const orderId = await placeAnOrder();
  assert.ok(jar[HOST]?.customer_token, "placing the order sets the customer cookie");
  const account = await request({ path: "/account" });
  assert.equal(account.status, 200);
  assert.match(account.text, /Asha Patel/);
  assert.match(account.text, /asha@example\.in/);
  assert.match(account.text, /12 MG Road/);
  assert.match(account.text, /ORD-/);
  const orderPage = await request({ path: `/account/orders/${orderId}` });
  assert.equal(orderPage.status, 200);
  assert.match(orderPage.text, /Widget One/);
  assert.match(orderPage.text, /₹19\.99/);
  assert.match(orderPage.text, /Not shipped yet/);
});

test("p2-07: tracking shows the fulfillment timeline when the order ships", { skip: !hasDb && skipReason }, async () => {
  const orderId = await asOrg(ctx.app, orgId, async (c) => {
    const { rows } = await c.query("SELECT id FROM merchant_orders ORDER BY created_at DESC LIMIT 1");
    return rows[0].id;
  });
  await asOrg(ctx.app, orgId, async (c) => {
    const { rows: [supplier] } = await c.query(
      "INSERT INTO suppliers (org_id, name, adapter) VALUES ($1, 'Test Supplier', 'custom_url') RETURNING id",
      [orgId],
    );
    const { rows: [purchase] } = await c.query(
      "INSERT INTO supplier_purchases (order_id, supplier_id, cost_minor, currency) VALUES ($1, $2, 1200, 'INR') RETURNING id",
      [orderId, supplier.id],
    );
    const { rows: [fulfillment] } = await c.query(
      "INSERT INTO fulfillments (order_id, supplier_purchase_id, tracking_number, carrier) VALUES ($1, $2, 'TRK123', 'Delhivery') RETURNING id",
      [orderId, purchase.id],
    );
    // The machine starts at 'pending': walk it to 'shipped'.
    await c.query("UPDATE fulfillments SET status = 'packed' WHERE id = $1", [fulfillment.id]);
    await c.query("UPDATE fulfillments SET status = 'shipped' WHERE id = $1", [fulfillment.id]);
    await c.query(
      "INSERT INTO tracking_events (fulfillment_id, event_type, location, occurred_at) VALUES ($1, 'picked_up', 'Surat', now() - interval '2 hours'), ($1, 'in_transit', 'Mumbai', now() - interval '1 hour')",
      [fulfillment.id],
    );
  });
  const page = await request({ path: `/account/orders/${orderId}` });
  assert.match(page.text, /shipped/);
  assert.match(page.text, /Delhivery/);
  assert.match(page.text, /TRK123/);
  assert.ok(page.text.indexOf("picked_up") < page.text.indexOf("in_transit"), "events in time order");
});

test("p2-07: a return can be requested once, and a second request is refused", { skip: !hasDb && skipReason }, async () => {
  const orderId = await asOrg(ctx.app, orgId, async (c) => {
    const { rows } = await c.query("SELECT id FROM merchant_orders ORDER BY created_at DESC LIMIT 1");
    return rows[0].id;
  });
  const first = await request({ method: "POST", path: `/account/orders/${orderId}/returns`, body: { reason: "Wrong size" } });
  assert.equal(first.status, 303);
  const page = await request({ path: `/account/orders/${orderId}` });
  assert.match(page.text, /requested/);
  assert.match(page.text, /Wrong size/);
  assert.match(page.text, /already open/);
  const second = await request({ method: "POST", path: `/account/orders/${orderId}/returns`, body: { reason: "Changed my mind" } });
  assert.equal(second.status, 400);
  const row = await asOrg(ctx.app, orgId, async (c) => {
    const { rows } = await c.query("SELECT COUNT(*)::int AS n FROM return_requests WHERE order_id = $1", [orderId]);
    return rows[0].n;
  });
  assert.equal(row, 1, "exactly one return request");
});

test("p2-07: addresses can be added and the default moved; sign-out ends the session", { skip: !hasDb && skipReason }, async () => {
  const added = await request({
    method: "POST",
    path: "/account/addresses",
    body: { label: "Office", line1: "45 Ring Road", line2: "", city: "Surat", state: "Gujarat", postal_code: "395002", country: "IN" },
  });
  assert.equal(added.status, 303);
  const account = await request({ path: "/account" });
  assert.match(account.text, /45 Ring Road/);
  const addressId = await asOrg(ctx.app, orgId, async (c) => {
    const { rows } = await c.query("SELECT id FROM customer_addresses WHERE line1 = '45 Ring Road'");
    return rows[0].id;
  });
  const made = await request({ method: "POST", path: `/account/addresses/${addressId}/default`, body: {} });
  assert.equal(made.status, 303);
  const db = await asOrg(ctx.app, orgId, async (c) => {
    const { rows } = await c.query("SELECT line1, is_default FROM customer_addresses ORDER BY created_at ASC");
    return rows;
  });
  assert.equal(db.find((r) => r.line1 === "45 Ring Road").is_default, true);
  assert.equal(db.find((r) => r.line1 === "12 MG Road").is_default, false, "the old default is unset");
  const signedOut = await request({ method: "POST", path: "/account/sign-out", body: {} });
  assert.equal(signedOut.status, 303);
  assert.equal(jar[HOST]?.customer_token, undefined, "the cookie is cleared");
  const after = await request({ path: "/account" });
  assert.match(after.text, /place an order/);
  assert.doesNotMatch(after.text, /Asha Patel/);
});

test("p2-07: another customer's order is invisible", { skip: !hasDb && skipReason }, async () => {
  // A second customer + order, created directly — the first
  // customer's session must not open it.
  const otherOrder = await asOrg(ctx.app, orgId, async (c) => {
    const { rows: [customer] } = await c.query(
      "INSERT INTO customers (org_id, email, name) VALUES ($1, 'other@example.in', 'Other Person') RETURNING id",
      [orgId],
    );
    const { rows: [order] } = await c.query(
      "INSERT INTO merchant_orders (store_id, checkout_id, order_number, status, currency, customer_id) VALUES ($1, (SELECT id FROM checkout_sessions LIMIT 1), 'ORD-999999', 'placed', 'INR', $2) RETURNING id",
      [storeId, customer.id],
    );
    return order.id;
  });
  // Re-sign in as Asha: place another order to get a fresh session.
  jar[HOST] = {};
  await placeAnOrder();
  const res = await request({ path: `/account/orders/${otherOrder}` });
  assert.equal(res.status, 404);
});
