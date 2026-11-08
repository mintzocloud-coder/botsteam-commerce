// Real-HTTP tests for the Wave 0060 admin surface: scheduler runs,
// notifications outbox + provider connect, roles management, and
// RBAC enforcement on the ads hub / refunds / approvals POSTs.
//
//   TEST_DATABASE_URL=postgresql://commerce_test:commerce_test@localhost:5432/commerce_test_c node --test apps/storefront/src/notifications-scheduler-roles-pages.test.mjs
// Test files run serially because every file resets the same disposable database.
// DO NOT run concurrently with other DB-backed suites: setupTestDb drops every table.
import test from "node:test";
import { createCsrfToken } from "./csrf.mjs";
import assert from "node:assert/strict";
import http from "node:http";
import { randomUUID } from "node:crypto";
import { createStorefrontServer } from "./server.mjs";
import { setupTestDb, teardownTestDb, asOrg, hasDb, skipReason } from "../../../packages/commerce-core/src/db-setup.mjs";
import { sha256Hex } from "../../api/src/auth.mjs";

process.env.CSRF_SECRET = "wave-0060-test-secret-do-not-use-in-production";

let ctx;
let storefront;
let port;
const HOST = "wave-0060.example.test";
let orgId;
let ownerToken;
let memberToken;
let memberId;
let member2Token;
let storeId;

const jar = {};
function request({ method = "GET", path, extraCookie, body }) {
  const cookies = { ...jar };
  if (extraCookie) {
    const [k, v] = extraCookie.split("=", 2);
    cookies[k] = v;
  }
  const headers = { host: HOST };
  const cookieHeader = Object.entries(cookies).map(([k, v]) => `${k}=${v}`).join("; ");
  if (cookieHeader) headers.cookie = cookieHeader;
  let payload;
  if (method === "POST" && cookies.owner_token) {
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

const asOwner = (path, method = "GET", body = null) => request({ method, path, body, extraCookie: `owner_token=${ownerToken}` });
const asMember = (path, method = "GET", body = null) => request({ method, path, body, extraCookie: `owner_token=${memberToken}` });
const asMember2 = (path, method = "GET", body = null) => request({ method, path, body, extraCookie: `owner_token=${member2Token}` });

test.before(async () => {
  if (!hasDb) return;
  ctx = await setupTestDb();
  storefront = createStorefrontServer(ctx.app);
  port = await storefront.listen(0);
  orgId = randomUUID();
  await asOrg(ctx.app, orgId, async (c) => {
    await c.query("INSERT INTO organizations (id, slug, name) VALUES ($1, $2, $3)", [orgId, "wave-0060-org", "Wave 0060 Org"]);
    const { rows: [brand] } = await c.query("INSERT INTO brands (org_id, slug, name) VALUES ($1, 'wave-0060-brand', 'Wave 0060 Brand') RETURNING id", [orgId]);
    const { rows: [store] } = await c.query(
      "INSERT INTO stores (org_id, brand_id, slug, name, default_currency, default_country) VALUES ($1, $2, $3, $4, 'USD', 'US') RETURNING id",
      [orgId, brand.id, "wave-0060-store", "Wave 0060 Store"],
    );
    storeId = store.id;
    const { rows: [owner] } = await c.query(
      "INSERT INTO organization_members (org_id, user_id, role) VALUES ($1, $2, 'owner') RETURNING id",
      [orgId, randomUUID()],
    );
    ownerToken = randomUUID();
    await c.query(
      "INSERT INTO owner_sessions (org_id, member_id, session_token_hash, expires_at) VALUES ($1, $2, $3, now() + interval '1 day')",
      [orgId, owner.id, sha256Hex(ownerToken)],
    );
    const { rows: [member] } = await c.query(
      "INSERT INTO organization_members (org_id, user_id, role) VALUES ($1, $2, 'member') RETURNING id",
      [orgId, randomUUID()],
    );
    memberId = member.id;
    memberToken = randomUUID();
    await c.query(
      "INSERT INTO owner_sessions (org_id, member_id, session_token_hash, expires_at) VALUES ($1, $2, $3, now() + interval '1 day')",
      [orgId, member.id, sha256Hex(memberToken)],
    );
    const { rows: [member2] } = await c.query(
      "INSERT INTO organization_members (org_id, user_id, role) VALUES ($1, $2, 'member') RETURNING id",
      [orgId, randomUUID()],
    );
    member2Token = randomUUID();
    await c.query(
      "INSERT INTO owner_sessions (org_id, member_id, session_token_hash, expires_at) VALUES ($1, $2, $3, now() + interval '1 day')",
      [orgId, member2.id, sha256Hex(member2Token)],
    );
  });
});

test.after(async () => {
  if (storefront) await storefront.close();
  if (ctx) await teardownTestDb(ctx);
});

test("admin pages: scheduler, notifications and roles pages render for the owner", { skip: !hasDb && skipReason }, async () => {
  for (const [path, heading] of [["/admin/scheduler", "Scheduler"], ["/admin/notifications", "Notifications"], ["/admin/roles", "Roles"]]) {
    const res = await asOwner(path);
    assert.equal(res.status, 200, `${path} renders`);
    assert.ok(res.body.includes(heading), `${path} shows its heading`);
  }
  const scheduler = await asOwner("/admin/scheduler");
  assert.ok(scheduler.body.includes("There is no in-repo scheduler"), "scheduler page states there is no running scheduler");
  assert.ok(scheduler.body.includes("notification_flush"), "scheduler page lists the jobs");
  const notifications = await asOwner("/admin/notifications");
  assert.ok(notifications.body.includes("not connected"), "notifications page reports the email provider as not connected");
});

test("admin pages: owner runs a scheduler job from the page and the run is recorded", { skip: !hasDb && skipReason }, async () => {
  const res = await asOwner("/admin/scheduler/run", "POST", { job: "notification_flush" });
  assert.equal(res.status, 200, "run-now returns the scheduler page");
  assert.ok(res.body.includes("notification_flush: succeeded"), "run-now reports success");
  const runs = await asOrg(ctx.app, orgId, async (c) => {
    const { rows } = await c.query("SELECT job, status FROM scheduler_runs WHERE org_id = $1", [orgId]);
    return rows;
  });
  assert.deepEqual(runs, [{ job: "notification_flush", status: "succeeded" }], "one succeeded run record");
});

test("admin pages: owner connects a notification provider with a vault:// ref; plaintext is refused", { skip: !hasDb && skipReason }, async () => {
  const plain = await asOwner("/admin/notifications/providers", "POST", { channel: "email", provider: "email", auth_ref: "sk-live-plaintext" });
  assert.equal(plain.status, 200, "plaintext refusal returns the page, not a redirect");
  assert.ok(plain.body.includes("plaintext"), "plaintext refusal names the problem");
  const connected = await asOwner("/admin/notifications/providers", "POST", { channel: "email", provider: "email", auth_ref: "vault://notifications/email" });
  assert.equal(connected.status, 303, "vault:// connect redirects");
  assert.equal(connected.location, "/admin/notifications");
  const row = await asOrg(ctx.app, orgId, async (c) => {
    const { rows: [r] } = await c.query("SELECT status, auth_ref FROM notification_providers WHERE org_id = $1 AND channel = 'email'", [orgId]);
    return r;
  });
  assert.equal(row.status, "connected");
  assert.equal(row.auth_ref, "vault://notifications/email");
  const page = await asOwner("/admin/notifications");
  assert.ok(page.body.includes("connected"), "outbox page now reports the provider connected");
});

test("admin pages: owner creates a role, grants scheduler.run and assigns it — the member then passes the guard", { skip: !hasDb && skipReason }, async () => {
  const created = await asOwner("/admin/roles", "POST", { name: "Scheduler operator", description: "runs the scheduler" });
  assert.equal(created.status, 303, "role creation redirects");
  assert.equal(created.location, "/admin/roles");
  const roleId = await asOrg(ctx.app, orgId, async (c) => {
    const { rows: [r] } = await c.query("SELECT id FROM owner_roles WHERE org_id = $1 AND name = 'Scheduler operator'", [orgId]);
    return r.id;
  });
  const deniedBefore = await asMember("/admin/scheduler/run", "POST", { job: "stale_outbox_probe" });
  assert.equal(deniedBefore.status, 403, "member without the permission is refused first");
  const granted = await asOwner(`/admin/roles/${roleId}/permissions`, "POST", { permission: "scheduler.run" });
  assert.equal(granted.status, 303, "grant redirects");
  const assigned = await asOwner(`/admin/roles/${roleId}/assign`, "POST", { member_id: memberId });
  assert.equal(assigned.status, 303, "assign redirects");
  const allowed = await asMember("/admin/scheduler/run", "POST", { job: "stale_outbox_probe" });
  assert.equal(allowed.status, 200, "member with the granted role passes the guard");
  assert.ok(allowed.body.includes("stale_outbox_probe: succeeded"), "member's run succeeds");
  const rolesPage = await asMember("/admin/roles");
  assert.equal(rolesPage.status, 200, "roles page is readable by a session holder");
  assert.ok(rolesPage.body.includes("Scheduler operator"), "roles page lists the new role");
});

test("admin pages: RBAC enforcement — an unprivileged member gets 403 on guarded POSTs, the owner passes", { skip: !hasDb && skipReason }, async () => {
  // member2 has no roles at all, so every guarded POST must refuse them.
  const denied = [
    await asMember2("/admin/ads/hub/providers", "POST", { store_id: storeId, provider: "test", auth_ref: "vault://ads/test" }),
    await asMember2("/admin/refunds/issue", "POST", { order_number: "ORD-000001", amount: "10.00", reason: "test" }),
    await asMember2(`/admin/ai/approvals/${randomUUID()}/decide`, "POST", { decision: "approved" }),
    await asMember2("/admin/scheduler/run", "POST", { job: "notification_flush" }),
    await asMember2("/admin/notifications/providers", "POST", { channel: "email", provider: "email", auth_ref: "vault://notifications/email" }),
    await asMember2("/admin/roles", "POST", { name: "Should not exist" }),
  ];
  for (const res of denied) assert.equal(res.status, 403, "unprivileged member is refused");
  // The owner passes the same guards (the writes themselves may fail
  // on missing records — the point is they are not 403s).
  const ownerRefund = await asOwner("/admin/refunds/issue", "POST", { order_number: "ORD-000001", amount: "10.00", reason: "test" });
  assert.notEqual(ownerRefund.status, 403, "owner passes the refunds guard");
  const ownerDecide = await asOwner(`/admin/ai/approvals/${randomUUID()}/decide`, "POST", { decision: "approved" });
  assert.notEqual(ownerDecide.status, 403, "owner passes the approvals guard");
  const ownerAds = await asOwner("/admin/ads/hub/providers", "POST", { store_id: storeId, provider: "test", auth_ref: "vault://ads/test" });
  assert.equal(ownerAds.status, 303, "owner connects the test ads provider");
  const roles = await asOrg(ctx.app, orgId, async (c) => {
    const { rows } = await c.query("SELECT name FROM owner_roles WHERE org_id = $1 AND name = 'Should not exist'", [orgId]);
    return rows;
  });
  assert.equal(roles.length, 0, "the refused role creation wrote nothing");
});
