import test from "node:test";
import { createCsrfToken } from "./csrf.mjs";
import assert from "node:assert/strict";
import http from "node:http";
import { randomUUID, randomBytes } from "node:crypto";
import { createStorefrontServer } from "./server.mjs";
import { setupTestDb, teardownTestDb, asOrg, hasDb, skipReason } from "../../../packages/commerce-core/src/db-setup.mjs";
import { sha256Hex } from "../../api/src/auth.mjs";

// Wave 0066 integration: the reliability admin dispatch in
// admin.mjs — every reliability page renders for the owner through
// handleAdmin, the POST routes work end-to-end, a missing session
// gets the generic 404, a missing CSRF token gets 403, and a
// member without the permission gets 403 (not 404) on the POST
// routes. This file proves the wiring; the per-page behaviour is
// covered by each page module's own test file.
//
//   TEST_DATABASE_URL=<redacted>
//
// Test files run serially because every file resets the same
// disposable database. DO NOT run concurrently with other
// DB-backed suites: setupTestDb drops every table.
process.env.CSRF_SECRET = "test-csrf-secret-0064";

let ctx;
let storefront;
let port;
const HOST = "w66-admin.example.test";
let orgId;
let ownerToken;
let memberToken;
let storeId;

const jar = {};
function request({ method = "GET", path, extraCookie, body, noCsrf = false, noCookie = false }) {
  const cookies = noCookie ? {} : { ...jar };
  if (extraCookie) {
    const [k, v] = extraCookie.split("=", 2);
    cookies[k] = v;
  }
  const headers = { host: HOST };
  const cookieHeader = Object.entries(cookies).map(([k, v]) => [k, v].join("=")).join("; ");
  if (cookieHeader) headers.cookie = cookieHeader;
  let payload;
  if (method === "POST" && cookies.owner_token && !noCsrf) {
    const params = new URLSearchParams(body ?? "");
    params.set("csrf_token", createCsrfToken(cookies.owner_token, process.env.CSRF_SECRET));
    body = Object.fromEntries(params.entries());
  }
  if (body) {
    payload = new URLSearchParams(body).toString();
    headers["content-type"] = "application/x-www-form-urlencoded";
    headers["content-length"] = Buffer.byteLength(payload);
  }
  return new Promise((resolve, reject) => {
    const req = http.request({ hostname: "127.0.0.1", port, path, method, headers }, (res) => {
      let data = "";
      res.on("data", (chunk) => (data += chunk));
      res.on("end", () => {
        for (const set of res.headers["set-cookie"] ?? []) {
          const [pair] = set.split(";");
          const [k, v] = pair.split("=", 2);
          jar[k] = v;
        }
        resolve({ status: res.statusCode, body: data, headers: res.headers, location: res.headers.location });
      });
    });
    req.on("error", reject);
    if (payload) req.write(payload);
    req.end();
  });
}

const ownerCookie = () => ["owner_token", ownerToken].join("=");
const memberCookie = () => ["owner_token", memberToken].join("=");
const asAdminPath = (path, method = "GET", body = null, opts = {}) => request({ method, path, body, extraCookie: ownerCookie(), ...opts });
const asMemberPath = (path, method = "GET", body = null, opts = {}) => request({ method, path, body, extraCookie: memberCookie(), ...opts });

async function dbOne(sql, params = []) {
  return asOrg(ctx.app, orgId, async (c) => (await c.query(sql, params)).rows[0] ?? null);
}

test.before(async () => {
  if (!hasDb) return;
  ctx = await setupTestDb();
  storefront = createStorefrontServer(ctx.app);
  port = await storefront.listen(0);
  orgId = randomUUID();
  await asOrg(ctx.app, orgId, async (c) => {
    await c.query("INSERT INTO organizations (id, slug, name) VALUES ($1, $2, $3)", [orgId, "w66-admin-org", "W66 Admin Org"]);
    const { rows: [brand] } = await c.query("INSERT INTO brands (org_id, slug, name) VALUES ($1, $2, $3) RETURNING id", [orgId, "w66-brand", "W66 Brand"]);
    const { rows: [store] } = await c.query(
      "INSERT INTO stores (org_id, brand_id, slug, name, default_currency, default_country) VALUES ($1, $2, $3, $4, 'USD', 'US') RETURNING id",
      [orgId, brand.id, "w66-store", "W66 Store"],
    );
    storeId = store.id;
    await c.query("INSERT INTO domains (store_id, hostname, is_primary, verified_at) VALUES ($1, $2, true, now())", [store.id, HOST]);
    const { rows: [owner] } = await c.query("INSERT INTO organization_members (org_id, user_id, role) VALUES ($1, $2, 'owner') RETURNING id", [orgId, randomUUID()]);
    ownerToken = randomBytes(32).toString("hex");
    await c.query("INSERT INTO owner_sessions (org_id, member_id, session_token_hash, expires_at) VALUES ($1, $2, $3, now() + interval '1 day')", [orgId, owner.id, sha256Hex(ownerToken)]);
    // A plain member with no permission grants, for the RBAC tests.
    const { rows: [member] } = await c.query("INSERT INTO organization_members (org_id, user_id, role) VALUES ($1, $2, 'member') RETURNING id", [orgId, randomUUID()]);
    memberToken = randomBytes(32).toString("hex");
    await c.query("INSERT INTO owner_sessions (org_id, member_id, session_token_hash, expires_at) VALUES ($1, $2, $3, now() + interval '1 day')", [orgId, member.id, sha256Hex(memberToken)]);
  });
});

test.after(async () => {
  if (storefront) await storefront.close();
  if (ctx) await teardownTestDb(ctx);
});

const PAGES = [
  ["/admin/reliability/slos", "SLOs &amp; Error Budgets"],
  ["/admin/reliability/alert-routes", "Alert Routes"],
  ["/admin/reliability/dr", "DR Restore Drill"],
  ["/admin/reliability/dlq", "Dead-letter Queue"],
  ["/admin/reliability/cdn", "CDN"],
  ["/admin/reliability/rate-limits", "Rate Limits &amp; Bot Mitigation"],
  ["/admin/reliability/search", "Search Analytics"],
  ["/admin/reliability/mfa", "Two-Step Verification (MFA)"],
  ["/admin/reliability/dsar", "Data-Subject Requests"],
  ["/admin/reliability/consent", "Consent &amp; CMP"],
  ["/admin/reliability/retention", "Retention"],
  ["/admin/reliability/a11y", "Accessibility Findings"],
];

test("reliability admin: all twelve pages render for the owner", { skip: !hasDb && skipReason }, async () => {
  for (const [path, heading] of PAGES) {
    const page = await asAdminPath(path);
    assert.equal(page.status, 200, `${path} should render`);
    assert.match(page.body, new RegExp(heading.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")), `${path} shows its heading`);
  }
});

test("reliability admin: no session gets the generic 404", { skip: !hasDb && skipReason }, async () => {
  const page = await request({ path: "/admin/reliability/slos", noCookie: true });
  assert.equal(page.status, 404);
});

test("reliability admin: POST routes work end-to-end", { skip: !hasDb && skipReason }, async () => {
  const slo = await asAdminPath("/admin/reliability/slos", "POST", { scope: "store", store_id: storeId, surface: "api", target_bps: "9990", window_days: "30", enabled: "1" });
  assert.equal(slo.status, 303, "SLO create redirects");
  assert.ok((await dbOne("SELECT id FROM reliability_slos WHERE org_id = $1 AND surface = 'api'", [orgId])), "SLO row exists");
  const route = await asAdminPath("/admin/reliability/alert-routes", "POST", { severity: "warning", channel: "email", enabled: "1" });
  assert.equal(route.status, 303, "alert route save redirects");
  assert.ok((await dbOne("SELECT id FROM reliability_alert_routes WHERE org_id = $1 AND severity = 'warning'", [orgId])), "alert route row exists");
  const cdn = await asAdminPath("/admin/reliability/cdn/save", "POST", { provider: "none", origin: "", enabled: "0", pages_seconds: "120" });
  assert.equal(cdn.status, 303, "CDN save redirects");
  assert.ok((await dbOne("SELECT id FROM reliability_cdn_configs WHERE org_id = $1", [orgId])), "CDN config row exists");
  const dsar = await asAdminPath("/admin/reliability/dsar/create", "POST", { customer_id: "", requester_email: "buyer-w66@example.test", type: "access" });
  assert.equal(dsar.status, 303, "DSAR create redirects");
  assert.ok((await dbOne("SELECT id FROM reliability_dsar_requests WHERE org_id = $1", [orgId])), "DSAR row exists");
  const cmp = await asAdminPath("/admin/reliability/cmp/save", "POST", { store_id: storeId, banner_title: "Cookies", banner_message: "We use cookies.", enabled: "1" });
  assert.equal(cmp.status, 303, "CMP save redirects");
  assert.ok((await dbOne("SELECT id FROM reliability_cmp_configs WHERE org_id = $1", [orgId])), "CMP config row exists");
});

test("reliability admin: POST without CSRF is 403; member without the permission is 403", { skip: !hasDb && skipReason }, async () => {
  const noCsrf = await asAdminPath("/admin/reliability/slos", "POST", { scope: "org", surface: "api", target_bps: "9990", window_days: "30" }, { noCsrf: true });
  assert.equal(noCsrf.status, 403, "missing CSRF token is refused before dispatch");
  const member = await asMemberPath("/admin/reliability/slos", "POST", { scope: "org", surface: "api", target_bps: "9990", window_days: "30" });
  assert.equal(member.status, 403, "a member without reliability.slo.manage gets 403, not 404");
  const memberCdn = await asMemberPath("/admin/reliability/cdn/save", "POST", { provider: "none", enabled: "0" });
  assert.equal(memberCdn.status, 403, "a member without reliability.cdn.manage gets 403, not 404");
});
