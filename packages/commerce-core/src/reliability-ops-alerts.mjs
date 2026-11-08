// @botsteam-commerce/commerce-core — Wave 0066, Reliability + Security + Docs:
// Ops alerting (Blueprint §26/§55).
//
// reliability_alert_routes is owner-set config: severity
// (info | warning | critical) -> channel (email | in_app |
// webhook). scanOpsAlerts checks five live signals and each
// finding becomes one deduped ai_alert row + a routeAlert call:
//
//   1. open SLO breaches (reliability_slo_breaches, open or
//      acknowledged) — one finding per breach, severity critical.
//   2. open ai_incidents (open / investigating / recovering /
//      failed — the same active set bi-health.mjs uses) — one
//      finding per incident, severity = the incident's severity.
//   3. scheduler jobs with >= 3 consecutive failed
//      scheduler_runs rows — one finding per job, severity warning.
//   4. outbox backlog: the oldest pending outbox_message is older
//      than 1 hour (the default threshold — the same 1-hour rule
//      the webhook_inbox probe and the health scoreboard use) —
//      one finding, severity warning.
//   5. failed-payment spike: an open (or acknowledged)
//      bi_kpi_breaches row for failed_payment_rate_bps — one
//      finding per breach row, severity high.
//
// DEDUPE: a finding is an ai_alert with trigger = its dedupeKey;
// routeAlert inserts only when no OPEN alert with that trigger
// exists, so a second scan adds nothing while the first alert
// stays open (the fireRiskAlerts pattern from ai-risk.mjs).
//
// ROUTING: routeAlert queues one notification per ENABLED route
// for the finding's severity. Only the `email` route channel has
// a notifications-channel to queue into, so only email routes
// produce a queueNotification row (channel 'email', provider
// 'email', template 'ops_alert' — the row stays QUEUED when no
// provider is connected; no transport is invented). `in_app` /
// `webhook` routes are reported as unroutable
// (`no_notification_channel_for_route`), never faked as sent.
// There is no owner email anywhere in the schema
// (organization_members carries only user_id), so the queued row
// is addressed to `org:<orgId>` and its payload names the reason
// `no_owner_email_on_file` — a record of the routing decision,
// not a deliverable address. When no route is enabled for the
// severity, the alert is still recorded and the routing result
// says so (`no_enabled_route_for_severity`).
//
// The scheduler job is `scanOpsAlerts` — the coordinator registers
// it as the `ops_alerting_scan` job. Functions never BEGIN/COMMIT;
// the caller owns the transaction.

import { z } from "zod";
import { queueNotification } from "./notifications.mjs";

export const ALERT_SEVERITIES = ["info", "warning", "critical"];
export const ALERT_CHANNELS = ["email", "in_app", "webhook"];
// ai_alerts severities are low | medium | high | critical; ops
// findings use high / critical / warning->high mapping below.
export const OPS_ALERT_SEVERITIES = ["low", "medium", "high", "critical"];
export const OUTBOX_STALE_HOURS = 1;
export const SCHEDULER_CONSECUTIVE_FAILURES = 3;

const alertRouteSchema = z.object({
  severity: z.enum(ALERT_SEVERITIES),
  channel: z.enum(ALERT_CHANNELS),
  enabled: z.boolean().optional().default(true),
});

const routeAlertSchema = z.object({
  severity: z.enum(OPS_ALERT_SEVERITIES),
  title: z.string().trim().min(1).max(300),
  body: z.string().trim().min(1).max(2000),
  dedupeKey: z.string().trim().min(1).max(200),
});

function opsError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

function validateDate(date) {
  if (typeof date !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(date) || Number.isNaN(Date.parse(`${date}T00:00:00Z`))) {
    throw opsError("invalid_date", "date must be a YYYY-MM-DD calendar date");
  }
  return date;
}

function todayUtc() {
  return new Date().toISOString().slice(0, 10);
}

function normalizeRoute(row) {
  if (!row) return row;
  return {
    id: row.id,
    orgId: row.org_id,
    severity: row.severity,
    channel: row.channel,
    enabled: row.enabled,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

// Map an alert-route severity (info | warning | critical) to the
// ai_alerts severity used for a finding routed at that severity.
function routeSeverityToAlertSeverity(severity) {
  return severity === "info" ? "low" : severity === "warning" ? "medium" : "critical";
}

// --- Alert routes (config) ---

export async function setAlertRoute(client, orgId, input) {
  const parsed = alertRouteSchema.parse(input ?? {});
  const { rows: [row] } = await client.query(
    `INSERT INTO reliability_alert_routes (org_id, severity, channel, enabled)
     VALUES ($1, $2, $3, $4)
     ON CONFLICT (org_id, severity, channel) DO UPDATE
       SET enabled = EXCLUDED.enabled, updated_at = now()
     RETURNING *`,
    [orgId, parsed.severity, parsed.channel, parsed.enabled],
  );
  return normalizeRoute(row);
}

export async function listAlertRoutes(client, orgId, { severity = null, enabled = null } = {}) {
  if (severity !== null && !ALERT_SEVERITIES.includes(severity)) throw opsError("invalid_severity", `unknown alert severity: ${severity}`);
  const conditions = ["org_id = $1"];
  const params = [orgId];
  if (severity !== null) { params.push(severity); conditions.push(`severity = $${params.length}`); }
  if (enabled !== null) { params.push(enabled); conditions.push(`enabled = $${params.length}`); }
  const { rows } = await client.query(
    `SELECT * FROM reliability_alert_routes WHERE ${conditions.join(" AND ")} ORDER BY severity, channel`,
    params,
  );
  return rows.map(normalizeRoute);
}

// --- Routing ---

// Record one alert (deduped by open trigger) and route it per the
// enabled alert routes for the severity. Returns
// { alert, deduped, routes, notifications }: alert is null when an
// open alert with the same dedupeKey already exists; routes names
// every enabled route and what happened to it; notifications holds
// the queueNotification results (email routes only).
export async function routeAlert(client, orgId, input) {
  const parsed = routeAlertSchema.parse(input ?? {});
  const { rows: [existing] } = await client.query(
    "SELECT id, trigger, severity, message, status FROM ai_alerts WHERE org_id = $1 AND trigger = $2 AND status = 'open' LIMIT 1",
    [orgId, parsed.dedupeKey],
  );
  if (existing) {
    return { alert: null, deduped: true, routes: [], notifications: [] };
  }
  const message = `${parsed.title} — ${parsed.body}`;
  const { rows: [alert] } = await client.query(
    `INSERT INTO ai_alerts (org_id, trigger, severity, message)
     VALUES ($1, $2, $3, $4) RETURNING id, trigger, severity, message, status`,
    [orgId, parsed.dedupeKey, parsed.severity, message],
  );
  // Which route severity does this alert severity map to? The
  // route table keys on info | warning | critical.
  const routeSeverity = parsed.severity === "critical" ? "critical" : parsed.severity === "low" ? "info" : "warning";
  const routes = await listAlertRoutes(client, orgId, { severity: routeSeverity, enabled: true });
  const routed = [];
  const notifications = [];
  if (routes.length === 0) {
    routed.push({ severity: routeSeverity, channel: null, queued: false, reason: "no_enabled_route_for_severity" });
  }
  for (const route of routes) {
    if (route.channel !== "email") {
      routed.push({ severity: route.severity, channel: route.channel, queued: false, reason: "no_notification_channel_for_route" });
      continue;
    }
    const queued = await queueNotification(client, orgId, {
      channel: "email",
      provider: "email",
      template: "ops_alert",
      recipient: `org:${orgId}`,
      payload: {
        dedupeKey: parsed.dedupeKey,
        severity: parsed.severity,
        title: parsed.title,
        body: parsed.body,
        reason: "no_owner_email_on_file",
      },
      idempotencyKey: `ops-alert:${parsed.dedupeKey}:email`,
    });
    routed.push({ severity: route.severity, channel: route.channel, queued: true, notificationId: queued.id });
    notifications.push({ ...queued, channel: "email", template: "ops_alert" });
  }
  return { alert, deduped: false, routes: routed, notifications };
}

// --- Ops scan ---

// Check the five live signals and route one alert per finding.
// { date } is the evaluation date label (validated when given);
// the signals themselves are current state (open rows, latest
// scheduler runs, outbox age as of now). staleHours defaults to
// the 1-hour rule; pass a larger value only deliberately.
export async function scanOpsAlerts(client, orgId, { date = todayUtc(), staleHours = OUTBOX_STALE_HOURS } = {}) {
  validateDate(date);
  if (!Number.isFinite(staleHours) || staleHours <= 0) throw opsError("invalid_stale_hours", "staleHours must be a positive number");
  const findings = [];

  async function recordFinding(check, severity, title, body, dedupeKey) {
    const routed = await routeAlert(client, orgId, { severity, title, body, dedupeKey });
    findings.push({
      check,
      severity,
      title,
      body,
      dedupeKey,
      alert: routed.alert,
      deduped: routed.deduped,
      routes: routed.routes,
      notifications: routed.notifications,
    });
    return routed;
  }

  // (1) Open SLO breaches — one finding per breach.
  {
    const { rows } = await client.query(
      `SELECT b.*, s.surface FROM reliability_slo_breaches b
         JOIN reliability_slos s ON s.id = b.slo_id
        WHERE b.org_id = $1 AND b.status IN ('open', 'acknowledged')
        ORDER BY b.created_at ASC`,
      [orgId],
    );
    for (const breach of rows) {
      await recordFinding(
        "slo_breach",
        "critical",
        `Open SLO breach: ${breach.surface} is ${breach.actual_bps === null ? "unknown" : `${(breach.actual_bps / 100).toFixed(2)}%`} against a ${(breach.target_bps / 100).toFixed(2)}% target`,
        `SLO breach ${breach.id} (status ${breach.status}) for surface ${breach.surface}, period starting ${String(breach.period_start).slice(0, 10)}: actual ${breach.actual_bps ?? "null"} bps, target ${breach.target_bps} bps.`,
        `ops:slo_breach:${breach.id}`,
      );
    }
  }

  // (2) Open AI incidents — one finding per incident.
  {
    const { rows } = await client.query(
      `SELECT * FROM ai_incidents
        WHERE org_id = $1 AND status IN ('open', 'investigating', 'recovering', 'failed')
        ORDER BY created_at ASC`,
      [orgId],
    );
    for (const incident of rows) {
      await recordFinding(
        "ai_incident",
        incident.severity,
        `Open incident: ${incident.probe} — ${incident.title}`,
        `Incident ${incident.id} (probe ${incident.probe}, severity ${incident.severity}, status ${incident.status}) is still open.`,
        `ops:incident:${incident.id}`,
      );
    }
  }

  // (3) Scheduler jobs with >= 3 consecutive failed runs.
  {
    const { rows: jobs } = await client.query(
      "SELECT DISTINCT job FROM scheduler_runs WHERE org_id = $1",
      [orgId],
    );
    for (const { job } of jobs) {
      const { rows: runs } = await client.query(
        `SELECT status FROM scheduler_runs WHERE org_id = $1 AND job = $2
          ORDER BY started_at DESC, created_at DESC LIMIT 10`,
        [orgId, job],
      );
      let consecutiveFailed = 0;
      for (const run of runs) {
        if (run.status !== "failed") break;
        consecutiveFailed += 1;
      }
      if (consecutiveFailed < SCHEDULER_CONSECUTIVE_FAILURES) continue;
      await recordFinding(
        "scheduler_failures",
        "high",
        `Scheduler job ${job} failed ${consecutiveFailed} times in a row`,
        `Job ${job} has ${consecutiveFailed} consecutive failed scheduler_runs (threshold ${SCHEDULER_CONSECUTIVE_FAILURES}). The latest run is the most recent failure.`,
        `ops:scheduler:${job}`,
      );
    }
  }

  // (4) Outbox backlog: oldest pending outbox message older than the threshold.
  {
    const { rows: [backlog] } = await client.query(
      `SELECT COUNT(*)::int AS n, MIN(created_at) AS oldest FROM outbox_messages
        WHERE org_id = $1 AND status = 'pending' AND created_at < now() - ($2 * interval '1 hour')`,
      [orgId, staleHours],
    );
    if (backlog.n > 0) {
      await recordFinding(
        "outbox_backlog",
        "high",
        `Outbox backlog: ${backlog.n} pending message(s) older than ${staleHours}h`,
        `${backlog.n} outbox message(s) have been pending since ${backlog.oldest} (older than the ${staleHours}-hour threshold); the oldest is ${backlog.oldest}.`,
        "ops:outbox_backlog",
      );
    }
  }

  // (5) Failed-payment spike: an open bi_kpi_breaches row for failed_payment_rate_bps.
  {
    const { rows } = await client.query(
      `SELECT * FROM bi_kpi_breaches
        WHERE org_id = $1 AND kpi = 'failed_payment_rate_bps' AND status IN ('open', 'acknowledged')
        ORDER BY breach_date DESC, created_at DESC`,
      [orgId],
    );
    for (const breach of rows) {
      await recordFinding(
        "failed_payment_spike",
        "high",
        `Failed-payment spike: ${breach.actual_value} bps against a ${breach.threshold_value} bps threshold`,
        `KPI breach ${breach.id} for failed_payment_rate_bps on ${String(breach.breach_date).slice(0, 10)} (status ${breach.status}): actual ${breach.actual_value}, threshold ${breach.threshold_value}.`,
        `ops:failed_payment_spike:${breach.id}`,
      );
    }
  }

  return { date, findings };
}

// Re-exported for callers that route a finding at a route severity
// (info | warning | critical) rather than an ai_alerts severity.
export { routeSeverityToAlertSeverity };
