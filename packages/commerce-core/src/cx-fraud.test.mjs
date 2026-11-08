// Real-Postgres tests for the Wave 0062 fraud engine: rule seeding,
// per-rule scoring against real order/payment/customer rows, the
// >= 50 review threshold, idempotency, the review machine, and the
// guarantee that scoring never changes an order or a payment.
//
//   TEST_DATABASE_URL=postgres://commerce_test:commerce_test@localhost:5432/commerce_test_cx_b npx node --test packages/commerce-core/src/cx-fraud.test.mjs
// Test files run serially; each scenario seeds its own org so
// scenarios cannot leak into each other.
import test from "node:test";
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { setupTestDb, teardownTestDb, asOrg, hasDb, skipReason } from "./db-setup.mjs";
import {
  FRAUD_RULE_KEYS,
  FRAUD_REVIEW_THRESHOLD,
  getOrSeedFraudRules,
  setFraudRule,
  scoreOrder,
  transitionFraudReview,
  listFraudReviews,
} from "./cx-fraud.mjs";

let ctx;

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

async function seedOrgStore(client, orgId, slug, currency = "USD") {
  await client.query("INSERT INTO organizations (id, slug, name) VALUES ($1, $2, $3)", [orgId, slug, `${slug} Org`]);
  const { rows: [brand] } = await client.query(
    "INSERT INTO brands (org_id, slug, name) VALUES ($1, $2, $3) RETURNING id",
    [orgId, `${slug}-brand`, `${slug} Brand`],
  );
  const { rows: [store] } = await client.query(
    "INSERT INTO stores (org_id, brand_id, slug, name, default_currency, default_country) VALUES ($1, $2, $3, $4, $5, 'US') RETURNING id",
    [orgId, brand.id, `${slug}-store`, `${slug} Store`, currency],
  );
  return { brandId: brand.id, storeId: store.id };
}

async function seedCustomer(client, orgId, email) {
  const { rows: [customer] } = await client.query(
    "INSERT INTO customers (org_id, email, name) VALUES ($1, $2, $3) RETURNING id",
    [orgId, email, "Test Customer"],
  );
  return customer.id;
}

async function seedVariant(client, storeId, brandId, slug, priceMinor, currency = "USD") {
  const { rows: [product] } = await client.query(
    "INSERT INTO products (store_id, brand_id, slug, name, status) VALUES ($1, $2, $3, $4, 'active') RETURNING id",
    [storeId, brandId, `${slug}-product`, `${slug} Product`],
  );
  const { rows: [variant] } = await client.query(
    "INSERT INTO product_variants (product_id, sku, price_minor, currency, status) VALUES ($1, $2, $3, $4, 'active') RETURNING id",
    [product.id, `${slug}-SKU`, priceMinor, currency],
  );
  const { rows: [quote] } = await client.query(
    "INSERT INTO price_quotes (variant_id, unit_price_minor, currency, valid_from, valid_until) VALUES ($1, $2, $3, now(), now() + interval '1 day') RETURNING id",
    [variant.id, priceMinor, currency],
  );
  return { variantId: variant.id, quoteId: quote.id };
}

async function seedOrder(client, { orgId, storeId, slug, variantId, quoteId, qty = 1, unitPrice = 1000, currency = "USD", customerId = null, createdAt }) {
  const { rows: [cart] } = await client.query(
    "INSERT INTO carts (store_id, session_token_hash, currency, expires_at) VALUES ($1, $2, $3, now() + interval '1 day') RETURNING id",
    [storeId, tokenHash(`${slug}-cart`), currency],
  );
  const { rows: [checkout] } = await client.query(
    "INSERT INTO checkout_sessions (cart_id, currency, expires_at) VALUES ($1, $2, now() + interval '1 hour') RETURNING id",
    [cart.id, currency],
  );
  const totalMinor = qty * unitPrice;
  const { rows: [cpq] } = await client.query(
    `INSERT INTO checkout_price_quotes (org_id, checkout_id, store_id, currency, country, subtotal_minor, freight_minor, tax_minor, discount_minor, total_minor, expires_at, hash)
     VALUES ($1, $2, $3, $4, 'US', $5, 0, 0, 0, $5, now() + interval '1 hour', $6) RETURNING id`,
    [orgId, checkout.id, storeId, currency, totalMinor, tokenHash(`${slug}-cpq`)],
  );
  const { rows: [seq] } = await client.query("SELECT nextval('order_number_seq') AS n");
  const { rows: [order] } = await client.query(
    `INSERT INTO merchant_orders (store_id, checkout_id, order_number, status, currency, customer_id, freight_minor, tax_minor, discount_minor, price_quote_id, created_at, updated_at)
     VALUES ($1, $2, $3, 'placed', $4, $5, 0, 0, 0, $6, $7, $7) RETURNING id`,
    [storeId, checkout.id, `ORD-${slug}-${seq.n}`, currency, customerId, cpq.id, createdAt],
  );
  await client.query(
    "INSERT INTO merchant_order_lines (order_id, variant_id, quote_id, quantity, unit_price_minor, currency) VALUES ($1, $2, $3, $4, $5, $6)",
    [order.id, variantId, quoteId, qty, unitPrice, currency],
  );
  return { orderId: order.id, totalMinor };
}

async function seedFailedIntent(client, orderId, totalMinor, createdAt, currency = "USD") {
  const { rows: [intent] } = await client.query(
    "INSERT INTO payment_intents (order_id, provider, amount_minor, currency, status, created_at, updated_at) VALUES ($1, 'stripe', $2, $3, 'created', $4, $4) RETURNING id",
    [orderId, totalMinor, currency, createdAt],
  );
  await client.query("UPDATE payment_intents SET status = 'failed' WHERE id = $1", [intent.id]);
  return intent.id;
}

async function seedSucceededIntent(client, orderId, totalMinor, createdAt, currency = "USD") {
  const { rows: [intent] } = await client.query(
    "INSERT INTO payment_intents (order_id, provider, amount_minor, currency, status, created_at, updated_at) VALUES ($1, 'stripe', $2, $3, 'created', $4, $4) RETURNING id",
    [orderId, totalMinor, currency, createdAt],
  );
  await client.query("UPDATE payment_intents SET status = 'processing' WHERE id = $1", [intent.id]);
  await client.query("UPDATE payment_intents SET status = 'succeeded' WHERE id = $1", [intent.id]);
  return intent.id;
}

// Seeds one org with one customer and `count` orders at hourly
// steps from 05:00 to (05:00 + count - 1) on 2026-11-07. The last
// order is the one to score. `failedBefore` counts how many of the
// earlier orders get a failed payment intent.
async function seedCustomerOrders(slug, { count, email = "buyer@example.com", unitPrice = 1000, failedBefore = 0, customerEmail = null } = {}) {
  const orgId = randomUUID();
  let out;
  await runAsOrg(orgId, async (c) => {
    const { brandId, storeId } = await seedOrgStore(c, orgId, slug);
    const customerId = await seedCustomer(c, orgId, customerEmail ?? email);
    const { variantId, quoteId } = await seedVariant(c, storeId, brandId, slug, unitPrice);
    const orderIds = [];
    const intentIds = [];
    for (let i = 0; i < count; i += 1) {
      const hour = String(5 + i).padStart(2, "0");
      const createdAt = `2026-11-07T${hour}:00:00Z`;
      const { orderId, totalMinor } = await seedOrder(c, {
        orgId, storeId, slug: `${slug}-o${i}`, variantId, quoteId, unitPrice, customerId, createdAt,
      });
      orderIds.push(orderId);
      if (i < failedBefore) {
        intentIds.push(await seedFailedIntent(c, orderId, totalMinor, createdAt));
      }
    }
    out = { orgId, storeId, customerId, orderIds, intentIds, lastOrderId: orderIds[orderIds.length - 1] };
  });
  return out;
}

async function score(orgId, orderId) {
  return runAsOrg(orgId, async (c) => scoreOrder(c, orgId, orderId));
}

test("fraud: rule seeding is idempotent with the documented defaults", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  await runAsOrg(orgId, async (c) => {
    await c.query("INSERT INTO organizations (id, slug, name) VALUES ($1, $2, $3)", [orgId, "cxf-seed", "Seed Org"]);
  });
  const first = await runAsOrg(orgId, async (c) => getOrSeedFraudRules(c, orgId));
  assert.equal(first.length, 5, "five rules are seeded");
  assert.deepEqual(first.map((r) => r.ruleKey).sort(), [...FRAUD_RULE_KEYS].sort());
  const byKey = new Map(first.map((r) => [r.ruleKey, r]));
  assert.equal(byKey.get("velocity_orders").weight, 30);
  assert.deepEqual(byKey.get("velocity_orders").config, { windowHours: 24, maxOrders: 5 });
  assert.equal(byKey.get("billing_shipping_mismatch").weight, 25);
  assert.equal(byKey.get("high_value_first_order").weight, 25);
  assert.deepEqual(byKey.get("high_value_first_order").config, { thresholdMinor: 500000 });
  assert.equal(byKey.get("repeated_failed_payments").weight, 30);
  assert.deepEqual(byKey.get("repeated_failed_payments").config, { windowHours: 24, maxFailures: 3 });
  assert.equal(byKey.get("disposable_email").weight, 15);
  assert.deepEqual(byKey.get("disposable_email").config.domains, ["mailinator.com", "guerrillamail.com", "temp-mail.org", "10minutemail.com"]);
  assert.ok(first.every((r) => r.enabled), "all rules start enabled");
  const second = await runAsOrg(orgId, async (c) => getOrSeedFraudRules(c, orgId));
  assert.deepEqual(second.map((r) => r.id), first.map((r) => r.id), "a second seeding returns the same rows, not duplicates");
  const count = await runAsOrg(orgId, async (c) => {
    const { rows: [row] } = await c.query("SELECT COUNT(*)::int AS n FROM cx_fraud_rules WHERE org_id = $1", [orgId]);
    return row.n;
  });
  assert.equal(count, 5);
  assert.equal(FRAUD_REVIEW_THRESHOLD, 50, "the review threshold is 50");
});

test("fraud: setFraudRule updates a rule and validates its inputs", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  await runAsOrg(orgId, async (c) => {
    await c.query("INSERT INTO organizations (id, slug, name) VALUES ($1, $2, $3)", [orgId, "cxf-set", "Set Org"]);
  });
  const updated = await runAsOrg(orgId, async (c) => setFraudRule(c, orgId, "velocity_orders", { weight: 40, enabled: false }));
  assert.equal(updated.weight, 40);
  assert.equal(updated.enabled, false);
  const again = await runAsOrg(orgId, async (c) => getOrSeedFraudRules(c, orgId));
  assert.equal(again.find((r) => r.ruleKey === "velocity_orders").weight, 40, "the tuned weight survives re-seeding");
  await runAsOrg(orgId, async (c) => {
    await assert.rejects(
      setFraudRule(c, orgId, "no_such_rule", { weight: 10 }),
      (err) => err.code === "invalid_fraud_rule",
    );
    await assert.rejects(
      setFraudRule(c, orgId, "velocity_orders", { weight: 101 }),
      (err) => err.code === "invalid_fraud_rule",
    );
    await assert.rejects(
      setFraudRule(c, orgId, "velocity_orders", { weight: -1 }),
      (err) => err.code === "invalid_fraud_rule",
    );
    await assert.rejects(
      setFraudRule(c, orgId, "velocity_orders", { enabled: "yes" }),
      (err) => err.code === "invalid_fraud_rule",
    );
    await assert.rejects(
      setFraudRule(c, orgId, "velocity_orders", { config: [1, 2] }),
      (err) => err.code === "invalid_fraud_rule",
    );
  });
});

test("fraud: velocity rule fires with the right points when the condition holds", { skip: !hasDb && skipReason }, async () => {
  const s = await seedCustomerOrders("cxf-velocity", { count: 6 });
  const result = await score(s.orgId, s.lastOrderId);
  const velocity = result.triggered.find((t) => t.rule === "velocity_orders");
  assert.ok(velocity, "velocity fires on the 6th order inside 24h");
  assert.equal(velocity.points, 30);
  assert.equal(velocity.evidence.ordersInWindow, 6);
  assert.equal(velocity.evidence.maxOrders, 5);
  assert.equal(result.score, 30, "only velocity fires, so the score is 30");
  assert.equal(result.review, null, "30 is below the 50 threshold, so no review opens");
  assert.ok(result.unknown.some((u) => u.rule === "billing_shipping_mismatch"), "billing/shipping mismatch is unknown");
});

test("fraud: high-value first order fires; a later high-value order does not", { skip: !hasDb && skipReason }, async () => {
  // One order, $6,000.00 — first order and above the $5,000 threshold.
  const first = await seedCustomerOrders("cxf-highval-first", { count: 1, unitPrice: 600000 });
  const scoredFirst = await score(first.orgId, first.lastOrderId);
  const hit = scoredFirst.triggered.find((t) => t.rule === "high_value_first_order");
  assert.ok(hit, "a first order above the threshold fires");
  assert.equal(hit.points, 25);
  assert.equal(hit.evidence.totalMinor, 600000);
  assert.equal(hit.evidence.firstOrder, true);
  assert.equal(scoredFirst.score, 25);
  assert.equal(scoredFirst.review, null, "25 is below the threshold");
  // A second $6,000 order by the same customer is not a first order.
  const second = await seedCustomerOrders("cxf-highval-second", { count: 2, unitPrice: 600000 });
  const scoredSecond = await score(second.orgId, second.lastOrderId);
  assert.equal(scoredSecond.triggered.find((t) => t.rule === "high_value_first_order"), undefined, "the second high-value order is not a first order");
  assert.equal(scoredSecond.score, 0, "nothing fires on the second high-value order");
});

test("fraud: repeated failed payments fire at the configured count", { skip: !hasDb && skipReason }, async () => {
  const s = await seedCustomerOrders("cxf-failed", { count: 4, failedBefore: 3 });
  const result = await score(s.orgId, s.lastOrderId);
  const hit = result.triggered.find((t) => t.rule === "repeated_failed_payments");
  assert.ok(hit, "3 failed payments inside 24h fire");
  assert.equal(hit.points, 30);
  assert.equal(hit.evidence.failedPayments, 3);
  assert.equal(hit.evidence.maxFailures, 3);
  assert.equal(result.score, 30);
  assert.equal(result.review, null);
  // Only 2 failed payments: below maxFailures, no fire.
  const s2 = await seedCustomerOrders("cxf-failed-2", { count: 3, failedBefore: 2 });
  const result2 = await score(s2.orgId, s2.lastOrderId);
  assert.equal(result2.triggered.find((t) => t.rule === "repeated_failed_payments"), undefined);
  assert.equal(result2.score, 0);
});

test("fraud: disposable email fires with the domain as evidence", { skip: !hasDb && skipReason }, async () => {
  const s = await seedCustomerOrders("cxf-disposable", { count: 1, customerEmail: "buyer@mailinator.com" });
  const result = await score(s.orgId, s.lastOrderId);
  const hit = result.triggered.find((t) => t.rule === "disposable_email");
  assert.ok(hit, "a mailinator.com address fires");
  assert.equal(hit.points, 15);
  assert.equal(hit.evidence.domain, "mailinator.com");
  assert.equal(result.score, 15);
  assert.equal(result.review, null);
  const s2 = await seedCustomerOrders("cxf-disposable-no", { count: 1, customerEmail: "buyer@example.com" });
  const result2 = await score(s2.orgId, s2.lastOrderId);
  assert.equal(result2.triggered.find((t) => t.rule === "disposable_email"), undefined);
  assert.equal(result2.score, 0);
});

test("fraud: billing/shipping mismatch always scores 0 with unknown evidence", { skip: !hasDb && skipReason }, async () => {
  const s = await seedCustomerOrders("cxf-mismatch", { count: 1 });
  const result = await score(s.orgId, s.lastOrderId);
  assert.equal(result.triggered.find((t) => t.rule === "billing_shipping_mismatch"), undefined, "the rule never fires");
  const unknown = result.unknown.find((u) => u.rule === "billing_shipping_mismatch");
  assert.ok(unknown, "the rule records unknown evidence");
  assert.match(unknown.reason, /billing or shipping address/);
});

test("fraud: an order with no customer scores 0 with every customer rule unknown", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  let orderId;
  await runAsOrg(orgId, async (c) => {
    const { brandId, storeId } = await seedOrgStore(c, orgId, "cxf-nocustomer");
    const { variantId, quoteId } = await seedVariant(c, storeId, brandId, "cxf-nocustomer", 1000);
    ({ orderId } = await seedOrder(c, {
      orgId, storeId, slug: "cxf-nocustomer-o0", variantId, quoteId, customerId: null, createdAt: "2026-11-07T10:00:00Z",
    }));
  });
  const result = await score(orgId, orderId);
  assert.equal(result.score, 0, "nothing can be evaluated, so the score is 0");
  assert.deepEqual(result.triggered, []);
  assert.equal(result.unknown.length, 5, "all five rules are unknown without a customer");
  assert.ok(result.unknown.every((u) => /no customer|no billing/.test(u.reason)));
  assert.equal(result.review, null);
});

test("fraud: threshold — >= 50 opens a flagged review, < 50 opens none; second call returns the existing review", { skip: !hasDb && skipReason }, async () => {
  // 6 orders + 3 failed payments = velocity 30 + failed 30 = 60.
  const s = await seedCustomerOrders("cxf-threshold", { count: 6, failedBefore: 3 });
  const first = await score(s.orgId, s.lastOrderId);
  assert.equal(first.score, 60);
  assert.ok(first.review, "60 is at/above the threshold, so a review opens");
  assert.equal(first.review.status, "flagged");
  assert.equal(first.review.score, 60);
  assert.equal(first.review.orderId, s.lastOrderId);
  assert.equal(first.existing, false);
  const second = await score(s.orgId, s.lastOrderId);
  assert.equal(second.existing, true, "the second call returns the existing review");
  assert.equal(second.review.id, first.review.id, "same review row, not a second one");
  assert.equal(second.score, 60);
  const count = await runAsOrg(s.orgId, async (c) => {
    const { rows: [row] } = await c.query("SELECT COUNT(*)::int AS n FROM cx_fraud_reviews WHERE org_id = $1 AND order_id = $2", [s.orgId, s.lastOrderId]);
    return row.n;
  });
  assert.equal(count, 1, "exactly one review row exists for the order");
  const listed = await runAsOrg(s.orgId, async (c) => listFraudReviews(c, s.orgId, { status: "flagged" }));
  assert.equal(listed.length, 1);
  assert.equal(listed[0].id, first.review.id);
});

test("fraud: a disabled rule never fires", { skip: !hasDb && skipReason }, async () => {
  const s = await seedCustomerOrders("cxf-disabled", { count: 6 });
  await runAsOrg(s.orgId, async (c) => {
    await setFraudRule(c, s.orgId, "velocity_orders", { enabled: false });
  });
  const result = await score(s.orgId, s.lastOrderId);
  assert.equal(result.triggered.find((t) => t.rule === "velocity_orders"), undefined);
  assert.equal(result.score, 0, "with velocity disabled nothing fires on this order");
});

test("fraud: transitions — legal moves succeed, illegal moves are refused with named from/to", { skip: !hasDb && skipReason }, async () => {
  const s = await seedCustomerOrders("cxf-transitions", { count: 6, failedBefore: 3 });
  const { review } = await score(s.orgId, s.lastOrderId);
  await runAsOrg(s.orgId, async (c) => {
    await assert.rejects(
      transitionFraudReview(c, s.orgId, review.id, "confirmed_fraud"),
      (err) => err.code === "invalid_transition" && /flagged/.test(err.message) && /confirmed_fraud/.test(err.message),
    );
  });
  const cleared = await runAsOrg(s.orgId, async (c) => transitionFraudReview(c, s.orgId, review.id, "cleared", { memberId: "owner-1" }));
  assert.equal(cleared.status, "cleared");
  assert.equal(cleared.reviewedBy, "owner-1");
  await runAsOrg(s.orgId, async (c) => {
    await assert.rejects(
      transitionFraudReview(c, s.orgId, review.id, "reviewing"),
      (err) => err.code === "invalid_transition" && /cleared/.test(err.message) && /reviewing/.test(err.message),
    );
    await assert.rejects(
      transitionFraudReview(c, s.orgId, randomUUID(), "cleared"),
      (err) => err.code === "fraud_review_not_found",
    );
    await assert.rejects(
      transitionFraudReview(c, s.orgId, review.id, "archived"),
      (err) => err.code === "invalid_status",
    );
  });
  // Second review: flagged -> reviewing -> confirmed_fraud.
  const s2 = await seedCustomerOrders("cxf-transitions-2", { count: 6, failedBefore: 3 });
  const second = await score(s2.orgId, s2.lastOrderId);
  await runAsOrg(s2.orgId, async (c) => {
    const reviewing = await transitionFraudReview(c, s2.orgId, second.review.id, "reviewing", { memberId: "owner-2" });
    assert.equal(reviewing.status, "reviewing");
    const confirmed = await transitionFraudReview(c, s2.orgId, second.review.id, "confirmed_fraud", { memberId: "owner-2" });
    assert.equal(confirmed.status, "confirmed_fraud");
    assert.equal(confirmed.reviewedBy, "owner-2");
    await assert.rejects(
      transitionFraudReview(c, s2.orgId, second.review.id, "cleared"),
      (err) => err.code === "invalid_transition" && /confirmed_fraud/.test(err.message),
    );
  });
});

test("fraud: scoring never changes order status or payment state", { skip: !hasDb && skipReason }, async () => {
  const s = await seedCustomerOrders("cxf-nochange", { count: 6, failedBefore: 3 });
  let intentId;
  await runAsOrg(s.orgId, async (c) => {
    const { rows: [order] } = await c.query("SELECT status FROM merchant_orders WHERE id = $1", [s.lastOrderId]);
    assert.equal(order.status, "placed");
    intentId = await seedSucceededIntent(c, s.lastOrderId, 1000, "2026-11-07T10:00:00Z");
  });
  const before = await runAsOrg(s.orgId, async (c) => {
    const { rows: [order] } = await c.query("SELECT status, total_minor FROM merchant_orders WHERE id = $1", [s.lastOrderId]);
    const { rows: [intent] } = await c.query("SELECT status FROM payment_intents WHERE id = $1", [intentId]);
    return { order, intent };
  });
  const result = await score(s.orgId, s.lastOrderId);
  assert.ok(result.review, "the score crosses the threshold");
  const after = await runAsOrg(s.orgId, async (c) => {
    const { rows: [order] } = await c.query("SELECT status, total_minor FROM merchant_orders WHERE id = $1", [s.lastOrderId]);
    const { rows: [intent] } = await c.query("SELECT status FROM payment_intents WHERE id = $1", [intentId]);
    return { order, intent };
  });
  assert.deepEqual(after, before, "scoring changed neither the order nor the payment intent");
});

test("fraud: scoring an unknown order fails with order_not_found", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  await runAsOrg(orgId, async (c) => {
    await c.query("INSERT INTO organizations (id, slug, name) VALUES ($1, $2, $3)", [orgId, "cxf-unknown", "Unknown Org"]);
    await assert.rejects(
      scoreOrder(c, orgId, randomUUID()),
      (err) => err.code === "order_not_found",
    );
  });
});
