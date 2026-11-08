// Real-Postgres tests for the Wave 0062 dunning engine.
//   TEST_DATABASE_URL=postgres://commerce_test:commerce_test@localhost:5432/commerce_test_cx_c node --test packages/commerce-core/src/cx-dunning.test.mjs
// Test files run serially because every file resets the same disposable database.
// DO NOT run concurrently with other DB-backed suites: setupTestDb drops every table.
import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID, createHash } from "node:crypto";
import { setupTestDb, teardownTestDb, asOrg, hasDb, skipReason } from "./db-setup.mjs";
import { priceCheckout } from "./pricing.mjs";
import { createPaymentSession } from "./order-capture.mjs";
import { findStuckPayments } from "./payment-recovery.mjs";
import { createTestProvider } from "../../psp/src/test-provider.mjs";
import {
  scheduleDunningAttempt,
  listDunningAttempts,
  transitionDunningAttempt,
  resolveDunningAttempt,
  runDunningRetry,
} from "./cx-dunning.mjs";

let ctx;
const provider = createTestProvider({ webhookSecret: "cx-dunning-test-secret" });
const BUYER = { email: "buyer@example.test", name: "Test Buyer" };

test.before(async () => {
  if (!hasDb) return;
  ctx = await setupTestDb();
});
test.after(async () => {
  if (ctx) await teardownTestDb(ctx);
});

function runAsOrg(orgId, fn) {
  return asOrg(ctx.app, orgId, fn);
}

function tokenHash(seed) {
  return createHash("sha256").update(seed).digest("hex");
}

// A placed order with a priced quote, a customer with an email,
// and two lines — the same shape payment-recovery.test.mjs seeds.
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
  return { orderId: order.id, orderNumber, totalMinor: quote.totalMinor, quoteId: quote.id, storeId: store.id };
}

async function setPolicy(client, orgId, authorityMode) {
  await client.query(
    `INSERT INTO ai_policies (org_id, authority_mode, margin_floor_bps, daily_ad_budget_minor, price_min_bps, price_max_bps, approved_suppliers, allowed_regions, is_active)
     VALUES ($1, $2, 1000, 0, 0, 20000, '[]'::jsonb, '[]'::jsonb, true)
     ON CONFLICT (org_id, authority_mode) DO UPDATE SET is_active = true`,
    [orgId, authorityMode],
  );
}

async function driveIntent(orgId, orderId, outcome) {
  let session;
  await runAsOrg(orgId, async (c) => {
    session = await createPaymentSession(c, orgId, provider, { orderId, buyer: BUYER });
  });
  await runAsOrg(orgId, async (c) => {
    await provider.simulateCustomerPayment(c, { providerIntentId: session.providerIntentId, outcome });
  });
  return session.providerIntentId;
}

async function intentStatus(orgId, providerIntentId) {
  return runAsOrg(orgId, async (c) => {
    const { rows: [row] } = await c.query("SELECT status FROM payment_intents WHERE provider_intent_id = $1", [providerIntentId]);
    return row.status;
  });
}

async function orderStatus(orgId, orderId) {
  return runAsOrg(orgId, async (c) => {
    const { rows: [row] } = await c.query("SELECT status FROM merchant_orders WHERE id = $1", [orderId]);
    return row.status;
  });
}

async function notificationsFor(orgId) {
  return runAsOrg(orgId, async (c) => {
    const { rows } = await c.query("SELECT template, recipient, status FROM notifications WHERE org_id = $1 ORDER BY created_at", [orgId]);
    return rows;
  });
}

test("dunning: attempt numbering is sequential per order and actions validate", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const { orderId } = await runAsOrg(orgId, (c) => seedPlacedOrder(c, orgId, "numbering"));
  const first = await runAsOrg(orgId, (c) => scheduleDunningAttempt(c, orgId, { orderId, action: "retry_capture" }));
  assert.equal(first.attemptNo, 1);
  assert.equal(first.status, "scheduled");
  const second = await runAsOrg(orgId, (c) => scheduleDunningAttempt(c, orgId, { orderId, action: "notify_customer" }));
  assert.equal(second.attemptNo, 2);
  const third = await runAsOrg(orgId, (c) => scheduleDunningAttempt(c, orgId, { orderId, action: "cancel_stale" }));
  assert.equal(third.attemptNo, 3);
  await assert.rejects(
    runAsOrg(orgId, (c) => scheduleDunningAttempt(c, orgId, { orderId, action: "refund_everything" })),
    (err) => err.code === "invalid_dunning_action",
  );
  await assert.rejects(
    runAsOrg(orgId, (c) => scheduleDunningAttempt(c, orgId, { orderId: randomUUID(), action: "retry_capture" })),
    (err) => err.code === "order_not_found",
  );
});

test("dunning: machine transitions are enforced — illegal moves refuse", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const { orderId } = await runAsOrg(orgId, (c) => seedPlacedOrder(c, orgId, "machine"));
  const attempt = await runAsOrg(orgId, (c) => scheduleDunningAttempt(c, orgId, { orderId, action: "retry_capture" }));
  await assert.rejects(
    runAsOrg(orgId, (c) => transitionDunningAttempt(c, orgId, attempt.id, "succeeded")),
    (err) => err.code === "invalid_transition",
    "scheduled cannot jump straight to succeeded",
  );
  await assert.rejects(
    runAsOrg(orgId, (c) => transitionDunningAttempt(c, orgId, attempt.id, "failed")),
    (err) => err.code === "invalid_transition",
    "scheduled cannot jump straight to failed",
  );
  const walked = await runAsOrg(orgId, (c) => transitionDunningAttempt(c, orgId, attempt.id, "attempted"));
  assert.equal(walked.status, "attempted");
  const resolved = await runAsOrg(orgId, (c) => resolveDunningAttempt(c, orgId, attempt.id, "succeeded", { recovered: "retry-ready" }));
  assert.equal(resolved.status, "succeeded");
  assert.equal(resolved.detail.recovered, "retry-ready");
  await assert.rejects(
    runAsOrg(orgId, (c) => transitionDunningAttempt(c, orgId, attempt.id, "failed")),
    (err) => err.code === "invalid_transition",
    "a terminal attempt moves nowhere",
  );
});

test("dunning: failed payment retries as retry-ready and queues (not sends) a notice", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const { orderId } = await runAsOrg(orgId, (c) => seedPlacedOrder(c, orgId, "failed"));
  const providerIntentId = await driveIntent(orgId, orderId, "failed");
  assert.equal(await intentStatus(orgId, providerIntentId), "failed");
  const result = await runAsOrg(orgId, (c) => runDunningRetry(c, orgId, { provider }));
  assert.equal(result.processed, 1);
  assert.equal(result.succeeded, 1);
  assert.equal(result.failed, 0);
  const attempts = await runAsOrg(orgId, (c) => listDunningAttempts(c, orgId, { orderId }));
  assert.equal(attempts.length, 1);
  assert.equal(attempts[0].status, "succeeded");
  assert.equal(attempts[0].action, "retry_capture");
  assert.equal(attempts[0].detail.recovered, "retry-ready");
  assert.ok(attempts[0].notificationId, "the attempt records its notification");
  const notes = await notificationsFor(orgId);
  assert.equal(notes.length, 1);
  assert.equal(notes[0].template, "dunning_payment_retry");
  assert.equal(notes[0].recipient, "buyer@example.test");
  assert.equal(notes[0].status, "queued", "the notice is QUEUED only — nothing actually sends");
  assert.equal(await orderStatus(orgId, orderId), "placed", "a failed-payment retry never confirms the order");
});

test("dunning: money gate respected — without bounded autonomy no capture is attempted", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const { orderId } = await runAsOrg(orgId, (c) => seedPlacedOrder(c, orgId, "gate"));
  const providerIntentId = await driveIntent(orgId, orderId, "authorized");
  assert.equal(await intentStatus(orgId, providerIntentId), "authorized");
  // No policy at all: the gate must refuse the capture.
  const result = await runAsOrg(orgId, (c) => runDunningRetry(c, orgId, { provider }));
  assert.equal(result.processed, 1);
  assert.equal(result.needsManualReview, 1);
  assert.equal(result.succeeded, 0);
  const attempts = await runAsOrg(orgId, (c) => listDunningAttempts(c, orgId, { orderId }));
  assert.equal(attempts[0].status, "needs_manual_review");
  assert.equal(attempts[0].detail.reason, "recovery_needs_approval");
  assert.equal(await intentStatus(orgId, providerIntentId), "authorized", "the hold was never captured");
  assert.equal(await orderStatus(orgId, orderId), "placed", "the order was never confirmed");
  const notes = await notificationsFor(orgId);
  assert.equal(notes.length, 1, "the customer is still notified — queued only");
  assert.equal(notes[0].status, "queued");
});

test("dunning: with bounded autonomy an authorized hold is captured and the order confirms", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const { orderId } = await runAsOrg(orgId, (c) => seedPlacedOrder(c, orgId, "capture"));
  await runAsOrg(orgId, (c) => setPolicy(c, orgId, "bounded_autonomy"));
  const providerIntentId = await driveIntent(orgId, orderId, "authorized");
  const result = await runAsOrg(orgId, (c) => runDunningRetry(c, orgId, { provider }));
  assert.equal(result.succeeded, 1);
  assert.equal(result.needsManualReview, 0);
  const attempts = await runAsOrg(orgId, (c) => listDunningAttempts(c, orgId, { orderId }));
  assert.equal(attempts[0].status, "succeeded");
  assert.equal(attempts[0].detail.recovered, "captured");
  assert.equal(await intentStatus(orgId, providerIntentId), "captured");
  assert.equal(await orderStatus(orgId, orderId), "paid", "capture + confirm pays the order");
});

test("dunning: a mismatched capture is never auto-resolved", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const { orderId, totalMinor } = await runAsOrg(orgId, (c) => seedPlacedOrder(c, orgId, "mismatch"));
  const providerIntentId = await driveIntent(orgId, orderId, "authorized");
  await runAsOrg(orgId, async (c) => {
    await provider.capturePayment(c, { providerIntentId });
  });
  assert.equal(await intentStatus(orgId, providerIntentId), "captured");
  // The INSERT trigger enforces amount == order total, so a
  // mismatch is made the way it happens in real life: the capture
  // lands, then the amount on record differs (UPDATE is not
  // trigger-checked — same approach as payment-recovery.test).
  await runAsOrg(orgId, async (c) => {
    await c.query("UPDATE payment_intents SET amount_minor = $1 WHERE provider_intent_id = $2", [totalMinor + 100, providerIntentId]);
  });
  const stuck = await runAsOrg(orgId, (c) => findStuckPayments(c, orgId));
  assert.equal(stuck.mismatched.length, 1, "the seeded intent is mismatched");
  const result = await runAsOrg(orgId, (c) => runDunningRetry(c, orgId, { provider }));
  assert.equal(result.needsManualReview, 1);
  assert.equal(result.succeeded, 0);
  assert.equal(await orderStatus(orgId, orderId), "placed", "a mismatched capture never confirms the order");
});

test("dunning: a stale quote cancels the stale order", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const { orderId, quoteId } = await runAsOrg(orgId, (c) => seedPlacedOrder(c, orgId, "stale"));
  await runAsOrg(orgId, async (c) => {
    await c.query("UPDATE checkout_price_quotes SET expires_at = now() - interval '1 minute' WHERE id = $1", [quoteId]);
  });
  const stuck = await runAsOrg(orgId, (c) => findStuckPayments(c, orgId));
  assert.equal(stuck.staleQuotes.length, 1, "the expired quote makes the order stale");
  const result = await runAsOrg(orgId, (c) => runDunningRetry(c, orgId, { provider }));
  assert.equal(result.succeeded, 1);
  const attempts = await runAsOrg(orgId, (c) => listDunningAttempts(c, orgId, { orderId }));
  assert.equal(attempts[0].action, "cancel_stale");
  assert.equal(attempts[0].status, "succeeded");
  assert.equal(await orderStatus(orgId, orderId), "cancelled");
});

test("dunning: max 3 retries per order, then needs_manual_review — never an unbounded loop", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const { orderId } = await runAsOrg(orgId, (c) => seedPlacedOrder(c, orgId, "cap"));
  await driveIntent(orgId, orderId, "failed");
  for (let i = 1; i <= 3; i += 1) {
    const result = await runAsOrg(orgId, (c) => runDunningRetry(c, orgId, { provider }));
    assert.equal(result.succeeded, 1, `retry ${i} succeeds (retry-ready)`);
  }
  const fourth = await runAsOrg(orgId, (c) => runDunningRetry(c, orgId, { provider }));
  assert.equal(fourth.succeeded, 0, "the 4th run attempts no recovery");
  assert.equal(fourth.skippedMaxAttempts, 1);
  assert.equal(fourth.needsManualReview, 1, "the 4th run escalates instead");
  const attempts = await runAsOrg(orgId, (c) => listDunningAttempts(c, orgId, { orderId }));
  assert.equal(attempts.length, 4, "3 retries + 1 escalation row");
  assert.equal(attempts.filter((a) => a.action === "retry_capture").length, 3);
  const escalation = attempts.find((a) => a.action === "notify_customer");
  assert.equal(escalation.status, "needs_manual_review");
  assert.equal(escalation.detail.reason, "max_attempts_reached");
  const fifth = await runAsOrg(orgId, (c) => runDunningRetry(c, orgId, { provider }));
  assert.equal(fifth.skippedMaxAttempts, 1);
  assert.equal(fifth.needsManualReview, 0, "no second escalation row is written");
  const stillFour = await runAsOrg(orgId, (c) => listDunningAttempts(c, orgId, { orderId }));
  assert.equal(stillFour.length, 4, "the loop stays bounded");
});
