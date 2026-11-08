// @botsteam-commerce/commerce-core — Wave 0066, Reliability + Security + Docs:
// SLOs + error budgets (Blueprint §26/§55).
//
// An SLO is an owner-set target per surface (storefront | api |
// checkout | webhooks) over a rolling window of windowDays ending
// on the evaluation date. Every actual is computed from real rows
// only; unknowns stay null with a named reason, never zero, never
// guessed.
//
// ACTUAL SOURCES (documented, so the owner can argue with them):
//   * storefront — ai_probes rows for probe `checkout_flow` in the
//     window (pass / total). The checkout probe is the closest real
//     availability signal the system records: it fails when there
//     is no active store, no priced variant, or no shipping rule —
//     i.e. when the storefront cannot sell. It is a proxy, named
//     as such in the measurement notes; it is never invented
//     uptime.
//   * api — NO probe records API availability, so the actual is
//     always null with reason `no_probe_for_surface`. A null is
//     reported, never a guessed 100%.
//   * checkout — merchant_orders created in the window: orders
//     with status 'paid' / all orders created in the window.
//     (Paid is the literal status 'paid'; an order that already
//     advanced past 'paid' — processing, fulfilled, delivered —
//     does NOT count as paid in this snapshot. That is the spec
//     as written; it makes the rate conservative, not wrong.)
//   * webhooks — outbox_messages created in the window: sent /
//     (sent + failed + dead). Pending / sending / cancelled rows
//     are not terminal and are excluded. outbox_messages has no
//     store column, so a store-scoped webhooks SLO is measured
//     org-wide; the notes say so.
//
// ERROR BUDGET: budget_remaining_bps =
//   (10000 - target_bps) - (10000 - actual_bps) = actual - target.
// Signed: negative means the budget is exhausted. A null actual
// gives a null budget.
//
// BREACHES + ALERTS: a breach is inserted once per (slo, period)
// while an open or acknowledged breach for it exists —
// acknowledged still counts as active for dedup, so a breach the
// owner has seen but not resolved is never duplicated (the same
// pattern bi-health.mjs uses for bi_kpi_breaches). The alert
// follows the fireRiskAlerts (ai-risk.mjs) pattern: one ai_alert
// per trigger while an open alert for that trigger exists, trigger
// `slo_breach:<sloId>:<periodStart>`, severity critical. Routing
// goes through routeAlert (reliability-ops-alerts.mjs): one
// queueNotification per enabled `email` route for severity
// `critical`. There is no owner email anywhere in the schema
// (organization_members carries only user_id), so the queued row
// is addressed to `org:<orgId>` and its payload names the reason
// `no_owner_email_on_file` — it stays QUEUED (provider 'email',
// no connected provider) until an owner email / transport exists.
// `in_app` / `webhook` routes have no notifications-channel to
// queue into, so they are reported as unroutable, never faked
// as sent.
//
// The scheduler job is `evaluateSlos` — the coordinator registers
// it as the `slo_evaluate` job. Functions never BEGIN/COMMIT; the
// caller owns the transaction.

import { z } from "zod";
import { routeAlert } from "./reliability-ops-alerts.mjs";

export const SLO_SURFACES = ["storefront", "api", "checkout", "webhooks"];
export const SLO_BREACH_STATUSES = ["open", "acknowledged", "resolved"];
// Which ai_probes probe (if any) measures a surface's availability.
// checkout / webhooks are measured from orders / outbox rows, not
// probes, so they map to null here too — the null means "not
// probe-measured", and only `api` has no source at all.
export const SURFACE_PROBES = {
  storefront: "checkout_flow",
  api: null,
  checkout: null,
  webhooks: null,
};
export const SLO_BREACH_SEVERITY = "critical";

const createSloSchema = z.object({
  storeId: z.string().uuid().nullable().optional(),
  surface: z.enum(SLO_SURFACES),
  targetBps: z.number().int().min(0).max(10000),
  windowDays: z.number().int().min(1).max(365).default(30),
  enabled: z.boolean().optional().default(true),
});

function sloError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

function validateDate(date) {
  if (typeof date !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(date) || Number.isNaN(Date.parse(`${date}T00:00:00Z`))) {
    throw sloError("invalid_date", "date must be a YYYY-MM-DD calendar date");
  }
  return date;
}

function todayUtc() {
  return new Date().toISOString().slice(0, 10);
}

function shiftDate(date, days) {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

function asDate(value) {
  if (value instanceof Date) return value.toISOString().slice(0, 10);
  return String(value).slice(0, 10);
}

function asIntOrNull(value) {
  return value === null || value === undefined ? null : Number(value);
}

async function assertStore(client, orgId, storeId) {
  if (storeId === null || storeId === undefined) return null;
  const { rows: [store] } = await client.query("SELECT id FROM stores WHERE id = $1 AND org_id = $2", [storeId, orgId]);
  if (!store) throw sloError("invalid_store", "no such store in this org");
  return store.id;
}

async function orgStoreIds(client, orgId) {
  const { rows } = await client.query("SELECT id FROM stores WHERE org_id = $1 ORDER BY created_at", [orgId]);
  return rows.map((r) => r.id);
}

function normalizeSlo(row) {
  if (!row) return row;
  return {
    id: row.id,
    orgId: row.org_id,
    storeId: row.store_id,
    surface: row.surface,
    targetBps: Number(row.target_bps),
    windowDays: Number(row.window_days),
    enabled: row.enabled,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function normalizeMeasurement(row) {
  if (!row) return row;
  return {
    id: row.id,
    orgId: row.org_id,
    storeId: row.store_id,
    sloId: row.slo_id,
    periodStart: asDate(row.period_start),
    periodEnd: asDate(row.period_end),
    actualBps: asIntOrNull(row.actual_bps),
    budgetRemainingBps: asIntOrNull(row.budget_remaining_bps),
    sampleCount: Number(row.sample_count),
    notes: row.notes ?? {},
    createdAt: row.created_at,
  };
}

function normalizeBreach(row) {
  if (!row) return row;
  return {
    id: row.id,
    orgId: row.org_id,
    storeId: row.store_id,
    sloId: row.slo_id,
    periodStart: asDate(row.period_start),
    targetBps: Number(row.target_bps),
    actualBps: asIntOrNull(row.actual_bps),
    status: row.status,
    resolvedAt: row.resolved_at,
    resolvedBy: row.resolved_by,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

// The SLO argument may be a normalized row (camelCase) or a raw DB
// row (snake_case); both are accepted.
function sloSurface(slo) {
  return slo.surface;
}

function sloStoreId(slo) {
  return slo.storeId ?? slo.store_id ?? null;
}

function sloWindowDays(slo) {
  return slo.windowDays ?? slo.window_days ?? 30;
}

function sloId(slo) {
  return slo.id;
}

// --- SLO config ---

export async function createSlo(client, orgId, input) {
  const parsed = createSloSchema.parse({
    storeId: input.storeId ?? input.store_id ?? null,
    surface: input.surface,
    targetBps: input.targetBps ?? input.target_bps,
    windowDays: input.windowDays ?? input.window_days ?? 30,
    enabled: input.enabled ?? true,
  });
  await assertStore(client, orgId, parsed.storeId);
  const { rows: [row] } = await client.query(
    `INSERT INTO reliability_slos (org_id, store_id, surface, target_bps, window_days, enabled)
     VALUES ($1, $2, $3, $4, $5, $6)
     ON CONFLICT (org_id, store_id, surface) DO UPDATE
       SET target_bps = EXCLUDED.target_bps, window_days = EXCLUDED.window_days,
           enabled = EXCLUDED.enabled, updated_at = now()
     RETURNING *`,
    [orgId, parsed.storeId, parsed.surface, parsed.targetBps, parsed.windowDays, parsed.enabled],
  );
  return normalizeSlo(row);
}

export async function listSlos(client, orgId, { storeId = null, surface = null, enabled = null } = {}) {
  const conditions = ["org_id = $1"];
  const params = [orgId];
  if (storeId !== null) {
    // A store view shows its own SLOs plus the org-wide ones.
    params.push(storeId);
    conditions.push(`(store_id IS NULL OR store_id = $${params.length})`);
  }
  if (surface !== null) {
    if (!SLO_SURFACES.includes(surface)) throw sloError("invalid_surface", `unknown SLO surface: ${surface}`);
    params.push(surface);
    conditions.push(`surface = $${params.length}`);
  }
  if (enabled !== null) {
    params.push(enabled);
    conditions.push(`enabled = $${params.length}`);
  }
  const { rows } = await client.query(
    `SELECT * FROM reliability_slos WHERE ${conditions.join(" AND ")} ORDER BY surface, store_id NULLS FIRST`,
    params,
  );
  return rows.map(normalizeSlo);
}

export async function listSloMeasurements(client, orgId, { sloId = null, storeId = null, from = null, to = null, limit = 30 } = {}) {
  if (from !== null) validateDate(from);
  if (to !== null) validateDate(to);
  const conditions = ["org_id = $1"];
  const params = [orgId];
  if (sloId !== null) { params.push(sloId); conditions.push(`slo_id = $${params.length}`); }
  if (storeId !== null) { params.push(storeId); conditions.push(`store_id = $${params.length}`); }
  if (from !== null) { params.push(from); conditions.push(`period_start >= $${params.length}::date`); }
  if (to !== null) { params.push(to); conditions.push(`period_end <= $${params.length}::date`); }
  params.push(limit);
  const { rows } = await client.query(
    `SELECT * FROM reliability_slo_measurements WHERE ${conditions.join(" AND ")} ORDER BY period_start DESC, created_at DESC LIMIT $${params.length}`,
    params,
  );
  return rows.map(normalizeMeasurement);
}

// --- Actual computation ---

// Compute the actual for one SLO over its window ending on `date`.
// Returns { sloId, surface, storeId, periodStart, periodEnd,
// actualBps, sampleCount, reason, detail, inputs }: actualBps is
// null (with a named reason) when the surface cannot be measured
// in this window — never zero, never guessed.
export async function computeSloActual(client, orgId, slo, { date = todayUtc() } = {}) {
  validateDate(date);
  const surface = sloSurface(slo);
  if (!SLO_SURFACES.includes(surface)) throw sloError("invalid_surface", `unknown SLO surface: ${surface}`);
  const storeId = sloStoreId(slo);
  await assertStore(client, orgId, storeId);
  const windowDays = sloWindowDays(slo);
  const periodStart = shiftDate(date, -(windowDays - 1));
  const periodEnd = date;
  const base = { sloId: sloId(slo), surface, storeId, periodStart, periodEnd };

  if (surface === "api") {
    return {
      ...base,
      actualBps: null,
      sampleCount: 0,
      reason: "no_probe_for_surface",
      detail: "No probe records API availability, so the API SLO cannot be measured — it is reported as unknown, never as 100%.",
      inputs: {},
    };
  }

  if (surface === "storefront") {
    const probe = SURFACE_PROBES.storefront;
    const params = [orgId, probe, periodStart, periodEnd];
    let where = "org_id = $1 AND probe = $2 AND checked_at >= $3::date AND checked_at < ($4::date + interval '1 day')";
    if (storeId !== null) {
      params.push(storeId);
      where += ` AND store_id = $${params.length}`;
    }
    const { rows: [row] } = await client.query(
      `SELECT COUNT(*)::int AS total, COUNT(*) FILTER (WHERE status = 'pass')::int AS passed FROM ai_probes WHERE ${where}`,
      params,
    );
    if (row.total === 0) {
      return {
        ...base,
        actualBps: null,
        sampleCount: 0,
        reason: "no_probe_rows_in_window",
        detail: `No ${probe} probe rows were recorded in the window ${periodStart}..${periodEnd}, so storefront availability cannot be measured.`,
        inputs: { probe },
      };
    }
    return {
      ...base,
      actualBps: Math.round((row.passed / row.total) * 10000),
      sampleCount: row.total,
      reason: null,
      detail: null,
      inputs: { probe, passedProbes: row.passed, totalProbes: row.total, source: "ai_probes:checkout_flow (proxy for storefront availability — see module header)" },
    };
  }

  if (surface === "checkout") {
    const storeIds = storeId !== null ? [storeId] : await orgStoreIds(client, orgId);
    if (storeIds.length === 0) {
      return { ...base, actualBps: null, sampleCount: 0, reason: "no_store", detail: "The org has no stores, so checkout success cannot be measured.", inputs: {} };
    }
    const { rows: [row] } = await client.query(
      `SELECT COUNT(*)::int AS total, COUNT(*) FILTER (WHERE status = 'paid')::int AS paid
         FROM merchant_orders
        WHERE store_id = ANY($1::uuid[])
          AND created_at >= $2::date AND created_at < ($3::date + interval '1 day')`,
      [storeIds, periodStart, periodEnd],
    );
    if (row.total === 0) {
      return {
        ...base,
        actualBps: null,
        sampleCount: 0,
        reason: "no_orders_in_window",
        detail: `No orders were created in the window ${periodStart}..${periodEnd}, so checkout success cannot be measured.`,
        inputs: {},
      };
    }
    return {
      ...base,
      actualBps: Math.round((row.paid / row.total) * 10000),
      sampleCount: row.total,
      reason: null,
      detail: null,
      inputs: { paidOrders: row.paid, totalOrders: row.total },
    };
  }

  // webhooks — outbox_messages has no store column, so this is
  // always org-wide even for a store-scoped SLO.
  const { rows: [row] } = await client.query(
    `SELECT COUNT(*) FILTER (WHERE status = 'sent')::int AS sent,
            COUNT(*) FILTER (WHERE status IN ('sent', 'failed', 'dead'))::int AS terminal
       FROM outbox_messages
      WHERE org_id = $1 AND created_at >= $2::date AND created_at < ($3::date + interval '1 day')`,
    [orgId, periodStart, periodEnd],
  );
  if (row.terminal === 0) {
    return {
      ...base,
      actualBps: null,
      sampleCount: 0,
      reason: "no_outbox_messages_in_window",
      detail: `No outbox messages reached a terminal state in the window ${periodStart}..${periodEnd}, so webhook delivery cannot be measured.`,
      inputs: {},
    };
  }
  return {
    ...base,
    actualBps: Math.round((row.sent / row.terminal) * 10000),
    sampleCount: row.terminal,
    reason: null,
    detail: null,
    inputs: { sentMessages: row.sent, terminalMessages: row.terminal, scope: storeId !== null ? "org-wide (outbox_messages has no store column)" : "org-wide" },
  };
}

// --- Evaluation ---

// Evaluate every enabled SLO for the window ending on `date`:
// write one measurement row per SLO (upserted per period), open a
// breach + alert + routed notification when the actual is below
// target. Returns { date, measurements, breaches, alerts,
// notifications }.
export async function evaluateSlos(client, orgId, { date = todayUtc() } = {}) {
  validateDate(date);
  const slos = await listSlos(client, orgId, { enabled: true });
  const measurements = [];
  const breaches = [];
  const alerts = [];
  const notifications = [];
  for (const slo of slos) {
    const actual = await computeSloActual(client, orgId, slo, { date });
    const budget = actual.actualBps === null ? null : actual.actualBps - slo.targetBps;
    const notes = actual.reason
      ? { reason: actual.reason, detail: actual.detail, inputs: actual.inputs }
      : { source: actual.inputs?.source ?? actual.surface, inputs: actual.inputs };
    const { rows: [measurementRow] } = await client.query(
      `INSERT INTO reliability_slo_measurements (org_id, store_id, slo_id, period_start, period_end, actual_bps, budget_remaining_bps, sample_count, notes)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb)
       ON CONFLICT (org_id, slo_id, period_start) DO UPDATE
         SET period_end = EXCLUDED.period_end, actual_bps = EXCLUDED.actual_bps,
             budget_remaining_bps = EXCLUDED.budget_remaining_bps,
             sample_count = EXCLUDED.sample_count, notes = EXCLUDED.notes
       RETURNING *`,
      [orgId, slo.storeId, slo.id, actual.periodStart, actual.periodEnd, actual.actualBps, budget, actual.sampleCount, JSON.stringify(notes)],
    );
    measurements.push(normalizeMeasurement(measurementRow));
    if (actual.actualBps === null || actual.actualBps >= slo.targetBps) continue;
    // Dedupe while an open or acknowledged breach exists for this SLO.
    const { rows: [existing] } = await client.query(
      `SELECT * FROM reliability_slo_breaches
        WHERE org_id = $1 AND slo_id = $2 AND status IN ('open', 'acknowledged')
        ORDER BY created_at DESC LIMIT 1`,
      [orgId, slo.id],
    );
    if (existing) {
      breaches.push({ ...normalizeBreach(existing), deduped: true });
      continue;
    }
    const { rows: [breachRow] } = await client.query(
      `INSERT INTO reliability_slo_breaches (org_id, store_id, slo_id, period_start, target_bps, actual_bps)
       VALUES ($1, $2, $3, $4, $5, $6) RETURNING *`,
      [orgId, slo.storeId, slo.id, actual.periodStart, slo.targetBps, actual.actualBps],
    );
    const breach = { ...normalizeBreach(breachRow), deduped: false };
    breaches.push(breach);
    const routed = await routeAlert(client, orgId, {
      severity: SLO_BREACH_SEVERITY,
      title: `SLO breach: ${slo.surface} is ${(actual.actualBps / 100).toFixed(2)}% against a ${(slo.targetBps / 100).toFixed(2)}% target`,
      body: `Surface ${slo.surface} (store ${slo.storeId ?? "org-wide"}) measured ${actual.actualBps} bps over ${actual.periodStart}..${actual.periodEnd} against a target of ${slo.targetBps} bps; error budget remaining ${budget} bps.`,
      dedupeKey: `slo_breach:${slo.id}:${actual.periodStart}`,
    });
    if (routed.alert) alerts.push(routed.alert);
    notifications.push(...routed.notifications);
  }
  return { date, measurements, breaches, alerts, notifications };
}

// --- Breach listing + transitions ---

export async function listSloBreaches(client, orgId, { storeId = null, sloId = null, status = null } = {}) {
  if (status !== null && !SLO_BREACH_STATUSES.includes(status)) throw sloError("invalid_status", `unknown SLO breach status: ${status}`);
  const conditions = ["org_id = $1"];
  const params = [orgId];
  if (storeId !== null) { params.push(storeId); conditions.push(`store_id = $${params.length}`); }
  if (sloId !== null) { params.push(sloId); conditions.push(`slo_id = $${params.length}`); }
  if (status !== null) { params.push(status); conditions.push(`status = $${params.length}`); }
  const { rows } = await client.query(
    `SELECT * FROM reliability_slo_breaches WHERE ${conditions.join(" AND ")} ORDER BY period_start DESC, created_at DESC`,
    params,
  );
  return rows.map(normalizeBreach);
}

async function transitionSloBreach(client, orgId, breachId, to, { resolvedBy = null } = {}) {
  const { rows: [breach] } = await client.query(
    "SELECT id, status FROM reliability_slo_breaches WHERE id = $1 AND org_id = $2",
    [breachId, orgId],
  );
  if (!breach) throw sloError("breach_not_found", "no such SLO breach in this org");
  const { rows: [edge] } = await client.query(
    "SELECT 1 AS ok FROM state_transitions WHERE entity = 'reliability_slo_breaches' AND from_status IS NOT DISTINCT FROM $1 AND to_status = $2",
    [breach.status, to],
  );
  if (!edge) throw sloError("invalid_transition", `SLO breach cannot move from ${breach.status} to ${to}`);
  const sets = ["status = $1", "updated_at = now()"];
  const params = [to];
  if (to === "resolved") {
    params.push(new Date().toISOString());
    sets.push(`resolved_at = $${params.length}`);
    if (resolvedBy !== null) {
      params.push(resolvedBy);
      sets.push(`resolved_by = $${params.length}`);
    }
  }
  params.push(breachId);
  const { rows: [updated] } = await client.query(
    `UPDATE reliability_slo_breaches SET ${sets.join(", ")} WHERE id = $${params.length} RETURNING *`,
    params,
  );
  return normalizeBreach(updated);
}

export async function acknowledgeSloBreach(client, orgId, breachId) {
  return transitionSloBreach(client, orgId, breachId, "acknowledged");
}

export async function resolveSloBreach(client, orgId, breachId, { resolvedBy = null } = {}) {
  return transitionSloBreach(client, orgId, breachId, "resolved", { resolvedBy });
}
