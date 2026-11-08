// Real-Postgres tests for the Wave 0066 retention engine
// (reliability-retention.mjs).
//
//   TEST_DATABASE_URL=postgres://commerce_test:commerce_test@localhost:5432/commerce_test_66d node --test packages/commerce-core/src/reliability-retention.test.mjs
//
// Test files run serially because every file resets the same
// disposable database. DO NOT run concurrently with other
// DB-backed suites: setupTestDb drops every table.
import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID, createHash } from "node:crypto";
import { setupTestDb, teardownTestDb, asOrg, hasDb, skipReason } from "./db-setup.mjs";
import {
  setRetentionPolicy,
  listRetentionPolicies,
  dryRunRetention,
  executeRetentionRun,
  cancelRetentionRun,
  listRetentionRuns,
} from "./reliability-retention.mjs";

let ctx;
let orgId;
let storeId;
let oldCustomerId;
let recentCustomerId;
let oldOrderId;

function tokenHash(seed) {
  return createHash("sha256").update(seed).digest("hex");
}

test.before(async () => {
  if (!hasDb) return;
  ctx = await setupTestDb();
  orgId = randomUUID();
  await asOrg(ctx.app, orgId, async (c) => {
    await c.query("INSERT INTO organizations (id, slug, name) VALUES ($1, $2, $3)", [orgId, "reliability-retention-org", "Reliability Retention Org"]);
    const { rows: [brand] } = await c.query("INSERT INTO brands (org_id, slug, name) VALUES ($1, 'retention-brand', 'Retention Brand') RETURNING id", [orgId]);
    const { rows: [store] } = await c.query(
      "INSERT INTO stores (org_id, brand_id, slug, name, default_currency, default_country, status) VALUES ($1, $2, $3, $4, 'USD', 'US', 'active') RETURNING id",
      [orgId, brand.id, "retention-store", "Retention Store"],
    );
    storeId = store.id;
    // Old + recent rows per class. Dates are explicit so the
    // retain_days cutoffs are deterministic.
    await c.query(
      "INSERT INTO analytics_facts (org_id, event_type, source, source_event_id, occurred_at, payload) VALUES ($1, 'page_view', 'test', $2, now() - interval '40 days', '{}'::jsonb)",
      [orgId, `old-fact-${randomUUID()}`],
    );
    await c.query(
      "INSERT INTO analytics_facts (org_id, event_type, source, source_event_id, occurred_at, payload) VALUES ($1, 'page_view', 'test', $2, now() - interval '1 day', '{}'::jsonb)",
      [orgId, `recent-fact-${randomUUID()}`],
    );
    await c.query(
      `INSERT INTO notifications (org_id, store_id, channel, template, recipient, status, idempotency_key, created_at)
       VALUES ($1, $2, 'email', 'test', 'old@example.test', 'queued', $3, now() - interval '10 days')`,
      [orgId, store.id, `old-notif-${randomUUID()}`],
    );
    await c.query(
      `INSERT INTO notifications (org_id, store_id, channel, template, recipient, status, idempotency_key, created_at)
       VALUES ($1, $2, 'email', 'test', 'recent@example.test', 'queued', $3, now() - interval '1 hour')`,
      [orgId, store.id, `recent-notif-${randomUUID()}`],
    );
    await c.query(
      "INSERT INTO scheduler_runs (org_id, job, status, started_at, created_at) VALUES ($1, 'notification_flush', 'succeeded', now() - interval '10 days', now() - interval '10 days')",
      [orgId],
    );
    await c.query(
      "INSERT INTO reliability_search_analytics (org_id, store_id, query, result_count, consent, searched_at) VALUES ($1, $2, 'old query', 3, true, now() - interval '10 days')",
      [orgId, store.id],
    );
    await c.query(
      "INSERT INTO reliability_search_analytics (org_id, store_id, query, result_count, consent, searched_at) VALUES ($1, $2, 'recent query', 1, true, now() - interval '1 hour')",
      [orgId, store.id],
    );
    await c.query(
      "INSERT INTO audit_events (org_id, actor_type, actor_ref, entity_type, entity_id, action, details, created_at) VALUES ($1, 'system', 'test', 'test', NULL, 'test_old', '{}'::jsonb, now() - interval '10 days')",
      [orgId],
    );
    const { rows: [oldCustomer] } = await c.query(
      "INSERT INTO customers (org_id, email, name, phone, created_at) VALUES ($1, $2, 'Old Customer', '+1-555-0199', now() - interval '10 days') RETURNING id",
      [orgId, `old-customer-${randomUUID().slice(0, 8)}@example.test`],
    );
    oldCustomerId = oldCustomer.id;
    const { rows: [recentCustomer] } = await c.query(
      "INSERT INTO customers (org_id, email, name, created_at) VALUES ($1, $2, 'Recent Customer', now() - interval '1 hour') RETURNING id",
      [orgId, `recent-customer-${randomUUID().slice(0, 8)}@example.test`],
    );
    recentCustomerId = recentCustomer.id;
    // One old order: retention must never delete orders.
    const { rows: [cart] } = await c.query(
      "INSERT INTO carts (store_id, session_token_hash, currency, expires_at) VALUES ($1, $2, 'USD', now() + interval '1 day') RETURNING id",
      [store.id, tokenHash("retention-cart")],
    );
    const { rows: [checkout] } = await c.query("INSERT INTO checkout_sessions (cart_id, currency, expires_at) VALUES ($1, 'USD', now() + interval '1 hour') RETURNING id", [cart.id]);
    const { rows: [seq] } = await c.query("SELECT nextval('order_number_seq') AS n");
    const { rows: [order] } = await c.query(
      `INSERT INTO merchant_orders (store_id, checkout_id, order_number, status, currency, created_at)
       VALUES ($1, $2, $3, 'placed', 'USD', now() - interval '10 days') RETURNING id`,
      [store.id, checkout.id, `ORD-retention-${seq.n}`],
    );
    oldOrderId = order.id;
  });
});

test.after(async () => {
  if (ctx) await teardownTestDb(ctx);
});

const asOrgClient = (fn) => asOrg(ctx.app, orgId, fn);
const codeIs = (code) => (err) => err.code === code;

async function countRows(table, where = "") {
  const { rows } = await asOrgClient((c) =>
    c.query(`SELECT COUNT(*)::int AS n FROM ${table} WHERE org_id = $1 ${where}`, [orgId]),
  );
  return rows[0].n;
}

test("retention: policies validate class and retain_days", { skip: !hasDb && skipReason }, async () => {
  await assert.rejects(
    asOrgClient((c) => setRetentionPolicy(c, orgId, { dataClass: "everything", retainDays: 30, enabled: true })),
    codeIs("retention_bad_class"),
  );
  await assert.rejects(
    asOrgClient((c) => setRetentionPolicy(c, orgId, { dataClass: "notifications", retainDays: 0, enabled: true })),
    codeIs("retention_bad_retain_days"),
  );
  await assert.rejects(
    asOrgClient((c) => setRetentionPolicy(c, orgId, { dataClass: "notifications", retainDays: 3651, enabled: true })),
    codeIs("retention_bad_retain_days"),
  );
  const policy = await asOrgClient((c) => setRetentionPolicy(c, orgId, { dataClass: "notifications", retainDays: 5, enabled: false }));
  assert.equal(policy.dataClass, "notifications");
  assert.equal(policy.retainDays, 5);
  assert.equal(policy.enabled, false, "enabled defaults to off — nothing is deleted without an explicit opt-in");
});

test("retention: dry run counts without deleting; execute applies only the recorded report; orders are never deleted", { skip: !hasDb && skipReason }, async () => {
  await asOrgClient((c) => setRetentionPolicy(c, orgId, { dataClass: "analytics_events", retainDays: 30, enabled: true }));
  await asOrgClient((c) => setRetentionPolicy(c, orgId, { dataClass: "notifications", retainDays: 5, enabled: true }));
  await asOrgClient((c) => setRetentionPolicy(c, orgId, { dataClass: "search_analytics", retainDays: 5, enabled: true }));
  await asOrgClient((c) => setRetentionPolicy(c, orgId, { dataClass: "audit_events", retainDays: 5, enabled: true }));
  await asOrgClient((c) => setRetentionPolicy(c, orgId, { dataClass: "orders_pii", retainDays: 5, enabled: true }));
  await asOrgClient((c) => setRetentionPolicy(c, orgId, { dataClass: "scheduler_runs", retainDays: 5, enabled: false }));
  const policies = await asOrgClient((c) => listRetentionPolicies(c, orgId));
  assert.equal(policies.length, 6);
  assert.equal(policies.find((p) => p.dataClass === "scheduler_runs").enabled, false);

  const before = {
    facts: await countRows("analytics_facts"),
    notifications: await countRows("notifications"),
    search: await countRows("reliability_search_analytics"),
    audit: await countRows("audit_events"),
    customers: await countRows("customers"),
    orders: await asOrgClient((c) => c.query("SELECT COUNT(*)::int AS n FROM merchant_orders")).then((r) => r.rows[0].n),
  };
  assert.deepEqual(before, { facts: 2, notifications: 2, search: 2, audit: 1, customers: 2, orders: 1 });

  const run = await asOrgClient((c) => dryRunRetention(c, orgId));
  assert.equal(run.status, "dry_run");
  assert.deepEqual(run.report.perClass, {
    analytics_events: { count: 1, action: "delete", retainDays: 30 },
    audit_events: { count: 1, action: "retain", retainDays: 5 },
    notifications: { count: 1, action: "delete", retainDays: 5 },
    orders_pii: { count: 1, action: "anonymize", retainDays: 5 },
    search_analytics: { count: 1, action: "delete", retainDays: 5 },
  }, "only enabled policies are counted; the disabled scheduler_runs policy is absent");
  // Nothing was deleted by the dry run.
  assert.equal(await countRows("analytics_facts"), 2);
  assert.equal(await countRows("notifications"), 2);
  assert.equal(await countRows("customers"), 2);

  const { run: executed, applied } = await asOrgClient((c) => executeRetentionRun(c, orgId, run.id));
  assert.equal(executed.status, "executed");
  assert.ok(executed.executedAt);
  assert.deepEqual(applied, {
    analytics_events: { count: 1, action: "delete" },
    audit_events: { count: 0, action: "retain", retained: 1 },
    notifications: { count: 1, action: "delete" },
    orders_pii: { count: 1, action: "anonymize" },
    search_analytics: { count: 1, action: "delete" },
  });
  assert.equal(await countRows("analytics_facts"), 1, "only the old fact is gone");
  assert.equal(await countRows("notifications"), 1, "only the old notification is gone");
  assert.equal(await countRows("reliability_search_analytics"), 1, "only the old search row is gone");
  assert.equal(await countRows("audit_events"), 1, "audit rows are retained — the journal is append-only");
  assert.equal(await countRows("scheduler_runs"), 1, "the disabled class was never touched");
  // The old customer is anonymized, not deleted; the recent one is untouched.
  const oldCustomer = await asOrgClient((c) => c.query("SELECT email, name, phone FROM customers WHERE id = $1", [oldCustomerId]));
  assert.equal(oldCustomer.rows[0].email, `erased-${oldCustomerId}@invalid`);
  assert.equal(oldCustomer.rows[0].name, null);
  assert.equal(oldCustomer.rows[0].phone, null);
  const recentCustomer = await asOrgClient((c) => c.query("SELECT email, name FROM customers WHERE id = $1", [recentCustomerId]));
  assert.match(recentCustomer.rows[0].email, /recent-customer-/);
  assert.equal(recentCustomer.rows[0].name, "Recent Customer");
  // The old order still exists.
  const order = await asOrgClient((c) => c.query("SELECT id FROM merchant_orders WHERE id = $1", [oldOrderId]));
  assert.equal(order.rows.length, 1, "orders are never deleted by retention");
  // A second execute on the same run is refused.
  await assert.rejects(
    asOrgClient((c) => executeRetentionRun(c, orgId, run.id)),
    codeIs("retention_run_not_dry_run"),
  );
});

test("retention: a dry run can be cancelled and never executes", { skip: !hasDb && skipReason }, async () => {
  const run = await asOrgClient((c) => dryRunRetention(c, orgId));
  assert.equal(run.status, "dry_run");
  const cancelled = await asOrgClient((c) => cancelRetentionRun(c, orgId, run.id));
  assert.equal(cancelled.status, "cancelled");
  await assert.rejects(
    asOrgClient((c) => executeRetentionRun(c, orgId, run.id)),
    codeIs("retention_run_not_dry_run"),
  );
  const runs = await asOrgClient((c) => listRetentionRuns(c, orgId));
  assert.deepEqual(runs.map((r) => r.status), ["cancelled", "executed"]);
});
