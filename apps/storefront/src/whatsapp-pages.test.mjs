// Real-HTTP tests for the Wave 0072 WhatsApp admin page: provider
// status, template registry, message queue, opt-ins, funnel rules +
// events, festival campaigns, and RBAC (whatsapp.manage /
// whatsapp.send) on every POST.
//
//   TEST_DATABASE_URL=postgres://commerce_test:commerce_test@localhost:5432/commerce_test_wa_c npm test -- apps/storefront/src/whatsapp-pages.test.mjs
// Test files run serially because every file resets the same disposable database.
// DO NOT run concurrently with other DB-backed suites: setupTestDb drops every table.
//
// Dependency note (resolved during this build): Builder A landed
// migration 0072 (wa_* tables) and whatsapp.mjs mid-build, so the
// tests below run against the REAL migration and the REAL engine —
// no test fixture tables, no invented sends. The test provider
// records only; nothing here ever claims a live delivery.
import test from "node:test";
import { createCsrfToken } from "./csrf.mjs";
import assert from "node:assert/strict";
import http from "node:http";
import { randomUUID } from "node:crypto";
import { createStorefrontServer } from "./server.mjs";
import { setupTestDb, teardownTestDb, asOrg, hasDb, skipReason } from "../../../packages/commerce-core/src/db-setup.mjs";
import { sha256Hex } from "../../api/src/auth.mjs";

process.env.CSRF_SECRET = "wave-0072-test-secret-do-not-use-in-production";

let ctx;
let storefront;
let port;
const HOST = "wave-0072.example.test";
let orgId;
let ownerToken;
let memberToken;
let memberId;
let member2Token;
let storeId;

const jar = {};
function request({ method = "GET", path, extraCookie, body, noCsrf = false, noCookie = false }) {
  const cookies = noCookie ? {} : { ...jar };
  if (extraCookie) {
    const [k, v] = extraCookie.split("=", 2);
    cookies[k] = v;
  }
  const headers = { host: HOST };
  const cookieHeader = Object.entries(cookies).map(([k, v]) => `${k}=${v}`).join("; ");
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
    await c.query("INSERT INTO organizations (id, slug, name) VALUES ($1, $2, $3)", [orgId, "wave-0072-org", "Wave 0072 Org"]);
    const { rows: [brand] } = await c.query("INSERT INTO brands (org_id, slug, name) VALUES ($1, 'wave-0072-brand', 'Wave 0072 Brand') RETURNING id", [orgId]);
    const { rows: [store] } = await c.query(
      "INSERT INTO stores (org_id, brand_id, slug, name, default_currency, default_country) VALUES ($1, $2, $3, $4, 'USD', 'US') RETURNING id",
      [orgId, brand.id, "wave-0072-store", "Wave 0072 Store"],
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

test("whatsapp page: renders all sections for the owner", { skip: !hasDb && skipReason }, async () => {
  const res = await asOwner("/admin/whatsapp");
  assert.equal(res.status, 200, "page renders");
  for (const heading of ["WhatsApp", "Provider status", "Templates", "Message queue", "Opt-ins", "Funnel rules", "Recent funnel events", "Festival campaigns", "Test send"]) {
    assert.ok(res.body.includes(heading), `page shows '${heading}'`);
  }
  for (const template of ["order_confirm", "shipping_update", "cart_recovery", "festival_reengage"]) {
    assert.ok(res.body.includes(template), `template registry lists ${template}`);
  }
  assert.ok(!res.body.includes("price_drop"), "price-drop alerts are not in the registry");
  assert.ok(res.body.includes("not connected"), "provider status is honestly not connected");
  assert.ok(res.body.includes('href="/admin/whatsapp"'), "ADMIN_NAV links the WhatsApp page");
  assert.ok(res.body.includes("never actually sends"), "test provider honesty is stated");
});

test("whatsapp page: no session gets the generic 404", { skip: !hasDb && skipReason }, async () => {
  const res = await request({ path: "/admin/whatsapp", noCookie: true });
  assert.equal(res.status, 404, "no session is a 404, not a leak");
});

test("whatsapp page: POST without csrf is 403", { skip: !hasDb && skipReason }, async () => {
  const res = await request({ method: "POST", path: "/admin/whatsapp/optins", body: { phone: "+14155550123", store_id: storeId }, extraCookie: `owner_token=${ownerToken}`, noCsrf: true });
  assert.equal(res.status, 403, "missing csrf token is refused");
});

test("whatsapp page: POST without the permission is 403 (never 404)", { skip: !hasDb && skipReason }, async () => {
  // member2 has no roles at all.
  const denied = [
    await asMember2("/admin/whatsapp/optins", "POST", { phone: "+14155550123", store_id: storeId }),
    await asMember2("/admin/whatsapp/optout", "POST", { phone: "+14155550123", store_id: storeId }),
    await asMember2("/admin/whatsapp/funnels", "POST", { keyword: "STORE", dm_template: "cart_recovery", store_id: storeId }),
    await asMember2("/admin/whatsapp/campaigns", "POST", { store_id: storeId }),
    await asMember2("/admin/whatsapp/test-send", "POST", { template: "order_confirm", phone: "+14155550123", store_id: storeId }),
    await asMember2("/admin/whatsapp/providers", "POST", { provider: "whatsapp", auth_ref: "vault://notifications/whatsapp" }),
  ];
  for (const res of denied) assert.equal(res.status, 403, "unprivileged member is refused");
  const rows = await asOrg(ctx.app, orgId, async (c) => {
    const { rows } = await c.query("SELECT phone FROM wa_optins WHERE org_id = $1", [orgId]);
    return rows;
  });
  assert.equal(rows.length, 0, "the refused opt-in wrote nothing");
});

test("whatsapp page: plaintext auth_ref is refused, never stored; vault:// connects", { skip: !hasDb && skipReason }, async () => {
  const plain = await asOwner("/admin/whatsapp/providers", "POST", { provider: "whatsapp", auth_ref: "sk-live-plaintext" });
  assert.equal(plain.status, 200, "plaintext refusal returns the page, not a redirect");
  assert.ok(plain.body.includes("plaintext"), "plaintext refusal names the problem");
  const none = await asOrg(ctx.app, orgId, async (c) => {
    const { rows } = await c.query("SELECT id FROM notification_providers WHERE org_id = $1 AND channel = 'whatsapp'", [orgId]);
    return rows;
  });
  assert.equal(none.length, 0, "no provider row was stored for the plaintext attempt");
  const connected = await asOwner("/admin/whatsapp/providers", "POST", { provider: "whatsapp", auth_ref: "vault://notifications/whatsapp" });
  assert.equal(connected.status, 303, "vault:// connect redirects");
  assert.equal(connected.location, "/admin/whatsapp");
  const row = await asOrg(ctx.app, orgId, async (c) => {
    const { rows: [r] } = await c.query("SELECT status, auth_ref FROM notification_providers WHERE org_id = $1 AND channel = 'whatsapp'", [orgId]);
    return r;
  });
  assert.equal(row.status, "connected");
  assert.equal(row.auth_ref, "vault://notifications/whatsapp");
  const page = await asOwner("/admin/whatsapp");
  assert.ok(page.body.includes("connected"), "page now reports the WhatsApp provider connected");
});

test("whatsapp page: opt-in POST creates the row; bad phone is refused; opt-out flips it", { skip: !hasDb && skipReason }, async () => {
  const bad = await asOwner("/admin/whatsapp/optins", "POST", { phone: "4155550123", store_id: storeId });
  assert.equal(bad.status, 200, "non-E.164 phone returns the page, not a redirect");
  assert.ok(bad.body.includes("E.164"), "non-E.164 refusal names the format");
  const created = await asOwner("/admin/whatsapp/optins", "POST", { phone: "+14155550123", store_id: storeId });
  assert.equal(created.status, 303, "opt-in redirects");
  assert.equal(created.location, "/admin/whatsapp");
  const row = await asOrg(ctx.app, orgId, async (c) => {
    const { rows: [r] } = await c.query("SELECT phone, status FROM wa_optins WHERE org_id = $1 AND phone = '+14155550123'", [orgId]);
    return r;
  });
  assert.equal(row.status, "opted_in", "opt-in row is opted_in");
  const page = await asOwner("/admin/whatsapp");
  assert.ok(page.body.includes("+14155550123"), "page lists the opted-in phone");
  const optedOut = await asOwner("/admin/whatsapp/optout", "POST", { phone: "+14155550123", store_id: storeId });
  assert.equal(optedOut.status, 303, "opt-out redirects");
  const flipped = await asOrg(ctx.app, orgId, async (c) => {
    const { rows: [r] } = await c.query("SELECT status FROM wa_optins WHERE org_id = $1 AND phone = '+14155550123'", [orgId]);
    return r;
  });
  assert.equal(flipped.status, "opted_out", "opt-out flips the row to opted_out");
  // Re-opt-in for the test-send tests below.
  await asOwner("/admin/whatsapp/optins", "POST", { phone: "+14155550123", store_id: storeId });
});

test("whatsapp page: funnel create + toggle work", { skip: !hasDb && skipReason }, async () => {
  const created = await asOwner("/admin/whatsapp/funnels", "POST", { keyword: "store", dm_template: "cart_recovery", link: "https://example.com/s", store_id: storeId });
  assert.equal(created.status, 303, "funnel create redirects");
  assert.equal(created.location, "/admin/whatsapp");
  const funnel = await asOrg(ctx.app, orgId, async (c) => {
    const { rows: [r] } = await c.query("SELECT id, keyword, dm_template, active FROM wa_funnels WHERE org_id = $1 AND keyword = 'store'", [orgId]);
    return r;
  });
  assert.equal(funnel.dm_template, "cart_recovery");
  assert.equal(funnel.active, true, "new funnel rule starts active");
  const toggled = await asOwner(`/admin/whatsapp/funnels/${funnel.id}/toggle`, "POST", {});
  assert.equal(toggled.status, 303, "toggle redirects");
  const after = await asOrg(ctx.app, orgId, async (c) => {
    const { rows: [r] } = await c.query("SELECT active FROM wa_funnels WHERE id = $1", [funnel.id]);
    return r;
  });
  assert.equal(after.active, false, "toggle deactivates the rule");
  const page = await asOwner("/admin/whatsapp");
  assert.ok(page.body.includes("store"), "page lists the funnel rule");
});

test("whatsapp page: campaign draft cannot run without approval", { skip: !hasDb && skipReason }, async () => {
  const created = await asOwner("/admin/whatsapp/campaigns", "POST", { store_id: storeId, festival_name: "Diwali" });
  assert.equal(created.status, 303, "campaign create redirects");
  const campaign = await asOrg(ctx.app, orgId, async (c) => {
    const { rows: [r] } = await c.query("SELECT id, kind, festival_name, template, status FROM wa_campaigns WHERE org_id = $1 ORDER BY created_at DESC LIMIT 1", [orgId]);
    return r;
  });
  assert.equal(campaign.kind, "festival_reengage");
  assert.equal(campaign.festival_name, "Diwali");
  assert.equal(campaign.template, "festival_reengage");
  assert.equal(campaign.status, "draft", "new campaign is a draft");
  const run = await asOwner(`/admin/whatsapp/campaigns/${campaign.id}/run`, "POST", {});
  assert.equal(run.status, 200, "unapproved run returns the page, not a redirect");
  assert.ok(run.body.includes("approved"), "unapproved run names the approval gate");
});

test("whatsapp page: test send is utility-only, opt-in-only, and queues with no transport — never a live send", { skip: !hasDb && skipReason }, async () => {
  const marketing = await asOwner("/admin/whatsapp/test-send", "POST", { template: "festival_reengage", phone: "+14155550123", store_id: storeId, reference: "Diwali" });
  assert.equal(marketing.status, 200, "marketing template returns the page, not a redirect");
  assert.ok(marketing.body.includes("utility"), "marketing template refusal names the utility-only rule");
  const noOptin = await asOwner("/admin/whatsapp/test-send", "POST", { template: "order_confirm", phone: "+19998887777", store_id: storeId, reference: "ORD-1" });
  assert.equal(noOptin.status, 200, "non-opted-in phone returns the page");
  assert.ok(noOptin.body.includes("opt-in") || noOptin.body.includes("opted-in"), "non-opted-in refusal names the opt-in gate");
  // Opted-in phone + utility template: the engine queues the
  // message on the test provider — recorded, never sent.
  const sent = await asOwner("/admin/whatsapp/test-send", "POST", { template: "order_confirm", phone: "+14155550123", store_id: storeId, reference: "ORD-1" });
  assert.equal(sent.status, 303, "test send redirects");
  assert.equal(sent.location, "/admin/whatsapp");
  const row = await asOrg(ctx.app, orgId, async (c) => {
    const { rows: [r] } = await c.query("SELECT template, class, provider, status, reason, cost_minor FROM wa_messages WHERE org_id = $1 AND phone = '+14155550123'", [orgId]);
    return r;
  });
  assert.equal(row.template, "order_confirm");
  assert.equal(row.class, "utility");
  assert.equal(row.provider, "whatsapp", "the vault:// whatsapp provider is connected, so the message is queued under it");
  assert.equal(row.status, "queued");
  assert.equal(row.reason, "whatsapp_provider_no_transport", "connected whatsapp provider, no transport built — stays queued, never sent");
  assert.equal(row.cost_minor, null, "cost stays NULL — never guessed, never zero");
  // Same inputs again: deduped on the idempotency key, no second row.
  const repeat = await asOwner("/admin/whatsapp/test-send", "POST", { template: "order_confirm", phone: "+14155550123", store_id: storeId, reference: "ORD-1" });
  assert.equal(repeat.status, 303, "repeat test send redirects");
  const count = await asOrg(ctx.app, orgId, async (c) => {
    const { rows: [r] } = await c.query("SELECT COUNT(*)::int AS n FROM wa_messages WHERE org_id = $1 AND phone = '+14155550123'", [orgId]);
    return r.n;
  });
  assert.equal(count, 1, "the repeat send deduped — still one message row");
});

test("whatsapp page: queued message + funnel event render with status and reason", { skip: !hasDb && skipReason }, async () => {
  await asOrg(ctx.app, orgId, async (c) => {
    await c.query(
      "INSERT INTO wa_messages (org_id, store_id, phone, template, class, provider, status, reason, cost_minor, idempotency_key) VALUES ($1, $2, '+14155550123', 'cart_recovery', 'utility', 'test', 'skipped', 'test_provider_no_charge', NULL, $3)",
      [orgId, storeId, `wa-test-${randomUUID()}`],
    );
    const { rows: [funnel] } = await c.query(
      "INSERT INTO wa_funnels (org_id, store_id, keyword, dm_template, link, active) VALUES ($1, $2, 'deal', 'cart_recovery', NULL, true) RETURNING id",
      [orgId, storeId],
    );
    await c.query(
      "INSERT INTO wa_funnel_events (org_id, funnel_id, comment_ref, matched, dm_status, reason) VALUES ($1, $2, 'ig-comment-1', true, 'needs_optin', 'no opt-in for commenter')",
      [orgId, funnel.id],
    );
  });
  const page = await asOwner("/admin/whatsapp");
  assert.equal(page.status, 200);
  assert.ok(page.body.includes("cart_recovery"), "page lists the queued message");
  assert.ok(page.body.includes("test_provider_no_charge"), "page shows the skip reason, not a fabricated send");
  assert.ok(page.body.includes("unknown"), "null cost renders as unknown, never zero");
  assert.ok(page.body.includes("needs_optin"), "page shows the funnel event dm_status");
});

test("whatsapp page: granting whatsapp.manage + whatsapp.send lets a member through the guards", { skip: !hasDb && skipReason }, async () => {
  const created = await asOwner("/admin/roles", "POST", { name: "WhatsApp operator", description: "manages WhatsApp" });
  assert.equal(created.status, 303, "role creation redirects");
  const roleId = await asOrg(ctx.app, orgId, async (c) => {
    const { rows: [r] } = await c.query("SELECT id FROM owner_roles WHERE org_id = $1 AND name = 'WhatsApp operator'", [orgId]);
    return r.id;
  });
  const deniedBefore = await asMember("/admin/whatsapp/optins", "POST", { phone: "+14155550099", store_id: storeId });
  assert.equal(deniedBefore.status, 403, "member without the permission is refused first");
  for (const permission of ["whatsapp.manage", "whatsapp.send"]) {
    const granted = await asOwner(`/admin/roles/${roleId}/permissions`, "POST", { permission });
    assert.equal(granted.status, 303, `granting ${permission} redirects`);
  }
  const assigned = await asOwner(`/admin/roles/${roleId}/assign`, "POST", { member_id: memberId });
  assert.equal(assigned.status, 303, "assign redirects");
  const allowed = await asMember("/admin/whatsapp/optins", "POST", { phone: "+14155550099", store_id: storeId });
  assert.equal(allowed.status, 303, "member with whatsapp.manage passes the guard");
  const row = await asOrg(ctx.app, orgId, async (c) => {
    const { rows: [r] } = await c.query("SELECT status FROM wa_optins WHERE org_id = $1 AND phone = '+14155550099'", [orgId]);
    return r;
  });
  assert.equal(row.status, "opted_in", "member's opt-in wrote");
  // The same member passes the whatsapp.send guard too — the
  // test send then queues via the test provider (never a 403).
  const send = await asMember("/admin/whatsapp/test-send", "POST", { template: "order_confirm", phone: "+14155550099", store_id: storeId, reference: "ORD-9" });
  assert.equal(send.status, 303, "member with whatsapp.send passes the guard and the test send queues");
  const sentRow = await asOrg(ctx.app, orgId, async (c) => {
    const { rows: [r] } = await c.query("SELECT provider, status, reason FROM wa_messages WHERE org_id = $1 AND phone = '+14155550099'", [orgId]);
    return r;
  });
  assert.equal(sentRow.provider, "whatsapp");
  assert.equal(sentRow.status, "queued");
  assert.equal(sentRow.reason, "whatsapp_provider_no_transport");
  const rolesPage = await asMember("/admin/roles");
  assert.ok(rolesPage.body.includes("whatsapp.manage"), "roles page lists the new permission");
  assert.ok(rolesPage.body.includes("whatsapp.send"), "roles page lists the new send permission");
});
