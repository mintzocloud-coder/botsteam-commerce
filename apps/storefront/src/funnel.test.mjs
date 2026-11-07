import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { randomUUID } from "node:crypto";
import { createStorefrontServer } from "./server.mjs";
import { setupTestDb, teardownTestDb, asOrg, hasDb, skipReason } from "../../../packages/commerce-core/src/db-setup.mjs";
import { getFunnel, reconcileFunnel } from "../../../packages/commerce-core/src/funnel.mjs";
import { recordAnalyticsEvent } from "../../../packages/commerce-core/src/analytics.mjs";
import { createPaymentSession, confirmPaidOrder } from "../../../packages/commerce-core/src/order-capture.mjs";
import { createTestProvider } from "../../../packages/psp/src/test-provider.mjs";

// Real-Postgres + real-HTTP tests for P5-03 funnel instrumentation.
// The funnel is recorded by the real guest flow (cart add ->
// checkout -> place -> pay), never by hand-written facts: the test
// drives the storefront over HTTP, then reads the facts, the funnel
// and the reconciliation straight from the database. Test files run
// serially (--test-concurrency=1) because every file resets the
// same disposable database.

let ctx;
let storefront;
let port;
const HOST = "funnel.example.test";
let orgId;
let storeId;
let widget;
const provider = createTestProvider({ webhookSecret: "funnel-test-secret" });

test.before(async () => {
  if (!hasDb) return;
  ctx = await setupTestDb();
  orgId = randomUUID();
  await asOrg(ctx.app, orgId, async (c) => {
    await c.query("INSERT INTO organizations (id, slug, name) VALUES ($1, $2, $3)", [orgId, "funnel", "Funnel Org"]);
    const { rows: [brand] } = await c.query("INSERT INTO brands (org_id, slug, name) VALUES ($1, $2, $3) RETURNING id", [
      orgId,
      "funnel-brand",
      "Funnel Brand",
    ]);
    const { rows: [store] } = await c.query(
      "INSERT INTO stores (org_id, brand_id, slug, name, default_currency) VALUES ($1, $2, $3, $4, 'INR') RETURNING id",
      [orgId, brand.id, "funnel-store", "Funnel Store"],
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

function window() {
  return { from: new Date(Date.now() - 3600e3).toISOString(), to: new Date(Date.now() + 3600e3).toISOString() };
}

test("p5-03: the real guest flow records the funnel — cart, checkout, place, pay", { skip: !hasDb && skipReason }, async () => {
  await request({ method: "POST", path: "/cart/add", body: { variant_id: widget, quantity: "1" } });
  const initiated = await request({ method: "POST", path: "/cart/checkout", body: {} });
  assert.equal(initiated.status, 303);
  const placed = await request({ method: "POST", path: `${initiated.location}/place`, body: DETAILS });
  assert.equal(placed.status, 303);
  const orderId = placed.location.split("/").pop();
  // Pay it through the test provider (the same path the PSP
  // webhook takes): confirmPaidOrder records order_paid.
  await asOrg(ctx.app, orgId, async (c) => {
    const session = await createPaymentSession(c, orgId, provider, { orderId, buyer: { email: "asha@example.in" } });
    await provider.simulateCustomerPayment(c, { providerIntentId: session.providerIntentId, outcome: "authorized" });
    await provider.capturePayment(c, { providerIntentId: session.providerIntentId });
    await confirmPaidOrder(c, orgId, { providerIntentId: session.providerIntentId });
  });
  const facts = await asOrg(ctx.app, orgId, async (c) => {
    const { rows } = await c.query("SELECT event_type, source_event_id, payload FROM analytics_facts ORDER BY received_at");
    return rows;
  });
  const types = facts.map((f) => f.event_type);
  assert.deepEqual(types, ["cart_created", "cart_item_added", "checkout_started", "order_placed", "order_paid"]);
  const byType = Object.fromEntries(facts.map((f) => [f.event_type, f]));
  assert.equal(byType.cart_item_added.payload.cartId, byType.cart_created.payload.cartId);
  assert.equal(byType.order_placed.payload.orderId, orderId);
  assert.equal(byType.order_paid.payload.orderId, orderId);
  const funnel = await asOrg(ctx.app, orgId, async (c) => getFunnel(c, orgId, window()));
  const step = Object.fromEntries(funnel.steps.map((s) => [s.key, s]));
  assert.equal(step.product_view.status, "unknown");
  assert.equal(step.product_view.count, null, "consent-gated views are unknown, never zero");
  assert.match(step.product_view.note, /consent-gated/);
  assert.equal(step.cart_add.count, 1);
  assert.equal(step.checkout.count, 1);
  assert.equal(step.placed.count, 1);
  assert.equal(step.paid.count, 1);
  assert.equal(step.checkout.conversionFromPrevious, 1);
  assert.equal(step.paid.conversionFromPrevious, 1);
  const recon = await asOrg(ctx.app, orgId, async (c) => reconcileFunnel(c, orgId, window()));
  assert.equal(recon.mismatches, 0, "events reconcile with the source records");
  assert.deepEqual(recon.checks.map((c) => c.status), ["match", "match", "match", "match"]);
});

test("p5-03: reconciliation catches a missing event and names the record", { skip: !hasDb && skipReason }, async () => {
  // The previous test left a full funnel; delete one fact and the
  // reconciliation must flag exactly that step, with the id.
  const missing = await asOrg(ctx.app, orgId, async (c) => {
    const { rows: [deleted] } = await c.query(
      "DELETE FROM analytics_facts WHERE event_type = 'cart_item_added' RETURNING source_event_id",
    );
    return deleted.source_event_id;
  });
  const itemId = missing.replace("cart_item:", "");
  const recon = await asOrg(ctx.app, orgId, async (c) => reconcileFunnel(c, orgId, window()));
  assert.equal(recon.mismatches, 1);
  const cartCheck = recon.checks.find((c) => c.key === "cart_add");
  assert.equal(cartCheck.status, "mismatch");
  assert.equal(cartCheck.events, 0);
  assert.equal(cartCheck.records, 1);
  assert.deepEqual(cartCheck.missingEventIds, [itemId]);
});

test("p5-03: product_view stays consent-gated — recording it is refused", { skip: !hasDb && skipReason }, async () => {
  await assert.rejects(
    asOrg(ctx.app, orgId, async (c) => {
      await recordAnalyticsEvent(c, orgId, { type: "product_view", sourceEventId: "pv-1", occurredAt: new Date().toISOString() });
    }),
    (err) => err.code === "analytics_event_not_implemented",
  );
});
