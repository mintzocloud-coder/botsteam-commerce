// Wave 0066 Playwright browser E2E — returns journey (3).
// Guest places an order, requests a return from the account
// order page, and the owner approves it from the admin returns
// queue — all in a real headless Chromium against the LOCAL
// stack only.
//
//   TEST_DATABASE_URL=postgres://commerce_test:commerce_test@localhost:5432/commerce_test_66e node --test tests/e2e/returns-journey.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { hasDb, skipReason, asOrg } from "../../packages/commerce-core/src/db-setup.mjs";
import { bootE2E, httpRequest, DETAILS, hasBrowser, BROWSER_SKIP_REASON } from "./helpers.mjs";
import { requestLoginToken } from "../../packages/commerce-core/src/merchant-signup.mjs";

process.env.CSRF_SECRET = "returns-journey-csrf-secret-for-tests-only";
process.env.PSP_TEST_WEBHOOK_SECRET = "returns-journey-webhook-secret";

let e2e;
let ownerEmail;

test.before(async () => {
  if (!hasDb) return;
  if (!hasBrowser) return; // no browser installed — tests below skip (see helpers.mjs)
  e2e = await bootE2E({ host: "returns-e2e.localhost", slug: "returns-e2e" });
  ownerEmail = "owner-returns-e2e@example.test";
  await asOrg(e2e.ctx.app, e2e.orgId, async (c) => {
    await c.query(
      "INSERT INTO merchant_signups (email, business_name, slug, plan, status, org_id) VALUES ($1, $2, $3, 'starter', 'verified', $4)",
      [ownerEmail, "Returns E2E Co", "returns-e2e-co", e2e.orgId],
    );
    await c.query("UPDATE organization_members SET user_id = $1 WHERE org_id = $2 AND role = 'owner'", [ownerEmail, e2e.orgId]);
  });
});

test.after(async () => {
  delete process.env.CSRF_SECRET;
  delete process.env.PSP_TEST_WEBHOOK_SECRET;
  if (e2e) await e2e.close();
});

test("returns journey: guest order -> request return -> owner approves", { skip: !hasDb ? skipReason : (!hasBrowser && BROWSER_SKIP_REASON) }, async () => {
  // Place the order over HTTP (the guest journey itself is
  // covered by guest-journey.test.mjs); the browser drives the
  // return request and the approval.
  const jar = {};
  const added = await httpRequest(e2e.sfPort, e2e.host, jar, { method: "POST", path: "/cart/add", body: { variant_id: e2e.variantId, quantity: 1 } });
  assert.equal(added.status, 303);
  const started = await httpRequest(e2e.sfPort, e2e.host, jar, { method: "POST", path: "/cart/checkout", body: {} });
  assert.equal(started.status, 303);
  const placed = await httpRequest(e2e.sfPort, e2e.host, jar, { method: "POST", path: `${started.location}/place`, body: DETAILS });
  assert.equal(placed.status, 303);
  const orderId = placed.location.split("/").pop();

  const context = await e2e.browser.newContext();
  for (const [name, value] of Object.entries(jar)) {
    await context.addCookies([{ name, value, domain: e2e.host, path: "/" }]);
  }
  const page = await context.newPage();
  await page.goto(`${e2e.baseUrl}/account/orders/${orderId}`, { waitUntil: "networkidle" });
  assert.match(await page.content(), /ORD-\d{6}/);
  await page.fill("textarea[name=reason]", "The mug arrived chipped.");
  await page.click("button:has-text('Request a return')");
  await page.waitForURL("**/account/orders/*");
  await page.goto(`${e2e.baseUrl}/returns`, { waitUntil: "networkidle" });
  const returnsBody = await page.content();
  assert.match(returnsBody, /RMA-\d+/, "the return is listed with an RMA number");
  const rma = returnsBody.match(/RMA-\d+/)[0];

  // Owner approves from the admin returns queue.
  const { loginToken } = await asOrg(e2e.ctx.app, null, (c) => requestLoginToken(c, { email: ownerEmail }));
  await page.goto(`${e2e.baseUrl}/login/verify?token=${loginToken}`, { waitUntil: "networkidle" });
  await page.goto(`${e2e.baseUrl}/admin/cx/returns`, { waitUntil: "networkidle" });
  assert.match(await page.content(), new RegExp(rma));
  await page.click("a:has-text('Detail')");
  await page.waitForURL(/\/admin\/cx\/returns\/[0-9a-f-]{36}$/);
  await page.click("button:has-text('Approve')");
  // The approve route re-renders the detail page (no redirect):
  // wait for the approved status to appear on it.
  await page.waitForFunction(() => document.body.textContent.includes("approved"));
  const approved = await asOrg(e2e.ctx.app, e2e.orgId, async (c) =>
    (await c.query("SELECT status FROM return_requests WHERE order_id = $1", [orderId])).rows[0],
  );
  assert.equal(approved.status, "approved", "the owner approval moves the return to approved");
  await context.close();
});
