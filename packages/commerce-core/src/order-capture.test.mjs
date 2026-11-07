import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID, createHash } from "node:crypto";
import { setupTestDb, teardownTestDb, asOrg, hasDb, skipReason } from "./db-setup.mjs";
import { priceCheckout } from "./pricing.mjs";
import { confirmPaidOrder, createPaymentSession } from "./order-capture.mjs";
import { createTestProvider } from "../../psp/src/test-provider.mjs";
import { isPaidState } from "../../psp/src/index.mjs";

// Real-Postgres tests for P3-05 (capture verification + order
// creation/outbox). The PSP side runs on the P3-01 test adapter —
// no live PSP, no real money, no keys. Test files run serially
// (--test-concurrency=1) because every file resets the same
// disposable database.

let ctx;
const provider = createTestProvider({ webhookSecret: "p3-05-test-secret" });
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
  const { rows: [priced] } = await client.query("SELECT total_minor FROM merchant_orders WHERE id = $1", [order.id]);
  assert.equal(priced.total_minor, quote.totalMinor, "the seeded order total must equal the priced quote");
  return { orderId: order.id, orderNumber, totalMinor: quote.totalMinor, quoteId: quote.id, currency };
}

async function runAsOrg(orgId, fn) {
  return asOrg(ctx.app, orgId, fn);
}

async function payToCaptured(orgId, orderId) {
  let session;
  await runAsOrg(orgId, async (c) => {
    session = await createPaymentSession(c, orgId, provider, { orderId, buyer: BUYER });
    await provider.simulateCustomerPayment(c, { providerIntentId: session.providerIntentId, outcome: "authorized" });
    await provider.capturePayment(c, { providerIntentId: session.providerIntentId });
  });
  return session;
}

test("p3-05: a captured payment confirms the order and enqueues one order.paid outbox message", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  let seeded;
  await runAsOrg(orgId, async (c) => { seeded = await seedPlacedOrder(c, orgId, "p305-happy"); });
  const session = await payToCaptured(orgId, seeded.orderId);
  let result;
  await runAsOrg(orgId, async (c) => { result = await confirmPaidOrder(c, orgId, { providerIntentId: session.providerIntentId }); });
  assert.equal(result.alreadyPaid, false);
  assert.equal(result.order.status, "paid");
  assert.equal(result.order.totalMinor, seeded.totalMinor);
  await runAsOrg(orgId, async (c) => {
    const { rows: [order] } = await c.query("SELECT status FROM merchant_orders WHERE id = $1", [seeded.orderId]);
    assert.equal(order.status, "paid");
    const { rows: outbox } = await c.query("SELECT destination, event_type, payload FROM outbox_messages WHERE org_id = $1", [orgId]);
    assert.equal(outbox.length, 1);
    assert.equal(outbox[0].destination, "supplier-fulfillment");
    assert.equal(outbox[0].event_type, "order.paid");
    assert.equal(outbox[0].payload.order_number, seeded.orderNumber);
    assert.equal(outbox[0].payload.total_minor, seeded.totalMinor);
    const { rows: audit } = await c.query("SELECT action, actor_type FROM audit_events WHERE entity_id = $1", [seeded.orderId]);
    assert.equal(audit.length, 1);
    assert.equal(audit[0].action, "order_paid");
    assert.equal(audit[0].actor_type, "system");
  });
  // The paid rule in this module must match the PSP package's rule.
  assert.equal(isPaidState("captured"), true);
  assert.equal(isPaidState("succeeded"), true);
  assert.equal(isPaidState("authorized"), false);
});

test("p3-05: confirming an already-paid order is idempotent", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  let seeded;
  await runAsOrg(orgId, async (c) => { seeded = await seedPlacedOrder(c, orgId, "p305-idem"); });
  const session = await payToCaptured(orgId, seeded.orderId);
  await runAsOrg(orgId, async (c) => { await confirmPaidOrder(c, orgId, { providerIntentId: session.providerIntentId }); });
  let second;
  await runAsOrg(orgId, async (c) => { second = await confirmPaidOrder(c, orgId, { providerIntentId: session.providerIntentId }); });
  assert.equal(second.alreadyPaid, true);
  assert.equal(second.order.status, "paid");
  await runAsOrg(orgId, async (c) => {
    const { rows: outbox } = await c.query("SELECT id FROM outbox_messages WHERE org_id = $1", [orgId]);
    assert.equal(outbox.length, 1, "no second outbox message");
    const { rows: audit } = await c.query("SELECT id FROM audit_events WHERE entity_id = $1 AND action = 'order_paid'", [seeded.orderId]);
    assert.equal(audit.length, 1, "no second audit row");
  });
});

test("p3-05: an authorized-only payment is not paid", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  let seeded;
  await runAsOrg(orgId, async (c) => { seeded = await seedPlacedOrder(c, orgId, "p305-authonly"); });
  let session;
  await runAsOrg(orgId, async (c) => {
    session = await createPaymentSession(c, orgId, provider, { orderId: seeded.orderId, buyer: BUYER });
    await provider.simulateCustomerPayment(c, { providerIntentId: session.providerIntentId, outcome: "authorized" });
  });
  await assert.rejects(
    runAsOrg(orgId, async (c) => { await confirmPaidOrder(c, orgId, { providerIntentId: session.providerIntentId }); }),
    (err) => err.code === "payment_not_captured",
  );
  await runAsOrg(orgId, async (c) => {
    const { rows: [order] } = await c.query("SELECT status FROM merchant_orders WHERE id = $1", [seeded.orderId]);
    assert.equal(order.status, "placed");
    const { rows: outbox } = await c.query("SELECT id FROM outbox_messages WHERE org_id = $1", [orgId]);
    assert.equal(outbox.length, 0);
  });
});

test("p3-05: a captured amount that does not match the order total is refused", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  let seeded;
  await runAsOrg(orgId, async (c) => { seeded = await seedPlacedOrder(c, orgId, "p305-mismatch"); });
  const session = await payToCaptured(orgId, seeded.orderId);
  await runAsOrg(orgId, async (c) => {
    await c.query("UPDATE payment_intents SET amount_minor = $1 WHERE provider_intent_id = $2", [seeded.totalMinor + 1, session.providerIntentId]);
  });
  await assert.rejects(
    runAsOrg(orgId, async (c) => { await confirmPaidOrder(c, orgId, { providerIntentId: session.providerIntentId }); }),
    (err) => err.code === "amount_mismatch",
  );
  await runAsOrg(orgId, async (c) => {
    const { rows: [order] } = await c.query("SELECT status FROM merchant_orders WHERE id = $1", [seeded.orderId]);
    assert.equal(order.status, "placed");
  });
});

test("p3-05: a payment session cannot start for a paid or cancelled order", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  let seeded;
  await runAsOrg(orgId, async (c) => { seeded = await seedPlacedOrder(c, orgId, "p305-gate-paid"); });
  const session = await payToCaptured(orgId, seeded.orderId);
  await runAsOrg(orgId, async (c) => { await confirmPaidOrder(c, orgId, { providerIntentId: session.providerIntentId }); });
  await assert.rejects(
    runAsOrg(orgId, async (c) => { await createPaymentSession(c, orgId, provider, { orderId: seeded.orderId, buyer: BUYER }); }),
    (err) => err.code === "order_not_payable",
  );
  let cancelled;
  const cancelledOrgId = randomUUID();
  await runAsOrg(cancelledOrgId, async (c) => { cancelled = await seedPlacedOrder(c, cancelledOrgId, "p305-gate-cancelled"); });
  await runAsOrg(cancelledOrgId, async (c) => {
    await c.query("UPDATE merchant_orders SET status = 'cancelled' WHERE id = $1", [cancelled.orderId]);
  });
  await assert.rejects(
    runAsOrg(cancelledOrgId, async (c) => { await createPaymentSession(c, cancelledOrgId, provider, { orderId: cancelled.orderId, buyer: BUYER }); }),
    (err) => err.code === "order_not_payable",
  );
});

test("p3-05: a stale quote refuses confirmation", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  let seeded;
  await runAsOrg(orgId, async (c) => { seeded = await seedPlacedOrder(c, orgId, "p305-stale"); });
  const session = await payToCaptured(orgId, seeded.orderId);
  await runAsOrg(orgId, async (c) => {
    await c.query("UPDATE checkout_price_quotes SET expires_at = now() - interval '1 minute' WHERE id = $1", [seeded.quoteId]);
  });
  await assert.rejects(
    runAsOrg(orgId, async (c) => { await confirmPaidOrder(c, orgId, { providerIntentId: session.providerIntentId }); }),
    (err) => err.code === "quote_mismatch",
  );
  await runAsOrg(orgId, async (c) => {
    const { rows: [order] } = await c.query("SELECT status FROM merchant_orders WHERE id = $1", [seeded.orderId]);
    assert.equal(order.status, "placed");
  });
});
