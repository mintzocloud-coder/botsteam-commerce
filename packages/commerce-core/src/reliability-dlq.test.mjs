// Real-Postgres tests for the Wave 0066 outbox relay + dead-letter
// queue (reliability-dlq.mjs).
//
//   TEST_DATABASE_URL=postgres://commerce_test:commerce_test@localhost:5432/commerce_test_66b node --test packages/commerce-core/src/reliability-dlq.test.mjs
//
// Test files run serially because every file resets the same
// disposable database. DO NOT run concurrently with other
// DB-backed suites: setupTestDb drops every table.
//
// Each test seeds its own org: the relay claims every due pending
// row for the org, so rows left behind by an earlier test would be
// claimed by a later one.

import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { setupTestDb, teardownTestDb, asOrg, hasDb, skipReason } from "./db-setup.mjs";
import {
  relayOutbox,
  listDlq,
  getDlq,
  redriveDlq,
  discardDlq,
} from "./reliability-dlq.mjs";

let ctx;

test.before(async () => {
  if (!hasDb) return;
  ctx = await setupTestDb();
});

test.after(async () => {
  if (ctx) await teardownTestDb(ctx);
});

async function newOrg(slug) {
  const orgId = randomUUID();
  await asOrg(ctx.app, orgId, async (c) => {
    await c.query("INSERT INTO organizations (id, slug, name) VALUES ($1, $2, $3)", [orgId, slug, slug]);
  });
  return orgId;
}

const asOrgClient = (orgId, fn) => asOrg(ctx.app, orgId, fn);

async function seedOutbox(c, orgId, key, destination = "https://example.test/hook") {
  const { rows: [row] } = await c.query(
    `INSERT INTO outbox_messages (org_id, destination, event_type, payload, idempotency_key)
     VALUES ($1, $2, 'order.placed', '{"order":"1"}'::jsonb, $3) RETURNING id`,
    [orgId, destination, key],
  );
  return row.id;
}

async function outboxRow(c, id) {
  const { rows: [row] } = await c.query("SELECT * FROM outbox_messages WHERE id = $1", [id]);
  return row;
}

/** Simulate time passing so a backed-off row is claimable again. */
async function makeClaimable(c, id) {
  await c.query("UPDATE outbox_messages SET next_attempt_at = now() - interval '1 minute' WHERE id = $1", [id]);
}

const failingDeliver = async () => {
  throw new Error("destination refused the delivery");
};

/** Drive one outbox row to dead with a failing deliverer; returns its DLQ row. */
async function driveToDead(orgId, id) {
  for (let attempt = 1; attempt <= 5; attempt += 1) {
    const result = await asOrgClient(orgId, (c) => relayOutbox(c, orgId, { deliver: failingDeliver }));
    assert.equal(result.claimed, 1, `attempt ${attempt} claims the row`);
    assert.equal(result.failed, 1);
    if (attempt < 5) await asOrgClient(orgId, (c) => makeClaimable(c, id));
  }
  const [dlqRow] = await asOrgClient(orgId, (c) => listDlq(c, orgId, { status: "dead" }));
  return dlqRow;
}

test("relay without a deliver function throws fail-closed and claims nothing", { skip: !hasDb && skipReason }, async () => {
  const orgId = await newOrg("dlq-no-deliverer-org");
  const id = await asOrgClient(orgId, (c) => seedOutbox(c, orgId, `dlq-no-deliverer-${randomUUID()}`));
  await assert.rejects(
    asOrgClient(orgId, (c) => relayOutbox(c, orgId, {})),
    (err) => err.code === "outbox_relay_no_deliverer",
  );
  const row = await asOrgClient(orgId, (c) => outboxRow(c, id));
  assert.equal(row.status, "pending", "nothing was claimed or marked");
  assert.equal(row.attempts, 0);
});

test("success path: deliver runs once, row goes sent", { skip: !hasDb && skipReason }, async () => {
  const orgId = await newOrg("dlq-success-org");
  const id = await asOrgClient(orgId, (c) => seedOutbox(c, orgId, `dlq-success-${randomUUID()}`));
  const seen = [];
  const result = await asOrgClient(orgId, (c) => relayOutbox(c, orgId, {
    deliver: async ({ id: got, destination, eventType, payload }) => {
      seen.push({ got, destination, eventType, payload });
    },
  }));
  assert.deepEqual(result, { claimed: 1, sent: 1, failed: 0, dead: 0 });
  assert.equal(seen.length, 1);
  assert.equal(seen[0].got, id);
  assert.equal(seen[0].destination, "https://example.test/hook");
  assert.equal(seen[0].eventType, "order.placed");
  assert.deepEqual(seen[0].payload, { order: "1" });
  const row = await asOrgClient(orgId, (c) => outboxRow(c, id));
  assert.equal(row.status, "sent");
  assert.equal(row.attempts, 1, "the claim counted the attempt");
});

test("retry + backoff: first failure returns the row to pending with next_attempt_at ~2 minutes out", { skip: !hasDb && skipReason }, async () => {
  const orgId = await newOrg("dlq-backoff-org");
  const id = await asOrgClient(orgId, (c) => seedOutbox(c, orgId, `dlq-backoff-${randomUUID()}`));
  const before = Date.now();
  const result = await asOrgClient(orgId, (c) => relayOutbox(c, orgId, { deliver: failingDeliver }));
  assert.deepEqual(result, { claimed: 1, sent: 0, failed: 1, dead: 0 });
  const row = await asOrgClient(orgId, (c) => outboxRow(c, id));
  // Back to pending (the claim only ever picks pending rows) — the
  // backoff is what paces the retry, not the status.
  assert.equal(row.status, "pending");
  assert.equal(row.attempts, 1);
  assert.match(row.last_error, /destination refused the delivery/);
  const delayMs = new Date(row.next_attempt_at).getTime() - before;
  assert.ok(delayMs > 60_000 && delayMs < 180_000, `backoff after attempt 1 is 2 minutes (got ${delayMs} ms)`);
  // A backed-off row is not claimed again until its time comes.
  const again = await asOrgClient(orgId, (c) => relayOutbox(c, orgId, { deliver: failingDeliver }));
  assert.deepEqual(again, { claimed: 0, sent: 0, failed: 0, dead: 0 });
  const still = await asOrgClient(orgId, (c) => outboxRow(c, id));
  assert.equal(still.attempts, 1, "an unclaimed row is not re-attempted");
});

test("dead after 5 attempts with a DLQ row; redrive returns it to pending, failing again returns it to dead without a duplicate", { skip: !hasDb && skipReason }, async () => {
  const orgId = await newOrg("dlq-dead-org");
  const id = await asOrgClient(orgId, (c) => seedOutbox(c, orgId, `dlq-dead-${randomUUID()}`));
  const dlqRow = await driveToDead(orgId, id);
  const deadRow = await asOrgClient(orgId, (c) => outboxRow(c, id));
  assert.equal(deadRow.status, "dead");
  assert.equal(deadRow.attempts, 5);
  const dlqRows = await asOrgClient(orgId, (c) => listDlq(c, orgId));
  assert.equal(dlqRows.length, 1);
  assert.equal(dlqRows[0].id, dlqRow.id);
  assert.equal(dlqRows[0].outboxMessageId, id);
  assert.equal(dlqRows[0].status, "dead");
  assert.equal(dlqRows[0].attempts, 5);
  assert.match(dlqRows[0].failureReason, /destination refused the delivery/);
  const dlqId = dlqRows[0].id;

  // Redrive: DLQ redriven, outbox pending, attempts kept.
  const redriven = await asOrgClient(orgId, (c) => redriveDlq(c, orgId, dlqId));
  assert.equal(redriven.status, "redriven");
  assert.ok(redriven.redrivenAt !== null);
  const pendingRow = await asOrgClient(orgId, (c) => outboxRow(c, id));
  assert.equal(pendingRow.status, "pending");
  assert.equal(pendingRow.attempts, 5, "attempts are kept across a redrive");
  assert.equal(pendingRow.next_attempt_at, null, "a redriven row is immediately claimable");

  // Fail again: claim (attempt 6) -> failed -> dead, SAME DLQ row back to dead.
  const result = await asOrgClient(orgId, (c) => relayOutbox(c, orgId, { deliver: failingDeliver }));
  assert.deepEqual(result, { claimed: 1, sent: 0, failed: 1, dead: 1 });
  const deadAgain = await asOrgClient(orgId, (c) => outboxRow(c, id));
  assert.equal(deadAgain.status, "dead");
  assert.equal(deadAgain.attempts, 6);
  const dlqAfter = await asOrgClient(orgId, (c) => listDlq(c, orgId));
  assert.equal(dlqAfter.length, 1, "no duplicate DLQ row");
  assert.equal(dlqAfter[0].id, dlqId, "the same DLQ row returns to dead");
  assert.equal(dlqAfter[0].status, "dead");
  assert.equal(dlqAfter[0].attempts, 6);
});

test("claim limit: claim_outbox_messages(3) claims exactly 3 of 12 due rows; relayOutbox claims at most OUTBOX_RELAY_CLAIM_LIMIT", { skip: !hasDb && skipReason }, async () => {
  const orgId = await newOrg("dlq-claim-limit-org");
  const ids = [];
  for (let i = 0; i < 12; i += 1) {
    ids.push(await asOrgClient(orgId, (c) => seedOutbox(c, orgId, `dlq-claim-${i}-${randomUUID()}`)));
  }
  // Direct claim honours the limit (wave 0067 fix: the MATERIALIZED
  // CTE in claim_outbox_messages; before the fix claim(3) returned 12).
  const { rows: claimed } = await asOrgClient(orgId, (c) => c.query("SELECT * FROM claim_outbox_messages(3)"));
  assert.equal(claimed.length, 3, "claim(3) claims exactly 3 rows");
  const { rows: [pending] } = await asOrgClient(orgId, (c) => c.query("SELECT count(*)::int AS n FROM outbox_messages WHERE status = 'pending'"));
  assert.equal(pending.n, 9, "9 rows stay pending after claim(3)");
  // Relay half on a fresh org (sending -> pending is not a legal
  // edge, so claimed rows are never reset): the relay claims at
  // most OUTBOX_RELAY_CLAIM_LIMIT (10) of 12, and 2 on the next run.
  const relayOrgId = await newOrg("dlq-relay-limit-org");
  for (let i = 0; i < 12; i += 1) {
    await asOrgClient(relayOrgId, (c) => seedOutbox(c, relayOrgId, `dlq-relay-${i}-${randomUUID()}`));
  }
  const delivered = [];
  const first = await asOrgClient(relayOrgId, (c) => relayOutbox(c, relayOrgId, { deliver: async (row) => { delivered.push(row.id); } }));
  assert.deepEqual(first, { claimed: 10, sent: 10, failed: 0, dead: 0 });
  const second = await asOrgClient(relayOrgId, (c) => relayOutbox(c, relayOrgId, { deliver: async (row) => { delivered.push(row.id); } }));
  assert.deepEqual(second, { claimed: 2, sent: 2, failed: 0, dead: 0 });
  assert.equal(new Set(delivered).size, 12, "every row delivered exactly once across the two runs");
});

test("discard: DLQ discarded, outbox row stays dead", { skip: !hasDb && skipReason }, async () => {
  const orgId = await newOrg("dlq-discard-org");
  const id = await asOrgClient(orgId, (c) => seedOutbox(c, orgId, `dlq-discard-${randomUUID()}`));
  const dlqRow = await driveToDead(orgId, id);
  assert.ok(dlqRow, "a dead row exists to discard");
  const discarded = await asOrgClient(orgId, (c) => discardDlq(c, orgId, dlqRow.id));
  assert.equal(discarded.status, "discarded");
  const row = await asOrgClient(orgId, (c) => outboxRow(c, id));
  assert.equal(row.status, "dead", "discarding never retries or deletes the outbox row");
  const fetched = await asOrgClient(orgId, (c) => getDlq(c, orgId, dlqRow.id));
  assert.equal(fetched.status, "discarded");
});

test("redrive and discard of a non-dead row throw a named error", { skip: !hasDb && skipReason }, async () => {
  const orgId = await newOrg("dlq-notdead-org");
  const id = await asOrgClient(orgId, (c) => seedOutbox(c, orgId, `dlq-notdead-${randomUUID()}`));
  const dlqRow = await driveToDead(orgId, id);
  await asOrgClient(orgId, (c) => discardDlq(c, orgId, dlqRow.id));
  await assert.rejects(
    asOrgClient(orgId, (c) => redriveDlq(c, orgId, dlqRow.id)),
    (err) => err.code === "reliability_dlq_not_dead",
  );
  await assert.rejects(
    asOrgClient(orgId, (c) => discardDlq(c, orgId, dlqRow.id)),
    (err) => err.code === "reliability_dlq_not_dead",
  );
  await assert.rejects(
    asOrgClient(orgId, (c) => getDlq(c, orgId, randomUUID())),
    (err) => err.code === "reliability_dlq_not_found",
  );
});
