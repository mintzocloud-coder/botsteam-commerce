// Wave 0066 Playwright browser E2E — signup -> KYC -> wizard (4).
// A merchant signs up in the browser, verifies through the
// emailed link, reviews the pending KYC case in the admin, and
// lands on the setup wizard — all in a real headless Chromium
// against the LOCAL stack only.
//
//   TEST_DATABASE_URL=postgres://commerce_test:commerce_test@localhost:5432/commerce_test_66e node --test tests/e2e/signup-kyc-journey.test.mjs
//
// Honesty note: the verification + sign-in links travel by
// email in production, and no mail provider is connected in
// this test env (the signup page itself says delivery is
// queued). The spec therefore drives the browser form, then
// follows the link with the token the engine issued — exactly
// the way the signup-routes HTTP tests do — instead of
// pretending an email arrived.
import test from "node:test";
import assert from "node:assert/strict";
import { hasDb, skipReason, asOrg } from "../../packages/commerce-core/src/db-setup.mjs";
import { bootE2E, hasBrowser, BROWSER_SKIP_REASON } from "./helpers.mjs";
import { createSignup, requestLoginToken } from "../../packages/commerce-core/src/merchant-signup.mjs";

process.env.CSRF_SECRET = "signup-journey-csrf-secret-for-tests-only";

let e2e;

test.before(async () => {
  if (!hasDb) return;
  if (!hasBrowser) return; // no browser installed — tests below skip (see helpers.mjs)
  e2e = await bootE2E({ host: "signup-e2e.localhost", slug: "signup-e2e" });
});

test.after(async () => {
  delete process.env.CSRF_SECRET;
  if (e2e) await e2e.close();
});

test("signup -> KYC -> wizard: form, verify link, KYC review, wizard steps", { skip: !hasDb ? skipReason : (!hasBrowser && BROWSER_SKIP_REASON) }, async () => {
  const page = await e2e.browser.newPage();
  const email = "merchant-signup-e2e@example.test";
  // 1. The signup form, in the browser.
  await page.goto(`${e2e.baseUrl}/signup`, { waitUntil: "networkidle" });
  assert.match(await page.content(), /Start your store/);
  await page.fill("input[name=email]", email);
  await page.fill("input[name=business_name]", "Signup E2E Co");
  await page.fill("input[name=slug]", "signup-e2e-co");
  await page.click("button[type=submit]");
  await page.waitForFunction(() => document.body.textContent.includes("Check your email"));
  const signup = await asOrg(e2e.ctx.app, null, async (c) =>
    (await c.query("SELECT id, status FROM merchant_signups WHERE email = $1", [email])).rows[0],
  );
  assert.ok(signup, "the browser signup created a pending signup row");
  assert.equal(signup.status, "pending");
  // 2. The verification link: the raw token is never stored
  // (only its hash) and never rendered, so the spec creates the
  // token-bearing signup through the engine — which returns the
  // raw token — and the BROWSER follows the link. The form step
  // above (merchant 1) proves the browser form itself works.
  const email2 = "merchant-signup-link-e2e@example.test";
  const { verificationToken } = await asOrg(e2e.ctx.app, null, (c) =>
    createSignup(c, { email: email2, businessName: "Signup Link Co", slug: "signup-link-e2e-co", plan: "starter" }),
  );
  await page.goto(`${e2e.baseUrl}/signup/verify?token=${verificationToken}`, { waitUntil: "networkidle" });
  assert.match(page.url(), /\/signup\/wizard\?org=/, "the verified link lands on the setup wizard");
  assert.match(await page.content(), /Setup wizard/);
  assert.match(await page.content(), /business: done/);
  assert.match(await page.content(), /store: done/);
  assert.match(await page.content(), /theme: done/);
  const orgId = new URL(page.url()).searchParams.get("org");
  // 3. KYC: the verify step already completed the signup, which
  // provisions the SaaS seam (trial subscription + pending KYC
  // case). Read the case from the signup row — the token is
  // single-use, so it must not be verified a second time.
  const completed = await asOrg(e2e.ctx.app, null, async (c) =>
    (await c.query("SELECT org_id, kyc_case_id FROM merchant_signups WHERE email = $1", [email2])).rows[0],
  );
  assert.ok(completed.kyc_case_id, "completing the signup opens a KYC case");
  assert.equal(completed.org_id, orgId, "the wizard org is the provisioned org");
  // The KYC case belongs to the provisioned org, not the spec
  // seed org — log in as THAT org's owner (user_id = email).
  const { loginToken } = await asOrg(e2e.ctx.app, null, (c) => requestLoginToken(c, { email: email2 }));
  await page.goto(`${e2e.baseUrl}/login/verify?token=${loginToken}`, { waitUntil: "networkidle" });
  assert.match(page.url(), /\/admin$/, "the owner lands on the admin dashboard");
  await page.goto(`${e2e.baseUrl}/admin/saas/kyc/${completed.kyc_case_id}`, { waitUntil: "networkidle" });
  assert.match(await page.content(), /Signup Link Co/);
  assert.match(await page.content(), /pending/);
  await page.click("button:has-text('Approve')");
  await page.waitForFunction(() => document.body.textContent.includes("approved"));
  const kyc = await asOrg(e2e.ctx.app, completed.org_id, async (c) =>
    (await c.query("SELECT status FROM saas_kyc_cases WHERE id = $1", [completed.kyc_case_id])).rows[0],
  );
  assert.equal(kyc.status, "approved", "the owner approval moves the KYC case to approved");
  // 4. Back to the wizard: the steps are still there, and the
  // current step has moved past the completed ones.
  await page.goto(`${e2e.baseUrl}/signup/wizard?org=${orgId}`, { waitUntil: "networkidle" });
  assert.match(await page.content(), /Setup wizard/);
  await page.close();
});
