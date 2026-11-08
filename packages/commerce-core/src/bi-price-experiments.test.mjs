// Real-Postgres tests for the Wave 0065 price-experiments engine
// (bi-price-experiments.mjs): price A vs B on the Experimentation
// Lab's mechanics, margin (never revenue alone) as the deciding
// metric, the conclude-time floor guardrail, and winner
// application only through the AI Manager approval + action-plan
// price-change path.
//
//   TEST_DATABASE_URL=postgres://commerce_test:commerce_test@localhost:5432/commerce_test_b65e node --test packages/commerce-core/src/bi-price-experiments.test.mjs
//
// Test files run serially because every file resets the same
// disposable database. DO NOT run concurrently with other
// DB-backed suites: setupTestDb drops every table.
//
// Margin setup: variant cost 1000 INR, policy margin floor 10%
// (floor 1100). Price A 1500 (margin 500/order), price B 1800
// (margin 800/order). Every recorded conversion is a real paid
// order at that arm's price, captured with a zero-fee settlement
// line, so computeOrderMargin is complete for every attached
// order.
import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID, createHash } from "node:crypto";
import { setupTestDb, teardownTestDb, asOrg, hasDb, skipReason } from "./db-setup.mjs";
import { setPolicy, requestApproval, decideApproval } from "./ai-manager.mjs";
import {
  createPriceExperiment,
  startPriceExperiment,
  cancelPriceExperiment,
  discardPriceExperiment,
  getPriceExperiment,
  listPriceExperiments,
  recordPriceOutcome,
  concludePriceExperiment,
  requestApplyApproval,
  applyPriceExperimentWinner,
} from "./bi-price-experiments.mjs";

let ctx;
const TS = "2026-11-08T10:00:00Z";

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

async function seedOrgStore(client, orgId, slug, currency = "INR") {
  await client.query("INSERT INTO organizations (id, slug, name) VALUES ($1, $2, $3)", [orgId, slug, `${slug} Org`]);
  const { rows: [brand] } = await client.query(
    "INSERT INTO brands (org_id, slug, name) VALUES ($1, $2, $3) RETURNING id",
    [orgId, `${slug}-brand`, `${slug} Brand`],
  );
  const { rows: [store] } = await client.query(
    "INSERT INTO stores (org_id, brand_id, slug, name, default_currency, default_country) VALUES ($1, $2, $3, $4, $5, 'IN') RETURNING id",
    [orgId, brand.id, `${slug}-store`, `${slug} Store`, currency],
  );
  return { brandId: brand.id, storeId: store.id };
}

async function seedVariantWithCost(client, orgId, storeId, brandId, slug, priceMinor, costMinor, currency = "INR") {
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
  const { rows: [supplier] } = await client.query(
    "INSERT INTO suppliers (org_id, name, adapter) VALUES ($1, $2, 'custom_url') RETURNING id",
    [orgId, `${slug} Supplier`],
  );
  const { rows: [sProduct] } = await client.query(
    "INSERT INTO supplier_products (supplier_id, supplier_sku, title) VALUES ($1, $2, $3) RETURNING id",
    [supplier.id, `${slug}-SUP-SKU`, `${slug} Supplier Product`],
  );
  const { rows: [offer] } = await client.query(
    "INSERT INTO supplier_offers (variant_id, supplier_product_id, cost_minor, currency, is_primary) VALUES ($1, $2, $3, $4, true) RETURNING id",
    [variant.id, sProduct.id, costMinor, currency],
  );
  return { productId: product.id, variantId: variant.id, quoteId: quote.id, offerId: offer.id };
}

async function seedVariantNoOffer(client, storeId, brandId, slug, priceMinor, currency = "INR") {
  const { rows: [product] } = await client.query(
    "INSERT INTO products (store_id, brand_id, slug, name, status) VALUES ($1, $2, $3, $4, 'active') RETURNING id",
    [storeId, brandId, `${slug}-product`, `${slug} Product`],
  );
  const { rows: [variant] } = await client.query(
    "INSERT INTO product_variants (product_id, sku, price_minor, currency, status) VALUES ($1, $2, $3, $4, 'active') RETURNING id",
    [product.id, `${slug}-SKU`, priceMinor, currency],
  );
  return { productId: product.id, variantId: variant.id };
}

// One real paid order at unitPrice, captured, with a zero-fee
// settlement line — so computeOrderMargin is complete.
async function seedPaidOrder(client, { orgId, storeId, slug, variantId, quoteId, unitPrice, currency = "INR" }) {
  const { rows: [cart] } = await client.query(
    "INSERT INTO carts (store_id, session_token_hash, currency, expires_at) VALUES ($1, $2, $3, now() + interval '1 day') RETURNING id",
    [storeId, tokenHash(`${slug}-cart`), currency],
  );
  const { rows: [checkout] } = await client.query(
    "INSERT INTO checkout_sessions (cart_id, currency, expires_at) VALUES ($1, $2, now() + interval '1 hour') RETURNING id",
    [cart.id, currency],
  );
  const { rows: [cpq] } = await client.query(
    `INSERT INTO checkout_price_quotes (org_id, checkout_id, store_id, currency, country, subtotal_minor, freight_minor, tax_minor, discount_minor, total_minor, expires_at, hash)
     VALUES ($1, $2, $3, $4, 'IN', $5, 0, 0, 0, $5, now() + interval '1 hour', $6) RETURNING id`,
    [orgId, checkout.id, storeId, currency, unitPrice, tokenHash(`${slug}-cpq`)],
  );
  const { rows: [seq] } = await client.query("SELECT nextval('order_number_seq') AS n");
  const { rows: [order] } = await client.query(
    `INSERT INTO merchant_orders (store_id, checkout_id, order_number, status, currency, freight_minor, tax_minor, discount_minor, price_quote_id, created_at, updated_at)
     VALUES ($1, $2, $3, 'placed', $4, 0, 0, 0, $5, $6, $6) RETURNING id`,
    [storeId, checkout.id, `ORD-${slug}-${seq.n}`, currency, cpq.id, TS],
  );
  await client.query(
    "INSERT INTO merchant_order_lines (order_id, variant_id, quote_id, quantity, unit_price_minor, currency) VALUES ($1, $2, $3, 1, $4, $5)",
    [order.id, variantId, quoteId, unitPrice, currency],
  );
  const { rows: [intent] } = await client.query(
    "INSERT INTO payment_intents (order_id, provider, amount_minor, currency, status) VALUES ($1, 'stripe', $2, $3, 'created') RETURNING id",
    [order.id, unitPrice, currency],
  );
  await client.query("UPDATE payment_intents SET status = 'processing' WHERE id = $1", [intent.id]);
  await client.query("UPDATE payment_intents SET status = 'succeeded' WHERE id = $1", [intent.id]);
  const eventRef = `evt-${slug}`;
  await client.query(
    `INSERT INTO payment_events (payment_intent_id, event_type, provider_event_id, amount_minor, currency, received_at, created_at)
     VALUES ($1, 'captured', $2, $3, $4, $5, $5)`,
    [intent.id, eventRef, unitPrice, currency, TS],
  );
  const { rows: [batch] } = await client.query(
    `INSERT INTO settlement_batches (org_id, provider, batch_id, range_start, range_end, currency, captured_minor, refunded_minor, fees_minor, payout_minor, settlement_count)
     VALUES ($1, 'stripe', $2, '2026-11-08', '2026-11-09', $3, $4, 0, 0, $4, 1) RETURNING id`,
    [orgId, `batch-${slug}`, currency, unitPrice],
  );
  await client.query(
    "INSERT INTO settlement_lines (batch_id, org_id, ref_type, ref, amount_minor, fee_minor) VALUES ($1, $2, 'capture', $3, $4, 0)",
    [batch.id, orgId, eventRef, unitPrice],
  );
  return order.id;
}

async function seedScenario(orgId, slug, { authorityMode = "bounded_autonomy" } = {}) {
  let storeId;
  let variant;
  await runAsOrg(orgId, async (c) => {
    const seeded = await seedOrgStore(c, orgId, slug);
    storeId = seeded.storeId;
    variant = await seedVariantWithCost(c, orgId, storeId, seeded.brandId, slug, 1500, 1000);
    await setPolicy(c, orgId, { authorityMode, marginFloorBps: 1000, dailyAdBudgetMinor: 0 });
  });
  return { storeId, variant };
}

async function seedOrdersForArms(orgId, storeId, variant, slug, { aCount, bCount }) {
  const aOrders = [];
  const bOrders = [];
  await runAsOrg(orgId, async (c) => {
    for (let i = 0; i < aCount; i++) {
      aOrders.push(await seedPaidOrder(c, { orgId, storeId, slug: `${slug}-a${i}`, variantId: variant.variantId, quoteId: variant.quoteId, unitPrice: 1500 }));
    }
    for (let i = 0; i < bCount; i++) {
      bOrders.push(await seedPaidOrder(c, { orgId, storeId, slug: `${slug}-b${i}`, variantId: variant.variantId, quoteId: variant.quoteId, unitPrice: 1800 }));
    }
  });
  return { aOrders, bOrders };
}

async function runExperimentToConcluded(orgId, storeId, variant, slug, { aVisitors = 120, aConversions = 12, bVisitors = 120, bConversions = 10 } = {}) {
  const { aOrders, bOrders } = await seedOrdersForArms(orgId, storeId, variant, slug, { aCount: aConversions, bCount: bConversions });
  let experiment;
  await runAsOrg(orgId, async (c) => {
    experiment = await createPriceExperiment(c, orgId, { storeId, variantId: variant.variantId, priceAMinor: 1500, priceBMinor: 1800, currency: "INR" });
    await startPriceExperiment(c, orgId, experiment.id);
    await recordPriceOutcome(c, orgId, experiment.id, { variant: "a", visitors: aVisitors, conversions: aConversions, revenueMinor: aConversions * 1500, orderIds: aOrders });
    await recordPriceOutcome(c, orgId, experiment.id, { variant: "b", visitors: bVisitors, conversions: bConversions, revenueMinor: bConversions * 1800, orderIds: bOrders });
    experiment = await concludePriceExperiment(c, orgId, experiment.id);
  });
  return experiment;
}

test("price experiments: create validates prices and the margin floor at creation", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const { storeId, variant } = await seedScenario(orgId, "px-create");
  await assert.rejects(
    runAsOrg(orgId, async (c) => { await createPriceExperiment(c, orgId, { storeId, variantId: variant.variantId, priceAMinor: 1000, priceBMinor: 1800, currency: "INR" }); }),
    (err) => err.code === "margin_floor_violated",
  );
  await assert.rejects(
    runAsOrg(orgId, async (c) => { await createPriceExperiment(c, orgId, { storeId, variantId: variant.variantId, priceAMinor: 1500, priceBMinor: 1099, currency: "INR" }); }),
    (err) => err.code === "margin_floor_violated",
  );
  await assert.rejects(
    runAsOrg(orgId, async (c) => { await createPriceExperiment(c, orgId, { storeId, variantId: variant.variantId, priceAMinor: 1500, priceBMinor: 1500, currency: "INR" }); }),
    (err) => err.code === "price_experiment_same_price",
  );
  await assert.rejects(
    runAsOrg(orgId, async (c) => { await createPriceExperiment(c, orgId, { storeId, variantId: variant.variantId, priceAMinor: 0, priceBMinor: 1800, currency: "INR" }); }),
    (err) => err.code === "price_experiment_bad_price",
  );
  await assert.rejects(
    runAsOrg(orgId, async (c) => { await createPriceExperiment(c, orgId, { storeId, variantId: variant.variantId, priceAMinor: 1500, priceBMinor: 1800, currency: "USD" }); }),
    (err) => err.code === "price_experiment_currency_mismatch",
  );
  let created;
  await runAsOrg(orgId, async (c) => {
    created = await createPriceExperiment(c, orgId, { storeId, variantId: variant.variantId, priceAMinor: 1500, priceBMinor: 1800, currency: "INR" });
  });
  assert.equal(created.status, "draft");
  assert.equal(created.floor_checked, false);
  assert.equal(created.winner, null);
});

test("price experiments: a variant with no primary offer refuses creation — the floor is unknown, never guessed", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  let storeId;
  let variant;
  await runAsOrg(orgId, async (c) => {
    const seeded = await seedOrgStore(c, orgId, "px-nooffer");
    storeId = seeded.storeId;
    variant = await seedVariantNoOffer(c, storeId, seeded.brandId, "px-nooffer", 1500);
    await setPolicy(c, orgId, { authorityMode: "bounded_autonomy", marginFloorBps: 1000, dailyAdBudgetMinor: 0 });
  });
  await assert.rejects(
    runAsOrg(orgId, async (c) => { await createPriceExperiment(c, orgId, { storeId, variantId: variant.variantId, priceAMinor: 1500, priceBMinor: 1800, currency: "INR" }); }),
    (err) => err.code === "margin_floor_unknown",
  );
});

test("price experiments: outcomes need a running experiment, and the winner is by margin per visitor", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const { storeId, variant } = await seedScenario(orgId, "px-winner");
  let experiment;
  await runAsOrg(orgId, async (c) => {
    experiment = await createPriceExperiment(c, orgId, { storeId, variantId: variant.variantId, priceAMinor: 1500, priceBMinor: 1800, currency: "INR" });
  });
  await assert.rejects(
    runAsOrg(orgId, async (c) => { await recordPriceOutcome(c, orgId, experiment.id, { variant: "a", visitors: 10, conversions: 1 }); }),
    (err) => err.code === "price_experiment_not_running",
  );
  await assert.rejects(
    runAsOrg(orgId, async (c) => { await concludePriceExperiment(c, orgId, experiment.id); }),
    (err) => err.code === "price_experiment_not_running",
  );
  await runAsOrg(orgId, async (c) => { await startPriceExperiment(c, orgId, experiment.id); });
  const { aOrders, bOrders } = await seedOrdersForArms(orgId, storeId, variant, "px-winner", { aCount: 12, bCount: 10 });
  let armA;
  let armB;
  await runAsOrg(orgId, async (c) => {
    armA = await recordPriceOutcome(c, orgId, experiment.id, { variant: "a", visitors: 120, conversions: 12, revenueMinor: 18000, orderIds: aOrders });
    armB = await recordPriceOutcome(c, orgId, experiment.id, { variant: "b", visitors: 120, conversions: 10, revenueMinor: 18000, orderIds: bOrders });
  });
  // A: 12 orders x 500 margin = 6000 (50/visitor). B: 10 x 800 = 8000 (66.67/visitor).
  // B wins on margin even though A converted more often and revenue tied.
  assert.equal(armA.marginMinor, 6000);
  assert.equal(armA.marginKnown, true);
  assert.equal(armB.marginMinor, 8000);
  let concluded;
  await runAsOrg(orgId, async (c) => { concluded = await concludePriceExperiment(c, orgId, experiment.id); });
  assert.equal(concluded.status, "concluded");
  assert.equal(concluded.winner, "b");
  assert.equal(concluded.floor_checked, true);
  assert.equal(concluded.results.winnerReason, "higher_margin_per_visitor");
  assert.equal(concluded.results.enoughSamples, true);
  assert.equal(concluded.results.floorCheck.passes, true);
  assert.equal(concluded.results.floorCheck.floorPriceMinor, 1100);
});

test("price experiments: too few samples names no winner, and unknown margin names no winner", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const { storeId, variant } = await seedScenario(orgId, "px-few");
  // Too few samples.
  let thin;
  await runAsOrg(orgId, async (c) => {
    thin = await createPriceExperiment(c, orgId, { storeId, variantId: variant.variantId, priceAMinor: 1500, priceBMinor: 1800, currency: "INR" });
    await startPriceExperiment(c, orgId, thin.id);
    await recordPriceOutcome(c, orgId, thin.id, { variant: "a", visitors: 50, conversions: 5, revenueMinor: 7500 });
    await recordPriceOutcome(c, orgId, thin.id, { variant: "b", visitors: 50, conversions: 5, revenueMinor: 9000 });
    thin = await concludePriceExperiment(c, orgId, thin.id);
  });
  assert.equal(thin.status, "concluded");
  assert.equal(thin.winner, null);
  assert.equal(thin.results.winnerReason, "too_few_samples");
  assert.equal(thin.results.enoughSamples, false);
  // Enough visitors but no orders attached: margin unknown.
  let noMargin;
  await runAsOrg(orgId, async (c) => {
    noMargin = await createPriceExperiment(c, orgId, { storeId, variantId: variant.variantId, priceAMinor: 1500, priceBMinor: 1800, currency: "INR" });
    await startPriceExperiment(c, orgId, noMargin.id);
    await recordPriceOutcome(c, orgId, noMargin.id, { variant: "a", visitors: 120, conversions: 12, revenueMinor: 18000 });
    await recordPriceOutcome(c, orgId, noMargin.id, { variant: "b", visitors: 120, conversions: 10, revenueMinor: 18000 });
    noMargin = await concludePriceExperiment(c, orgId, noMargin.id);
  });
  assert.equal(noMargin.winner, null);
  assert.equal(noMargin.results.winnerReason, "margin_unknown");
  // A concluded experiment refuses new outcomes.
  await assert.rejects(
    runAsOrg(orgId, async (c) => { await recordPriceOutcome(c, orgId, noMargin.id, { variant: "a", visitors: 1, conversions: 0 }); }),
    (err) => err.code === "price_experiment_not_running",
  );
});

test("price experiments: conclude REFUSES a below-floor winner — the floor moved after creation", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const { storeId, variant } = await seedScenario(orgId, "px-floor");
  const { aOrders, bOrders } = await seedOrdersForArms(orgId, storeId, variant, "px-floor", { aCount: 12, bCount: 10 });
  let experiment;
  await runAsOrg(orgId, async (c) => {
    experiment = await createPriceExperiment(c, orgId, { storeId, variantId: variant.variantId, priceAMinor: 1500, priceBMinor: 1800, currency: "INR" });
    await startPriceExperiment(c, orgId, experiment.id);
    await recordPriceOutcome(c, orgId, experiment.id, { variant: "a", visitors: 120, conversions: 12, revenueMinor: 18000, orderIds: aOrders });
    await recordPriceOutcome(c, orgId, experiment.id, { variant: "b", visitors: 120, conversions: 10, revenueMinor: 18000, orderIds: bOrders });
    // The supplier cost rises after creation: floor becomes 1870,
    // above BOTH experiment prices. B still wins on margin.
    await c.query("UPDATE supplier_offers SET cost_minor = 1700 WHERE id = $1", [variant.offerId]);
  });
  await assert.rejects(
    runAsOrg(orgId, async (c) => { await concludePriceExperiment(c, orgId, experiment.id); }),
    (err) => err.code === "price_experiment_below_floor"
      && err.results.winnerReason === "below_floor"
      && err.floorCheck.floorPriceMinor === 1870
      && err.winner === "b",
  );
  const stillRunning = await runAsOrg(orgId, async (c) => getPriceExperiment(c, orgId, experiment.id));
  assert.equal(stillRunning.status, "running");
  assert.equal(stillRunning.floor_checked, false);
  assert.equal(stillRunning.winner, null);
  // With the cost back down, conclude succeeds.
  let concluded;
  await runAsOrg(orgId, async (c) => {
    await c.query("UPDATE supplier_offers SET cost_minor = 1000 WHERE id = $1", [variant.offerId]);
    concluded = await concludePriceExperiment(c, orgId, experiment.id);
  });
  assert.equal(concluded.status, "concluded");
  assert.equal(concluded.winner, "b");
  assert.equal(concluded.floor_checked, true);
});

test("price experiments: apply is blocked without an approved approval, and succeeds after one (bounded autonomy)", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const { storeId, variant } = await seedScenario(orgId, "px-apply", { authorityMode: "bounded_autonomy" });
  const experiment = await runExperimentToConcluded(orgId, storeId, variant, "px-apply");
  assert.equal(experiment.winner, "b");
  await assert.rejects(
    runAsOrg(orgId, async (c) => { await applyPriceExperimentWinner(c, orgId, experiment.id, {}); }),
    (err) => err.code === "price_experiment_approval_required",
  );
  // A pending approval is not enough.
  let pendingApproval;
  await runAsOrg(orgId, async (c) => { pendingApproval = await requestApplyApproval(c, orgId, experiment.id); });
  await assert.rejects(
    runAsOrg(orgId, async (c) => { await applyPriceExperimentWinner(c, orgId, experiment.id, { approvalId: pendingApproval.id }); }),
    (err) => err.code === "price_experiment_approval_required",
  );
  // An approval for another action is not enough.
  let wrongApproval;
  await runAsOrg(orgId, async (c) => {
    wrongApproval = await requestApproval(c, orgId, { action: "set_price", risk: "high", summary: "Unrelated price approval" });
    await decideApproval(c, orgId, wrongApproval.id, "approved");
  });
  await assert.rejects(
    runAsOrg(orgId, async (c) => { await applyPriceExperimentWinner(c, orgId, experiment.id, { approvalId: wrongApproval.id }); }),
    (err) => err.code === "price_experiment_approval_mismatch",
  );
  // Approve the real one, then apply: the variant price moves via
  // the AI Manager plan, and the change is logged.
  await runAsOrg(orgId, async (c) => { await decideApproval(c, orgId, pendingApproval.id, "approved"); });
  let applied;
  await runAsOrg(orgId, async (c) => { applied = await applyPriceExperimentWinner(c, orgId, experiment.id, { approvalId: pendingApproval.id }); });
  assert.equal(applied.experiment.status, "applied");
  assert.equal(applied.newPriceMinor, 1800);
  assert.equal(applied.oldPriceMinor, 1500);
  const { rows: [after] } = await runAsOrg(orgId, async (c) => c.query("SELECT price_minor FROM product_variants WHERE id = $1", [variant.variantId]));
  assert.equal(after.price_minor, 1800);
  const { rows: [change] } = await runAsOrg(orgId, async (c) => c.query("SELECT old_price_minor, new_price_minor FROM d2c_price_changes WHERE variant_id = $1", [variant.variantId]));
  assert.equal(Number(change.old_price_minor), 1500);
  assert.equal(Number(change.new_price_minor), 1800);
  // Applying twice is refused.
  await assert.rejects(
    runAsOrg(orgId, async (c) => { await applyPriceExperimentWinner(c, orgId, experiment.id, { approvalId: pendingApproval.id }); }),
    (err) => err.code === "price_experiment_not_concluded",
  );
});

test("price experiments: supervised mode — apply waits for the per-execution approval, then resumes the same plan", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const { storeId, variant } = await seedScenario(orgId, "px-super", { authorityMode: "supervised_autonomy" });
  const experiment = await runExperimentToConcluded(orgId, storeId, variant, "px-super");
  let approval;
  await runAsOrg(orgId, async (c) => {
    approval = await requestApplyApproval(c, orgId, experiment.id);
    await decideApproval(c, orgId, approval.id, "approved");
  });
  let firstErr = null;
  await runAsOrg(orgId, async (c) => {
    try {
      await applyPriceExperimentWinner(c, orgId, experiment.id, { approvalId: approval.id });
    } catch (err) {
      firstErr = err;
    }
  });
  assert.ok(firstErr, "first apply must wait for the execution approval");
  assert.equal(firstErr.code, "price_experiment_execution_approval_required");
  assert.ok(firstErr.planId, "the stored plan id is carried for the retry");
  assert.ok(firstErr.approvalId, "the pending per-execution approval id is carried");
  const { rows: [still] } = await runAsOrg(orgId, async (c) => c.query("SELECT price_minor FROM product_variants WHERE id = $1", [variant.variantId]));
  assert.equal(still.price_minor, 1500, "the price must not move before the execution approval");
  // The owner approves the execution approval; the retry resumes
  // the SAME plan and completes without double-executing.
  let applied;
  await runAsOrg(orgId, async (c) => {
    await decideApproval(c, orgId, firstErr.approvalId, "approved");
    applied = await applyPriceExperimentWinner(c, orgId, experiment.id, { approvalId: approval.id });
  });
  assert.equal(applied.planId, firstErr.planId);
  assert.equal(applied.experiment.status, "applied");
  const { rows: [after] } = await runAsOrg(orgId, async (c) => c.query("SELECT price_minor FROM product_variants WHERE id = $1", [variant.variantId]));
  assert.equal(after.price_minor, 1800);
  const { rows: [changes] } = await runAsOrg(orgId, async (c) => c.query("SELECT COUNT(*)::int AS n FROM d2c_price_changes WHERE variant_id = $1", [variant.variantId]));
  assert.equal(changes.n, 1, "the price change is logged exactly once across both runs");
});

test("price experiments: cancel from running, discard from concluded, list filters", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const { storeId, variant } = await seedScenario(orgId, "px-states");
  let first;
  let second;
  await runAsOrg(orgId, async (c) => {
    first = await createPriceExperiment(c, orgId, { storeId, variantId: variant.variantId, priceAMinor: 1500, priceBMinor: 1800, currency: "INR" });
    second = await createPriceExperiment(c, orgId, { storeId, variantId: variant.variantId, priceAMinor: 1500, priceBMinor: 1900, currency: "INR" });
    await startPriceExperiment(c, orgId, first.id);
    first = await cancelPriceExperiment(c, orgId, first.id);
  });
  assert.equal(first.status, "cancelled");
  await assert.rejects(
    runAsOrg(orgId, async (c) => { await cancelPriceExperiment(c, orgId, first.id); }),
    (err) => err.code === "invalid_transition",
  );
  await runAsOrg(orgId, async (c) => {
    await startPriceExperiment(c, orgId, second.id);
    await recordPriceOutcome(c, orgId, second.id, { variant: "a", visitors: 10, conversions: 1, revenueMinor: 1500 });
    await recordPriceOutcome(c, orgId, second.id, { variant: "b", visitors: 10, conversions: 1, revenueMinor: 1900 });
    second = await concludePriceExperiment(c, orgId, second.id);
    second = await discardPriceExperiment(c, orgId, second.id);
  });
  assert.equal(second.status, "discarded");
  const all = await runAsOrg(orgId, async (c) => listPriceExperiments(c, orgId, { storeId }));
  assert.equal(all.length, 2);
  const cancelled = await runAsOrg(orgId, async (c) => listPriceExperiments(c, orgId, { storeId, status: "cancelled" }));
  assert.equal(cancelled.length, 1);
  assert.equal(cancelled[0].id, first.id);
});
