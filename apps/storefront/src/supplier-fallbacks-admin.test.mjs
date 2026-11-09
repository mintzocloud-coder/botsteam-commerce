// @botsteam-commerce/storefront — No-API Supplier Fallback Kit admin
// (Wave 0073, Builder B) tests.
//
// Real-HTTP + real-Postgres, same harness as
// suppliers-admin.test.mjs. The engine (Builder A) has landed, so
// these tests drive the real flows end to end: CSV dry-run then
// commit over real rows, feed/webhook configure (vault://-only
// secrets), the browser-task approve/confirm round trip through
// the ai-manager approval, the EXPERIMENTAL internal-endpoint log,
// and the API-request draft/send/resolve flow — plus the fail-closed
// gates (unauthenticated 404, non-owner 403, missing CSRF 403).
//
//   TEST_DATABASE_URL=postgres://commerce_test:commerce_test@localhost:5432/commerce_test_fb npm test -- apps/storefront/src/supplier-fallbacks-admin.test.mjs
import test from "node:test";
import { createCsrfToken } from "./csrf.mjs";
import assert from "node:assert/strict";
import http from "node:http";
import { randomUUID, randomBytes, createHash } from "node:crypto";
import { createStorefrontServer } from "./server.mjs";
import { setupTestDb, teardownTestDb, asOrg, hasDb, skipReason } from "../../../packages/commerce-core/src/db-setup.mjs";
import { registerSupplier } from "@botsteam-commerce/commerce-core";
import { decideApproval } from "../../../packages/commerce-core/src/ai-manager.mjs";
import { sha256Hex } from "../../api/src/auth.mjs";

let ctx;
let storefront;
let port;
process.env.CSRF_SECRET = "test-csrf-secret";

const HOST = "fallbacks.example.test";
let orgId;
let ownerToken;
let memberToken;
let memberId;
let supplierId;
let purchaseId;
let storeId;

function rawRequest({ method = "GET", path, token, body, withCsrf = true }) {
  const headers = { host: HOST };
  if (token) headers.cookie = `owner_token=${token}`;
  let payload;
  if (method === "POST") {
    const params = new URLSearchParams(body ?? "");
    if (withCsrf && token) params.set("csrf_token", createCsrfToken(token, process.env.CSRF_SECRET));
    payload = params.toString();
    headers["content-type"] = "application/x-www-form-urlencoded";
    headers["content-length"] = Buffer.byteLength(payload);
  }
  return new Promise((resolve, reject) => {
    const req = http.request({ hostname: "127.0.0.1", port, path, method, headers }, (res) => {
      let data = "";
      res.on("data", (chunk) => (data += chunk));
      res.on("end", () => resolve({ status: res.statusCode, body: data, headers: res.headers, location: res.headers.location }));
    });
    req.on("error", reject);
    if (payload) req.write(payload);
    req.end();
  });
}

const asOwner = (path, method = "GET", body = null, opts = {}) => rawRequest({ method, path, token: ownerToken, body, ...opts });
const asMember = (path, method = "GET", body = null, opts = {}) => rawRequest({ method, path, token: memberToken, body, ...opts });
const anon = (path, method = "GET", body = null, opts = {}) => rawRequest({ method, path, body, ...opts });

async function seedPurchase() {
  return asOrg(ctx.app, orgId, async (c) => {
    const tokenHash = createHash("sha256").update("fb-cart").digest("hex");
    const { rows: [cart] } = await c.query(
      "INSERT INTO carts (store_id, session_token_hash, currency, expires_at) VALUES ($1, $2, 'USD', now() + interval '1 day') RETURNING id",
      [storeId, tokenHash],
    );
    const { rows: [checkout] } = await c.query(
      "INSERT INTO checkout_sessions (cart_id, currency, expires_at) VALUES ($1, 'USD', now() + interval '1 hour') RETURNING id",
      [cart.id],
    );
    const { rows: [order] } = await c.query(
      "INSERT INTO merchant_orders (store_id, checkout_id, order_number, status, currency, total_minor) VALUES ($1, $2, $3, 'placed', 'USD', 2500) RETURNING id",
      [storeId, checkout.id, "ORD-FB-1"],
    );
    const { rows: [purchase] } = await c.query(
      "INSERT INTO supplier_purchases (order_id, supplier_id, status, cost_minor, currency) VALUES ($1, $2, 'draft', $3, 'USD') RETURNING id",
      [order.id, supplierId, 2500],
    );
    return purchase.id;
  });
}

test.before(async () => {
  if (!hasDb) return;
  ctx = await setupTestDb();
  orgId = randomUUID();
  await asOrg(ctx.app, orgId, async (c) => {
    await c.query("INSERT INTO organizations (id, slug, name) VALUES ($1, $2, $3)", [orgId, "fallback-org", "Fallback Org"]);
    const { rows: [brand] } = await c.query("INSERT INTO brands (org_id, slug, name) VALUES ($1, $2, $3) RETURNING id", [orgId, "fallback-brand", "Fallback Brand"]);
    const { rows: [store] } = await c.query(
      "INSERT INTO stores (org_id, brand_id, slug, name, default_currency, default_country) VALUES ($1, $2, $3, $4, 'USD', 'US') RETURNING id",
      [orgId, brand.id, "fallback-store", "Fallback Store"],
    );
    storeId = store.id;
    await c.query("INSERT INTO domains (store_id, hostname, is_primary, verified_at) VALUES ($1, $2, true, now())", [store.id, HOST]);
    const { rows: [owner] } = await c.query("INSERT INTO organization_members (org_id, user_id, role) VALUES ($1, $2, 'owner') RETURNING id", [orgId, randomUUID()]);
    const { rows: [member] } = await c.query("INSERT INTO organization_members (org_id, user_id, role) VALUES ($1, $2, 'member') RETURNING id", [orgId, randomUUID()]);
    memberId = member.id;
    ownerToken = randomBytes(32).toString("hex");
    memberToken = randomBytes(32).toString("hex");
    await c.query("INSERT INTO owner_sessions (org_id, member_id, session_token_hash, expires_at) VALUES ($1, $2, $3, now() + interval '1 day')", [orgId, owner.id, sha256Hex(ownerToken)]);
    await c.query("INSERT INTO owner_sessions (org_id, member_id, session_token_hash, expires_at) VALUES ($1, $2, $3, now() + interval '1 day')", [orgId, member.id, sha256Hex(memberToken)]);
    const supplier = await registerSupplier(c, orgId, { name: "Usdrop Test Supplier", adapter: "test" });
    supplierId = supplier.id;
  });
  purchaseId = await seedPurchase();
  storefront = createStorefrontServer(ctx.app);
  port = await storefront.listen(0);
});

test.after(async () => {
  if (storefront) await storefront.close();
  if (ctx) await teardownTestDb(ctx);
});

const detail = () => `/admin/suppliers/${supplierId}/fallbacks`;

test("fallbacks hub: lists the supplier with all five paths unconfigured, and the nav entry exists", { skip: !hasDb && skipReason }, async () => {
  const page = await asOwner("/admin/suppliers/fallbacks");
  assert.equal(page.status, 200);
  assert.match(page.body, /Supplier Fallbacks/);
  assert.match(page.body, /Usdrop Test Supplier/);
  assert.match(page.body, /not configured/);
  assert.match(page.body, /paste a CSV to validate an import/);
  assert.match(page.body, /href="\/admin\/suppliers\/fallbacks"/);
});

test("fallbacks detail: renders all five paths, honest unknowns, no auto-execute", { skip: !hasDb && skipReason }, async () => {
  const page = await asOwner(detail());
  assert.equal(page.status, 200);
  assert.match(page.body, /CSV import \/ export/);
  assert.match(page.body, /Feed &amp; webhook/);
  assert.match(page.body, /Browser-assisted tasks/);
  assert.match(page.body, /Internal API endpoints \(EXPERIMENTAL\)/);
  assert.match(page.body, /API access requests/);
  assert.match(page.body, /Last import: unknown/);
  assert.match(page.body, /There is no auto-execute option/);
  assert.match(page.body, /never run by the system/);
  assert.match(page.body, /EXPERIMENTAL — observation only/);
  assert.doesNotMatch(page.body, />Execute</);
  const missing = await asOwner(`/admin/suppliers/${randomUUID()}/fallbacks`);
  assert.equal(missing.status, 404);
  assert.match(missing.body, /Supplier not found/);
});

test("fallbacks CSV: dry-run names the bad row, then commit writes real products", { skip: !hasDb && skipReason }, async () => {
  const badCsv = "supplier_sku,title\nFB-SKU-1,Fallback Widget One\n,Missing Sku Row\n";
  const dry = await asOwner(`${detail()}/csv`, "POST", { csv_text: badCsv });
  assert.equal(dry.status, 200);
  assert.match(dry.body, /1 row\(s\) failed validation/);
  assert.match(dry.body, /supplier_sku is required/);
  const dupCsv = "supplier_sku,title\nFB-SKU-1,Fallback Widget One\nFB-SKU-1,Fallback Widget One Again\n";
  const dup = await asOwner(`${detail()}/csv`, "POST", { csv_text: dupCsv });
  assert.equal(dup.status, 200);
  assert.match(dup.body, /appears twice in this file/);
  const goodCsv = "supplier_sku,title\nFB-SKU-1,Fallback Widget One\nFB-SKU-2,Fallback Widget Two\n";
  const dryGood = await asOwner(`${detail()}/csv`, "POST", { csv_text: goodCsv });
  assert.equal(dryGood.status, 200);
  assert.match(dryGood.body, /Valid — all rows passed validation/);
  assert.match(dryGood.body, /Commit this import/);
  const committed = await asOwner(`${detail()}/csv`, "POST", { csv_text: goodCsv, confirm: "1" });
  assert.equal(committed.status, 303);
  assert.match(committed.location, /fallbacks\?note=/);
  const after = await asOwner(committed.location);
  assert.equal(after.status, 200);
  assert.match(after.body, /CSV import committed — 2 created, 0 updated, 0 skipped/);
  assert.match(after.body, /Last import: committed — 2 rows, 2 valid, 0 errors/);
  await asOrg(ctx.app, orgId, async (c) => {
    const { rows: [count] } = await c.query("SELECT COUNT(*)::int AS n FROM supplier_products WHERE supplier_id = $1", [supplierId]);
    assert.equal(count.n, 2);
    const { rows: [imp] } = await c.query("SELECT status FROM supplier_csv_imports WHERE supplier_id = $1 ORDER BY created_at DESC LIMIT 1", [supplierId]);
    assert.equal(imp.status, "committed");
  });
});

test("fallbacks feed + webhook: configure real rows; plaintext secrets refused", { skip: !hasDb && skipReason }, async () => {
  const badKind = await asOwner(`${detail()}/feed`, "POST", { url: "https://example.test/feed.xml", kind: "csv" });
  assert.equal(badKind.status, 200);
  assert.match(badKind.body, /feed kind must be rss, atom, json or sitemap/);
  const feed = await asOwner(`${detail()}/feed`, "POST", { url: "https://example.test/feed.xml", kind: "rss" });
  assert.equal(feed.status, 303);
  const afterFeed = await asOwner(detail());
  assert.match(afterFeed.body, /https:\/\/example\.test\/feed\.xml/);
  assert.match(afterFeed.body, /rss/);
  assert.match(afterFeed.body, /never refreshed/);
  await asOrg(ctx.app, orgId, async (c) => {
    const { rows: [row] } = await c.query("SELECT feed_url, kind FROM supplier_feeds WHERE supplier_id = $1", [supplierId]);
    assert.equal(row.feed_url, "https://example.test/feed.xml");
    assert.equal(row.kind, "rss");
  });
  const plain = await asOwner(`${detail()}/webhook`, "POST", { slug: "fb-hook", signature_scheme: "hmac-sha256", secret_ref: "sekrit123" });
  assert.equal(plain.status, 200);
  assert.match(plain.body, /vault:\/\/ ref/);
  const hook = await asOwner(`${detail()}/webhook`, "POST", { slug: "fb-hook", signature_scheme: "hmac-sha256", secret_ref: "vault://suppliers/fb-hook" });
  assert.equal(hook.status, 303);
  const afterHook = await asOwner(detail());
  assert.match(afterHook.body, /fb-hook/);
  assert.match(afterHook.body, /hmac-sha256/);
  assert.match(afterHook.body, /vault:\/\/suppliers\/fb-hook/);
  assert.doesNotMatch(afterHook.body, /sekrit123/);
  await asOrg(ctx.app, orgId, async (c) => {
    const { rows: [row] } = await c.query("SELECT slug, signature_scheme, secret_ref FROM supplier_webhook_configs WHERE supplier_id = $1", [supplierId]);
    assert.equal(row.slug, "fb-hook");
    assert.equal(row.signature_scheme, "hmac-sha256");
    assert.equal(row.secret_ref, "vault://suppliers/fb-hook");
  });
});

test("fallbacks browser task: prepare -> approval gate -> approve -> executed -> confirm; fail names its reason", { skip: !hasDb && skipReason }, async () => {
  const prepared = await asOwner(`${detail()}/browser-tasks`, "POST", { purchase_id: purchaseId, url: "https://example.test/orders", instructions: "place this order" });
  assert.equal(prepared.status, 303);
  let taskId;
  await asOrg(ctx.app, orgId, async (c) => {
    const { rows: [row] } = await c.query("SELECT id, status FROM supplier_browser_tasks WHERE supplier_id = $1 ORDER BY created_at DESC LIMIT 1", [supplierId]);
    taskId = row.id;
    assert.equal(row.status, "prepared");
  });
  const afterPrepare = await asOwner(detail());
  assert.match(afterPrepare.body, /prepared/);
  assert.match(afterPrepare.body, />Approve</);
  // First approve creates the ai-manager approval and refuses.
  const needsApproval = await asOwner(`${detail()}/browser-tasks/${taskId}/approve`, "POST");
  assert.equal(needsApproval.status, 200);
  assert.match(needsApproval.body, /needs approval/);
  const approvalMatch = /needs approval ([0-9a-f-]{36})/.exec(needsApproval.body);
  assert.ok(approvalMatch, "the refusal names the approval id");
  const approvalId = approvalMatch[1];
  // Confirm before execution is refused by the engine.
  const earlyConfirm = await asOwner(`${detail()}/browser-tasks/${taskId}/confirm`, "POST", { note: "too soon" });
  assert.equal(earlyConfirm.status, 200);
  assert.match(earlyConfirm.body, /only an executed browser task can be confirmed/);
  // Approve the approval, then the task approves.
  await asOrg(ctx.app, orgId, (c) => decideApproval(c, orgId, approvalId, "approved", "owner"));
  const approved = await asOwner(`${detail()}/browser-tasks/${taskId}/approve`, "POST");
  assert.equal(approved.status, 303);
  const executed = await asOwner(`${detail()}/browser-tasks/${taskId}/executed`, "POST");
  assert.equal(executed.status, 303);
  const confirmed = await asOwner(`${detail()}/browser-tasks/${taskId}/confirm`, "POST", { note: "order placed, ref SUP-123" });
  assert.equal(confirmed.status, 303);
  const after = await asOwner(detail());
  assert.match(after.body, /confirmed/);
  await asOrg(ctx.app, orgId, async (c) => {
    const { rows: [row] } = await c.query("SELECT status, note FROM supplier_browser_tasks WHERE id = $1", [taskId]);
    assert.equal(row.status, "confirmed");
    assert.equal(row.note, "order placed, ref SUP-123");
  });
  // Fail path: a fresh prepared task fails with the named reason.
  const prepared2 = await asOwner(`${detail()}/browser-tasks`, "POST", { purchase_id: purchaseId, url: "https://example.test/orders", instructions: "second attempt" });
  assert.equal(prepared2.status, 303);
  let task2Id;
  await asOrg(ctx.app, orgId, async (c) => {
    const { rows: [row] } = await c.query("SELECT id FROM supplier_browser_tasks WHERE supplier_id = $1 AND status = 'prepared' ORDER BY created_at DESC LIMIT 1", [supplierId]);
    task2Id = row.id;
  });
  const failed = await asOwner(`${detail()}/browser-tasks/${task2Id}/fail`, "POST", { reason: "captcha_blocked" });
  assert.equal(failed.status, 303);
  const afterFail = await asOwner(detail());
  assert.match(afterFail.body, /captcha_blocked/);
});

test("fallbacks internal endpoints: logged as EXPERIMENTAL observation only", { skip: !hasDb && skipReason }, async () => {
  const logged = await asOwner(`${detail()}/internal-endpoints`, "POST", { method: "GET", url_pattern: "/internal/orders?*", notes: "seen in supplier portal network tab" });
  assert.equal(logged.status, 303);
  const page = await asOwner(detail());
  assert.match(page.body, /\/internal\/orders\?\*/);
  assert.match(page.body, /unverified/);
  assert.ok((page.body.match(/EXPERIMENTAL/g) ?? []).length >= 3, "experimental is labelled everywhere the path renders");
  await asOrg(ctx.app, orgId, async (c) => {
    const { rows: [row] } = await c.query("SELECT method, url_pattern, verification_status FROM supplier_internal_endpoints WHERE supplier_id = $1", [supplierId]);
    assert.equal(row.method, "GET");
    assert.equal(row.url_pattern, "/internal/orders?*");
    assert.equal(row.verification_status, "unverified");
  });
});

test("fallbacks API request: draft shows real supplier facts, then send and resolve", { skip: !hasDb && skipReason }, async () => {
  const drafted = await asOwner(`${detail()}/api-requests/draft`, "POST", { contact_name: "Priya Partner", contact_email: "partners@example.test", contact_role: "partnerships" });
  assert.equal(drafted.status, 200);
  assert.match(drafted.body, /API request drafted for partners@example\.test/);
  assert.match(drafted.body, /Usdrop Test Supplier \(test\)/);
  assert.match(drafted.body, /Priya Partner &lt;partners@example\.test&gt;/);
  let requestId;
  await asOrg(ctx.app, orgId, async (c) => {
    const { rows: [row] } = await c.query("SELECT id, status, draft_email FROM partner_api_requests WHERE supplier_id = $1 ORDER BY created_at DESC LIMIT 1", [supplierId]);
    requestId = row.id;
    assert.equal(row.status, "draft");
    assert.match(row.draft_email, /Usdrop Test Supplier/);
  });
  const sent = await asOwner(`${detail()}/api-requests/${requestId}/send`, "POST");
  assert.equal(sent.status, 303);
  // Granted without a vault:// ref is refused.
  const noVault = await asOwner(`${detail()}/api-requests/${requestId}/resolve`, "POST", { outcome: "granted", vault_ref: "", notes: "they said yes" });
  assert.equal(noVault.status, 200);
  assert.match(noVault.body, /granted API request needs a vault:\/\//);
  const granted = await asOwner(`${detail()}/api-requests/${requestId}/resolve`, "POST", { outcome: "granted", vault_ref: "vault://suppliers/usdrop-api", notes: "keys issued" });
  assert.equal(granted.status, 303);
  const after = await asOwner(detail());
  assert.match(after.body, /granted/);
  assert.match(after.body, /vault:\/\/suppliers\/usdrop-api/);
  await asOrg(ctx.app, orgId, async (c) => {
    const { rows: [row] } = await c.query("SELECT status, vault_ref FROM partner_api_requests WHERE id = $1", [requestId]);
    assert.equal(row.status, "granted");
    assert.equal(row.vault_ref, "vault://suppliers/usdrop-api");
  });
  // A second request resolves denied.
  const drafted2 = await asOwner(`${detail()}/api-requests/draft`, "POST", { contact_name: "Second Contact", contact_email: "second@example.test" });
  assert.equal(drafted2.status, 200);
  let request2Id;
  await asOrg(ctx.app, orgId, async (c) => {
    const { rows: [row] } = await c.query("SELECT id FROM partner_api_requests WHERE supplier_id = $1 AND status = 'draft' ORDER BY created_at DESC LIMIT 1", [supplierId]);
    request2Id = row.id;
  });
  const sent2 = await asOwner(`${detail()}/api-requests/${request2Id}/send`, "POST");
  assert.equal(sent2.status, 303);
  const denied = await asOwner(`${detail()}/api-requests/${request2Id}/resolve`, "POST", { outcome: "denied", notes: "no public API" });
  assert.equal(denied.status, 303);
});

test("fallbacks order export: downloads the real pending purchase as CSV", { skip: !hasDb && skipReason }, async () => {
  const res = await asOwner(`${detail()}/orders.csv`);
  assert.equal(res.status, 200);
  assert.match(res.headers["content-type"], /text\/csv/);
  assert.match(res.body, /purchase_id,order_id,order_number/);
  assert.match(res.body, /ORD-FB-1/);
  assert.match(res.body, /draft/);
  await asOrg(ctx.app, orgId, async (c) => {
    const { rows: [row] } = await c.query("SELECT row_count FROM supplier_order_exports WHERE supplier_id = $1 ORDER BY created_at DESC LIMIT 1", [supplierId]);
    assert.equal(row.n ?? row.row_count, 1);
  });
});

test("fallbacks fail closed: anonymous 404s, non-owner 403s, missing CSRF 403s", { skip: !hasDb && skipReason }, async () => {
  const anonHub = await anon("/admin/suppliers/fallbacks");
  assert.equal(anonHub.status, 404);
  const anonPost = await anon(`${detail()}/csv`, "POST", { csv_text: "supplier_sku,title\nX,Y\n" });
  assert.equal(anonPost.status, 404);
  const memberHub = await asMember("/admin/suppliers/fallbacks");
  assert.equal(memberHub.status, 403);
  const memberPost = await asMember(`${detail()}/csv`, "POST", { csv_text: "supplier_sku,title\nX,Y\n" });
  assert.equal(memberPost.status, 403);
  const noCsrf = await asOwner(`${detail()}/csv`, "POST", { csv_text: "supplier_sku,title\nX,Y\n" }, { withCsrf: false });
  assert.equal(noCsrf.status, 403);
  // A member with the permission granted passes: grant, retry, revoke.
  await asOrg(ctx.app, orgId, async (c) => {
    const { rows: [role] } = await c.query("INSERT INTO owner_roles (org_id, name) VALUES ($1, 'Fallback operator') RETURNING id", [orgId]);
    await c.query("INSERT INTO role_permissions (role_id, permission) VALUES ($1, 'suppliers.fallbacks.manage')", [role.id]);
    await c.query("INSERT INTO role_assignments (role_id, member_id) VALUES ($1, $2)", [role.id, memberId]);
  });
  const allowed = await asMember("/admin/suppliers/fallbacks");
  assert.equal(allowed.status, 200);
});
