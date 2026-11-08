// Wave 0066 Playwright browser E2E — visual regressions (2).
// Home / PDP / checkout screenshots compared against the committed
// baselines in tests/e2e/baselines/ (pixelmatch threshold 0.1 in
// helpers.mjs; a run fails when more than VISUAL_MAX_MISMATCH_RATIO
// of pixels differ — 10%, see helpers.mjs for the evidence).
//
// These checks live in their own spec, NOT inside the guest
// journey: a pixel drift must never block the functional journey
// assertions (CI run 42483234018 proved the failure mode — the
// guest journey failed at the home screenshot and its pay /
// confirmation assertions never ran). The seed uses the SAME
// host/slug as the guest journey ("guest-e2e") so the screenshots
// match the committed baselines byte-for-byte in content.
//
//   TEST_DATABASE_URL=postgres://commerce_test:commerce_test@localhost:5432/commerce_test_66e node --test tests/e2e/visual-regression.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { hasDb, skipReason } from "../../packages/commerce-core/src/db-setup.mjs";
import { bootE2E, checkVisual, VISUAL_MAX_MISMATCH_RATIO, hasBrowser, BROWSER_SKIP_REASON } from "./helpers.mjs";

let e2e;

test.before(async () => {
  if (!hasDb) return;
  if (!hasBrowser) return; // no browser installed — tests below skip (see helpers.mjs)
  e2e = await bootE2E({ host: "guest-e2e.localhost", slug: "guest-e2e" });
});

test.after(async () => {
  if (e2e) await e2e.close();
});

test("visual: home matches its baseline", { skip: !hasDb ? skipReason : (!hasBrowser && BROWSER_SKIP_REASON) }, async (t) => {
  const page = await e2e.browser.newPage();
  await page.goto(`${e2e.baseUrl}/`, { waitUntil: "networkidle" });
  assert.match(await page.content(), /guest-e2e Widget/);
  const v = await checkVisual(page, "guest-home");
  t.log(`home visual: ${v.baselineCreated ? "baseline created" : `${v.diffPixels} differing pixels (${(v.mismatchRatio * 100).toFixed(2)}%)`}`);
  assert.ok(v.baselineCreated || v.mismatchRatio <= VISUAL_MAX_MISMATCH_RATIO, `home visual regression: ${(v.mismatchRatio * 100).toFixed(2)}% pixels differ (max ${VISUAL_MAX_MISMATCH_RATIO * 100}%)`);
  await page.close();
});

test("visual: PDP matches its baseline", { skip: !hasDb ? skipReason : (!hasBrowser && BROWSER_SKIP_REASON) }, async (t) => {
  const page = await e2e.browser.newPage();
  await page.goto(`${e2e.baseUrl}/products/guest-e2e-widget`, { waitUntil: "networkidle" });
  assert.match(await page.content(), /guest-e2e Widget/);
  const v = await checkVisual(page, "guest-pdp");
  t.log(`pdp visual: ${v.baselineCreated ? "baseline created" : `${v.diffPixels} differing pixels (${(v.mismatchRatio * 100).toFixed(2)}%)`}`);
  assert.ok(v.baselineCreated || v.mismatchRatio <= VISUAL_MAX_MISMATCH_RATIO, `pdp visual regression: ${(v.mismatchRatio * 100).toFixed(2)}% pixels differ (max ${VISUAL_MAX_MISMATCH_RATIO * 100}%)`);
  await page.close();
});

test("visual: checkout matches its baseline", { skip: !hasDb ? skipReason : (!hasBrowser && BROWSER_SKIP_REASON) }, async (t) => {
  const page = await e2e.browser.newPage();
  await page.goto(`${e2e.baseUrl}/products/guest-e2e-widget`, { waitUntil: "networkidle" });
  await page.click("button:has-text('Add to cart')");
  await page.waitForURL("**/cart");
  await page.click("button:has-text('Proceed to checkout')");
  await page.waitForURL(/\/checkout\/[0-9a-f-]{36}$/);
  const v = await checkVisual(page, "guest-checkout");
  t.log(`checkout visual: ${v.baselineCreated ? "baseline created" : `${v.diffPixels} differing pixels (${(v.mismatchRatio * 100).toFixed(2)}%)`}`);
  assert.ok(v.baselineCreated || v.mismatchRatio <= VISUAL_MAX_MISMATCH_RATIO, `checkout visual regression: ${(v.mismatchRatio * 100).toFixed(2)}% pixels differ (max ${VISUAL_MAX_MISMATCH_RATIO * 100}%)`);
  await page.close();
});
