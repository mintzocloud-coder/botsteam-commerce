// Real-Postgres tests for the Wave 0062 delivery-promise engine.
//   TEST_DATABASE_URL=postgres://commerce_test:commerce_test@localhost:5432/commerce_test_cx_c node --test packages/commerce-core/src/cx-promises.test.mjs
// Test files run serially because every file resets the same disposable database.
// DO NOT run concurrently with other DB-backed suites: setupTestDb drops every table.
import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID, createHash } from "node:crypto";
import { setupTestDb, teardownTestDb, asOrg, hasDb, skipReason } from "./db-setup.mjs";
import {
  getOrSeedTransitEstimates,
  setTransitEstimate,
  computePromise,
  recordPromisesForOrder,
  recordDelivery,
  recomputePromiseOutcomes,
  getPromiseAccuracy,
  listPromisesForOrder,
} from "./cx-promises.mjs";

let ctx;
const PLACED_AT = "2026-11-02T10:00:00Z";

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

async function seedOrgStore(client, orgId, slug) {
  await client.query("INSERT INTO organizations (id, slug, name) VALUES ($1, $2, $3)", [orgId, slug, `${slug} Org`]);
  const { rows: [brand] } = await client.query("INSERT INTO brands (org_id, slug, name) VALUES ($1, $2, $3) RETURNING id", [orgId, `${slug}-brand`, `${slug} Brand`]);
  const { rows: [store] } = await client.query(
    "INSERT INTO stores (org_id, brand_id, slug, name, default_currency, default_country) VALUES ($1, $2, $3, $4, 'USD', 'US') RETURNING id",
    [orgId, brand.id, `${slug}-store`, `${slug} Store`],
  );
  return { brandId: brand.id, storeId: store.id };
}

async function seedOffer(client, orgId, storeId, brandId, slug, leadTimeDays, { isPrimary = true } = {}) {
  const { rows: [supplier] } = await client.query("INSERT INTO suppliers (org_id, name, adapter) VALUES ($1, $2, 'test') RETURNING id", [orgId, `${slug} Supplier`]);
  const { rows: [product] } = await client.query(
    "INSERT INTO products (store_id, brand_id, slug, name, status) VALUES ($1, $2, $3, $4, 'active') RETURNING id",
    [storeId, brandId, `${slug}-product`, `${slug} Product`],
  );
  const { rows: [variant] } = await client.query(
    "INSERT INTO product_variants (product_id, sku, price_minor, currency, status) VALUES ($1, $2, 1999, 'USD', 'active') RETURNING id",
    [product.id, `${slug}-SKU`],
  );
  const { rows: [sp] } = await client.query("INSERT INTO supplier_products (supplier_id, supplier_sku, title) VALUES ($1, $2, $3) RETURNING id", [supplier.id, `${slug}-SUP`, `${slug} Supply`]);
  const { rows: [offer] } = await client.query(
    "INSERT INTO supplier_offers (variant_id, supplier_product_id, cost_minor, currency, lead_time_days, is_primary) VALUES ($1, $2, 1000, 'USD', $3, $4) RETURNING id",
    [variant.id, sp.id, leadTimeDays, isPrimary],
  );
  return { supplierId: supplier.id, productId: product.id, variantId: variant.id, offerId: offer.id };
}

async function seedOrder(client, orgId, storeId, variantIds, { country = "US", placedAt = PLACED_AT } = {}) {
  const { rows: [customer] } = await client.query(
    "INSERT INTO customers (org_id, email, name, status) VALUES ($1, $2, $3, 'active') RETURNING id",
    [orgId, `buyer-${randomUUID()}@example.test`, "Test Buyer"],
  );
  await client.query(
    "INSERT INTO customer_addresses (customer_id, label, line1, city, country) VALUES ($1, 'shipping', '1 Test St', 'Testville', $2)",
    [customer.id, country],
  );
  const { rows: [seq] } = await client.query("SELECT nextval('order_number_seq') AS n");
  const orderNumber = `ORD-${String(seq.n).padStart(6, "0")}`;
  const { rows: [cart] } = await client.query(
    "INSERT INTO carts (store_id, session_token_hash, currency, expires_at) VALUES ($1, $2, 'USD', now() + interval '1 day') RETURNING id",
    [storeId, createHash("sha256").update(`seed-cart-${randomUUID()}`).digest("hex")],
  );
  const { rows: [checkout] } = await client.query(
    "INSERT INTO checkout_sessions (cart_id, currency, expires_at) VALUES ($1, 'USD', now() + interval '1 hour') RETURNING id",
    [cart.id],
  );
  const { rows: [order] } = await client.query(
    `INSERT INTO merchant_orders (store_id, checkout_id, order_number, status, currency, customer_id, created_at)
     VALUES ($1, $2, $3, 'placed', 'USD', $4, $5) RETURNING id`,
    [storeId, checkout.id, orderNumber, customer.id, placedAt],
  );
  const lineIds = [];
  for (const variantId of variantIds) {
    const { rows: [quote] } = await client.query(
      "INSERT INTO price_quotes (variant_id, unit_price_minor, currency, valid_from, valid_until) VALUES ($1, 1999, 'USD', now() - interval '1 hour', now() + interval '1 hour') RETURNING id",
      [variantId],
    );
    const { rows: [line] } = await client.query(
      "INSERT INTO merchant_order_lines (order_id, variant_id, quote_id, quantity, unit_price_minor, currency) VALUES ($1, $2, $3, 1, 1999, 'USD') RETURNING id",
      [order.id, variantId, quote.id],
    );
    lineIds.push(line.id);
  }
  return { orderId: order.id, orderNumber, lineIds, customerId: customer.id };
}

test("promises: transit seeding is idempotent and covers the documented set", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const first = await runAsOrg(orgId, async (c) => {
    const { storeId } = await seedOrgStore(c, orgId, "transit-seed");
    return { storeId, rows: await getOrSeedTransitEstimates(c, orgId) };
  });
  assert.equal(first.rows.length, 8, "eight seeded countries");
  const us = first.rows.find((r) => r.countryCode === "US");
  assert.deepEqual([us.transitDaysMin, us.transitDaysMax, us.source], [5, 9, "seed_estimate"]);
  const au = first.rows.find((r) => r.countryCode === "AU");
  assert.deepEqual([au.transitDaysMin, au.transitDaysMax], [7, 12]);
  const second = await runAsOrg(orgId, (c) => getOrSeedTransitEstimates(c, orgId));
  assert.equal(second.length, 8, "re-seeding inserts nothing twice");
  const changed = await runAsOrg(orgId, (c) => setTransitEstimate(c, orgId, "US", 2, 4));
  assert.deepEqual([changed.transitDaysMin, changed.transitDaysMax, changed.source], [2, 4, "manual"]);
  const after = await runAsOrg(orgId, (c) => getOrSeedTransitEstimates(c, orgId));
  assert.equal(after.find((r) => r.countryCode === "US").transitDaysMin, 2, "a manual set is not overwritten by re-seeding");
  await assert.rejects(
    runAsOrg(orgId, (c) => setTransitEstimate(c, orgId, "USA", 1, 2)),
    (err) => err.code === "invalid_country_code",
  );
  await assert.rejects(
    runAsOrg(orgId, (c) => setTransitEstimate(c, orgId, "US", 5, 2)),
    (err) => err.code === "invalid_transit_days",
  );
});

test("promises: computePromise math is lead time + transit, with a named basis", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const { offerId } = await runAsOrg(orgId, async (c) => {
    const { brandId, storeId } = await seedOrgStore(c, orgId, "compute");
    const seeded = await seedOffer(c, orgId, storeId, brandId, "compute", 5);
    await getOrSeedTransitEstimates(c, orgId);
    return seeded;
  });
  const computed = await runAsOrg(orgId, (c) => computePromise(c, orgId, { storeId: null, supplierOfferId: offerId, countryCode: "US", placedAt: PLACED_AT }));
  // Placed 2026-11-02 + lead 5 + transit US 5–9d = 2026-11-12 to 2026-11-16.
  assert.equal(computed.promisedFrom, "2026-11-12");
  assert.equal(computed.promisedTo, "2026-11-16");
  assert.equal(computed.basis, "lead_time_days=5 + transit US 5-9d (seed_estimate)");
  assert.equal(computed.reason, null);
});

test("promises: unknown lead time or unknown country returns nulls with a named reason, never a guess", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const { noLead, withLead } = await runAsOrg(orgId, async (c) => {
    const { brandId, storeId } = await seedOrgStore(c, orgId, "unknown");
    const noLead = await seedOffer(c, orgId, storeId, brandId, "unknown-nolead", null);
    const withLead = await seedOffer(c, orgId, storeId, brandId, "unknown-lead", 3);
    await getOrSeedTransitEstimates(c, orgId);
    return { noLead, withLead };
  });
  const noLeadResult = await runAsOrg(orgId, (c) => computePromise(c, orgId, { supplierOfferId: noLead.offerId, countryCode: "US", placedAt: PLACED_AT }));
  assert.equal(noLeadResult.promisedFrom, null);
  assert.equal(noLeadResult.promisedTo, null);
  assert.equal(noLeadResult.reason, "promise_unknown: no_lead_time_for_offer");
  const noCountry = await runAsOrg(orgId, (c) => computePromise(c, orgId, { supplierOfferId: withLead.offerId, countryCode: "ZZ", placedAt: PLACED_AT }));
  assert.equal(noCountry.promisedFrom, null);
  assert.equal(noCountry.reason, "promise_unknown: no_transit_estimate_for_ZZ");
  const noOffer = await runAsOrg(orgId, (c) => computePromise(c, orgId, { supplierOfferId: randomUUID(), countryCode: "US", placedAt: PLACED_AT }));
  assert.equal(noOffer.reason, "promise_unknown: supplier_offer_not_found");
});

test("promises: recordPromisesForOrder creates one row per line and is idempotent", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const seeded = await runAsOrg(orgId, async (c) => {
    const { brandId, storeId } = await seedOrgStore(c, orgId, "record");
    const a = await seedOffer(c, orgId, storeId, brandId, "record-a", 5);
    const b = await seedOffer(c, orgId, storeId, brandId, "record-b", 2);
    const order = await seedOrder(c, orgId, storeId, [a.variantId, b.variantId], { country: "GB" });
    return { storeId, a, b, order };
  });
  const first = await runAsOrg(orgId, (c) => recordPromisesForOrder(c, orgId, seeded.order.orderId));
  assert.equal(first.created.length, 2, "one promise per line");
  assert.equal(first.existing.length, 0);
  assert.deepEqual(first.skipped, []);
  // GB transit 4–8d: line A lead 5 -> 2026-11-11 to 2026-11-15; line B lead 2 -> 2026-11-08 to 2026-11-12.
  const byLine = new Map(first.created.map((p) => [p.merchantOrderLineId, p]));
  assert.equal(byLine.get(seeded.order.lineIds[0]).promisedFrom, "2026-11-11");
  assert.equal(byLine.get(seeded.order.lineIds[0]).promisedTo, "2026-11-15");
  assert.equal(byLine.get(seeded.order.lineIds[1]).promisedFrom, "2026-11-08");
  assert.equal(byLine.get(seeded.order.lineIds[1]).promisedTo, "2026-11-12");
  assert.equal(byLine.get(seeded.order.lineIds[0]).supplierId, seeded.a.supplierId);
  const second = await runAsOrg(orgId, (c) => recordPromisesForOrder(c, orgId, seeded.order.orderId));
  assert.equal(second.created.length, 0, "re-running creates nothing twice");
  assert.equal(second.existing.length, 2);
  await assert.rejects(
    runAsOrg(orgId, (c) => recordPromisesForOrder(c, orgId, randomUUID())),
    (err) => err.code === "order_not_found",
  );
});

test("promises: a line with no supplier offer is skipped with a reason, not guessed", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const seeded = await runAsOrg(orgId, async (c) => {
    const { brandId, storeId } = await seedOrgStore(c, orgId, "skip");
    const { rows: [product] } = await c.query(
      "INSERT INTO products (store_id, brand_id, slug, name, status) VALUES ($1, $2, 'skip-product', 'Skip Product', 'active') RETURNING id",
      [storeId, brandId],
    );
    const { rows: [variant] } = await c.query(
      "INSERT INTO product_variants (product_id, sku, price_minor, currency, status) VALUES ($1, 'SKIP-SKU', 1999, 'USD', 'active') RETURNING id",
      [product.id],
    );
    const order = await seedOrder(c, orgId, storeId, [variant.id], { country: "US" });
    return { order };
  });
  const result = await runAsOrg(orgId, (c) => recordPromisesForOrder(c, orgId, seeded.order.orderId));
  assert.equal(result.created.length, 0);
  assert.equal(result.skipped.length, 1);
  assert.equal(result.skipped[0].reason, "promise_unknown: no_supplier_offer_for_variant");
});

test("promises: recordDelivery stamps on_time on the promised_to boundary and late after it", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const seeded = await runAsOrg(orgId, async (c) => {
    const { brandId, storeId } = await seedOrgStore(c, orgId, "deliver");
    const a = await seedOffer(c, orgId, storeId, brandId, "deliver-a", 5);
    const b = await seedOffer(c, orgId, storeId, brandId, "deliver-b", 5);
    const orderA = await seedOrder(c, orgId, storeId, [a.variantId], { country: "US" });
    const orderB = await seedOrder(c, orgId, storeId, [b.variantId], { country: "US" });
    await recordPromisesForOrder(c, orgId, orderA.orderId);
    await recordPromisesForOrder(c, orgId, orderB.orderId);
    return { orderA, orderB };
  });
  // Promised to 2026-11-16 for both (lead 5 + US max 9 from 2026-11-02).
  const onTime = await runAsOrg(orgId, (c) => recordDelivery(c, orgId, { orderId: seeded.orderA.orderId, deliveredAt: "2026-11-16T09:00:00Z" }));
  assert.equal(onTime.length, 1);
  assert.equal(onTime[0].outcome, "on_time", "delivered on promised_to is on time");
  const late = await runAsOrg(orgId, (c) => recordDelivery(c, orgId, { orderId: seeded.orderB.orderId, deliveredAt: "2026-11-17T09:00:00Z" }));
  assert.equal(late[0].outcome, "late", "delivered one day past promised_to is late");
  await assert.rejects(
    runAsOrg(orgId, (c) => recordDelivery(c, orgId, { orderId: randomUUID(), deliveredAt: "2026-11-16T09:00:00Z" })),
    (err) => err.code === "promise_not_found",
  );
});

test("promises: accuracy aggregates come from real rows, with a null rate when nothing is delivered", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const seeded = await runAsOrg(orgId, async (c) => {
    const { brandId, storeId } = await seedOrgStore(c, orgId, "accuracy");
    const a = await seedOffer(c, orgId, storeId, brandId, "acc-a", 5);
    const b = await seedOffer(c, orgId, storeId, brandId, "acc-b", 5);
    const orderA1 = await seedOrder(c, orgId, storeId, [a.variantId], { country: "US" });
    const orderA2 = await seedOrder(c, orgId, storeId, [a.variantId], { country: "US" });
    const orderB1 = await seedOrder(c, orgId, storeId, [b.variantId], { country: "US" });
    for (const o of [orderA1, orderA2, orderB1]) await recordPromisesForOrder(c, orgId, o.orderId);
    await recordDelivery(c, orgId, { orderId: orderA1.orderId, deliveredAt: "2026-11-12T09:00:00Z" });
    await recordDelivery(c, orgId, { orderId: orderA2.orderId, deliveredAt: "2026-11-20T09:00:00Z" });
    return { a, b, storeId };
  });
  const rows = await runAsOrg(orgId, (c) => getPromiseAccuracy(c, orgId, {}));
  assert.equal(rows.length, 2);
  const rowA = rows.find((r) => r.supplierId === seeded.a.supplierId);
  assert.deepEqual([rowA.promises, rowA.onTime, rowA.late, rowA.pending, rowA.delivered], [2, 1, 1, 0, 2]);
  assert.equal(rowA.onTimeRate, 0.5);
  const rowB = rows.find((r) => r.supplierId === seeded.b.supplierId);
  assert.deepEqual([rowB.promises, rowB.onTime, rowB.late, rowB.pending, rowB.delivered], [1, 0, 0, 1, 0]);
  assert.equal(rowB.onTimeRate, null, "no delivered promises means no rate — never 0 by default");
  const filtered = await runAsOrg(orgId, (c) => getPromiseAccuracy(c, orgId, { supplierId: seeded.a.supplierId }));
  assert.equal(filtered.length, 1);
  assert.equal(filtered[0].supplierId, seeded.a.supplierId);
});

test("promises: recompute flips pending promises from delivered fulfilments only", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const seeded = await runAsOrg(orgId, async (c) => {
    const { brandId, storeId } = await seedOrgStore(c, orgId, "recompute");
    const a = await seedOffer(c, orgId, storeId, brandId, "recomp-a", 5);
    const b = await seedOffer(c, orgId, storeId, brandId, "recomp-b", 5);
    const orderA = await seedOrder(c, orgId, storeId, [a.variantId], { country: "US" });
    const orderB = await seedOrder(c, orgId, storeId, [b.variantId], { country: "US" });
    await recordPromisesForOrder(c, orgId, orderA.orderId);
    await recordPromisesForOrder(c, orgId, orderB.orderId);
    const { rows: [purchase] } = await c.query(
      "INSERT INTO supplier_purchases (order_id, supplier_id, cost_minor, currency) VALUES ($1, $2, 1000, 'USD') RETURNING id",
      [orderA.orderId, a.supplierId],
    );
    const { rows: [fulfilment] } = await c.query(
      "INSERT INTO fulfillments (order_id, supplier_purchase_id, status) VALUES ($1, $2, 'pending') RETURNING id",
      [orderA.orderId, purchase.id],
    );
    // Walk the fulfilment machine pending -> packed -> shipped ->
    // delivered (the trigger enforces every edge).
    await c.query("UPDATE fulfillments SET status = 'packed' WHERE id = $1", [fulfilment.id]);
    await c.query("UPDATE fulfillments SET status = 'shipped' WHERE id = $1", [fulfilment.id]);
    await c.query("UPDATE fulfillments SET status = 'delivered', delivered_at = $2 WHERE id = $1", [fulfilment.id, "2026-11-14T09:00:00Z"]);
    return { orderA, orderB };
  });
  const result = await runAsOrg(orgId, (c) => recomputePromiseOutcomes(c, orgId));
  assert.deepEqual([result.checked, result.updated, result.onTime, result.late], [1, 1, 1, 0]);
  const after = await runAsOrg(orgId, (c) => listPromisesForOrder(c, orgId, seeded.orderA.orderId));
  assert.equal(after[0].outcome, "on_time");
  const stillPending = await runAsOrg(orgId, (c) => listPromisesForOrder(c, orgId, seeded.orderB.orderId));
  assert.equal(stillPending[0].outcome, "pending", "an order with no delivered fulfilment stays pending");
  const again = await runAsOrg(orgId, (c) => recomputePromiseOutcomes(c, orgId));
  assert.deepEqual([again.checked, again.updated], [0, 0], "a second recompute finds nothing pending to flip");
});
