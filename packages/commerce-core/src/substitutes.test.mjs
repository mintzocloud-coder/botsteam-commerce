// Real-Postgres tests for the Wave 0067 substitute-proposal
// engine (substitutes.mjs) + the 0067 state-total drift check.
//
//   TEST_DATABASE_URL=postgres://commerce_test:commerce_test@localhost:5432/commerce_test_67d node --test packages/commerce-core/src/substitutes.test.mjs
//
// Test files run serially because every file resets the same
// disposable database. DO NOT run concurrently with other
// DB-backed suites: setupTestDb drops every table.
import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID, createHash } from "node:crypto";
import { setupTestDb, teardownTestDb, asOrg, hasDb, skipReason } from "./db-setup.mjs";
import { priceCheckout } from "./pricing.mjs";
import { registerSupplier, walkCapability } from "./supplier-capabilities.mjs";
import { createPaymentSession, confirmPaidOrder } from "./order-capture.mjs";
import { createTestProvider } from "../../psp/src/test-provider.mjs";
import {
  proposeSubstitute, acceptSubstitute, rejectSubstitute, cancelSubstitute,
  expireProposals, expireSubstituteProposals, applySubstitute, fulfillSubstitute,
  getSubstitute, listSubstitutes,
} from "./substitutes.mjs";

let ctx;
const provider = createTestProvider({ webhookSecret: "substitutes-test-secret" });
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

const runAsOrg = (orgId, fn) => asOrg(ctx.app, orgId, fn);

// Seed a store + two variants. The original has `origStock`
// units on hand (0 = out of stock); the substitute always has a
// verified offer with a 5-day lead time and the given price.
async function seedScenario(orgId, slug, { origStock = 0, origPrice = 1999, subPrice = 1499, subLeadDays = 5, verified = true } = {}) {
  const seeded = await runAsOrg(orgId, async (c) => {
    await c.query("INSERT INTO organizations (id, slug, name) VALUES ($1, $2, $3) ON CONFLICT (id) DO NOTHING", [orgId, `${slug}-org`, `${slug} Org`]);
    const { rows: [brand] } = await c.query("INSERT INTO brands (org_id, slug, name) VALUES ($1, $2, $3) RETURNING id", [orgId, `${slug}-brand`, `${slug} Brand`]);
    const { rows: [store] } = await c.query(
      "INSERT INTO stores (org_id, brand_id, slug, name, default_currency, default_country) VALUES ($1, $2, $3, $4, 'USD', 'US') RETURNING id",
      [orgId, brand.id, `${slug}-store`, `${slug} Store`],
    );
    const { rows: [product] } = await c.query("INSERT INTO products (store_id, brand_id, slug, name, status) VALUES ($1, $2, $3, $4, 'active') RETURNING id", [store.id, brand.id, `${slug}-widget`, `${slug} Widget`]);
    const { rows: [orig] } = await c.query("INSERT INTO product_variants (product_id, sku, price_minor, currency, status) VALUES ($1, $2, $3, 'USD', 'active') RETURNING id", [product.id, `${slug}-ORIG`, origPrice]);
    const { rows: [sub] } = await c.query("INSERT INTO product_variants (product_id, sku, price_minor, currency, status) VALUES ($1, $2, $3, 'USD', 'active') RETURNING id", [product.id, `${slug}-SUB`, subPrice]);
    const supplier = await registerSupplier(c, orgId, { name: `Sub Supplier ${slug}`, adapter: "test" });
    const { rows: [sp] } = await c.query("INSERT INTO supplier_products (supplier_id, supplier_sku, title) VALUES ($1, $2, $3) RETURNING id", [supplier.id, `${slug}-SUP`, "Substitute Supply"]);
    const { rows: [offer] } = await c.query(
      "INSERT INTO supplier_offers (variant_id, supplier_product_id, cost_minor, currency, lead_time_days, is_primary) VALUES ($1, $2, 1000, 'USD', $3, true) RETURNING id",
      [sub.id, sp.id, subLeadDays],
    );
    await c.query("INSERT INTO inventory_records (org_id, variant_id, location_id, supplier_id, available_quantity, reserved_quantity) VALUES ($1, $2, 'default', $3, $4, 0)", [orgId, orig.id, supplier.id, origStock]);
    await c.query("INSERT INTO shipping_rules (org_id, store_id, country, rate_minor, currency) VALUES ($1, $2, 'US', 499, 'USD') ON CONFLICT DO NOTHING", [orgId, store.id]);
    await c.query("INSERT INTO tax_rules (org_id, store_id, country, name, rate_bps, inclusive) VALUES ($1, $2, 'US', 'US Sales Tax', 1000, false) ON CONFLICT DO NOTHING", [orgId, store.id]);
    return { store, brand, orig, sub, supplier, offer };
  });
  if (verified) {
    await runAsOrg(orgId, async (c) => {
      await walkCapability(c, orgId, { supplierId: seeded.supplier.id, capability: "create_order", to: "verified_sandbox", verifiedBy: "test" });
    });
  }
  return seeded;
}

// A placed (unpaid) order for the original variant, 1 x origPrice.
async function seedPlacedOrder(orgId, slug, { variant, store, price = 1999 }) {
  return runAsOrg(orgId, async (c) => {
    const { rows: [cart] } = await c.query("INSERT INTO carts (store_id, session_token_hash, currency, expires_at) VALUES ($1, $2, $3, now() + interval '1 day') RETURNING id", [store.id, tokenHash(`${slug}-cart`), "USD"]);
    const { rows: [quote] } = await c.query("INSERT INTO price_quotes (variant_id, unit_price_minor, currency, valid_from, valid_until) VALUES ($1, $2, 'USD', now(), now() + interval '1 hour') RETURNING id", [variant.id, price]);
    await c.query("INSERT INTO cart_items (cart_id, variant_id, quantity, unit_price_minor, currency) VALUES ($1, $2, 1, $3, 'USD')", [cart.id, variant.id, price]);
    const { rows: [checkout] } = await c.query("INSERT INTO checkout_sessions (cart_id, currency, expires_at) VALUES ($1, 'USD', now() + interval '1 hour') RETURNING id", [cart.id]);
    await c.query("INSERT INTO checkout_lines (checkout_id, variant_id, quote_id, quantity, unit_price_minor, currency) VALUES ($1, $2, $3, 1, $4, 'USD')", [checkout.id, variant.id, quote.id, price]);
    const priced = await priceCheckout(c, { checkoutId: checkout.id, country: "US" });
    const { rows: [customer] } = await c.query("INSERT INTO customers (org_id, email, name, status) VALUES ($1, $2, $3, 'active') RETURNING id", [orgId, `buyer-${slug}@example.test`, "Test Buyer"]);
    const { rows: [seq] } = await c.query("SELECT nextval('order_number_seq') AS n");
    const { rows: [order] } = await c.query(
      `INSERT INTO merchant_orders (store_id, checkout_id, order_number, status, currency, customer_id, freight_minor, tax_minor, discount_minor, price_quote_id)
       VALUES ($1, $2, $3, 'placed', 'USD', $4, $5, $6, $7, $8) RETURNING id`,
      [store.id, checkout.id, `ORD-${String(seq.n).padStart(6, "0")}`, customer.id, priced.freightMinor, priced.taxMinor, priced.discountMinor, priced.id],
    );
    await c.query("INSERT INTO merchant_order_lines (order_id, variant_id, quote_id, quantity, unit_price_minor, currency) VALUES ($1, $2, $3, 1, $4, 'USD')", [order.id, variant.id, quote.id, price]);
    return { orderId: order.id, totalMinor: priced.totalMinor };
  });
}

async function seedPaidOrder(orgId, slug, scenario) {
  const placed = await seedPlacedOrder(orgId, slug, { variant: scenario.orig, store: scenario.store });
  let session;
  await runAsOrg(orgId, async (c) => {
    session = await createPaymentSession(c, orgId, provider, { orderId: placed.orderId, buyer: BUYER });
    await provider.simulateCustomerPayment(c, { providerIntentId: session.providerIntentId, outcome: "authorized" });
    await provider.capturePayment(c, { providerIntentId: session.providerIntentId });
    await confirmPaidOrder(c, orgId, { providerIntentId: session.providerIntentId });
  });
  return { ...placed, providerIntentId: session.providerIntentId };
}

async function proposeFor(orgId, scenario, orderId, overrides = {}) {
  return runAsOrg(orgId, async (c) => proposeSubstitute(c, orgId, {
    orderId, originalVariantId: scenario.orig.id, substituteVariantId: scenario.sub.id,
    fitNote: "Same size, closest colour in stock", ...overrides,
  }));
}

test("substitutes: propose validates against real rows — price, fit and ETA from the promise engine", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const scenario = await seedScenario(orgId, "sub-propose");
  const placed = await seedPlacedOrder(orgId, "sub-propose-1", { variant: scenario.orig, store: scenario.store });
  const proposal = await proposeFor(orgId, scenario, placed.orderId);
  assert.equal(proposal.status, "proposed");
  assert.equal(proposal.priceMinor, 1499, "the proposal carries the substitute's real variant price");
  assert.equal(proposal.fitNote, "Same size, closest colour in stock");
  assert.equal(proposal.etaDays, 14, "5-day lead + 9-day US transit max = 14 days");
  const listed = await runAsOrg(orgId, async (c) => listSubstitutes(c, orgId, { orderId: placed.orderId }));
  assert.equal(listed.length, 1);
  assert.equal(listed[0].id, proposal.id);
  const trail = await runAsOrg(orgId, async (c) => {
    const { rows } = await c.query("SELECT action FROM audit_events WHERE org_id = $1 AND entity_id = $2", [orgId, proposal.id]);
    return rows;
  });
  assert.ok(trail.some((r) => r.action === "substitute_proposed"), "the proposal is on the decision trail");
});

test("substitutes: propose refuses an in-stock original, an unverified offer, a missing ETA and a non-line variant", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  // In-stock original: 3 on hand.
  const stocked = await seedScenario(orgId, "sub-stocked", { origStock: 3 });
  const placedStocked = await seedPlacedOrder(orgId, "sub-stocked-1", { variant: stocked.orig, store: stocked.store });
  await assert.rejects(
    proposeFor(orgId, stocked, placedStocked.orderId),
    (err) => err.code === "substitute_original_in_stock",
    "3 units on hand means no substitute is needed",
  );
  // Unverified supplier: the offer exists but no capability is verified.
  const unverified = await seedScenario(orgId, "sub-unverified", { verified: false });
  const placedUnverified = await seedPlacedOrder(orgId, "sub-unverified-1", { variant: unverified.orig, store: unverified.store });
  await assert.rejects(
    proposeFor(orgId, unverified, placedUnverified.orderId),
    (err) => err.code === "substitute_no_verified_offer",
  );
  // No ETA: the offer has no lead time, so the promise engine returns a named reason, never a guess.
  const noEta = await seedScenario(orgId, "sub-noeta", { subLeadDays: null });
  const placedNoEta = await seedPlacedOrder(orgId, "sub-noeta-1", { variant: noEta.orig, store: noEta.store });
  await assert.rejects(
    proposeFor(orgId, noEta, placedNoEta.orderId),
    (err) => err.code === "substitute_no_eta" && /no_lead_time_for_offer/.test(err.message),
  );
  // Same variant, original not on the order, unknown order.
  const scenario = await seedScenario(orgId, "sub-invalid");
  const placed = await seedPlacedOrder(orgId, "sub-invalid-1", { variant: scenario.orig, store: scenario.store });
  await assert.rejects(
    runAsOrg(orgId, async (c) => proposeSubstitute(c, orgId, { orderId: placed.orderId, originalVariantId: scenario.orig.id, substituteVariantId: scenario.orig.id })),
    (err) => err.code === "substitute_same_variant",
  );
  await assert.rejects(
    runAsOrg(orgId, async (c) => proposeSubstitute(c, orgId, { orderId: placed.orderId, originalVariantId: scenario.sub.id, substituteVariantId: scenario.orig.id })),
    (err) => err.code === "substitute_original_not_on_order",
    "the substitute variant is not a line on this order",
  );
  await assert.rejects(
    runAsOrg(orgId, async (c) => proposeSubstitute(c, orgId, { orderId: randomUUID(), originalVariantId: scenario.orig.id, substituteVariantId: scenario.sub.id })),
    (err) => err.code === "substitute_order_not_found",
  );
  // Nothing was proposed anywhere: all refusals left no rows.
  assert.equal((await runAsOrg(orgId, async (c) => listSubstitutes(c, orgId, {}))).length, 0);
});

test("substitutes: accept -> apply on an unpaid order creates a replacement order at the agreed price and cancels the original", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const scenario = await seedScenario(orgId, "sub-unpaid");
  const placed = await seedPlacedOrder(orgId, "sub-unpaid-1", { variant: scenario.orig, store: scenario.store });
  assert.equal(placed.totalMinor, 2748, "1 x 1999 + 499 freight + 250 tax");
  const proposal = await proposeFor(orgId, scenario, placed.orderId);
  const accepted = await runAsOrg(orgId, async (c) => acceptSubstitute(c, orgId, proposal.id));
  assert.equal(accepted.status, "accepted");
  const applied = await runAsOrg(orgId, async (c) => applySubstitute(c, orgId, proposal.id, provider));
  assert.equal(applied.refundedMinor, 0, "an unpaid order has nothing to refund");
  assert.equal(applied.extraChargeDueMinor, 0);
  assert.equal(applied.replacementOrder.status, "placed");
  assert.equal(applied.replacementOrder.totalMinor, 1499, "the replacement is goods-only at the agreed price");
  assert.notEqual(applied.replacementOrder.id, placed.orderId, "the replacement is a new order, not an edit of the original");
  assert.equal(applied.originalOrder.status, "cancelled", "the unpaid original is cancelled so only one live order proceeds");
  const line = await runAsOrg(orgId, async (c) => {
    const { rows: [row] } = await c.query("SELECT variant_id, unit_price_minor FROM merchant_order_lines WHERE order_id = $1", [applied.replacementOrder.id]);
    return row;
  });
  assert.equal(line.variant_id, scenario.sub.id, "the replacement line carries the substitute variant");
  assert.equal(Number(line.unit_price_minor), 1499);
  // The original line is untouched: order lines are immutable.
  const origLine = await runAsOrg(orgId, async (c) => {
    const { rows: [row] } = await c.query("SELECT variant_id, unit_price_minor FROM merchant_order_lines WHERE order_id = $1", [placed.orderId]);
    return row;
  });
  assert.equal(origLine.variant_id, scenario.orig.id);
  assert.equal(Number(origLine.unit_price_minor), 1999);
  const fulfilled = await runAsOrg(orgId, async (c) => fulfillSubstitute(c, orgId, proposal.id));
  assert.equal(fulfilled.status, "fulfilled");
});

test("substitutes: apply on a PAID order refunds the price difference exactly once — never double-charged", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const scenario = await seedScenario(orgId, "sub-paid");
  const paid = await seedPaidOrder(orgId, "sub-paid-1", scenario);
  const proposal = await proposeFor(orgId, scenario, paid.orderId);
  await runAsOrg(orgId, async (c) => acceptSubstitute(c, orgId, proposal.id));
  const applied = await runAsOrg(orgId, async (c) => applySubstitute(c, orgId, proposal.id, provider));
  assert.equal(applied.refundedMinor, 500, "1999 - 1499 = 500 refunded");
  assert.equal(applied.replacementOrder.status, "placed");
  assert.equal(applied.replacementOrder.totalMinor, 1499, "the replacement carries the substitute at the agreed price");
  assert.equal(applied.originalOrder.status, "partially_refunded", "the refund walks the original to partially_refunded");
  // Exactly one refund row and one payment intent: the refund path
  // ran once, and no second charge exists.
  const money = await runAsOrg(orgId, async (c) => {
    const { rows: [r] } = await c.query("SELECT COUNT(*)::int AS n, COALESCE(SUM(amount_minor), 0)::int AS total FROM refunds WHERE order_id = $1", [paid.orderId]);
    const { rows: [i] } = await c.query("SELECT COUNT(*)::int AS n FROM payment_intents WHERE order_id = $1", [paid.orderId]);
    const { rows: [replacementIntents] } = await c.query("SELECT COUNT(*)::int AS n FROM payment_intents WHERE order_id = $1", [applied.replacementOrder.id]);
    return { refunds: r, intents: i.n, replacementIntents: replacementIntents.n };
  });
  assert.equal(money.refunds.n, 1, "exactly one refund");
  assert.equal(money.refunds.total, 500, "the refund is exactly the price difference");
  assert.equal(money.intents, 1, "no second payment intent was created on the original");
  assert.equal(money.replacementIntents, 0, "the replacement order was never charged — the paid money covers it");
  const fulfilled = await runAsOrg(orgId, async (c) => fulfillSubstitute(c, orgId, proposal.id));
  assert.equal(fulfilled.status, "fulfilled");
});

test("substitutes: a dearer substitute on a paid order leaves the extra amount due, never charged in full", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const scenario = await seedScenario(orgId, "sub-dearer", { subPrice: 2499 });
  const paid = await seedPaidOrder(orgId, "sub-dearer-1", scenario);
  const proposal = await proposeFor(orgId, scenario, paid.orderId);
  assert.equal(proposal.priceMinor, 2499);
  await runAsOrg(orgId, async (c) => acceptSubstitute(c, orgId, proposal.id));
  const applied = await runAsOrg(orgId, async (c) => applySubstitute(c, orgId, proposal.id, provider));
  assert.equal(applied.refundedMinor, 0, "nothing is refunded when the substitute costs more");
  assert.equal(applied.extraChargeDueMinor, 500, "2499 - 1999 = 500 still due");
  assert.match(applied.chargeGap, /double-charge/, "the gap names why the replacement is not charged in full");
  assert.equal(applied.replacementOrder.status, "placed", "the replacement stays placed and unpaid");
  assert.equal(applied.replacementOrder.totalMinor, 2499);
  assert.equal(applied.originalOrder.status, "paid", "the original stays paid — no refund, no extra charge");
  const money = await runAsOrg(orgId, async (c) => {
    const { rows: [r] } = await c.query("SELECT COUNT(*)::int AS n FROM refunds WHERE order_id = $1", [paid.orderId]);
    const { rows: [i] } = await c.query("SELECT COUNT(*)::int AS n FROM payment_intents WHERE order_id = $1", [applied.replacementOrder.id]);
    return { refunds: r.n, replacementIntents: i.n };
  });
  assert.equal(money.refunds, 0, "no refund was issued");
  assert.equal(money.replacementIntents, 0, "the replacement was never charged");
});

test("substitutes: reject, cancel, expire and the illegal edges", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const scenario = await seedScenario(orgId, "sub-edges");
  const placed = await seedPlacedOrder(orgId, "sub-edges-1", { variant: scenario.orig, store: scenario.store });
  // Reject path.
  const rejected = await proposeFor(orgId, scenario, placed.orderId);
  const rejectedRow = await runAsOrg(orgId, async (c) => rejectSubstitute(c, orgId, rejected.id));
  assert.equal(rejectedRow.status, "rejected");
  await assert.rejects(
    runAsOrg(orgId, async (c) => acceptSubstitute(c, orgId, rejected.id)),
    (err) => err.code === "invalid_transition",
    "a rejected proposal cannot be accepted",
  );
  // Cancel path: accepted -> cancelled.
  const cancelled = await proposeFor(orgId, scenario, placed.orderId);
  await runAsOrg(orgId, async (c) => acceptSubstitute(c, orgId, cancelled.id));
  const cancelledRow = await runAsOrg(orgId, async (c) => cancelSubstitute(c, orgId, cancelled.id));
  assert.equal(cancelledRow.status, "cancelled");
  await assert.rejects(
    runAsOrg(orgId, async (c) => fulfillSubstitute(c, orgId, cancelled.id)),
    (err) => err.code === "substitute_not_accepted",
    "a cancelled proposal cannot be fulfilled",
  );
  // Fulfil before apply is refused.
  const notApplied = await proposeFor(orgId, scenario, placed.orderId);
  await runAsOrg(orgId, async (c) => acceptSubstitute(c, orgId, notApplied.id));
  await assert.rejects(
    runAsOrg(orgId, async (c) => fulfillSubstitute(c, orgId, notApplied.id)),
    (err) => err.code === "substitute_not_applied",
  );
  // Apply on a merely-proposed row is refused.
  const merelyProposed = await proposeFor(orgId, scenario, placed.orderId);
  await assert.rejects(
    runAsOrg(orgId, async (c) => applySubstitute(c, orgId, merelyProposed.id, provider)),
    (err) => err.code === "substitute_not_accepted",
  );
  // Unknown id.
  await assert.rejects(
    runAsOrg(orgId, async (c) => acceptSubstitute(c, orgId, randomUUID())),
    (err) => err.code === "substitute_not_found",
  );
  // Expire: a fresh proposal is too young; a backdated one expires.
  const fresh = await proposeFor(orgId, scenario, placed.orderId);
  const stale = await proposeFor(orgId, scenario, placed.orderId);
  await runAsOrg(orgId, async (c) => {
    await c.query("UPDATE substitute_proposals SET created_at = now() - interval '8 days' WHERE id = $1", [stale.id]);
  });
  const sweep = await runAsOrg(orgId, async (c) => expireSubstituteProposals(c, orgId));
  assert.equal(sweep.expired, 1, "only the 8-day-old proposal expires");
  assert.deepEqual(sweep.ids, [stale.id]);
  assert.equal((await runAsOrg(orgId, async (c) => getSubstitute(c, orgId, stale.id))).status, "expired");
  assert.equal((await runAsOrg(orgId, async (c) => getSubstitute(c, orgId, fresh.id))).status, "proposed");
  const again = await runAsOrg(orgId, async (c) => expireProposals(c, orgId, { olderThanDays: 7 }));
  assert.equal(again.expired, 0, "the sweep is idempotent — nothing left to expire");
  await assert.rejects(
    runAsOrg(orgId, async (c) => expireProposals(c, orgId, { olderThanDays: -1 })),
    (err) => err.code === "invalid_expiry_days",
  );
});

test("substitutes: RLS isolation — another org reads and writes nothing", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const otherOrgId = randomUUID();
  const scenario = await seedScenario(orgId, "sub-rls");
  const placed = await seedPlacedOrder(orgId, "sub-rls-1", { variant: scenario.orig, store: scenario.store });
  const proposal = await proposeFor(orgId, scenario, placed.orderId);
  assert.equal((await runAsOrg(otherOrgId, async (c) => listSubstitutes(c, otherOrgId, {}))).length, 0);
  assert.equal(await runAsOrg(otherOrgId, async (c) => getSubstitute(c, otherOrgId, proposal.id)), null);
  await assert.rejects(
    runAsOrg(otherOrgId, async (c) => acceptSubstitute(c, otherOrgId, proposal.id)),
    (err) => err.code === "substitute_not_found",
    "a foreign proposal cannot be accepted",
  );
  // The proposal is untouched in its own org.
  assert.equal((await runAsOrg(orgId, async (c) => getSubstitute(c, orgId, proposal.id))).status, "proposed");
});

test("substitutes drift: migration 0067 state total is 841 with the 6 substitute_proposals edges", { skip: !hasDb && skipReason }, async () => {
  const total = await ctx.app.query("SELECT COUNT(*)::int AS n FROM state_transitions");
  assert.equal(total.rows[0].n, 841, "672 (through 0066) + 63 (0067) + 3 (0071 owner_conversations) + 13 (0072 whatsapp) + 35 (0073 supplier fallbacks) + 19 (0074: 1 fulfillments + 5 shipment_carriers + 13 shipment_ndr_cases)  + 16 (0075: 5 telegram_bots + 3 telegram_chats + 5 telegram_monitored_channels + 3 telegram_listings) = 841");
  const { rows } = await ctx.app.query(
    "SELECT from_status, to_status FROM state_transitions WHERE entity = 'substitute_proposals' ORDER BY from_status NULLS FIRST, to_status",
  );
  assert.deepEqual(rows.map((r) => [r.from_status, r.to_status]), [
    [null, "proposed"],
    ["accepted", "cancelled"],
    ["accepted", "fulfilled"],
    ["proposed", "accepted"],
    ["proposed", "expired"],
    ["proposed", "rejected"],
  ]);
});
