// Real-Postgres tests for the Wave 0063 creators engine:
// creator profiles + UGC approval + payout statements.
// Every commission comes from a real realised margin (captured
// intent + settlement line + primary supplier offer), never
// invented; statements are status changes only — no money moves.
//
//   TEST_DATABASE_URL=postgres://commerce_test:commerce_test@localhost:5432/commerce_test_0063_creators npx node --test packages/commerce-core/src/cx-creators.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID, createHash } from "node:crypto";
import { setupTestDb, teardownTestDb, asOrg, hasDb, skipReason } from "./db-setup.mjs";
import { createPaymentSession, confirmPaidOrder } from "./order-capture.mjs";
import { priceCheckout } from "./pricing.mjs";
import { importSettlementBatch } from "./settlements.mjs";
import { createTestProvider } from "../../psp/src/test-provider.mjs";
import {
  createAffiliate, approveAffiliate, recordAffiliateClick,
  attributeOrderToAffiliate, recordAffiliateCommissionPaid,
} from "./mv.mjs";
import { computeOrderMargin } from "./analytics.mjs";
import {
  createCreator, updateCreator, pauseCreator, activateCreator,
  getCreator, getCreatorByAffiliateRef, listCreators,
  submitCreatorContent, getCreatorContent, listCreatorContent,
  approveCreatorContent, rejectCreatorContent, listApprovedContentForProduct,
  generatePayoutStatement, issuePayoutStatement, markPayoutStatementPaid,
  getPayoutStatement, listPayoutStatements, getCreatorPayoutSummary,
} from "./cx-creators.mjs";

const provider = createTestProvider({ webhookSecret: "cx-creators-test-secret" });
const BUYER = { email: "buyer@example.test", name: "Test Buyer" };
const tokenHash = (value) => createHash("sha256").update(value).digest("hex");

let ctx;
test.before(async () => { if (hasDb) ctx = await setupTestDb(); });
test.after(async () => { if (ctx) await teardownTestDb(ctx); });

async function seedStore(orgId, slug) {
  return asOrg(ctx.app, orgId, async (c) => {
    await c.query("INSERT INTO organizations (id, slug, name) VALUES ($1, $2, $3)", [orgId, slug, `${slug} Org`]);
    const { rows: [brand] } = await c.query("INSERT INTO brands (org_id, slug, name) VALUES ($1, $2, $3) RETURNING id", [orgId, `${slug}-brand`, `${slug} Brand`]);
    const { rows: [store] } = await c.query(
      "INSERT INTO stores (org_id, brand_id, slug, name, default_currency, default_country) VALUES ($1, $2, $3, $4, 'USD', 'US') RETURNING id",
      [orgId, brand.id, `${slug}-store`, `${slug} Store`],
    );
    const { rows: [product] } = await c.query(
      "INSERT INTO products (store_id, brand_id, slug, name, status) VALUES ($1, $2, $3, $4, 'active') RETURNING id",
      [store.id, brand.id, `${slug}-product`, `${slug} Product`],
    );
    const { rows: [variant] } = await c.query(
      "INSERT INTO product_variants (product_id, sku, price_minor, currency, status) VALUES ($1, $2, $3, 'USD', 'active') RETURNING id",
      [product.id, `${slug}-SKU`, 1999],
    );
    const { rows: [supplier] } = await c.query("INSERT INTO suppliers (org_id, name, adapter) VALUES ($1, $2, 'test') RETURNING id", [orgId, `${slug} Supplier`]);
    const { rows: [sp] } = await c.query("INSERT INTO supplier_products (supplier_id, supplier_sku, title) VALUES ($1, $2, $3) RETURNING id", [supplier.id, "TEST-TEE-001-S", `${slug} Supply`]);
    await c.query("INSERT INTO supplier_offers (variant_id, supplier_product_id, cost_minor, currency, is_primary) VALUES ($1, $2, 1000, 'USD', true)", [variant.id, sp.id]);
    await c.query("INSERT INTO inventory_records (org_id, variant_id, location_id, supplier_id, available_quantity, reserved_quantity) VALUES ($1, $2, 'default', $3, 100, 0)", [orgId, variant.id, supplier.id]);
    return { store, brand, product, variant };
  });
}

async function seedAffiliate(orgId, storeId, code, commissionBps = 500) {
  return asOrg(ctx.app, orgId, async (c) => {
    const affiliate = await createAffiliate(c, orgId, { storeId, name: `Affiliate ${code}`, email: `${code}@example.test`, code, commissionBps });
    await approveAffiliate(c, orgId, affiliate.id);
    return affiliate;
  });
}

async function seedPlacedOrder(orgId, store, variantId, sessionHash, orderDate = "2026-11-05T10:00:00Z") {
  return asOrg(ctx.app, orgId, async (c) => {
    const { rows: [cart] } = await c.query(
      "INSERT INTO carts (store_id, session_token_hash, currency, expires_at) VALUES ($1, $2, 'USD', now() + interval '1 day') RETURNING id",
      [store.id, sessionHash],
    );
    const { rows: [quote] } = await c.query(
      "INSERT INTO price_quotes (variant_id, unit_price_minor, currency, valid_until) VALUES ($1, $2, 'USD', now() + interval '1 hour') RETURNING id",
      [variantId, 1999],
    );
    await c.query("INSERT INTO cart_items (cart_id, variant_id, quantity, unit_price_minor, currency) VALUES ($1, $2, 1, 1999, 'USD')", [cart.id, variantId]);
    const { rows: [checkout] } = await c.query("INSERT INTO checkout_sessions (cart_id, currency, expires_at) VALUES ($1, 'USD', now() + interval '1 hour') RETURNING id", [cart.id]);
    await c.query("INSERT INTO checkout_lines (checkout_id, variant_id, quote_id, quantity, unit_price_minor, currency) VALUES ($1, $2, $3, 1, 1999, 'USD')", [checkout.id, variantId, quote.id]);
    await c.query("INSERT INTO shipping_rules (org_id, store_id, country, rate_minor, currency) VALUES ($1, $2, 'US', 499, 'USD') ON CONFLICT DO NOTHING", [orgId, store.id]);
    await c.query("INSERT INTO tax_rules (org_id, store_id, country, name, rate_bps, inclusive) VALUES ($1, $2, 'US', 'US Sales Tax', 1000, false) ON CONFLICT DO NOTHING", [orgId, store.id]);
    const priced = await priceCheckout(c, { checkoutId: checkout.id, country: "US" });
    const { rows: [seq] } = await c.query("SELECT nextval('order_number_seq') AS n");
    const { rows: [order] } = await c.query(
      `INSERT INTO merchant_orders (store_id, checkout_id, order_number, status, currency, freight_minor, tax_minor, discount_minor, price_quote_id, created_at, updated_at)
       VALUES ($1, $2, $3, 'placed', 'USD', $4, $5, $6, $7, $8, $8) RETURNING id`,
      [store.id, checkout.id, `ORD-${String(seq.n).padStart(6, "0")}`, priced.freightMinor, priced.taxMinor, priced.discountMinor, priced.id, orderDate],
    );
    await c.query("INSERT INTO merchant_order_lines (order_id, variant_id, quote_id, quantity, unit_price_minor, currency) VALUES ($1, $2, $3, 1, 1999, 'USD')", [order.id, variantId, quote.id]);
    return { orderId: order.id };
  });
}

async function attributeOrder(orgId, code, orderId, sessionHash) {
  return asOrg(ctx.app, orgId, async (c) => {
    await recordAffiliateClick(c, orgId, { code, sessionTokenHash: sessionHash });
    return attributeOrderToAffiliate(c, orgId, { orderId, sessionTokenHash: sessionHash });
  });
}

async function payOrder(orgId, orderId) {
  return asOrg(ctx.app, orgId, async (c) => {
    const session = await createPaymentSession(c, orgId, provider, { orderId, buyer: BUYER });
    await provider.simulateCustomerPayment(c, { providerIntentId: session.providerIntentId, outcome: "authorized" });
    await provider.capturePayment(c, { providerIntentId: session.providerIntentId });
    await confirmPaidOrder(c, orgId, { providerIntentId: session.providerIntentId });
  });
}

async function settle(orgId, slug) {
  const from = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
  const to = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString();
  await asOrg(ctx.app, orgId, async (c) => {
    const batch = await provider.simulateSettlementBatch(c, { from, to, currency: "USD", batchId: `cxcre_${slug}` });
    await importSettlementBatch(c, orgId, batch);
  });
}

async function seedCreatorWithAffiliate(orgId, storeId, slug, code) {
  await seedAffiliate(orgId, storeId, code);
  return asOrg(ctx.app, orgId, async (c) => createCreator(c, orgId, {
    displayName: `${slug} Creator`,
    channels: [{ platform: "instagram", handle: `@${slug}` }],
    affiliateRef: code,
  }));
}

// ---------------------------------------------------------------- creators

test("creators: create with an affiliate link, and without one", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const { store } = await seedStore(orgId, "cxc-create");
  const creator = await seedCreatorWithAffiliate(orgId, store.id, "cxc-create", "cre-one");
  assert.equal(creator.status, "active");
  assert.equal(creator.displayName, "cxc-create Creator");
  assert.equal(creator.affiliateRef, "cre-one");
  assert.deepEqual(creator.channels, [{ platform: "instagram", handle: "@cxc-create" }]);
  assert.equal(creator.payoutMethodRef, null);
  const solo = await asOrg(ctx.app, orgId, async (c) => createCreator(c, orgId, { displayName: "No Affiliate" }));
  assert.equal(solo.affiliateRef, null);
  assert.deepEqual(solo.channels, []);
  const found = await asOrg(ctx.app, orgId, async (c) => getCreatorByAffiliateRef(c, orgId, "cre-one"));
  assert.equal(found.id, creator.id);
  const missing = await asOrg(ctx.app, orgId, async (c) => getCreatorByAffiliateRef(c, orgId, "no-such-code"));
  assert.equal(missing, null);
});

test("creators: unknown affiliate, plaintext payout ref, duplicate link, bad input", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const { store } = await seedStore(orgId, "cxc-create-bad");
  await seedAffiliate(orgId, store.id, "cre-two");
  await asOrg(ctx.app, orgId, async (c) => {
    await assert.rejects(
      createCreator(c, orgId, { displayName: "Ghost Link", affiliateRef: "no-such-code" }),
      (err) => err.code === "creator_affiliate_not_found",
    );
    await assert.rejects(
      createCreator(c, orgId, { displayName: "Plaintext", affiliateRef: "cre-two", payoutMethodRef: "acct_1234" }),
      (err) => err.code === "creator_payout_ref_not_vault",
    );
    await assert.rejects(
      createCreator(c, orgId, { displayName: "Ghost Customer", customerId: randomUUID() }),
      (err) => err.code === "creator_customer_not_found",
    );
    // Zod: the error itself carries the failing path.
    await assert.rejects(
      createCreator(c, orgId, { displayName: "   " }),
      (err) => err.issues?.[0]?.path?.includes("displayName"),
    );
    await assert.rejects(
      createCreator(c, orgId, { displayName: "Bad Channel", channels: [{ platform: "instagram" }] }),
      (err) => err.issues?.[0]?.path?.includes("channels"),
    );
  });
  const first = await asOrg(ctx.app, orgId, async (c) => createCreator(c, orgId, { displayName: "First", affiliateRef: "cre-two", payoutMethodRef: "vault://payout/cre-two" }));
  assert.equal(first.payoutMethodRef, "vault://payout/cre-two");
  await asOrg(ctx.app, orgId, async (c) => {
    await assert.rejects(
      createCreator(c, orgId, { displayName: "Second", affiliateRef: "cre-two" }),
      (err) => err.code === "creator_affiliate_ref_taken",
    );
  });
});

test("creators: update, pause/activate, list filters", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const { store } = await seedStore(orgId, "cxc-update");
  await seedAffiliate(orgId, store.id, "cre-three");
  await seedAffiliate(orgId, store.id, "cre-four");
  const creator = await asOrg(ctx.app, orgId, async (c) => createCreator(c, orgId, { displayName: "Old Name", affiliateRef: "cre-three" }));
  const updated = await asOrg(ctx.app, orgId, async (c) => updateCreator(c, orgId, creator.id, {
    displayName: "New Name",
    channels: [{ platform: "youtube", handle: "@newname" }],
  }));
  assert.equal(updated.displayName, "New Name");
  assert.deepEqual(updated.channels, [{ platform: "youtube", handle: "@newname" }]);
  assert.equal(updated.affiliateRef, "cre-three", "untouched fields survive a partial update");
  // Unlink the affiliate, then link the other one.
  const unlinked = await asOrg(ctx.app, orgId, async (c) => updateCreator(c, orgId, creator.id, { affiliateRef: null }));
  assert.equal(unlinked.affiliateRef, null);
  const relinked = await asOrg(ctx.app, orgId, async (c) => updateCreator(c, orgId, creator.id, { affiliateRef: "cre-four" }));
  assert.equal(relinked.affiliateRef, "cre-four");
  await asOrg(ctx.app, orgId, async (c) => {
    await assert.rejects(
      updateCreator(c, orgId, creator.id, { affiliateRef: "ghost-code" }),
      (err) => err.code === "creator_affiliate_not_found",
    );
    await assert.rejects(
      updateCreator(c, orgId, creator.id, { payoutMethodRef: "plaintext" }),
      (err) => err.code === "creator_payout_ref_not_vault",
    );
    await assert.rejects(
      updateCreator(c, orgId, randomUUID(), { displayName: "Nope" }),
      (err) => err.code === "creator_not_found",
    );
  });
  const paused = await asOrg(ctx.app, orgId, async (c) => pauseCreator(c, orgId, creator.id));
  assert.equal(paused.status, "paused");
  const pausedAgain = await asOrg(ctx.app, orgId, async (c) => pauseCreator(c, orgId, creator.id));
  assert.equal(pausedAgain.status, "paused", "pausing a paused creator is idempotent");
  const active = await asOrg(ctx.app, orgId, async (c) => activateCreator(c, orgId, creator.id));
  assert.equal(active.status, "active");
  await asOrg(ctx.app, orgId, async (c) => {
    await assert.rejects(pauseCreator(c, orgId, randomUUID()), (err) => err.code === "creator_not_found");
    const all = await listCreators(c, orgId, {});
    assert.equal(all.length, 1);
    assert.deepEqual(await listCreators(c, orgId, { status: "paused" }), []);
    assert.equal((await listCreators(c, orgId, { status: "active" })).length, 1);
    await assert.rejects(listCreators(c, orgId, { status: "banned" }), (err) => err.code === "invalid_creator_status");
    const got = await getCreator(c, orgId, creator.id);
    assert.equal(got.displayName, "New Name");
    assert.equal(await getCreator(c, orgId, randomUUID()), null);
  });
});

// ---------------------------------------------------------------- UGC

test("ugc: submit starts draft with rights pending; text needs body, photo needs a URL", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const { store, product } = await seedStore(orgId, "cxc-ugc");
  const creator = await seedCreatorWithAffiliate(orgId, store.id, "cxc-ugc", "ugc-one");
  const content = await asOrg(ctx.app, orgId, async (c) => submitCreatorContent(c, orgId, store.id, {
    creatorId: creator.id, productId: product.id, kind: "text", body: "I wear this every week.",
  }));
  assert.equal(content.status, "draft");
  assert.equal(content.rightsStatus, "pending");
  assert.equal(content.reviewedBy, null);
  await asOrg(ctx.app, orgId, async (c) => {
    await assert.rejects(
      submitCreatorContent(c, orgId, store.id, { creatorId: creator.id, productId: product.id, kind: "text", body: "  " }),
      (err) => err.code === "creator_content_body_required",
    );
    await assert.rejects(
      submitCreatorContent(c, orgId, store.id, { creatorId: creator.id, productId: product.id, kind: "photo" }),
      (err) => err.code === "creator_content_media_required",
    );
    await assert.rejects(
      submitCreatorContent(c, orgId, store.id, { creatorId: randomUUID(), productId: product.id, kind: "text", body: "x" }),
      (err) => err.code === "creator_not_found",
    );
    await assert.rejects(
      submitCreatorContent(c, orgId, store.id, { creatorId: creator.id, productId: randomUUID(), kind: "text", body: "x" }),
      (err) => err.code === "creator_content_product_not_found",
    );
  });
});

test("ugc: the rights gate — approve needs cleared rights; reject records rights; decided rows refuse a second move", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const { store, product } = await seedStore(orgId, "cxc-ugc-gate");
  const creator = await seedCreatorWithAffiliate(orgId, store.id, "cxc-ugc-gate", "ugc-two");
  const mk = async (kind, extra) => asOrg(ctx.app, orgId, async (c) => submitCreatorContent(c, orgId, store.id, { creatorId: creator.id, productId: product.id, kind, ...extra }));
  const pending = await mk("text", { body: "Great tee." });
  const photo = await mk("photo", { body: "Wearing it.", mediaUrl: "https://cdn.example.test/ugc-1.jpg" });
  const rejected = await mk("text", { body: "Not my style." });
  await asOrg(ctx.app, orgId, async (c) => {
    // Rights still pending: approval is refused and the row stays draft.
    await assert.rejects(
      approveCreatorContent(c, orgId, pending.id, { reviewedBy: "owner-1", rightsStatus: "pending" }),
      (err) => err.code === "creator_content_rights_not_cleared",
    );
    await assert.rejects(
      approveCreatorContent(c, orgId, pending.id, { reviewedBy: "owner-1", rightsStatus: "rejected" }),
      (err) => err.code === "creator_content_rights_not_cleared",
    );
    await assert.rejects(
      approveCreatorContent(c, orgId, pending.id, { reviewedBy: "owner-1", rightsStatus: "maybe" }),
      (err) => err.code === "invalid_rights_status",
    );
    await assert.rejects(
      approveCreatorContent(c, orgId, pending.id, { reviewedBy: "  ", rightsStatus: "cleared" }),
      (err) => err.code === "creator_content_reviewer_required",
    );
    const { rows: [row] } = await c.query("SELECT status FROM creator_content WHERE id = $1", [pending.id]);
    assert.equal(row.status, "draft", "refused approvals leave the draft untouched");
  });
  const approved = await asOrg(ctx.app, orgId, async (c) => approveCreatorContent(c, orgId, pending.id, { reviewedBy: "owner-1", rightsStatus: "cleared" }));
  assert.equal(approved.status, "approved");
  assert.equal(approved.rightsStatus, "cleared");
  assert.equal(approved.reviewedBy, "owner-1");
  const approvedPhoto = await asOrg(ctx.app, orgId, async (c) => approveCreatorContent(c, orgId, photo.id, { reviewedBy: "owner-1", rightsStatus: "cleared" }));
  assert.equal(approvedPhoto.status, "approved");
  const rej = await asOrg(ctx.app, orgId, async (c) => rejectCreatorContent(c, orgId, rejected.id, { reviewedBy: "owner-2" }));
  assert.equal(rej.status, "rejected");
  assert.equal(rej.rightsStatus, "rejected", "the default recorded rights on a rejection");
  assert.equal(rej.reviewedBy, "owner-2");
  await asOrg(ctx.app, orgId, async (c) => {
    // A decided row cannot move again.
    await assert.rejects(
      approveCreatorContent(c, orgId, approved.id, { reviewedBy: "owner-1", rightsStatus: "cleared" }),
      (err) => err.code === "invalid_transition",
    );
    await assert.rejects(
      rejectCreatorContent(c, orgId, rej.id, { reviewedBy: "owner-2" }),
      (err) => err.code === "invalid_transition",
    );
    await assert.rejects(
      approveCreatorContent(c, orgId, randomUUID(), { reviewedBy: "owner-1", rightsStatus: "cleared" }),
      (err) => err.code === "creator_content_not_found",
    );
  });
});

test("ugc: PDP list shows approved rows only, labelled with the creator — never as a review", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const { store, product } = await seedStore(orgId, "cxc-ugc-pdp");
  const creator = await seedCreatorWithAffiliate(orgId, store.id, "cxc-ugc-pdp", "ugc-three");
  const mk = async (body) => asOrg(ctx.app, orgId, async (c) => submitCreatorContent(c, orgId, store.id, { creatorId: creator.id, productId: product.id, kind: "text", body }));
  const keep = await mk("Approved: love this tee.");
  const draft = await mk("Still a draft.");
  const drop = await mk("Rejected copy.");
  await asOrg(ctx.app, orgId, async (c) => {
    await approveCreatorContent(c, orgId, keep.id, { reviewedBy: "owner-1", rightsStatus: "cleared" });
    await rejectCreatorContent(c, orgId, drop.id, { reviewedBy: "owner-1" });
    const listed = await listApprovedContentForProduct(c, orgId, store.id, product.id);
    assert.equal(listed.length, 1, "drafts and rejections never reach the PDP");
    assert.equal(listed[0].id, keep.id);
    assert.equal(listed[0].creatorDisplayName, "cxc-ugc-pdp Creator");
    assert.equal(listed[0].kind, "text");
    assert.equal(listed[0].body, "Approved: love this tee.");
    assert.equal(listed[0].rightsStatus, "cleared");
    assert.equal(listed[0].status, "approved");
    // No review-shaped fields leak onto the row: nothing here claims a verified purchase.
    assert.equal("verifiedPurchase" in listed[0], false);
    assert.equal("rating" in listed[0], false);
    const queue = await listCreatorContent(c, orgId, { creatorId: creator.id });
    assert.equal(queue.length, 3);
    assert.equal((await listCreatorContent(c, orgId, { status: "draft" })).length, 1);
    assert.equal((await getCreatorContent(c, orgId, draft.id)).status, "draft");
  });
});

// ---------------------------------------------------------------- payouts

test("payouts: statement sums the affiliate commission from realised margin, in-period only", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const { store, variant } = await seedStore(orgId, "cxc-pay");
  const creator = await seedCreatorWithAffiliate(orgId, store.id, "cxc-pay", "pay-one");
  // In-period order (Nov) and out-of-period order (Oct), both attributed to the same affiliate.
  const inOrder = await seedPlacedOrder(orgId, store, variant.id, tokenHash("cxc-pay-in"), "2026-11-05T10:00:00Z");
  const outOrder = await seedPlacedOrder(orgId, store, variant.id, tokenHash("cxc-pay-out"), "2026-10-05T10:00:00Z");
  await attributeOrder(orgId, "pay-one", inOrder.orderId, tokenHash("cxc-pay-in"));
  await attributeOrder(orgId, "pay-one", outOrder.orderId, tokenHash("cxc-pay-out"));
  await payOrder(orgId, inOrder.orderId);
  await payOrder(orgId, outOrder.orderId);
  await settle(orgId, "cxc-pay");
  let expectedMinor;
  await asOrg(ctx.app, orgId, async (c) => {
    const margin = await computeOrderMargin(c, orgId, inOrder.orderId);
    assert.equal(margin.marginStatus, "complete");
    expectedMinor = Math.floor(margin.realizedMarginMinor * 0.05); // 500 bps, the affiliate's own rate
  });
  const statement = await asOrg(ctx.app, orgId, async (c) => generatePayoutStatement(c, orgId, creator.id, { periodStart: "2026-11-01", periodEnd: "2026-11-30" }));
  assert.equal(statement.status, "draft");
  assert.equal(statement.amountMinor, expectedMinor, "only the November order's commission is in the November statement");
  assert.equal(statement.includedOrderCount, 1);
  assert.equal(statement.unknownOrderCount, 0);
  assert.equal(statement.periodStart, "2026-11-01");
  assert.equal(statement.periodEnd, "2026-11-30");
  // The October statement holds only the October order.
  const october = await asOrg(ctx.app, orgId, async (c) => generatePayoutStatement(c, orgId, creator.id, { periodStart: "2026-10-01", periodEnd: "2026-10-31" }));
  assert.equal(october.includedOrderCount, 1);
  assert.notEqual(october.id, statement.id);
});

test("payouts: unknown margins contribute nothing; regenerating a draft updates it in place, never double-counts", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const { store, variant } = await seedStore(orgId, "cxc-pay-regen");
  const creator = await seedCreatorWithAffiliate(orgId, store.id, "cxc-pay-regen", "pay-two");
  const paid = await seedPlacedOrder(orgId, store, variant.id, tokenHash("cxc-pay-regen-paid"), "2026-11-06T10:00:00Z");
  const unpaid = await seedPlacedOrder(orgId, store, variant.id, tokenHash("cxc-pay-regen-unpaid"), "2026-11-07T10:00:00Z");
  await attributeOrder(orgId, "pay-two", paid.orderId, tokenHash("cxc-pay-regen-paid"));
  await attributeOrder(orgId, "pay-two", unpaid.orderId, tokenHash("cxc-pay-regen-unpaid"));
  await payOrder(orgId, paid.orderId);
  await settle(orgId, "cxc-pay-regen");
  // The unpaid order was never captured: its margin is unknown.
  const first = await asOrg(ctx.app, orgId, async (c) => generatePayoutStatement(c, orgId, creator.id, { periodStart: "2026-11-01", periodEnd: "2026-11-30" }));
  assert.equal(first.includedOrderCount, 1);
  assert.equal(first.unknownOrderCount, 1, "the uncaptured order is counted unknown, never guessed");
  assert.ok(first.amountMinor > 0);
  // Regenerating the same draft period returns the SAME row.
  const again = await asOrg(ctx.app, orgId, async (c) => generatePayoutStatement(c, orgId, creator.id, { periodStart: "2026-11-01", periodEnd: "2026-11-30" }));
  assert.equal(again.id, first.id);
  assert.equal(again.amountMinor, first.amountMinor);
  // A second paid in-period order grows the same draft, in place.
  const second = await seedPlacedOrder(orgId, store, variant.id, tokenHash("cxc-pay-regen-2"), "2026-11-08T10:00:00Z");
  await attributeOrder(orgId, "pay-two", second.orderId, tokenHash("cxc-pay-regen-2"));
  await payOrder(orgId, second.orderId);
  await settle(orgId, "cxc-pay-regen-2");
  const grown = await asOrg(ctx.app, orgId, async (c) => generatePayoutStatement(c, orgId, creator.id, { periodStart: "2026-11-01", periodEnd: "2026-11-30" }));
  assert.equal(grown.id, first.id, "still the same draft row");
  assert.ok(grown.amountMinor > first.amountMinor, "the new commission is added once");
  assert.equal(grown.includedOrderCount, 2);
});

test("payouts: already-paid commissions are excluded; issue/paid are status-only; issued amounts lock", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const { store, variant } = await seedStore(orgId, "cxc-pay-paid");
  const creator = await seedCreatorWithAffiliate(orgId, store.id, "cxc-pay-paid", "pay-three");
  const order = await seedPlacedOrder(orgId, store, variant.id, tokenHash("cxc-pay-paid-1"), "2026-11-09T10:00:00Z");
  const attributed = await attributeOrder(orgId, "pay-three", order.orderId, tokenHash("cxc-pay-paid-1"));
  await payOrder(orgId, order.orderId);
  await settle(orgId, "cxc-pay-paid");
  const before = await asOrg(ctx.app, orgId, async (c) => generatePayoutStatement(c, orgId, creator.id, { periodStart: "2026-11-01", periodEnd: "2026-11-30" }));
  assert.ok(before.amountMinor > 0);
  // The affiliate commission itself is now recorded paid (the
  // affiliate engine's flag) — the next statement must exclude it.
  await asOrg(ctx.app, orgId, async (c) => {
    const paidRow = await recordAffiliateCommissionPaid(c, orgId, attributed.id);
    assert.equal(paidRow.status, "paid");
  });
  // Regenerating the DRAFT drops the paid commission to zero.
  const afterPaid = await asOrg(ctx.app, orgId, async (c) => generatePayoutStatement(c, orgId, creator.id, { periodStart: "2026-11-01", periodEnd: "2026-11-30" }));
  assert.equal(afterPaid.id, before.id);
  assert.equal(afterPaid.amountMinor, 0, "a commission already paid is never counted again");
  assert.equal(afterPaid.includedOrderCount, 0);
  // Issue -> paid is a status walk only: no refund, no ledger row appears.
  const countMoney = async (c) => {
    const { rows: [r] } = await c.query("SELECT COUNT(*)::int AS n FROM refunds");
    const { rows: [j] } = await c.query("SELECT COUNT(*)::int AS n FROM ledger_journals");
    return { refunds: r.n, journals: j.n };
  };
  let moneyBefore;
  await asOrg(ctx.app, orgId, async (c) => { moneyBefore = await countMoney(c); });
  const issued = await asOrg(ctx.app, orgId, async (c) => issuePayoutStatement(c, orgId, before.id));
  assert.equal(issued.status, "issued");
  const issuedAgain = await asOrg(ctx.app, orgId, async (c) => issuePayoutStatement(c, orgId, before.id));
  assert.equal(issuedAgain.status, "issued", "issuing an issued statement is idempotent");
  const paidStatement = await asOrg(ctx.app, orgId, async (c) => markPayoutStatementPaid(c, orgId, before.id));
  assert.equal(paidStatement.status, "paid");
  const moneyAfter = await asOrg(ctx.app, orgId, async (c) => countMoney(c));
  assert.deepEqual(moneyAfter, moneyBefore, "issue + mark-paid write no refund and no ledger journal — no money moves");
  // An issued/paid amount is locked: regeneration returns it unchanged.
  const locked = await asOrg(ctx.app, orgId, async (c) => generatePayoutStatement(c, orgId, creator.id, { periodStart: "2026-11-01", periodEnd: "2026-11-30" }));
  assert.equal(locked.id, before.id);
  assert.equal(locked.status, "paid");
  assert.equal(locked.amountMinor, 0);
});

test("payouts: illegal transitions, bad periods, unlinked creators, and the summary", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const { store, variant } = await seedStore(orgId, "cxc-pay-misc");
  const creator = await seedCreatorWithAffiliate(orgId, store.id, "cxc-pay-misc", "pay-four");
  const solo = await asOrg(ctx.app, orgId, async (c) => createCreator(c, orgId, { displayName: "Solo Creator" }));
  const order = await seedPlacedOrder(orgId, store, variant.id, tokenHash("cxc-pay-misc-1"), "2026-11-10T10:00:00Z");
  await attributeOrder(orgId, "pay-four", order.orderId, tokenHash("cxc-pay-misc-1"));
  await payOrder(orgId, order.orderId);
  await settle(orgId, "cxc-pay-misc");
  const draft = await asOrg(ctx.app, orgId, async (c) => generatePayoutStatement(c, orgId, creator.id, { periodStart: "2026-11-01", periodEnd: "2026-11-30" }));
  assert.ok(draft.amountMinor > 0);
  await asOrg(ctx.app, orgId, async (c) => {
    // draft -> paid skips issued: refused.
    await assert.rejects(
      markPayoutStatementPaid(c, orgId, draft.id),
      (err) => err.code === "invalid_transition" && /draft/.test(err.message) && /paid/.test(err.message),
    );
    await assert.rejects(
      issuePayoutStatement(c, orgId, randomUUID()),
      (err) => err.code === "creator_statement_not_found",
    );
    await assert.rejects(
      generatePayoutStatement(c, orgId, creator.id, { periodStart: "2026-11-30", periodEnd: "2026-11-01" }),
      (err) => err.code === "invalid_period",
    );
    await assert.rejects(
      generatePayoutStatement(c, orgId, creator.id, { periodStart: "Nov", periodEnd: "2026-11-30" }),
      (err) => err.code === "invalid_period",
    );
    await assert.rejects(
      generatePayoutStatement(c, orgId, solo.id, { periodStart: "2026-11-01", periodEnd: "2026-11-30" }),
      (err) => err.code === "creator_affiliate_not_linked",
    );
    await assert.rejects(
      generatePayoutStatement(c, orgId, randomUUID(), { periodStart: "2026-11-01", periodEnd: "2026-11-30" }),
      (err) => err.code === "creator_not_found",
    );
    await assert.rejects(
      getCreatorPayoutSummary(c, orgId, randomUUID()),
      (err) => err.code === "creator_not_found",
    );
    const empty = await getCreatorPayoutSummary(c, orgId, solo.id);
    assert.equal(empty.totalMinor, 0);
    assert.equal(empty.outstandingMinor, 0);
  });
  await asOrg(ctx.app, orgId, async (c) => {
    await issuePayoutStatement(c, orgId, draft.id);
    const summary = await getCreatorPayoutSummary(c, orgId, creator.id);
    assert.equal(summary.issuedMinor, draft.amountMinor);
    assert.equal(summary.draftMinor, 0);
    assert.equal(summary.paidMinor, 0);
    assert.equal(summary.outstandingMinor, draft.amountMinor);
    assert.equal(summary.totalMinor, draft.amountMinor);
    assert.equal(summary.byStatus.issued.count, 1);
    await markPayoutStatementPaid(c, orgId, draft.id);
    const after = await getCreatorPayoutSummary(c, orgId, creator.id);
    assert.equal(after.paidMinor, draft.amountMinor);
    assert.equal(after.outstandingMinor, 0);
    assert.equal(after.totalMinor, draft.amountMinor);
    const listed = await listPayoutStatements(c, orgId, creator.id, {});
    assert.equal(listed.length, 1);
    assert.equal((await listPayoutStatements(c, orgId, creator.id, { status: "draft" })).length, 0);
    assert.equal((await listPayoutStatements(c, orgId, creator.id, { status: "paid" })).length, 1);
    assert.equal(await getPayoutStatement(c, orgId, randomUUID()), null);
  });
});
