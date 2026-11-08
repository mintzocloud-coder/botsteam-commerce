// Real-Postgres tests for the Wave 0066 rate-limit admin pages
// (reliability-ratelimit-pages.mjs).
//
//   TEST_DATABASE_URL=postgres://commerce_test:commerce_test@localhost:5432/commerce_test_66c node --test apps/storefront/src/reliability-ratelimit-pages.test.mjs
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
  rateLimitPage,
  rateLimitLiftRoute,
} from "./reliability-ratelimit-pages.mjs";
import {
  blockKey,
  consumeRateLimit,
  listBlocks,
} from "../../../packages/commerce-core/src/reliability-rate-limit.mjs";

let ctx;
let orgId;
let ownerId;
let memberId;
let blockId;
let blockKeyValue;

const url = (path) => new URL(`http://rel-rl-pages.example.test${path}`);

test.before(async () => {
  if (!hasDb) return;
  ctx = await setupTestDb();
  orgId = randomUUID();
  blockKeyValue = `ip:203.0.113.55:/login`;
  await asOrg(ctx.app, orgId, async (c) => {
    await c.query("INSERT INTO organizations (id, slug, name) VALUES ($1, $2, $3)", [orgId, "rel-rl-pages-org", "Rel RL Pages Org"]);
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
    await consumeRateLimit(c, { key: `key:test-key-1:/v1`, orgId, limit: 100, windowSeconds: 60 });
    await consumeRateLimit(c, { key: `key:test-key-1:/v1`, orgId, limit: 100, windowSeconds: 60 });
    const block = await blockKey(c, { key: blockKeyValue, orgId: null, reason: "too many login attempts", ttlSeconds: 3600 });
    blockId = block.id;
  });
});

test.after(async () => {
  if (ctx) await teardownTestDb(ctx);
});

const asOrgClient = (fn) => asOrg(ctx.app, orgId, fn);

test("rate limit page shows blocks + buckets and names the no-CAPTCHA rule; members denied", { skip: !hasDb && skipReason }, async () => {
  const page = await asOrgClient((c) => rateLimitPage(c, orgId, url("/admin/reliability/rate-limits"), { memberId: ownerId }));
  assert.equal(page.status, 200);
  assert.match(page.html, /Rate Limits/);
  assert.match(page.html, /no CAPTCHA vendor is integrated/);
  assert.match(page.html, /uptimerobot/, "the allowlist is named on the page");
  assert.match(page.html, new RegExp(blockKeyValue.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")), "the live block is visible");
  assert.match(page.html, /too many login attempts/);
  assert.match(page.html, /Lift/, "a live block offers Lift");
  assert.match(page.html, /key:test-key-1:\/v1/, "the bucket summary lists the consumed bucket");
  const anon = await asOrgClient((c) => rateLimitPage(c, orgId, url("/admin/reliability/rate-limits")));
  assert.equal(anon.status, 200, "the BI GET pattern: no memberId renders (owner session gate already ran)");
  const denied = await asOrgClient((c) => rateLimitPage(c, orgId, url("/admin/reliability/rate-limits"), { memberId }));
  assert.equal(denied.status, 403);
});

test("lift route lifts the block and redirects; members and null memberId are denied", { skip: !hasDb && skipReason }, async () => {
  const deniedMember = await asOrgClient((c) => rateLimitLiftRoute(c, orgId, {
    form: new URLSearchParams({ block_id: blockId }),
    memberId, traceId: null,
  }));
  assert.equal(deniedMember.status, 403);
  const deniedNull = await asOrgClient((c) => rateLimitLiftRoute(c, orgId, {
    form: new URLSearchParams({ block_id: blockId }),
    memberId: null, traceId: null,
  }));
  assert.equal(deniedNull.status, 403);
  const stillBlocked = await asOrgClient((c) => listBlocks(c, orgId, { status: "blocked" }));
  assert.equal(stillBlocked.length, 1, "denied attempts changed nothing");
  const lifted = await asOrgClient((c) => rateLimitLiftRoute(c, orgId, {
    form: new URLSearchParams({ block_id: blockId }),
    memberId: ownerId, traceId: null,
  }));
  assert.equal(lifted.status, 303);
  assert.equal(lifted.redirect, "/admin/reliability/rate-limits");
  const after = await asOrgClient((c) => listBlocks(c, orgId, { status: "blocked" }));
  assert.equal(after.length, 0);
  const page = await asOrgClient((c) => rateLimitPage(c, orgId, url("/admin/reliability/rate-limits"), { memberId: ownerId }));
  assert.doesNotMatch(page.html, /<button type="submit">Lift<\/button>/, "no live block remains to lift");
});

test("lift route with an unknown block re-renders with an error", { skip: !hasDb && skipReason }, async () => {
  const bad = await asOrgClient((c) => rateLimitLiftRoute(c, orgId, {
    form: new URLSearchParams({ block_id: randomUUID() }),
    memberId: ownerId, traceId: null,
  }));
  assert.equal(bad.status, 200, "bad input re-renders the page with the error, it does not redirect");
  assert.match(bad.html, /no such block/);
});
