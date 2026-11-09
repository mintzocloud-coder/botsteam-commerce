// Real-Postgres tests for the Wave 0067 (Builder B) distributor
// / dealer engine + partner-portal distributor sessions:
// tiers, account lifecycle, scoped dashboards, and the
// distributor session contract (including distributor token
// minting — migration 0067 widened partner_sessions to persist
// distributor tokens).
//
//   TEST_DATABASE_URL=postgres://commerce_test:commerce_test@localhost:5432/commerce_test_67b
import test from "node:test";
import assert from "node:assert/strict";
import { setupTestDb, teardownTestDb, asOrg, hasDb, skipReason } from "./db-setup.mjs";
import {
  createTier,
  getTier,
  updateTier,
  listTiers,
  createAccount,
  getDistributor,
  approveAccount,
  rejectAccount,
  suspendAccount,
  reactivateAccount,
  closeAccount,
  listDistributors,
  getDistributorDashboard,
} from "./distributor.mjs";
import {
  distributorSessionScope,
  createDistributorSession,
  verifyDistributorSession,
  issueDistributorToken,
  verifyPartnerToken,
} from "./partner-portal.mjs";

let ctx;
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

async function seedStore(orgId, slug) {
  return runAsOrg(orgId, async (c) => {
    await c.query("INSERT INTO organizations (id, slug, name) VALUES ($1, $2, $3) ON CONFLICT (id) DO NOTHING", [orgId, `${slug}-org`, `${slug} Org`]);
    const { rows: [brand] } = await c.query("INSERT INTO brands (org_id, slug, name) VALUES ($1, $2, $3) RETURNING id", [orgId, `${slug}-brand`, `${slug} Brand`]);
    const { rows: [store] } = await c.query(
      "INSERT INTO stores (org_id, brand_id, slug, name, default_currency, default_country) VALUES ($1, $2, $3, $4, 'USD', 'US') RETURNING id",
      [orgId, brand.id, `${slug}-store`, `${slug} Store`],
    );
    return { brand, store };
  });
}

test("distributors: migration 0067 tables exist and state total is 771", { skip: !hasDb && skipReason }, async () => {
  const { rows } = await ctx.app.query("SELECT COUNT(*)::int AS n FROM state_transitions");
  assert.equal(rows[0].n, 771);
  const { rows: tables } = await ctx.app.query(
    "SELECT table_name FROM information_schema.columns WHERE table_schema = 'public' AND table_name IN ('distributor_tiers', 'distributor_accounts') GROUP BY table_name",
  );
  assert.equal(tables.length, 2);
});

test("distributors: tiers create/update, duplicate name refused, commission bounds enforced", { skip: !hasDb && skipReason }, async () => {
  const orgId = "11111111-1111-4111-8111-111111111111";
  const { store } = await seedStore(orgId, "dist-a");
  const tier = await runAsOrg(orgId, (c) => createTier(c, orgId, {
    storeId: store.id, name: "Gold", commissionBps: 1500, minVolumeMinor: 100000,
    perks: { free_shipping: true },
  }));
  assert.equal(tier.commissionBps, 1500);
  assert.deepEqual(tier.perks, { free_shipping: true });
  await assert.rejects(
    runAsOrg(orgId, (c) => createTier(c, orgId, { storeId: store.id, name: "Gold", commissionBps: 500 })),
    (err) => err.code === "distributor_tier_exists",
  );
  await assert.rejects(
    runAsOrg(orgId, (c) => createTier(c, orgId, { storeId: store.id, name: "Bad", commissionBps: 10001 })),
    (err) => err.issues?.[0]?.path?.includes("commissionBps"),
  );
  const updated = await runAsOrg(orgId, (c) => updateTier(c, orgId, tier.id, { commissionBps: 2000 }));
  assert.equal(updated.commissionBps, 2000);
  assert.equal((await runAsOrg(orgId, (c) => getTier(c, orgId, tier.id))).name, "Gold");
  assert.equal((await runAsOrg(orgId, (c) => listTiers(c, orgId, store.id))).length, 1);
});

test("distributors: accounts validate kind/email/tier; commission unknown without a tier", { skip: !hasDb && skipReason }, async () => {
  const orgId = "22222222-2222-4222-8222-222222222222";
  const { store } = await seedStore(orgId, "dist-b");
  const other = await seedStore("33333333-3333-4333-8333-333333333333", "dist-b-other");
  const foreignTier = await runAsOrg("33333333-3333-4333-8333-333333333333", (c) => createTier(c, "33333333-3333-4333-8333-333333333333", {
    storeId: other.store.id, name: "Foreign", commissionBps: 100,
  }));
  await assert.rejects(
    runAsOrg(orgId, (c) => createAccount(c, orgId, { storeId: store.id, companyName: "X", contactEmail: "not-an-email", kind: "distributor" })),
    (err) => err.code === "invalid_contact_email",
  );
  await assert.rejects(
    runAsOrg(orgId, (c) => createAccount(c, orgId, { storeId: store.id, companyName: "X", contactEmail: "x@example.com", kind: "reseller" })),
    (err) => err.issues?.length > 0,
  );
  await assert.rejects(
    runAsOrg(orgId, (c) => createAccount(c, orgId, { storeId: store.id, tierId: foreignTier.id, companyName: "X", contactEmail: "x@example.com", kind: "dealer" })),
    (err) => err.code === "distributor_tier_not_found",
  );
  const untiered = await runAsOrg(orgId, (c) => createAccount(c, orgId, {
    storeId: store.id, companyName: "No Tier Traders", contactEmail: "ops@notier.example", kind: "dealer",
  }));
  assert.equal(untiered.status, "pending");
  assert.equal(untiered.commissionBps, null);
  assert.equal(untiered.commissionUnknownReason, "no tier assigned");
});

test("distributors: pending -> active/rejected, active -> suspended/closed, suspended -> active", { skip: !hasDb && skipReason }, async () => {
  const orgId = "44444444-4444-4444-8444-444444444444";
  const { store } = await seedStore(orgId, "dist-c");
  const tier = await runAsOrg(orgId, (c) => createTier(c, orgId, { storeId: store.id, name: "Silver", commissionBps: 1000 }));
  const mk = (name, kind) => runAsOrg(orgId, (c) => createAccount(c, orgId, {
    storeId: store.id, tierId: tier.id, companyName: name, contactEmail: `${name.replace(/[^a-z]/gi, "").toLowerCase()}@example.com`, kind,
  }));
  const active = await mk("ActiveDist", "distributor");
  assert.equal((await runAsOrg(orgId, (c) => approveAccount(c, orgId, active.id))).status, "active");
  assert.equal((await runAsOrg(orgId, (c) => approveAccount(c, orgId, active.id))).status, "active");
  assert.equal((await runAsOrg(orgId, (c) => suspendAccount(c, orgId, active.id))).status, "suspended");
  await assert.rejects(
    runAsOrg(orgId, (c) => closeAccount(c, orgId, active.id)),
    (err) => err.code === "invalid_transition",
  );
  assert.equal((await runAsOrg(orgId, (c) => reactivateAccount(c, orgId, active.id))).status, "active");
  assert.equal((await runAsOrg(orgId, (c) => closeAccount(c, orgId, active.id))).status, "closed");
  await assert.rejects(
    runAsOrg(orgId, (c) => reactivateAccount(c, orgId, active.id)),
    (err) => err.code === "invalid_transition",
  );
  const rejected = await mk("RejectedDealer", "dealer");
  assert.equal((await runAsOrg(orgId, (c) => rejectAccount(c, orgId, rejected.id))).status, "rejected");
  await assert.rejects(
    runAsOrg(orgId, (c) => approveAccount(c, orgId, rejected.id)),
    (err) => err.code === "invalid_transition",
  );
  const pending = await mk("PendingDist", "distributor");
  await assert.rejects(
    runAsOrg(orgId, (c) => suspendAccount(c, orgId, pending.id)),
    (err) => err.code === "invalid_transition",
  );
  await assert.rejects(
    runAsOrg(orgId, (c) => closeAccount(c, orgId, pending.id)),
    (err) => err.code === "invalid_transition",
  );
  assert.equal((await runAsOrg(orgId, (c) => listDistributors(c, orgId, { status: "closed" }))).length, 1);
  assert.equal((await runAsOrg(orgId, (c) => listDistributors(c, orgId, { kind: "dealer" }))).length, 1);
  assert.equal((await runAsOrg(orgId, (c) => listDistributors(c, orgId, { storeId: store.id }))).length, 3);
  await assert.rejects(
    runAsOrg("55555555-5555-4555-8555-555555555555", (c) => getDistributor(c, "55555555-5555-4555-8555-555555555555", active.id)),
    (err) => err.code === "distributor_not_found",
  );
});

test("distributors: dashboard is scoped to the account and its tier commission", { skip: !hasDb && skipReason }, async () => {
  const orgId = "66666666-6666-4666-8666-666666666666";
  const { store } = await seedStore(orgId, "dist-d");
  const tier = await runAsOrg(orgId, (c) => createTier(c, orgId, { storeId: store.id, name: "Platinum", commissionBps: 2500 }));
  const account = await runAsOrg(orgId, (c) => createAccount(c, orgId, {
    storeId: store.id, tierId: tier.id, companyName: "Dash Co", contactEmail: "dash@example.com", kind: "distributor",
  }));
  const dash = await runAsOrg(orgId, (c) => getDistributorDashboard(c, orgId, account.id));
  assert.equal(dash.account.companyName, "Dash Co");
  assert.equal(dash.tier.name, "Platinum");
  assert.equal(dash.commissionBps, 2500);
  assert.equal(dash.scope.partnerKind, "distributor");
  assert.equal(dash.scope.distributorId, account.id);
  assert.deepEqual(dash.scope.permissions, ["distributor.orders.view", "distributor.commissions.view"]);
  const untiered = await runAsOrg(orgId, (c) => createAccount(c, orgId, {
    storeId: store.id, companyName: "No Tier 2", contactEmail: "nt2@example.com", kind: "dealer",
  }));
  const dash2 = await runAsOrg(orgId, (c) => getDistributorDashboard(c, orgId, untiered.id));
  assert.equal(dash2.commissionBps, null);
  assert.equal(dash2.commissionUnknownReason, "no tier assigned");
});

test("distributors: scoped sessions — active only, distinct from vendor/creator tokens, token minting works", { skip: !hasDb && skipReason }, async () => {
  const orgId = "77777777-7777-4777-8777-777777777777";
  const { store } = await seedStore(orgId, "dist-e");
  const tier = await runAsOrg(orgId, (c) => createTier(c, orgId, { storeId: store.id, name: "Gold", commissionBps: 1200 }));
  const pending = await runAsOrg(orgId, (c) => createAccount(c, orgId, {
    storeId: store.id, tierId: tier.id, companyName: "Pending Co", contactEmail: "p@example.com", kind: "dealer",
  }));
  await assert.rejects(
    runAsOrg(orgId, (c) => createDistributorSession(c, orgId, pending.id)),
    (err) => err.code === "distributor_session_not_active",
  );
  await runAsOrg(orgId, (c) => approveAccount(c, orgId, pending.id));
  const session = await runAsOrg(orgId, (c) => createDistributorSession(c, orgId, pending.id));
  assert.equal(session.partnerKind, "dealer");
  assert.equal(session.distributorId, pending.id);
  assert.equal(session.tierId, tier.id);
  assert.equal(session.tierName, "Gold");
  assert.equal(session.commissionBps, 1200);
  assert.deepEqual(session.permissions, ["distributor.orders.view", "distributor.commissions.view"]);
  assert.equal(session.vendorId, undefined);
  assert.equal(session.creatorId, undefined);
  const verified = await runAsOrg(orgId, (c) => verifyDistributorSession(c, orgId, pending.id));
  assert.equal(verified.distributorId, pending.id);
  await runAsOrg(orgId, (c) => suspendAccount(c, orgId, pending.id));
  await assert.rejects(
    runAsOrg(orgId, (c) => verifyDistributorSession(c, orgId, pending.id)),
    (err) => err.code === "distributor_session_not_active",
  );
  // Minting on the suspended account is refused; after
  // reactivation a real bearer token is minted and stored
  // (migration 0067 widened partner_sessions) — never silently
  // stored as a vendor/creator session.
  await assert.rejects(
    runAsOrg(orgId, (c) => issueDistributorToken(c, orgId, pending.id)),
    (err) => err.code === "distributor_session_not_active",
  );
  await runAsOrg(orgId, (c) => reactivateAccount(c, orgId, pending.id));
  const issued = await runAsOrg(orgId, (c) => issueDistributorToken(c, orgId, pending.id));
  assert.equal(typeof issued.token, "string");
  assert.equal(issued.token.length, 32);
  assert.equal(issued.session.partner_kind, "dealer");
  assert.equal(issued.session.distributor_id, pending.id);
  assert.equal(issued.session.vendor_id, null);
  assert.equal(issued.session.creator_id, null);
  assert.equal(issued.notification, "queued");
  const verifiedToken = await runAsOrg(orgId, (c) => verifyPartnerToken(c, { token: issued.token, orgId }));
  assert.equal(verifiedToken.partnerKind, "dealer");
  assert.equal(verifiedToken.distributorId, pending.id);
  assert.equal(verifiedToken.vendorId, null);
  assert.equal(verifiedToken.creatorId, null);
  await assert.rejects(
    runAsOrg(orgId, (c) => verifyPartnerToken(c, { token: "distributor-fake-token", orgId })),
    (err) => err.code === "partner_token_unknown",
  );
  const account = await runAsOrg(orgId, (c) => getDistributor(c, orgId, pending.id));
  assert.deepEqual(distributorSessionScope(account), {
    partnerKind: "dealer",
    distributorId: pending.id,
    tierId: tier.id,
    tierName: "Gold",
    commissionBps: 1200,
    commissionUnknownReason: null,
    permissions: ["distributor.orders.view", "distributor.commissions.view"],
  });
});
