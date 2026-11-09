// Real-Postgres tests for the Wave 0066 DR restore drill
// (reliability-dr.mjs) + the 0066 state-total drift test.
//
//   TEST_DATABASE_URL=postgres://commerce_test:commerce_test@localhost:5432/commerce_test_66b node --test packages/commerce-core/src/reliability-dr.test.mjs
//
// Test files run serially because every file resets the same
// disposable database. DO NOT run concurrently with other
// DB-backed suites: setupTestDb drops every table.

import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { setupTestDb, teardownTestDb, asOrg, hasDb, skipReason } from "./db-setup.mjs";
import {
  runRestoreDrill,
  listDrills,
  getDrill,
  DRILL_EXPECTED_MIGRATIONS,
  DRILL_EXPECTED_STATE_TOTAL,
} from "./reliability-dr.mjs";

let ctx;
let orgId;

test.before(async () => {
  if (!hasDb) return;
  ctx = await setupTestDb();
  orgId = randomUUID();
  await asOrg(ctx.app, orgId, async (c) => {
    await c.query("INSERT INTO organizations (id, slug, name) VALUES ($1, $2, $3)", [orgId, "reliability-dr-org", "Reliability DR Org"]);
  });
});

test.after(async () => {
  if (ctx) await teardownTestDb(ctx);
});

const asOrgClient = (fn) => asOrg(ctx.app, orgId, fn);

test("state total is 825 with the 0066 machine breakdown (44 rows)", { skip: !hasDb && skipReason }, async () => {
  const { total, byEntity } = await asOrgClient(async (c) => {
    const { rows: [t] } = await c.query("SELECT COUNT(*)::int AS n FROM state_transitions");
    const { rows } = await c.query(
      "SELECT entity, COUNT(*)::int AS n FROM state_transitions WHERE entity LIKE 'reliability_%' GROUP BY entity",
    );
    return { total: t.n, byEntity: Object.fromEntries(rows.map((r) => [r.entity, r.n])) };
  });
  assert.equal(total, 825);
  assert.equal(total, DRILL_EXPECTED_STATE_TOTAL);
  assert.deepEqual(byEntity, {
    reliability_a11y_findings: 5,
    reliability_cdn_invalidations: 4,
    reliability_consent_records: 7,
    reliability_dlq_messages: 4,
    reliability_drills: 4,
    reliability_dsar_requests: 5,
    reliability_mfa_enrollments: 5,
    reliability_rate_limit_blocks: 3,
    reliability_retention_runs: 3,
    reliability_slo_breaches: 4,
  });
  const machineRows = Object.values(byEntity).reduce((a, b) => a + b, 0);
  assert.equal(machineRows, 44, "4 slo_breaches + 4 drills + 4 cdn + 5 mfa + 3 rate_blocks + 5 dsar + 7 consent + 3 retention + 5 a11y + 4 dlq");
});

test("full drill passes with the owner pool and drops its temporary database", { skip: !hasDb && skipReason }, async () => {
  const drill = await asOrgClient((c) => runRestoreDrill(c, orgId, { owner: ctx.owner }));
  assert.equal(drill.status, "passed");
  assert.equal(drill.failureReason, null);
  assert.equal(drill.checks.migrationsApplied, 73);
  assert.equal(drill.checks.migrationsApplied, DRILL_EXPECTED_MIGRATIONS);
  assert.equal(drill.checks.stateTotal, 825);
  assert.equal(drill.checks.stateTotal, DRILL_EXPECTED_STATE_TOTAL);
  assert.equal(drill.checks.smokeOk, true);
  assert.deepEqual(drill.checks.rpo, { basis: "pitr_7d_retained", measured: false });
  assert.equal(drill.rpoMinutes, null, "RPO is stated, never measured");
  assert.ok(drill.durationMs >= 0, "duration is measured");
  assert.ok(drill.rtoMinutes !== null && drill.rtoMinutes >= 0, "RTO is the measured rebuild time in minutes");
  assert.ok(Math.abs(drill.rtoMinutes - drill.durationMs / 60000) < 0.001);
  assert.ok(drill.startedAt !== null && drill.finishedAt !== null);
  const again = await asOrgClient((c) => getDrill(c, orgId, drill.id));
  assert.equal(again.status, "passed");
  const history = await asOrgClient((c) => listDrills(c, orgId, { limit: 10 }));
  assert.ok(history.some((d) => d.id === drill.id));
  const { rows: leftovers } = await ctx.owner.query(
    "SELECT datname FROM pg_database WHERE datname LIKE 'reliability_drill_%'",
  );
  assert.equal(leftovers.length, 0, "the drill database is dropped after the run");
});

test("drill without an owner pool fails closed, never passes", { skip: !hasDb && skipReason }, async () => {
  const drill = await asOrgClient((c) => runRestoreDrill(c, orgId));
  assert.equal(drill.status, "failed");
  assert.equal(drill.failureReason, "drill_owner_connection_missing");
  assert.equal(drill.checks.rpo.measured, false);
  assert.ok(drill.durationMs >= 0);
  const { rows: leftovers } = await ctx.owner.query(
    "SELECT datname FROM pg_database WHERE datname LIKE 'reliability_drill_%'",
  );
  assert.equal(leftovers.length, 0, "a fail-closed drill creates no database");
});

test("getDrill throws a named error for an unknown drill", { skip: !hasDb && skipReason }, async () => {
  await assert.rejects(
    asOrgClient((c) => getDrill(c, orgId, randomUUID())),
    (err) => err.code === "reliability_drill_not_found",
  );
});
