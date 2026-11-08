import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { randomUUID, randomBytes } from "node:crypto";
import { createStorefrontServer } from "./server.mjs";
import { createApiServer } from "../../api/src/server.mjs";
import { setupTestDb, teardownTestDb, asOrg, hasDb, skipReason } from "../../../packages/commerce-core/src/db-setup.mjs";
import { sha256Hex } from "../../api/src/auth.mjs";
import { suspendTenant } from "../../../packages/commerce-core/src/p2.mjs";

// Wave 0064 — suspension enforcement wiring proof (integration,
// coordinator-owned): assertTenantActive is enforced in all three
// request paths, with the named error at each surface.
//   * API: suspended tenant -> 403 {"error": {"code": "tenant_suspended"}}
//   * Storefront (public): suspended tenant -> 403 "temporarily unavailable"
//   * Storefront preview (owner, read-only): still 200 — the owner can
//     still see their own store while it is suspended.
//   * Admin: suspended tenant -> 403 "Account suspended"
//   * Admin export route: still 200 — the owner's data stays readable
//     for export.
//   TEST_DATABASE_URL=postgres://commerce_test:commerce_test@localhost:5432/commerce_test \
//     node --test --test-concurrency=1 src/suspension-enforcement.test.mjs

let ctx;
let storefront;
let sfPort;
let api;
let apiPort;
let orgId;
let storeId;
let tenantId;
let ownerToken;

const HOST = "susp.example.test";
process.env.CSRF_SECRET = "test-csrf-secret-suspension";

function sfRequest({ method = "GET", path, host = HOST, cookie = null }) {
  const headers = { host };
  if (cookie) headers.cookie = cookie;
  return new Promise((resolve, reject) => {
    const req = http.request({ hostname: "127.0.0.1", port: sfPort, path, method, headers }, (res) => {
      let data = "";
      res.on("data", (chunk) => (data += chunk));
      res.on("end", () => resolve({ status: res.statusCode, body: data }));
    });
    req.on("error", reject);
    req.end();
  });
}

function apiRequest({ method = "GET", path, token = null }) {
  const headers = {};
  if (token) headers.authorization = `Bearer ${token}`;
  return new Promise((resolve, reject) => {
    const req = http.request({ hostname: "127.0.0.1", port: apiPort, path, method, headers }, (res) => {
      let data = "";
      res.on("data", (chunk) => (data += chunk));
      res.on("end", () => resolve({ status: res.statusCode, body: data }));
    });
    req.on("error", reject);
    req.end();
  });
}

async function setTenantStatus(status) {
  await asOrg(ctx.app, orgId, async (c) => {
    await c.query("UPDATE p2_tenants SET status = $1 WHERE id = $2", [status, tenantId]);
  });
}

async function suspend() {
  await asOrg(ctx.app, orgId, async (c) => {
    await suspendTenant(c, orgId, { tenantId });
  });
}

test.before(async () => {
  if (!hasDb) return;
  ctx = await setupTestDb();
  orgId = randomUUID();
  await asOrg(ctx.app, orgId, async (c) => {
    await c.query("INSERT INTO organizations (id, slug, name) VALUES ($1, $2, $3)", [orgId, "susp-org", "Suspension Org"]);
    const { rows: [brand] } = await c.query("INSERT INTO brands (org_id, slug, name) VALUES ($1, $2, $3) RETURNING id", [orgId, "susp-brand", "Suspension Brand"]);
    const { rows: [store] } = await c.query(
      "INSERT INTO stores (org_id, brand_id, slug, name, default_currency) VALUES ($1, $2, $3, $4, 'INR') RETURNING id",
      [orgId, brand.id, "susp-store", "Suspension Store"],
    );
    storeId = store.id;
    await c.query("INSERT INTO domains (store_id, hostname, is_primary, verified_at) VALUES ($1, $2, true, now())", [store.id, HOST]);
    const { rows: [product] } = await c.query("INSERT INTO products (store_id, slug, name, status) VALUES ($1, $2, $3, 'active') RETURNING id", [store.id, "gamma", "Gamma"]);
    await c.query("INSERT INTO product_variants (product_id, sku, price_minor, currency, status) VALUES ($1, $2, 1999, 'INR', 'active')", [product.id, "GAMMA-1"]);
    const { rows: [member] } = await c.query("INSERT INTO organization_members (org_id, user_id, role) VALUES ($1, $2, 'owner') RETURNING id", [orgId, randomUUID()]);
    ownerToken = randomBytes(32).toString("hex");
    await c.query("INSERT INTO owner_sessions (org_id, member_id, session_token_hash, expires_at) VALUES ($1, $2, $3, now() + interval '1 day')", [orgId, member.id, sha256Hex(ownerToken)]);
    // Tenant, seeded directly (same shape provisionTenant writes).
    const { rows: [tenant] } = await c.query(
      "INSERT INTO p2_tenants (org_id, slug, plan, status) VALUES ($1, $2, 'starter', 'active') RETURNING id",
      [orgId, "susp-tenant"],
    );
    tenantId = tenant.id;
    await c.query(
      "INSERT INTO p2_tenant_limits (org_id, tenant_id, max_stores, max_products, max_orders_month, max_api_keys, max_api_calls_day) VALUES ($1, $2, 5, 100, 100, 5, 10000)",
      [orgId, tenant.id],
    );
  });
  storefront = createStorefrontServer(ctx.app);
  sfPort = await storefront.listen(0);
  api = createApiServer(ctx.app);
  const address = await api.listen(0);
  apiPort = address.port;
});

test.after(async () => {
  await storefront?.close();
  await api?.close();
  if (ctx) await teardownTestDb(ctx);
});

test("API: active tenant lists products (200); suspended tenant refuses with 403 tenant_suspended", { skip: !hasDb && skipReason }, async () => {
  const ok = await apiRequest({ path: `/v1/stores/${storeId}/products`, token: ownerToken });
  assert.equal(ok.status, 200, "an active tenant's API works");
  await suspend();
  try {
    const refused = await apiRequest({ path: `/v1/stores/${storeId}/products`, token: ownerToken });
    assert.equal(refused.status, 403, "a suspended tenant's API refuses");
    assert.equal(JSON.parse(refused.body).error.code, "tenant_suspended", "the refusal names tenant_suspended");
  } finally {
    await setTenantStatus("active");
  }
  const back = await apiRequest({ path: `/v1/stores/${storeId}/products`, token: ownerToken });
  assert.equal(back.status, 200, "reactivation restores the API");
});

test("storefront: active tenant renders (200); suspended tenant refuses with a 403 page; owner preview still renders", { skip: !hasDb && skipReason }, async () => {
  const ok = await sfRequest({ path: "/" });
  assert.equal(ok.status, 200, "an active tenant's storefront renders");
  await suspend();
  try {
    const refused = await sfRequest({ path: "/" });
    assert.equal(refused.status, 403, "a suspended tenant's public storefront refuses");
    assert.match(refused.body, /temporarily unavailable/, "the refusal page names the suspension");
    const preview = await sfRequest({ path: `/preview/${storeId}`, cookie: `owner_token=${ownerToken}` });
    assert.equal(preview.status, 200, "owner preview stays open while suspended");
  } finally {
    await setTenantStatus("active");
  }
});

test("admin: suspended tenant refuses with 403 on /admin, but the export route stays open", { skip: !hasDb && skipReason }, async () => {
  const ok = await sfRequest({ path: "/admin", cookie: `owner_token=${ownerToken}` });
  assert.equal(ok.status, 200, "an active tenant's admin renders");
  await suspend();
  try {
    const refused = await sfRequest({ path: "/admin", cookie: `owner_token=${ownerToken}` });
    assert.equal(refused.status, 403, "a suspended tenant's admin refuses");
    assert.match(refused.body, /Account suspended/, "the refusal names the suspension");
    const exported = await sfRequest({ path: "/admin/analytics/export?format=csv", cookie: `owner_token=${ownerToken}` });
    assert.equal(exported.status, 200, "the export route stays open while suspended");
  } finally {
    await setTenantStatus("active");
  }
});
