// Real-Postgres tests for the Wave 0066 CDN + search-analytics admin
// pages (reliability-cdn-pages.mjs, reliability-search-pages.mjs).
//
//   TEST_DATABASE_URL=postgres://commerce_test:commerce_test@localhost:5432/commerce_test_66c node --test apps/storefront/src/reliability-cdn-pages.test.mjs
//
// Test files run serially because every file resets the same
// disposable database. DO NOT run concurrently with other
// DB-backed suites: setupTestDb drops every table.
//
// NOTE on scope: the admin dispatch (handleAdmin in admin.mjs)
// is wired by the integrator — this file does not edit it. So
// these tests drive the exported page + route functions directly
// with a real org-scoped client, exactly as handleAdmin would
// after its session + CSRF checks. The no-session case is covered
// at the route layer (memberId null -> 403, write never runs);
// the CSRF gate itself lives in handleAdmin and is already
// covered by the BI pages tests for the routes wired through it.
import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { setupTestDb, teardownTestDb, asOrg, hasDb, skipReason } from "../../../packages/commerce-core/src/db-setup.mjs";
import { sha256Hex } from "../../api/src/auth.mjs";
import {
  cdnPage,
  cdnSaveRoute,
  cdnInvalidateRoute,
} from "./reliability-cdn-pages.mjs";
import { searchAnalyticsPage } from "./reliability-search-pages.mjs";
import {
  getCdnConfig,
  listInvalidations,
} from "../../../packages/commerce-core/src/reliability-cdn.mjs";
import { recordSearchAnalytics } from "../../../packages/commerce-core/src/reliability-search.mjs";

let ctx;
let orgId;
let storeId;
let ownerId;
let memberId;

const url = (path) => new URL(`http://rel-cdn-pages.example.test${path}`);

test.before(async () => {
  if (!hasDb) return;
  ctx = await setupTestDb();
  orgId = randomUUID();
  await asOrg(ctx.app, orgId, async (c) => {
    await c.query("INSERT INTO organizations (id, slug, name) VALUES ($1, $2, $3)", [orgId, "rel-cdn-pages-org", "Rel CDN Pages Org"]);
    const { rows: [brand] } = await c.query("INSERT INTO brands (org_id, slug, name) VALUES ($1, 'rel-cdn-pages-brand', 'Rel CDN Pages Brand') RETURNING id", [orgId]);
    const { rows: [store] } = await c.query(
      "INSERT INTO stores (org_id, brand_id, slug, name, default_currency, default_country, status) VALUES ($1, $2, $3, $4, 'USD', 'US', 'active') RETURNING id",
      [orgId, brand.id, "rel-cdn-pages-store", "Rel CDN Pages Store"],
    );
    storeId = store.id;
    const { rows: [owner] } = await c.query(
      "INSERT INTO organization_members (org_id, user_id, role) VALUES ($1, $2, 'owner') RETURNING id",
      [orgId, randomUUID()],
    );
    ownerId = owner.id;
    await c.query(
      "INSERT INTO owner_sessions (org_id, member_id, session_token_hash, expires_at) VALUES ($1, $2, $3, now() + interval '1 day')",
      [orgId, owner.id, sha256Hex(randomUUID())],
    );
    const { rows: [member] } = await c.query(
      "INSERT INTO organization_members (org_id, user_id, role) VALUES ($1, $2, 'member') RETURNING id",
      [orgId, randomUUID()],
    );
    memberId = member.id;
    await c.query(
      "INSERT INTO owner_sessions (org_id, member_id, session_token_hash, expires_at) VALUES ($1, $2, $3, now() + interval '1 day')",
      [orgId, member.id, sha256Hex(randomUUID())],
    );
  });
});

test.after(async () => {
  if (ctx) await teardownTestDb(ctx);
});

const asOrgClient = (fn) => asOrg(ctx.app, orgId, fn);

test("cdn page renders the config + log for the owner; members denied, anon renders", { skip: !hasDb && skipReason }, async () => {
  const page = await asOrgClient((c) => cdnPage(c, orgId, url("/admin/reliability/cdn"), { memberId: ownerId }));
  assert.equal(page.status, 200);
  assert.match(page.html, /CDN/);
  assert.match(page.html, /not_connected/, "the page names the not-connected state");
  assert.match(page.html, /No live CDN account is connected/);
  assert.match(page.html, /\/admin\/reliability\/cdn\/save/);
  assert.match(page.html, /\/admin\/reliability\/cdn\/invalidate/);
  const anon = await asOrgClient((c) => cdnPage(c, orgId, url("/admin/reliability/cdn")));
  assert.equal(anon.status, 200, "the BI GET pattern: no memberId renders (owner session gate already ran)");
  const denied = await asOrgClient((c) => cdnPage(c, orgId, url("/admin/reliability/cdn"), { memberId }));
  assert.equal(denied.status, 403);
});

test("cdn save route stores the config and redirects; members and null memberId are denied", { skip: !hasDb && skipReason }, async () => {
  const deniedMember = await asOrgClient((c) => cdnSaveRoute(c, orgId, {
    form: new URLSearchParams({ provider: "cloudflare", origin: "https://origin.example.test", enabled: "1", pages_seconds: "30", media_seconds: "7200", feeds_seconds: "1800" }),
    memberId, traceId: null,
  }));
  assert.equal(deniedMember.status, 403);
  const deniedNull = await asOrgClient((c) => cdnSaveRoute(c, orgId, {
    form: new URLSearchParams({ provider: "cloudflare", enabled: "1" }),
    memberId: null, traceId: null,
  }));
  assert.equal(deniedNull.status, 403);
  assert.equal(await asOrgClient((c) => getCdnConfig(c, orgId)), null, "denied attempts changed nothing");
  const saved = await asOrgClient((c) => cdnSaveRoute(c, orgId, {
    form: new URLSearchParams({ provider: "cloudflare", origin: "https://origin.example.test", enabled: "1", pages_seconds: "30", media_seconds: "7200", feeds_seconds: "1800" }),
    memberId: ownerId, traceId: null,
  }));
  assert.equal(saved.status, 303);
  assert.equal(saved.redirect, "/admin/reliability/cdn");
  const config = await asOrgClient((c) => getCdnConfig(c, orgId));
  assert.equal(config.provider, "cloudflare");
  assert.equal(config.enabled, true);
  assert.deepEqual(config.cacheRules, { pages_seconds: 30, media_seconds: 7200, feeds_seconds: 1800 });
  const page = await asOrgClient((c) => cdnPage(c, orgId, url("/admin/reliability/cdn"), { memberId: ownerId }));
  assert.match(page.html, /cloudflare/);
});

test("cdn save route rejects bad input without writing", { skip: !hasDb && skipReason }, async () => {
  const bad = await asOrgClient((c) => cdnSaveRoute(c, orgId, {
    form: new URLSearchParams({ provider: "cloudflare", enabled: "1", pages_seconds: "-5" }),
    memberId: ownerId, traceId: null,
  }));
  assert.equal(bad.status, 200, "bad input re-renders the page with the error, it does not redirect");
  assert.match(bad.html, /whole number of seconds/);
  const config = await asOrgClient((c) => getCdnConfig(c, orgId));
  assert.equal(config.cacheRules.pages_seconds, 30, "the previous good config is untouched");
});

test("cdn invalidate route records not_connected when no provider is live; denied for members/null", { skip: !hasDb && skipReason }, async () => {
  // The saved config names cloudflare but no invalidator is wired,
  // so this request records 'failed' — reset to provider none first
  // so the not_connected path is the one under test.
  await asOrgClient((c) => cdnSaveRoute(c, orgId, {
    form: new URLSearchParams({ provider: "none", enabled: "0" }),
    memberId: ownerId, traceId: null,
  }));
  const deniedMember = await asOrgClient((c) => cdnInvalidateRoute(c, orgId, {
    form: new URLSearchParams({ path: "/products/widget" }),
    memberId, traceId: null,
  }));
  assert.equal(deniedMember.status, 403);
  const deniedNull = await asOrgClient((c) => cdnInvalidateRoute(c, orgId, {
    form: new URLSearchParams({ path: "/products/widget" }),
    memberId: null, traceId: null,
  }));
  assert.equal(deniedNull.status, 403);
  assert.deepEqual(await asOrgClient((c) => listInvalidations(c, orgId)), [], "denied attempts changed nothing");
  const done = await asOrgClient((c) => cdnInvalidateRoute(c, orgId, {
    form: new URLSearchParams({ path: "/products/widget" }),
    memberId: ownerId, traceId: null,
  }));
  assert.equal(done.status, 303);
  assert.equal(done.redirect, "/admin/reliability/cdn");
  const rows = await asOrgClient((c) => listInvalidations(c, orgId));
  assert.equal(rows.length, 1);
  assert.equal(rows[0].status, "not_connected");
  assert.equal(rows[0].path, "/products/widget");
  const page = await asOrgClient((c) => cdnPage(c, orgId, url("/admin/reliability/cdn"), { memberId: ownerId }));
  assert.match(page.html, /not_connected/);
});

test("search analytics page lists consented queries only; members denied", { skip: !hasDb && skipReason }, async () => {
  await asOrgClient((c) => recordSearchAnalytics(c, orgId, { storeId, query: "alpine boots", resultCount: 2, consent: true }));
  await asOrgClient((c) => recordSearchAnalytics(c, orgId, { storeId, query: "secret query", resultCount: 1, consent: false }));
  const page = await asOrgClient((c) => searchAnalyticsPage(c, orgId, url("/admin/reliability/search"), { memberId: ownerId }));
  assert.equal(page.status, 200);
  assert.match(page.html, /Search Analytics/);
  assert.match(page.html, /alpine boots/);
  assert.doesNotMatch(page.html, /secret query/, "the unconsented query was never recorded, so it cannot appear");
  const denied = await asOrgClient((c) => searchAnalyticsPage(c, orgId, url("/admin/reliability/search"), { memberId }));
  assert.equal(denied.status, 403);
});
