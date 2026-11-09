// Real-Postgres tests for the Wave 0074 scheduler jobs
// (tracking_poll + ndr_escalation_scan), registered in
// scheduler.mjs, as the last two jobs.
//   TEST_DATABASE_URL=<redacted>
// Test files run serially because every file resets the same disposable database.
// DO NOT run concurrently with other DB-backed suites: setupTestDb drops every table.
import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID, createHash } from "node:crypto";
import { setupTestDb, teardownTestDb, asOrg, hasDb, skipReason } from "./db-setup.mjs";
import { SCHEDULER_JOBS, runScheduler, listSchedulerRuns } from "./scheduler.mjs";
import { recordTrackingId } from "./shipments.mjs";
import { openNdrCase } from "./ndr.mjs";

let ctx;
let orgId;
let fulfillmentId;
let ndrFulfillmentId;
let ndrCaseId;

function runAsOrg(fn) {
  return asOrg(ctx.app, orgId, fn);
}

test.before(async () => {
  if (!hasDb) return;
  ctx = await setupTestDb();
  orgId = randomUUID();
  await runAsOrg(async (c) => {
    await c.query("INSERT INTO organizations (id, slug, name) VALUES ($1, $2, $3)", [orgId, "wave-0074-scheduler", "Wave 0074 Scheduler"]);
    const { rows: [brand] } = await c.query("INSERT INTO brands (org_id, slug, name) VALUES ($1, 'wave-0074-sched-brand', 'Wave 0074 Sched Brand') RETURNING id", [orgId]);
    const { rows: [store] } = await c.query(
      "INSERT INTO stores (org_id, brand_id, slug, name, default_currency, default_country) VALUES ($1, $2, $3, $4, 'USD', 'US') RETURNING id",
      [orgId, brand.id, "wave-0074-sched-store", "Wave 0074 Sched Store"],
    );
    const { rows: [customer] } = await c.query(
      "INSERT INTO customers (org_id, email, name, status) VALUES ($1, $2, $3, 'active') RETURNING id",
      [orgId, "sched-buyer@example.test", "Sched Buyer"],
    );
    const { rows: [supplier] } = await c.query(
      "INSERT INTO suppliers (org_id, name, adapter, status) VALUES ($1, $2, 'test', 'active') RETURNING id",
      [orgId, "Sched Supplier"],
    );
    async function seedFulfillment(orderNumber) {
      const cartId = randomUUID();
      await c.query(
        "INSERT INTO carts (id, store_id, session_token_hash, currency, expires_at) VALUES ($1, $2, $3, 'USD', now() + interval '1 day')",
        [cartId, store.id, createHash("sha256").update(`sched-${orderNumber}`).digest("hex")],
      );
      const checkoutId = randomUUID();
      await c.query(
        "INSERT INTO checkout_sessions (id, cart_id, currency, expires_at) VALUES ($1, $2, 'USD', now() + interval '1 hour')",
        [checkoutId, cartId],
      );
      const { rows: [order] } = await c.query(
        "INSERT INTO merchant_orders (id, store_id, checkout_id, order_number, currency, customer_id) VALUES ($1, $2, $3, $4, 'USD', $5) RETURNING id",
        [randomUUID(), store.id, checkoutId, orderNumber, customer.id],
      );
      const { rows: [purchase] } = await c.query(
        "INSERT INTO supplier_purchases (order_id, supplier_id, cost_minor, currency) VALUES ($1, $2, 500, 'USD') RETURNING id",
        [order.id, supplier.id],
      );
      const { rows: [f] } = await c.query(
        "INSERT INTO fulfillments (order_id, supplier_purchase_id, status) VALUES ($1, $2, 'pending') RETURNING id",
        [order.id, purchase.id],
      );
      return f.id;
    }
    fulfillmentId = await seedFulfillment("ORD-SCHED-1");
    ndrFulfillmentId = await seedFulfillment("ORD-SCHED-2");
    // The poll candidate: tracking set, no events yet — the test
    // carrier's scripted next step is picked_up.
    await recordTrackingId(c, orgId, { fulfillmentId, trackingNumber: "TRACK-SCHED-1", carrier: "test" });
    // The escalation candidate: an open NDR case whose 48h SLA is
    // already past (moved back by hand — the engine sets +48h).
    const opened = await openNdrCase(c, orgId, { fulfillmentId: ndrFulfillmentId, reason: "address_issue", carrierReason: null });
    ndrCaseId = opened.case.id;
    await c.query("UPDATE shipment_ndr_cases SET sla_due_at = now() - interval '1 hour' WHERE id = $1", [ndrCaseId]);
  });
});

test.after(async () => {
  if (ctx) await teardownTestDb(ctx);
});

test("scheduler: SCHEDULER_JOBS lists tracking_poll + ndr_escalation_scan as the last two jobs", { skip: !hasDb && skipReason }, async () => {
  assert.ok(SCHEDULER_JOBS.includes("tracking_poll"), "tracking_poll is registered");
  assert.ok(SCHEDULER_JOBS.includes("ndr_escalation_scan"), "ndr_escalation_scan is registered");
  assert.equal(SCHEDULER_JOBS.length, 34, "thirty-four jobs in total");
  assert.equal(SCHEDULER_JOBS.indexOf("tracking_poll"), SCHEDULER_JOBS.length - 2, "tracking_poll is the second-to-last job");
  assert.equal(SCHEDULER_JOBS.indexOf("ndr_escalation_scan"), SCHEDULER_JOBS.length - 1, "ndr_escalation_scan is the last job");
  assert.ok(SCHEDULER_JOBS.indexOf("ndr_escalation_scan") > SCHEDULER_JOBS.indexOf("tracking_poll"), "ndr_escalation_scan comes after tracking_poll");
});

test("scheduler: tracking_poll dispatches and advances a test-carrier shipment one scripted step", { skip: !hasDb && skipReason }, async () => {
  const result = await runAsOrg((c) => runScheduler(c, orgId, { job: "tracking_poll" }));
  assert.equal(result.job, "tracking_poll");
  assert.equal(result.status, "succeeded");
  assert.equal(result.outcome.polled, 1, "one candidate polled");
  assert.equal(result.outcome.advanced, 1, "the test carrier advanced one step");
  assert.deepEqual(result.outcome.skipped, []);
  const events = await runAsOrg(async (c) => {
    const { rows } = await c.query("SELECT event_type, source FROM tracking_events WHERE fulfillment_id = $1 ORDER BY created_at ASC", [fulfillmentId]);
    return rows;
  });
  assert.equal(events.length, 1, "exactly one event was recorded");
  assert.equal(events[0].event_type, "picked_up", "the scripted next step after a shared tracking id is picked_up");
  assert.equal(events[0].source, "poll", "the event came from the poll");
  // A second poll inside the 6h threshold finds nothing to do.
  const again = await runAsOrg((c) => runScheduler(c, orgId, { job: "tracking_poll" }));
  assert.equal(again.outcome.polled, 0, "no candidate within the threshold");
  assert.equal(again.outcome.advanced, 0);
  const runs = await runAsOrg((c) => listSchedulerRuns(c, orgId, { job: "tracking_poll", limit: 5 }));
  assert.ok(runs.length >= 2, "both polls were recorded as scheduler runs");
  assert.equal(runs[0].status, "succeeded");
});

test("scheduler: ndr_escalation_scan dispatches and escalates an overdue open case once", { skip: !hasDb && skipReason }, async () => {
  const result = await runAsOrg((c) => runScheduler(c, orgId, { job: "ndr_escalation_scan" }));
  assert.equal(result.job, "ndr_escalation_scan");
  assert.equal(result.status, "succeeded");
  assert.equal(result.outcome.escalated.length, 1, "one overdue case escalated");
  assert.equal(result.outcome.escalated[0], ndrCaseId);
  const after = await runAsOrg(async (c) => {
    const { rows: [row] } = await c.query("SELECT escalated_at, status FROM shipment_ndr_cases WHERE id = $1", [ndrCaseId]);
    const { rows: alerts } = await c.query("SELECT id FROM ai_alerts WHERE org_id = $1", [orgId]);
    return { row, alerts };
  });
  assert.ok(after.row.escalated_at, "the case is stamped escalated_at");
  assert.equal(after.alerts.length, 1, "one ai_alerts row was written");
  // A second scan does not re-escalate the same case.
  const again = await runAsOrg((c) => runScheduler(c, orgId, { job: "ndr_escalation_scan" }));
  assert.deepEqual(again.outcome.escalated, [], "no double escalation");
});
