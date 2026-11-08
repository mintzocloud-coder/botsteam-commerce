// Real-Postgres tests for the Wave 0066 ops-alerting engine
// (reliability-ops-alerts.mjs): alert-route CRUD, routeAlert
// dedupe + routing, and scanOpsAlerts finding each of the five
// check types (open SLO breach, open AI incident, >=3 consecutive
// failed scheduler runs, stale outbox backlog, failed-payment
// KPI breach) plus scan dedupe.
//
//   TEST_DATABASE_URL=postgres://commerce_test:commerce_test@localhost:5432/commerce_test_66a node --test packages/commerce-core/src/reliability-ops-alerts.test.mjs
//
// Test files run serially because every file resets the same
// disposable database. DO NOT run concurrently with other
// DB-backed suites: setupTestDb drops every table.
import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { setupTestDb, teardownTestDb, asOrg, hasDb, skipReason } from "./db-setup.mjs";
import { setAlertRoute, listAlertRoutes, scanOpsAlerts, routeAlert } from "./reliability-ops-alerts.mjs";
import { createSlo } from "./reliability-slo.mjs";

let ctx;
const DAY = "2026-11-07";
const TS = "2026-11-07T10:00:00Z";

test.before(async () => {
  if (!hasDb) return;
  ctx = await setupTestDb();
});
test.after(async () => {
  if (ctx) await teardownTestDb(ctx);
});

function runAsOrg(orgId, fn) {
  return asOrg(ctx.app, orgId, fn);
}

async function seedOrgStore(client, orgId, slug) {
  await client.query("INSERT INTO organizations (id, slug, name) VALUES ($1, $2, $3) ON CONFLICT (id) DO NOTHING", [orgId, slug, `${slug} Org`]);
  const { rows: [brand] } = await client.query(
    "INSERT INTO brands (org_id, slug, name) VALUES ($1, $2, $3) RETURNING id",
    [orgId, `${slug}-brand`, `${slug} Brand`],
  );
  const { rows: [store] } = await client.query(
    "INSERT INTO stores (org_id, brand_id, slug, name, default_currency, default_country, status) VALUES ($1, $2, $3, $4, 'USD', 'US', 'active') RETURNING id",
    [orgId, brand.id, `${slug}-store`, `${slug} Store`],
  );
  return { brandId: brand.id, storeId: store.id };
}

async function countAlerts(client, orgId) {
  const { rows: [row] } = await client.query("SELECT COUNT(*)::int AS n FROM ai_alerts WHERE org_id = $1 AND status = 'open'", [orgId]);
  return row.n;
}

async function countNotifications(client, orgId) {
  const { rows: [row] } = await client.query("SELECT COUNT(*)::int AS n FROM notifications WHERE org_id = $1", [orgId]);
  return row.n;
}

test("alert route CRUD with Zod validation and upsert", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  await runAsOrg(orgId, async (c) => {
    await seedOrgStore(c, orgId, "ops-routes");
    const created = await setAlertRoute(c, orgId, { severity: "critical", channel: "email" });
    assert.equal(created.severity, "critical");
    assert.equal(created.channel, "email");
    assert.equal(created.enabled, true);
    const disabled = await setAlertRoute(c, orgId, { severity: "critical", channel: "email", enabled: false });
    assert.equal(disabled.id, created.id);
    assert.equal(disabled.enabled, false);
    await setAlertRoute(c, orgId, { severity: "warning", channel: "webhook", enabled: true });
    const all = await listAlertRoutes(c, orgId, {});
    assert.equal(all.length, 2);
    const critical = await listAlertRoutes(c, orgId, { severity: "critical" });
    assert.equal(critical.length, 1);
    const enabledOnly = await listAlertRoutes(c, orgId, { enabled: true });
    assert.equal(enabledOnly.length, 1);
    assert.equal(enabledOnly[0].channel, "webhook");
    await assert.rejects(
      setAlertRoute(c, orgId, { severity: "fatal", channel: "email" }),
      (err) => err.issues?.[0]?.path?.includes("severity") === true,
    );
    await assert.rejects(
      setAlertRoute(c, orgId, { severity: "critical", channel: "pigeon" }),
      (err) => err.issues?.[0]?.path?.includes("channel") === true,
    );
    await assert.rejects(
      listAlertRoutes(c, orgId, { severity: "fatal" }),
      (err) => err.code === "invalid_severity",
    );
  });
});

test("routeAlert dedupes while open and queues only email routes", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  await runAsOrg(orgId, async (c) => {
    await seedOrgStore(c, orgId, "ops-route-alert");
    await setAlertRoute(c, orgId, { severity: "critical", channel: "email", enabled: true });
    await setAlertRoute(c, orgId, { severity: "critical", channel: "webhook", enabled: true });
    const first = await routeAlert(c, orgId, { severity: "critical", title: "Test alert", body: "Something broke.", dedupeKey: "ops:test:1" });
    assert.equal(first.deduped, false);
    assert.ok(first.alert);
    assert.equal(first.alert.severity, "critical");
    assert.equal(first.notifications.length, 1, "only the email route queues a notification");
    assert.equal(first.notifications[0].channel, "email");
    const webhookRoute = first.routes.find((r) => r.channel === "webhook");
    assert.equal(webhookRoute.queued, false);
    assert.equal(webhookRoute.reason, "no_notification_channel_for_route");
    const { rows: [queued] } = await c.query("SELECT * FROM notifications WHERE org_id = $1", [orgId]);
    assert.equal(queued.status, "queued");
    assert.equal(queued.template, "ops_alert");
    // Second call with the same key: deduped, nothing new.
    const second = await routeAlert(c, orgId, { severity: "critical", title: "Test alert", body: "Something broke.", dedupeKey: "ops:test:1" });
    assert.equal(second.deduped, true);
    assert.equal(second.alert, null);
    assert.equal(await countAlerts(c, orgId), 1);
    assert.equal(await countNotifications(c, orgId), 1);
    // No route enabled for the severity: the alert is still recorded, nothing queued.
    const noRoute = await routeAlert(c, orgId, { severity: "low", title: "Info alert", body: "FYI.", dedupeKey: "ops:test:info" });
    assert.equal(noRoute.deduped, false);
    assert.ok(noRoute.alert);
    assert.equal(noRoute.notifications.length, 0);
    assert.equal(noRoute.routes[0].reason, "no_enabled_route_for_severity");
    await assert.rejects(
      routeAlert(c, orgId, { severity: "fatal", title: "x", body: "y", dedupeKey: "ops:test:bad" }),
      (err) => err.issues?.[0]?.path?.includes("severity") === true,
    );
  });
});

test("scan finds all five check types and dedupes on a second scan", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  await runAsOrg(orgId, async (c) => {
    const { storeId } = await seedOrgStore(c, orgId, "ops-scan");
    await setAlertRoute(c, orgId, { severity: "critical", channel: "email", enabled: true });
    await setAlertRoute(c, orgId, { severity: "warning", channel: "email", enabled: true });

    // (1) Open SLO breach: seed the SLO + breach rows directly.
    const slo = await createSlo(c, orgId, { storeId, surface: "checkout", targetBps: 9000, windowDays: 30 });
    await c.query(
      "INSERT INTO reliability_slo_breaches (org_id, store_id, slo_id, period_start, target_bps, actual_bps) VALUES ($1, $2, $3, $4, 9000, 7500)",
      [orgId, storeId, slo.id, "2026-10-09"],
    );

    // (2) Open AI incident.
    await c.query(
      "INSERT INTO ai_incidents (org_id, store_id, probe, severity, title, diagnosis) VALUES ($1, $2, 'checkout_flow', 'high', 'checkout_flow: no active variant', '{}'::jsonb)",
      [orgId, storeId],
    );

    // (3) Scheduler job with 3 consecutive failed runs (plus an
    // older succeeded run, proving consecutiveness), and a second
    // job with only 2 failures (no finding).
    const failedAt = ["2026-11-07T09:00:00Z", "2026-11-07T08:00:00Z", "2026-11-07T07:00:00Z"];
    for (const at of failedAt) {
      await c.query(
        "INSERT INTO scheduler_runs (org_id, job, status, started_at, finished_at) VALUES ($1, 'notification_flush', 'failed', $2, $2)",
        [orgId, at],
      );
    }
    await c.query(
      "INSERT INTO scheduler_runs (org_id, job, status, started_at, finished_at) VALUES ($1, 'notification_flush', 'succeeded', '2026-11-07T06:00:00Z', '2026-11-07T06:00:00Z')",
      [orgId],
    );
    for (const at of ["2026-11-07T09:00:00Z", "2026-11-07T08:00:00Z"]) {
      await c.query(
        "INSERT INTO scheduler_runs (org_id, job, status, started_at, finished_at) VALUES ($1, 'stale_outbox_probe', 'failed', $2, $2)",
        [orgId, at],
      );
    }

    // (4) Outbox backlog: one pending message older than 1h, one fresh.
    await c.query(
      "INSERT INTO outbox_messages (org_id, destination, event_type, payload, idempotency_key, status, created_at) VALUES ($1, 'test', 'order.placed', '{}'::jsonb, $2, 'pending', now() - interval '2 hours')",
      [orgId, `key-${randomUUID()}`],
    );
    await c.query(
      "INSERT INTO outbox_messages (org_id, destination, event_type, payload, idempotency_key, status, created_at) VALUES ($1, 'test', 'order.placed', '{}'::jsonb, $2, 'pending', now())",
      [orgId, `key-${randomUUID()}`],
    );

    // (5) Failed-payment spike: open KPI breach row.
    await c.query(
      "INSERT INTO bi_kpi_breaches (org_id, store_id, kpi, threshold_value, actual_value, breach_date) VALUES ($1, $2, 'failed_payment_rate_bps', 2000, 2500, $3)",
      [orgId, storeId, DAY],
    );

    const first = await scanOpsAlerts(c, orgId, { date: DAY });
    assert.equal(first.date, DAY);
    assert.equal(first.findings.length, 5);
    const checks = first.findings.map((f) => f.check).sort();
    assert.deepEqual(checks, ["ai_incident", "failed_payment_spike", "outbox_backlog", "scheduler_failures", "slo_breach"]);
    for (const finding of first.findings) {
      assert.equal(finding.deduped, false, `${finding.check} should open a fresh alert`);
      assert.ok(finding.alert, `${finding.check} should have an alert row`);
      assert.equal(finding.notifications.length, 1, `${finding.check} should queue one email notification`);
    }
    assert.equal(await countAlerts(c, orgId), 5);
    assert.equal(await countNotifications(c, orgId), 5);
    const { rows: [queued] } = await c.query("SELECT status, COUNT(*)::int AS n FROM notifications WHERE org_id = $1 GROUP BY status", [orgId]);
    assert.equal(queued.status, "queued");
    assert.equal(queued.n, 5);
    // The scheduler finding names the job and the failure count.
    const schedulerFinding = first.findings.find((f) => f.check === "scheduler_failures");
    assert.match(schedulerFinding.title, /notification_flush/);
    assert.match(schedulerFinding.title, /3 times/);
    // The outbox finding names the stale count.
    const outboxFinding = first.findings.find((f) => f.check === "outbox_backlog");
    assert.match(outboxFinding.title, /1 pending/);

    // Second scan: every finding dedupes, nothing new is added.
    const second = await scanOpsAlerts(c, orgId, { date: DAY });
    assert.equal(second.findings.length, 5);
    assert.ok(second.findings.every((f) => f.deduped === true));
    assert.equal(await countAlerts(c, orgId), 5);
    assert.equal(await countNotifications(c, orgId), 5);
  });
});

test("scan with nothing wrong finds nothing", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  await runAsOrg(orgId, async (c) => {
    await seedOrgStore(c, orgId, "ops-scan-clean");
    await setAlertRoute(c, orgId, { severity: "critical", channel: "email", enabled: true });
    const result = await scanOpsAlerts(c, orgId, { date: DAY });
    assert.deepEqual(result.findings, []);
    assert.equal(await countAlerts(c, orgId), 0);
    await assert.rejects(
      scanOpsAlerts(c, orgId, { date: "not-a-date" }),
      (err) => err.code === "invalid_date",
    );
    await assert.rejects(
      scanOpsAlerts(c, orgId, { date: DAY, staleHours: 0 }),
      (err) => err.code === "invalid_stale_hours",
    );
  });
});
