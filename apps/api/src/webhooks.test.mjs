// P3-03 — the PSP webhook inbox, over real HTTP against a real DB.
// The endpoint is the one unauthenticated API route: the provider
// signs the raw body, it does not hold a Bearer <redacted> Every test
// signs its body the way a provider would (HMAC-SHA256 over the
// unaltered raw bytes) and asserts the receipt + the intent + the
// recorded event row.

import assert from "node:assert/strict";
import { createHash, createHmac, randomUUID } from "node:crypto";
import { request as httpRequest } from "node:http";
import test from "node:test";

import { asOrg, setupTestDb, teardownTestDb } from "../../../packages/commerce-core/src/db-setup.mjs";
import { priceCheckout } from "../../../packages/commerce-core/src/pricing.mjs";
import { createTestProvider } from "@botsteam-commerce/psp";
import { createApiServer } from "./server.mjs";

const WEBHOOK_SECRET = "test-webhook-secret-123";
const hasDb = Boolean(process.env.TEST_DATABASE_URL);
const skipReason = "TEST_DATABASE_URL is not set — run via npm test with the database up";

let ctx;
let api;
let port;
let orgId;

function sign(rawBody, secret = WEBHOOK_SECRET) {
  return createHmac("sha256", secret).update(rawBody).digest("hex");
}

function postWebhook({ provider = "test", body, headers = {}, omit = [], secret } = {}) {
  const raw = typeof body === "string" ? body : JSON.stringify(body);
  const eventId = typeof body === "object" && body !== null && body.event_id ? body.event_id : `test_evt_${randomUUID()}`;
  const allHeaders = {
    "content-type": "application/json",
    "content-length": Buffer.byteLength(raw),
    "x-test-signature": sign(raw, secret),
    "x-test-timestamp": String(Math.floor(Date.now() / 1000)),
    "x-test-event-id": eventId,
    ...headers,
  };
  for (const name of omit) delete allHeaders[name];
  return new Promise((resolvePromise, rejectPromise) => {
    const req = httpRequest(
      { host: "127.0.0.1", port, path: `/webhooks/psp/${provider}`, method: "POST", headers: allHeaders },
      (res) => {
        let data = "";
        res.on("data", (chunk) => {
          data += chunk;
        });
        res.on("end", () => {
          let parsed = null;
          try {
            parsed = JSON.parse(data);
          } catch {
            // The error body is JSON by construction; a parse failure is a test bug.
          }
          resolvePromise({ status: res.statusCode, body: parsed });
        });
      },
    );
    req.on("error", rejectPromise);
    req.end(raw);
  });
}

function webhookEvent(intent, overrides = {}) {
  return {
    event_id: `test_evt_${randomUUID()}`,
    type: "authorized",
    provider_intent_id: intent.providerIntentId,
    amount_minor: intent.amountMinor ?? 5997,
    currency: "USD",
    ...overrides,
  };
}

// Seeds one order (3 x $19.99 = $59.97) + one test intent, walked to
// 'processing' — the state from which a webhook 'authorized' is a
// legal transition. Returns the intent (with providerIntentId).
async function newIntent(slug) {
  const provider = createTestProvider({ webhookSecret: WEBHOOK_SECRET });
  let intent = null;
  await asOrg(ctx.app, orgId, async (c) => {
    const { rows: [brand] } = await c.query("INSERT INTO brands (org_id, slug, name) VALUES ($1, $2, $3) RETURNING id", [
      orgId,
      `${slug}-brand`,
      `${slug} Brand`,
    ]);
    const { rows: [store] } = await c.query(
      "INSERT INTO stores (org_id, brand_id, slug, name, default_currency, default_country) VALUES ($1, $2, $3, $4, 'USD', 'US') RETURNING id",
      [orgId, brand.id, `${slug}-store`, `${slug} Store`],
    );
    const { rows: [product] } = await c.query(
      "INSERT INTO products (store_id, brand_id, slug, name, status) VALUES ($1, $2, 'widget', 'Widget', 'active') RETURNING id",
      [store.id, brand.id],
    );
    const { rows: [variant] } = await c.query(
      "INSERT INTO product_variants (product_id, sku, price_minor, currency, status) VALUES ($1, $2, $3, 'USD', 'active') RETURNING id",
      [product.id, "WIDGET-1", 1999],
    );
    const { rows: [quote] } = await c.query(
      "INSERT INTO price_quotes (id, variant_id, unit_price_minor, currency, valid_from, valid_until) VALUES ($1, $2, 1999, 'USD', now(), now() + interval '15 minutes') RETURNING id",
      [randomUUID(), variant.id],
    );
    const { rows: [cart] } = await c.query(
      "INSERT INTO carts (id, store_id, session_token_hash, currency, expires_at) VALUES ($1, $2, $3, 'USD', now() + interval '1 day') RETURNING id",
      [randomUUID(), store.id, createHash("sha256").update(`webhook-${slug}-cart`).digest("hex")],
    );
    await c.query("INSERT INTO cart_items (cart_id, variant_id, quantity, unit_price_minor, currency) VALUES ($1, $2, 3, 1999, 'USD')", [
      cart.id,
      variant.id,
    ]);
    const { rows: [checkout] } = await c.query(
      "INSERT INTO checkout_sessions (id, cart_id, currency, expires_at) VALUES ($1, $2, 'USD', now() + interval '1 hour') RETURNING id",
      [randomUUID(), cart.id],
    );
    await c.query(
      "INSERT INTO checkout_lines (id, checkout_id, variant_id, quote_id, quantity, unit_price_minor, currency) VALUES ($1, $2, $3, $4, 3, 1999, 'USD')",
      [randomUUID(), checkout.id, variant.id, quote.id],
    );
    const { rows: [order] } = await c.query(
      "INSERT INTO merchant_orders (id, store_id, checkout_id, order_number, currency) VALUES ($1, $2, $3, $4, 'USD') RETURNING id",
      [randomUUID(), store.id, checkout.id, `WH-${slug.toUpperCase()}`],
    );
    await c.query(
      "INSERT INTO merchant_order_lines (order_id, variant_id, quote_id, quantity, unit_price_minor, currency) VALUES ($1, $2, $3, 3, 1999, 'USD')",
      [order.id, variant.id, quote.id],
    );
    // P3-05: price the checkout for real, so a captured webhook can
    // confirm this order end to end (freight + tax from the rules,
    // quote hash verifiable against the current lines).
    await c.query("INSERT INTO shipping_rules (org_id, store_id, country, rate_minor, currency) VALUES ($1, $2, 'US', 499, 'USD')", [orgId, store.id]);
    await c.query("INSERT INTO tax_rules (org_id, store_id, country, name, rate_bps, inclusive) VALUES ($1, $2, 'US', 'US Sales Tax', 1000, false)", [orgId, store.id]);
    const priced = await priceCheckout(c, { checkoutId: checkout.id, country: "US" });
    await c.query("UPDATE merchant_orders SET freight_minor = $1, tax_minor = $2, discount_minor = $3, price_quote_id = $4 WHERE id = $5", [priced.freightMinor, priced.taxMinor, priced.discountMinor, priced.id, order.id]);
    intent = await provider.createCheckoutSession(c, { orderId: order.id, buyer: { email: "buyer@example.com" } });
    // The session returns the provider ref, not the internal id; look it
    // up and walk created -> processing (a legal machine edge) so the
    // webhook's 'authorized' is the transition under test.
    const { rows: [intentRow] } = await c.query("SELECT id FROM payment_intents WHERE provider_intent_id = $1", [
      intent.providerIntentId,
    ]);
    await c.query("UPDATE payment_intents SET status = 'processing' WHERE id = $1", [intentRow.id]);
  });
  return intent;
}

async function intentStatus(providerIntentId) {
  let status = null;
  await asOrg(ctx.app, orgId, async (c) => {
    const { rows } = await c.query("SELECT status FROM payment_intents WHERE provider_intent_id = $1", [providerIntentId]);
    status = rows[0]?.status ?? null;
  });
  return status;
}

async function webhookEvents(providerIntentId) {
  let rows = [];
  await asOrg(ctx.app, orgId, async (c) => {
    const result = await c.query(
      `SELECT pe.event_type, pe.provider_event_id, pe.applied, pe.apply_error, pe.payload
       FROM payment_events pe JOIN payment_intents pi ON pi.id = pe.payment_intent_id
       WHERE pi.provider_intent_id = $1 ORDER BY pe.received_at ASC`,
      [providerIntentId],
    );
    rows = result.rows;
  });
  return rows;
}

test.before(async () => {
  if (!hasDb) return;
  process.env.PSP_TEST_WEBHOOK_SECRET = WEBHOOK_SECRET;
  ctx = await setupTestDb();
  orgId = randomUUID();
  await asOrg(ctx.app, orgId, async (c) => {
    await c.query("INSERT INTO organizations (id, slug, name) VALUES ($1, $2, $3)", [orgId, "webhook", "Webhook Org"]);
  });
  api = createApiServer(ctx.app);
  port = (await api.listen(0)).port;
});

test.after(async () => {
  if (api) await api.close();
  if (ctx) await teardownTestDb(ctx);
  delete process.env.PSP_TEST_WEBHOOK_SECRET;
});

test("p3-03: an authorized webhook applies the transition and is recorded", { skip: !hasDb && skipReason }, async () => {
  const intent = await newIntent("auth");
  const res = await postWebhook({ body: webhookEvent(intent) });
  assert.equal(res.status, 200);
  assert.deepEqual(res.body, { received: true, applied: true, duplicate: false, reason: null });
  assert.equal(await intentStatus(intent.providerIntentId), "authorized");
  const events = await webhookEvents(intent.providerIntentId);
  // intent_created (session flow) + the webhook's authorized event.
  assert.equal(events.length, 2);
  const webhookRow = events.find((e) => e.event_type === "authorized");
  assert.equal(webhookRow.applied, true);
  assert.equal(webhookRow.apply_error, null);
  assert.equal(webhookRow.payload.provider_intent_id, intent.providerIntentId);
});

test("p3-03: a duplicate delivery is a 200 duplicate and writes nothing new", { skip: !hasDb && skipReason }, async () => {
  const intent = await newIntent("dup");
  const body = webhookEvent(intent);
  const first = await postWebhook({ body });
  assert.equal(first.body.applied, true);
  const second = await postWebhook({ body });
  assert.equal(second.status, 200);
  assert.deepEqual(second.body, { received: true, applied: false, duplicate: true, reason: "duplicate delivery" });
  assert.equal(await intentStatus(intent.providerIntentId), "authorized");
  assert.equal((await webhookEvents(intent.providerIntentId)).length, 2);
});

test("p3-03: a forged signature is 401 and records nothing", { skip: !hasDb && skipReason }, async () => {
  const intent = await newIntent("forged");
  const res = await postWebhook({ body: webhookEvent(intent), headers: { "x-test-signature": "deadbeef" } });
  assert.equal(res.status, 401);
  assert.equal(res.body.error.code, "webhook_unauthorized");
  assert.equal(await intentStatus(intent.providerIntentId), "processing");
  assert.equal((await webhookEvents(intent.providerIntentId)).length, 1);
});

test("p3-03: a stale timestamp is 401", { skip: !hasDb && skipReason }, async () => {
  const intent = await newIntent("stale");
  const res = await postWebhook({
    body: webhookEvent(intent),
    headers: { "x-test-timestamp": String(Math.floor(Date.now() / 1000) - 600) },
  });
  assert.equal(res.status, 401);
  assert.equal((await webhookEvents(intent.providerIntentId)).length, 1);
});

test("p3-03: a missing event id header is 401", { skip: !hasDb && skipReason }, async () => {
  const intent = await newIntent("noevent");
  const res = await postWebhook({ body: webhookEvent(intent), omit: ["x-test-event-id"] });
  assert.equal(res.status, 401);
  assert.equal((await webhookEvents(intent.providerIntentId)).length, 1);
});

test("p3-03: a header event id that differs from the body is 401", { skip: !hasDb && skipReason }, async () => {
  const intent = await newIntent("mismatchid");
  const res = await postWebhook({ body: webhookEvent(intent), headers: { "x-test-event-id": "test_evt_someone-else" } });
  assert.equal(res.status, 401);
  assert.equal((await webhookEvents(intent.providerIntentId)).length, 1);
});

test("p3-03: a captured webhook after authorized moves the intent to captured", { skip: !hasDb && skipReason }, async () => {
  const intent = await newIntent("capture");
  await postWebhook({ body: webhookEvent(intent, { type: "authorized" }) });
  const res = await postWebhook({ body: webhookEvent(intent, { type: "captured" }) });
  assert.equal(res.status, 200);
  assert.deepEqual(res.body, { received: true, applied: true, duplicate: false, reason: null });
  assert.equal(await intentStatus(intent.providerIntentId), "captured");
  // P3-05: the captured webhook also confirms the order and enqueues
  // the order.paid outbox message, in the same transaction.
  await asOrg(ctx.app, orgId, async (c) => {
    const { rows: [order] } = await c.query("SELECT status FROM merchant_orders WHERE id = $1", [intent.orderId]);
    assert.equal(order.status, "paid");
    const { rows: outbox } = await c.query("SELECT event_type FROM outbox_messages WHERE org_id = $1", [orgId]);
    assert.equal(outbox.length, 1);
    assert.equal(outbox[0].event_type, "order.paid");
  });
});

test("p3-03: an illegal transition is recorded but not applied", { skip: !hasDb && skipReason }, async () => {
  const intent = await newIntent("illegal");
  // processing -> captured is not a machine edge (authorized is required first).
  const res = await postWebhook({ body: webhookEvent(intent, { type: "captured" }) });
  assert.equal(res.status, 200);
  assert.equal(res.body.applied, false);
  assert.equal(res.body.duplicate, false);
  assert.match(res.body.reason, /illegal status transition processing -> captured/);
  assert.equal(await intentStatus(intent.providerIntentId), "processing");
  const events = await webhookEvents(intent.providerIntentId);
  const row = events.find((e) => e.event_type === "captured");
  assert.equal(row.applied, false);
  assert.match(row.apply_error, /illegal status transition/);
});

test("p3-03: an amount mismatch is recorded but not applied", { skip: !hasDb && skipReason }, async () => {
  const intent = await newIntent("amount");
  const res = await postWebhook({ body: webhookEvent(intent, { amount_minor: 1 }) });
  assert.equal(res.status, 200);
  assert.equal(res.body.applied, false);
  assert.match(res.body.reason, new RegExp(`does not match the intent ${intent.amountMinor} USD`));
  assert.equal(await intentStatus(intent.providerIntentId), "processing");
});

test("p3-03: an unknown intent ref is 404", { skip: !hasDb && skipReason }, async () => {
  const res = await postWebhook({ body: webhookEvent({ providerIntentId: "test_pi_nope" }) });
  assert.equal(res.status, 404);
  assert.equal(res.body.error.code, "webhook_not_found");
});

test("p3-03: an unknown provider is 404", { skip: !hasDb && skipReason }, async () => {
  const intent = await newIntent("provider");
  const res = await postWebhook({ provider: "stripe", body: webhookEvent(intent) });
  assert.equal(res.status, 404);
  assert.equal(res.body.error.code, "webhook_not_found");
});

test("p3-03: a refunded event is recorded but does not move the intent", { skip: !hasDb && skipReason }, async () => {
  const intent = await newIntent("refund");
  const res = await postWebhook({ body: webhookEvent(intent, { type: "refunded" }) });
  assert.equal(res.status, 200);
  assert.equal(res.body.applied, false);
  assert.match(res.body.reason, /does not drive a payment-intent transition/);
  assert.equal(await intentStatus(intent.providerIntentId), "processing");
  const events = await webhookEvents(intent.providerIntentId);
  assert.equal(events.find((e) => e.event_type === "refunded").applied, false);
});

test("p3-03: invalid JSON with a valid signature is 400", { skip: !hasDb && skipReason }, async () => {
  const res = await postWebhook({ body: "{not json" });
  assert.equal(res.status, 400);
  assert.equal(res.body.error.code, "invalid_json");
});

test("p3-03: a missing webhook secret is 500", { skip: !hasDb && skipReason }, async () => {
  const intent = await newIntent("nosecret");
  delete process.env.PSP_TEST_WEBHOOK_SECRET;
  try {
    const res = await postWebhook({ body: webhookEvent(intent) });
    assert.equal(res.status, 500);
    assert.equal(res.body.error.code, "webhook_not_configured");
  } finally {
    process.env.PSP_TEST_WEBHOOK_SECRET = WEBHOOK_SECRET;
  }
});

test("p3-07: a signed chargeback.opened webhook opens the dispute and reverses the ledger; a redelivery is refused", { skip: !hasDb && skipReason }, async () => {
  const intent = await newIntent("chargeback");
  await postWebhook({ body: webhookEvent(intent, { type: "authorized" }) });
  await postWebhook({ body: webhookEvent(intent, { type: "captured" }) });
  // The order is paid now (P3-05 hook) — the chargeback is real money out.
  const opened = await postWebhook({
    body: webhookEvent(intent, {
      type: "chargeback.opened", amount_minor: 2000, chargeback_id: "cb_test_webhook", fee_minor: 1500, reason: "fraud claim",
    }),
  });
  assert.equal(opened.status, 200);
  assert.deepEqual(opened.body, { received: true, applied: true, duplicate: false, reason: null });
  await asOrg(ctx.app, orgId, async (c) => {
    const { rows: [order] } = await c.query("SELECT status FROM merchant_orders WHERE id = $1", [intent.orderId]);
    assert.equal(order.status, "paid", "an opened dispute never moves the order");
    const { rows: [cb] } = await c.query("SELECT status, amount_minor, fee_minor FROM chargebacks WHERE provider_chargeback_id = 'cb_test_webhook'");
    assert.equal(cb.status, "opened");
    assert.equal(cb.amount_minor, 2000);
    assert.equal(cb.fee_minor, 1500);
    const { rows: [cash] } = await c.query(
      `SELECT SUM(CASE WHEN le.entry_type = 'credit' THEN le.amount_minor ELSE 0 END)::int AS credit
         FROM ledger_entries le JOIN ledger_accounts la ON la.id = le.account_id
        WHERE le.org_id = $1 AND la.code = 'cash'`,
      [orgId],
    );
    assert.equal(cash.credit, 3500);
  });
  // Same provider chargeback id, new event id: the event is recorded
  // but not applied (the second fence — the UNIQUE index).
  const redelivery = await postWebhook({
    body: webhookEvent(intent, {
      type: "chargeback.opened", amount_minor: 2000, chargeback_id: "cb_test_webhook", fee_minor: 1500, reason: "fraud claim",
    }),
  });
  assert.equal(redelivery.status, 200);
  assert.equal(redelivery.body.applied, false);
  assert.match(redelivery.body.reason, /already recorded/);
});
