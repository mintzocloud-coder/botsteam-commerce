// @botsteam-commerce/commerce-core — Merchant signup + KYC seam +
// passwordless merchant login (Wave 0064, Blueprint §44/§53).
//
// Pre-org context (read this first): a signup has NO org until
// completeSignup provisions one, and merchant_signups deliberately
// has NO org_isolation RLS policy (see migration 0064) — so the
// pre-provision functions below take orgId = null and query
// merchant_signups by email / verification-token hash, NEVER by
// org. Once the org exists, the org-scoped functions take the org
// as usual and the caller sets app.org_id (asOrg / withOrgTx).
//
// Two honest seams, both forced by the schema (not by choice):
//
// 1. The verification notice CANNOT be queued at createSignup
//    time: notifications.org_id is a NOT NULL foreign key and the
//    notifications table is FORCE RLS, so there is no org to queue
//    under before the org is provisioned. createSignup therefore
//    returns verification: "deferred" with the reason, and
//    completeSignup queues a "merchant_signup_verified" notice
//    under the new org (QUEUED only — no real provider is
//    connected, the 0060 sender never sends). The raw verification
//    token is returned to the CALLER (the route) once, never
//    logged, never stored — only its sha256 reaches the row.
// 2. The SaaS seam (createSaasSubscription / createKycCase) lives in
//    saas-billing.mjs, owned by the parallel SaaS builder. It
//    landed during this build with the exact contracted
//    signatures, and completeSignup is tested LIVE against it
//    (real trialing subscription + pending KYC case). This module
//    still does NOT statically import it: completeSignup
//    dynamically imports it, and when it is absent the signup
//    stays verified with saasPending: true so the call is
//    resumable — the org, store and owner member are already
//    real. The coordinator owns the integration check.
//
// Owner identity: organization_members has no email column —
// user_id is the identity string. completeSignup creates the
// owner member with user_id = the signup email (lowercased), so
// passwordless login can resolve email -> owner. Login resolves
// the org through the merchant_signups row (email -> org_id);
// orgs provisioned outside signup have no such row and cannot
// log in this way (login_email_unknown).
//
// Login tokens are short-lived owner sessions, minted through the
// SAME mechanism as the API (owner_sessions + resolve_owner_session,
// migration 0011): the token IS the session token, 15-minute
// expiry, sha256 only. verifyLoginToken resolves via
// resolve_owner_session, which enforces expiry — so an unknown
// token and an expired token are intentionally indistinguishable
// (login_token_unknown for both); no separate expiry signal
// exists without a new DB function, which is out of scope.
//
// NO password columns exist anywhere in this wave and no
// password input is accepted: any `password` field in any input
// is refused with password_not_supported.
//
// Conventions: functions take (client, orgId, ...) first (orgId
// null for the pre-provision steps), never BEGIN/COMMIT, errors
// are Error objects with a `.code` property. Money is integer
// minor units. P2_TENANT_PLANS carries no price, so the trial
// subscription passes priceMinor 0 — the trial is free and the
// price is set at activation.

import { randomBytes, createHash } from "node:crypto";
import { walkMachine } from "./ai-manager.mjs";
// Import order: multi-store before p2. There is a cycle
// p2 -> multi-store -> saas-billing -> p2; saas-billing used to
// read P2_TENANT_PLANS at its top level, which threw a TDZ error
// ("Cannot access 'P2_TENANT_PLANS' before initialization") for
// any entry point that reached p2 first. The SaaS builder has
// since fixed that (lazy plan read inside createSaasSubscription),
// so this order is now cheap insurance, not a live workaround.
import { runStoreQa } from "./multi-store.mjs";
import { provisionTenant } from "./p2.mjs";
import { queueNotification } from "./notifications.mjs";

export const SIGNUP_TOKEN_TTL_HOURS = 24;
export const LOGIN_TOKEN_TTL_MINUTES = 15;
export const SIGNUP_PLANS = ["starter", "growth", "scale"];

const EMAIL_RE = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;
const SLUG_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;

function signupError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

function sha256Hex(token) {
  return createHash("sha256").update(token).digest("hex");
}

function newToken() {
  return randomBytes(16).toString("hex");
}

function rejectPassword(input) {
  if (input && typeof input === "object" && input.password !== undefined) {
    throw signupError("password_not_supported", "passwords are not supported — merchant login is passwordless, by emailed token");
  }
}

function normalizeEmail(email) {
  if (typeof email !== "string" || !EMAIL_RE.test(email.trim())) {
    throw signupError("signup_bad_email", "a valid email address is required");
  }
  return email.trim().toLowerCase();
}

async function getSignupById(client, signupId) {
  const { rows: [row] } = await client.query("SELECT * FROM merchant_signups WHERE id = $1", [signupId]);
  return row ?? null;
}

async function getOrgContext(client) {
  return (await client.query("SELECT current_setting('app.org_id', true) AS v")).rows[0].v;
}

// --- Signup ---------------------------------------------------------------

export async function createSignup(client, input) {
  rejectPassword(input);
  const { email, businessName, slug, plan = "starter" } = input ?? {};
  const cleanEmail = normalizeEmail(email);
  if (typeof businessName !== "string" || businessName.trim().length < 1 || businessName.trim().length > 200) {
    throw signupError("signup_bad_business_name", "a business name of 1-200 characters is required");
  }
  if (typeof slug !== "string" || !SLUG_RE.test(slug)) {
    throw signupError("signup_bad_slug", "slug must be lowercase letters, digits and hyphens");
  }
  if (!SIGNUP_PLANS.includes(plan)) {
    throw signupError("signup_bad_plan", `plan must be one of ${SIGNUP_PLANS.join(", ")}`);
  }
  const { rows: [existing] } = await client.query("SELECT * FROM merchant_signups WHERE email = $1", [cleanEmail]);
  if (existing && ["pending", "verified", "active"].includes(existing.status)) {
    throw signupError("signup_email_taken", `a signup already exists for ${cleanEmail}`);
  }
  if (existing) {
    // Expired / rejected rows are terminal, but the UNIQUE(email)
    // index allows only one row per email: the dead row is removed
    // so a fresh signup can start. A live row is never removed.
    await client.query("DELETE FROM merchant_signups WHERE id = $1", [existing.id]);
  }
  const verificationToken = newToken();
  const { rows: [signup] } = await client.query(
    `INSERT INTO merchant_signups (email, business_name, slug, plan, status, verification_token_hash)
     VALUES ($1, $2, $3, $4, 'pending', $5) RETURNING *`,
    [cleanEmail, businessName.trim(), slug, plan, sha256Hex(verificationToken)],
  );
  // No org exists yet, so the verification notice cannot be queued
  // into the org-scoped outbox (see the header): it is deferred
  // and queued at completion, under the provisioned org. The
  // token itself is returned to the caller once, never stored.
  return {
    signup,
    verificationToken,
    verification: "deferred",
    verificationNote: "no org exists yet — notifications.org_id is a non-null FK, so the verification notice is queued at completion under the provisioned org",
  };
}

export async function verifySignup(client, input) {
  rejectPassword(input);
  const { token } = input ?? {};
  if (typeof token !== "string" || token.length === 0) {
    throw signupError("signup_token_unknown", "no such verification token");
  }
  const { rows: [row] } = await client.query(
    "SELECT * FROM merchant_signups WHERE verification_token_hash = $1",
    [sha256Hex(token)],
  );
  if (!row) throw signupError("signup_token_unknown", "no such verification token");
  if (row.status === "expired") throw signupError("signup_token_expired", "this verification token has expired");
  if (row.status !== "pending") {
    // Already verified / active: the single-use token was cleared
    // at verification, so reaching here means the row was found
    // some other way — report it as already done, not as unknown.
    return row;
  }
  const ageMs = Date.now() - new Date(row.created_at).getTime();
  if (ageMs > SIGNUP_TOKEN_TTL_HOURS * 60 * 60 * 1000) {
    // Refused, WITHOUT walking the row to expired here: this
    // function throws, and the caller's transaction rolls back on
    // a throw — the walk would be undone (the same reason
    // runLaunchFlow returns failures instead of throwing).
    // Marking stale signups expired is expireStaleSignups' job.
    throw signupError("signup_token_expired", "this verification token has expired (24h)");
  }
  await walkMachine(client, "merchant_signups", "merchant_signups", row.id, "verified");
  // Single-use: the token hash is cleared so the link cannot be
  // replayed; the row is found by id from here on.
  const { rows: [verified] } = await client.query(
    "UPDATE merchant_signups SET verification_token_hash = NULL, verified_at = now(), updated_at = now() WHERE id = $1 RETURNING *",
    [row.id],
  );
  return verified;
}

export async function completeSignup(client, input) {
  rejectPassword(input);
  const { signupId } = input ?? {};
  const signup = await getSignupById(client, signupId);
  if (!signup) throw signupError("signup_not_found", "no such signup");
  if (signup.status === "active" && signup.org_id) {
    // Idempotent re-call: the org already exists — report the
    // live linkage instead of provisioning a second org.
    const { rows: [subscription] } = await client.query(
      "SELECT * FROM saas_subscriptions WHERE org_id = $1 ORDER BY created_at DESC LIMIT 1",
      [signup.org_id],
    );
    const { rows: [kyc] } = await client.query(
      "SELECT * FROM saas_kyc_cases WHERE org_id = $1 ORDER BY created_at DESC LIMIT 1",
      [signup.org_id],
    );
    const { rows: [tenant] } = await client.query(
      "SELECT * FROM p2_tenants WHERE org_id = $1 ORDER BY created_at DESC LIMIT 1",
      [signup.org_id],
    );
    const { rows: [store] } = await client.query(
      "SELECT * FROM stores WHERE org_id = $1 ORDER BY created_at ASC LIMIT 1",
      [signup.org_id],
    );
    return {
      signup,
      orgId: signup.org_id,
      storeId: store?.id ?? null,
      tenantId: tenant?.id ?? null,
      subscriptionId: subscription?.id ?? null,
      kycCaseId: kyc?.id ?? signup.kyc_case_id ?? null,
      saasPending: !subscription || !kyc,
    };
  }
  if (signup.status !== "verified") {
    throw signupError("signup_not_verified", `only a verified signup can complete (status is ${signup.status})`);
  }
  // Provision the org (plan = the signup's plan). A retry after a
  // half-finished first attempt reuses the linked org instead of
  // provisioning a second one.
  let orgId = signup.org_id;
  let storeId = null;
  let tenantId = null;
  if (!orgId) {
    const provisioned = await provisionTenant(client, {
      slug: signup.slug,
      name: signup.business_name,
      plan: signup.plan,
    });
    orgId = provisioned.orgId;
    storeId = provisioned.storeId;
    tenantId = provisioned.tenant.id;
  } else {
    const { rows: [tenant] } = await client.query("SELECT * FROM p2_tenants WHERE org_id = $1 LIMIT 1", [orgId]);
    const { rows: [store] } = await client.query("SELECT * FROM stores WHERE org_id = $1 ORDER BY created_at ASC LIMIT 1", [orgId]);
    tenantId = tenant?.id ?? null;
    storeId = store?.id ?? null;
  }
  const previousOrg = await getOrgContext(client);
  try {
    await client.query("SELECT set_config('app.org_id', $1, true)", [orgId]);
    // The owner member: user_id IS the email, so passwordless
    // login can resolve email -> owner (see the header).
    await client.query(
      "INSERT INTO organization_members (org_id, user_id, role) VALUES ($1, $2, 'owner') ON CONFLICT (org_id, user_id) DO NOTHING",
      [orgId, signup.email],
    );
    await client.query("UPDATE merchant_signups SET org_id = $1, updated_at = now() WHERE id = $2", [orgId, signup.id]);
    // SaaS seam — dynamic import, owned by the SaaS builder.
    // Absent (or missing the two functions): stay verified and
    // report saasPending so the coordinator can retry at
    // integration; the org/store/owner above are already real.
    let saas = null;
    try {
      saas = await import("./saas-billing.mjs");
    } catch (err) {
      if (err.code !== "ERR_MODULE_NOT_FOUND") throw err;
    }
    const hasSeam = saas && typeof saas.createSaasSubscription === "function" && typeof saas.createKycCase === "function";
    if (!hasSeam) {
      const { rows: [current] } = await client.query("SELECT * FROM merchant_signups WHERE id = $1", [signup.id]);
      return { signup: current, orgId, storeId, tenantId, subscriptionId: null, kycCaseId: null, saasPending: true };
    }
    // P2_TENANT_PLANS carries no price: the 14-day trial is free
    // (priceMinor 0) and the price is set at activation.
    const subscription = await saas.createSaasSubscription(client, orgId, {
      tenantId,
      plan: signup.plan,
      trialDays: 14,
      priceMinor: 0,
      currency: "USD",
    });
    const kycCase = await saas.createKycCase(client, orgId, {
      tenantId,
      businessName: signup.business_name,
      country: "US",
      taxIdRef: null,
      documentRefs: [],
    });
    await client.query("UPDATE merchant_signups SET kyc_case_id = $1, updated_at = now() WHERE id = $2", [kycCase.id, signup.id]);
    await walkMachine(client, "merchant_signups", "merchant_signups", signup.id, "active");
    // The verification notice, deferred at create time, is queued
    // now that an org exists. QUEUED only — never sent.
    await queueNotification(client, orgId, {
      channel: "email",
      template: "merchant_signup_verified",
      recipient: signup.email,
      payload: { businessName: signup.business_name, storeId },
      idempotencyKey: `signup-verified:${signup.id}`,
    });
    const { rows: [active] } = await client.query("SELECT * FROM merchant_signups WHERE id = $1", [signup.id]);
    return {
      signup: active,
      orgId,
      storeId,
      tenantId,
      subscriptionId: subscription.id,
      kycCaseId: kycCase.id,
      saasPending: false,
      verificationNotice: "queued",
    };
  } finally {
    await client.query("SELECT set_config('app.org_id', $1, true)", [previousOrg || ""]);
  }
}

export async function expireStaleSignups(client) {
  // No scheduler job runs this in Wave 0064 — the admin or a
  // later scheduler job calls it explicitly.
  const { rows: stale } = await client.query(
    "SELECT id FROM merchant_signups WHERE status = 'pending' AND created_at < now() - interval '24 hours' ORDER BY created_at ASC",
  );
  const ids = [];
  for (const row of stale) {
    await walkMachine(client, "merchant_signups", "merchant_signups", row.id, "expired");
    ids.push(row.id);
  }
  return { expired: ids.length, ids };
}

export async function getSignupByOrg(client, orgId) {
  const { rows: [row] } = await client.query(
    "SELECT * FROM merchant_signups WHERE org_id = $1 ORDER BY created_at DESC LIMIT 1",
    [orgId],
  );
  return row ?? null;
}

// --- Onboarding wizard ----------------------------------------------------
// Progress is DERIVED from live rows — no new column: business
// (a signup exists for the org) -> store (the org is provisioned)
// -> theme (the store has a theme assignment) -> products (the
// store has > 0 products) -> launch (the store is published, i.e.
// status live/active). currentStep is the first unfinished step,
// or "done" when every step is done.

export const WIZARD_STEPS = ["business", "store", "theme", "products", "launch"];

export async function getWizardProgress(client, orgId) {
  // Stores / theme assignments / products are FORCE RLS, so the
  // org context is set here (save/restore, like provisionTenant)
  // — the caller may call this without an org context.
  const previousOrg = await getOrgContext(client);
  try {
    await client.query("SELECT set_config('app.org_id', $1, true)", [orgId]);
    return await wizardProgressUnderOrg(client, orgId);
  } finally {
    await client.query("SELECT set_config('app.org_id', $1, true)", [previousOrg || ""]);
  }
}

async function wizardProgressUnderOrg(client, orgId) {
  const signup = await getSignupByOrg(client, orgId);
  const { rows: [store] } = await client.query(
    "SELECT id, status FROM stores WHERE org_id = $1 ORDER BY created_at ASC LIMIT 1",
    [orgId],
  );
  let themeDone = false;
  let productsDone = false;
  let launchDone = false;
  if (store) {
    const { rows: [theme] } = await client.query(
      "SELECT id FROM store_theme_assignments WHERE store_id = $1 LIMIT 1",
      [store.id],
    );
    themeDone = !!theme;
    const { rows: [{ n }] } = await client.query(
      "SELECT COUNT(*)::int AS n FROM products WHERE store_id = $1",
      [store.id],
    );
    productsDone = n > 0;
    launchDone = store.status === "live" || store.status === "active";
  }
  const doneByKey = {
    business: !!signup,
    store: !!store,
    theme: themeDone,
    products: productsDone,
    launch: launchDone,
  };
  const steps = WIZARD_STEPS.map((key) => ({ key, done: doneByKey[key] }));
  const currentStep = steps.find((s) => !s.done)?.key ?? "done";
  return { orgId, storeId: store?.id ?? null, signupId: signup?.id ?? null, steps, currentStep };
}

// The launch checklist the wizard reuses is the store QA gate
// (runStoreQa): it RECORDS a QA run (and opens a 'store_qa'
// incident when a check fails), so it is a separate, explicit
// call — getWizardProgress above never runs it as a side effect.
export async function getWizardLaunchChecklist(client, orgId, storeId) {
  const qa = await runStoreQa(client, orgId, storeId);
  return { storeId, pass: qa.pass, checks: qa.checks };
}

// --- Passwordless merchant login ------------------------------------------

export async function requestLoginToken(client, input) {
  rejectPassword(input);
  const { email } = input ?? {};
  const cleanEmail = normalizeEmail(email);
  // The org is discovered through the signup row (email -> org).
  const { rows: [signup] } = await client.query(
    "SELECT * FROM merchant_signups WHERE email = $1 AND org_id IS NOT NULL ORDER BY created_at DESC LIMIT 1",
    [cleanEmail],
  );
  if (!signup) throw signupError("login_email_unknown", "no merchant account exists for this email");
  const orgId = signup.org_id;
  const previousOrg = await getOrgContext(client);
  try {
    await client.query("SELECT set_config('app.org_id', $1, true)", [orgId]);
    const { rows: [member] } = await client.query(
      "SELECT * FROM organization_members WHERE org_id = $1 AND user_id = $2",
      [orgId, cleanEmail],
    );
    if (!member) throw signupError("login_email_unknown", "no merchant account exists for this email");
    if (member.role !== "owner") throw signupError("login_not_owner", "only an org owner can sign in this way");
    const loginToken = newToken();
    const { rows: [session] } = await client.query(
      `INSERT INTO owner_sessions (org_id, member_id, session_token_hash, expires_at)
       VALUES ($1, $2, $3, now() + interval '15 minutes') RETURNING id, expires_at`,
      [orgId, member.id, sha256Hex(loginToken)],
    );
    // QUEUED only — never sent; no real provider is connected.
    await queueNotification(client, orgId, {
      channel: "email",
      template: "merchant_login_token",
      recipient: cleanEmail,
      payload: { expiresMinutes: LOGIN_TOKEN_TTL_MINUTES },
      idempotencyKey: `merchant-login:${session.id}`,
    });
    return {
      orgId,
      memberId: member.id,
      sessionId: session.id,
      loginToken,
      verification: "queued",
      expiresAt: session.expires_at,
    };
  } finally {
    await client.query("SELECT set_config('app.org_id', $1, true)", [previousOrg || ""]);
  }
}

export async function verifyLoginToken(client, input) {
  rejectPassword(input);
  const { token } = input ?? {};
  if (typeof token !== "string" || token.length === 0) {
    throw signupError("login_token_unknown", "no such login token");
  }
  // The existing resolver enforces expiry (expires_at > now), so
  // an unknown token and an expired one both resolve to nothing
  // — login_token_unknown covers both, deliberately.
  const { rows: [resolved] } = await client.query(
    "SELECT * FROM resolve_owner_session($1)",
    [sha256Hex(token)],
  );
  if (!resolved) throw signupError("login_token_unknown", "no such login token (or it has expired)");
  const orgId = resolved.org_id;
  const previousOrg = await getOrgContext(client);
  try {
    await client.query("SELECT set_config('app.org_id', $1, true)", [orgId]);
    const { rows: [session] } = await client.query(
      "SELECT id, expires_at FROM owner_sessions WHERE session_token_hash = $1 AND member_id = $2",
      [sha256Hex(token), resolved.member_id],
    );
    if (!session) throw signupError("login_token_unknown", "no such login token");
    await client.query("UPDATE owner_sessions SET last_seen_at = now() WHERE id = $1", [session.id]);
    return { orgId, memberId: resolved.member_id, sessionId: session.id, expiresAt: session.expires_at };
  } finally {
    await client.query("SELECT set_config('app.org_id', $1, true)", [previousOrg || ""]);
  }
}
