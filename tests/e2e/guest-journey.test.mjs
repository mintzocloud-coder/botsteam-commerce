// Wave 0066 Playwright browser E2E — guest journey (1).
// Guest browse -> search -> PDP -> cart -> checkout -> pay
// (test PSP, no real money) -> order confirmation, in a real
// headless Chromium against the LOCAL stack only.
//
//   TEST_DATABASE_URL=postgres://commerce_test:commerce_test@localhost:5432/commerce_test_66e node --test tests/e2e/guest-journey.test.mjs
//
// Visual regressions: home / PDP / checkout screenshots are
// compared against committed baselines in tests/e2e/baselines/
// (pixelmatch threshold 0.1 in helpers.mjs; a run fails when
// more than 1% of pixels differ). A missing baseline is created
// on first run and reported, never silently passed.
import test from "node:test";
import assert from "node:assert/strict";
import { hasDb, skipReason } from "../../packages/commerce-core/src/db-setup.mjs";
import { bootE2E, DETAILS, checkVisual } from "./helpers.mjs";
import { asOrg } from "../../packages/commerce-core/src/db-setup.mjs";

process.env.PSP_TEST_WEBHOOK_SECRET = "guest-journey-webhook-secret";

let e2e;

test.before(async () => {
  if (!hasDb) return;
  e2e = await bootE2E({ host: "guest-e2e.localhost", slug: "guest-e2e" });
});

test.after(async () => {
  delete process.env.PSP_TEST_WEBHOOK_SECRET;
  if (e2e) await e2e.close();
});

test("guest journey: browse -> search -> PDP -> cart -> checkout -> pay (test PSP) -> confirmation", { skip: !hasDb && skipReason }, async (t) => {
  const page = await e2e.browser.newPage();
  // Home.
  await page.goto(`${e2e.baseUrl}/`, { waitUntil: "networkidle" });
  assert.match(await page.content(), /guest-e2e Widget/);
  const homeVisual = await checkVisual(page, "guest-home");
  t.log(`home visual: ${homeVisual.baselineCreated ? "baseline created" : `${homeVisual.diffPixels} differing pixels (${(homeVisual.mismatchRatio * 100).toFixed(2)}%)`}`);
  assert.ok(homeVisual.baselineCreated || homeVisual.mismatchRatio <= 0.01, `home visual regression: ${(homeVisual.mismatchRatio * 100).toFixed(2)}% pixels differ`);
  // Search from the header box.
  await page.fill("#q", "guest-e2e");
  await page.click("button[type=submit]:has-text('Search')");
  await page.waitForURL("**/search?q=guest-e2e");
  assert.match(await page.content(), /guest-e2e Widget/);
  // PDP.
  await page.click("a[href='/products/guest-e2e-widget']");
  await page.waitForURL("**/products/guest-e2e-widget");
  assert.match(await page.content(), /guest-e2e Widget/);
  const pdpVisual = await checkVisual(page, "guest-pdp");
  t.log(`pdp visual: ${pdpVisual.baselineCreated ? "baseline created" : `${pdpVisual.diffPixels} differing pixels`}`);
  assert.ok(pdpVisual.baselineCreated || pdpVisual.mismatchRatio <= 0.01, `pdp visual regression: ${(pdpVisual.mismatchRatio * 100).toFixed(2)}% pixels differ`);
  // Add to cart from the PDP form.
  await page.click("button:has-text('Add to cart')");
  await page.waitForURL("**/cart");
  assert.match(await page.content(), /guest-e2e Widget/);
  // Checkout.
  await page.click("button:has-text('Proceed to checkout')");
  await page.waitForURL(/\/checkout\/[0-9a-f-]{36}$/);
  const checkoutVisual = await checkVisual(page, "guest-checkout");
  t.log(`checkout visual: ${checkoutVisual.baselineCreated ? "baseline created" : `${checkoutVisual.diffPixels} differing pixels`}`);
  assert.ok(checkoutVisual.baselineCreated || checkoutVisual.mismatchRatio <= 0.01, `checkout visual regression: ${(checkoutVisual.mismatchRatio * 100).toFixed(2)}% pixels differ`);
  for (const [name, value] of Object.entries(DETAILS)) {
    await page.fill(`input[name=${name}]`, value);
  }
  await page.click("button:has-text('Place order')");
  await page.waitForURL(/\/orders\/[0-9a-f-]{36}$/);
  const orderId = page.url().split("/").pop();
  assert.match(await page.content(), /ORD-\d{6}/);
  // Pay with the test PSP (no real money, no card details): the
  // confirmation links to /orders/:id/pay, which carries the Pay
  // (test) button.
  await page.goto(`${e2e.baseUrl}/orders/${orderId}/pay`, { waitUntil: "networkidle" });
  const payButton = page.locator("button:has-text('(test)')").first();
  assert.ok((await payButton.count()) > 0, "the payment page offers the test pay button");
  await payButton.click();
  await page.waitForURL(/\/orders\/[0-9a-f-]{36}$/);
  const confirmation = await page.content();
  assert.match(confirmation, /paid|Payment received/i, "the confirmation shows the order paid");
  const order = await asOrg(e2e.ctx.app, e2e.orgId, async (c) => (await c.query("SELECT status, total_minor FROM merchant_orders WHERE id = $1", [orderId])).rows[0]);
  assert.equal(order.status, "paid", "the test-PSP payment marks the order paid");
  assert.equal(order.total_minor, 2748, "1 x 1999 + 499 freight + 250 tax");
  await page.close();
});
