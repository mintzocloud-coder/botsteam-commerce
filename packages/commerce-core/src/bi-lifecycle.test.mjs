import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID, createHash } from "node:crypto";
import { setupTestDb, teardownTestDb, asOrg, hasDb, skipReason } from "./db-setup.mjs";
import {
  LIFECYCLE_STAGES,
  assignLifecycleStage,
  recomputeLifecycle,
  transitionLifecycleStage,
  getLifecycleStage,
  listLifecycleStages,
  requestLifecycleAction,
  decideLifecycleAction,
  executeLifecycleAction,
  cancelLifecycleAction,
  listLifecycleActions,
  computeLifecycleSignals,
  determineLifecycleTarget,
} from "./bi-lifecycle.mjs";

// Wave 0065 lifecycle — real-Postgres tests. Each scenario seeds its
// own org so scenarios cannot leak into each other. Tests run
// serially in file order; run this file alone:
//   TEST_DATABASE_URL=... node --test packages/commerce-core/src/bi-lifecycle.test.mjs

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

// opts: description (null = none), inventory (default 10), primaryOffer.
async function seedProduct(client, orgId, storeId, brandId, slug, opts = {}) {
  const { description = "A fully described widget.", inventory = 10, primaryOffer = false } = opts;
  const { rows: [product] } = await client.query(
    "INSERT INTO products (store_id, brand_id, slug, name, description, status) VALUES ($1, $2, $3, $4, $5, 'active') RETURNING id",
    [storeId, brandId, `${slug}-product`, `${slug} Product`, description],
  );
  const { rows: [variant] } = await client.query(
    "INSERT INTO product_variants (product_id, sku, price_minor, currency, status) VALUES ($1, $2, $3, 'USD', 'active') RETURNING id",
    [product.id, `${slug}-SKU`, 1999],
  );
  const { rows: [quote] } = await client.query(
    "INSERT INTO price_quotes (variant_id, unit_price_minor, currency, valid_from, valid_until) VALUES ($1, 1999, 'USD', now(), now() + interval '1 day') RETURNING id",
    [variant.id],
  );
  if (inventory !== null) {
    await client.query(
      "INSERT INTO inventory_records (org_id, variant_id, location_id, available_quantity, reserved_quantity) VALUES ($1, $2, 'default', $3, 0)",
      [orgId, variant.id, inventory],
    );
  }
  if (primaryOffer) {
    const { rows: [supplier] } = await client.query(
      "INSERT INTO suppliers (org_id, name, adapter) VALUES ($1, $2, 'custom_url') RETURNING id",
      [orgId, `${slug}-supplier`],
    );
    const { rows: [sp] } = await client.query(
      "INSERT INTO supplier_products (supplier_id, supplier_sku, title) VALUES ($1, $2, $3) RETURNING id",
      [supplier.id, `${slug}-SUP-SKU`, `${slug} Supply`],
    );
    await client.query(
      "INSERT INTO supplier_offers (variant_id, supplier_product_id, cost_minor, currency, is_primary, stock_status) VALUES ($1, $2, 1000, 'USD', true, 'in_stock')",
      [variant.id, sp.id],
    );
  }
  return { productId: product.id, variantId: variant.id, quoteId: quote.id };
}

async function seedOrder(client, orgId, storeId, variantId, quoteId, qty, createdAt) {
  const { rows: [cart] } = await client.query(
    "INSERT INTO carts (store_id, session_token_hash, currency, expires_at) VALUES ($1, $2, 'USD', now() + interval '1 day') RETURNING id",
    [storeId, tokenHash(`${randomUUID()}-cart`)],
  );
  const { rows: [checkout] } = await client.query(
    "INSERT INTO checkout_sessions (cart_id, currency, expires_at) VALUES ($1, 'USD', now() + interval '1 hour') RETURNING id",
    [cart.id],
  );
  const totalMinor = qty * 1999;
  const { rows: [cpq] } = await client.query(
    `INSERT INTO checkout_price_quotes (org_id, checkout_id, store_id, currency, country, subtotal_minor, freight_minor, tax_minor, discount_minor, total_minor, expires_at, hash)
     VALUES ($1, $2, $3, 'USD', 'US', $4, 0, 0, 0, $4, now() + interval '1 hour', $5) RETURNING id`,
    [orgId, checkout.id, storeId, totalMinor, tokenHash(`${randomUUID()}-cpq`)],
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
  // 'placed' -> 'paid' is the legal edge; the forecast counts paid orders.
  await client.query("UPDATE merchant_orders SET status = 'paid' WHERE id = $1", [order.id]);
  return { orderId: order.id, lineId: line.id };
}

async function seedPriorForecast(client, orgId, storeId, variantId, forecastUnits) {
  await client.query(
    `INSERT INTO p1_demand_forecasts (org_id, store_id, variant_id, horizon_days, forecast_units, daily_rate, confidence_bps, method, inputs, status)
     VALUES ($1, $2, $3, 30, $4, 0.1, 1000, 'moving_average', '{}'::jsonb, 'active')`,
    [orgId, storeId, variantId, forecastUnits],
  );
}

async function seedStage(client, orgId, storeId, productId, stage) {
  const { rows: [row] } = await client.query(
    `INSERT INTO bi_lifecycle_stages (org_id, store_id, product_id, stage, evidence)
     VALUES ($1, $2, $3, $4, '{}'::jsonb) RETURNING *`,
    [orgId, storeId, productId, stage],
  );
  return row;
}

test("lifecycle: a product with no orders is 'new' with the named rule", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const { productId, storeId } = await runAsOrg(orgId, async (c) => {
    const { brandId, storeId } = await seedOrgStore(c, orgId, "lc-new");
    const p = await seedProduct(c, orgId, storeId, brandId, "lc-new");
    return { ...p, storeId };
  });
  const result = await runAsOrg(orgId, (c) => assignLifecycleStage(c, orgId, storeId, productId, { now: NOW }));
  assert.equal(result.stage, "new");
  assert.equal(result.rule, "new_no_orders");
  assert.equal(result.targetStage, "new");
  assert.equal(result.evidence.ordersTotal, 0);
});

test("lifecycle: rising velocity + forecast up reaches 'growing'", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const ids = await runAsOrg(orgId, async (c) => {
    const { brandId, storeId } = await seedOrgStore(c, orgId, "lc-grow");
    const p = await seedProduct(c, orgId, storeId, brandId, "lc-grow");
    // Earlier half (20d ago): 2 units. Recent half (3d ago): 10 units.
    await seedOrder(c, orgId, storeId, p.variantId, p.quoteId, 2, daysAgo(20));
    await seedOrder(c, orgId, storeId, p.variantId, p.quoteId, 10, daysAgo(3));
    // A low prior forecast, so the fresh forecast reads 'up'.
    await seedPriorForecast(c, orgId, storeId, p.variantId, 1);
    return { ...p, storeId };
  });
  const first = await runAsOrg(orgId, (c) => assignLifecycleStage(c, orgId, ids.storeId, ids.productId, { now: NOW }));
  assert.equal(first.stage, "new", "first assignment is always 'new' (only NULL edge)");
  assert.equal(first.targetStage, "growing");
  assert.equal(first.rule, "growing_rising_forecast_up");
  // The first assign consumed the seeded prior forecast (its fresh
  // forecast is now the prior), so re-seed a low prior before the
  // second assign, or the trend reads 'flat' on unchanged data.
  await runAsOrg(orgId, (c) => seedPriorForecast(c, orgId, ids.storeId, ids.variantId, 1));
  const second = await runAsOrg(orgId, (c) => assignLifecycleStage(c, orgId, ids.storeId, ids.productId, { now: NOW }));
  assert.equal(second.stage, "growing");
  assert.equal(second.evidence.velocityRecent, 10);
  assert.equal(second.evidence.velocityEarlier, 2);
  assert.equal(second.evidence.forecastDirection, "up");
});

test("lifecycle: stable velocity reaches 'mature'", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const ids = await runAsOrg(orgId, async (c) => {
    const { brandId, storeId } = await seedOrgStore(c, orgId, "lc-mat");
    const p = await seedProduct(c, orgId, storeId, brandId, "lc-mat");
    await seedOrder(c, orgId, storeId, p.variantId, p.quoteId, 5, daysAgo(20));
    await seedOrder(c, orgId, storeId, p.variantId, p.quoteId, 5, daysAgo(3));
    return { ...p, storeId };
  });
  await runAsOrg(orgId, (c) => assignLifecycleStage(c, orgId, ids.storeId, ids.productId, { now: NOW }));
  await runAsOrg(orgId, (c) => assignLifecycleStage(c, orgId, ids.storeId, ids.productId, { now: NOW }));
  const third = await runAsOrg(orgId, (c) => assignLifecycleStage(c, orgId, ids.storeId, ids.productId, { now: NOW }));
  assert.equal(third.stage, "mature");
  assert.equal(third.rule, "mature_stable");
});

test("lifecycle: falling velocity reaches 'declining' via the growing shortcut", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const ids = await runAsOrg(orgId, async (c) => {
    const { brandId, storeId } = await seedOrgStore(c, orgId, "lc-dec");
    const p = await seedProduct(c, orgId, storeId, brandId, "lc-dec");
    await seedOrder(c, orgId, storeId, p.variantId, p.quoteId, 10, daysAgo(20));
    await seedOrder(c, orgId, storeId, p.variantId, p.quoteId, 2, daysAgo(3));
    return { ...p, storeId };
  });
  const first = await runAsOrg(orgId, (c) => assignLifecycleStage(c, orgId, ids.storeId, ids.productId, { now: NOW }));
  assert.equal(first.targetStage, "declining");
  assert.equal(first.rule, "declining_velocity_falling");
  assert.equal(first.stage, "new", "first assignment is always 'new'");
  await runAsOrg(orgId, (c) => assignLifecycleStage(c, orgId, ids.storeId, ids.productId, { now: NOW }));
  const third = await runAsOrg(orgId, (c) => assignLifecycleStage(c, orgId, ids.storeId, ids.productId, { now: NOW }));
  assert.equal(third.stage, "declining", "growing -> declining shortcut is used, not growing -> mature");
});

test("lifecycle: declining + low catalog quality reaches 'end_of_life'", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const ids = await runAsOrg(orgId, async (c) => {
    const { brandId, storeId } = await seedOrgStore(c, orgId, "lc-eol");
    // Minimal product: no description, no images, no SEO, no
    // collection, no primary offer -> quality 30 (< 40).
    const p = await seedProduct(c, orgId, storeId, brandId, "lc-eol", { description: null });
    await seedOrder(c, orgId, storeId, p.variantId, p.quoteId, 10, daysAgo(20));
    await seedOrder(c, orgId, storeId, p.variantId, p.quoteId, 2, daysAgo(3));
    await seedStage(c, orgId, storeId, p.productId, "declining");
    return { ...p, storeId };
  });
  const result = await runAsOrg(orgId, (c) => assignLifecycleStage(c, orgId, ids.storeId, ids.productId, { now: NOW }));
  assert.equal(result.stage, "end_of_life");
  assert.equal(result.rule, "eol_declining_low_quality");
  assert.ok(result.evidence.qualityScore < 40, `quality is low (${result.evidence.qualityScore})`);
});

test("lifecycle: dormant product (no sales in window) is declining, not mature", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const ids = await runAsOrg(orgId, async (c) => {
    const { brandId, storeId } = await seedOrgStore(c, orgId, "lc-dor");
    const p = await seedProduct(c, orgId, storeId, brandId, "lc-dor");
    // One old order, 60 days ago — outside the 28-day window.
    await seedOrder(c, orgId, storeId, p.variantId, p.quoteId, 4, daysAgo(60));
    return { ...p, storeId };
  });
  const first = await runAsOrg(orgId, (c) => assignLifecycleStage(c, orgId, ids.storeId, ids.productId, { now: NOW }));
  // Dormant + full-window zero velocity + quality 65 (not low):
  // eol rule fires on zero velocity, so the target is end_of_life.
  assert.equal(first.targetStage, "end_of_life");
  assert.equal(first.rule, "eol_declining_zero_velocity");
});

test("lifecycle: illegal transition (new -> declining) is refused with a named code", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const ids = await runAsOrg(orgId, async (c) => {
    const { brandId, storeId } = await seedOrgStore(c, orgId, "lc-illegal");
    const p = await seedProduct(c, orgId, storeId, brandId, "lc-illegal");
    const stage = await seedStage(c, orgId, storeId, p.productId, "new");
    return { ...p, storeId, stageId: stage.id };
  });
  await assert.rejects(
    runAsOrg(orgId, (c) => transitionLifecycleStage(c, orgId, ids.stageId, "declining")),
    (err) => err.code === "lifecycle_illegal_transition",
  );
  const kept = await runAsOrg(orgId, (c) => getLifecycleStage(c, orgId, ids.storeId, ids.productId));
  assert.equal(kept.stage, "new", "the refused walk changed nothing");
});

test("lifecycle: a declining product that recovers stays put (no backward edge)", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const ids = await runAsOrg(orgId, async (c) => {
    const { brandId, storeId } = await seedOrgStore(c, orgId, "lc-rec");
    const p = await seedProduct(c, orgId, storeId, brandId, "lc-rec", { primaryOffer: true });
    await seedOrder(c, orgId, storeId, p.variantId, p.quoteId, 2, daysAgo(20));
    await seedOrder(c, orgId, storeId, p.variantId, p.quoteId, 10, daysAgo(3));
    await seedPriorForecast(c, orgId, storeId, p.variantId, 1);
    await seedStage(c, orgId, storeId, p.productId, "declining");
    return { ...p, storeId };
  });
  const result = await runAsOrg(orgId, (c) => assignLifecycleStage(c, orgId, ids.storeId, ids.productId, { now: NOW }));
  assert.equal(result.stage, "declining", "no backward edge: recovery does not rewind the stage");
  assert.equal(result.targetStage, "growing");
  assert.match(result.evidence.note, /no backward edge/);
});

test("lifecycle: signals carry named unknowns, never guessed zeros", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const ids = await runAsOrg(orgId, async (c) => {
    const { brandId, storeId } = await seedOrgStore(c, orgId, "lc-unk");
    const p = await seedProduct(c, orgId, storeId, brandId, "lc-unk", { inventory: null });
    await seedOrder(c, orgId, storeId, p.variantId, p.quoteId, 3, daysAgo(3));
    return { ...p, storeId };
  });
  const signals = await runAsOrg(orgId, (c) => computeLifecycleSignals(c, orgId, ids.storeId, ids.productId, { now: NOW }));
  assert.equal(signals.stockoutRateBps, null);
  assert.equal(signals.unknowns.stockoutRate, "no_inventory_rows");
  assert.equal(signals.forecastDirection, null);
  assert.equal(signals.unknowns.forecastDirection, "no_prior_forecast");
});

test("lifecycle: EOL actions need end_of_life; approval gates execution; delist archives", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const ids = await runAsOrg(orgId, async (c) => {
    const { brandId, storeId } = await seedOrgStore(c, orgId, "lc-act");
    const p = await seedProduct(c, orgId, storeId, brandId, "lc-act", { description: null });
    await seedOrder(c, orgId, storeId, p.variantId, p.quoteId, 10, daysAgo(20));
    await seedOrder(c, orgId, storeId, p.variantId, p.quoteId, 2, daysAgo(3));
    await seedStage(c, orgId, storeId, p.productId, "declining");
    return { ...p, storeId };
  });
  // Not EOL yet: requesting is refused.
  await assert.rejects(
    runAsOrg(orgId, (c) => requestLifecycleAction(c, orgId, { storeId: ids.storeId, productId: ids.productId, action: "delist", reason: "too soon" })),
    (err) => err.code === "lifecycle_action_requires_eol",
  );
  await runAsOrg(orgId, (c) => assignLifecycleStage(c, orgId, ids.storeId, ids.productId, { now: NOW }));
  const { action, approvalId } = await runAsOrg(orgId, (c) =>
    requestLifecycleAction(c, orgId, { storeId: ids.storeId, productId: ids.productId, action: "delist", reason: "dead stock, no sales" }));
  assert.equal(action.status, "requested");
  assert.ok(approvalId, "requesting creates an ai_approvals row in the existing flow");
  // Approval gate: execution before approval is refused.
  await assert.rejects(
    runAsOrg(orgId, (c) => executeLifecycleAction(c, orgId, action.id)),
    (err) => err.code === "lifecycle_action_not_approved",
  );
  const decided = await runAsOrg(orgId, (c) => decideLifecycleAction(c, orgId, action.id, "approved", "owner", { approvalId }));
  assert.equal(decided.status, "approved");
  assert.equal(decided.decidedBy, "owner");
  const executed = await runAsOrg(orgId, (c) => executeLifecycleAction(c, orgId, action.id));
  assert.equal(executed.status, "executed");
  assert.equal(executed.productStatus, "archived");
  const { rows: [{ status }] } = await runAsOrg(orgId, (c) =>
    c.query("SELECT status FROM products WHERE id = $1", [ids.productId]));
  assert.equal(status, "archived", "delist archives via the existing product status, it never deletes");
});

test("lifecycle: liquidate has no execution path — named refusal, action stays approved", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const ids = await runAsOrg(orgId, async (c) => {
    const { brandId, storeId } = await seedOrgStore(c, orgId, "lc-liq");
    const p = await seedProduct(c, orgId, storeId, brandId, "lc-liq", { description: null });
    await seedOrder(c, orgId, storeId, p.variantId, p.quoteId, 10, daysAgo(20));
    await seedOrder(c, orgId, storeId, p.variantId, p.quoteId, 2, daysAgo(3));
    await seedStage(c, orgId, storeId, p.productId, "end_of_life");
    return { ...p, storeId };
  });
  const { action, approvalId } = await runAsOrg(orgId, (c) =>
    requestLifecycleAction(c, orgId, { storeId: ids.storeId, productId: ids.productId, action: "liquidate", reason: "clear dead stock" }));
  await runAsOrg(orgId, (c) => decideLifecycleAction(c, orgId, action.id, "approved", "owner", { approvalId }));
  await assert.rejects(
    runAsOrg(orgId, (c) => executeLifecycleAction(c, orgId, action.id)),
    (err) => err.code === "lifecycle_action_not_executable",
  );
  const [kept] = await runAsOrg(orgId, (c) => listLifecycleActions(c, orgId, { productId: ids.productId }));
  assert.equal(kept.status, "approved", "the un-executable action stays approved");
  const { rows: [{ status }] } = await runAsOrg(orgId, (c) =>
    c.query("SELECT status FROM products WHERE id = $1", [ids.productId]));
  assert.equal(status, "active", "nothing was changed on the product");
});

test("lifecycle: rejected action cannot execute; approved action can cancel", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const ids = await runAsOrg(orgId, async (c) => {
    const { brandId, storeId } = await seedOrgStore(c, orgId, "lc-rej");
    const p = await seedProduct(c, orgId, storeId, brandId, "lc-rej");
    await seedStage(c, orgId, storeId, p.productId, "end_of_life");
    return { ...p, storeId };
  });
  const { action, approvalId } = await runAsOrg(orgId, (c) =>
    requestLifecycleAction(c, orgId, { storeId: ids.storeId, productId: ids.productId, action: "return_to_supplier", reason: "supplier take-back" }));
  const decided = await runAsOrg(orgId, (c) => decideLifecycleAction(c, orgId, action.id, "rejected", "owner", { approvalId }));
  assert.equal(decided.status, "rejected");
  await assert.rejects(
    runAsOrg(orgId, (c) => executeLifecycleAction(c, orgId, action.id)),
    (err) => err.code === "lifecycle_action_not_approved",
  );
  // A second, approved action can be cancelled instead of executed.
  const second = await runAsOrg(orgId, (c) =>
    requestLifecycleAction(c, orgId, { storeId: ids.storeId, productId: ids.productId, action: "delist", reason: "second try" }));
  await runAsOrg(orgId, (c) => decideLifecycleAction(c, orgId, second.action.id, "approved", "owner", { approvalId: second.approvalId }));
  const cancelled = await runAsOrg(orgId, (c) => cancelLifecycleAction(c, orgId, second.action.id));
  assert.equal(cancelled.status, "cancelled");
});

test("lifecycle: recomputeLifecycle covers the whole store", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const ids = await runAsOrg(orgId, async (c) => {
    const { brandId, storeId } = await seedOrgStore(c, orgId, "lc-rec2");
    const a = await seedProduct(c, orgId, storeId, brandId, "lc-rec2a");
    const b = await seedProduct(c, orgId, storeId, brandId, "lc-rec2b");
    return { storeId, a, b };
  });
  const result = await runAsOrg(orgId, (c) => recomputeLifecycle(c, orgId, { storeId: ids.storeId, now: NOW }));
  assert.equal(result.recomputed, 2);
  assert.equal(result.stages.new, 2);
  assert.deepEqual(Object.keys(result.stages).sort(), [...LIFECYCLE_STAGES].sort());
  const stages = await runAsOrg(orgId, (c) => listLifecycleStages(c, orgId, { storeId: ids.storeId }));
  assert.equal(stages.length, 2);
});

test("lifecycle: determineLifecycleTarget is pure and rule-named", { skip: !hasDb && skipReason }, async () => {
  assert.deepEqual(determineLifecycleTarget({ ordersTotal: 0 }), { target: "new", rule: "new_no_orders" });
  assert.deepEqual(
    determineLifecycleTarget({ ordersTotal: 5, velocityEarlier: 2, velocityRecent: 10, velocityChangeBps: 4000, forecastDirection: "up", returnRateBps: 0, qualityScore: 80 }),
    { target: "growing", rule: "growing_rising_forecast_up" },
  );
  assert.deepEqual(
    determineLifecycleTarget({ ordersTotal: 5, velocityEarlier: 10, velocityRecent: 2, velocityChangeBps: -8000, forecastDirection: "down", returnRateBps: 0, qualityScore: 80 }),
    { target: "declining", rule: "declining_velocity_falling" },
  );
  assert.deepEqual(
    determineLifecycleTarget({ ordersTotal: 5, velocityEarlier: 5, velocityRecent: 5, velocityChangeBps: 0, forecastDirection: "flat", returnRateBps: 2000, qualityScore: 80 }),
    { target: "declining", rule: "declining_return_rate_high" },
  );
});
