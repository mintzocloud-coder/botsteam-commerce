import test from "node:test";
import { createCsrfToken } from "./csrf.mjs";
import assert from "node:assert/strict";
import http from "node:http";
import { randomUUID, randomBytes } from "node:crypto";
import { createStorefrontServer } from "./server.mjs";
import { setupTestDb, teardownTestDb, asOrg, hasDb, skipReason } from "../../../packages/commerce-core/src/db-setup.mjs";
import { createOpportunity, createActionPlan, requestApproval, createAlert } from "../../../packages/commerce-core/src/ai-manager.mjs";
import { sha256Hex } from "../../api/src/auth.mjs";

// Real-HTTP tests for the Phase 4 v1 AI Business Manager admin
// surface (/admin/ai). The engine is covered in
// ai-manager.test.mjs; this file proves the command center
// renders, a policy saves over HTTP, and an approval can be
// decided over HTTP. Test files run serially (--test-concurrency=1)
// because every file resets the same disposable database.

let ctx;
let storefront;
let port;
process.env.CSRF_SECRET = "test-csrf-secret";

const HOST = "ai-manager.example.test";
let orgId;
let ownerToken;
let approvalId;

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
    // P8-02: admin POSTs carry the session-bound CSRF token.
    const params = new URLSearchParams(body ?? "");
    params.set("csrf_token", createCsrfToken(cookies.owner_token, process.env.CSRF_SECRET));
    payload = params.toString();
    headers["content-type"] = "application/x-www-form-urlencoded";
    headers["content-length"] = Buffer.byteLength(payload);
  } else if (body) {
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

const asAdminPath = (path, method = "GET", body = null) => request({ method, path, body, extraCookie: `owner_token=${ownerToken}` });

test.before(async () => {
  if (!hasDb) return;
  ctx = await setupTestDb();
  orgId = randomUUID();
  await asOrg(ctx.app, orgId, async (c) => {
    await c.query("INSERT INTO organizations (id, slug, name) VALUES ($1, $2, $3)", [orgId, "ai-admin-org", "AI Admin Org"]);
    const { rows: [brand] } = await c.query("INSERT INTO brands (org_id, slug, name) VALUES ($1, $2, $3) RETURNING id", [orgId, "ai-admin-brand", "AI Admin Brand"]);
    const { rows: [store] } = await c.query(
      "INSERT INTO stores (org_id, brand_id, slug, name, default_currency, default_country) VALUES ($1, $2, $3, $4, 'USD', 'US') RETURNING id",
      [orgId, brand.id, "ai-admin-store", "AI Admin Store"],
    );
    await c.query("INSERT INTO domains (store_id, hostname, is_primary, verified_at) VALUES ($1, $2, true, now())", [store.id, HOST]);
    await createOpportunity(c, orgId, { source: "radar", title: "Underpriced tee" });
    const approval = await requestApproval(c, orgId, { action: "set_price", risk: "high", summary: "Raise the tee price by 10%" });
    approvalId = approval.id;
    await createAlert(c, orgId, { trigger: "refund_spike", severity: "high", message: "Refunds spiked" });
    const { rows: [member] } = await c.query("INSERT INTO organization_members (org_id, user_id, role) VALUES ($1, $2, 'owner') RETURNING id", [orgId, randomUUID()]);
    ownerToken = randomBytes(32).toString("hex");
    await c.query("INSERT INTO owner_sessions (org_id, member_id, session_token_hash, expires_at) VALUES ($1, $2, $3, now() + interval '1 day')", [orgId, member.id, sha256Hex(ownerToken)]);
  });
  storefront = createStorefrontServer(ctx.app);
  port = await storefront.listen(0);
});

test.after(async () => {
  if (storefront) await storefront.close();
  if (ctx) await teardownTestDb(ctx);
});

test("ai manager: /admin/ai shows the command center with the opportunity, the pending approval and the alert", { skip: !hasDb && skipReason }, async () => {
  const page = await asAdminPath("/admin/ai");
  assert.equal(page.status, 200);
  assert.match(page.body, /Supervised Autonomy|not set/);
  assert.match(page.body, /Underpriced tee/);
  assert.match(page.body, /set_price/);
  assert.match(page.body, /Refunds spiked/);
});

test("ai manager: a policy saves over HTTP and an approval can be decided over HTTP", { skip: !hasDb && skipReason }, async () => {
  const saved = await asAdminPath("/admin/ai/policies", "POST", {
    authority_mode: "bounded_autonomy",
    margin_floor_bps: "2000",
    daily_ad_budget_minor: "10000",
    price_min_bps: "0",
    price_max_bps: "15000",
    approved_suppliers: "",
    allowed_regions: "US, GB",
  });
  assert.equal(saved.status, 303);
  assert.equal(saved.location, "/admin/ai/policies?saved=1");
  const page = await asAdminPath("/admin/ai/policies?saved=1");
  assert.equal(page.status, 200);
  assert.match(page.body, /bounded_autonomy/);
  assert.match(page.body, /Policy saved/);
  const decided = await asAdminPath(`/admin/ai/approvals/${approvalId}/decide`, "POST", { decision: "approved" });
  assert.equal(decided.status, 303);
  assert.equal(decided.location, "/admin/ai");
  const center = await asAdminPath("/admin/ai");
  assert.equal(center.status, 200);
  assert.doesNotMatch(center.body, /set_price/);
});
