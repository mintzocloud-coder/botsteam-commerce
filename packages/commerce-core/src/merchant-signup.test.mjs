// Real-Postgres tests for the Wave 0064 merchant signup engine:
// public self-serve signup + email verification + provisioning +
// passwordless merchant login + the unverified-signup launch gate
// + onboarding wizard progress.
//
//   TEST_DATABASE_URL=<redacted>
//
// The SaaS seam (createSaasSubscription / createKycCase in
// saas-billing.mjs) landed during this build with the exact
// contracted signatures, so completeSignup is tested LIVE here
// (trial subscription + KYC case are real rows). The engine keeps
// a defensive path: if the module is ever absent again,
// completeSignup stays verified with saasPending: true.
import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID, createHash } from "node:crypto";
import { setupTestDb, teardownTestDb, asOrg, hasDb, skipReason } from "./db-setup.mjs";
import {
  createSignup,
  verifySignup,
  completeSignup,
  expireStaleSignups,
  getSignupByOrg,
  getWizardProgress,
  getWizardLaunchChecklist,
  requestLoginToken,
  verifyLoginToken,
} from "./merchant-signup.mjs";
import { publishStore } from "./multi-store.mjs";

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

// No org context: signup functions run pre-provision, querying
// merchant_signups by email / token hash, never by org.
async function noOrg(fn) {
  return asOrg(ctx.app, null, fn);
}

async function signupLoop(tag) {
  const email = `merchant-${tag}@example.test`;
  const created = await noOrg((c) => createSignup(c, { email, businessName: `${tag} Trading Co`, slug: `shop-${tag}`, plan: "starter" }));
  const verified = await noOrg((c) => verifySignup(c, { token: created.verificationToken }));
  return { email, created, verified };
}

test("merchant-signup: migration 0064 tables exist, merchant_signups has NO org_isolation policy by design, partner_sessions HAS one, state total 841", { skip: !hasDb && skipReason }, async () => {
  const { rows } = await ctx.app.query(
    "SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' AND table_name = ANY($1)",
    [["merchant_signups", "partner_sessions"]],
  );
  assert.equal(rows.length, 2, "both tables must exist");
  // merchant_signups has no org_id until the org is provisioned,
  // so RLS cannot use the org_isolation policy: NO policy is
  // created here deliberately (see migration 0064 + the engine
  // header). The public signup handler queries by token hash.
  const { rows: policies } = await ctx.app.query(
    "SELECT tablename FROM pg_policies WHERE tablename = ANY($1) AND policyname = 'org_isolation'",
    [["merchant_signups", "partner_sessions"]],
  );
  assert.deepEqual(policies.map((p) => p.tablename), ["partner_sessions"]);
  const total = await ctx.app.query("SELECT COUNT(*)::int AS n FROM state_transitions");
  assert.equal(total.rows[0].n, 841, "541 + 47 (0064 advanced modules) + 40 (0065 bi wave 2) + 44 (0066: 4 slo_breaches + 4 drills + 4 cdn_invalidations + 5 mfa + 3 rate_blocks + 5 dsar + 7 consent + 3 retention_runs + 5 a11y + 4 dlq) + 63 (0067: 4 b2b2c_channels + 5 b2b2c_orders + 6 preorder_reservations + 4 digital_deliveries + 4 curated_boxes + 5 live_events + 6 distributor_accounts + 3 b2b_proforma_invoices + 6 b2b_contracts + 6 b2b_collections + 8 b2b_edi_documents + 6 substitute_proposals) + 17 (0068 voice: 13 voice_sessions + 4 voice_suggestions) + 3 (0069 llm brain: 3 brain_cycles) + 3 (0071 owner_conversations) + 13 (0072 whatsapp) + 35 (0073 supplier fallbacks) + 19 (0074: 1 fulfillments + 5 shipment_carriers + 13 shipment_ndr_cases)  + 16 (0075: 5 telegram_bots + 3 telegram_chats + 5 telegram_monitored_channels + 3 telegram_listings) = 841");
});

test("merchant-signup: create stores only the token hash, verify flips pending -> verified and clears the single-use token", { skip: !hasDb && skipReason }, async () => {
  const tag = uniq();
  const email = `loop-${tag}@example.test`;
  const { signup, verificationToken, verification } = await noOrg((c) =>
    createSignup(c, { email, businessName: "Loop Trading", slug: `loop-${tag}`, plan: "growth" }),
  );
  assert.equal(signup.status, "pending");
  assert.equal(signup.plan, "growth");
  assert.equal(verification, "deferred", "no org exists yet, so the verification notice cannot be queued into the org-scoped outbox — it is deferred to completion (see engine header)");
  assert.match(verificationToken, /^[0-9a-f]{32}$/);
  const { rows: [stored] } = await ctx.app.query("SELECT * FROM merchant_signups WHERE id = $1", [signup.id]);
  assert.equal(stored.verification_token_hash, tokenHash(verificationToken));
  assert.ok(!JSON.stringify(stored).includes(verificationToken), "the raw token must never be in the row");
  const verified = await noOrg((c) => verifySignup(c, { token: verificationToken }));
  assert.equal(verified.status, "verified");
  assert.equal(verified.verification_token_hash, null, "single-use: the hash is cleared at verification");
  assert.ok(verified.verified_at);
  // Replay: the cleared token is now unknown.
  await assert.rejects(
    noOrg((c) => verifySignup(c, { token: verificationToken })),
    (err) => err.code === "signup_token_unknown",
  );
});

test("merchant-signup: unknown and expired tokens are refused distinctly; duplicate email refused; an expired row allows a fresh signup", { skip: !hasDb && skipReason }, async () => {
  const tag = uniq();
  await assert.rejects(
    noOrg((c) => verifySignup(c, { token: "0".repeat(32) })),
    (err) => err.code === "signup_token_unknown",
  );
  const email = `dup-${tag}@example.test`;
  const first = await noOrg((c) => createSignup(c, { email, businessName: "Dup Co", slug: `dup-${tag}`, plan: "starter" }));
  await assert.rejects(
    noOrg((c) => createSignup(c, { email, businessName: "Dup Co 2", slug: `dup2-${tag}`, plan: "starter" })),
    (err) => err.code === "signup_email_taken",
  );
  // Backdate past the 24h window: verify refuses expired (the
  // row itself stays pending — the sweeper marks it expired,
  // because verify throws and the caller's tx would roll a walk
  // back; see the engine header).
  await ctx.app.query("UPDATE merchant_signups SET created_at = now() - interval '25 hours' WHERE id = $1", [first.signup.id]);
  await assert.rejects(
    noOrg((c) => verifySignup(c, { token: first.verificationToken })),
    (err) => err.code === "signup_token_expired",
  );
  const { rows: [stillPending] } = await ctx.app.query("SELECT status FROM merchant_signups WHERE id = $1", [first.signup.id]);
  assert.equal(stillPending.status, "pending");
  const swept = await noOrg((c) => expireStaleSignups(c));
  assert.deepEqual(swept.ids, [first.signup.id]);
  const { rows: [expired] } = await ctx.app.query("SELECT status FROM merchant_signups WHERE id = $1", [first.signup.id]);
  assert.equal(expired.status, "expired");
  // The dead row is removed, so the same email can sign up again.
  const again = await noOrg((c) => createSignup(c, { email, businessName: "Dup Co Again", slug: `dup3-${tag}`, plan: "starter" }));
  assert.equal(again.signup.status, "pending");
});

test("merchant-signup: completeSignup refuses unverified signups, then provisions a real org + trial subscription + KYC case", { skip: !hasDb && skipReason }, async () => {
  const tag = uniq();
  const email = `complete-${tag}@example.test`;
  const created = await noOrg((c) => createSignup(c, { email, businessName: "Complete Co", slug: `complete-${tag}`, plan: "starter" }));
  await assert.rejects(
    noOrg((c) => completeSignup(c, { signupId: created.signup.id })),
    (err) => err.code === "signup_not_verified",
  );
  await noOrg((c) => verifySignup(c, { token: created.verificationToken }));
  const done = await noOrg((c) => completeSignup(c, { signupId: created.signup.id }));
  // The SaaS seam is LIVE: saas-billing.mjs landed with the exact
  // contracted signatures, so completion creates the trial
  // subscription and the KYC case for real.
  assert.equal(done.saasPending, false);
  assert.ok(done.subscriptionId);
  assert.ok(done.kycCaseId);
  assert.equal(done.signup.status, "active");
  assert.equal(done.signup.kyc_case_id, done.kycCaseId);
  assert.ok(done.orgId);
  assert.ok(done.storeId);
  assert.ok(done.tenantId);
  // A real org + store + theme assignment + owner member exist.
  const byOrg = await noOrg((c) => getSignupByOrg(c, done.orgId));
  assert.equal(byOrg.id, created.signup.id);
  assert.equal(byOrg.org_id, done.orgId);
  await asOrg(ctx.app, done.orgId, async (c) => {
    const { rows: [org] } = await c.query("SELECT * FROM organizations WHERE id = $1", [done.orgId]);
    assert.equal(org.slug, `complete-${tag}`);
    const { rows: [member] } = await c.query("SELECT * FROM organization_members WHERE org_id = $1", [done.orgId]);
    assert.equal(member.role, "owner");
    assert.equal(member.user_id, email, "the owner member's user_id IS the email, so passwordless login can resolve it");
    const { rows: [theme] } = await c.query("SELECT * FROM store_theme_assignments WHERE store_id = $1", [done.storeId]);
    assert.ok(theme, "provisionTenant applied a theme");
    const { rows: [sub] } = await c.query("SELECT * FROM saas_subscriptions WHERE id = $1", [done.subscriptionId]);
    assert.equal(sub.status, "trialing");
    assert.equal(sub.plan, "starter");
    assert.equal(Number(sub.price_minor), 0, "the 14-day trial is free — the price is set at activation (P2_TENANT_PLANS carries no price)");
    assert.ok(sub.trial_ends_at, "14-day trial end is set");
    const trialDays = (new Date(sub.trial_ends_at).getTime() - Date.now()) / (24 * 60 * 60 * 1000);
    assert.ok(trialDays > 13 && trialDays <= 14, `trial is ~14 days, got ${trialDays}`);
    const { rows: [kyc] } = await c.query("SELECT * FROM saas_kyc_cases WHERE id = $1", [done.kycCaseId]);
    assert.equal(kyc.status, "pending");
    assert.equal(kyc.business_name, "Complete Co");
    assert.equal(kyc.country, "US");
    // The deferred verification notice is queued at completion.
    const { rows: [notice] } = await c.query(
      "SELECT * FROM notifications WHERE org_id = $1 AND idempotency_key = $2",
      [done.orgId, `signup-verified:${created.signup.id}`],
    );
    assert.equal(notice.status, "queued");
    assert.equal(notice.template, "merchant_signup_verified");
  });
  // Idempotent re-call: no second org is provisioned.
  const again = await noOrg((c) => completeSignup(c, { signupId: created.signup.id }));
  assert.equal(again.orgId, done.orgId);
});

test("merchant-signup: wizard progress is derived from live rows", { skip: !hasDb && skipReason }, async () => {
  const tag = uniq();
  const { email, verified } = await signupLoop(tag);
  const done = await noOrg((c) => completeSignup(c, { signupId: verified.id }));
  const orgId = done.orgId;
  const progress = await noOrg((c) => getWizardProgress(c, orgId));
  assert.deepEqual(progress.steps, [
    { key: "business", done: true },
    { key: "store", done: true },
    { key: "theme", done: true },
    { key: "products", done: false },
    { key: "launch", done: false },
  ]);
  assert.equal(progress.currentStep, "products");
  await asOrg(ctx.app, orgId, async (c) => {
    const { rows: [store] } = await c.query("SELECT id FROM stores WHERE org_id = $1", [orgId]);
    const { rows: [brand] } = await c.query("SELECT id FROM brands WHERE org_id = $1", [orgId]);
    await c.query("INSERT INTO products (store_id, brand_id, slug, name, status) VALUES ($1, $2, $3, 'Wizard Widget', 'draft') RETURNING id", [store.id, brand.id, `wizard-${tag}`]);
  });
  const after = await noOrg((c) => getWizardProgress(c, orgId));
  assert.equal(after.steps.find((s) => s.key === "products").done, true);
  assert.equal(after.currentStep, "launch");
  // The launch checklist reuses runStoreQa and records a run.
  const checklist = await asOrg(ctx.app, orgId, (c) => getWizardLaunchChecklist(c, orgId, progress.storeId));
  assert.equal(typeof checklist.pass, "boolean");
  assert.equal(checklist.checks.length, 8);
});

test("merchant-signup: expireStaleSignups expires pending signups older than 24h", { skip: !hasDb && skipReason }, async () => {
  const tag = uniq();
  const { rows: preexisting } = await ctx.app.query(
    "SELECT id, email FROM merchant_signups WHERE status = 'pending' AND created_at < now() - interval '24 hours'",
  );
  assert.deepEqual(preexisting, [], "no stale pending signup may exist before this test");
  const fresh = await noOrg((c) => createSignup(c, { email: `fresh-${tag}@example.test`, businessName: "Fresh Co", slug: `fresh-${tag}`, plan: "starter" }));
  const stale = await noOrg((c) => createSignup(c, { email: `stale-${tag}@example.test`, businessName: "Stale Co", slug: `stale-${tag}`, plan: "starter" }));
  await ctx.app.query("UPDATE merchant_signups SET created_at = now() - interval '25 hours' WHERE id = $1", [stale.signup.id]);
  const result = await noOrg((c) => expireStaleSignups(c));
  assert.equal(result.expired, 1);
  assert.deepEqual(result.ids, [stale.signup.id]);
  const { rows: [kept] } = await ctx.app.query("SELECT status FROM merchant_signups WHERE id = $1", [fresh.signup.id]);
  assert.equal(kept.status, "pending");
});

test("merchant-signup: passwordless login mints an owner session through resolve_owner_session and refuses passwords", { skip: !hasDb && skipReason }, async () => {
  const tag = uniq();
  const { email, verified } = await signupLoop(tag);
  await noOrg((c) => completeSignup(c, { signupId: verified.id }));
  const { rows: [row] } = await ctx.app.query("SELECT org_id FROM merchant_signups WHERE email = $1", [email]);
  const orgId = row.org_id;
  const requested = await noOrg((c) => requestLoginToken(c, { email }));
  assert.equal(requested.orgId, orgId);
  assert.match(requested.loginToken, /^[0-9a-f]{32}$/);
  assert.equal(requested.verification, "queued");
  const { rows: [session] } = await ctx.owner.query("SELECT * FROM owner_sessions WHERE id = $1", [requested.sessionId]);
  assert.equal(session.session_token_hash, tokenHash(requested.loginToken));
  assert.ok(!JSON.stringify(session).includes(requested.loginToken), "the raw token must never be in the row");
  // The login notice really is QUEUED under the org — read it
  // under the org context (notifications is FORCE RLS, so even
  // the owner pool sees nothing without app.org_id set).
  const { rows: [notice] } = await asOrg(ctx.app, orgId, (c) =>
    c.query("SELECT * FROM notifications WHERE org_id = $1 AND idempotency_key = $2", [orgId, `merchant-login:${requested.sessionId}`]),
  );
  assert.equal(notice.status, "queued");
  assert.equal(notice.template, "merchant_login_token");
  const loginVerified = await noOrg((c) => verifyLoginToken(c, { token: requested.loginToken }));
  assert.equal(loginVerified.orgId, orgId);
  assert.equal(loginVerified.sessionId, requested.sessionId);
  // Unknown token, expired session, unknown email, password field.
  await assert.rejects(
    noOrg((c) => verifyLoginToken(c, { token: "1".repeat(32) })),
    (err) => err.code === "login_token_unknown",
  );
  await ctx.owner.query("UPDATE owner_sessions SET expires_at = now() - interval '1 minute' WHERE id = $1", [requested.sessionId]);
  await assert.rejects(
    noOrg((c) => verifyLoginToken(c, { token: requested.loginToken })),
    (err) => err.code === "login_token_unknown",
  );
  await assert.rejects(
    noOrg((c) => requestLoginToken(c, { email: "nobody@example.test" })),
    (err) => err.code === "login_email_unknown",
  );
  await assert.rejects(
    noOrg((c) => requestLoginToken(c, { email, password: "hunter2" })),
    (err) => err.code === "password_not_supported",
  );
  await assert.rejects(
    noOrg((c) => createSignup(c, { email: `pw-${tag}@example.test`, businessName: "Pw Co", slug: `pw-${tag}`, plan: "starter", password: "x" })),
    (err) => err.code === "password_not_supported",
  );
});

test("merchant-signup: unverified-signup launch gate refuses publishStore until the signup is verified", { skip: !hasDb && skipReason }, async () => {
  const tag = uniq();
  const { verified } = await signupLoop(tag);
  const done = await noOrg((c) => completeSignup(c, { signupId: verified.id }));
  const orgId = done.orgId;
  // Stage the store directly (seeding, not a machine walk) under
  // the org context — stores is FORCE RLS, so a context-less
  // UPDATE matches zero rows.
  await asOrg(ctx.app, orgId, (c) => c.query("UPDATE stores SET status = 'staged' WHERE id = $1", [done.storeId]));
  // A pending signup row for this org (seeded — the gate is
  // defense-in-depth for any pending row linked to the org).
  const { rows: [pending] } = await ctx.app.query(
    "INSERT INTO merchant_signups (org_id, email, business_name, slug, plan, status) VALUES ($1, $2, 'Gate Co', $3, 'starter', 'pending') RETURNING id",
    [orgId, `gate-${tag}@example.test`, `gate-${tag}`],
  );
  await assert.rejects(
    asOrg(ctx.app, orgId, (c) => publishStore(c, orgId, done.storeId, {})),
    (err) => err.code === "signup_unverified_store_limited",
  );
  await ctx.app.query("UPDATE merchant_signups SET status = 'verified' WHERE id = $1", [pending.id]);
  const published = await asOrg(ctx.app, orgId, (c) => publishStore(c, orgId, done.storeId, {}));
  assert.equal(published.store.status, "live");
});
