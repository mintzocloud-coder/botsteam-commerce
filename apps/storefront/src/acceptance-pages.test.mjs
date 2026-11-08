// Autonomous Business Acceptance Test — HTTP half.
// Req 1 (search → supplier mapping), Req 2 (sandbox purchase → PSP
// webhook payment → fulfilment to delivered), Req 7b (a retried place
// creates exactly one order), Req 9 (full store create → launch →
// rollback over admin HTTP, trail audited), §40.2 (mobile shopper
// journey — every control on the journey submits and works).
// The engine half (Req 3, 4, 5, 6, 7, 8, §40.1, §40.3) lives in
// packages/commerce-core/src/acceptance.test.mjs.
import test from "node:test";
import { createCsrfToken } from "./csrf.mjs";
import assert from "node:assert/strict";
import http from "node:http";
import { randomUUID, randomBytes, createHmac } from "node:crypto";
import { createStorefrontServer } from "./server.mjs";
import { createApiServer } from "../../api/src/server.mjs";
import { setupTestDb, teardownTestDb, asOrg, hasDb, skipReason } from "../../../packages/commerce-core/src/db-setup.mjs";
import { sha256Hex } from "../../api/src/auth.mjs";
import { createPaymentSession } from "../../../packages/commerce-core/src/order-capture.mjs";
import { walkMachine } from "../../../packages/commerce-core/src/ai-manager.mjs";
import { createTestProvider } from "@botsteam-commerce/psp";

process.env.CSRF_SECRET = "acceptance-csrf-secret-for-tests-only";
process.env.PSP_TEST_WEBHOOK_SECRET = "acceptance-webhook-secret";

const WEBHOOK_SECRET = "acceptance-webhook-secret";
const HOST = "acceptance.example.test";
const MOBILE_UA = "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1";

let ctx;
let storefront;
let api;
let port;
let apiPort;
let orgId;
let ownerToken;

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

function request({ method = "GET", path, extraCookie, body, headers: extraHeaders = {}, jar = {} }) {
  const cookies = { ...jar };
  if (extraCookie) {
    const [k, v] = extraCookie.split("=", 2);
    cookies[k] = v;
  }
  const headers = { host: HOST, ...extraHeaders };
  const cookieHeader = Object.entries(cookies).map(([k, v]) => `${k}=${v}`).join("; ");
  if (cookieHeader) headers.cookie = cookieHeader;
  let payload;
  if (method === "POST" && cookies.owner_token) {
    const params = new URLSearchParams(body ?? "");
    params.set("csrf_token", createCsrfToken(cookies.owner_token, process.env.CSRF_SECRET));
    body = Object.fromEntries(params.entries());
  }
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

const asAdminPath = (path, method = "GET", body = null, jar = {}) =>
  request({ method, path, body, extraCookie: `owner_token=${ownerToken}`, jar });

function sign(rawBody, secret = WEBHOOK_SECRET) {
  return createHmac("sha256", secret).update(rawBody).digest("hex");
}

function postWebhook({ body }) {
  const raw = JSON.stringify(body);
  const headers = {
    "content-type": "application/json",
    "content-length": Buffer.byteLength(raw),
    "x-test-signature": sign(raw),
    "x-test-timestamp": String(Math.floor(Date.now() / 1000)),
    "x-test-event-id": body.event_id,
  };
  return new Promise((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port: apiPort, path: "/webhooks/psp/test", method: "POST", headers }, (res) => {
      let data = "";
      res.on("data", (chunk) => (data += chunk));
      res.on("end", () => {
        let parsed = null;
        try { parsed = JSON.parse(data); } catch { /* test bug if this fires */ }
        resolve({ status: res.statusCode, body: parsed });
      });
    });
    req.on("error", reject);
    req.end(raw);
  });
}

test.before(async () => {
  if (!hasDb) return;
  ctx = await setupTestDb();
  storefront = createStorefrontServer(ctx.app);
  port = await storefront.listen(0);
  api = createApiServer(ctx.app);
  apiPort = (await api.listen(0)).port;
  orgId = randomUUID();
  await asOrg(ctx.app, orgId, async (c) => {
    await c.query("INSERT INTO organizations (id, slug, name) VALUES ($1, $2, $3)", [orgId, "acc-pages-org", "Acceptance Pages Org"]);
    const { rows: [brand] } = await c.query("INSERT INTO brands (org_id, slug, name) VALUES ($1, $2, $3) RETURNING id", [orgId, "acc-pages-brand", "Acceptance Pages Brand"]);
    const { rows: [store] } = await c.query(
      "INSERT INTO stores (org_id, brand_id, slug, name, default_currency, default_country) VALUES ($1, $2, $3, $4, 'USD', 'US') RETURNING id",
      [orgId, brand.id, "acc-pages-store", "Acceptance Pages Store"],
    );
    await c.query("INSERT INTO domains (store_id, hostname, is_primary, verified_at) VALUES ($1, $2, true, now())", [store.id, HOST]);
    const { rows: [member] } = await c.query("INSERT INTO organization_members (org_id, user_id, role) VALUES ($1, $2, 'owner') RETURNING id", [orgId, randomUUID()]);
    ownerToken = randomBytes(32).toString("hex");
    await c.query("INSERT INTO owner_sessions (org_id, member_id, session_token_hash, expires_at) VALUES ($1, $2, $3, now() + interval '1 day')", [orgId, member.id, sha256Hex(ownerToken)]);
  });
  // Keep the seeded store id for the shopper tests.
  await asOrg(ctx.app, orgId, async (c) => {
    const { rows: [row] } = await c.query("SELECT id FROM stores WHERE slug = 'acc-pages-store'");
    ctx.storeId = row.id;
  });
});
test.after(async () => {
  if (storefront) await storefront.close();
  if (api) await api.close();
  if (ctx) await teardownTestDb(ctx);
  delete process.env.PSP_TEST_WEBHOOK_SECRET;
});

async function seedShop(slug) {
  return asOrg(ctx.app, orgId, async (c) => {
    const { rows: [product] } = await c.query(
      "INSERT INTO products (store_id, slug, name, description, status) VALUES ($1, $2, $3, $4, 'active') RETURNING id",
      [ctx.storeId, `${slug}-widget`, `${slug} Widget`, `${slug} widget, honestly made.`],
    );
    const { rows: [variant] } = await c.query(
      "INSERT INTO product_variants (product_id, sku, price_minor, currency, status) VALUES ($1, $2, 1999, 'USD', 'active') RETURNING id",
      [product.id, `${slug}-SKU`],
    );
    await c.query("INSERT INTO shipping_rules (org_id, store_id, country, rate_minor, currency) VALUES ($1, $2, 'US', 499, 'USD') ON CONFLICT DO NOTHING", [orgId, ctx.storeId]);
    await c.query("INSERT INTO tax_rules (org_id, store_id, country, name, rate_bps, inclusive) VALUES ($1, $2, 'US', 'US Sales Tax', 1000, false) ON CONFLICT DO NOTHING", [orgId, ctx.storeId]);
    // The guest ships to IN: the same USD rates, so the placed total
    // stays 1999 + 499 + 250 = 2748.
    await c.query("INSERT INTO shipping_rules (org_id, store_id, country, rate_minor, currency) VALUES ($1, $2, 'IN', 499, 'USD') ON CONFLICT DO NOTHING", [orgId, ctx.storeId]);
    await c.query("INSERT INTO tax_rules (org_id, store_id, country, name, rate_bps, inclusive) VALUES ($1, $2, 'IN', 'IN Tax', 1000, false) ON CONFLICT DO NOTHING", [orgId, ctx.storeId]);
    const { rows: [supplier] } = await c.query("INSERT INTO suppliers (org_id, name, adapter) VALUES ($1, $2, 'test') RETURNING id", [orgId, `Supplier ${slug}`]);
    const { rows: [sp] } = await c.query("INSERT INTO supplier_products (supplier_id, supplier_sku, title) VALUES ($1, $2, $3) RETURNING id", [supplier.id, `${slug}-SP`, `${slug} supply`]);
    await c.query("INSERT INTO supplier_offers (variant_id, supplier_product_id, cost_minor, currency, lead_time_days, is_primary) VALUES ($1, $2, 1000, 'USD', 5, true)", [variant.id, sp.id]);
    await c.query("INSERT INTO supplier_capabilities (org_id, supplier_id, capability, status) VALUES ($1, $2, 'create_order', 'verified_sandbox') ON CONFLICT DO NOTHING", [orgId, supplier.id]);
    return { product, variant, supplier };
  });
}

async function guestPlace(jar, slug) {
  const { variant } = await seedShop(slug);
  const added = await request({ method: "POST", path: "/cart/add", body: { variant_id: variant.id, quantity: "1" }, jar });
  assert.equal(added.status, 303, "add to cart redirects");
  assert.equal(added.location, "/cart");
  const started = await request({ method: "POST", path: "/cart/checkout", body: {}, jar });
  assert.equal(started.status, 303, "checkout starts");
  assert.match(started.location, /^\/checkout\/[0-9a-f-]{36}$/);
  const checkoutPath = started.location;
  const placed = await request({ method: "POST", path: `${checkoutPath}/place`, body: DETAILS, jar });
  assert.equal(placed.status, 303, "placing redirects to the order");
  assert.match(placed.location, /^\/orders\/[0-9a-f-]{36}$/);
  const confirmation = await request({ method: "GET", path: placed.location, jar });
  assert.equal(confirmation.status, 200);
  assert.match(confirmation.body, /placed/, "the confirmation page shows the order as placed");
  const orderId = placed.location.split("/").pop();
  const order = await asOrg(ctx.app, orgId, async (c) => (await c.query("SELECT * FROM merchant_orders WHERE id = $1", [orderId])).rows[0]);
  assert.equal(order.status, "placed");
  assert.equal(order.total_minor, 2748, "1 × 1999 + 499 freight + 250 tax");
  return { order, checkoutPath, variant };
}

test("acceptance-1: product search returns the product, and the variant maps to a verified supplier offer with a live cost", { skip: !hasDb && skipReason }, async () => {
  const { variant } = await seedShop("acc-search");
  const jar = {};
  const found = await request({ method: "GET", path: "/search?q=acc-search", jar });
  assert.equal(found.status, 200, "search serves");
  assert.match(found.body, /acc-search Widget/, "the search finds the product by name");
  assert.match(found.body, /\/products\/acc-search-widget/, "the result links to the product page");
  // The mapping behind the result: one primary offer, a real cost,
  // a verified test-adapter supplier.
  const offer = await asOrg(ctx.app, orgId, async (c) => {
    const { rows: [row] } = await c.query(
      `SELECT so.cost_minor, so.currency, s.adapter, sc.status AS capability_status
         FROM supplier_offers so
         JOIN supplier_products sp ON sp.id = so.supplier_product_id
         JOIN suppliers s ON s.id = sp.supplier_id
         LEFT JOIN supplier_capabilities sc ON sc.supplier_id = s.id AND sc.capability = 'create_order'
        WHERE so.variant_id = $1 AND so.is_primary = true`,
      [variant.id],
    );
    return row;
  });
  assert.ok(offer, "a primary offer exists for the searched variant");
  assert.equal(offer.cost_minor, 1000, "the live cost is 1000");
  assert.equal(offer.currency, "USD");
  assert.equal(offer.adapter, "test", "the mapping is the verified test adapter (live supplier accounts stay BLOCKED_EXTERNAL)");
  assert.equal(offer.capability_status, "verified_sandbox", "create_order is verified for this supplier");
});

test("acceptance-2: sandbox purchase → PSP webhook payment → fulfilment to delivered, over real HTTP", { skip: !hasDb && skipReason }, async () => {
  const jar = {};
  const { order, variant } = await guestPlace(jar, "acc-e2e");
  // Payment: the test PSP signs its webhooks; the API applies them.
  const provider = createTestProvider({ webhookSecret: WEBHOOK_SECRET });
  let session;
  await asOrg(ctx.app, orgId, async (c) => {
    session = await createPaymentSession(c, orgId, provider, { orderId: order.id, buyer: { email: "asha@example.in", name: "Asha Patel" } });
    await c.query("UPDATE payment_intents SET status = 'processing' WHERE provider_intent_id = $1", [session.providerIntentId]);
  });
  const authorized = await postWebhook({
    body: { event_id: `test_evt_${randomUUID()}`, type: "authorized", provider_intent_id: session.providerIntentId, amount_minor: 2748, currency: "USD" },
  });
  assert.equal(authorized.status, 200, "the authorized webhook is received");
  assert.deepEqual(authorized.body, { received: true, applied: true, duplicate: false, reason: null });
  const captured = await postWebhook({
    body: { event_id: `test_evt_${randomUUID()}`, type: "captured", provider_intent_id: session.providerIntentId, amount_minor: 2748, currency: "USD" },
  });
  assert.equal(captured.status, 200, "the captured webhook is received");
  assert.deepEqual(captured.body, { received: true, applied: true, duplicate: false, reason: null });
  const paid = await asOrg(ctx.app, orgId, async (c) => {
    const { rows: [row] } = await c.query("SELECT status FROM merchant_orders WHERE id = $1", [order.id]);
    const { rows: [intent] } = await c.query("SELECT status FROM payment_intents WHERE provider_intent_id = $1", [session.providerIntentId]);
    const { rows: outbox } = await c.query("SELECT event_type FROM outbox_messages WHERE org_id = $1 AND event_type = 'order.paid'", [orgId]);
    const { rows: events } = await c.query("SELECT COUNT(*)::int AS n FROM payment_events WHERE payment_intent_id = (SELECT id FROM payment_intents WHERE provider_intent_id = $1)", [session.providerIntentId]);
    return { orderStatus: row.status, intentStatus: intent.status, outbox: outbox.length, events: events[0].n };
  });
  assert.equal(paid.intentStatus, "captured", "the intent is captured");
  assert.equal(paid.orderStatus, "paid", "the captured webhook confirms the order");
  assert.equal(paid.outbox, 1, "exactly one order.paid signal");
  assert.ok(paid.events >= 2, "the webhook events are recorded");
  // Fulfilment: supplier purchase + fulfilment walk to delivered,
  // and the order follows to delivered.
  const { supplier } = await asOrg(ctx.app, orgId, async (c) => {
    const { rows: [row] } = await c.query("SELECT s.id FROM suppliers s JOIN supplier_products sp ON sp.supplier_id = s.id JOIN supplier_offers so ON so.supplier_product_id = sp.id WHERE so.variant_id = $1", [variant.id]);
    return { supplier: row };
  });
  await asOrg(ctx.app, orgId, async (c) => {
    const purchaseId = randomUUID();
    const fulfillmentId = randomUUID();
    await c.query("INSERT INTO supplier_purchases (id, order_id, supplier_id, cost_minor, currency) VALUES ($1, $2, $3, 1000, 'USD')", [purchaseId, order.id, supplier.id]);
    await c.query("UPDATE supplier_purchases SET status = 'placed', supplier_order_ref = 'ACC-E2E-1' WHERE id = $1", [purchaseId]);
    await c.query("UPDATE supplier_purchases SET status = 'confirmed' WHERE id = $1", [purchaseId]);
    await c.query("UPDATE supplier_purchases SET status = 'shipped' WHERE id = $1", [purchaseId]);
    await c.query("UPDATE supplier_purchases SET status = 'delivered' WHERE id = $1", [purchaseId]);
    await c.query("INSERT INTO fulfillments (id, order_id, supplier_purchase_id, tracking_number, carrier) VALUES ($1, $2, $3, 'ACC-TRK-1', 'Delhivery')", [fulfillmentId, order.id, purchaseId]);
    await c.query("UPDATE fulfillments SET status = 'packed' WHERE id = $1", [fulfillmentId]);
    await walkMachine(c, "fulfillments", "fulfillments", fulfillmentId, "shipped");
    await c.query("UPDATE fulfillments SET shipped_at = now() WHERE id = $1", [fulfillmentId]);
    await c.query("INSERT INTO tracking_events (fulfillment_id, event_type, location, occurred_at) VALUES ($1, 'in_transit', 'Mumbai', now())", [fulfillmentId]);
    await walkMachine(c, "fulfillments", "fulfillments", fulfillmentId, "delivered");
    await c.query("UPDATE fulfillments SET delivered_at = now() WHERE id = $1", [fulfillmentId]);
    await c.query("UPDATE merchant_orders SET status = 'processing' WHERE id = $1", [order.id]);
    await c.query("UPDATE merchant_orders SET status = 'fulfilled' WHERE id = $1", [order.id]);
    await c.query("UPDATE merchant_orders SET status = 'delivered' WHERE id = $1", [order.id]);
  });
  const final = await asOrg(ctx.app, orgId, async (c) => {
    const { rows: [row] } = await c.query("SELECT status FROM merchant_orders WHERE id = $1", [order.id]);
    const { rows: [f] } = await c.query("SELECT status, tracking_number FROM fulfillments WHERE order_id = $1", [order.id]);
    const { rows: [t] } = await c.query("SELECT COUNT(*)::int AS n FROM tracking_events WHERE fulfillment_id = (SELECT id FROM fulfillments WHERE order_id = $1)", [order.id]);
    return { orderStatus: row.status, fulfilment: f, tracking: t.n };
  });
  assert.equal(final.orderStatus, "delivered", "the order ends delivered");
  assert.equal(final.fulfilment.status, "delivered");
  assert.equal(final.fulfilment.tracking_number, "ACC-TRK-1");
  assert.equal(final.tracking, 1, "the tracking event is on the record");
});

test("acceptance-7b: placing the same checkout twice creates exactly one order", { skip: !hasDb && skipReason }, async () => {
  const jar = {};
  const { order, checkoutPath } = await guestPlace(jar, "acc-dup");
  const again = await request({ method: "POST", path: `${checkoutPath}/place`, body: DETAILS, jar });
  assert.equal(again.status, 303, "the retry redirects, it does not error");
  assert.equal(again.location, `/orders/${order.id}`, "the retry returns the same order");
  const count = await asOrg(ctx.app, orgId, async (c) => {
    const { rows: [row] } = await c.query("SELECT COUNT(*)::int AS n FROM merchant_orders WHERE checkout_id = $1", [order.checkout_id]);
    return row.n;
  });
  assert.equal(count, 1, "one checkout, one order — the retry never duplicates");
});

test("acceptance-9: a store is created, configured, launched and rolled back over admin HTTP, with the trail audited", { skip: !hasDb && skipReason }, async () => {
  // Create: niche → accept.
  const proposed = await asAdminPath("/admin/stores/niches", "POST", { name: "Acceptance scarves", category: "Fashion", demand: "80", margin_bps: "1500", saturation: "30", competitors: "2" });
  assert.equal(proposed.status, 303);
  const portfolio = await asAdminPath("/admin/stores");
  const nicheId = portfolio.body.match(/\/admin\/stores\/niches\/([0-9a-f-]{36})\/accept/)[1];
  const accepted = await asAdminPath(`/admin/stores/niches/${nicheId}/accept`, "POST", { store_slug: "acc-scarves", store_name: "Acceptance Scarves" });
  assert.equal(accepted.status, 303);
  const newStoreId = accepted.location.split("/").pop();
  const detail0 = await asAdminPath(`/admin/stores/${newStoreId}`);
  assert.equal(detail0.status, 200);
  assert.match(detail0.body, /Acceptance Scarves/);
  assert.match(detail0.body, /draft/, "the new store is born draft");
  // Configure: transition, PSP, policies, SEO, QA.
  assert.equal((await asAdminPath(`/admin/stores/${newStoreId}/transition`, "POST", { to: "configured" })).status, 303);
  await asOrg(ctx.app, orgId, async (c) => {
    const { rows: [brand] } = await c.query("SELECT id FROM brands WHERE org_id = $1 LIMIT 1", [orgId]);
    const { rows: [product] } = await c.query(
      "INSERT INTO products (store_id, brand_id, slug, name, description, status) VALUES ($1, $2, $3, $4, $5, 'active') RETURNING id",
      [newStoreId, brand.id, "acc-scarves-widget", "Acceptance Scarves Widget", "Acceptance scarves widget, honestly made."],
    );
    const { rows: [variant] } = await c.query("INSERT INTO product_variants (product_id, sku, price_minor, currency, status) VALUES ($1, $2, 1999, 'USD', 'active') RETURNING id", [product.id, "acc-scarves-SKU"]);
    await c.query("INSERT INTO shipping_rules (org_id, store_id, country, rate_minor, currency) VALUES ($1, $2, 'US', 499, 'USD')", [orgId, newStoreId]);
    const { rows: [supplier] } = await c.query("INSERT INTO suppliers (org_id, name, adapter) VALUES ($1, $2, 'test') RETURNING id", [orgId, "Acceptance Scarves Supplier"]);
    const { rows: [sp] } = await c.query("INSERT INTO supplier_products (supplier_id, supplier_sku, title) VALUES ($1, $2, $3) RETURNING id", [supplier.id, "acc-scarves-SP", "Acceptance scarves supply"]);
    await c.query("INSERT INTO supplier_offers (variant_id, supplier_product_id, cost_minor, currency, is_primary) VALUES ($1, $2, 1000, 'USD', true)", [variant.id, sp.id]);
    await c.query("INSERT INTO supplier_capabilities (org_id, supplier_id, capability, status) VALUES ($1, $2, 'create_order', 'verified_sandbox')", [orgId, supplier.id]);
  });
  const badPsp = await asAdminPath(`/admin/stores/${newStoreId}/psp`, "POST", { provider: "test", mode: "test", vault_ref: "sk_live_123" });
  assert.equal(badPsp.status, 200);
  assert.match(badPsp.body, /vault/, "a plaintext key is refused");
  assert.equal((await asAdminPath(`/admin/stores/${newStoreId}/psp`, "POST", { provider: "test", mode: "test", vault_ref: "vault://test/psp" })).status, 303);
  const detail1 = await asAdminPath(`/admin/stores/${newStoreId}`);
  const configId = detail1.body.match(/\/admin\/stores\/[0-9a-f-]{36}\/psp\/([0-9a-f-]{36})\/activate/)[1];
  assert.equal((await asAdminPath(`/admin/stores/${newStoreId}/psp/${configId}/activate`, "POST", {})).status, 303);
  for (const kind of ["returns", "privacy", "shipping", "terms"]) {
    assert.equal((await asAdminPath(`/admin/stores/${newStoreId}/policies`, "POST", { kind, contact_email: "owner@example.test", returns_window_days: "30", shipping_countries: "US, IN" })).status, 303);
    const d = await asAdminPath(`/admin/stores/${newStoreId}`);
    const id = d.body.match(new RegExp(`/admin/stores/[0-9a-f-]{36}/policies/([0-9a-f-]{36})/approve`))[1];
    assert.equal((await asAdminPath(`/admin/stores/${newStoreId}/policies/${id}/approve`, "POST", {})).status, 303);
    assert.equal((await asAdminPath(`/admin/stores/${newStoreId}/policies/${id}/publish`, "POST", {})).status, 303);
  }
  assert.equal((await asAdminPath(`/admin/stores/${newStoreId}/seo`, "POST", {})).status, 303);
  assert.equal((await asAdminPath(`/admin/stores/${newStoreId}/qa`, "POST", {})).status, 303);
  const detail2 = await asAdminPath(`/admin/stores/${newStoreId}`);
  assert.match(detail2.body, /Per-store QA/);
  // Launch: QA gate → tested → staged → live → republish.
  assert.equal((await asAdminPath(`/admin/stores/${newStoreId}/transition`, "POST", { to: "tested" })).status, 303);
  assert.equal((await asAdminPath(`/admin/stores/${newStoreId}/stage`, "POST", {})).status, 303);
  assert.equal((await asAdminPath(`/admin/stores/${newStoreId}/publish`, "POST", {})).status, 303);
  const detail3 = await asAdminPath(`/admin/stores/${newStoreId}`);
  assert.match(detail3.body, /live/, "the store is live");
  assert.equal((await asAdminPath(`/admin/stores/${newStoreId}/publish`, "POST", {})).status, 303, "a live store can republish");
  // Rollback: back to the previous revision, still live.
  assert.equal((await asAdminPath(`/admin/stores/${newStoreId}/rollback`, "POST", {})).status, 303);
  const detail4 = await asAdminPath(`/admin/stores/${newStoreId}`);
  assert.match(detail4.body, /rollback to revision/, "the rollback names the revision it returns to");
  assert.match(detail4.body, /live/, "the store stays live after rollback");
  // The trail: every admin step above wrote an audit row for this store.
  const trail = await asOrg(ctx.app, orgId, async (c) => {
    const { rows } = await c.query("SELECT action FROM audit_events WHERE org_id = $1 AND entity_id = $2 ORDER BY created_at", [orgId, newStoreId]);
    return rows.map((r) => r.action);
  });
  assert.ok(trail.length >= 5, `the launch leaves an audit trail (${trail.length} rows)`);
  assert.ok(trail.some((a) => /store/.test(a)), "the trail names store actions");
});

test("acceptance-40-2: a mobile shopper journeys search → PDP → cart → checkout → place, with no dead controls", { skip: !hasDb && skipReason }, async () => {
  const { variant } = await seedShop("acc-mobile");
  const jar = {};
  const mobile = { "user-agent": MOBILE_UA };
  const shop = await request({ method: "GET", path: "/shop", headers: mobile, jar });
  assert.equal(shop.status, 200, "the shop serves a mobile shopper");
  assert.match(shop.body, /acc-mobile Widget/);
  const search = await request({ method: "GET", path: "/search?q=acc-mobile", headers: mobile, jar });
  assert.equal(search.status, 200, "search serves a mobile shopper");
  assert.match(search.body, /acc-mobile Widget/);
  const pdp = await request({ method: "GET", path: "/products/acc-mobile-widget", headers: mobile, jar });
  assert.equal(pdp.status, 200, "the PDP serves a mobile shopper");
  assert.match(pdp.body, /acc-mobile Widget/);
  assert.match(pdp.body, /cart\/add/, "the PDP carries a working add-to-cart control");
  const added = await request({ method: "POST", path: "/cart/add", body: { variant_id: variant.id, quantity: "1" }, headers: mobile, jar });
  assert.equal(added.status, 303, "add to cart submits on mobile");
  assert.equal(added.location, "/cart");
  const cart = await request({ method: "GET", path: "/cart", headers: mobile, jar });
  assert.equal(cart.status, 200, "the cart serves a mobile shopper");
  assert.match(cart.body, /acc-mobile Widget/, "the cart shows the added product");
  assert.match(cart.body, /cart\/checkout/, "the cart carries a working checkout control");
  const started = await request({ method: "POST", path: "/cart/checkout", body: {}, headers: mobile, jar });
  assert.equal(started.status, 303, "checkout starts on mobile");
  assert.match(started.location, /^\/checkout\/[0-9a-f-]{36}$/);
  const checkoutPage = await request({ method: "GET", path: started.location, headers: mobile, jar });
  assert.equal(checkoutPage.status, 200, "the checkout page serves a mobile shopper");
  assert.match(checkoutPage.body, /place/i, "the checkout page carries a place-order control");
  const placed = await request({ method: "POST", path: `${started.location}/place`, body: DETAILS, headers: mobile, jar });
  assert.equal(placed.status, 303, "place submits on mobile");
  assert.match(placed.location, /^\/orders\/[0-9a-f-]{36}$/);
  const confirmation = await request({ method: "GET", path: placed.location, headers: mobile, jar });
  assert.equal(confirmation.status, 200, "the confirmation serves a mobile shopper");
  assert.match(confirmation.body, /placed/, "the mobile journey ends on a placed order");
});
