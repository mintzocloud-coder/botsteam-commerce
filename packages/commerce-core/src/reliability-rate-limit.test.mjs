// Real-Postgres tests for Wave 0066 durable rate limits + bot
// blocks (reliability-rate-limit.mjs).
//
//   TEST_DATABASE_URL=postgres://commerce_test:commerce_test@localhost:5432/commerce_test_66c node --test packages/commerce-core/src/reliability-rate-limit.test.mjs
//
// Test files run serially because every file resets the same
// disposable database. DO NOT run concurrently with other
// DB-backed suites: setupTestDb drops every table.
import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { setupTestDb, teardownTestDb, asOrg, hasDb, skipReason } from "./db-setup.mjs";
import {
  consumeRateLimit,
  blockKey,
  isBlocked,
  liftBlock,
  listBlocks,
  listBuckets,
  expireBlocks,
  isAllowlistedBot,
  KNOWN_GOOD_BOT_UAS,
} from "./reliability-rate-limit.mjs";

let ctx;
let orgId;

test.before(async () => {
  if (!hasDb) return;
  ctx = await setupTestDb();
  orgId = randomUUID();
  await asOrg(ctx.app, orgId, async (c) => {
    await c.query("INSERT INTO organizations (id, slug, name) VALUES ($1, $2, $3)", [orgId, "rel-rl-org", "Reliability Rate Limit Org"]);
  });
});

test.after(async () => {
  if (ctx) await teardownTestDb(ctx);
});

const asOrgClient = (fn) => asOrg(ctx.app, orgId, fn);
// Global (pre-auth) buckets run without an org context set.
const asGlobalClient = (fn) => asOrg(ctx.app, orgId, fn);

test("rate limit: allow/deny boundary with remaining + resetAt", { skip: !hasDb && skipReason }, async () => {
  const key = `test-boundary-${randomUUID()}`;
  const first = await asOrgClient((c) => consumeRateLimit(c, { key, orgId, limit: 3, windowSeconds: 60 }));
  assert.equal(first.allowed, true);
  assert.equal(first.remaining, 2);
  assert.equal(first.count, 1);
  assert.equal(first.code, null);
  assert.ok(first.resetAt instanceof Date);
  assert.ok(first.resetAt.getTime() > Date.now());
  const second = await asOrgClient((c) => consumeRateLimit(c, { key, orgId, limit: 3, windowSeconds: 60 }));
  assert.deepEqual([second.allowed, second.remaining, second.count], [true, 1, 2]);
  const third = await asOrgClient((c) => consumeRateLimit(c, { key, orgId, limit: 3, windowSeconds: 60 }));
  assert.deepEqual([third.allowed, third.remaining, third.count], [true, 0, 3]);
  const fourth = await asOrgClient((c) => consumeRateLimit(c, { key, orgId, limit: 3, windowSeconds: 60 }));
  assert.equal(fourth.allowed, false);
  assert.equal(fourth.remaining, 0);
  assert.equal(fourth.count, 4);
  assert.equal(fourth.code, "rate_limit_exceeded");
  assert.ok(fourth.retryAfterSeconds >= 1 && fourth.retryAfterSeconds <= 60);
  assert.equal(fourth.resetAt.getTime(), third.resetAt.getTime(), "the same window shares one resetAt");
});

test("rate limit: window rollover resets the counter", { skip: !hasDb && skipReason }, async () => {
  const key = `test-rollover-${randomUUID()}`;
  const t0 = new Date("2026-11-08T00:00:00.000Z");
  const t0plus30 = new Date("2026-11-08T00:00:30.000Z");
  const t1plus61 = new Date("2026-11-08T00:01:01.000Z");
  await asOrgClient((c) => consumeRateLimit(c, { key, orgId, limit: 2, windowSeconds: 60, now: t0 }));
  await asOrgClient((c) => consumeRateLimit(c, { key, orgId, limit: 2, windowSeconds: 60, now: t0plus30 }));
  const denied = await asOrgClient((c) => consumeRateLimit(c, { key, orgId, limit: 2, windowSeconds: 60, now: t0plus30 }));
  assert.equal(denied.allowed, false, "third hit in the same window is denied");
  const rolled = await asOrgClient((c) => consumeRateLimit(c, { key, orgId, limit: 2, windowSeconds: 60, now: t1plus61 }));
  assert.equal(rolled.allowed, true, "the next window allows again");
  assert.equal(rolled.count, 1);
  assert.equal(rolled.remaining, 1);
});

test("rate limit: global (NULL-org) buckets work without an org", { skip: !hasDb && skipReason }, async () => {
  const key = `ip:203.0.113.77:/login`;
  const first = await asGlobalClient((c) => consumeRateLimit(c, { key, orgId: null, limit: 2, windowSeconds: 60 }));
  assert.equal(first.allowed, true);
  assert.equal(first.remaining, 1);
  const second = await asGlobalClient((c) => consumeRateLimit(c, { key, orgId: null, limit: 2, windowSeconds: 60 }));
  assert.equal(second.allowed, true);
  const third = await asGlobalClient((c) => consumeRateLimit(c, { key, orgId: null, limit: 2, windowSeconds: 60 }));
  assert.equal(third.allowed, false);
  assert.equal(third.code, "rate_limit_exceeded");
  // A different org's key does not share the global bucket.
  const otherOrg = await asOrgClient((c) => consumeRateLimit(c, { key, orgId, limit: 2, windowSeconds: 60 }));
  assert.equal(otherOrg.allowed, true, "org-scoped and global buckets are separate rows");
  assert.equal(otherOrg.count, 1);
});

test("rate limit: bad input rejects with a named code", { skip: !hasDb && skipReason }, async () => {
  await assert.rejects(
    asOrgClient((c) => consumeRateLimit(c, { key: "  ", orgId, limit: 5, windowSeconds: 60 })),
    (err) => err.code === "rate_limit_bad_key",
  );
  await assert.rejects(
    asOrgClient((c) => consumeRateLimit(c, { key: "k", orgId, limit: 0, windowSeconds: 60 })),
    (err) => err.code === "rate_limit_bad_limit",
  );
  await assert.rejects(
    asOrgClient((c) => consumeRateLimit(c, { key: "k", orgId, limit: 5, windowSeconds: 0 })),
    (err) => err.code === "rate_limit_bad_window",
  );
});

test("blocks: block / isBlocked / lift / expire + allowlist bypass", { skip: !hasDb && skipReason }, async () => {
  const key = `test-block-${randomUUID()}`;
  const none = await asOrgClient((c) => isBlocked(c, { key, orgId }));
  assert.equal(none, null);
  const blocked = await asOrgClient((c) => blockKey(c, { key, orgId, reason: "too many login attempts", ttlSeconds: 3600 }));
  assert.equal(blocked.status, "blocked");
  assert.equal(blocked.reason, "too many login attempts");
  assert.ok(new Date(blocked.expiresAt).getTime() > Date.now());
  const live = await asOrgClient((c) => isBlocked(c, { key, orgId }));
  assert.equal(live.id, blocked.id);
  // Known-good monitoring bots are never blocked.
  assert.ok(KNOWN_GOOD_BOT_UAS.length > 0);
  assert.equal(isAllowlistedBot("UptimeRobot/2.0"), true);
  assert.equal(isAllowlistedBot("Googlebot/2.1"), true);
  assert.equal(isAllowlistedBot("kube-probe/1.0"), true);
  assert.equal(isAllowlistedBot("Mozilla/5.0 (Windows NT 10.0)"), false);
  assert.equal(isAllowlistedBot(""), false);
  const bypassed = await asOrgClient((c) => isBlocked(c, { key, orgId, userAgent: "UptimeRobot/2.0" }));
  assert.equal(bypassed, null, "an allowlisted UA bypasses even a live block");
  // Lifting ends the block; a second lift finds nothing live.
  const lifted = await asOrgClient((c) => liftBlock(c, { orgId, blockId: blocked.id }));
  assert.equal(lifted.status, "lifted");
  assert.equal(await asOrgClient((c) => isBlocked(c, { key, orgId })), null);
  await assert.rejects(
    asOrgClient((c) => liftBlock(c, { orgId, blockId: blocked.id })),
    (err) => err.code === "rate_limit_block_not_found",
  );
  // A stale (already-expired) block flips to expired on read.
  const staleKey = `test-stale-${randomUUID()}`;
  await asOrgClient(async (c) => {
    await c.query(
      "INSERT INTO reliability_rate_limit_blocks (org_id, key, reason, expires_at, status) VALUES ($1, $2, 'old', now() - interval '1 minute', 'blocked')",
      [orgId, staleKey],
    );
  });
  assert.equal(await asOrgClient((c) => isBlocked(c, { key: staleKey, orgId })), null);
  const after = await asOrgClient((c) => listBlocks(c, orgId, { status: "expired" }));
  assert.ok(after.some((b) => b.key === staleKey), "the stale block reads as expired");
  // expireBlocks sweeps the rest and reports the count.
  const sweepKey = `test-sweep-${randomUUID()}`;
  await asOrgClient(async (c) => {
    await c.query(
      "INSERT INTO reliability_rate_limit_blocks (org_id, key, reason, expires_at, status) VALUES ($1, $2, 'old', now() - interval '1 minute', 'blocked')",
      [orgId, sweepKey],
    );
  });
  const swept = await asOrgClient((c) => expireBlocks(c, orgId));
  assert.equal(swept.expired, 1);
});

test("blocks: listBlocks + listBuckets show the admin view", { skip: !hasDb && skipReason }, async () => {
  const key = `test-list-${randomUUID()}`;
  await asOrgClient((c) => consumeRateLimit(c, { key, orgId, limit: 10, windowSeconds: 60 }));
  await asOrgClient((c) => consumeRateLimit(c, { key, orgId, limit: 10, windowSeconds: 60 }));
  await asOrgClient((c) => blockKey(c, { key, orgId, reason: "manual block", ttlSeconds: 600 }));
  const buckets = await asOrgClient((c) => listBuckets(c, orgId, { limit: 50 }));
  const bucket = buckets.find((b) => b.key === key);
  assert.ok(bucket, "the bucket is listed");
  assert.equal(bucket.count, 2);
  const blocks = await asOrgClient((c) => listBlocks(c, orgId, { limit: 50 }));
  const block = blocks.find((b) => b.key === key);
  assert.ok(block, "the block is listed");
  assert.equal(block.status, "blocked");
  const liveOnly = await asOrgClient((c) => listBlocks(c, orgId, { status: "blocked", limit: 50 }));
  assert.ok(liveOnly.every((b) => b.status === "blocked"));
});
