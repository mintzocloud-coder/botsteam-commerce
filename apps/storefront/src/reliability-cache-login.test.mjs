// Real-Postgres + real-HTTP tests for Wave 0066 wiring that lives
// in the servers: CDN cache headers (ETag + 304 + class-based
// max-age), the storefront POST /login + /signup per-IP gate, and
// the API /v1 durable rate limits.
//
//   TEST_DATABASE_URL=postgres://commerce_test:commerce_test@localhost:5432/commerce_test_66c node --test apps/storefront/src/reliability-cache-login.test.mjs
//
// Test files run serially because every file resets the same
// disposable database. DO NOT run concurrently with other
// DB-backed suites: setupTestDb drops every table.
import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { randomUUID } from "node:crypto";
import { setupTestDb, teardownTestDb, asOrg, hasDb, skipReason } from "../../../packages/commerce-core/src/db-setup.mjs";
import { createStorefrontServer } from "./server.mjs";
import { createApiServer } from "../../api/src/server.mjs";
import { saveCdnConfig } from "../../../packages/commerce-core/src/reliability-cdn.mjs";
import { blockKey } from "../../../packages/commerce-core/src/reliability-rate-limit.mjs";
import { issueApiKey } from "../../../packages/commerce-core/src/api-keys.mjs";

let ctx;
let storefront;
let storePort;
let api;
let apiAddress;
let orgId;
let storeId;
let apiKeyRaw;

const PRIMARY = "rel-cache.example.test";
let savedLoginLimit;
let savedIpLimit;
let savedApiKeyLimit;

test.before(async () => {
  if (!hasDb) return;
  ctx = await setupTestDb();
  savedLoginLimit = process.env.RELIABILITY_LOGIN_PER_MINUTE;
  savedIpLimit = process.env.RELIABILITY_IP_PER_MINUTE;
  savedApiKeyLimit = process.env.RELIABILITY_API_KEY_PER_MINUTE;
  process.env.RELIABILITY_LOGIN_PER_MINUTE = "3";
  process.env.RELIABILITY_IP_PER_MINUTE = "2";
  process.env.RELIABILITY_API_KEY_PER_MINUTE = "2";
  orgId = randomUUID();
  await asOrg(ctx.app, orgId, async (c) => {
    await c.query("INSERT INTO organizations (id, slug, name) VALUES ($1, $2, $3)", [orgId, "rel-cache-org", "Rel Cache Org"]);
    const { rows: [brand] } = await c.query("INSERT INTO brands (org_id, slug, name) VALUES ($1, $2, $3) RETURNING id", [orgId, "rel-cache-brand", "Rel Cache Brand"]);
    const { rows: [store] } = await c.query(
      "INSERT INTO stores (org_id, brand_id, slug, name, default_currency) VALUES ($1, $2, $3, $4, 'INR') RETURNING id",
      [orgId, brand.id, "rel-cache-store", "Rel Cache Store"],
    );
    storeId = store.id;
    await c.query("INSERT INTO domains (store_id, hostname, is_primary, verified_at) VALUES ($1, $2, true, now())", [store.id, PRIMARY]);
    await c.query("INSERT INTO pages (org_id, store_id, slug, title, status) VALUES ($1, $2, 'privacy', 'Privacy', 'published')", [orgId, store.id]);
    const { rows: [product] } = await c.query(
      "INSERT INTO products (store_id, brand_id, slug, name, status) VALUES ($1, $2, 'widget', 'Widget One', 'active') RETURNING id",
      [store.id, brand.id],
    );
    await c.query(
      "INSERT INTO product_variants (product_id, sku, price_minor, currency, status) VALUES ($1, $2, $3, 'INR', 'active')",
      [product.id, "WIDGET-1", 2999],
    );
    // CDN enabled for this org: pages 120s, media 7200s, feeds 1800s.
    await saveCdnConfig(c, orgId, {
      provider: "test-cdn",
      origin: "https://origin.example.test",
      enabled: true,
      cacheRules: { pages_seconds: 120, media_seconds: 7200, feeds_seconds: 1800 },
    });
    const issued = await issueApiKey(c, orgId, { name: "rel-cache api key", scopes: ["products.read"] });
    apiKeyRaw = issued.rawKey;
  });
  storefront = createStorefrontServer(ctx.app);
  storePort = await storefront.listen(0);
  api = createApiServer(ctx.app);
  apiAddress = await api.listen(0);
});

test.after(async () => {
  if (savedLoginLimit === undefined) delete process.env.RELIABILITY_LOGIN_PER_MINUTE;
  else process.env.RELIABILITY_LOGIN_PER_MINUTE = savedLoginLimit;
  if (savedIpLimit === undefined) delete process.env.RELIABILITY_IP_PER_MINUTE;
  else process.env.RELIABILITY_IP_PER_MINUTE = savedIpLimit;
  if (savedApiKeyLimit === undefined) delete process.env.RELIABILITY_API_KEY_PER_MINUTE;
  else process.env.RELIABILITY_API_KEY_PER_MINUTE = savedApiKeyLimit;
  if (storefront) await storefront.close();
  if (api) await api.close();
  if (ctx) await teardownTestDb(ctx);
});

function storeRequest({ method = "GET", path, cookie, headers = {} }) {
  return new Promise((resolve, reject) => {
    const req = http.request({ hostname: "127.0.0.1", port: storePort, path, method, headers: { host: PRIMARY, ...(cookie ? { cookie } : {}), ...headers } }, (res) => {
      let data = "";
      res.on("data", (chunk) => (data += chunk));
      res.on("end", () => resolve({ status: res.statusCode, body: data, headers: res.headers, location: res.headers.location }));
    });
    req.on("error", reject);
    req.end();
  });
}

function apiRequest({ method = "GET", path, headers = {} }) {
  return new Promise((resolve, reject) => {
    const req = http.request({ hostname: "127.0.0.1", port: apiAddress.port, path, method, headers }, (res) => {
      let data = "";
      res.on("data", (chunk) => (data += chunk));
      res.on("end", () => resolve({ status: res.statusCode, body: data, headers: res.headers }));
    });
    req.on("error", reject);
    req.end();
  });
}

test("cache: public home takes the CDN pages max-age and carries an ETag; If-None-Match answers 304", { skip: !hasDb && skipReason }, async () => {
  const first = await storeRequest({ path: "/" });
  assert.equal(first.status, 200);
  assert.equal(first.headers["cache-control"], "public, max-age=120", "CDN config enabled: pages class is 120s, not the 60s default");
  assert.match(first.headers.vary ?? "", /Host/);
  assert.ok(first.headers.etag, "a public response carries an ETag");
  assert.match(first.headers.etag, /^"[0-9a-f]{16}"$/);
  const cached = await storeRequest({ path: "/", headers: { "if-none-match": first.headers.etag } });
  assert.equal(cached.status, 304);
  assert.equal(cached.body, "", "a 304 carries no body");
  assert.equal(cached.headers.etag, first.headers.etag);
  const wrong = await storeRequest({ path: "/", headers: { "if-none-match": '"0000000000000000"' } });
  assert.equal(wrong.status, 200, "a non-matching ETag serves the page again");
});

test("cache: feeds and media classes take their own max-age from the CDN config", { skip: !hasDb && skipReason }, async () => {
  const robots = await storeRequest({ path: "/robots.txt" });
  assert.equal(robots.status, 200);
  assert.equal(robots.headers["cache-control"], "public, max-age=1800", "feeds class");
  const icon = await storeRequest({ path: "/icons/icon-192.png" });
  assert.equal(icon.status, 200);
  assert.equal(icon.headers["cache-control"], "public, max-age=7200", "media class");
  const sitemap = await storeRequest({ path: "/sitemap.xml" });
  assert.equal(sitemap.status, 200);
  assert.equal(sitemap.headers["cache-control"], "public, max-age=1800", "feeds class");
});

test("cache: a cookie-bearing response stays private with no ETag", { skip: !hasDb && skipReason }, async () => {
  const cart = await storeRequest({ path: "/", cookie: "cart_token=guest-token-for-cache-test" });
  assert.equal(cart.status, 200);
  assert.equal(cart.headers["cache-control"], "private, no-store");
  assert.equal(cart.headers.etag, undefined, "no ETag on a private response");
});

test("login: POST /login is durably limited per IP (3/min in this test)", { skip: !hasDb && skipReason }, async () => {
  const ip = "203.0.113.9";
  for (let i = 0; i < 3; i++) {
    const res = await storeRequest({ method: "POST", path: "/login", headers: { "x-forwarded-for": ip } });
    assert.equal(res.status, 403, `attempt ${i + 1} reaches the handler (CSRF fails without a token)`);
  }
  const limited = await storeRequest({ method: "POST", path: "/login", headers: { "x-forwarded-for": ip } });
  assert.equal(limited.status, 429);
  assert.match(limited.body, /Too many/);
  // A different IP is unaffected.
  const other = await storeRequest({ method: "POST", path: "/login", headers: { "x-forwarded-for": "203.0.113.99" } });
  assert.equal(other.status, 403);
});

test("login: POST /login/mfa-verify is durably limited per IP, on its own bucket (Wave 0066 integration)", { skip: !hasDb && skipReason }, async () => {
  const ip = "203.0.113.11";
  for (let i = 0; i < 3; i++) {
    const res = await storeRequest({ method: "POST", path: "/login/mfa-verify", headers: { "x-forwarded-for": ip } });
    assert.equal(res.status, 403, `attempt ${i + 1} reaches the handler (CSRF fails without a token)`);
  }
  const limited = await storeRequest({ method: "POST", path: "/login/mfa-verify", headers: { "x-forwarded-for": ip } });
  assert.equal(limited.status, 429);
  assert.match(limited.body, /Too many/);
  // The /login bucket is separate: this IP still reaches /login.
  const login = await storeRequest({ method: "POST", path: "/login", headers: { "x-forwarded-for": ip } });
  assert.equal(login.status, 403, "mfa-verify exhaustion does not consume the /login bucket");
});

test("login: a blocked IP gets 429 at once; an allowlisted bot UA bypasses the block", { skip: !hasDb && skipReason }, async () => {
  await asOrg(ctx.app, orgId, async (c) => {
    await blockKey(c, { key: "ip:203.0.113.10:/login", orgId: null, reason: "too many login attempts", ttlSeconds: 3600 });
  });
  const blocked = await storeRequest({ method: "POST", path: "/login", headers: { "x-forwarded-for": "203.0.113.10" } });
  assert.equal(blocked.status, 429);
  assert.match(blocked.body, /too many login attempts/);
  const bot = await storeRequest({ method: "POST", path: "/login", headers: { "x-forwarded-for": "203.0.113.10", "user-agent": "UptimeRobot/2.0" } });
  assert.equal(bot.status, 403, "the allowlisted monitoring bot reaches the handler instead of the block");
});

test("api: /v1 unauthenticated calls are durably limited per IP (2/min in this test)", { skip: !hasDb && skipReason }, async () => {
  const ip = "203.0.113.20";
  const path = `/v1/stores/${storeId}/products`;
  for (let i = 0; i < 2; i++) {
    const res = await apiRequest({ path, headers: { "x-forwarded-for": ip } });
    assert.equal(res.status, 401, `attempt ${i + 1} passes the limit and fails auth`);
  }
  const limited = await apiRequest({ path, headers: { "x-forwarded-for": ip } });
  assert.equal(limited.status, 429);
  assert.equal(JSON.parse(limited.body).error.code, "rate_limit_exceeded");
});

test("api: a blocked IP gets 429 rate_limit_blocked; an allowlisted bot UA bypasses it", { skip: !hasDb && skipReason }, async () => {
  await asOrg(ctx.app, orgId, async (c) => {
    await blockKey(c, { key: "ip:203.0.113.21:/v1", orgId: null, reason: "abusive traffic", ttlSeconds: 3600 });
  });
  const path = `/v1/stores/${storeId}/products`;
  const blocked = await apiRequest({ path, headers: { "x-forwarded-for": "203.0.113.21" } });
  assert.equal(blocked.status, 429);
  assert.equal(JSON.parse(blocked.body).error.code, "rate_limit_blocked");
  const bot = await apiRequest({ path, headers: { "x-forwarded-for": "203.0.113.21", "user-agent": "Pingdom.com_bot_version_1.4" } });
  assert.equal(bot.status, 401, "the allowlisted monitoring bot reaches auth instead of the block");
});

test("api: an api_key caller is durably limited per key (2/min in this test)", { skip: !hasDb && skipReason }, async () => {
  const path = `/v1/stores/${storeId}/products`;
  const headers = { authorization: `Bearer ${apiKeyRaw}`, "x-forwarded-for": "203.0.113.30" };
  for (let i = 0; i < 2; i++) {
    const res = await apiRequest({ path, headers });
    assert.equal(res.status, 200, `attempt ${i + 1} passes the durable key limit`);
    assert.equal(JSON.parse(res.body).products.length, 1);
  }
  const limited = await apiRequest({ path, headers });
  assert.equal(limited.status, 429);
  assert.equal(JSON.parse(limited.body).error.code, "rate_limit_exceeded");
});
