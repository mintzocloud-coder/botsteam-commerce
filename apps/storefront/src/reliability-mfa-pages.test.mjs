// Real-Postgres tests for the Wave 0066 MFA admin pages
// (reliability-mfa-pages.mjs).
//
//   TEST_DATABASE_URL=postgres://commerce_test:commerce_test@localhost:5432/commerce_test_66d node --test apps/storefront/src/reliability-mfa-pages.test.mjs
//
// Test files run serially because every file resets the same
// disposable database. DO NOT run concurrently with other
// DB-backed suites: setupTestDb drops every table.
//
// NOTE on scope: the admin dispatch (handleAdmin in admin.mjs)
// is wired by the integrator — this file does not edit it. So
// these tests drive the exported page + route functions directly
// with a real org-scoped client, exactly as handleAdmin would
// after its session + CSRF checks. The no-session case is covered
// at the route layer (memberId null -> 403, write never runs);
// the CSRF gate itself lives in handleAdmin and is already
// covered by the BI pages tests for the routes wired through it.
import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID, randomBytes } from "node:crypto";
import { setupTestDb, teardownTestDb, asOrg, hasDb, skipReason } from "../../../packages/commerce-core/src/db-setup.mjs";
import {
  mfaPage,
  mfaEnrollRoute,
  mfaConfirmRoute,
  mfaDisableRoute,
  mfaRequiredRoute,
  mfaVerifyRoute,
} from "./reliability-mfa-pages.mjs";
import { totpCode, base32Decode, getMfaEnrollment } from "../../../packages/commerce-core/src/reliability-mfa.mjs";

let ctx;
let orgId;
let ownerId;
let memberId;
let savedMfaKey;
const MFA_KEY = randomBytes(32).toString("hex");
const url = (path) => new URL(`http://reliability-mfa-pages.example.test${path}`);

test.before(async () => {
  if (!hasDb) return;
  savedMfaKey = process.env.MFA_TOTP_KEY;
  process.env.MFA_TOTP_KEY = MFA_KEY;
  ctx = await setupTestDb();
  orgId = randomUUID();
  await asOrg(ctx.app, orgId, async (c) => {
    await c.query("INSERT INTO organizations (id, slug, name) VALUES ($1, $2, $3)", [orgId, "reliability-mfa-pages-org", "Reliability MFA Pages Org"]);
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
  });
});

test.after(async () => {
  if (savedMfaKey === undefined) delete process.env.MFA_TOTP_KEY;
  else process.env.MFA_TOTP_KEY = savedMfaKey;
  if (ctx) await teardownTestDb(ctx);
});

const asOrgClient = (fn) => asOrg(ctx.app, orgId, fn);

function secretFrom(html) {
  const m = /Secret: <code>([^<]+)<\/code>/.exec(html);
  return m ? m[1] : null;
}

test("mfa page renders for the owner, denies a plain member, renders with no memberId", { skip: !hasDb && skipReason }, async () => {
  const page = await asOrgClient((c) => mfaPage(c, orgId, url("/admin/reliability/mfa"), { memberId: ownerId }));
  assert.equal(page.status, 200);
  assert.match(page.html, /Two-Step Verification \(MFA\)/);
  assert.match(page.html, /Start enrollment/);
  const denied = await asOrgClient((c) => mfaPage(c, orgId, url("/admin/reliability/mfa"), { memberId }));
  assert.equal(denied.status, 403);
  const anon = await asOrgClient((c) => mfaPage(c, orgId, url("/admin/reliability/mfa")));
  assert.equal(anon.status, 200, "the BI GET pattern: no memberId renders too");
});

test("mfa enroll route shows the secret once; confirm with the right code shows backup codes once", { skip: !hasDb && skipReason }, async () => {
  const enrolled = await asOrgClient((c) => mfaEnrollRoute(c, orgId, {
    form: new URLSearchParams({ required: "0" }),
    memberId: ownerId, traceId: null,
  }));
  assert.equal(enrolled.status, 200, "enroll renders the page with the one-time secret, it does not redirect");
  assert.match(enrolled.html, /shown once/);
  const secret = secretFrom(enrolled.html);
  assert.ok(secret, "the secret is displayed once");
  assert.match(enrolled.html, /Confirm enrollment/);
  // A wrong code re-renders with the error and stays pending.
  const wrong = await asOrgClient((c) => mfaConfirmRoute(c, orgId, {
    form: new URLSearchParams({ code: "000000" }),
    memberId: ownerId, traceId: null,
  }));
  assert.equal(wrong.status, 200);
  assert.match(wrong.html, /does not match/);
  const stillPending = await asOrgClient((c) => getMfaEnrollment(c, orgId, ownerId));
  assert.equal(stillPending.status, "pending");
  // The right code activates and shows the backup codes once.
  const confirmed = await asOrgClient((c) => mfaConfirmRoute(c, orgId, {
    form: new URLSearchParams({ code: totpCode(base32Decode(secret)) }),
    memberId: ownerId, traceId: null,
  }));
  assert.equal(confirmed.status, 200);
  assert.match(confirmed.html, /Your backup codes — shown once/);
  assert.match(confirmed.html, /[A-Z0-9]{4}-[A-Z0-9]{4}/);
  const active = await asOrgClient((c) => getMfaEnrollment(c, orgId, ownerId));
  assert.equal(active.status, "active");
  assert.equal(active.backupCodesRemaining, 8);
  // Re-enrolling while active is refused on the page, not a crash.
  const again = await asOrgClient((c) => mfaEnrollRoute(c, orgId, {
    form: new URLSearchParams({ required: "0" }),
    memberId: ownerId, traceId: null,
  }));
  assert.equal(again.status, 200);
  assert.match(again.html, /already active/);
});

test("mfa verify route checks a code; required route opts in; disable route disables; null/member denied", { skip: !hasDb && skipReason }, async () => {
  const deniedMember = await asOrgClient((c) => mfaVerifyRoute(c, orgId, {
    form: new URLSearchParams({ code: "000000" }),
    memberId, traceId: null,
  }));
  assert.equal(deniedMember.status, 403);
  const deniedNull = await asOrgClient((c) => mfaDisableRoute(c, orgId, { memberId: null, traceId: null }));
  assert.equal(deniedNull.status, 403);
  const stillActive = await asOrgClient((c) => getMfaEnrollment(c, orgId, ownerId));
  assert.equal(stillActive.status, "active", "denied attempts changed nothing");
  const wrong = await asOrgClient((c) => mfaVerifyRoute(c, orgId, {
    form: new URLSearchParams({ code: "000000" }),
    memberId: ownerId, traceId: null,
  }));
  assert.equal(wrong.status, 200);
  assert.match(wrong.html, /does not match/);
  const required = await asOrgClient((c) => mfaRequiredRoute(c, orgId, {
    form: new URLSearchParams({ required: "1" }),
    memberId: ownerId, traceId: null,
  }));
  assert.equal(required.status, 303);
  assert.equal(required.redirect, "/admin/reliability/mfa");
  const optedIn = await asOrgClient((c) => getMfaEnrollment(c, orgId, ownerId));
  assert.equal(optedIn.required, true);
  const disabled = await asOrgClient((c) => mfaDisableRoute(c, orgId, { memberId: ownerId, traceId: null }));
  assert.equal(disabled.status, 303);
  const after = await asOrgClient((c) => getMfaEnrollment(c, orgId, ownerId));
  assert.equal(after.status, "disabled");
});

test("mfa enroll route fails closed with an honest page when MFA_TOTP_KEY is missing", { skip: !hasDb && skipReason }, async () => {
  delete process.env.MFA_TOTP_KEY;
  try {
    const page = await asOrgClient((c) => mfaEnrollRoute(c, orgId, {
      form: new URLSearchParams({ required: "0" }),
      memberId: ownerId, traceId: null,
    }));
    assert.equal(page.status, 200);
    assert.match(page.html, /not configured/);
  } finally {
    process.env.MFA_TOTP_KEY = MFA_KEY;
  }
});
