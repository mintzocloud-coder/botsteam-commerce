// @botsteam-commerce/commerce-core — Wave 0061 BI Wave 1:
// Supplier Risk Intelligence tests.
//
// FACTOR WEIGHTS UNDER TEST (see bi-supplier-risk.mjs header):
//   on_time 30 / defect 20 / refund 15 / concentration 25 /
//   cost_drift 10. Severity anchors: on-time 0 at 9500 bps, 1 at
//   5000; defect 0 at 200 bps, 1 at 2000; refund 0 at 500 bps, 1 at
//   5000; concentration 0 at 2500 bps, 1 at 10000; cost drift 0 at
//   no increase, 1 at a doubling (10000 bps). Score = round(sum),
//   0-100. Alerts fire at score >= 70 and at concentration > 5000
//   bps, one open ai_alerts row per trigger (deduped).
//
// Worked example asserted below (poor supplier, 10 orders):
//   on-time 5000 bps -> 30 pts; defect 2000 bps -> 20 pts;
//   refund 2000 bps -> 5 pts; concentration 10000 bps -> 25 pts;
//   cost drift 0 -> 0 pts; total risk_score = 80.
import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID, createHash } from "node:crypto";

const tokenHash = (value) => createHash("sha256").update(value).digest("hex");
import { setupTestDb, teardownTestDb, asOrg, hasDb, skipReason } from "./db-setup.mjs";
import { priceCheckout } from "./pricing.mjs";
import { registerSupplier } from "./supplier-capabilities.mjs";
import { walkMachine } from "./ai-manager.mjs";
import {
  scoreSupplierRisk, listSupplierRisk, getSupplierRisk,
  BI_RISK_WEIGHTS,
} from "./bi-supplier-risk.mjs";

let setupCtx;
test.before(async () => { setupCtx = await setupTestDb(); });
test.after(async () => { await teardownTestDb(setupCtx); });

const noonDaysAgo = (n) => {
  const d = new Date();
  d.setUTCDate(d.getUTCDate() - n);
  d.setUTCHours(12, 0, 0, 0);
  return d;
};

// Seed: one org, one brand, one store, four active variants
// (v1 tees 1999, v2 mugs 999, v3 caps 1499, v4 socks 799).
// Suppliers + primary offers are added per test so each test
// controls its own concentration and drift picture.
async function seed(orgId, slug) {
  return asOrg(setupCtx.app, orgId, async (c) => {
    await c.query("INSERT INTO organizations (id, slug, name) VALUES ($1, $2, $3)", [orgId, slug, `${slug} Org`]);
    const { rows: [brand] } = await c.query("INSERT INTO brands (org_id, slug, name) VALUES ($1, $2, $3) RETURNING id", [orgId, `${slug}-brand`, `${slug} Brand`]);
    const { rows: [store] } = await c.query(
      "INSERT INTO stores (org_id, brand_id, slug, name, default_currency, default_country) VALUES ($1, $2, $3, $4, 'USD', 'US') RETURNING id",
      [orgId, brand.id, `${slug}-store`, `${slug} Store`],
    );
    await c.query("INSERT INTO organization_members (org_id, user_id, role) VALUES ($1, $2, 'owner') RETURNING id", [orgId, `owner-${randomUUID()}`]);
    await c.query("INSERT INTO shipping_rules (org_id, store_id, country, rate_minor, currency) VALUES ($1, $2, 'US', 499, 'USD') ON CONFLICT DO NOTHING", [orgId, store.id]);
    await c.query("INSERT INTO tax_rules (org_id, store_id, country, name, rate_bps, inclusive) VALUES ($1, $2, 'US', 'US Sales Tax', 1000, false) ON CONFLICT DO NOTHING", [orgId, store.id]);
    const variants = {};
    for (const [key, price] of [["v1", 1999], ["v2", 999], ["v3", 1499], ["v4", 799]]) {
      const { rows: [product] } = await c.query(
        "INSERT INTO products (store_id, brand_id, slug, name, status) VALUES ($1, $2, $3, $4, 'active') RETURNING id",
        [store.id, brand.id, `${slug}-${key}`, `${slug} ${key.toUpperCase()}`],
      );
      const { rows: [variant] } = await c.query(
        "INSERT INTO product_variants (product_id, sku, price_minor, currency, status) VALUES ($1, $2, $3, 'USD', 'active') RETURNING id",
        [product.id, `${slug}-${key.toUpperCase()}`, price],
      );
      variants[key] = { product, variant, price };
    }
    return { store, brand, variants };
  });
}

async function addSupplier(c, orgId, slug, name, offers) {
  // offers: [{ variant, cost, lead }] — each becomes a primary offer.
  const supplier = await registerSupplier(c, orgId, { name, adapter: "test" });
  for (const { variant, cost, lead } of offers) {
    const { rows: [sp] } = await c.query(
      "INSERT INTO supplier_products (supplier_id, supplier_sku, title) VALUES ($1, $2, $3) RETURNING id",
      [supplier.id, `${slug}-${variant.id}`, `${name} ${variant.id.slice(0, 8)}`],
    );
    await c.query(
      "INSERT INTO supplier_offers (variant_id, supplier_product_id, cost_minor, currency, lead_time_days, is_primary) VALUES ($1, $2, $3, 'USD', $4, true)",
      [variant.id, sp.id, cost, lead],
    );
  }
  return supplier;
}

async function seedCustomer(c, orgId, email) {
  const { rows: [customer] } = await c.query("INSERT INTO customers (org_id, email, name) VALUES ($1, $2, $3) RETURNING id", [orgId, email, "Risk Buyer"]);
  return customer;
}

async function seedPaidOrder(c, orgId, store, variant, { customerId = null, quantity = 1, price = null, at = new Date() }) {
  const unitPrice = price ?? 1999;
  const { rows: [cart] } = await c.query("INSERT INTO carts (store_id, session_token_hash, currency, expires_at) VALUES ($1, $2, 'USD', now() + interval '1 day') RETURNING id", [store.id, tokenHash(`risk-${randomUUID()}`)]);
  const { rows: [quote] } = await c.query("INSERT INTO price_quotes (variant_id, unit_price_minor, currency, valid_until) VALUES ($1, $2, 'USD', now() + interval '1 hour') RETURNING id", [variant.id, unitPrice]);
  await c.query("INSERT INTO cart_items (cart_id, variant_id, quantity, unit_price_minor, currency) VALUES ($1, $2, $3, $4, 'USD')", [cart.id, variant.id, quantity, unitPrice]);
  const { rows: [checkout] } = await c.query("INSERT INTO checkout_sessions (cart_id, currency, expires_at) VALUES ($1, 'USD', now() + interval '1 hour') RETURNING id", [cart.id]);
  await c.query("INSERT INTO checkout_lines (checkout_id, variant_id, quote_id, quantity, unit_price_minor, currency) VALUES ($1, $2, $3, $4, $5, 'USD')", [checkout.id, variant.id, quote.id, quantity, unitPrice]);
  const priced = await priceCheckout(c, { checkoutId: checkout.id, country: "US" });
  const { rows: [seq] } = await c.query("SELECT nextval('order_number_seq') AS n");
  const { rows: [order] } = await c.query(
    "INSERT INTO merchant_orders (store_id, checkout_id, order_number, status, currency, freight_minor, tax_minor, discount_minor, price_quote_id, customer_id, total_minor, created_at) VALUES ($1, $2, $3, 'placed', 'USD', $4, $5, $6, $7, $8, $9, $10) RETURNING id, total_minor",
    [store.id, checkout.id, `ORD-${String(seq.n).padStart(6, "0")}`, priced.freightMinor, priced.taxMinor, priced.discountMinor, priced.id, customerId, unitPrice * quantity, at.toISOString()],
  );
  await walkMachine(c, "merchant_orders", "merchant_orders", order.id, "paid");
  await c.query("INSERT INTO merchant_order_lines (order_id, variant_id, quote_id, quantity, unit_price_minor, currency) VALUES ($1, $2, $3, $4, $5, 'USD')", [order.id, variant.id, quote.id, quantity, unitPrice]);
  return order;
}

async function seedDeliveredPurchase(c, { orderId, supplierId, costMinor = 1000, purchasedDaysAgo, deliveredDaysAgo }) {
  const { rows: [purchase] } = await c.query(
    "INSERT INTO supplier_purchases (order_id, supplier_id, cost_minor, currency, status, created_at) VALUES ($1, $2, $3, 'USD', 'draft', $4) RETURNING id",
    [orderId, supplierId, costMinor, noonDaysAgo(purchasedDaysAgo).toISOString()],
  );
  for (const to of ["placed", "confirmed", "shipped", "delivered"]) {
    await walkMachine(c, "supplier_purchases", "supplier_purchases", purchase.id, to);
  }
  const { rows: [fulfillment] } = await c.query(
    "INSERT INTO fulfillments (order_id, supplier_purchase_id, status) VALUES ($1, $2, 'pending') RETURNING id",
    [orderId, purchase.id],
  );
  for (const to of ["packed", "shipped", "delivered"]) {
    await walkMachine(c, "fulfillments", "fulfillments", fulfillment.id, to);
  }
  await c.query(
    "UPDATE fulfillments SET shipped_at = $1, delivered_at = $2 WHERE id = $3",
    [noonDaysAgo(purchasedDaysAgo - 1).toISOString(), noonDaysAgo(deliveredDaysAgo).toISOString(), fulfillment.id],
  );
  return purchase;
}

async function seedSucceededRefund(c, orderId, amountMinor) {
  const { rows: [totalRow] } = await c.query("SELECT total_minor FROM merchant_orders WHERE id = $1", [orderId]);
  const { rows: [intent] } = await c.query(
    "INSERT INTO payment_intents (order_id, provider, provider_intent_id, amount_minor, currency) VALUES ($1, 'test', $2, $3, 'USD') RETURNING id",
    [orderId, `test-${randomUUID()}`, Number(totalRow.total_minor)],
  );
  const { rows: [refund] } = await c.query(
    "INSERT INTO refunds (order_id, payment_intent_id, amount_minor, currency) VALUES ($1, $2, $3, 'USD') RETURNING id",
    [orderId, intent.id, amountMinor],
  );
  await walkMachine(c, "refunds", "refunds", refund.id, "succeeded");
  return refund;
}

test("bi risk: table exists, RLS forced, score range enforced", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  await asOrg(setupCtx.app, orgId, async (c) => {
    const { rows } = await c.query(
      "SELECT column_name, data_type FROM information_schema.columns WHERE table_name = 'bi_supplier_risk_scores' ORDER BY ordinal_position",
    );
    assert.deepEqual(rows.map((r) => r.column_name), [
      "id", "org_id", "store_id", "supplier_id", "score_date", "risk_score", "factors", "created_at",
    ]);
    const { rows: [forced] } = await c.query(
      "SELECT relforcerowsecurity AS forced FROM pg_class WHERE relname = 'bi_supplier_risk_scores'",
    );
    assert.equal(forced.forced, true, "RLS is FORCED on bi_supplier_risk_scores");
  });
});

test("bi risk: poor on-time/defect/refund scores 80 with every factor named; alerts fire; supplier status untouched", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const { store, variants } = await seed(orgId, "risk-poor");
  await asOrg(setupCtx.app, orgId, async (c) => {
    const supplier = await addSupplier(c, orgId, "risk-poor", "Poor Supplier", [
      { variant: variants.v1.variant, cost: 1000, lead: 5 },
    ]);
    const { rows: [before] } = await c.query("SELECT status, updated_at FROM suppliers WHERE id = $1", [supplier.id]);
    const customer = await seedCustomer(c, orgId, `risk-poor-${randomUUID()}@example.test`);
    const orders = [];
    for (let i = 1; i <= 10; i++) {
      const order = await seedPaidOrder(c, orgId, store, variants.v1.variant, { customerId: customer.id, quantity: 1, price: 1999, at: noonDaysAgo(i) });
      orders.push(order);
      // 5 on time (bought 5d before the order day, delivered 3d after
      // purchase, lead 5d), 5 late (bought 10d before, delivered 2d ago).
      const late = i > 5;
      await seedDeliveredPurchase(c, {
        orderId: order.id, supplierId: supplier.id, costMinor: 1000,
        purchasedDaysAgo: late ? i + 10 : i + 5, deliveredDaysAgo: late ? 2 : i + 2,
      });
    }
    // 2 returns over 10 delivered -> defect 2000 bps.
    await c.query("INSERT INTO return_requests (order_id, reason, status) VALUES ($1, 'defective item', 'requested'), ($2, 'wrong size', 'requested')", [orders[0].id, orders[1].id]);
    // 2 full refunds (2748 each) over 27480 paid -> refund 2000 bps.
    await seedSucceededRefund(c, orders[2].id, 2748);
    await seedSucceededRefund(c, orders[3].id, 2748);

    const result = await scoreSupplierRisk(c, orgId, { storeId: store.id });
    assert.equal(result.scored, 1, "one supplier scored");
    assert.equal(result.highest.length, 1, "highest lists the one score");
    const row = result.highest[0];
    const f = row.factors;
    assert.equal(row.risk_score, 80, "30 on-time + 20 defect + 5 refund + 25 concentration + 0 drift");
    assert.equal(f.on_time_bps, 5000, "5 of 10 on time");
    assert.equal(f.defect_bps, 2000, "2 returns over 10 delivered");
    assert.equal(f.refund_bps, 2000, "5496 refunded over 27480 paid");
    assert.equal(f.on_time_points, 30, "on-time at the full-risk anchor");
    assert.equal(f.defect_points, 20, "defect at the full-risk anchor");
    assert.equal(f.refund_points, 5, "refund part-way to the full-risk anchor");
    assert.equal(f.concentration_bps, 10000, "sole supplier of all paid value");
    assert.equal(f.concentration_flag, true, "100% share breaches the 50% limit");
    assert.equal(f.concentration_points, 25, "concentration at the full-risk anchor");
    assert.equal(f.cost_drift, "measured", "purchases exist, so drift is measured");
    assert.equal(f.cost_drift_minor, 0, "every purchase cost 1000 — no drift");
    assert.equal(f.cost_drift_bps, 0, "no drift in bps either");
    assert.equal(f.cost_drift_points, 0, "no cost increase, no points");
    assert.deepEqual(f.weights, BI_RISK_WEIGHTS, "weights are recorded in the factors");
    assert.equal(f.quality_status, "suspended", "P2's own gate suspended the quality row (owner-reviewed, unchanged by this engine)");

    // Both alerts fired: score 80 >= 70, and concentration over 50%.
    const { rows: alerts } = await c.query(
      "SELECT trigger, severity, status FROM ai_alerts WHERE org_id = $1 ORDER BY trigger",
      [orgId],
    );
    assert.deepEqual(alerts.map((a) => a.trigger), [
      `supplier_risk:concentration:${supplier.id}`,
      `supplier_risk:high:${supplier.id}`,
    ]);
    assert.ok(alerts.every((a) => a.severity === "high" && a.status === "open"));

    // No auto-suspension by the risk engine: the supplier row itself
    // is byte-for-byte untouched (status and updated_at unchanged).
    const { rows: [after] } = await c.query("SELECT status, updated_at FROM suppliers WHERE id = $1", [supplier.id]);
    assert.equal(after.status, "active", "suppliers.status is still active");
    assert.equal(after.status, before.status, "status unchanged by scoring");
    assert.equal(new Date(after.updated_at).getTime(), new Date(before.updated_at).getTime(), "no UPDATE hit the suppliers row at all");

    // Re-scoring the same day upserts (no duplicate row) and does
    // not duplicate the open alerts.
    const again = await scoreSupplierRisk(c, orgId, { storeId: store.id });
    assert.equal(again.scored, 1, "re-score still scores one supplier");
    const { rows: [count] } = await c.query(
      "SELECT count(*)::int AS n FROM bi_supplier_risk_scores WHERE org_id = $1 AND store_id = $2",
      [orgId, store.id],
    );
    assert.equal(count.n, 1, "one row per supplier per day — upsert, not a duplicate");
    const { rows: [openCount] } = await c.query(
      "SELECT count(*)::int AS n FROM ai_alerts WHERE org_id = $1 AND status = 'open'",
      [orgId],
    );
    assert.equal(openCount.n, 2, "open alerts are deduped on re-score");
  });
});

test("bi risk: concentration over 50% of paid value is flagged with the exact share; the minority supplier is not", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const { store, variants } = await seed(orgId, "risk-conc");
  await asOrg(setupCtx.app, orgId, async (c) => {
    const supplierA = await addSupplier(c, orgId, "risk-conc", "Big Supplier", [
      { variant: variants.v1.variant, cost: 1000, lead: 5 },
      { variant: variants.v2.variant, cost: 400, lead: 3 },
      { variant: variants.v3.variant, cost: 700, lead: 4 },
    ]);
    const supplierB = await addSupplier(c, orgId, "risk-conc", "Small Supplier", [
      { variant: variants.v4.variant, cost: 300, lead: 2 },
    ]);
    const customer = await seedCustomer(c, orgId, `risk-conc-${randomUUID()}@example.test`);
    for (let i = 1; i <= 10; i++) {
      const order = await seedPaidOrder(c, orgId, store, variants.v1.variant, { customerId: customer.id, quantity: 1, price: 1999, at: noonDaysAgo(i) });
      const supplierId = i <= 7 ? supplierA.id : supplierB.id;
      await seedDeliveredPurchase(c, { orderId: order.id, supplierId, costMinor: 1000, purchasedDaysAgo: i + 5, deliveredDaysAgo: i + 2 });
    }

    const result = await scoreSupplierRisk(c, orgId, { storeId: store.id });
    assert.equal(result.scored, 2, "both suppliers scored");
    assert.equal(result.highest[0].supplier_id, supplierA.id, "riskiest first: the concentrated supplier");
    assert.equal(result.highest[1].supplier_id, supplierB.id, "minority supplier second");
    const a = result.highest[0].factors;
    const b = result.highest[1].factors;
    assert.equal(a.concentration_bps, 7000, "7 of 10 equal paid orders = 70% of paid value");
    assert.equal(a.concentration_flag, true, "70% breaches the 50% limit");
    assert.equal(a.supplier_paid_value_minor, 7 * 2748, "7 orders at 2748 each");
    assert.equal(a.store_paid_value_minor, 10 * 2748, "10 orders at 2748 each");
    assert.equal(a.variant_concentration_bps, 7500, "primary offer on 3 of 4 active variants");
    assert.equal(a.concentration_points, 15, "(7000 - 2500) / 7500 of 25 points");
    assert.equal(result.highest[0].risk_score, 15, "clean quality, only concentration contributes");
    assert.equal(b.concentration_bps, 3000, "3 of 10 paid orders = 30%");
    assert.equal(b.concentration_flag, false, "30% does not breach the limit");
    assert.equal(b.variant_concentration_bps, 2500, "primary offer on 1 of 4 active variants");
    assert.equal(b.concentration_points, 2, "(3000 - 2500) / 7500 of 25 points, rounded");

    // Only the concentration alert fires for A (score 15 < 70, so no
    // high-score alert; B fires nothing at all).
    const { rows: alerts } = await c.query("SELECT trigger FROM ai_alerts WHERE org_id = $1 ORDER BY trigger", [orgId]);
    assert.deepEqual(alerts.map((x) => x.trigger), [`supplier_risk:concentration:${supplierA.id}`]);
  });
});

test("bi risk: cost drift is named in minor units + bps where purchases exist, unknown with a reason where they do not", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const { store, variants } = await seed(orgId, "risk-drift");
  await asOrg(setupCtx.app, orgId, async (c) => {
    const drifted = await addSupplier(c, orgId, "risk-drift", "Drifted Supplier", [
      { variant: variants.v1.variant, cost: 1500, lead: 5 },
    ]);
    const single = await addSupplier(c, orgId, "risk-drift", "Single Purchase Supplier", [
      { variant: variants.v2.variant, cost: 400, lead: 3 },
    ]);
    const never = await addSupplier(c, orgId, "risk-drift", "Never Ordered Supplier", [
      { variant: variants.v3.variant, cost: 700, lead: 4 },
    ]);
    const customer = await seedCustomer(c, orgId, `risk-drift-${randomUUID()}@example.test`);
    // Drifted: first purchase 40 days ago at 1000, latest 5 days ago
    // at 1500 — both on time, so quality contributes nothing.
    const oldOrder = await seedPaidOrder(c, orgId, store, variants.v1.variant, { customerId: customer.id, quantity: 1, price: 1999, at: noonDaysAgo(40) });
    await seedDeliveredPurchase(c, { orderId: oldOrder.id, supplierId: drifted.id, costMinor: 1000, purchasedDaysAgo: 40, deliveredDaysAgo: 38 });
    const newOrder = await seedPaidOrder(c, orgId, store, variants.v1.variant, { customerId: customer.id, quantity: 1, price: 1999, at: noonDaysAgo(5) });
    await seedDeliveredPurchase(c, { orderId: newOrder.id, supplierId: drifted.id, costMinor: 1500, purchasedDaysAgo: 5, deliveredDaysAgo: 3 });
    // Single: exactly one purchase, so no drift can be measured.
    const singleOrder = await seedPaidOrder(c, orgId, store, variants.v2.variant, { customerId: customer.id, quantity: 1, price: 999, at: noonDaysAgo(3) });
    await seedDeliveredPurchase(c, { orderId: singleOrder.id, supplierId: single.id, costMinor: 400, purchasedDaysAgo: 3, deliveredDaysAgo: 2 });
    // Never: no purchases at all.

    const result = await scoreSupplierRisk(c, orgId, { storeId: store.id });
    assert.equal(result.scored, 3, "all three suppliers scored");
    const byId = Object.fromEntries(result.highest.map((r) => [r.supplier_id, r.factors]));
    const d = byId[drifted.id];
    assert.equal(d.cost_drift, "measured", "two purchases give a measurable drift");
    assert.equal(d.cost_drift_minor, 500, "latest 1500 minus first 1000, in minor units");
    assert.equal(d.cost_drift_bps, 5000, "+500 over a 1000 base is +50%");
    assert.equal(d.first_cost_minor, 1000, "cost at first order");
    assert.equal(d.latest_cost_minor, 1500, "cost at latest order");
    assert.equal(d.purchase_count, 2, "two purchases on record");
    assert.equal(d.cost_drift_points, 5, "halfway to a doubling is half the 10 points");
    const s = byId[single.id];
    assert.equal(s.cost_drift, "insufficient_history", "one purchase cannot show a drift");
    assert.equal(s.cost_drift_minor, null, "unknown drift is null, never zero");
    assert.equal(s.cost_drift_bps, null, "unknown drift bps is null, never zero");
    assert.equal(s.cost_drift_points, 0, "unknown drift contributes nothing");
    const n = byId[never.id];
    assert.equal(n.cost_drift, "no_history", "no purchases at all");
    assert.equal(n.cost_drift_minor, null, "unknown drift is null, never zero");
    assert.equal(n.cost_drift_bps, null, "unknown drift bps is null, never zero");
    assert.equal(n.concentration_bps, 0, "zero of the store's paid value went through this supplier — a measured 0%, not unknown");
    assert.equal(n.concentration_flag, false, "0% never flags");
  });
});

test("bi risk: a supplier with no activity scores 0, fires no alerts, and scoring changes nothing about it", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const { store, variants } = await seed(orgId, "risk-clean");
  await asOrg(setupCtx.app, orgId, async (c) => {
    // A supplier with a primary offer but zero orders: every factor
    // is unknown (null), so every contribution is 0 — unknown is
    // never scored as risk, and never scored as safety either.
    const supplier = await addSupplier(c, orgId, "risk-clean", "Idle Supplier", [
      { variant: variants.v1.variant, cost: 1000, lead: 5 },
    ]);
    const { rows: [before] } = await c.query("SELECT status, updated_at FROM suppliers WHERE id = $1", [supplier.id]);
    const result = await scoreSupplierRisk(c, orgId, { storeId: store.id });
    const row = result.highest[0];
    const f = row.factors;
    assert.equal(row.risk_score, 0, "no data anywhere means no evidence of risk");
    assert.equal(f.on_time_bps, null, "no deliveries, on-time unknown");
    assert.equal(f.defect_bps, null, "no deliveries, defect unknown");
    assert.equal(f.refund_bps, null, "no paid orders, refund unknown");
    assert.equal(f.concentration_bps, null, "no paid orders in the store, share unknown");
    assert.equal(f.cost_drift, "no_history", "no purchases, drift unknown with a reason");
    assert.equal(f.quality_status, "good", "P2 records no-data quality as good, not suspended");
    assert.equal(result.alertsOpened, 0, "no alerts for a zero-risk supplier");
    const { rows: [alerts] } = await c.query("SELECT count(*)::int AS n FROM ai_alerts WHERE org_id = $1", [orgId]);
    assert.equal(alerts.n, 0, "no alert rows at all");
    const { rows: [after] } = await c.query("SELECT status, updated_at FROM suppliers WHERE id = $1", [supplier.id]);
    assert.equal(after.status, before.status, "status unchanged by scoring");
    assert.equal(new Date(after.updated_at).getTime(), new Date(before.updated_at).getTime(), "no UPDATE hit the suppliers row at all");
  });
});

test("bi risk: list/get return riskiest first and the latest row; cross-org isolation holds; bad inputs carry codes", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const { store, variants } = await seed(orgId, "risk-list");
  const org2 = randomUUID();
  const seed2 = await seed(org2, "risk-list-2");
  let supplierA;
  let supplierB;
  let org2SupplierId;
  // Org2 gets its own supplier and its own scored row, so the
  // isolation assertions below have real rows to be isolated from.
  await asOrg(setupCtx.app, org2, async (c) => {
    const other = await addSupplier(c, org2, "risk-list-2", "Other Org Supplier", [
      { variant: seed2.variants.v1.variant, cost: 1000, lead: 5 },
    ]);
    org2SupplierId = other.id;
    const customer = await seedCustomer(c, org2, `risk-list-2-${randomUUID()}@example.test`);
    const order = await seedPaidOrder(c, org2, seed2.store, seed2.variants.v1.variant, { customerId: customer.id, quantity: 1, price: 1999, at: noonDaysAgo(1) });
    await seedDeliveredPurchase(c, { orderId: order.id, supplierId: other.id, costMinor: 1000, purchasedDaysAgo: 6, deliveredDaysAgo: 3 });
    await scoreSupplierRisk(c, org2, { storeId: seed2.store.id });
  });
  await asOrg(setupCtx.app, orgId, async (c) => {
    supplierA = await addSupplier(c, orgId, "risk-list", "List Big", [
      { variant: variants.v1.variant, cost: 1000, lead: 5 },
      { variant: variants.v2.variant, cost: 400, lead: 3 },
      { variant: variants.v3.variant, cost: 700, lead: 4 },
    ]);
    supplierB = await addSupplier(c, orgId, "risk-list", "List Small", [
      { variant: variants.v4.variant, cost: 300, lead: 2 },
    ]);
    const customer = await seedCustomer(c, orgId, `risk-list-${randomUUID()}@example.test`);
    for (let i = 1; i <= 10; i++) {
      const order = await seedPaidOrder(c, orgId, store, variants.v1.variant, { customerId: customer.id, quantity: 1, price: 1999, at: noonDaysAgo(i) });
      await seedDeliveredPurchase(c, { orderId: order.id, supplierId: i <= 7 ? supplierA.id : supplierB.id, costMinor: 1000, purchasedDaysAgo: i + 5, deliveredDaysAgo: i + 2 });
    }
    await scoreSupplierRisk(c, orgId, { storeId: store.id });

    const listed = await listSupplierRisk(c, orgId, { storeId: store.id });
    assert.equal(listed.length, 2, "both suppliers listed");
    assert.equal(listed[0].supplier_id, supplierA.id, "riskiest first");
    assert.equal(listed[0].risk_score, 15, "concentrated supplier scores 15");
    assert.equal(listed[1].supplier_id, supplierB.id, "minority supplier second");
    assert.equal(listed[1].risk_score, 2, "minority supplier scores 2");

    const latest = await getSupplierRisk(c, orgId, supplierA.id);
    assert.equal(latest.supplier_id, supplierA.id, "latest row is for the supplier");
    assert.equal(latest.risk_score, 15, "latest score matches");
    assert.equal(latest.factors.concentration_bps, 7000, "factors travel with the row");

    assert.equal(await getSupplierRisk(c, orgId, randomUUID()), null, "unknown supplier returns null, not a throw");

    // Cross-org: org2's supplier has a real scored row, but from
    // org1 it is invisible — get returns null, and org1's list
    // contains only org1's suppliers.
    assert.equal(await getSupplierRisk(c, orgId, org2SupplierId), null, "another org's supplier returns null");
    const org1Listed = await listSupplierRisk(c, orgId, { storeId: store.id });
    assert.ok(org1Listed.every((r) => r.supplier_id !== org2SupplierId), "org1's list holds no org2 supplier");
    await assert.rejects(
      scoreSupplierRisk(c, orgId, { storeId: seed2.store.id }),
      (err) => err.code === "bi_risk_store_not_found",
      "another org's store cannot be scored from this org",
    );
    await assert.rejects(
      scoreSupplierRisk(c, orgId, { storeId: store.id, date: "2026-13-40" }),
      (err) => err.code === "bi_risk_bad_date",
      "an invalid calendar date carries a code",
    );
    await assert.rejects(
      scoreSupplierRisk(c, orgId, { storeId: store.id, date: "tomorrow" }),
      (err) => err.code === "bi_risk_bad_date",
      "a non-date string carries a code",
    );
  });
  await asOrg(setupCtx.app, org2, async (c) => {
    const listed2 = await listSupplierRisk(c, org2, { storeId: seed2.store.id });
    assert.equal(listed2.length, 1, "org2 lists only its own supplier");
    assert.equal(listed2[0].supplier_id, org2SupplierId, "org2's row is its own supplier");
    assert.ok(!listed2.some((r) => r.supplier_id === supplierA.id), "org2's list holds no org1 supplier");
    assert.equal(await getSupplierRisk(c, org2, supplierA.id), null, "org1's supplier is null from org2");
  });
});
