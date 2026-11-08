// Real-Postgres tests for the Wave 0064 partner portal engine:
// owner-issued vendor / creator login tokens (sha256 only, raw
// shown once) + read-only vendor / creator dashboards with strict
// per-partner scoping. NO payout execution anywhere.
//
//   TEST_DATABASE_URL=<redacted>
import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID, createHash } from "node:crypto";
import { setupTestDb, teardownTestDb, asOrg, hasDb, skipReason } from "./db-setup.mjs";
import { createVendor, approveVendor, createVendorOffer } from "./mv.mjs";
import { createCreator } from "./cx-creators.mjs";
import {
  issuePartnerToken,
  verifyPartnerToken,
  revokePartnerSession,
  listPartnerSessions,
  getVendorDashboard,
  getCreatorDashboard,
} from "./partner-portal.mjs";

const tokenHash = (value) => createHash("sha256").update(value).digest("hex");
const uniq = () => randomUUID().slice(0, 8);

let ctx;
test.before(async () => {
  if (!hasDb) return;
  ctx = await setupTestDb();
});
test.after(async () => {
  if (ctx) await teardownTestDb(ctx);
});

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
    return { store, brand, product, variant };
  });
}

async function seedVendor(orgId, storeId, tag, commissionBps = 1000) {
  return asOrg(ctx.app, orgId, async (c) => {
    const vendor = await createVendor(c, orgId, { storeId, name: `Vendor ${tag}`, email: `vendor-${tag}@example.test`, commissionBps });
    return approveVendor(c, orgId, vendor.id);
  });
}

async function seedOrderWithLine(orgId, storeId, variantId, tag) {
  return asOrg(ctx.app, orgId, async (c) => {
    const { rows: [cart] } = await c.query(
      "INSERT INTO carts (store_id, session_token_hash, currency, expires_at) VALUES ($1, $2, 'USD', now() + interval '1 day') RETURNING id",
      [storeId, tokenHash(`cart-${tag}`)],
    );
    const { rows: [quote] } = await c.query(
      "INSERT INTO price_quotes (variant_id, unit_price_minor, currency, valid_until) VALUES ($1, 1999, 'USD', now() + interval '1 hour') RETURNING id",
      [variantId],
    );
    const { rows: [checkout] } = await c.query(
      "INSERT INTO checkout_sessions (cart_id, currency, expires_at) VALUES ($1, 'USD', now() + interval '1 hour') RETURNING id",
      [cart.id],
    );
    const { rows: [order] } = await c.query(
      "INSERT INTO merchant_orders (store_id, checkout_id, order_number, status, total_minor, currency) VALUES ($1, $2, $3, 'placed', 1999, 'USD') RETURNING id",
      [storeId, checkout.id, `ORD-${tag}`],
    );
    const { rows: [line] } = await c.query(
      "INSERT INTO merchant_order_lines (order_id, variant_id, quote_id, quantity, unit_price_minor, currency) VALUES ($1, $2, $3, 1, 1999, 'USD') RETURNING id",
      [order.id, variantId, quote.id],
    );
    return { order, line };
  });
}

test("partner-portal: issue stores only the token hash, verify resolves it and touches last_used_at, revoke blocks it", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const { store } = await seedStore(orgId, `pp-${uniq()}`);
  const vendor = await seedVendor(orgId, store.id, uniq());
  const issued = await asOrg(ctx.app, orgId, (c) => issuePartnerToken(c, orgId, { partnerKind: "vendor", vendorId: vendor.id }));
  assert.match(issued.token, /^[0-9a-f]{32}$/);
  assert.equal(issued.notification, "queued", "the vendor has an email, so the login notice is queued");
  assert.equal(issued.session.status, "active");
  const { rows: [stored] } = await asOrg(ctx.app, orgId, (c) =>
    c.query("SELECT * FROM partner_sessions WHERE id = $1", [issued.session.id]),
  );
  assert.equal(stored.token_hash, tokenHash(issued.token));
  assert.ok(!JSON.stringify(stored).includes(issued.token), "the raw token must never be in the row");
  assert.ok(new Date(stored.expires_at).getTime() - Date.now() > 6 * 24 * 60 * 60 * 1000, "7-day expiry");
  // The login notice really is QUEUED under the org.
  const { rows: [notice] } = await asOrg(ctx.app, orgId, (c) =>
    c.query("SELECT * FROM notifications WHERE org_id = $1 AND idempotency_key = $2", [orgId, `partner-token:${issued.session.id}`]),
  );
  assert.equal(notice.status, "queued");
  assert.equal(notice.template, "partner_login_token");
  // Verify under the org context (the token alone cannot discover
  // its org — partner_sessions is FORCE RLS; see engine header).
  const verified = await asOrg(ctx.app, orgId, (c) => verifyPartnerToken(c, { token: issued.token }));
  assert.equal(verified.orgId, orgId);
  assert.equal(verified.partnerKind, "vendor");
  assert.equal(verified.vendorId, vendor.id);
  assert.equal(verified.sessionId, issued.session.id);
  const { rows: [used] } = await asOrg(ctx.app, orgId, (c) =>
    c.query("SELECT last_used_at FROM partner_sessions WHERE id = $1", [issued.session.id]),
  );
  assert.ok(used.last_used_at, "verify touches last_used_at");
  const revoked = await asOrg(ctx.app, orgId, (c) => revokePartnerSession(c, orgId, issued.session.id));
  assert.equal(revoked.status, "revoked");
  await assert.rejects(
    asOrg(ctx.app, orgId, (c) => verifyPartnerToken(c, { token: issued.token })),
    (err) => err.code === "partner_token_revoked",
  );
  await assert.rejects(
    asOrg(ctx.app, orgId, (c) => verifyPartnerToken(c, { token: "2".repeat(32) })),
    (err) => err.code === "partner_token_unknown",
  );
});

test("partner-portal: exactly one subject is enforced, and vendors/creators must belong to the org", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const { store } = await seedStore(orgId, `pp-${uniq()}`);
  const vendor = await seedVendor(orgId, store.id, uniq());
  const creator = await asOrg(ctx.app, orgId, (c) => createCreator(c, orgId, { displayName: "Creator One" }));
  await assert.rejects(
    asOrg(ctx.app, orgId, (c) => issuePartnerToken(c, orgId, { partnerKind: "vendor", vendorId: vendor.id, creatorId: creator.id })),
    (err) => err.code === "partner_token_bad_subject",
  );
  await assert.rejects(
    asOrg(ctx.app, orgId, (c) => issuePartnerToken(c, orgId, { partnerKind: "vendor" })),
    (err) => err.code === "partner_token_bad_subject",
  );
  await assert.rejects(
    asOrg(ctx.app, orgId, (c) => issuePartnerToken(c, orgId, { partnerKind: "creator", vendorId: vendor.id })),
    (err) => err.code === "partner_token_bad_subject",
  );
  await assert.rejects(
    asOrg(ctx.app, orgId, (c) => issuePartnerToken(c, orgId, { partnerKind: "vendor", vendorId: randomUUID() })),
    (err) => err.code === "partner_vendor_not_found",
  );
  await assert.rejects(
    asOrg(ctx.app, orgId, (c) => issuePartnerToken(c, orgId, { partnerKind: "creator", creatorId: randomUUID() })),
    (err) => err.code === "partner_creator_not_found",
  );
  // A vendor from ANOTHER org cannot get a token in this org.
  const org2 = randomUUID();
  const { store: store2 } = await seedStore(org2, `pp-${uniq()}`);
  const foreign = await seedVendor(org2, store2.id, uniq());
  await assert.rejects(
    asOrg(ctx.app, orgId, (c) => issuePartnerToken(c, orgId, { partnerKind: "vendor", vendorId: foreign.id })),
    (err) => err.code === "partner_vendor_not_found",
  );
});

test("partner-portal: an expired token is refused distinctly (the row keeps its status — a throw would roll a walk back)", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const { store } = await seedStore(orgId, `pp-${uniq()}`);
  const vendor = await seedVendor(orgId, store.id, uniq());
  const issued = await asOrg(ctx.app, orgId, (c) => issuePartnerToken(c, orgId, { partnerKind: "vendor", vendorId: vendor.id }));
  await asOrg(ctx.app, orgId, (c) =>
    c.query("UPDATE partner_sessions SET expires_at = now() - interval '1 minute' WHERE id = $1", [issued.session.id]),
  );
  await assert.rejects(
    asOrg(ctx.app, orgId, (c) => verifyPartnerToken(c, { token: issued.token })),
    (err) => err.code === "partner_token_expired",
  );
  // The refusal does not walk the row (the throw would roll the
  // walk back): it stays 'active' with a past expires_at, and a
  // second verify still refuses it as expired on the timestamp.
  const { rows: [row] } = await asOrg(ctx.app, orgId, (c) =>
    c.query("SELECT status FROM partner_sessions WHERE id = $1", [issued.session.id]),
  );
  assert.equal(row.status, "active");
  await assert.rejects(
    asOrg(ctx.app, orgId, (c) => verifyPartnerToken(c, { token: issued.token })),
    (err) => err.code === "partner_token_expired",
  );
  const sessions = await asOrg(ctx.app, orgId, (c) => listPartnerSessions(c, orgId, { partnerKind: "vendor" }));
  assert.equal(sessions.length, 1);
  assert.equal(sessions[0].status, "active");
});

test("partner-portal: vendor dashboard is scoped — vendor A cannot see vendor B's offers, orders or commissions", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const tag = uniq();
  const { store, variant } = await seedStore(orgId, `pp-${tag}`);
  const vendorA = await seedVendor(orgId, store.id, `a-${tag}`);
  const vendorB = await seedVendor(orgId, store.id, `b-${tag}`);
  const offerA = await asOrg(ctx.app, orgId, (c) => createVendorOffer(c, orgId, { vendorId: vendorA.id, variantId: variant.id, costMinor: 1000, priceMinor: 1999, currency: "USD" }));
  // Vendor B's offer needs a second variant (one active offer per
  // variant is unique per vendor, but the same variant can only
  // have one offer per vendor — a second variant keeps it clean).
  const variantB = await asOrg(ctx.app, orgId, async (c) => {
    const { rows: [product] } = await c.query("SELECT id FROM products WHERE store_id = $1", [store.id]);
    const { rows: [v] } = await c.query(
      "INSERT INTO product_variants (product_id, sku, price_minor, currency, status) VALUES ($1, $2, 1999, 'USD', 'active') RETURNING id",
      [product.id, `${tag}-SKU-B`],
    );
    return v;
  });
  await asOrg(ctx.app, orgId, (c) => createVendorOffer(c, orgId, { vendorId: vendorB.id, variantId: variantB.id, costMinor: 1200, priceMinor: 2199, currency: "USD" }));
  // One paid order on A's variant, with a realised-margin
  // commission row for A only.
  const { order, line } = await seedOrderWithLine(orgId, store.id, variant.id, tag);
  await asOrg(ctx.app, orgId, async (c) => {
    await c.query(
      "INSERT INTO mv_vendor_commissions (org_id, vendor_id, order_id, order_line_id, revenue_minor, cost_minor, margin_minor, commission_minor, rate_bps, status) VALUES ($1, $2, $3, $4, 1999, 1000, 999, 100, 1000, 'pending')",
      [orgId, vendorA.id, order.id, line.id],
    );
  });
  const dashA = await asOrg(ctx.app, orgId, (c) => getVendorDashboard(c, orgId, vendorA.id));
  assert.equal(dashA.vendor.id, vendorA.id);
  assert.deepEqual(dashA.offers.map((o) => o.id), [offerA.id]);
  assert.deepEqual(dashA.orders.map((o) => o.id), [order.id]);
  assert.equal(dashA.commissions.length, 1);
  assert.equal(dashA.commissions[0].commission_minor, 100);
  assert.equal(dashA.totals.revenueMinor, 1999);
  assert.equal(dashA.totals.commissionMinor, 100);
  assert.equal(dashA.totals.commissionUnknown, false);
  const dashB = await asOrg(ctx.app, orgId, (c) => getVendorDashboard(c, orgId, vendorB.id));
  assert.equal(dashB.offers.length, 1);
  assert.notEqual(dashB.offers[0].id, offerA.id);
  assert.deepEqual(dashB.orders, [], "no order touches B's variant");
  assert.deepEqual(dashB.commissions, [], "no commission row belongs to B");
  assert.equal(dashB.totals.revenueMinor, 0);
  await assert.rejects(
    asOrg(ctx.app, orgId, (c) => getVendorDashboard(c, orgId, randomUUID())),
    (err) => err.code === "partner_vendor_not_found",
  );
});

test("partner-portal: creator dashboard is read-only — content, payout statements and referrals as referrer", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const tag = uniq();
  const { store, product } = await seedStore(orgId, `pp-${tag}`);
  const { customer, creator } = await asOrg(ctx.app, orgId, async (c) => {
    const { rows: [cust] } = await c.query(
      "INSERT INTO customers (org_id, email, name) VALUES ($1, $2, 'Creator Customer') RETURNING id",
      [orgId, `creator-${tag}@example.test`],
    );
    const created = await createCreator(c, orgId, { customerId: cust.id, displayName: "Creator One" });
    return { customer: cust, creator: created };
  });
  await asOrg(ctx.app, orgId, async (c) => {
    await c.query(
      "INSERT INTO creator_content (org_id, store_id, creator_id, product_id, kind, body, status) VALUES ($1, $2, $3, $4, 'text', 'A fine review.', 'approved')",
      [orgId, store.id, creator.id, product.id],
    );
    await c.query(
      "INSERT INTO creator_payout_statements (org_id, creator_id, period_start, period_end, amount_minor, status) VALUES ($1, $2, '2026-10-01', '2026-10-31', 5000, 'issued')",
      [orgId, creator.id],
    );
    await c.query(
      "INSERT INTO referrals (org_id, store_id, referrer_customer_id, code, status, referrer_reward_points) VALUES ($1, $2, $3, $4, 'rewarded', 200)",
      [orgId, store.id, customer.id, `ref-${tag}`],
    );
  });
  const dash = await asOrg(ctx.app, orgId, (c) => getCreatorDashboard(c, orgId, creator.id));
  assert.equal(dash.creator.id, creator.id);
  assert.equal(dash.content.length, 1);
  assert.equal(dash.content[0].status, "approved");
  assert.equal(dash.payoutStatements.length, 1);
  assert.equal(Number(dash.payoutStatements[0].amount_minor), 5000);
  assert.equal(dash.payoutStatements[0].status, "issued");
  assert.equal(dash.referrals.length, 1);
  assert.equal(dash.referralStats.total, 1);
  assert.equal(dash.referralStats.rewarded, 1);
  assert.equal(dash.referralStats.referrerRewardPoints, 200);
  // A creator with no linked customer has no referrals.
  const solo = await asOrg(ctx.app, orgId, (c) => createCreator(c, orgId, { displayName: "Solo Creator" }));
  const soloDash = await asOrg(ctx.app, orgId, (c) => getCreatorDashboard(c, orgId, solo.id));
  assert.deepEqual(soloDash.referrals, []);
  assert.equal(soloDash.referralStats.total, 0);
  await assert.rejects(
    asOrg(ctx.app, orgId, (c) => getCreatorDashboard(c, orgId, randomUUID())),
    (err) => err.code === "partner_creator_not_found",
  );
});

test("partner-portal: creator token without a linked customer reports no_recipient instead of a fake queue", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  await seedStore(orgId, `pp-${uniq()}`);
  const creator = await asOrg(ctx.app, orgId, (c) => createCreator(c, orgId, { displayName: "No Email Creator" }));
  const issued = await asOrg(ctx.app, orgId, (c) => issuePartnerToken(c, orgId, { partnerKind: "creator", creatorId: creator.id }));
  assert.equal(issued.notification, "no_recipient");
  const verified = await asOrg(ctx.app, orgId, (c) => verifyPartnerToken(c, { token: issued.token }));
  assert.equal(verified.partnerKind, "creator");
  assert.equal(verified.creatorId, creator.id);
});
