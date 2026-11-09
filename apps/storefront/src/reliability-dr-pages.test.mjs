// Real-Postgres tests for the Wave 0066 DR restore drill admin
// pages (reliability-dr-pages.mjs).
//
//   TEST_DATABASE_URL=postgres://commerce_test:commerce_test@localhost:5432/commerce_test_66b node --test apps/storefront/src/reliability-dr-pages.test.mjs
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
// the CSRF gate itself lives in handleAdmin.
import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { setupTestDb, teardownTestDb, asOrg, hasDb, skipReason } from "../../../packages/commerce-core/src/db-setup.mjs";
import { sha256Hex } from "../../api/src/auth.mjs";
import { drPage, drRunRoute } from "./reliability-dr-pages.mjs";
import { listDrills } from "../../../packages/commerce-core/src/reliability-dr.mjs";

let ctx;
let orgId;
let ownerId;
let memberId;

const url = (path) => new URL(`http://reliability-dr.example.test${path}`);

test.before(async () => {
  if (!hasDb) return;
  ctx = await setupTestDb();
  orgId = randomUUID();
  await asOrg(ctx.app, orgId, async (c) => {
    await c.query("INSERT INTO organizations (id, slug, name) VALUES ($1, $2, $3)", [orgId, "reliability-dr-pages-org", "Reliability DR Pages Org"]);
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

test("drill page renders for the owner, denies a plain member, renders without a memberId", { skip: !hasDb && skipReason }, async () => {
  const page = await asOrgClient((c) => drPage(c, orgId, url("/admin/reliability/dr"), { memberId: ownerId }));
  assert.equal(page.status, 200);
  assert.match(page.html, /DR Restore Drill/);
  assert.match(page.html, /No drill has run yet/);
  assert.match(page.html, /Run restore drill/);
  assert.match(page.html, /\/admin\/reliability\/dlq/, "the page links the dead-letter queue");
  const anon = await asOrgClient((c) => drPage(c, orgId, url("/admin/reliability/dr")));
  assert.equal(anon.status, 200);
  const denied = await asOrgClient((c) => drPage(c, orgId, url("/admin/reliability/dr"), { memberId }));
  assert.equal(denied.status, 403);
});

test("run route runs a real drill and redirects; the page then shows it passed with RPO/RTO", { skip: !hasDb && skipReason }, async () => {
  const res = await asOrgClient((c) => drRunRoute(c, orgId, {
    form: new URLSearchParams(), memberId: ownerId, traceId: null, owner: ctx.owner,
  }));
  assert.equal(res.status, 303);
  assert.equal(res.redirect, "/admin/reliability/dr");
  const drills = await asOrgClient((c) => listDrills(c, orgId, { limit: 5 }));
  assert.equal(drills.length, 1);
  assert.equal(drills[0].status, "passed");
  const page = await asOrgClient((c) => drPage(c, orgId, url("/admin/reliability/dr"), { memberId: ownerId }));
  assert.match(page.html, /passed/);
  assert.match(page.html, /migrations applied: 73 \/ 73/);
  assert.match(page.html, /state total: 825 \/ 825/);
  assert.match(page.html, /smoke query: passed/);
  assert.match(page.html, /PITR 7 days retained, stated not measured/);
  assert.match(page.html, /RTO \(measured rebuild\)/);
  const { rows: leftovers } = await ctx.owner.query(
    "SELECT datname FROM pg_database WHERE datname LIKE 'reliability_drill_%'",
  );
  assert.equal(leftovers.length, 0, "the drill database is dropped after the run");
});

test("run route without an owner pool fails closed and records the failed drill; null memberId is denied", { skip: !hasDb && skipReason }, async () => {
  const deniedNull = await asOrgClient((c) => drRunRoute(c, orgId, {
    form: new URLSearchParams(), memberId: null, traceId: null, owner: ctx.owner,
  }));
  assert.equal(deniedNull.status, 403);
  const before = await asOrgClient((c) => listDrills(c, orgId, { limit: 10 }));
  const res = await asOrgClient((c) => drRunRoute(c, orgId, {
    form: new URLSearchParams(), memberId: ownerId, traceId: null,
  }));
  assert.equal(res.status, 303, "the fail-closed run still redirects to the page showing the failure");
  const after = await asOrgClient((c) => listDrills(c, orgId, { limit: 10 }));
  assert.equal(after.length, before.length + 1, "the failed drill is recorded, not swallowed");
  assert.equal(after[0].status, "failed");
  assert.equal(after[0].failureReason, "drill_owner_connection_missing");
  const page = await asOrgClient((c) => drPage(c, orgId, url("/admin/reliability/dr"), { memberId: ownerId }));
  assert.match(page.html, /drill_owner_connection_missing/);
});
