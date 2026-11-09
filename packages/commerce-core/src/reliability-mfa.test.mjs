// Real-Postgres tests for the Wave 0066 TOTP MFA engine
// (reliability-mfa.mjs) + the passwordless-login MFA step in
// signup-routes.mjs.
//
//   TEST_DATABASE_URL=postgres://commerce_test:commerce_test@localhost:5432/commerce_test_66d node --test packages/commerce-core/src/reliability-mfa.test.mjs
//
// Test files run serially because every file resets the same
// disposable database. DO NOT run concurrently with other
// DB-backed suites: setupTestDb drops every table.
import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID, randomBytes } from "node:crypto";
import { setupTestDb, teardownTestDb, asOrg, hasDb, skipReason } from "./db-setup.mjs";
import {
  beginMfaEnroll,
  confirmMfaEnroll,
  verifyMfaCode,
  verifyBackupCode,
  disableMfa,
  setMfaRequired,
  listMfaEnrollments,
  isMfaRequired,
  totpCode,
  base32Decode,
  base32Encode,
} from "./reliability-mfa.mjs";
import { requestLoginToken } from "./merchant-signup.mjs";
import { handlePublicAuth } from "../../../apps/storefront/src/signup-routes.mjs";

let ctx;
let orgId;
let ownerId;
let memberId;
let loginEmail;
let loginMemberId;
let savedMfaKey;
let savedCsrfSecret;
const MFA_KEY = randomBytes(32).toString("hex");

const codeFor = (secret) => totpCode(base32Decode(secret));

test.before(async () => {
  if (!hasDb) return;
  savedMfaKey = process.env.MFA_TOTP_KEY;
  process.env.MFA_TOTP_KEY = MFA_KEY;
  savedCsrfSecret = process.env.CSRF_SECRET;
  process.env.CSRF_SECRET = "wave0066-mfa-test-secret";
  ctx = await setupTestDb();
  orgId = randomUUID();
  loginEmail = `mfa-login-${randomUUID().slice(0, 8)}@example.test`;
  await asOrg(ctx.app, orgId, async (c) => {
    await c.query("INSERT INTO organizations (id, slug, name) VALUES ($1, $2, $3)", [orgId, "reliability-mfa-org", "Reliability MFA Org"]);
    const { rows: [owner] } = await c.query(
      "INSERT INTO organization_members (org_id, user_id, role) VALUES ($1, $2, 'owner') RETURNING id",
      [orgId, randomUUID()],
    );
    ownerId = owner.id;
    const { rows: [member] } = await c.query(
      "INSERT INTO organization_members (org_id, user_id, role) VALUES ($1, $2, 'member') RETURNING id",
      [orgId, randomUUID()],
    );
    memberId = member.id;
    const { rows: [loginMember] } = await c.query(
      "INSERT INTO organization_members (org_id, user_id, role) VALUES ($1, $2, 'owner') RETURNING id",
      [orgId, loginEmail],
    );
    loginMemberId = loginMember.id;
    // The passwordless login resolves the org through the signup row.
    await c.query(
      "INSERT INTO merchant_signups (email, business_name, slug, plan, status, org_id) VALUES ($1, $2, $3, 'starter', 'active', $4)",
      [loginEmail, "MFA Login Co", `mfa-login-${randomUUID().slice(0, 8)}`, orgId],
    );
  });
});

test.after(async () => {
  if (savedMfaKey === undefined) delete process.env.MFA_TOTP_KEY;
  else process.env.MFA_TOTP_KEY = savedMfaKey;
  if (savedCsrfSecret === undefined) delete process.env.CSRF_SECRET;
  else process.env.CSRF_SECRET = savedCsrfSecret;
  if (ctx) await teardownTestDb(ctx);
});

const asOrgClient = (fn) => asOrg(ctx.app, orgId, fn);
const codeIs = (code) => (err) => err.code === code;

test("reliability drift: state total 841 with the 0067 breakdown (63 rows)", { skip: !hasDb && skipReason }, async () => {
  const { rows: total } = await ctx.owner.query("SELECT COUNT(*)::int AS n FROM state_transitions");
  assert.equal(total[0].n, 841, "628 + 44 (0066: 4 slo_breaches + 4 drills + 4 cdn_invalidations + 5 mfa + 3 rate_blocks + 5 dsar + 7 consent + 3 retention_runs + 5 a11y + 4 dlq) + 63 (0067: 4 b2b2c_channels + 5 b2b2c_orders + 6 preorder_reservations + 4 digital_deliveries + 4 curated_boxes + 5 live_events + 6 distributor_accounts + 3 b2b_proforma_invoices + 6 b2b_contracts + 6 b2b_collections + 8 b2b_edi_documents + 6 substitute_proposals) + 17 (0068 voice: 13 voice_sessions + 4 voice_suggestions) + 3 (0069 llm brain: 3 brain_cycles) + 3 (0071 owner_conversations) + 13 (0072 whatsapp) + 35 (0073 supplier fallbacks) + 19 (0074: 1 fulfillments + 5 shipment_carriers + 13 shipment_ndr_cases)  + 16 (0075: 5 telegram_bots + 3 telegram_chats + 5 telegram_monitored_channels + 3 telegram_listings) = 841");
  const { rows } = await ctx.owner.query(
    "SELECT entity, COUNT(*)::int AS n FROM state_transitions WHERE entity LIKE 'reliability_%' GROUP BY entity ORDER BY entity",
  );
  const byEntity = Object.fromEntries(rows.map((r) => [r.entity, r.n]));
  assert.deepEqual(byEntity, {
    reliability_a11y_findings: 5,
    reliability_cdn_invalidations: 4,
    reliability_dlq_messages: 4,
    reliability_drills: 4,
    reliability_dsar_requests: 5,
    reliability_consent_records: 7,
    reliability_mfa_enrollments: 5,
    reliability_rate_limit_blocks: 3,
    reliability_retention_runs: 3,
    reliability_slo_breaches: 4,
  });
});

test("mfa: enroll without MFA_TOTP_KEY fails closed", { skip: !hasDb && skipReason }, async () => {
  delete process.env.MFA_TOTP_KEY;
  try {
    await assert.rejects(
      asOrgClient((c) => beginMfaEnroll(c, orgId, memberId)),
      codeIs("mfa_key_not_configured"),
    );
  } finally {
    process.env.MFA_TOTP_KEY = MFA_KEY;
  }
  const rows = await asOrgClient((c) =>
    c.query("SELECT COUNT(*)::int AS n FROM reliability_mfa_enrollments WHERE member_id = $1", [memberId]),
  );
  assert.equal(rows.rows[0].n, 0, "no enrollment row was created by the failed enroll");
});

test("mfa: enroll -> confirm -> verify; the plaintext secret is never stored", { skip: !hasDb && skipReason }, async () => {
  const { enrollment, secret, otpauthUri } = await asOrgClient((c) => beginMfaEnroll(c, orgId, ownerId));
  assert.equal(enrollment.status, "pending");
  assert.match(otpauthUri, /^otpauth:\/\/totp\//);
  assert.ok(otpauthUri.includes(`secret=${secret}`));
  assert.equal(base32Encode(base32Decode(secret)).length, secret.length, "the secret round-trips through base32");
  const stored = await asOrgClient((c) =>
    c.query("SELECT secret_ciphertext FROM reliability_mfa_enrollments WHERE member_id = $1", [ownerId]),
  );
  assert.ok(!stored.rows[0].secret_ciphertext.includes(secret), "the ciphertext does not contain the plaintext secret");
  // Wrong code at confirm is rejected and the enrollment stays pending.
  await assert.rejects(
    asOrgClient((c) => confirmMfaEnroll(c, orgId, ownerId, { code: "000000" })),
    codeIs("mfa_code_invalid"),
  );
  const { enrollment: active, backupCodes } = await asOrgClient((c) =>
    confirmMfaEnroll(c, orgId, ownerId, { code: codeFor(secret) }),
  );
  assert.equal(active.status, "active");
  assert.equal(backupCodes.length, 8);
  assert.ok(backupCodes.every((b) => /^[A-Z0-9]{4}-[A-Z0-9]{4}$/.test(b)), "backup codes are XXXX-XXXX");
  const hashes = await asOrgClient((c) =>
    c.query("SELECT backup_codes_hash FROM reliability_mfa_enrollments WHERE member_id = $1", [ownerId]),
  );
  assert.equal(hashes.rows[0].backup_codes_hash.length, 8);
  assert.ok(!JSON.stringify(hashes.rows[0].backup_codes_hash).includes(backupCodes[0]), "only hashes are stored, never the codes");
  // Wrong code at verify is rejected; the right code verifies.
  await assert.rejects(
    asOrgClient((c) => verifyMfaCode(c, orgId, ownerId, { code: "000000" })),
    codeIs("mfa_code_invalid"),
  );
  const verified = await asOrgClient((c) => verifyMfaCode(c, orgId, ownerId, { code: codeFor(secret) }));
  assert.equal(verified.verified, true);
  assert.ok(verified.enrollment.lastVerifiedAt, "last_verified_at is updated");
});

test("mfa: a backup code logs in once and is then consumed", { skip: !hasDb && skipReason }, async () => {
  const { backupCodes } = await asOrgClient((c) => {
    // Re-derive the codes: confirm already ran in the previous
    // test, so begin a fresh enrollment for the plain member.
    return (async () => {
      const begun = await beginMfaEnroll(c, orgId, memberId);
      return confirmMfaEnroll(c, orgId, memberId, { code: codeFor(begun.secret) });
    })();
  });
  const first = await asOrgClient((c) => verifyBackupCode(c, orgId, memberId, { code: backupCodes[0] }));
  assert.equal(first.verified, true);
  assert.equal(first.backupCode, true);
  assert.equal(first.enrollment.backupCodesRemaining, 7, "the used code is gone from the stored hashes");
  await assert.rejects(
    asOrgClient((c) => verifyBackupCode(c, orgId, memberId, { code: backupCodes[0] })),
    codeIs("mfa_code_invalid"),
    "the same backup code cannot be used twice",
  );
  await assert.rejects(
    asOrgClient((c) => verifyBackupCode(c, orgId, memberId, { code: "AAAA-AAAA" })),
    codeIs("mfa_code_invalid"),
  );
});

test("mfa: not required when required=false; required gates sign-in once opted in", { skip: !hasDb && skipReason }, async () => {
  // The owner enrollment from the earlier test is active with
  // required=false by default.
  assert.equal(await asOrgClient((c) => isMfaRequired(c, orgId, ownerId)), false);
  assert.equal(await asOrgClient((c) => isMfaRequired(c, orgId, loginMemberId)), false);
  const listed = await asOrgClient((c) => listMfaEnrollments(c, orgId));
  assert.equal(listed.length, 2, "owner + plain member enrollments");
  assert.ok(listed.every((e) => e.status === "active"));
  // Opt the login member in: enroll + confirm + require.
  const begun = await asOrgClient((c) => beginMfaEnroll(c, orgId, loginMemberId, { required: true }));
  const confirmed = await asOrgClient((c) => confirmMfaEnroll(c, orgId, loginMemberId, { code: codeFor(begun.secret) }));
  assert.equal(confirmed.enrollment.required, true);
  assert.equal(await asOrgClient((c) => isMfaRequired(c, orgId, loginMemberId)), true);
  // Opting back out un-gates sign-in.
  await asOrgClient((c) => setMfaRequired(c, orgId, loginMemberId, false));
  assert.equal(await asOrgClient((c) => isMfaRequired(c, orgId, loginMemberId)), false);
  await asOrgClient((c) => setMfaRequired(c, orgId, loginMemberId, true));
  assert.equal(await asOrgClient((c) => isMfaRequired(c, orgId, loginMemberId)), true);
  // Disable un-gates too, and verify refuses on a disabled enrollment.
  const disabled = await asOrgClient((c) => disableMfa(c, orgId, loginMemberId));
  assert.equal(disabled.status, "disabled");
  assert.equal(await asOrgClient((c) => isMfaRequired(c, orgId, loginMemberId)), false);
  await assert.rejects(
    asOrgClient((c) => verifyMfaCode(c, orgId, loginMemberId, { code: codeFor(begun.secret) })),
    codeIs("mfa_not_active"),
  );
  // Re-enroll after disable works (the secret is replaced).
  const rebegun = await asOrgClient((c) => beginMfaEnroll(c, orgId, loginMemberId, { required: true }));
  assert.notEqual(rebegun.secret, begun.secret, "re-enrollment generates a fresh secret");
  const reconfirmed = await asOrgClient((c) => confirmMfaEnroll(c, orgId, loginMemberId, { code: codeFor(rebegun.secret) }));
  assert.equal(reconfirmed.enrollment.status, "active");
  assert.equal(await asOrgClient((c) => isMfaRequired(c, orgId, loginMemberId)), true);
  // Keep the fresh secret + one backup code for the login tests.
  loginSecret = rebegun.secret;
  loginBackupCode = reconfirmed.backupCodes[0];
});

let loginSecret;
let loginBackupCode;

function parseCookies(setCookie) {
  const out = {};
  for (const c of Array.isArray(setCookie) ? setCookie : setCookie ? [setCookie] : []) {
    const [pair] = c.split(";");
    const eq = pair.indexOf("=");
    if (eq > 0) out[pair.slice(0, eq)] = pair.slice(eq + 1);
  }
  return out;
}

async function publicAuth({ method, path, cookies = {}, form = null }) {
  return handlePublicAuth(
    ctx.app,
    { method },
    new URL(`http://mfa-login.example.test${path}`),
    cookies,
    async () => new URLSearchParams(form ?? {}),
  );
}

function csrfFrom(html) {
  const m = /name="csrf_token" value="([^"]+)"/.exec(html);
  return m ? m[1] : null;
}

test("mfa login: required MFA routes to the verify step; wrong code gets no session, right code (or backup code) mints it", { skip: !hasDb && skipReason }, async () => {
  assert.ok(loginSecret, "the opt-in test ran first and stored the secret");
  // Fresh login token for the MFA-required member.
  const { loginToken } = await asOrg(ctx.app, null, (c) => requestLoginToken(c, { email: loginEmail }));
  const gated = await publicAuth({ method: "GET", path: `/login/verify?token=${loginToken}` });
  assert.equal(gated.status, 200, "MFA-required login does NOT redirect to /admin yet");
  assert.match(gated.html, /Two-step verification/);
  assert.ok(!gated.html.includes(loginToken), "the MFA page never renders the login token");
  const gatedCookies = parseCookies(gated.setCookie);
  assert.ok(gatedCookies.mfa_pending, "the pending login token rides in an HttpOnly cookie");
  assert.equal(gatedCookies.owner_token, undefined, "no owner session is minted before the second factor");
  // Wrong code: rejected, still no session.
  const csrf = csrfFrom(gated.html);
  assert.ok(csrf);
  const wrong = await publicAuth({
    method: "POST",
    path: "/login/mfa-verify",
    cookies: { mfa_pending: loginToken },
    form: { csrf_token: csrf, code: "000000" },
  });
  assert.equal(wrong.status, 400);
  assert.match(wrong.html, /try again/);
  assert.equal(parseCookies(wrong.setCookie).owner_token, undefined);
  // Right TOTP code: session minted, pending cookie cleared.
  const good = await publicAuth({
    method: "POST",
    path: "/login/mfa-verify",
    cookies: { mfa_pending: loginToken },
    form: { csrf_token: csrf, code: codeFor(loginSecret) },
  });
  assert.equal(good.redirect, "/admin");
  const goodCookies = parseCookies(good.setCookie);
  assert.equal(goodCookies.owner_token, loginToken, "the verified login token IS the owner session token");
  assert.equal(goodCookies.mfa_pending, "", "the pending cookie is cleared");
  // Backup code works too, on a fresh login token.
  const { loginToken: token2 } = await asOrg(ctx.app, null, (c) => requestLoginToken(c, { email: loginEmail }));
  const gated2 = await publicAuth({ method: "GET", path: `/login/verify?token=${token2}` });
  assert.equal(gated2.status, 200);
  const csrf2 = csrfFrom(gated2.html);
  const viaBackup = await publicAuth({
    method: "POST",
    path: "/login/mfa-verify",
    cookies: { mfa_pending: token2 },
    form: { csrf_token: csrf2, code: loginBackupCode },
  });
  assert.equal(viaBackup.redirect, "/admin");
  assert.equal(parseCookies(viaBackup.setCookie).owner_token, token2);
  // The backup code is now consumed — it cannot mint a third session.
  const { loginToken: token3 } = await asOrg(ctx.app, null, (c) => requestLoginToken(c, { email: loginEmail }));
  const gated3 = await publicAuth({ method: "GET", path: `/login/verify?token=${token3}` });
  const csrf3 = csrfFrom(gated3.html);
  const reused = await publicAuth({
    method: "POST",
    path: "/login/mfa-verify",
    cookies: { mfa_pending: token3 },
    form: { csrf_token: csrf3, code: loginBackupCode },
  });
  assert.equal(reused.status, 400, "the consumed backup code is rejected");
  assert.equal(parseCookies(reused.setCookie).owner_token, undefined);
});

test("mfa login: opt-in-off member signs in with no MFA step", { skip: !hasDb && skipReason }, async () => {
  // The plain member has an active enrollment with required=false
  // — but login is owner-only, so use a fresh owner member with
  // no enrollment at all: the classic path must be unchanged.
  const email = `mfa-plain-${randomUUID().slice(0, 8)}@example.test`;
  await asOrg(ctx.app, orgId, async (c) => {
    await c.query("INSERT INTO organization_members (org_id, user_id, role) VALUES ($1, $2, 'owner')", [orgId, email]);
    await c.query(
      "INSERT INTO merchant_signups (email, business_name, slug, plan, status, org_id) VALUES ($1, $2, $3, 'starter', 'active', $4)",
      [email, "Plain Login Co", `plain-${randomUUID().slice(0, 8)}`, orgId],
    );
  });
  const { loginToken } = await asOrg(ctx.app, null, (c) => requestLoginToken(c, { email }));
  const direct = await publicAuth({ method: "GET", path: `/login/verify?token=${loginToken}` });
  assert.equal(direct.redirect, "/admin");
  assert.equal(parseCookies(direct.setCookie).owner_token, loginToken);
});
