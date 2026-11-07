import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID, createHash } from "node:crypto";
import { setupTestDb, teardownTestDb, asOrg, hasDb, skipReason } from "./db-setup.mjs";
import { priceCheckout } from "./pricing.mjs";
import { createPaymentSession } from "./order-capture.mjs";
import { findStuckPayments, recoverPayment } from "./payment-recovery.mjs";
import { createTestProvider } from "../../psp/src/test-provider.mjs";

// Real-Postgres tests for P3-06 (failed / expired / authorized-only /
// mismatched payment recovery). The PSP side runs on the P3-01 test
// adapter — no live PSP, no real money, no keys. The definition of
// done is "no false supplier purchase": no recovery path ever
// confirms an order that is not truly paid. Test files run serially
// (--test-concurrency=1) because every file resets the same
// disposable database.

let ctx;
const provider = createTestProvider({ webhookSecret: "p3-06-test-secret" });
const BUYER = { email: "buyer@example.test", name: "Test Buyer" };

test.before(async () => {
  if (!hasDb) return;
  ctx = await setupTestDb();
});
test.after(async () => {
  if (ctx) await teardownTestDb(ctx);
});

function tokenHash(seed) {
  return createHash("sha256").update(seed).digest("hex");
}

async function seedPlacedOrder(client, orgId, slug, currency = "USD") {
  await client.query("INSERT INTO organizations (id, slug, name) VALUES ($1, $2, $3)", [orgId, slug, `${slug} Org`]);
  const { rows: [brand] } = await client.query("INSERT INTO brands (org_id, slug, name) VALUES ($1, $2, $3) RETURNING id", [orgId, `${slug}-brand`, `${slug} Brand`]);
  const { rows: [store] } = await client.query(
    "INSERT INTO stores (org_id, brand_id, slug, name, default_currency, default_country) VALUES ($1, $2, $3, $4, $5, 'US') RETURNING id",
    [orgId, brand.id, `${slug}-store`, `${slug} Store`, currency],
  );
  const variantIds = [];
  const quoteIds = [];
  for (const [name, qty] of [["a", 2], ["b", 1]]) {
    const { rows: [product] } = await client.query(
      "INSERT INTO products (store_id, brand_id, slug, name, status) VALUES ($1, $2, $3, $4, 'active') RETURNING id",
      [store.id, brand.id, `${slug}-${name}`, `${slug} ${name}`],
    );
    const { rows: [variant] } = await client.query(
      "INSERT INTO product_variants (product_id, sku, price_minor, currency, status) VALUES ($1, $2, 1999, $3, 'active') RETURNING id",
      [product.id, `${slug}-${name}-SKU`, currency],
    );
    const { rows: [quote] } = await client.query(
      "INSERT INTO price_quotes (variant_id, unit_price_minor, currency, valid_from, valid_until) VALUES ($1, 1999, $2, now(), now() + interval '1 hour') RETURNING id",
      [variant.id, currency],
    );
    variantIds.push({ variantId: variant.id, qty });
    quoteIds.push(quote.id);
  }
  const { rows: [cart] } = await client.query(
    "INSERT INTO carts (store_id, session_token_hash, currency, expires_at) VALUES ($1, $2, $3, now() + interval '1 day') RETURNING id",
    [store.id, tokenHash(`${slug}-cart`), currency],
  );
  for (const { variantId, qty } of variantIds) {
    await client.query("INSERT INTO cart_items (cart_id, variant_id, quantity, unit_price_minor, currency) VALUES ($1, $2, $3, 1999, $4)", [cart.id, variantId, qty, currency]);
  }
  const { rows: [checkout] } = await client.query(
    "INSERT INTO checkout_sessions (cart_id, currency, expires_at) VALUES ($1, $2, now() + interval '1 hour') RETURNING id",
    [cart.id, currency],
  );
  for (let i = 0; i < variantIds.length; i += 1) {
    await client.query(
      "INSERT INTO checkout_lines (checkout_id, variant_id, quote_id, quantity, unit_price_minor, currency) VALUES ($1, $2, $3, $4, 1999, $5)",
      [checkout.id, variantIds[i].variantId, quoteIds[i], variantIds[i].qty, currency],
    );
  }
  await client.query("INSERT INTO shipping_rules (org_id, store_id, country, rate_minor, currency) VALUES ($1, $2, 'US', 499, $3)", [orgId, store.id, currency]);
  await client.query("INSERT INTO tax_rules (org_id, store_id, country, name, rate_bps, inclusive) VALUES ($1, $2, 'US', 'US Sales Tax', 1000, false)", [orgId, store.id]);
  const quote = await priceCheckout(client, { checkoutId: checkout.id, country: "US" });
  const { rows: [customer] } = await client.query(
    "INSERT INTO customers (org_id, email, name, status) VALUES ($1, $2, $3, 'active') RETURNING id",
    [orgId, "buyer@example.test", "Test Buyer"],
  );
  const { rows: [seq] } = await client.query("SELECT nextval('order_number_seq') AS n");
  const orderNumber = `ORD-${String(seq.n).padStart(6, "0")}`;
  const { rows: [order] } = await client.query(
    `INSERT INTO merchant_orders (store_id, checkout_id, order_number, status, currency, customer_id, freight_minor, tax_minor, discount_minor, price_quote_id)
     VALUES ($1, $2, $3, 'placed', $4, $5, $6, $7, $8, $9) RETURNING id`,
    [store.id, checkout.id, orderNumber, currency, customer.id, quote.freightMinor, quote.taxMinor, quote.discountMinor, quote.id],
  );
  for (let i = 0; i < variantIds.length; i += 1) {
    await client.query(
      "INSERT INTO merchant_order_lines (order_id, variant_id, quote_id, quantity, unit_price_minor, currency) VALUES ($1, $2, $3, $4, 1999, $5)",
      [order.id, variantIds[i].variantId, quoteIds[i], variantIds[i].qty, currency],
    );
  }
  return { orderId: order.id, orderNumber, totalMinor: quote.totalMinor, quoteId: quote.id };
}

async function runAsOrg(orgId, fn) {
  return asOrg(ctx.app, orgId, fn);
}

async function newSession(orgId, orderId) {
  let session;
  await runAsOrg(orgId, async (c) => {
    session = await createPaymentSession(c, orgId, provider, { orderId, buyer: BUYER });
  });
  return session;
}

async function drive(orgId, session, outcome) {
  await runAsOrg(orgId, async (c) => {
    await provider.simulateCustomerPayment(c, { providerIntentId: session.providerIntentId, outcome });
  });
}

async function capture(orgId, session) {
  await runAsOrg(orgId, async (c) => {
    await provider.capturePayment(c, { providerIntentId: session.providerIntentId });
  });
}

async function orderStatus(orgId, orderId) {
  let status;
  await runAsOrg(orgId, async (c) => {
    const { rows: [row] } = await c.query("SELECT status FROM merchant_orders WHERE id = $1", [orderId]);
    status = row.status;
  });
  return status;
}

async function outboxCount(orgId) {
  let n;
  await runAsOrg(orgId, async (c) => {
    const { rows: [row] } = await c.query("SELECT COUNT(*)::int AS n FROM outbox_messages WHERE org_id = $1", [orgId]);
    n = row.n;
  });
  return n;
}

test("p3-06: the finder lists failed, authorized-only, captured-unconfirmed, mismatched and stale quotes", { skip: !hasDb && skipReason }, async () => {
  // One stuck state per org (the finder is org-scoped); the seed
  // inserts its own org row, so each state gets a fresh org.
  const orgId = randomUUID();
  let seeded;
  await runAsOrg(orgId, async (c) => {
    seeded = await seedPlacedOrder(c, orgId, "finder-failed");
  });
  const failedSession = await newSession(orgId, seeded.orderId);
  await drive(orgId, failedSession, "failed");

  const orgAuth = randomUUID();
  let auth;
  await runAsOrg(orgAuth, async (c) => { auth = await seedPlacedOrder(c, orgAuth, "finder-auth"); });
  const authSession = await newSession(orgAuth, auth.orderId);
  await drive(orgAuth, authSession, "authorized");

  const orgCap = randomUUID();
  let cap;
  await runAsOrg(orgCap, async (c) => { cap = await seedPlacedOrder(c, orgCap, "finder-cap"); });
  const capSession = await newSession(orgCap, cap.orderId);
  await drive(orgCap, capSession, "authorized");
  await capture(orgCap, capSession);

  const orgMis = randomUUID();
  let mis;
  await runAsOrg(orgMis, async (c) => { mis = await seedPlacedOrder(c, orgMis, "finder-mis"); });
  const misSession = await newSession(orgMis, mis.orderId);
  await drive(orgMis, misSession, "authorized");
  await capture(orgMis, misSession);
  await runAsOrg(orgMis, async (c) => {
    await c.query("UPDATE payment_intents SET amount_minor = $1 WHERE provider_intent_id = $2", [mis.totalMinor + 1, misSession.providerIntentId]);
  });

  const orgStale = randomUUID();
  let stale;
  await runAsOrg(orgStale, async (c) => { stale = await seedPlacedOrder(c, orgStale, "finder-stale"); });
  await runAsOrg(orgStale, async (c) => {
    await c.query("UPDATE checkout_price_quotes SET expires_at = now() - interval '1 minute' WHERE id = $1", [stale.quoteId]);
  });

  const f = await runAsOrg(orgId, async (c) => findStuckPayments(c, orgId));
  assert.equal(f.failed.length, 1);
  assert.equal(f.failed[0].orderNumber, seeded.orderNumber);
  const a = await runAsOrg(orgAuth, async (c) => findStuckPayments(c, orgAuth));
  assert.equal(a.authorizedOnly.length, 1);
  assert.equal(a.authorizedOnly[0].providerIntentId, authSession.providerIntentId);
  const cp = await runAsOrg(orgCap, async (c) => findStuckPayments(c, orgCap));
  assert.equal(cp.capturedUnconfirmed.length, 1);
  assert.equal(cp.mismatched.length, 0);
  const m = await runAsOrg(orgMis, async (c) => findStuckPayments(c, orgMis));
  assert.equal(m.capturedUnconfirmed.length, 1);
  assert.equal(m.mismatched.length, 1);
  assert.equal(m.mismatched[0].deltaMinor, 1);
  const st = await runAsOrg(orgStale, async (c) => findStuckPayments(c, orgStale));
  assert.equal(st.staleQuotes.length, 1);
  assert.equal(st.staleQuotes[0].reason, "expired");
});

test("p3-06: capture recovery confirms an authorized-only payment — nothing is purchased before it", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  let seeded;
  await runAsOrg(orgId, async (c) => { seeded = await seedPlacedOrder(c, orgId, "rec-capture"); });
  const session = await newSession(orgId, seeded.orderId);
  await drive(orgId, session, "authorized");
  assert.equal(await outboxCount(orgId), 0, "no supplier purchase while merely authorized");
  let result;
  await runAsOrg(orgId, async (c) => {
    result = await recoverPayment(c, orgId, provider, { providerIntentId: session.providerIntentId, action: "capture" });
  });
  assert.equal(result.recovered, "captured");
  assert.equal(result.order.status, "paid");
  assert.equal(await orderStatus(orgId, seeded.orderId), "paid");
  assert.equal(await outboxCount(orgId), 1);
});

test("p3-06: release frees an authorized-only payment for retry", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  let seeded;
  await runAsOrg(orgId, async (c) => { seeded = await seedPlacedOrder(c, orgId, "rec-release"); });
  const session = await newSession(orgId, seeded.orderId);
  await drive(orgId, session, "authorized");
  let result;
  await runAsOrg(orgId, async (c) => {
    result = await recoverPayment(c, orgId, provider, { providerIntentId: session.providerIntentId, action: "release" });
  });
  assert.equal(result.recovered, "released");
  let intentStatus;
  await runAsOrg(orgId, async (c) => {
    const { rows: [row] } = await c.query("SELECT status FROM payment_intents WHERE provider_intent_id = $1", [session.providerIntentId]);
    intentStatus = row.status;
  });
  assert.equal(intentStatus, "cancelled");
  assert.equal(await orderStatus(orgId, seeded.orderId), "placed");
  // A new session can start now — the hold no longer blocks it.
  const retry = await newSession(orgId, seeded.orderId);
  assert.ok(retry.providerIntentId);
  assert.notEqual(retry.providerIntentId, session.providerIntentId);
});

test("p3-06: a capture failure leaves the order placed and retryable", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  let seeded;
  await runAsOrg(orgId, async (c) => { seeded = await seedPlacedOrder(c, orgId, "rec-capfail"); });
  const session = await newSession(orgId, seeded.orderId);
  await drive(orgId, session, "authorized");
  await runAsOrg(orgId, async (c) => {
    await provider.simulateCaptureFailure(c, { providerIntentId: session.providerIntentId });
  });
  assert.equal(await orderStatus(orgId, seeded.orderId), "placed");
  assert.equal(await outboxCount(orgId), 0);
  let result;
  await runAsOrg(orgId, async (c) => {
    result = await recoverPayment(c, orgId, provider, { providerIntentId: session.providerIntentId, action: "retry" });
  });
  assert.equal(result.recovered, "retry-ready");
  assert.equal(result.canRetry, true);
  const retry = await newSession(orgId, seeded.orderId);
  assert.ok(retry.providerIntentId);
});

test("p3-06: a stale quote cancels the order, a fresh quote refuses", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  let stale;
  await runAsOrg(orgId, async (c) => { stale = await seedPlacedOrder(c, orgId, "rec-stale"); });
  await runAsOrg(orgId, async (c) => {
    await c.query("UPDATE checkout_price_quotes SET expires_at = now() - interval '1 minute' WHERE id = $1", [stale.quoteId]);
  });
  let result;
  await runAsOrg(orgId, async (c) => {
    result = await recoverPayment(c, orgId, provider, { orderId: stale.orderId, action: "cancel-stale-order" });
  });
  assert.equal(result.recovered, "stale-order-cancelled");
  assert.equal(result.reason, "expired");
  assert.equal(await orderStatus(orgId, stale.orderId), "cancelled");

  const orgFresh = randomUUID();
  let fresh;
  await runAsOrg(orgFresh, async (c) => { fresh = await seedPlacedOrder(c, orgFresh, "rec-fresh"); });
  await assert.rejects(
    runAsOrg(orgFresh, async (c) => {
      await recoverPayment(c, orgFresh, provider, { orderId: fresh.orderId, action: "cancel-stale-order" });
    }),
    (err) => err.code === "recovery_not_applicable",
  );
  assert.equal(await orderStatus(orgFresh, fresh.orderId), "placed");
});

test("p3-06: a mismatched capture is never auto-resolved", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  let seeded;
  await runAsOrg(orgId, async (c) => { seeded = await seedPlacedOrder(c, orgId, "rec-mismatch"); });
  const session = await newSession(orgId, seeded.orderId);
  await drive(orgId, session, "authorized");
  await capture(orgId, session);
  await runAsOrg(orgId, async (c) => {
    await c.query("UPDATE payment_intents SET amount_minor = $1 WHERE provider_intent_id = $2", [seeded.totalMinor + 1, session.providerIntentId]);
  });
  for (const action of ["capture", "confirm", "release"]) {
    await assert.rejects(
      runAsOrg(orgId, async (c) => {
        await recoverPayment(c, orgId, provider, { providerIntentId: session.providerIntentId, action });
      }),
      (err) => err.code === "needs_manual_review",
    );
  }
  assert.equal(await orderStatus(orgId, seeded.orderId), "placed");
  assert.equal(await outboxCount(orgId), 0, "no false supplier purchase from a mismatched capture");
});
