// @botsteam-commerce/api — API-key auth + rate-limit wiring tests.
//
// Wave 0064. Real HTTP + real Postgres on the builder's own DB.
//   TEST_DATABASE_URL=postgres://commerce_test:commerce_test@localhost:5432/commerce_test_0064_apikeys \
//     node --test --test-concurrency=1 src/api-keys.test.mjs
//
// Live Bearer sk_... resolution works over the plain pool:
// migration 0064 (integration fix) adds the resolve_api_key()
// SECURITY DEFINER function and leaves api_keys RLS ENABLED but NOT
// forced, so the hash lookup needs no org context. The tests below
// call resolveAuth on ctx.app directly — no org-scoped facade.
import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { setupTestDb, teardownTestDb, asOrg, hasDb, skipReason } from "../../../packages/commerce-core/src/db-setup.mjs";
import { issueApiKey, revokeApiKey, recordApiKeyCall, resetApiKeyRateLimitState, utcToday } from "../../../packages/commerce-core/src/api-keys.mjs";
import { createApiServer } from "./server.mjs";
import { resolveAuth, requireKind } from "./auth.mjs";
import { ROUTES, enforceApiKeyLimits, resetRateLimitState, UNAUTHENTICATED_PER_MINUTE } from "./router.mjs";

let ctx;
let api;
let base;
let orgA;
let storeA;

test.before(async () => {
  if (!hasDb) return;
  ctx = await setupTestDb();
  api = createApiServer(ctx.app);
  const address = await api.listen(0);
  base = `http://127.0.0.1:${address.port}`;
  orgA = randomUUID();
  await asOrg(ctx.app, orgA, async (c) => {
    await c.query("INSERT INTO organizations (id, slug, name) VALUES ($1, $2, $3)", [orgA, "apikey-api-a", "API Key API A Org"]);
    const { rows: [brand] } = await c.query("INSERT INTO brands (org_id, slug, name) VALUES ($1, $2, $3) RETURNING id", [orgA, "apikey-api-a-brand", "API Key API A Brand"]);
    const { rows: [store] } = await c.query("INSERT INTO stores (org_id, brand_id, slug, name, default_currency) VALUES ($1, $2, $3, $4, 'INR') RETURNING id", [orgA, brand.id, "apikey-api-a-store", "API Key API A Store"]);
    storeA = store.id;
    const { rows: [product] } = await c.query("INSERT INTO products (store_id, slug, name, status) VALUES ($1, $2, $3, 'active') RETURNING id", [storeA, "widget", "Widget"]);
    await c.query("INSERT INTO product_variants (product_id, sku, price_minor, currency, status) VALUES ($1, $2, 1999, 'INR', 'active') RETURNING id", [product.id, "WIDGET-1"]);
  });
});

test.after(async () => {
  if (api) await api.close();
  if (ctx) await teardownTestDb(ctx);
});

test.beforeEach(() => { resetRateLimitState(); });

async function issueKey(orgId, overrides = {}) {
  return asOrg(ctx.app, orgId, async (c) => issueApiKey(c, orgId, { name: "api test key", scopes: ["products.read"], ...overrides }));
}

test("resolveAuth resolves a live Bearer sk_... token to kind api_key over the plain pool (no org context); revoked/expired/unknown read as null", { skip: !hasDb && skipReason }, async () => {
  const good = await issueKey(orgA, { maxRequestsPerMinute: 60 });
  const expired = await issueKey(orgA, { expiresAt: new Date(Date.now() - 1000) });
  const revoked = await issueKey(orgA, {});
  await asOrg(ctx.app, orgA, async (c) => {
    await revokeApiKey(c, orgA, revoked.id);
  });
  // No org context anywhere in this call: resolveAuth discovers the
  // org from the key hash via resolve_api_key() (migration 0064).
  const auth = await resolveAuth(ctx.app, { headers: { authorization: `Bearer ${good.rawKey}` } });
  assert.deepEqual(auth, { kind: "api_key", keyId: good.id, orgId: orgA, scopes: ["products.read"], maxRequestsPerMinute: 60 });
  assert.equal(await resolveAuth(ctx.app, { headers: { authorization: "Bearer sk_00000000000000000000000000000000" } }), null, "an unknown key resolves to null");
  assert.equal(await resolveAuth(ctx.app, { headers: { authorization: `Bearer ${expired.rawKey}` } }), null, "an expired key resolves to null");
  assert.equal(await resolveAuth(ctx.app, { headers: { authorization: `Bearer ${revoked.rawKey}` } }), null, "a revoked key resolves to null");
  assert.equal(await resolveAuth(ctx.app, { headers: {} }), null, "no token resolves to null");
  // The successful resolution touched last_used_at.
  await asOrg(ctx.app, orgA, async (c) => {
    const { rows: [row] } = await c.query("SELECT last_used_at FROM api_keys WHERE id = $1", [good.id]);
    assert.ok(row.last_used_at, "last_used_at is stamped on a successful resolution");
  });
});

test("requireKind accepts api_key as a kind; owner/customer behaviour is unchanged", { skip: !hasDb && skipReason }, async () => {
  assert.deepEqual(requireKind({ kind: "api_key", keyId: "k", orgId: "o", scopes: [] }, ["api_key"]), { kind: "api_key", keyId: "k", orgId: "o", scopes: [] });
  assert.throws(() => requireKind({ kind: "api_key", keyId: "k", orgId: "o", scopes: [] }, ["owner"]), (err) => err.code === "forbidden");
  assert.throws(() => requireKind(null, ["api_key"]), (err) => err.code === "unauthenticated");
  assert.deepEqual(requireKind({ kind: "owner", memberId: "m", orgId: "o" }, ["owner", "customer"]), { kind: "owner", memberId: "m", orgId: "o" });
});

test("products list accepts api_key with products.read and refuses it without the scope", { skip: !hasDb && skipReason }, async () => {
  const route = ROUTES.find((r) => r.method === "GET" && r.path === "/v1/stores/:storeId/products");
  const allowed = await route.handler(ctx.app, { kind: "api_key", keyId: "k", orgId: orgA, scopes: ["products.*"], maxRequestsPerMinute: 60 }, { storeId: storeA }, {}, {}, null);
  assert.equal(allowed.status, 200, "an api_key with products.* lists products");
  assert.equal(allowed.body.products.length, 1, "the seeded product is listed");
  await assert.rejects(
    route.handler(ctx.app, { kind: "api_key", keyId: "k", orgId: orgA, scopes: ["orders.read"], maxRequestsPerMinute: 60 }, { storeId: storeA }, {}, {}, null),
    (err) => err.code === "api_key_scope_missing",
    "an api_key without products.read is refused with the scope code",
  );
  const owner = await route.handler(ctx.app, { kind: "owner", memberId: "m", orgId: orgA }, { storeId: storeA }, {}, {}, null);
  assert.equal(owner.status, 200, "owners still list products");
});

test("enforceApiKeyLimits: per-minute breach and daily-cap breach are 429s with Retry-After", { skip: !hasDb && skipReason }, async () => {
  // Per-minute: limit 2, two completed calls, the third check trips.
  const minuteKey = await issueKey(orgA, { maxRequestsPerMinute: 2 });
  const minuteAuth = { kind: "api_key", keyId: minuteKey.id, orgId: orgA, scopes: ["products.read"], maxRequestsPerMinute: 2 };
  await asOrg(ctx.app, orgA, async (c) => {
    await recordApiKeyCall(c, orgA, { keyId: minuteKey.id, date: utcToday() });
    await recordApiKeyCall(c, orgA, { keyId: minuteKey.id, date: utcToday() });
  });
  await assert.rejects(
    enforceApiKeyLimits(ctx.app, minuteAuth, null),
    (err) => err.code === "api_key_rate_limited" && err.status === 429 && Number.isInteger(err.retryAfterSeconds) && err.retryAfterSeconds >= 1,
    "the per-minute breach is a 429 with a Retry-After",
  );

  // Daily cap: tenant with max 3, three completed calls, the next check trips.
  const tenantOrg = randomUUID();
  await asOrg(ctx.app, tenantOrg, async (c) => {
    await c.query("INSERT INTO organizations (id, slug, name) VALUES ($1, $2, $3)", [tenantOrg, "apikey-cap-api", "Cap API Org"]);
    const { rows: [tenant] } = await c.query("INSERT INTO p2_tenants (org_id, slug, plan, status) VALUES ($1, $2, 'starter', 'active') RETURNING id", [tenantOrg, "apikey-cap-api-tenant"]);
    await c.query("INSERT INTO p2_tenant_limits (org_id, tenant_id, max_stores, max_products, max_orders_month, max_api_calls_day) VALUES ($1, $2, 1, 10, 10, 3)", [tenantOrg, tenant.id]);
  });
  const dailyKey = await issueKey(tenantOrg, { maxRequestsPerMinute: 1000 });
  const dailyAuth = { kind: "api_key", keyId: dailyKey.id, orgId: tenantOrg, scopes: ["products.read"], maxRequestsPerMinute: 1000 };
  await asOrg(ctx.app, tenantOrg, async (c) => {
    for (let i = 0; i < 3; i++) await recordApiKeyCall(c, tenantOrg, { keyId: dailyKey.id, date: utcToday() });
  });
  await assert.rejects(
    enforceApiKeyLimits(ctx.app, dailyAuth, null),
    (err) => err.code === "api_key_daily_cap_exceeded" && err.status === 429 && Number.isInteger(err.retryAfterSeconds) && err.retryAfterSeconds >= 1,
    "the daily-cap breach is a 429 with a Retry-After to next UTC midnight",
  );
});

test("unauthenticated /v1 requests are per-IP limited: 429 with Retry-After after the limit, /health stays open", { skip: !hasDb && skipReason }, async () => {
  assert.ok(Number.isInteger(UNAUTHENTICATED_PER_MINUTE) && UNAUTHENTICATED_PER_MINUTE > 0, "the unauthenticated limit is a positive integer");
  let lastStatus = null;
  let lastCode = null;
  let lastRetryAfter = null;
  for (let i = 0; i < UNAUTHENTICATED_PER_MINUTE + 1; i++) {
    const res = await fetch(`${base}/v1/stores`);
    lastStatus = res.status;
    lastRetryAfter = res.headers.get("retry-after");
    lastCode = (await res.json()).error?.code;
    if (i < UNAUTHENTICATED_PER_MINUTE) assert.equal(lastStatus, 401, `request ${i + 1} is an ordinary 401`);
  }
  assert.equal(lastStatus, 429, "the request past the limit is a 429");
  assert.equal(lastCode, "rate_limited", "the 429 carries the rate_limited code");
  assert.ok(Number.isInteger(Number(lastRetryAfter)) && Number(lastRetryAfter) >= 1, "the 429 carries a Retry-After header");
  const health = await fetch(`${base}/health`);
  assert.equal(health.status, 200, "/health is exempt from the unauthenticated limit");
});
