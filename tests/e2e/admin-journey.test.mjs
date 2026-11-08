// Wave 0066 Playwright browser E2E — admin journey (2).
// Owner login (passwordless link) -> admin dashboard -> catalog
// import (upload -> validate -> commit) creates a product with
// status active -> the product is listed in /admin/products and
// live on its PDP.
//
//   TEST_DATABASE_URL=postgres://commerce_test:commerce_test@localhost:5432/commerce_test_66e node --test tests/e2e/admin-journey.test.mjs
//
// Honesty note: there is NO admin UI for creating a product
// directly (/admin/products is a read-only list, and no
// product-create/publish route exists in admin.mjs). The
// catalog import IS this build's real browser path for creating
// a product and publishing it (status active at commit) — that
// is what this spec drives. A direct create/publish form is a
// missing feature, not something this spec fakes.
import test from "node:test";
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { hasDb, skipReason, asOrg } from "../../packages/commerce-core/src/db-setup.mjs";
import { bootE2E, hasBrowser, BROWSER_SKIP_REASON } from "./helpers.mjs";
import { createSignup, verifySignup, completeSignup, requestLoginToken } from "../../packages/commerce-core/src/merchant-signup.mjs";
import { renderXlsxWorkbook } from "../../packages/commerce-core/src/index.mjs";

process.env.CSRF_SECRET = "admin-journey-csrf-secret-for-tests-only";

let e2e;
let ownerEmail;

test.before(async () => {
  if (!hasDb) return;
  if (!hasBrowser) return; // no browser installed — tests below skip (see helpers.mjs)
  e2e = await bootE2E({ host: "admin-e2e.localhost", slug: "admin-e2e" });
  // The merchant identity the passwordless login resolves:
  // a signup for this org + an owner member whose user_id IS
  // the email (the merchant-signup convention).
  ownerEmail = "owner-admin-e2e@example.test";
  await asOrg(e2e.ctx.app, null, async (c) => {
    const { verificationToken } = await createSignup(c, { email: ownerEmail, businessName: "Admin E2E Co", slug: "admin-e2e-co", plan: "starter" });
    const verified = await verifySignup(c, { token: verificationToken });
    await completeSignup(c, { signupId: verified.id });
  });
  await asOrg(e2e.ctx.app, e2e.orgId, async (c) => {
    await c.query("UPDATE organization_members SET user_id = $1 WHERE org_id = $2 AND role = 'owner'", [ownerEmail, e2e.orgId]);
    await c.query("UPDATE merchant_signups SET org_id = $1 WHERE email = $2", [e2e.orgId, ownerEmail]);
  });
});

test.after(async () => {
  delete process.env.CSRF_SECRET;
  if (e2e) await e2e.close();
});

test("admin journey: owner login -> dashboard -> catalog import creates + publishes a product", { skip: !hasDb ? skipReason : (!hasBrowser && BROWSER_SKIP_REASON) }, async () => {
  const page = await e2e.browser.newPage();
  // Passwordless login: the engine issues the token (in
  // production it travels by email — no mail provider is
  // connected in this test env, so the spec reads the issued
  // token the way the signup-routes tests do) and the browser
  // clicks the link.
  const { loginToken } = await asOrg(e2e.ctx.app, null, (c) => requestLoginToken(c, { email: ownerEmail }));
  await page.goto(`${e2e.baseUrl}/login/verify?token=${loginToken}`, { waitUntil: "networkidle" });
  assert.match(page.url(), /\/admin$/, "the verified link lands on the admin dashboard");
  assert.match(await page.content(), /Admin/);
  // Catalog import: build the XLSX the same way the
  // imports-pages tests do (Products + Variants + Prices).
  const bytes = renderXlsxWorkbook([
    { name: "Products", columns: ["handle", "title", "status"], rows: [{ handle: "admin-imported-mug", title: "Admin Imported Mug", status: "active" }] },
    { name: "Variants", columns: ["handle", "sku", "status"], rows: [{ handle: "admin-imported-mug", sku: "ADMIN-MUG-1", status: "active" }] },
    { name: "Prices", columns: ["handle", "sku", "currency", "selling_price"], rows: [{ handle: "admin-imported-mug", sku: "ADMIN-MUG-1", currency: "USD", selling_price: 24.99 }] },
  ]);
  const tmpFile = "/tmp/admin-e2e-catalog.xlsx";
  writeFileSync(tmpFile, bytes);
  await page.goto(`${e2e.baseUrl}/admin/imports/new`, { waitUntil: "networkidle" });
  await page.setInputFiles("input[type=file][name=file]", tmpFile);
  await page.click("button:has-text('Upload and validate')");
  await page.waitForURL(/\/admin\/imports\/[0-9a-f-]{36}$/);
  await page.click("button:has-text('Validate (dry-run)')");
  await page.waitForURL(/\/admin\/imports\/[0-9a-f-]{36}$/);
  assert.match(await page.content(), /awaiting_approval|create 1/, "the dry-run validates the new product");
  await page.click("button:has-text('Commit')");
  await page.waitForURL(/\/admin\/imports\/[0-9a-f-]{36}$/);
  assert.match(await page.content(), /done/, "the import commits");
  // The product is listed as active and live on its PDP.
  await page.goto(`${e2e.baseUrl}/admin/products`, { waitUntil: "networkidle" });
  assert.match(await page.content(), /Admin Imported Mug/);
  assert.match(await page.content(), /active/);
  await page.goto(`${e2e.baseUrl}/products/admin-imported-mug`, { waitUntil: "networkidle" });
  assert.match(await page.content(), /Admin Imported Mug/);
  await page.close();
});
