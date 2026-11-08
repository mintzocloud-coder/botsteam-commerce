import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID, createHash } from "node:crypto";
import { setupTestDb, teardownTestDb, asOrg, hasDb, skipReason } from "./db-setup.mjs";
import {
  detectProfitLeaks,
  listLeaks,
  acknowledgeLeak,
  resolveLeak,
  listLeakThresholds,
  setLeakThreshold,
} from "./bi-leakage.mjs";

// Real-Postgres tests for the Wave 0061 profit-leakage engine.
// Every leak is seeded from real rows — refunds, chargebacks,
// settlement lines, promotion usages, ad metrics — never estimated.
// Tests run serially in file order; each scenario seeds its own org
// so scenarios cannot leak into each other.

let ctx;
const DAY1 = "2026-11-07";
const DAY2 = "2026-11-08";
const TS = "2026-11-07T10:00:00Z";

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
  return { productId: product.id, variantId: variant.id, quoteId: quote.id };
}

async function seedOrder(client, { orgId, storeId, slug, variantId, quoteId, qty, unitPrice, currency = "USD", discountMinor = 0, createdAt = TS }) {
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
    `INSERT INTO merchant_orders (store_id, checkout_id, order_number, status, currency, freight_minor, tax_minor, discount_minor, price_quote_id, created_at, updated_at)
     VALUES ($1, $2, $3, 'placed', $4, 0, 0, 0, $5, $6, $6) RETURNING id`,
    [storeId, checkout.id, `ORD-${slug}-${seq.n}`, currency, cpq.id, createdAt],
  );
  await client.query(
    "INSERT INTO merchant_order_lines (order_id, variant_id, quote_id, quantity, unit_price_minor, currency) VALUES ($1, $2, $3, $4, $5, $6)",
    [order.id, variantId, quoteId, qty, unitPrice, currency],
  );
  if (discountMinor > 0) {
    await client.query("UPDATE merchant_orders SET discount_minor = $1 WHERE id = $2", [discountMinor, order.id]);
  }
  return { orderId: order.id, checkoutId: checkout.id, totalMinor };
}

async function seedCapturedIntent(client, orderId, totalMinor, currency = "USD", providerEventId = null) {
  const { rows: [intent] } = await client.query(
    "INSERT INTO payment_intents (order_id, provider, amount_minor, currency, status) VALUES ($1, 'stripe', $2, $3, 'created') RETURNING id",
    [orderId, totalMinor, currency],
  );
  await client.query("UPDATE payment_intents SET status = 'processing' WHERE id = $1", [intent.id]);
  await client.query("UPDATE payment_intents SET status = 'succeeded' WHERE id = $1", [intent.id]);
  let eventId = null;
  if (providerEventId) {
    const { rows: [event] } = await client.query(
      `INSERT INTO payment_events (payment_intent_id, event_type, provider_event_id, amount_minor, currency, received_at, created_at)
       VALUES ($1, 'captured', $2, $3, $4, $5, $5) RETURNING id`,
      [intent.id, providerEventId, totalMinor, currency, TS],
    );
    eventId = event.id;
  }
  return { intentId: intent.id, eventId };
}

async function seedSucceededRefund(client, orderId, intentId, amountMinor, currency = "USD", createdAt = TS) {
  const { rows: [refund] } = await client.query(
    `INSERT INTO refunds (order_id, payment_intent_id, amount_minor, currency, status, provider_refund_id, created_at, updated_at)
     VALUES ($1, $2, $3, $4, 'pending', $5, $6, $6) RETURNING id`,
    [orderId, intentId, amountMinor, currency, `re_${randomUUID()}`, createdAt],
  );
  await client.query("UPDATE refunds SET status = 'succeeded' WHERE id = $1", [refund.id]);
  return refund.id;
}

async function seedChargeback(client, orgId, orderId, intentId, amountMinor, feeMinor, finalStatus, currency = "USD") {
  const { rows: [cb] } = await client.query(
    `INSERT INTO chargebacks (org_id, order_id, payment_intent_id, amount_minor, fee_minor, currency, reason, status, provider_chargeback_id, created_at, updated_at)
     VALUES ($1, $2, $3, $4, $5, $6, 'fraud', 'opened', $7, $8, $8) RETURNING id`,
    [orgId, orderId, intentId, amountMinor, feeMinor, currency, `cb_${randomUUID()}`, TS],
  );
  if (finalStatus !== "opened") {
    await client.query("UPDATE chargebacks SET status = $1 WHERE id = $2", [finalStatus, cb.id]);
  }
  return cb.id;
}

// --- Scenario A: one org with one of (almost) every leak type ---

const orgA = randomUUID();
let storeA;
let refundAId;
let chargebackLostId;
let belowFloorOrderId;
let campaignZeroId;

async function seedScenarioA() {
  await runAsOrg(orgA, async (c) => {
    const seeded = await seedOrgStore(c, orgA, "leak-a");
    storeA = seeded.storeId;
    const { brandId } = seeded;
    const v = await seedVariant(c, storeA, brandId, "leak-a-v1", 2000);
    // Primary supplier offer: cost 1500, so the margin floor at
    // 10% policy bps is ceil(1500 * 1.1) = 1650.
    const { rows: [supplier] } = await c.query(
      "INSERT INTO suppliers (org_id, name, adapter) VALUES ($1, 'Leak Supplier', 'custom_url') RETURNING id",
      [orgA],
    );
    const { rows: [sProduct] } = await c.query(
      "INSERT INTO supplier_products (supplier_id, supplier_sku, title) VALUES ($1, 'LEAK-SKU-1', 'Leak Product') RETURNING id",
      [supplier.id],
    );
    await c.query(
      "INSERT INTO supplier_offers (variant_id, supplier_product_id, cost_minor, currency, is_primary) VALUES ($1, $2, 1500, 'USD', true)",
      [v.variantId, sProduct.id],
    );
    await c.query(
      "INSERT INTO ai_policies (org_id, authority_mode, margin_floor_bps, is_active) VALUES ($1, 'supervised_autonomy', 1000, true)",
      [orgA],
    );
    // Refund order: total 4000, refund 1500, capture fee 120.
    const order1 = await seedOrder(c, { orgId: orgA, storeId: storeA, slug: "leak-a-o1", variantId: v.variantId, quoteId: v.quoteId, qty: 2, unitPrice: 2000 });
    const intent1 = await seedCapturedIntent(c, order1.orderId, order1.totalMinor, "USD", "evt-cap-a1");
    refundAId = await seedSucceededRefund(c, order1.orderId, intent1.intentId, 1500);
    const { rows: [batch] } = await c.query(
      `INSERT INTO settlement_batches (org_id, provider, batch_id, range_start, range_end, currency, captured_minor, refunded_minor, fees_minor, payout_minor, settlement_count)
       VALUES ($1, 'stripe', 'batch-a1', '2026-11-07', '2026-11-08', 'USD', 4000, 1500, 120, 2380, 1) RETURNING id`,
      [orgA],
    );
    await c.query(
      "INSERT INTO settlement_lines (batch_id, org_id, ref_type, ref, amount_minor, fee_minor) VALUES ($1, $2, 'capture', 'evt-cap-a1', 4000, 120)",
      [batch.id, orgA],
    );
    // Chargebacks: one lost (2000 + 1500 fee), one opened, one won.
    const order2 = await seedOrder(c, { orgId: orgA, storeId: storeA, slug: "leak-a-o2", variantId: v.variantId, quoteId: v.quoteId, qty: 1, unitPrice: 2000 });
    const intent2 = await seedCapturedIntent(c, order2.orderId, order2.totalMinor);
    chargebackLostId = await seedChargeback(c, orgA, order2.orderId, intent2.intentId, 2000, 1500, "lost");
    await seedChargeback(c, orgA, order2.orderId, intent2.intentId, 999, 100, "opened");
    await seedChargeback(c, orgA, order2.orderId, intent2.intentId, 888, 100, "won");
    // Below-floor discount: discount 1000, floor room
    // (2000 - 1650) * 2 = 700, so the leak is 300.
    const { rows: [promo] } = await c.query(
      "INSERT INTO promotions (org_id, store_id, name, kind, status, currency) VALUES ($1, $2, 'Leak 25pct', 'percentage_discount', 'draft', 'USD') RETURNING id",
      [orgA, storeA],
    );
    await c.query("UPDATE promotions SET status = 'active' WHERE id = $1", [promo.id]);
    await c.query(
      "INSERT INTO promotion_rules (promotion_id, scope, discount_bps) VALUES ($1, 'cart', 2500)",
      [promo.id],
    );
    const order3 = await seedOrder(c, { orgId: orgA, storeId: storeA, slug: "leak-a-o3", variantId: v.variantId, quoteId: v.quoteId, qty: 2, unitPrice: 2000, discountMinor: 1000 });
    belowFloorOrderId = order3.orderId;
    await c.query(
      "INSERT INTO promotion_usages (promotion_id, order_id, used_at) VALUES ($1, $2, $3)",
      [promo.id, order3.orderId, TS],
    );
    // Below-floor with NO floor data: a variant with no offers at
    // all — the discount is unknown, not a leak.
    const v2 = await seedVariant(c, storeA, brandId, "leak-a-v2", 2000);
    const order4 = await seedOrder(c, { orgId: orgA, storeId: storeA, slug: "leak-a-o4", variantId: v2.variantId, quoteId: v2.quoteId, qty: 1, unitPrice: 2000, discountMinor: 500 });
    await c.query(
      "INSERT INTO promotion_usages (promotion_id, order_id, used_at) VALUES ($1, $2, $3)",
      [promo.id, order4.orderId, TS],
    );
    // Zero-conversion ad spend: campaign A spends 5000 with 0
    // conversions; B converts; C spends nothing.
    const { rows: [campA] } = await c.query(
      "INSERT INTO ad_campaigns (org_id, store_id, platform, name, status, currency) VALUES ($1, $2, 'meta', 'Zero Conv', 'active', 'USD') RETURNING id",
      [orgA, storeA],
    );
    campaignZeroId = campA.id;
    await c.query(
      "INSERT INTO ad_metrics (org_id, store_id, campaign_id, metric_date, spend_minor, impressions, clicks, conversions, revenue_minor) VALUES ($1, $2, $3, $4, 5000, 100, 10, 0, 0)",
      [orgA, storeA, campA.id, DAY1],
    );
    const { rows: [campB] } = await c.query(
      "INSERT INTO ad_campaigns (org_id, store_id, platform, name, status, currency) VALUES ($1, $2, 'google', 'Converting', 'active', 'USD') RETURNING id",
      [orgA, storeA],
    );
    await c.query(
      "INSERT INTO ad_metrics (org_id, store_id, campaign_id, metric_date, spend_minor, impressions, clicks, conversions, revenue_minor) VALUES ($1, $2, $3, $4, 3000, 100, 10, 2, 9000)",
      [orgA, storeA, campB.id, DAY1],
    );
    const { rows: [campC] } = await c.query(
      "INSERT INTO ad_campaigns (org_id, store_id, platform, name, status, currency) VALUES ($1, $2, 'meta', 'No Spend', 'active', 'USD') RETURNING id",
      [orgA, storeA],
    );
    await c.query(
      "INSERT INTO ad_metrics (org_id, store_id, campaign_id, metric_date, spend_minor, impressions, clicks, conversions, revenue_minor) VALUES ($1, $2, $3, $4, 0, 100, 10, 0, 0)",
      [orgA, storeA, campC.id, DAY1],
    );
  });
}

async function detectA(date = DAY1) {
  let result;
  await runAsOrg(orgA, async (c) => {
    result = await detectProfitLeaks(c, orgA, { storeId: storeA, date, currency: "USD" });
  });
  return result;
}

test("detects every implemented leak type with the correct amount and reference", { skip: !hasDb && skipReason }, async () => {
  await seedScenarioA();
  const result = await detectA();
  const byKey = new Map(result.leaks.map((l) => [`${l.leakType}:${l.referenceId}`, l]));

  const refund = byKey.get(`refund:${refundAId}`);
  assert.ok(refund, "refund leak recorded");
  assert.equal(refund.amountMinor, 1500);
  assert.equal(refund.currency, "USD");
  assert.equal(refund.referenceType, "refund");
  assert.equal(refund.leakDate, DAY1);
  assert.equal(refund.status, "detected");

  const pspFee = result.leaks.find((l) => l.leakType === "unrecovered_psp_fee");
  assert.ok(pspFee, "unrecovered PSP fee leak recorded");
  assert.equal(pspFee.amountMinor, 120);
  assert.equal(pspFee.referenceType, "refund");
  assert.equal(pspFee.referenceId, refundAId);

  const chargeback = byKey.get(`chargeback:${chargebackLostId}`);
  assert.ok(chargeback, "lost chargeback leak recorded");
  assert.equal(chargeback.amountMinor, 3500); // 2000 amount + 1500 fee
  assert.equal(chargeback.referenceType, "chargeback");

  const belowFloor = result.leaks.find((l) => l.leakType === "below_floor_discount");
  assert.ok(belowFloor, "below-floor discount leak recorded");
  assert.equal(belowFloor.amountMinor, 300); // 1000 applied - 700 floor room
  assert.equal(belowFloor.referenceType, "order");
  assert.equal(belowFloor.referenceId, belowFloorOrderId);
  assert.equal(belowFloor.details.appliedDiscountMinor, 1000);
  assert.equal(belowFloor.details.floorRoomMinor, 700);
  assert.equal(belowFloor.details.appliedCount, 1);
  assert.equal(belowFloor.details.refused.count, 0);

  const adSpend = byKey.get(`zero_conversion_ad_spend:${campaignZeroId}`);
  assert.ok(adSpend, "zero-conversion ad spend leak recorded");
  assert.equal(adSpend.amountMinor, 5000);
  assert.equal(adSpend.referenceType, "ad_campaign");

  // Opened and won chargebacks are not leaks; the converting and
  // zero-spend campaigns are not leaks either.
  assert.equal(result.leaks.filter((l) => l.leakType === "chargeback").length, 1);
  assert.equal(result.leaks.filter((l) => l.leakType === "zero_conversion_ad_spend").length, 1);
  assert.equal(result.leaks.length, 5);

  assert.equal(result.totalMinor, 1500 + 120 + 3500 + 300 + 5000);
  assert.equal(result.byType.refund, 1500);
  assert.equal(result.byType.chargeback, 3500);
  assert.equal(result.byType.below_floor_discount, 300);
  assert.equal(result.byType.unrecovered_psp_fee, 120);
  assert.equal(result.byType.zero_conversion_ad_spend, 5000);

  // supplier_cost_drift is unknown (no cost history exists) and the
  // no-floor-data order is unknown too — never zero, never guessed.
  const drift = result.unknowns.find((u) => u.leakType === "supplier_cost_drift");
  assert.ok(drift, "supplier cost drift reported unknown");
  assert.equal(drift.reason, "no_cost_history");
  assert.equal(result.leaks.filter((l) => l.leakType === "supplier_cost_drift").length, 0);
  const noFloor = result.unknowns.find((u) => u.leakType === "below_floor_discount" && u.reason === "no_floor_data");
  assert.ok(noFloor, "discount with no floor data reported unknown");
});

test("detection is idempotent: detecting twice records each leak once", { skip: !hasDb && skipReason }, async () => {
  const first = await detectA();
  const second = await detectA();
  assert.equal(second.leaks.length, first.leaks.length);
  assert.equal(second.totalMinor, first.totalMinor);
  let count;
  await runAsOrg(orgA, async (c) => {
    const { rows } = await c.query("SELECT COUNT(*)::int AS n FROM bi_profit_leaks WHERE org_id = $1", [orgA]);
    count = rows[0].n;
  });
  assert.equal(count, 5);
});

test("threshold crossing fires alerts, deduped across re-detection", { skip: !hasDb && skipReason }, async () => {
  // Single-leak alert: the 1500 refund crosses a 1000 threshold.
  await runAsOrg(orgA, async (c) => {
    await setLeakThreshold(c, orgA, { storeId: storeA, leakType: "refund", thresholdMinor: 1000, enabled: true });
  });
  await detectA();
  await detectA();
  let single;
  await runAsOrg(orgA, async (c) => {
    const { rows } = await c.query(
      "SELECT * FROM ai_alerts WHERE org_id = $1 AND trigger LIKE 'profit_leak:single:refund:%'",
      [orgA],
    );
    single = rows;
  });
  assert.equal(single.length, 1, "exactly one single-leak alert after two detections");
  assert.equal(single[0].severity, "high");

  // Daily-total alert: two 600 refunds cross a 1000 daily total
  // while neither single leak crosses it.
  const orgB = randomUUID();
  let storeB;
  await runAsOrg(orgB, async (c) => {
    const seeded = await seedOrgStore(c, orgB, "leak-b");
    storeB = seeded.storeId;
    const v = await seedVariant(c, storeB, seeded.brandId, "leak-b-v1", 2000);
    for (const slug of ["leak-b-o1", "leak-b-o2"]) {
      const order = await seedOrder(c, { orgId: orgB, storeId: storeB, slug, variantId: v.variantId, quoteId: v.quoteId, qty: 2, unitPrice: 2000 });
      const intent = await seedCapturedIntent(c, order.orderId, order.totalMinor);
      await seedSucceededRefund(c, order.orderId, intent.intentId, 600);
    }
    await setLeakThreshold(c, orgB, { storeId: storeB, leakType: "refund", thresholdMinor: 1000, enabled: true });
  });
  let resultB;
  await runAsOrg(orgB, async (c) => {
    resultB = await detectProfitLeaks(c, orgB, { storeId: storeB, date: DAY1, currency: "USD" });
  });
  await runAsOrg(orgB, async (c) => {
    resultB = await detectProfitLeaks(c, orgB, { storeId: storeB, date: DAY1, currency: "USD" });
  });
  assert.equal(resultB.byType.refund, 1200);
  let alertsB;
  await runAsOrg(orgB, async (c) => {
    const { rows } = await c.query("SELECT * FROM ai_alerts WHERE org_id = $1", [orgB]);
    alertsB = rows;
  });
  assert.equal(alertsB.length, 1, "exactly one alert: the daily total crossed, no single leak did");
  assert.ok(alertsB[0].trigger.startsWith("profit_leak:daily:refund:"));
});

test("unrecovered PSP fee is unknown when no settlement line reports it", { skip: !hasDb && skipReason }, async () => {
  const orgC = randomUUID();
  let storeC;
  await runAsOrg(orgC, async (c) => {
    const seeded = await seedOrgStore(c, orgC, "leak-c");
    storeC = seeded.storeId;
    const v = await seedVariant(c, storeC, seeded.brandId, "leak-c-v1", 2000);
    const order = await seedOrder(c, { orgId: orgC, storeId: storeC, slug: "leak-c-o1", variantId: v.variantId, quoteId: v.quoteId, qty: 1, unitPrice: 2000 });
    const intent = await seedCapturedIntent(c, order.orderId, order.totalMinor, "USD", "evt-cap-c1");
    await seedSucceededRefund(c, order.orderId, intent.intentId, 1000);
    // Deliberately no settlement batch / lines: the PSP has not
    // reported any fee for this capture.
  });
  let result;
  await runAsOrg(orgC, async (c) => {
    result = await detectProfitLeaks(c, orgC, { storeId: storeC, date: DAY1, currency: "USD" });
  });
  assert.equal(result.leaks.filter((l) => l.leakType === "unrecovered_psp_fee").length, 0);
  const unknown = result.unknowns.find((u) => u.leakType === "unrecovered_psp_fee");
  assert.ok(unknown, "PSP fee reported unknown");
  assert.equal(unknown.reason, "no_settlement_line_for_capture");
  assert.equal(result.leaks.filter((l) => l.leakType === "refund").length, 1);
});

test("acknowledge/resolve transitions work and illegal transitions throw", { skip: !hasDb && skipReason }, async () => {
  const leaks = await runAsOrg(orgA, async (c) => listLeaks(c, orgA, { leakType: "refund" }));
  assert.equal(leaks.length, 1);
  const leakId = leaks[0].id;
  const acked = await runAsOrg(orgA, async (c) => acknowledgeLeak(c, orgA, leakId));
  assert.equal(acked.status, "acknowledged");
  const resolved = await runAsOrg(orgA, async (c) => resolveLeak(c, orgA, leakId));
  assert.equal(resolved.status, "resolved");
  await assert.rejects(
    runAsOrg(orgA, async (c) => acknowledgeLeak(c, orgA, leakId)),
    (err) => err.code === "invalid_transition",
  );
  await assert.rejects(
    runAsOrg(orgA, async (c) => resolveLeak(c, orgA, leakId)),
    (err) => err.code === "invalid_transition",
  );
  await assert.rejects(
    runAsOrg(orgA, async (c) => acknowledgeLeak(c, orgA, randomUUID())),
    (err) => err.code === "leak_not_found",
  );
  // Direct detected -> resolved is legal.
  const other = await runAsOrg(orgA, async (c) => listLeaks(c, orgA, { leakType: "chargeback" }));
  const direct = await runAsOrg(orgA, async (c) => resolveLeak(c, orgA, other[0].id));
  assert.equal(direct.status, "resolved");
});

test("cross-org isolation: another org's leaks are invisible", { skip: !hasDb && skipReason }, async () => {
  const orgB = randomUUID();
  await runAsOrg(orgB, async (c) => {
    const seeded = await seedOrgStore(c, orgB, "leak-iso");
    const v = await seedVariant(c, seeded.storeId, seeded.brandId, "leak-iso-v1", 2000);
    const order = await seedOrder(c, { orgId: orgB, storeId: seeded.storeId, slug: "leak-iso-o1", variantId: v.variantId, quoteId: v.quoteId, qty: 1, unitPrice: 2000 });
    const intent = await seedCapturedIntent(c, order.orderId, order.totalMinor);
    await seedSucceededRefund(c, order.orderId, intent.intentId, 777);
    await detectProfitLeaks(c, orgB, { storeId: seeded.storeId, date: DAY1, currency: "USD" });
  });
  const leaksA = await runAsOrg(orgA, async (c) => listLeaks(c, orgA, {}));
  assert.ok(leaksA.every((l) => l.amountMinor !== 777 || l.leakType !== "refund" || l.orgId === orgA));
  assert.equal(leaksA.filter((l) => l.leakType === "refund").length, 1);
  const leaksB = await runAsOrg(orgB, async (c) => listLeaks(c, orgB, {}));
  assert.equal(leaksB.length, 1);
  assert.equal(leaksB[0].amountMinor, 777);
  // Acknowledge from the wrong org is not found, not a leak.
  await assert.rejects(
    runAsOrg(orgA, async (c) => acknowledgeLeak(c, orgA, leaksB[0].id)),
    (err) => err.code === "leak_not_found",
  );
});

test("listLeaks filters and threshold CRUD work", { skip: !hasDb && skipReason }, async () => {
  const refunds = await runAsOrg(orgA, async (c) => listLeaks(c, orgA, { leakType: "refund" }));
  assert.equal(refunds.length, 1);
  const resolved = await runAsOrg(orgA, async (c) => listLeaks(c, orgA, { status: "resolved" }));
  assert.ok(resolved.length >= 2);
  assert.ok(resolved.every((l) => l.status === "resolved"));
  const none = await runAsOrg(orgA, async (c) => listLeaks(c, orgA, { from: "2026-11-08", to: "2026-11-09" }));
  assert.equal(none.length, 0);
  await assert.rejects(
    runAsOrg(orgA, async (c) => listLeaks(c, orgA, { leakType: "nope" })),
    (err) => err.code === "invalid_leak_type",
  );
  const created = await runAsOrg(orgA, async (c) =>
    setLeakThreshold(c, orgA, { storeId: storeA, leakType: "chargeback", thresholdMinor: 2000, enabled: true }));
  assert.equal(created.thresholdMinor, 2000);
  const updated = await runAsOrg(orgA, async (c) =>
    setLeakThreshold(c, orgA, { storeId: storeA, leakType: "chargeback", thresholdMinor: 2500, enabled: false }));
  assert.equal(updated.thresholdMinor, 2500);
  assert.equal(updated.enabled, false);
  const listed = await runAsOrg(orgA, async (c) => listLeakThresholds(c, orgA, { storeId: storeA }));
  assert.ok(listed.some((t) => t.leakType === "chargeback" && t.thresholdMinor === 2500));
  await assert.rejects(
    runAsOrg(orgA, async (c) => setLeakThreshold(c, orgA, { storeId: storeA, leakType: "nope", thresholdMinor: 1 })),
    (err) => err.code === "invalid_leak_type",
  );
});

test("next-day forecast is recorded, then resolved with the actual", { skip: !hasDb && skipReason }, async () => {
  await detectA(DAY1);
  let open;
  await runAsOrg(orgA, async (c) => {
    const { rows } = await c.query(
      "SELECT * FROM ai_predictions WHERE org_id = $1 AND subject_type = 'forecast' AND rule = 'profit_leak_forecast:refund:USD' AND status = 'open'",
      [orgA],
    );
    open = rows;
  });
  assert.equal(open.length, 1, "one open refund forecast after day 1");
  assert.equal(Number(open[0].predicted_value.value), Math.round(1500 / 7));
  assert.equal(open[0].horizon_at.toISOString().slice(0, 10), DAY2);
  // Day 2 has no refunds: detecting it resolves the forecast with
  // an actual of zero.
  await detectA(DAY2);
  let resolved;
  await runAsOrg(orgA, async (c) => {
    const { rows } = await c.query("SELECT * FROM ai_predictions WHERE id = $1", [open[0].id]);
    resolved = rows[0];
  });
  assert.equal(resolved.status, "resolved");
  assert.equal(Number(resolved.actual_value.value), 0);
});

test("detect validates its inputs", { skip: !hasDb && skipReason }, async () => {
  await assert.rejects(
    runAsOrg(orgA, async (c) => detectProfitLeaks(c, orgA, { storeId: storeA, date: "07-11-2026", currency: "USD" })),
    (err) => err.code === "invalid_date",
  );
  await assert.rejects(
    runAsOrg(orgA, async (c) => detectProfitLeaks(c, orgA, { storeId: storeA, date: DAY1, currency: "US" })),
    (err) => err.code === "invalid_currency",
  );
  await assert.rejects(
    runAsOrg(orgA, async (c) => detectProfitLeaks(c, orgA, { storeId: randomUUID(), date: DAY1, currency: "USD" })),
    (err) => err.code === "invalid_store",
  );
});
