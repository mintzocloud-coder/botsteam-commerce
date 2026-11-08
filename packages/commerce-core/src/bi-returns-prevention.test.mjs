import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID, createHash } from "node:crypto";
import { setupTestDb, teardownTestDb, asOrg, hasDb, skipReason } from "./db-setup.mjs";
import {
  PREVENTION_RATE_THRESHOLD_BPS,
  MIN_ORDERS_FOR_RECOMMENDATION,
  MIN_RETURNS_FOR_RECOMMENDATION,
  REASON_RECOMMENDATIONS,
  computeProductReturnRate,
  computeReturnRates,
  generatePreventionRecommendations,
  decideRecommendation,
  listRecommendations,
  recomputeReturnsPrevention,
} from "./bi-returns-prevention.mjs";
import { RETURN_REASONS } from "./cx-returns.mjs";

// Wave 0065 returns prevention — real-Postgres tests. Each scenario
// seeds its own org. Run alone:
//   TEST_DATABASE_URL=... node --test packages/commerce-core/src/bi-returns-prevention.test.mjs

let ctx;
const NOW = new Date();
const daysAgo = (n) => new Date(NOW.getTime() - n * 24 * 3600 * 1000).toISOString();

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

async function seedOrgStore(client, orgId, slug) {
  await client.query("INSERT INTO organizations (id, slug, name) VALUES ($1, $2, $3)", [orgId, slug, `${slug} Org`]);
  const { rows: [brand] } = await client.query(
    "INSERT INTO brands (org_id, slug, name) VALUES ($1, $2, $3) RETURNING id",
    [orgId, `${slug}-brand`, `${slug} Brand`],
  );
  const { rows: [store] } = await client.query(
    "INSERT INTO stores (org_id, brand_id, slug, name, default_currency, default_country) VALUES ($1, $2, $3, $4, 'USD', 'US') RETURNING id",
    [orgId, brand.id, `${slug}-store`, `${slug} Store`],
  );
  return { brandId: brand.id, storeId: store.id };
}

async function seedProduct(client, storeId, brandId, slug) {
  const { rows: [product] } = await client.query(
    "INSERT INTO products (store_id, brand_id, slug, name, description, status) VALUES ($1, $2, $3, $4, $5, 'active') RETURNING id",
    [storeId, brandId, `${slug}-product`, `${slug} Product`, "A product."],
  );
  const { rows: [variant] } = await client.query(
    "INSERT INTO product_variants (product_id, sku, price_minor, currency, status) VALUES ($1, $2, $3, 'USD', 'active') RETURNING id",
    [product.id, `${slug}-SKU`, 1999],
  );
  const { rows: [quote] } = await client.query(
    "INSERT INTO price_quotes (variant_id, unit_price_minor, currency, valid_from, valid_until) VALUES ($1, 1999, 'USD', now(), now() + interval '1 day') RETURNING id",
    [variant.id],
  );
  return { productId: product.id, variantId: variant.id, quoteId: quote.id };
}

async function seedOrder(client, orgId, storeId, variantId, quoteId, qty, createdAt) {
  const { rows: [cart] } = await client.query(
    "INSERT INTO carts (store_id, session_token_hash, currency, expires_at) VALUES ($1, $2, 'USD', now() + interval '1 day') RETURNING id",
    [storeId, tokenHash(randomUUID())],
  );
  const { rows: [checkout] } = await client.query(
    "INSERT INTO checkout_sessions (cart_id, currency, expires_at) VALUES ($1, 'USD', now() + interval '1 hour') RETURNING id",
    [cart.id],
  );
  const { rows: [cpq] } = await client.query(
    `INSERT INTO checkout_price_quotes (org_id, checkout_id, store_id, currency, country, subtotal_minor, freight_minor, tax_minor, discount_minor, total_minor, expires_at, hash)
     VALUES ($1, $2, $3, 'USD', 'US', $4, 0, 0, 0, $4, now() + interval '1 hour', $5) RETURNING id`,
    [orgId, checkout.id, storeId, qty * 1999, tokenHash(randomUUID())],
  );
  const { rows: [seq] } = await client.query("SELECT nextval('order_number_seq') AS n");
  const { rows: [order] } = await client.query(
    `INSERT INTO merchant_orders (store_id, checkout_id, order_number, status, currency, freight_minor, tax_minor, discount_minor, price_quote_id, created_at, updated_at)
     VALUES ($1, $2, $3, 'placed', 'USD', 0, 0, 0, $4, $5, $5) RETURNING id`,
    [storeId, checkout.id, `ORD-${randomUUID().slice(0, 8)}-${seq.n}`, cpq.id, createdAt],
  );
  const { rows: [line] } = await client.query(
    "INSERT INTO merchant_order_lines (order_id, variant_id, quote_id, quantity, unit_price_minor, currency) VALUES ($1, $2, $3, $4, 1999, 'USD') RETURNING id",
    [order.id, variantId, quoteId, qty],
  );
  return { orderId: order.id, lineId: line.id };
}

async function seedReturn(client, orgId, orderId, lineId, reasonKey, qty, createdAt) {
  const { rows: [{ n }] } = await client.query("SELECT nextval('cx_rma_number_seq') AS n");
  const { rows: [req] } = await client.query(
    `INSERT INTO return_requests (order_id, reason, reason_key, rma_number, requested_by, created_at, updated_at)
     VALUES ($1, $2, $3, $4, 'customer', $5, $5) RETURNING id`,
    [orderId, `Returned: ${reasonKey}`, reasonKey, `RMA-${String(n).padStart(6, "0")}`, createdAt],
  );
  await client.query(
    "INSERT INTO return_request_lines (org_id, return_request_id, merchant_order_line_id, quantity, reason_key) VALUES ($1, $2, $3, $4, $5)",
    [orgId, req.id, lineId, qty, reasonKey],
  );
  return req.id;
}

test("returns: taxonomy is the 8 canonical reasons, no inventions", () => {
  assert.deepEqual(
    RETURN_REASONS.map((r) => r.reasonKey),
    ["defective", "wrong_item", "size_fit", "not_as_described", "late_delivery", "changed_mind", "damaged_in_transit", "other"],
  );
  assert.equal(Object.keys(REASON_RECOMMENDATIONS).length, 8);
  for (const reason of RETURN_REASONS) assert.ok(REASON_RECOMMENDATIONS[reason.reasonKey], `${reason.reasonKey} has a named action`);
  assert.equal(PREVENTION_RATE_THRESHOLD_BPS, 1000);
  assert.equal(MIN_ORDERS_FOR_RECOMMENDATION, 5);
  assert.equal(MIN_RETURNS_FOR_RECOMMENDATION, 2);
});

test("returns: per-product/per-reason rate math in bps", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const ids = await runAsOrg(orgId, async (c) => {
    const { brandId, storeId } = await seedOrgStore(c, orgId, "rp-math");
    const p = await seedProduct(c, storeId, brandId, "rp-math");
    // 10 units ordered; 2 returned size_fit, 1 defective.
    const orders = [];
    for (let i = 0; i < 10; i++) orders.push(await seedOrder(c, orgId, storeId, p.variantId, p.quoteId, 1, daysAgo(5)));
    await seedReturn(c, orgId, orders[0].orderId, orders[0].lineId, "size_fit", 1, daysAgo(4));
    await seedReturn(c, orgId, orders[1].orderId, orders[1].lineId, "size_fit", 1, daysAgo(4));
    await seedReturn(c, orgId, orders[2].orderId, orders[2].lineId, "defective", 1, daysAgo(4));
    return { ...p, storeId };
  });
  const rate = await runAsOrg(orgId, (c) => computeProductReturnRate(c, orgId, ids.storeId, ids.productId, { now: NOW }));
  assert.equal(rate.ordersCount, 10);
  assert.equal(rate.returnsCount, 3);
  assert.equal(rate.rateBps, 3000);
  const { products } = await runAsOrg(orgId, (c) => computeReturnRates(c, orgId, { storeId: ids.storeId, now: NOW }));
  const [productRow, storeRow] = products;
  assert.equal(productRow.productId, ids.productId);
  const sizeFit = productRow.reasons.find((r) => r.reason === "size_fit");
  assert.equal(sizeFit.returnsCount, 2);
  assert.equal(sizeFit.rateBps, 2000);
  const defective = productRow.reasons.find((r) => r.reason === "defective");
  assert.equal(defective.rateBps, 1000);
  const changedMind = productRow.reasons.find((r) => r.reason === "changed_mind");
  assert.equal(changedMind.returnsCount, 0);
  assert.equal(changedMind.rateBps, 0);
  assert.equal(storeRow.productId, null, "store-level totals are included with a null product");
  assert.equal(storeRow.ordersCount, 10);
});

test("returns: no orders means a null rate with a named reason, never 0", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const ids = await runAsOrg(orgId, async (c) => {
    const { brandId, storeId } = await seedOrgStore(c, orgId, "rp-none");
    const p = await seedProduct(c, storeId, brandId, "rp-none");
    return { ...p, storeId };
  });
  const rate = await runAsOrg(orgId, (c) => computeProductReturnRate(c, orgId, ids.storeId, ids.productId, { now: NOW }));
  assert.equal(rate.rateBps, null);
  assert.equal(rate.reason, "no_orders_in_window");
});

test("returns: recommendations fire above threshold with the named action; below-threshold reasons stay silent", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const ids = await runAsOrg(orgId, async (c) => {
    const { brandId, storeId } = await seedOrgStore(c, orgId, "rp-gen");
    const p = await seedProduct(c, storeId, brandId, "rp-gen");
    const orders = [];
    for (let i = 0; i < 10; i++) orders.push(await seedOrder(c, orgId, storeId, p.variantId, p.quoteId, 1, daysAgo(5)));
    await seedReturn(c, orgId, orders[0].orderId, orders[0].lineId, "size_fit", 1, daysAgo(4));
    await seedReturn(c, orgId, orders[1].orderId, orders[1].lineId, "size_fit", 1, daysAgo(4));
    await seedReturn(c, orgId, orders[2].orderId, orders[2].lineId, "defective", 1, daysAgo(4));
    await seedReturn(c, orgId, orders[3].orderId, orders[3].lineId, "defective", 1, daysAgo(4));
    return { ...p, storeId };
  });
  const gen = await runAsOrg(orgId, (c) => generatePreventionRecommendations(c, orgId, { storeId: ids.storeId, now: NOW }));
  // size_fit 20% and defective 20%, each at product level and at
  // store level: 4 rows.
  assert.equal(gen.created, 4, `expected 4 rows, got ${gen.created}`);
  const recs = await runAsOrg(orgId, (c) => listRecommendations(c, orgId, { storeId: ids.storeId }));
  const sizeFit = recs.find((r) => r.reason === "size_fit" && r.productId === ids.productId);
  assert.ok(sizeFit, "size_fit recommendation exists for the product");
  assert.equal(sizeFit.status, "open");
  assert.equal(sizeFit.rateBps, 2000);
  assert.equal(sizeFit.recommendation, REASON_RECOMMENDATIONS.size_fit);
  const defective = recs.find((r) => r.reason === "defective" && r.productId === ids.productId);
  assert.equal(defective.rateBps, 2000);
  assert.ok(!recs.some((r) => r.reason === "changed_mind"), "a 0% reason gets no recommendation");
  // Regenerating with the same data updates, never duplicates.
  const gen2 = await runAsOrg(orgId, (c) => generatePreventionRecommendations(c, orgId, { storeId: ids.storeId, now: NOW }));
  assert.equal(gen2.created, 0);
  assert.equal(gen2.updated, gen.created);
  const recs2 = await runAsOrg(orgId, (c) => listRecommendations(c, orgId, { storeId: ids.storeId }));
  assert.equal(recs2.length, recs.length);
});

test("returns: tiny samples never produce a recommendation", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const ids = await runAsOrg(orgId, async (c) => {
    const { brandId, storeId } = await seedOrgStore(c, orgId, "rp-tiny");
    const p = await seedProduct(c, storeId, brandId, "rp-tiny");
    // 2 orders, 1 returned = 50% — but below MIN_ORDERS (5).
    const orders = [];
    for (let i = 0; i < 2; i++) orders.push(await seedOrder(c, orgId, storeId, p.variantId, p.quoteId, 1, daysAgo(5)));
    await seedReturn(c, orgId, orders[0].orderId, orders[0].lineId, "defective", 1, daysAgo(4));
    return { ...p, storeId };
  });
  const gen = await runAsOrg(orgId, (c) => generatePreventionRecommendations(c, orgId, { storeId: ids.storeId, now: NOW }));
  assert.equal(gen.created, 0);
  assert.deepEqual(await runAsOrg(orgId, (c) => listRecommendations(c, orgId, { storeId: ids.storeId })), []);
});

test("returns: decideRecommendation walks the machine; illegal edges are refused", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const ids = await runAsOrg(orgId, async (c) => {
    const { brandId, storeId } = await seedOrgStore(c, orgId, "rp-dec");
    const p = await seedProduct(c, storeId, brandId, "rp-dec");
    const orders = [];
    for (let i = 0; i < 10; i++) orders.push(await seedOrder(c, orgId, storeId, p.variantId, p.quoteId, 1, daysAgo(5)));
    await seedReturn(c, orgId, orders[0].orderId, orders[0].lineId, "defective", 1, daysAgo(4));
    await seedReturn(c, orgId, orders[1].orderId, orders[1].lineId, "defective", 1, daysAgo(4));
    return { ...p, storeId };
  });
  await runAsOrg(orgId, (c) => generatePreventionRecommendations(c, orgId, { storeId: ids.storeId, now: NOW }));
  const [rec] = await runAsOrg(orgId, (c) => listRecommendations(c, orgId, { storeId: ids.storeId, productId: ids.productId }));
  // open -> implemented is illegal (must accept first).
  await assert.rejects(
    runAsOrg(orgId, (c) => decideRecommendation(c, orgId, rec.id, "implemented")),
    (err) => err.code === "returns_recommendation_illegal_transition",
  );
  const accepted = await runAsOrg(orgId, (c) => decideRecommendation(c, orgId, rec.id, "accepted"));
  assert.equal(accepted.status, "accepted");
  const implemented = await runAsOrg(orgId, (c) => decideRecommendation(c, orgId, rec.id, "implemented"));
  assert.equal(implemented.status, "implemented");
  // A decided row is never overwritten by regeneration.
  const gen = await runAsOrg(orgId, (c) => generatePreventionRecommendations(c, orgId, { storeId: ids.storeId, now: NOW }));
  assert.equal(gen.skipped, 1, "the implemented row is skipped, not overwritten");
  const [kept] = await runAsOrg(orgId, (c) => listRecommendations(c, orgId, { storeId: ids.storeId, productId: ids.productId }));
  assert.equal(kept.status, "implemented");
});

test("returns: dismissed recommendation is terminal", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const ids = await runAsOrg(orgId, async (c) => {
    const { brandId, storeId } = await seedOrgStore(c, orgId, "rp-dis");
    const p = await seedProduct(c, storeId, brandId, "rp-dis");
    const orders = [];
    for (let i = 0; i < 10; i++) orders.push(await seedOrder(c, orgId, storeId, p.variantId, p.quoteId, 1, daysAgo(5)));
    await seedReturn(c, orgId, orders[0].orderId, orders[0].lineId, "late_delivery", 1, daysAgo(4));
    await seedReturn(c, orgId, orders[1].orderId, orders[1].lineId, "late_delivery", 1, daysAgo(4));
    return { ...p, storeId };
  });
  await runAsOrg(orgId, (c) => generatePreventionRecommendations(c, orgId, { storeId: ids.storeId, now: NOW }));
  const [rec] = await runAsOrg(orgId, (c) => listRecommendations(c, orgId, { storeId: ids.storeId, productId: ids.productId }));
  const dismissed = await runAsOrg(orgId, (c) => decideRecommendation(c, orgId, rec.id, "dismissed"));
  assert.equal(dismissed.status, "dismissed");
  await assert.rejects(
    runAsOrg(orgId, (c) => decideRecommendation(c, orgId, rec.id, "accepted")),
    (err) => err.code === "returns_recommendation_illegal_transition",
  );
});

test("returns: recomputeReturnsPrevention is the scheduler job function", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const ids = await runAsOrg(orgId, async (c) => {
    const { brandId, storeId } = await seedOrgStore(c, orgId, "rp-job");
    const p = await seedProduct(c, storeId, brandId, "rp-job");
    const orders = [];
    for (let i = 0; i < 10; i++) orders.push(await seedOrder(c, orgId, storeId, p.variantId, p.quoteId, 1, daysAgo(5)));
    await seedReturn(c, orgId, orders[0].orderId, orders[0].lineId, "size_fit", 1, daysAgo(4));
    await seedReturn(c, orgId, orders[1].orderId, orders[1].lineId, "size_fit", 1, daysAgo(4));
    return { ...p, storeId };
  });
  const result = await runAsOrg(orgId, (c) => recomputeReturnsPrevention(c, orgId, { storeId: ids.storeId, now: NOW }));
  assert.equal(result.productsRated, 2, "one product row + one store-level row");
  assert.ok(result.created >= 2);
});
