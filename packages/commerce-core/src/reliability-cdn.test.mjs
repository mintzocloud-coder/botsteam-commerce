// Real-Postgres tests for Wave 0066 CDN config + invalidation log
// (reliability-cdn.mjs).
//
//   TEST_DATABASE_URL=postgres://commerce_test:commerce_test@localhost:5432/commerce_test_66c node --test packages/commerce-core/src/reliability-cdn.test.mjs
//
// Test files run serially because every file resets the same
// disposable database. DO NOT run concurrently with other
// DB-backed suites: setupTestDb drops every table.
import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { setupTestDb, teardownTestDb, asOrg, hasDb, skipReason } from "./db-setup.mjs";
import {
  getCdnConfig,
  saveCdnConfig,
  requestInvalidation,
  listInvalidations,
  cacheClassForPath,
  cdnCacheSeconds,
  CDN_DEFAULT_SECONDS,
} from "./reliability-cdn.mjs";

let ctx;
let orgId;

test.before(async () => {
  if (!hasDb) return;
  ctx = await setupTestDb();
  orgId = randomUUID();
  await asOrg(ctx.app, orgId, async (c) => {
    await c.query("INSERT INTO organizations (id, slug, name) VALUES ($1, $2, $3)", [orgId, "rel-cdn-org", "Reliability CDN Org"]);
  });
});

test.after(async () => {
  if (ctx) await teardownTestDb(ctx);
});

const asOrgClient = (fn) => asOrg(ctx.app, orgId, fn);

test("cdn: no config yet reads as null; cache classes resolve by path", { skip: !hasDb && skipReason }, async () => {
  const none = await asOrgClient((c) => getCdnConfig(c, orgId));
  assert.equal(none, null);
  assert.equal(cdnCacheSeconds(null, "/"), null, "no config -> the storefront keeps its existing rule");
  assert.equal(cacheClassForPath("/"), "pages");
  assert.equal(cacheClassForPath("/products/widget"), "pages");
  assert.equal(cacheClassForPath("/search?q=red"), "pages");
  assert.equal(cacheClassForPath("/icons/icon-192.png"), "media");
  assert.equal(cacheClassForPath("/media/photo.jpg"), "media");
  assert.equal(cacheClassForPath("/sitemap.xml"), "feeds");
  assert.equal(cacheClassForPath("/robots.txt"), "feeds");
  assert.equal(cacheClassForPath("/manifest.webmanifest"), "feeds");
  assert.deepEqual(CDN_DEFAULT_SECONDS, { pages: 60, media: 3600, feeds: 3600 });
});

test("cdn: save/get round-trips; enabled config drives class seconds", { skip: !hasDb && skipReason }, async () => {
  const saved = await asOrgClient((c) => saveCdnConfig(c, orgId, {
    provider: "cloudflare",
    origin: "https://origin.example.test",
    enabled: true,
    cacheRules: { pages_seconds: 30, media_seconds: 7200, feeds_seconds: 1800 },
  }));
  assert.equal(saved.provider, "cloudflare");
  assert.equal(saved.origin, "https://origin.example.test");
  assert.equal(saved.enabled, true);
  assert.deepEqual(saved.cacheRules, { pages_seconds: 30, media_seconds: 7200, feeds_seconds: 1800 });
  const read = await asOrgClient((c) => getCdnConfig(c, orgId));
  assert.equal(read.provider, "cloudflare");
  assert.equal(cdnCacheSeconds(read, "/"), 30, "pages class");
  assert.equal(cdnCacheSeconds(read, "/products/widget"), 30);
  assert.equal(cdnCacheSeconds(read, "/icons/icon-192.png"), 7200, "media class");
  assert.equal(cdnCacheSeconds(read, "/sitemap.xml"), 1800, "feeds class");
  assert.equal(cdnCacheSeconds(read, "/robots.txt"), 1800);
  // Disabling the config returns the storefront to its own rule.
  const disabled = await asOrgClient((c) => saveCdnConfig(c, orgId, { provider: "cloudflare", enabled: false, cacheRules: {} }));
  assert.equal(disabled.enabled, false);
  assert.equal(cdnCacheSeconds(disabled, "/"), null);
  // Partial rules fall back to the per-class defaults.
  const partial = await asOrgClient((c) => saveCdnConfig(c, orgId, { provider: "cloudflare", enabled: true, cacheRules: { pages_seconds: 45 } }));
  assert.equal(cdnCacheSeconds(partial, "/"), 45);
  assert.equal(cdnCacheSeconds(partial, "/icons/icon-192.png"), 3600, "media default");
  assert.equal(cdnCacheSeconds(partial, "/sitemap.xml"), 3600, "feeds default");
});

test("cdn: bad config rejects with a named code", { skip: !hasDb && skipReason }, async () => {
  await assert.rejects(
    asOrgClient((c) => saveCdnConfig(c, orgId, { provider: "cloudflare", enabled: true, cacheRules: { pages_seconds: -5 } })),
    (err) => err.code === "cdn_bad_config",
  );
  await assert.rejects(
    asOrgClient((c) => saveCdnConfig(c, orgId, { provider: "x".repeat(101) })),
    (err) => err.code === "cdn_bad_config",
  );
});

test("cdn: invalidation with no provider is not_connected, never delivered", { skip: !hasDb && skipReason }, async () => {
  const org2 = randomUUID();
  await asOrg(ctx.app, org2, async (c) => {
    await c.query("INSERT INTO organizations (id, slug, name) VALUES ($1, $2, $3)", [org2, "rel-cdn-org2", "Reliability CDN Org 2"]);
    const inv = await requestInvalidation(c, org2, { path: "/products/widget" });
    assert.equal(inv.status, "not_connected");
    assert.match(inv.reason, /cdn_provider_none/);
    assert.equal(inv.path, "/products/widget");
  });
  await asOrgClient(async (c) => {
    await saveCdnConfig(c, orgId, { provider: "none", enabled: false, cacheRules: {} });
    const inv = await requestInvalidation(c, orgId, { path: "/shop" });
    assert.equal(inv.status, "not_connected");
    const listed = await listInvalidations(c, orgId, { limit: 10 });
    assert.equal(listed.length, 1);
    assert.equal(listed[0].status, "not_connected");
  });
  await assert.rejects(
    asOrgClient((c) => requestInvalidation(c, orgId, { path: "  " })),
    (err) => err.code === "cdn_bad_path",
  );
});

test("cdn: configured provider completes only via the injected invalidator", { skip: !hasDb && skipReason }, async () => {
  await asOrgClient(async (c) => {
    await saveCdnConfig(c, orgId, { provider: "test-cdn", origin: "https://origin.example.test", enabled: true, cacheRules: {} });
    // No invalidator wired: honest failure, never a claimed purge.
    const unwired = await requestInvalidation(c, orgId, { path: "/products/widget" });
    assert.equal(unwired.status, "failed");
    assert.match(unwired.reason, /cdn_invalidator_not_configured/);
    // Injected invalidator succeeds: completed.
    const calls = [];
    const done = await requestInvalidation(c, orgId, {
      path: "/shop",
      invalidator: async (args) => { calls.push(args); },
    });
    assert.equal(done.status, "completed");
    assert.equal(done.reason, null);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].path, "/shop");
    assert.equal(calls[0].provider, "test-cdn");
    // Injected invalidator throws: failed with the provider reason.
    const failed = await requestInvalidation(c, orgId, {
      path: "/sitemap.xml",
      invalidator: async () => { throw new Error("provider 502"); },
    });
    assert.equal(failed.status, "failed");
    assert.match(failed.reason, /provider 502/);
    const listed = await listInvalidations(c, orgId, { limit: 10 });
    assert.equal(listed.length, 4, "not_connected + failed + completed + failed");
    assert.deepEqual(new Set(listed.map((i) => i.path)), new Set(["/shop", "/products/widget", "/sitemap.xml"]), "all three paths are logged (rows in one transaction share a timestamp, so order within it is unspecified)");
    assert.equal(listed.find((i) => i.path === "/sitemap.xml").status, "failed");
    assert.equal(listed.find((i) => i.path === "/shop").status, "completed");
  });
});

test("cdn: disabled config is not_connected even with a provider named", { skip: !hasDb && skipReason }, async () => {
  await asOrgClient(async (c) => {
    await saveCdnConfig(c, orgId, { provider: "test-cdn", enabled: false, cacheRules: {} });
    const inv = await requestInvalidation(c, orgId, { path: "/products/widget" });
    assert.equal(inv.status, "not_connected");
    assert.match(inv.reason, /cdn_disabled/);
  });
});
