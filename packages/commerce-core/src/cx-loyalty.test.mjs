// Real-Postgres tests for the Wave 0063 loyalty engine:
// loyalty programs + tiers, earn/redeem, gift cards, store
// credit, referrals, and the checkout redemption hook.
//
//   TEST_DATABASE_URL=postgres://commerce_test:commerce_test@localhost:5432/commerce_test_0063_loyalty
//
// Test files run serially because every file resets the same disposable database.
// DO NOT run concurrently with other DB-backed suites: setupTestDb drops every table.
import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID, createHash } from "node:crypto";
import { setupTestDb, teardownTestDb, asOrg, hasDb, skipReason } from "./db-setup.mjs";
import { setPolicy } from "./ai-manager.mjs";
import {
  createReturnRequest,
  approveReturn,
} from "./cx-returns.mjs";
import {
  computeTier,
  getLoyaltyProgram,
  createLoyaltyProgram,
  updateLoyaltyProgram,
  activateLoyaltyProgram,
  pauseLoyaltyProgram,
  archiveLoyaltyProgram,
  getLoyaltyAccount,
  earnPointsForOrder,
  redeemPointsForDiscount,
  listLoyaltyLedger,
  purchaseGiftCard,
  lookupGiftCardByCode,
  listGiftCardTransactions,
  redeemGiftCard,
  refundGiftCard,
  expireGiftCard,
  voidGiftCard,
  getStoreCreditBalance,
  listStoreCreditLedger,
  grantStoreCredit,
  spendStoreCredit,
  grantStoreCreditForReturn,
  createReferralCode,
  getReferralByCode,
  listReferralsForReferrer,
  applyReferralCode,
  rewardReferralForOrder,
  applyCheckoutRedemption,
} from "./cx-loyalty.mjs";

let ctx;
const orgA = randomUUID();
let storeA;
let customerA;
let variantA;
let quoteA;

test.before(async () => {
  if (!hasDb) return;
  ctx = await setupTestDb();
  await runAsOrg(orgA, async (c) => {
    const seeded = await seedOrgStore(c, orgA, "cx-loyalty-a");
    storeA = seeded.storeId;
    customerA = seeded.customerId;
    const v = await seedVariant(c, storeA, seeded.brandId, "cx-loyalty-a-v1", 2000);
    variantA = v.variantId;
    quoteA = v.quoteId;
  });
});

function runAsOrg(orgId, fn) {
  return asOrg(ctx.app, orgId, fn);
}

function tokenHash(seed) {
  return createHash("sha256").update(seed).digest("hex");
}

async function seedOrgStore(client, orgId, slug, currency = "USD") {
  await client.query(
    "INSERT INTO organizations (id, slug, name) VALUES ($1, $2, $3) ON CONFLICT (id) DO NOTHING",
    [orgId, slug, `${slug} Org`],
  );
  const { rows: [brand] } = await client.query(
    "INSERT INTO brands (org_id, slug, name) VALUES ($1, $2, $3) RETURNING id",
    [orgId, `${slug}-brand`, `${slug} Brand`],
  );
  const { rows: [store] } = await client.query(
    "INSERT INTO stores (org_id, brand_id, slug, name, default_currency, default_country) VALUES ($1, $2, $3, $4, $5, 'US') RETURNING id",
    [orgId, brand.id, `${slug}-store`, `${slug} Store`, currency],
  );
  const { rows: [customer] } = await client.query(
    "INSERT INTO customers (org_id, email, name) VALUES ($1, $2, $3) RETURNING id",
    [orgId, `${slug}@example.test`, `${slug} Customer`],
  );
  const { rows: [customerB] } = await client.query(
    "INSERT INTO customers (org_id, email, name) VALUES ($1, $2, $3) RETURNING id",
    [orgId, `${slug}-b@example.test`, `${slug} Customer B`],
  );
  return { brandId: brand.id, storeId: store.id, customerId: customer.id, customerIdB: customerB.id };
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

// An order placed (or paid) for the seeded variant. total_minor is
// trigger-maintained from the lines: qty * unitPrice.
async function seedOrder(client, { orgId, storeId, customerId, slug, variantId, quoteId, qty, unitPrice, currency = "USD", status = "placed" }) {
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
    `INSERT INTO merchant_orders (store_id, checkout_id, order_number, status, currency, freight_minor, tax_minor, discount_minor, price_quote_id, customer_id)
     VALUES ($1, $2, $3, 'placed', $4, 0, 0, 0, $5, $6) RETURNING id`,
    [storeId, checkout.id, `ORD-${slug}-${seq.n}`, currency, cpq.id, customerId],
  );
  const { rows: [line] } = await client.query(
    "INSERT INTO merchant_order_lines (order_id, variant_id, quote_id, quantity, unit_price_minor, currency) VALUES ($1, $2, $3, $4, $5, $6) RETURNING id",
    [order.id, variantId, quoteId, qty, unitPrice, currency],
  );
  if (status === "paid") {
    await client.query("UPDATE merchant_orders SET status = 'paid' WHERE id = $1", [order.id]);
  }
  return { orderId: order.id, lineId: line.id, totalMinor, checkoutId: checkout.id };
}

async function seedPrimaryOffer(client, orgId, variantId, costMinor) {
  const { rows: [supplier] } = await client.query(
    "INSERT INTO suppliers (org_id, name, adapter) VALUES ($1, $2, 'cj') RETURNING id",
    [orgId, `loyalty-supplier-${randomUUID().slice(0, 8)}`],
  );
  const { rows: [sp] } = await client.query(
    "INSERT INTO supplier_products (supplier_id, supplier_sku, title) VALUES ($1, $2, $3) RETURNING id",
    [supplier.id, `LOYALTY-SKU-${randomUUID().slice(0, 8)}`, "Loyalty Supplier Product"],
  );
  const { rows: [offer] } = await client.query(
    "INSERT INTO supplier_offers (variant_id, supplier_product_id, cost_minor, currency, is_primary) VALUES ($1, $2, $3, 'USD', true) RETURNING id",
    [variantId, sp.id, costMinor],
  );
  return offer.id;
}

test.after(async () => {
  if (ctx) await teardownTestDb(ctx);
});

// ---- Program + tiers ----

test("program: create is born draft with defaults; duplicate create is refused", { skip: !hasDb && skipReason }, async () => {
  const program = await runAsOrg(orgA, (c) => createLoyaltyProgram(c, orgA, {
    storeId: storeA,
    pointsPer1000Minor: 100,
    pointsValueMinor: 2,
    tier1Name: "Silver",
    tier1MinLifetimePoints: 100,
    tier2Name: "Gold",
    tier2MinLifetimePoints: 500,
    tier3Name: "Platinum",
    tier3MinLifetimePoints: 1000,
    expiryDays: 365,
  }));
  assert.equal(program.status, "draft");
  assert.equal(program.pointsPer1000Minor, 100);
  assert.equal(program.pointsValueMinor, 2);
  assert.equal(program.tier2Name, "Gold");
  assert.equal(program.expiryDays, 365);
  await assert.rejects(
    runAsOrg(orgA, (c) => createLoyaltyProgram(c, orgA, { storeId: storeA })),
    (err) => err.code === "loyalty_program_exists",
  );
});

test("program: zod rejects a bad rate and names the field path", { skip: !hasDb && skipReason }, async () => {
  await assert.rejects(
    runAsOrg(orgA, (c) => createLoyaltyProgram(c, orgA, { storeId: storeA, pointsPer1000Minor: -5 })),
    (err) => {
      assert.ok(Array.isArray(err.issues), "a zod error carries issues");
      assert.deepEqual(err.issues[0].path, ["pointsPer1000Minor"]);
      return true;
    },
  );
  await assert.rejects(
    runAsOrg(orgA, (c) => updateLoyaltyProgram(c, orgA, storeA, {})),
    (err) => {
      assert.ok(Array.isArray(err.issues), "a zod error carries issues");
      return true;
    },
  );
});

test("program: machine draft -> active -> paused -> active -> archived; illegal edges refuse", { skip: !hasDb && skipReason }, async () => {
  const active = await runAsOrg(orgA, (c) => activateLoyaltyProgram(c, orgA, storeA));
  assert.equal(active.status, "active");
  const paused = await runAsOrg(orgA, (c) => pauseLoyaltyProgram(c, orgA, storeA));
  assert.equal(paused.status, "paused");
  await assert.rejects(
    runAsOrg(orgA, (c) => archiveLoyaltyProgram(c, orgA, storeA)),
    (err) => err.code === "invalid_transition",
    "paused -> archived is not an edge",
  );
  const reactivated = await runAsOrg(orgA, (c) => activateLoyaltyProgram(c, orgA, storeA));
  assert.equal(reactivated.status, "active");
  const updated = await runAsOrg(orgA, (c) => updateLoyaltyProgram(c, orgA, storeA, { pointsValueMinor: 5 }));
  assert.equal(updated.pointsValueMinor, 5);
  const archived = await runAsOrg(orgA, (c) => archiveLoyaltyProgram(c, orgA, storeA));
  assert.equal(archived.status, "archived");
  await assert.rejects(
    runAsOrg(orgA, (c) => updateLoyaltyProgram(c, orgA, storeA, { pointsValueMinor: 1 })),
    (err) => err.code === "loyalty_program_archived",
  );
  await assert.rejects(
    runAsOrg(orgA, (c) => activateLoyaltyProgram(c, orgA, storeA)),
    (err) => err.code === "invalid_transition",
  );
});

test("computeTier: highest met tier wins, else null; unused tiers are skipped", { skip: !hasDb && skipReason }, async () => {
  const program = {
    tier1Name: "Silver", tier1MinLifetimePoints: 100,
    tier2Name: "Gold", tier2MinLifetimePoints: 500,
    tier3Name: null, tier3MinLifetimePoints: null,
  };
  assert.equal(computeTier(program, 0), null);
  assert.equal(computeTier(program, 99), null);
  assert.equal(computeTier(program, 100), "Silver");
  assert.equal(computeTier(program, 499), "Silver");
  assert.equal(computeTier(program, 500), "Gold");
  assert.equal(computeTier(program, 100000), "Gold");
  assert.equal(computeTier(null, 100), null);
});

// ---- Earn ----

test("earn: a paid order credits floor(total * rate / 1000) points and sets the tier; a second earn is a no-op", { skip: !hasDb && skipReason }, async () => {
  const order = await runAsOrg(orgA, (c) => seedOrder(c, {
    orgId: orgA, storeId: storeA, customerId: customerA, slug: "earn-1",
    variantId: variantA, quoteId: quoteA, qty: 3, unitPrice: 2000, status: "paid",
  }));
  assert.equal(order.totalMinor, 6000);
  // Fresh program for this test's store: use a second store so the
  // archived program above does not interfere.
  const { storeId: storeB, customerId: customerC } = await runAsOrg(orgA, async (c) => {
    const s = await seedOrgStore(c, orgA, "cx-loyalty-b");
    return { storeId: s.storeId, customerId: s.customerId };
  });
  await runAsOrg(orgA, async (c) => {
    await createLoyaltyProgram(c, orgA, {
      storeId: storeB, pointsPer1000Minor: 100, pointsValueMinor: 1,
      tier1Name: "Silver", tier1MinLifetimePoints: 100,
      tier2Name: "Gold", tier2MinLifetimePoints: 500,
    });
    await activateLoyaltyProgram(c, orgA, storeB);
  });
  const orderB = await runAsOrg(orgA, (c) => seedOrder(c, {
    orgId: orgA, storeId: storeB, customerId: customerC, slug: "earn-2",
    variantId: variantA, quoteId: quoteA, qty: 3, unitPrice: 2000, status: "paid",
  }));
  const earned = await runAsOrg(orgA, (c) => earnPointsForOrder(c, orgA, storeB, orderB.orderId));
  assert.equal(earned.alreadyEarned, false);
  assert.equal(earned.pointsEarned, 600, "floor(6000 * 100 / 1000)");
  assert.equal(earned.account.pointsBalance, 600);
  assert.equal(earned.account.lifetimePoints, 600);
  assert.equal(earned.account.tier, "Gold");
  assert.equal(earned.ledger.kind, "earn");
  assert.equal(earned.ledger.pointsDelta, 600);
  assert.equal(earned.ledger.balanceAfter, 600);
  assert.equal(earned.ledger.orderId, orderB.orderId);
  const again = await runAsOrg(orgA, (c) => earnPointsForOrder(c, orgA, storeB, orderB.orderId));
  assert.equal(again.alreadyEarned, true);
  assert.equal(again.pointsEarned, 600);
  const account = await runAsOrg(orgA, (c) => getLoyaltyAccount(c, orgA, storeB, customerC));
  assert.equal(account.pointsBalance, 600, "no double credit");
  const ledger = await runAsOrg(orgA, (c) => listLoyaltyLedger(c, orgA, storeB, customerC));
  assert.equal(ledger.length, 1);
  // The archived-program store refuses earning; the unpaid order refuses too.
  await assert.rejects(
    runAsOrg(orgA, (c) => earnPointsForOrder(c, orgA, storeA, order.orderId)),
    (err) => err.code === "loyalty_program_not_active",
  );
  const unpaid = await runAsOrg(orgA, (c) => seedOrder(c, {
    orgId: orgA, storeId: storeB, customerId: customerC, slug: "earn-3",
    variantId: variantA, quoteId: quoteA, qty: 1, unitPrice: 2000, status: "placed",
  }));
  await assert.rejects(
    runAsOrg(orgA, (c) => earnPointsForOrder(c, orgA, storeB, unpaid.orderId)),
    (err) => err.code === "order_not_paid",
  );
});

// ---- Redeem ----

test("redeem: debits points, returns discount = points * value, and caps at the order total", { skip: !hasDb && skipReason }, async () => {
  const { storeId: storeC, customerId: customerC } = await runAsOrg(orgA, async (c) => {
    const s = await seedOrgStore(c, orgA, "cx-loyalty-c");
    return { storeId: s.storeId, customerId: s.customerId };
  });
  await runAsOrg(orgA, async (c) => {
    await createLoyaltyProgram(c, orgA, { storeId: storeC, pointsPer1000Minor: 100, pointsValueMinor: 2 });
    await activateLoyaltyProgram(c, orgA, storeC);
  });
  const order = await runAsOrg(orgA, (c) => seedOrder(c, {
    orgId: orgA, storeId: storeC, customerId: customerC, slug: "redeem-1",
    variantId: variantA, quoteId: quoteA, qty: 3, unitPrice: 2000, status: "paid",
  }));
  const earned = await runAsOrg(orgA, (c) => earnPointsForOrder(c, orgA, storeC, order.orderId));
  assert.equal(earned.pointsEarned, 600);
  const redeemed = await runAsOrg(orgA, (c) => redeemPointsForDiscount(c, orgA, storeC, customerC, 100, { orderTotalMinor: 6000, orderId: order.orderId }));
  assert.equal(redeemed.discountMinor, 200, "100 points * 2 minor");
  assert.equal(redeemed.pointsRedeemed, 100);
  assert.equal(redeemed.pointsBalance, 500);
  assert.equal(redeemed.marginFloor.checked, false, "no cost data — floor unchecked, never guessed");
  // Over-redeem against the balance refuses; over-redeem against
  // the total caps at whole points under the total.
  await assert.rejects(
    runAsOrg(orgA, (c) => redeemPointsForDiscount(c, orgA, storeC, customerC, 501, { orderTotalMinor: 6000 })),
    (err) => err.code === "insufficient_points",
  );
  const capped = await runAsOrg(orgA, (c) => redeemPointsForDiscount(c, orgA, storeC, customerC, 500, { orderTotalMinor: 300 }));
  assert.equal(capped.pointsRedeemed, 150, "floor(300 / 2) whole points");
  assert.equal(capped.discountMinor, 300);
  assert.equal(capped.pointsBalance, 350);
});

test("redeem: the margin floor refuses a discount that breaks it, and passes one that does not", { skip: !hasDb && skipReason }, async () => {
  const { storeId: storeD, customerId: customerC } = await runAsOrg(orgA, async (c) => {
    const s = await seedOrgStore(c, orgA, "cx-loyalty-d");
    return { storeId: s.storeId, customerId: s.customerId };
  });
  await runAsOrg(orgA, async (c) => {
    await createLoyaltyProgram(c, orgA, { storeId: storeD, pointsPer1000Minor: 1000, pointsValueMinor: 10 });
    await activateLoyaltyProgram(c, orgA, storeD);
    await setPolicy(c, orgA, { authorityMode: "supervised_autonomy", marginFloorBps: 1000 });
    await seedPrimaryOffer(c, orgA, variantA, 1000);
  });
  const order = await runAsOrg(orgA, (c) => seedOrder(c, {
    orgId: orgA, storeId: storeD, customerId: customerC, slug: "floor-1",
    variantId: variantA, quoteId: quoteA, qty: 1, unitPrice: 2000, status: "paid",
  }));
  const earned = await runAsOrg(orgA, (c) => earnPointsForOrder(c, orgA, storeD, order.orderId));
  assert.equal(earned.pointsEarned, 2000, "floor(2000 * 1000 / 1000)");
  // Floor: cost 1000 + 1000 bps = 1100. Discounting 2000 -> 1000 breaks it.
  await assert.rejects(
    runAsOrg(orgA, (c) => redeemPointsForDiscount(c, orgA, storeD, customerC, 100, { orderTotalMinor: 2000, variantId: variantA, orderId: order.orderId })),
    (err) => err.code === "margin_floor_violated",
  );
  const ok = await runAsOrg(orgA, (c) => redeemPointsForDiscount(c, orgA, storeD, customerC, 50, { orderTotalMinor: 2000, variantId: variantA, orderId: order.orderId }));
  assert.equal(ok.discountMinor, 500);
  assert.equal(ok.marginFloor.checked, true);
  assert.equal(ok.marginFloor.passes, true);
  assert.equal(ok.marginFloor.floorPriceMinor, 1100);
  const account = await runAsOrg(orgA, (c) => getLoyaltyAccount(c, orgA, storeD, customerC));
  assert.equal(account.pointsBalance, 1950, "the refused redemption spent nothing");
});

// ---- Gift cards ----

test("gift cards: purchase mints a code, stores only its hash, and lookup never returns the code", { skip: !hasDb && skipReason }, async () => {
  const { storeId: storeE } = await runAsOrg(orgA, async (c) => {
    const s = await seedOrgStore(c, orgA, "cx-loyalty-e");
    return { storeId: s.storeId };
  });
  const purchased = await runAsOrg(orgA, (c) => purchaseGiftCard(c, orgA, storeE, { amountMinor: 5000, currency: "USD" }));
  assert.match(purchased.code, /^GC-[0-9a-f]{24}$/);
  assert.equal(purchased.giftCard.initialMinor, 5000);
  assert.equal(purchased.giftCard.balanceMinor, 5000);
  assert.equal(purchased.giftCard.status, "active");
  assert.equal(purchased.transaction.kind, "purchase");
  assert.equal(purchased.transaction.amountMinor, 5000);
  assert.equal(purchased.transaction.balanceAfter, 5000);
  assert.ok(!("code" in purchased.giftCard) && !("codeHash" in purchased.giftCard) && !("code_hash" in purchased.giftCard));
  const stored = await runAsOrg(orgA, async (c) => {
    const { rows: [row] } = await c.query("SELECT code_hash FROM gift_cards WHERE id = $1", [purchased.giftCard.id]);
    return row;
  });
  assert.equal(stored.code_hash, createHash("sha256").update(purchased.code).digest("hex"));
  assert.notEqual(stored.code_hash, purchased.code);
  const lookedUp = await runAsOrg(orgA, (c) => lookupGiftCardByCode(c, orgA, purchased.code));
  assert.equal(lookedUp.balanceMinor, 5000);
  assert.equal(lookedUp.status, "active");
  assert.ok(!("code" in lookedUp) && !("codeHash" in lookedUp));
  await assert.rejects(
    runAsOrg(orgA, (c) => lookupGiftCardByCode(c, orgA, "GC-000000000000000000000000")),
    (err) => err.code === "gift_card_not_found",
  );
  await assert.rejects(
    runAsOrg(orgA, (c) => purchaseGiftCard(c, orgA, storeE, { amountMinor: 0, currency: "USD" })),
    (err) => {
      assert.ok(Array.isArray(err.issues), "a zod error carries issues");
      assert.deepEqual(err.issues[0].path, ["amountMinor"]);
      return true;
    },
  );
});

test("gift cards: partial redemption, redeem-to-zero, per-order idempotency, and currency mismatch", { skip: !hasDb && skipReason }, async () => {
  const { storeId: storeF, customerId: customerC } = await runAsOrg(orgA, async (c) => {
    const s = await seedOrgStore(c, orgA, "cx-loyalty-f");
    return { storeId: s.storeId, customerId: s.customerId };
  });
  const { code } = await runAsOrg(orgA, (c) => purchaseGiftCard(c, orgA, storeF, { amountMinor: 5000, currency: "USD" }));
  const order1 = await runAsOrg(orgA, (c) => seedOrder(c, {
    orgId: orgA, storeId: storeF, customerId: customerC, slug: "gc-1",
    variantId: variantA, quoteId: quoteA, qty: 1, unitPrice: 2000, status: "placed",
  }));
  const order2 = await runAsOrg(orgA, (c) => seedOrder(c, {
    orgId: orgA, storeId: storeF, customerId: customerC, slug: "gc-2",
    variantId: variantA, quoteId: quoteA, qty: 1, unitPrice: 2000, status: "placed",
  }));
  const first = await runAsOrg(orgA, (c) => redeemGiftCard(c, orgA, code, order1.orderId, 2000));
  assert.equal(first.alreadyRedeemed, false);
  assert.equal(first.amountRedeemedMinor, 2000);
  assert.equal(first.balanceMinor, 3000);
  assert.equal(first.giftCard.status, "active");
  const again = await runAsOrg(orgA, (c) => redeemGiftCard(c, orgA, code, order1.orderId, 2000));
  assert.equal(again.alreadyRedeemed, true);
  assert.equal(again.balanceMinor, 3000, "the retry spent nothing twice");
  await assert.rejects(
    runAsOrg(orgA, (c) => redeemGiftCard(c, orgA, code, order2.orderId, 3001)),
    (err) => err.code === "gift_card_insufficient_balance",
  );
  const drained = await runAsOrg(orgA, (c) => redeemGiftCard(c, orgA, code, order2.orderId, 3000));
  assert.equal(drained.balanceMinor, 0);
  assert.equal(drained.giftCard.status, "redeemed");
  await assert.rejects(
    runAsOrg(orgA, (c) => redeemGiftCard(c, orgA, code, order2.orderId, 1)),
    (err) => err.code === "gift_card_not_active",
  );
  const txs = await runAsOrg(orgA, (c) => listGiftCardTransactions(c, orgA, first.giftCard.id));
  assert.equal(txs.length, 3, "purchase + two redeems (the idempotent retry wrote nothing)");
  // Currency mismatch: a EUR card against a USD order.
  const { code: eurCode } = await runAsOrg(orgA, (c) => purchaseGiftCard(c, orgA, storeF, { amountMinor: 1000, currency: "EUR" }));
  await assert.rejects(
    runAsOrg(orgA, (c) => redeemGiftCard(c, orgA, eurCode, order2.orderId, 100)),
    (err) => err.code === "gift_card_currency_mismatch",
  );
});

test("gift cards: refund-to-card restores balance up to the initial value; voided/expired cards refuse", { skip: !hasDb && skipReason }, async () => {
  const { storeId: storeG, customerId: customerC } = await runAsOrg(orgA, async (c) => {
    const s = await seedOrgStore(c, orgA, "cx-loyalty-g");
    return { storeId: s.storeId, customerId: s.customerId };
  });
  const { code, giftCard } = await runAsOrg(orgA, (c) => purchaseGiftCard(c, orgA, storeG, { amountMinor: 5000, currency: "USD" }));
  const order = await runAsOrg(orgA, (c) => seedOrder(c, {
    orgId: orgA, storeId: storeG, customerId: customerC, slug: "gc-ref-1",
    variantId: variantA, quoteId: quoteA, qty: 1, unitPrice: 2000, status: "placed",
  }));
  await runAsOrg(orgA, (c) => redeemGiftCard(c, orgA, code, order.orderId, 2000));
  const refunded = await runAsOrg(orgA, (c) => refundGiftCard(c, orgA, code, { orderId: order.orderId, amountMinor: 2000 }));
  assert.equal(refunded.balanceMinor, 5000);
  assert.equal(refunded.transaction.kind, "refund");
  await assert.rejects(
    runAsOrg(orgA, (c) => refundGiftCard(c, orgA, code, { orderId: order.orderId, amountMinor: 1 })),
    (err) => err.code === "gift_card_refund_exceeds_initial",
  );
  const voided = await runAsOrg(orgA, (c) => voidGiftCard(c, orgA, giftCard.id));
  assert.equal(voided.status, "voided");
  await assert.rejects(
    runAsOrg(orgA, (c) => refundGiftCard(c, orgA, code, { orderId: order.orderId, amountMinor: 100 })),
    (err) => err.code === "gift_card_not_refundable",
  );
  const { code: code2, giftCard: card2 } = await runAsOrg(orgA, (c) => purchaseGiftCard(c, orgA, storeG, { amountMinor: 1000, currency: "USD" }));
  const expired = await runAsOrg(orgA, (c) => expireGiftCard(c, orgA, card2.id));
  assert.equal(expired.status, "expired");
  await assert.rejects(
    runAsOrg(orgA, (c) => redeemGiftCard(c, orgA, code2, order.orderId, 100)),
    (err) => err.code === "gift_card_not_active",
  );
});

// ---- Store credit ----

test("store credit: balance starts at 0, grants and spends move it, overspend refuses", { skip: !hasDb && skipReason }, async () => {
  const { storeId: storeH, customerId: customerC } = await runAsOrg(orgA, async (c) => {
    const s = await seedOrgStore(c, orgA, "cx-loyalty-h");
    return { storeId: s.storeId, customerId: s.customerId };
  });
  assert.equal(await runAsOrg(orgA, (c) => getStoreCreditBalance(c, orgA, storeH, customerC)), 0);
  const granted = await runAsOrg(orgA, (c) => grantStoreCredit(c, orgA, storeH, customerC, 2500, "manual", "manual-test-1"));
  assert.equal(granted.balanceAfter, 2500);
  assert.equal(granted.ledger.kind, "grant");
  const spent = await runAsOrg(orgA, (c) => spendStoreCredit(c, orgA, storeH, customerC, 1000));
  assert.equal(spent.balanceAfter, 1500);
  assert.equal(spent.ledger.kind, "spend");
  assert.equal(spent.ledger.amountMinor, -1000);
  await assert.rejects(
    runAsOrg(orgA, (c) => spendStoreCredit(c, orgA, storeH, customerC, 1501)),
    (err) => err.code === "insufficient_store_credit",
  );
  await assert.rejects(
    runAsOrg(orgA, (c) => grantStoreCredit(c, orgA, storeH, customerC, 100, "bogus", null)),
    (err) => err.code === "invalid_store_credit_source",
  );
  const rows = await runAsOrg(orgA, (c) => listStoreCreditLedger(c, orgA, storeH, customerC));
  assert.equal(rows.length, 2);
});

test("store credit for return: only an approved return grants, and only once", { skip: !hasDb && skipReason }, async () => {
  const { storeId: storeI, customerId: customerC } = await runAsOrg(orgA, async (c) => {
    const s = await seedOrgStore(c, orgA, "cx-loyalty-i");
    return { storeId: s.storeId, customerId: s.customerId };
  });
  const order = await runAsOrg(orgA, (c) => seedOrder(c, {
    orgId: orgA, storeId: storeI, customerId: customerC, slug: "credit-ret-1",
    variantId: variantA, quoteId: quoteA, qty: 1, unitPrice: 2000, status: "paid",
  }));
  const ret = await runAsOrg(orgA, (c) => createReturnRequest(c, orgA, order.orderId, "changed my mind"));
  await assert.rejects(
    runAsOrg(orgA, (c) => grantStoreCreditForReturn(c, orgA, ret.id, 2000)),
    (err) => err.code === "return_not_approved",
  );
  await runAsOrg(orgA, (c) => approveReturn(c, orgA, ret.id));
  const granted = await runAsOrg(orgA, (c) => grantStoreCreditForReturn(c, orgA, ret.id, 2000));
  assert.equal(granted.alreadyGranted, false);
  assert.equal(granted.balanceAfter, 2000);
  assert.equal(granted.ledger.source, "return");
  assert.equal(granted.ledger.sourceRef, ret.id);
  const again = await runAsOrg(orgA, (c) => grantStoreCreditForReturn(c, orgA, ret.id, 2000));
  assert.equal(again.alreadyGranted, true);
  assert.equal(await runAsOrg(orgA, (c) => getStoreCreditBalance(c, orgA, storeI, customerC)), 2000, "no double grant");
});

// ---- Referrals ----

test("referrals: create/apply validate, self-referral and double-link refuse, and the code format holds", { skip: !hasDb && skipReason }, async () => {
  const { storeId: storeJ, customerId: referrer, customerIdB: referee } = await runAsOrg(orgA, async (c) => {
    const s = await seedOrgStore(c, orgA, "cx-loyalty-j");
    return { storeId: s.storeId, customerId: s.customerId, customerIdB: s.customerIdB };
  });
  const code = await runAsOrg(orgA, (c) => createReferralCode(c, orgA, storeJ, referrer, { referrerRewardPoints: 100, refereeRewardPoints: 50 }));
  assert.match(code.code, /^[a-z0-9][a-z0-9-]{2,31}$/);
  assert.equal(code.status, "pending");
  assert.equal(code.referrerRewardPoints, 100);
  assert.equal(code.refereeRewardPoints, 50);
  const same = await runAsOrg(orgA, (c) => createReferralCode(c, orgA, storeJ, referrer, { referrerRewardPoints: 100, refereeRewardPoints: 50 }));
  assert.equal(same.id, code.id, "the pending code is returned, not a second one");
  await assert.rejects(
    runAsOrg(orgA, (c) => applyReferralCode(c, orgA, code.code, referrer)),
    (err) => err.code === "referral_self_referral",
  );
  await assert.rejects(
    runAsOrg(orgA, (c) => applyReferralCode(c, orgA, "ref-does-not-exist-000", referee)),
    (err) => err.code === "referral_code_not_found",
  );
  const applied = await runAsOrg(orgA, (c) => applyReferralCode(c, orgA, code.code, referee));
  assert.equal(applied.refereeCustomerId, referee);
  const reapplied = await runAsOrg(orgA, (c) => applyReferralCode(c, orgA, code.code, referee));
  assert.equal(reapplied.id, code.id, "re-applying the same referee is a no-op");
  const third = await runAsOrg(orgA, async (c) => {
    const { rows: [cust] } = await c.query(
      "INSERT INTO customers (org_id, email, name) VALUES ($1, $2, $3) RETURNING id",
      [orgA, "cx-loyalty-j-c@example.test", "Third"],
    );
    return cust.id;
  });
  await assert.rejects(
    runAsOrg(orgA, (c) => applyReferralCode(c, orgA, code.code, third)),
    (err) => err.code === "referral_already_applied",
  );
  const found = await runAsOrg(orgA, (c) => getReferralByCode(c, orgA, code.code));
  assert.equal(found.id, code.id);
  const listed = await runAsOrg(orgA, (c) => listReferralsForReferrer(c, orgA, storeJ, referrer));
  assert.equal(listed.length, 1);
});

test("referrals: the referee's FIRST paid order rewards both accounts; a second call and a second order do not", { skip: !hasDb && skipReason }, async () => {
  const { storeId: storeK, customerId: referrer, customerIdB: referee } = await runAsOrg(orgA, async (c) => {
    const s = await seedOrgStore(c, orgA, "cx-loyalty-k");
    return { storeId: s.storeId, customerId: s.customerId, customerIdB: s.customerIdB };
  });
  await runAsOrg(orgA, async (c) => {
    await createLoyaltyProgram(c, orgA, { storeId: storeK, pointsPer1000Minor: 100, pointsValueMinor: 1 });
    await activateLoyaltyProgram(c, orgA, storeK);
  });
  const code = await runAsOrg(orgA, (c) => createReferralCode(c, orgA, storeK, referrer, { referrerRewardPoints: 100, refereeRewardPoints: 50 }));
  await runAsOrg(orgA, (c) => applyReferralCode(c, orgA, code.code, referee));
  const unpaid = await runAsOrg(orgA, (c) => seedOrder(c, {
    orgId: orgA, storeId: storeK, customerId: referee, slug: "ref-unpaid",
    variantId: variantA, quoteId: quoteA, qty: 1, unitPrice: 2000, status: "placed",
  }));
  await assert.rejects(
    runAsOrg(orgA, (c) => rewardReferralForOrder(c, orgA, storeK, unpaid.orderId)),
    (err) => err.code === "order_not_paid",
  );
  const first = await runAsOrg(orgA, (c) => seedOrder(c, {
    orgId: orgA, storeId: storeK, customerId: referee, slug: "ref-first",
    variantId: variantA, quoteId: quoteA, qty: 1, unitPrice: 2000, status: "paid",
  }));
  const rewarded = await runAsOrg(orgA, (c) => rewardReferralForOrder(c, orgA, storeK, first.orderId));
  assert.equal(rewarded.rewarded, true);
  assert.equal(rewarded.alreadyRewarded, false);
  assert.equal(rewarded.referral.status, "rewarded");
  assert.equal(rewarded.referral.rewardedOrderId, first.orderId);
  assert.equal(rewarded.referrerPoints, 100);
  assert.equal(rewarded.refereePoints, 50);
  const referrerAccount = await runAsOrg(orgA, (c) => getLoyaltyAccount(c, orgA, storeK, referrer));
  const refereeAccount = await runAsOrg(orgA, (c) => getLoyaltyAccount(c, orgA, storeK, referee));
  assert.equal(referrerAccount.pointsBalance, 100);
  assert.equal(refereeAccount.pointsBalance, 50);
  const refereeLedger = await runAsOrg(orgA, (c) => listLoyaltyLedger(c, orgA, storeK, referee));
  assert.equal(refereeLedger[0].reason, "referral_referee");
  const again = await runAsOrg(orgA, (c) => rewardReferralForOrder(c, orgA, storeK, first.orderId));
  assert.equal(again.rewarded, true);
  assert.equal(again.alreadyRewarded, true);
  assert.equal((await runAsOrg(orgA, (c) => getLoyaltyAccount(c, orgA, storeK, referrer))).pointsBalance, 100, "no double reward");
  // A second paid order for the same referee finds no pending referral.
  const second = await runAsOrg(orgA, (c) => seedOrder(c, {
    orgId: orgA, storeId: storeK, customerId: referee, slug: "ref-second",
    variantId: variantA, quoteId: quoteA, qty: 1, unitPrice: 2000, status: "paid",
  }));
  const noReward = await runAsOrg(orgA, (c) => rewardReferralForOrder(c, orgA, storeK, second.orderId));
  assert.equal(noReward.rewarded, false);
  assert.equal(noReward.reason, "no_pending_referral");
});

test("referrals: a referee with an earlier paid order is not a first order", { skip: !hasDb && skipReason }, async () => {
  const { storeId: storeL, customerId: referrer, customerIdB: referee } = await runAsOrg(orgA, async (c) => {
    const s = await seedOrgStore(c, orgA, "cx-loyalty-l");
    return { storeId: s.storeId, customerId: s.customerId, customerIdB: s.customerIdB };
  });
  await runAsOrg(orgA, async (c) => {
    await createLoyaltyProgram(c, orgA, { storeId: storeL, pointsPer1000Minor: 100, pointsValueMinor: 1 });
    await activateLoyaltyProgram(c, orgA, storeL);
  });
  // The referee already paid for an order before ever seeing the code.
  await runAsOrg(orgA, (c) => seedOrder(c, {
    orgId: orgA, storeId: storeL, customerId: referee, slug: "ref-early",
    variantId: variantA, quoteId: quoteA, qty: 1, unitPrice: 2000, status: "paid",
  }));
  const code = await runAsOrg(orgA, (c) => createReferralCode(c, orgA, storeL, referrer, { referrerRewardPoints: 100, refereeRewardPoints: 50 }));
  await runAsOrg(orgA, (c) => applyReferralCode(c, orgA, code.code, referee));
  const later = await runAsOrg(orgA, (c) => seedOrder(c, {
    orgId: orgA, storeId: storeL, customerId: referee, slug: "ref-later",
    variantId: variantA, quoteId: quoteA, qty: 1, unitPrice: 2000, status: "paid",
  }));
  const result = await runAsOrg(orgA, (c) => rewardReferralForOrder(c, orgA, storeL, later.orderId));
  assert.equal(result.rewarded, false);
  assert.equal(result.reason, "not_first_paid_order");
  assert.equal((await runAsOrg(orgA, (c) => getLoyaltyAccount(c, orgA, storeL, referrer))), null, "no points credited");
});

// ---- Checkout hook ----

test("checkout hook: loyalty discount + gift card + store credit reduce the due, and a second call spends nothing twice", { skip: !hasDb && skipReason }, async () => {
  const { storeId: storeM, customerId: customerC } = await runAsOrg(orgA, async (c) => {
    const s = await seedOrgStore(c, orgA, "cx-loyalty-m");
    return { storeId: s.storeId, customerId: s.customerId };
  });
  await runAsOrg(orgA, async (c) => {
    await createLoyaltyProgram(c, orgA, { storeId: storeM, pointsPer1000Minor: 100, pointsValueMinor: 1 });
    await activateLoyaltyProgram(c, orgA, storeM);
  });
  const { code } = await runAsOrg(orgA, (c) => purchaseGiftCard(c, orgA, storeM, { amountMinor: 2000, currency: "USD" }));
  await runAsOrg(orgA, (c) => grantStoreCredit(c, orgA, storeM, customerC, 1000, "manual", "hook-test"));
  // A fresh variant with NO supplier offer, so the order's cost is
  // unknown and the margin floor is honestly unchecked.
  const { variantId: variantM, quoteId: quoteM } = await runAsOrg(orgA, async (c) => {
    const { rows: [store] } = await c.query("SELECT brand_id FROM stores WHERE id = $1", [storeM]);
    return seedVariant(c, storeM, store.brand_id, "cx-loyalty-m-v1", 2000);
  });
  // Give the customer 1000 points via a paid order (10000 total -> 1000).
  const earnOrder = await runAsOrg(orgA, (c) => seedOrder(c, {
    orgId: orgA, storeId: storeM, customerId: customerC, slug: "hook-earn",
    variantId: variantM, quoteId: quoteM, qty: 5, unitPrice: 2000, status: "paid",
  }));
  const earned = await runAsOrg(orgA, (c) => earnPointsForOrder(c, orgA, storeM, earnOrder.orderId));
  assert.equal(earned.pointsEarned, 1000);
  const order = await runAsOrg(orgA, (c) => seedOrder(c, {
    orgId: orgA, storeId: storeM, customerId: customerC, slug: "hook-1",
    variantId: variantM, quoteId: quoteM, qty: 3, unitPrice: 2000, status: "placed",
  }));
  assert.equal(order.totalMinor, 6000);
  const first = await runAsOrg(orgA, (c) => applyCheckoutRedemption(c, orgA, {
    orderId: order.orderId, storeId: storeM, customerId: customerC,
    giftCardCode: code, storeCreditMinor: 1000, loyaltyPoints: 500,
  }));
  assert.equal(first.loyaltyDiscountMinor, 500);
  assert.equal(first.pointsRedeemed, 500);
  assert.equal(first.giftCardAppliedMinor, 2000);
  assert.equal(first.giftCardRemainingBalance, 0);
  assert.equal(first.storeCreditAppliedMinor, 1000);
  assert.equal(first.remainingDueMinor, 2500, "6000 - 500 - 2000 - 1000");
  assert.equal(first.marginFloor.checked, false, "no cost data — floor unchecked, never guessed");
  const db = await runAsOrg(orgA, async (c) => {
    const { rows: [o] } = await c.query("SELECT total_minor, discount_minor FROM merchant_orders WHERE id = $1", [order.orderId]);
    const card = await lookupGiftCardByCode(c, orgA, code);
    return { order: o, card, credit: await getStoreCreditBalance(c, orgA, storeM, customerC), points: (await getLoyaltyAccount(c, orgA, storeM, customerC)).pointsBalance };
  });
  assert.equal(db.order.total_minor, 2500, "the trigger recomputed the due from discount_minor");
  assert.equal(db.order.discount_minor, 3500);
  assert.equal(db.card.status, "redeemed");
  assert.equal(db.credit, 0);
  assert.equal(db.points, 500);
  // Second call: identical report, nothing spent twice.
  const second = await runAsOrg(orgA, (c) => applyCheckoutRedemption(c, orgA, {
    orderId: order.orderId, storeId: storeM, customerId: customerC,
    giftCardCode: code, storeCreditMinor: 1000, loyaltyPoints: 500,
  }));
  assert.equal(second.remainingDueMinor, 2500);
  assert.equal(second.giftCardAppliedMinor, 2000);
  assert.equal(second.storeCreditAppliedMinor, 1000);
  assert.equal(second.loyaltyDiscountMinor, 500);
  const db2 = await runAsOrg(orgA, async (c) => {
    const { rows: [o] } = await c.query("SELECT total_minor, discount_minor FROM merchant_orders WHERE id = $1", [order.orderId]);
    return { order: o, credit: await getStoreCreditBalance(c, orgA, storeM, customerC), points: (await getLoyaltyAccount(c, orgA, storeM, customerC)).pointsBalance };
  });
  assert.equal(db2.order.total_minor, 2500);
  assert.equal(db2.order.discount_minor, 3500, "discount_minor not double-counted");
  assert.equal(db2.credit, 0);
  assert.equal(db2.points, 500);
});

test("checkout hook: partial gift-card redemption leaves the remainder on the card and due via PSP", { skip: !hasDb && skipReason }, async () => {
  const { storeId: storeN, customerId: customerC } = await runAsOrg(orgA, async (c) => {
    const s = await seedOrgStore(c, orgA, "cx-loyalty-n");
    return { storeId: s.storeId, customerId: s.customerId };
  });
  const { code } = await runAsOrg(orgA, (c) => purchaseGiftCard(c, orgA, storeN, { amountMinor: 10000, currency: "USD" }));
  const order = await runAsOrg(orgA, (c) => seedOrder(c, {
    orgId: orgA, storeId: storeN, customerId: customerC, slug: "hook-2",
    variantId: variantA, quoteId: quoteA, qty: 1, unitPrice: 2000, status: "placed",
  }));
  const result = await runAsOrg(orgA, (c) => applyCheckoutRedemption(c, orgA, {
    orderId: order.orderId, storeId: storeN, customerId: customerC, giftCardCode: code,
  }));
  assert.equal(result.giftCardAppliedMinor, 2000, "capped at the amount due");
  assert.equal(result.giftCardRemainingBalance, 8000);
  assert.equal(result.remainingDueMinor, 0);
  const card = await runAsOrg(orgA, (c) => lookupGiftCardByCode(c, orgA, code));
  assert.equal(card.status, "active", "a partially-spent card stays active");
  // Unknown card and short store credit refuse without writing.
  await assert.rejects(
    runAsOrg(orgA, (c) => applyCheckoutRedemption(c, orgA, {
      orderId: order.orderId, storeId: storeN, customerId: customerC, giftCardCode: "GC-ffffffffffffffffffffffff",
    })),
    (err) => err.code === "gift_card_not_found",
  );
});

test("checkout hook: a paid order refuses redemption", { skip: !hasDb && skipReason }, async () => {
  const { storeId: storeO, customerId: customerC } = await runAsOrg(orgA, async (c) => {
    const s = await seedOrgStore(c, orgA, "cx-loyalty-o");
    return { storeId: s.storeId, customerId: s.customerId };
  });
  const order = await runAsOrg(orgA, (c) => seedOrder(c, {
    orgId: orgA, storeId: storeO, customerId: customerC, slug: "hook-3",
    variantId: variantA, quoteId: quoteA, qty: 1, unitPrice: 2000, status: "paid",
  }));
  await assert.rejects(
    runAsOrg(orgA, (c) => applyCheckoutRedemption(c, orgA, {
      orderId: order.orderId, storeId: storeO, customerId: customerC, storeCreditMinor: 100,
    })),
    (err) => err.code === "order_not_payable",
  );
});
