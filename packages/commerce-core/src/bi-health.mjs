// @botsteam-commerce/commerce-core — Wave 0065, BI Wave 2 (part 1):
// Health scoreboard (Blueprint §49).
//
// A composite 0-100 health score per (org, store, day) plus
// owner-set KPI thresholds and breach tracking. Everything is
// computed from real rows only; unknowns stay null with a named
// reason, never zero, never guessed.
//
// SCORE FORMULA (documented so the owner can argue with it):
//   score = 100 - probeDeduction - incidentDeduction
//               - staleDeduction - qualityDeduction, clamped 0..100.
//   * probes (max 40): runAllProbes (ai-qa.mjs) is run for the
//     scope and each failed probe costs 40/7 points (pass rate
//     scaled to 40). A failing probe also opens an incident via
//     runProbe, so the incident deduction below counts the same
//     failure a second time, at a lower weight — deliberate: a
//     failing probe is both a missed check and live trouble.
//   * open incidents (max 30): critical 15, high 10, medium 5,
//     low 2 per open incident (status open/investigating/
//     recovering/failed), capped at 30.
//   * stale outbox/inbox (max 20): the webhook_inbox probe's own
//     evidence is reused, not re-queried — stale pending outbox
//     > 0 costs 10, unapplied payment events > 0 costs 10 — plus
//     stale inbox_messages (received/processing older than 1h)
//     costs 5. Capped at 20.
//   * data quality (max 20): getDataQuality (reports.mjs) — each
//     breach check costs 10, each warning costs 5, capped at 20.
//     If getDataQuality throws, the component is null with reason
//     `data_quality_unavailable` and contributes 0.
//
// KPI ACTUALS (one day, [date, date+1); rates in basis points
// unless the KPI is a count):
//   * refund_rate_bps — distinct orders with a succeeded refund
//     created that day / orders created that day in a paid state
//     (paid, processing, fulfilled, delivered, refunded,
//     partially_refunded). No paid orders that day -> null.
//   * chargeback_rate_bps — chargebacks created that day in
//     opened/lost/accepted (a won chargeback is not a loss) / the
//     same paid-order denominator. No paid orders -> null.
//   * stockout_count — open p1_stockout_warnings for the scope
//     PLUS distinct variants whose inventory_records row has
//     available_quantity = 0. A count, so 0 is a real zero.
//   * failed_payment_rate_bps — payment_intents created that day
//     with status failed / all intents created that day. No
//     intents that day -> null.
//   * ad_roas_bps — getCampaignReport (reports.mjs) for the day,
//     restricted to this scope's campaigns: total revenue / total
//     spend * 10000. No spend that day -> null (ROAS is undefined
//     without spend, not infinite, not zero).
//   * order_cancellation_rate_bps — orders created that day with
//     status cancelled / all orders created that day. No orders
//     that day -> null.
// A null actual never breaches and never fires an alert; it is
// reported in `unknowns` with the reason `no_denominator` (or
// `no_spend` for ROAS).
//
// BREACHES + ALERTS: a breach is inserted once per (org, store,
// kpi) while an open or acknowledged breach for it exists —
// acknowledged still counts as active for dedup, so a breach the
// owner has seen but not resolved is never duplicated. The alert
// follows the fireRiskAlerts (ai-risk.mjs) pattern exactly: one
// ai_alert per trigger while an open alert for that trigger
// exists, trigger `kpi_breach:<kpi>:<store|org>:<date>`, severity
// high, message naming kpi, threshold, actual and date. No second
// alerts path is invented.
//
// The scheduler job is `runHealthScoreboard` — the coordinator
// registers it as the `health_scoreboard` job. It never
// BEGIN/COMMITs; the caller owns the transaction.

import { z } from "zod";
import { runAllProbes, PROBES } from "./ai-qa.mjs";
import { getDataQuality, getCampaignReport } from "./reports.mjs";

export const HEALTH_KPIS = [
  "refund_rate_bps",
  "chargeback_rate_bps",
  "stockout_count",
  "failed_payment_rate_bps",
  "ad_roas_bps",
  "order_cancellation_rate_bps",
];

export const KPI_COMPARISONS = ["gt", "lt"];
export const BREACH_STATUSES = ["open", "acknowledged", "resolved"];

// Default comparison per KPI: rates/counts breach when too high;
// ad ROAS breaches when it falls BELOW the owner's floor.
export const KPI_DEFAULT_COMPARISON = {
  refund_rate_bps: "gt",
  chargeback_rate_bps: "gt",
  stockout_count: "gt",
  failed_payment_rate_bps: "gt",
  ad_roas_bps: "lt",
  order_cancellation_rate_bps: "gt",
};

const SEVERITY_RANK = { low: 1, medium: 2, high: 3, critical: 4 };
const SEVERITY_DEDUCTION = { critical: 15, high: 10, medium: 5, low: 2 };
const ACTIVE_INCIDENT_STATUSES = ["open", "investigating", "recovering", "failed"];
const PAID_ORDER_STATUSES = ["paid", "processing", "fulfilled", "delivered", "refunded", "partially_refunded"];

const kpiThresholdSchema = z.object({
  storeId: z.string().uuid().nullable().optional(),
  kpi: z.enum(HEALTH_KPIS),
  thresholdValue: z.number().finite().nonnegative(),
  comparison: z.enum(KPI_COMPARISONS),
  enabled: z.boolean().optional().default(true),
});

function healthError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

function validateDate(date) {
  if (typeof date !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(date) || Number.isNaN(Date.parse(`${date}T00:00:00Z`))) {
    throw healthError("invalid_date", "date must be a YYYY-MM-DD calendar date");
  }
  return date;
}

function todayUtc() {
  return new Date().toISOString().slice(0, 10);
}

function nextDate(date) {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + 1);
  return d.toISOString().slice(0, 10);
}

function asDate(value) {
  if (value instanceof Date) return value.toISOString().slice(0, 10);
  return String(value).slice(0, 10);
}

async function assertStore(client, orgId, storeId) {
  if (storeId === null || storeId === undefined) return null;
  const { rows: [store] } = await client.query("SELECT id FROM stores WHERE id = $1 AND org_id = $2", [storeId, orgId]);
  if (!store) throw healthError("invalid_store", "no such store in this org");
  return store.id;
}

function normalizeScore(row) {
  if (!row) return row;
  return {
    id: row.id,
    orgId: row.org_id,
    storeId: row.store_id,
    scoreDate: asDate(row.score_date),
    score: Number(row.score),
    components: row.components ?? {},
    createdAt: row.created_at,
  };
}

function normalizeThreshold(row) {
  if (!row) return row;
  return {
    id: row.id,
    orgId: row.org_id,
    storeId: row.store_id,
    kpi: row.kpi,
    thresholdValue: Number(row.threshold_value),
    comparison: row.comparison,
    enabled: row.enabled,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function normalizeBreach(row) {
  if (!row) return row;
  return {
    id: row.id,
    orgId: row.org_id,
    storeId: row.store_id,
    kpi: row.kpi,
    thresholdValue: Number(row.threshold_value),
    actualValue: Number(row.actual_value),
    breachDate: asDate(row.breach_date),
    status: row.status,
    resolvedAt: row.resolved_at,
    resolvedBy: row.resolved_by,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

// --- Health score ---

// Compute + upsert the composite score for one scope on one day.
// Never BEGIN/COMMITs — the caller owns the transaction.
export async function computeHealthScore(client, orgId, { storeId = null, date = todayUtc() } = {}) {
  validateDate(date);
  await assertStore(client, orgId, storeId);

  // 1. Probes — run live for this scope; runProbe records the run
  // in ai_probes and opens an incident on failure.
  const probeResults = await runAllProbes(client, orgId, { storeId });
  const passed = probeResults.filter((r) => r.status === "pass").length;
  const failed = probeResults.filter((r) => r.status !== "pass").map((r) => r.probe);
  const probeDeduction = Math.round(((PROBES.length - passed) / PROBES.length) * 40);
  const probesComponent = {
    passed,
    total: PROBES.length,
    failed,
    perProbe: Object.fromEntries(probeResults.map((r) => [r.probe, r.status])),
  };

  // 2. Open incidents for the scope (after the probes ran, so a
  // probe that just failed is counted the same run).
  const incidentParams = [orgId];
  let incidentWhere = "org_id = $1 AND status = ANY($2)";
  incidentParams.push(ACTIVE_INCIDENT_STATUSES);
  if (storeId !== null) {
    incidentParams.push(storeId);
    incidentWhere += ` AND store_id = $${incidentParams.length}`;
  }
  const { rows: incidents } = await client.query(
    `SELECT severity, COUNT(*)::int AS n FROM ai_incidents WHERE ${incidentWhere} GROUP BY severity`,
    incidentParams,
  );
  let incidentDeduction = 0;
  let openIncidentCount = 0;
  let worstSeverity = null;
  const incidentsBySeverity = {};
  for (const row of incidents) {
    incidentsBySeverity[row.severity] = row.n;
    openIncidentCount += row.n;
    incidentDeduction += (SEVERITY_DEDUCTION[row.severity] ?? 0) * row.n;
    if (!worstSeverity || SEVERITY_RANK[row.severity] > SEVERITY_RANK[worstSeverity]) worstSeverity = row.severity;
  }
  incidentDeduction = Math.min(30, incidentDeduction);
  const incidentsComponent = { openCount: openIncidentCount, worstSeverity, bySeverity: incidentsBySeverity };

  // 3. Stale outbox/inbox — reuse the webhook_inbox probe's own
  // evidence (it already counts stale pending outbox + unapplied
  // payment events with the 1-hour rule); inbox_messages gets its
  // own count because no probe covers it.
  const webhookEvidence = probeResults.find((r) => r.probe === "webhook_inbox")?.evidence ?? {};
  const staleOutboxPending = Number(webhookEvidence.staleOutboxPending ?? 0);
  const unappliedPaymentEvents = Number(webhookEvidence.unappliedEvents ?? 0);
  const inboxParams = [orgId];
  const inboxWhere = "org_id = $1 AND status IN ('received', 'processing') AND received_at < now() - interval '1 hour'";
  const { rows: [staleInbox] } = await client.query(
    `SELECT COUNT(*)::int AS n FROM inbox_messages WHERE ${inboxWhere}`,
    inboxParams,
  );
  const staleInboxMessages = staleInbox.n;
  let staleDeduction = 0;
  if (staleOutboxPending > 0) staleDeduction += 10;
  if (unappliedPaymentEvents > 0) staleDeduction += 10;
  if (staleInboxMessages > 0) staleDeduction += 5;
  staleDeduction = Math.min(20, staleDeduction);
  const staleComponent = { staleOutboxPending, unappliedPaymentEvents, staleInboxMessages };

  // 4. Data quality — the existing checks, never re-implemented.
  // A failure to run them is unknown, not a pass.
  let qualityComponent;
  let qualityDeduction = 0;
  try {
    const quality = await getDataQuality(client, orgId);
    const breachCount = quality.checks.filter((c) => c.status === "breach").length;
    const warningCount = quality.checks.filter((c) => c.status === "warning").length;
    qualityDeduction = Math.min(20, breachCount * 10 + warningCount * 5);
    qualityComponent = {
      breaches: breachCount,
      warnings: warningCount,
      checks: quality.checks.map((c) => ({ check: c.check, status: c.status, count: c.count })),
    };
  } catch (err) {
    qualityComponent = null;
    qualityDeduction = 0;
  }

  const unknowns = [];
  // 5. SLO compliance (Wave 0066) — a named input from the
  // reliability SLOs: measurements written by the slo_evaluate
  // job for this date. A SLO below target deducts 5 (cap 10). An
  // enabled SLO with no measurement for the date is unknown,
  // never a pass; with no SLOs at all the component is empty
  // and deducts nothing. This reads measurements only — it never
  // evaluates SLOs itself (that would double-fire alerts when
  // both the job and the scoreboard run).
  const sloParams = [orgId];
  let sloWhere = "s.org_id = $1 AND s.enabled = true";
  if (storeId !== null) {
    sloParams.push(storeId);
    sloWhere += ` AND (s.store_id IS NULL OR s.store_id = $${sloParams.length})`;
  }
  sloParams.push(date);
  const { rows: sloRows } = await client.query(
    `SELECT s.id, s.surface, s.target_bps, m.actual_bps
       FROM reliability_slos s
       LEFT JOIN reliability_slo_measurements m
         ON m.slo_id = s.id AND m.period_start = $${sloParams.length}::date
       WHERE ${sloWhere}`,
    sloParams,
  );
  const sloBreaching = sloRows.filter((r) => r.actual_bps !== null && r.actual_bps < r.target_bps);
  const sloUnmeasured = sloRows.filter((r) => r.actual_bps === null);
  const sloDeduction = Math.min(10, sloBreaching.length * 5);
  const sloComponent = {
    sloCount: sloRows.length,
    measured: sloRows.length - sloUnmeasured.length,
    breaching: sloBreaching.length,
    breachingSurfaces: sloBreaching.map((r) => r.surface),
    unmeasured: sloUnmeasured.length,
  };
  if (sloUnmeasured.length > 0) {
    unknowns.push({ component: "slo", reason: "slo_unmeasured", detail: `${sloUnmeasured.length} enabled SLO(s) have no measurement for ${date} — run the slo_evaluate job; unmeasured SLOs are unknown, not passing.` });
  }

  if (qualityComponent === null) {
    unknowns.push({ component: "data_quality", reason: "data_quality_unavailable", detail: "getDataQuality could not run, so data-quality deductions are unknown, not zero." });
  }

  const score = Math.max(0, Math.min(100, 100 - probeDeduction - incidentDeduction - staleDeduction - qualityDeduction - sloDeduction));
  const components = {
    probes: probesComponent,
    incidents: incidentsComponent,
    stale: staleComponent,
    dataQuality: qualityComponent,
    slo: sloComponent,
    deductions: {
      probes: probeDeduction,
      incidents: incidentDeduction,
      stale: staleDeduction,
      dataQuality: qualityDeduction,
      slo: sloDeduction,
    },
  };
  const { rows: [row] } = await client.query(
    `INSERT INTO bi_health_scores (org_id, store_id, score_date, score, components)
     VALUES ($1, $2, $3, $4, $5::jsonb)
     ON CONFLICT (org_id, store_id, score_date) DO UPDATE
       SET score = EXCLUDED.score, components = EXCLUDED.components
     RETURNING *`,
    [orgId, storeId, date, score, JSON.stringify(components)],
  );
  return { ...normalizeScore(row), unknowns };
}

export async function listHealthScores(client, orgId, { storeId = null, from = null, to = null, limit = 30 } = {}) {
  if (from !== null) validateDate(from);
  if (to !== null) validateDate(to);
  const conditions = ["org_id = $1"];
  const params = [orgId];
  if (storeId !== null) { params.push(storeId); conditions.push(`store_id = $${params.length}`); }
  if (from !== null) { params.push(from); conditions.push(`score_date >= $${params.length}::date`); }
  if (to !== null) { params.push(to); conditions.push(`score_date <= $${params.length}::date`); }
  params.push(limit);
  const { rows } = await client.query(
    `SELECT * FROM bi_health_scores WHERE ${conditions.join(" AND ")} ORDER BY score_date DESC, created_at DESC LIMIT $${params.length}`,
    params,
  );
  return rows.map(normalizeScore);
}

// --- KPI thresholds ---

export async function setKpiThreshold(client, orgId, input) {
  const parsed = kpiThresholdSchema.parse({
    storeId: input.storeId ?? null,
    kpi: input.kpi,
    thresholdValue: input.thresholdValue,
    comparison: input.comparison ?? KPI_DEFAULT_COMPARISON[input.kpi],
    enabled: input.enabled ?? true,
  });
  await assertStore(client, orgId, parsed.storeId);
  const { rows: [row] } = await client.query(
    `INSERT INTO bi_kpi_thresholds (org_id, store_id, kpi, threshold_value, comparison, enabled)
     VALUES ($1, $2, $3, $4, $5, $6)
     ON CONFLICT (org_id, store_id, kpi) DO UPDATE
       SET threshold_value = EXCLUDED.threshold_value, comparison = EXCLUDED.comparison,
           enabled = EXCLUDED.enabled, updated_at = now()
     RETURNING *`,
    [orgId, parsed.storeId, parsed.kpi, parsed.thresholdValue, parsed.comparison, parsed.enabled],
  );
  return normalizeThreshold(row);
}

export async function listKpiThresholds(client, orgId, { storeId = null } = {}) {
  // storeId given: that store's rows plus the org-wide rows (both
  // apply to the store). storeId null: every threshold in the org.
  const conditions = ["org_id = $1"];
  const params = [orgId];
  if (storeId !== null) {
    params.push(storeId);
    conditions.push(`(store_id IS NULL OR store_id = $${params.length})`);
  }
  const { rows } = await client.query(
    `SELECT * FROM bi_kpi_thresholds WHERE ${conditions.join(" AND ")} ORDER BY kpi, store_id NULLS FIRST`,
    params,
  );
  return rows.map(normalizeThreshold);
}

export async function removeKpiThreshold(client, orgId, { storeId = null, kpi }) {
  if (!HEALTH_KPIS.includes(kpi)) throw healthError("invalid_kpi", `unknown KPI: ${kpi}`);
  await assertStore(client, orgId, storeId);
  const { rows: [row] } = await client.query(
    `DELETE FROM bi_kpi_thresholds WHERE org_id = $1 AND store_id IS NOT DISTINCT FROM $2 AND kpi = $3 RETURNING *`,
    [orgId, storeId, kpi],
  );
  if (!row) throw healthError("threshold_not_found", "no such KPI threshold in this org");
  return normalizeThreshold(row);
}

// --- KPI actuals ---

// The org-wide denominator needs the org's store ids; every KPI
// actual below takes them as an explicit argument.
async function orgStoreIds(client, orgId) {
  const { rows } = await client.query("SELECT id FROM stores WHERE org_id = $1 ORDER BY created_at", [orgId]);
  return rows.map((r) => r.id);
}

async function countOrders(client, storeIds, date, statuses) {
  if (storeIds.length === 0) return 0;
  const { rows: [row] } = await client.query(
    `SELECT COUNT(*)::int AS n FROM merchant_orders
      WHERE store_id = ANY($1::uuid[]) AND status = ANY($2)
        AND created_at >= $3::date AND created_at < ($3::date + interval '1 day')`,
    [storeIds, statuses, date],
  );
  return row.n;
}

async function computeKpiActual(client, orgId, storeId, kpi, date) {
  const storeIds = storeId !== null ? [storeId] : await orgStoreIds(client, orgId);
  if (storeIds.length === 0) return { value: null, reason: "no_store", detail: "The org has no stores, so no KPI can be measured." };
  const to = nextDate(date);
  switch (kpi) {
    case "refund_rate_bps": {
      const paid = await countOrders(client, storeIds, date, PAID_ORDER_STATUSES);
      if (paid === 0) return { value: null, reason: "no_denominator", detail: "No paid orders on this day, so a refund rate cannot be measured." };
      const { rows: [row] } = await client.query(
        `SELECT COUNT(DISTINCT r.order_id)::int AS n FROM refunds r
           JOIN merchant_orders o ON o.id = r.order_id
          WHERE o.store_id = ANY($1::uuid[]) AND r.status = 'succeeded'
            AND r.created_at >= $2::date AND r.created_at < ($2::date + interval '1 day')`,
        [storeIds, date],
      );
      return { value: Math.round((row.n / paid) * 10000), inputs: { refundedOrders: row.n, paidOrders: paid } };
    }
    case "chargeback_rate_bps": {
      const paid = await countOrders(client, storeIds, date, PAID_ORDER_STATUSES);
      if (paid === 0) return { value: null, reason: "no_denominator", detail: "No paid orders on this day, so a chargeback rate cannot be measured." };
      const { rows: [row] } = await client.query(
        `SELECT COUNT(*)::int AS n FROM chargebacks cb
           JOIN merchant_orders o ON o.id = cb.order_id
          WHERE o.store_id = ANY($1::uuid[]) AND cb.status IN ('opened', 'lost', 'accepted')
            AND cb.created_at >= $2::date AND cb.created_at < ($2::date + interval '1 day')`,
        [storeIds, date],
      );
      return { value: Math.round((row.n / paid) * 10000), inputs: { chargebacks: row.n, paidOrders: paid } };
    }
    case "stockout_count": {
      const { rows: [warnings] } = await client.query(
        `SELECT COUNT(*)::int AS n FROM p1_stockout_warnings
          WHERE org_id = $1 AND store_id = ANY($2::uuid[]) AND status = 'open'`,
        [orgId, storeIds],
      );
      const { rows: [zeroStock] } = await client.query(
        `SELECT COUNT(DISTINCT ir.variant_id)::int AS n FROM inventory_records ir
           JOIN product_variants v ON v.id = ir.variant_id
           JOIN products p ON p.id = v.product_id
          WHERE ir.org_id = $1 AND p.store_id = ANY($2::uuid[]) AND ir.available_quantity = 0`,
        [orgId, storeIds],
      );
      return {
        value: warnings.n + zeroStock.n,
        inputs: { openStockoutWarnings: warnings.n, zeroStockVariants: zeroStock.n },
      };
    }
    case "failed_payment_rate_bps": {
      const { rows: [row] } = await client.query(
        `SELECT COUNT(*)::int AS total, COUNT(*) FILTER (WHERE pi.status = 'failed')::int AS failed
           FROM payment_intents pi JOIN merchant_orders o ON o.id = pi.order_id
          WHERE o.store_id = ANY($1::uuid[])
            AND pi.created_at >= $2::date AND pi.created_at < ($2::date + interval '1 day')`,
        [storeIds, date],
      );
      if (row.total === 0) return { value: null, reason: "no_denominator", detail: "No payment intents on this day, so a failed-payment rate cannot be measured." };
      return { value: Math.round((row.failed / row.total) * 10000), inputs: { failedIntents: row.failed, totalIntents: row.total } };
    }
    case "ad_roas_bps": {
      const { rows: campaigns } = await client.query(
        "SELECT id FROM ad_campaigns WHERE org_id = $1 AND store_id = ANY($2::uuid[])",
        [orgId, storeIds],
      );
      const campaignIds = new Set(campaigns.map((c) => c.id));
      if (campaignIds.size === 0) return { value: null, reason: "no_campaigns", detail: "No ad campaigns exist for this scope, so ROAS cannot be measured." };
      const report = await getCampaignReport(client, orgId, { from: date, to });
      let spend = 0;
      let revenue = 0;
      for (const campaign of report.campaigns) {
        if (!campaignIds.has(campaign.campaignId)) continue;
        spend += campaign.spendMinor;
        revenue += campaign.revenueMinor;
      }
      if (spend === 0) return { value: null, reason: "no_spend", detail: "No ad spend on this day, so ROAS is undefined, not zero." };
      return { value: Math.round((revenue / spend) * 10000), inputs: { spendMinor: spend, revenueMinor: revenue } };
    }
    case "order_cancellation_rate_bps": {
      const total = await countOrders(client, storeIds, date, ["placed", "paid", "processing", "fulfilled", "delivered", "cancelled", "refunded", "partially_refunded"]);
      if (total === 0) return { value: null, reason: "no_denominator", detail: "No orders on this day, so a cancellation rate cannot be measured." };
      const cancelled = await countOrders(client, storeIds, date, ["cancelled"]);
      return { value: Math.round((cancelled / total) * 10000), inputs: { cancelledOrders: cancelled, totalOrders: total } };
    }
    default:
      throw healthError("invalid_kpi", `unknown KPI: ${kpi}`);
  }
}

function isBreach(actual, thresholdValue, comparison) {
  return comparison === "gt" ? actual > thresholdValue : actual < thresholdValue;
}

// One ai_alert per trigger while it stays open — the exact dedupe
// fireRiskAlerts (ai-risk.mjs) uses.
async function fireKpiAlertOnce(client, orgId, { kpi, storeId, date, thresholdValue, actualValue }) {
  const scope = storeId ?? "org";
  const trigger = `kpi_breach:${kpi}:${scope}:${date}`;
  const { rows: [existing] } = await client.query(
    "SELECT id FROM ai_alerts WHERE org_id = $1 AND trigger = $2 AND status = 'open' LIMIT 1",
    [orgId, trigger],
  );
  if (existing) return null;
  const { rows: [alert] } = await client.query(
    `INSERT INTO ai_alerts (org_id, trigger, severity, message)
     VALUES ($1, $2, 'high', $3) RETURNING id, trigger, severity, message`,
    [orgId, trigger, `KPI breach: ${kpi} is ${actualValue} bps on ${date}, breaching the threshold of ${thresholdValue} bps.`],
  );
  return alert;
}

// Check every enabled threshold for one scope on one day. Returns
// { score, breaches, unknowns, alerts }: score is the health score
// already recorded for this scope/day (null when none has been
// computed yet — checkKpiBreaches never invents one), breaches are
// the new or already-open breach rows for the day.
export async function checkKpiBreaches(client, orgId, { storeId = null, date = todayUtc() } = {}) {
  validateDate(date);
  await assertStore(client, orgId, storeId);
  const thresholds = await listKpiThresholds(client, orgId, { storeId });
  const breaches = [];
  const unknowns = [];
  const alerts = [];
  for (const threshold of thresholds) {
    if (!threshold.enabled) continue;
    // A store-scoped threshold only applies to its store; an
    // org-wide threshold applies to the scope being checked.
    if (threshold.storeId !== null && threshold.storeId !== storeId) continue;
    const actual = await computeKpiActual(client, orgId, storeId, threshold.kpi, date);
    if (actual.value === null) {
      unknowns.push({ kpi: threshold.kpi, reason: actual.reason, detail: actual.detail });
      continue;
    }
    if (!isBreach(actual.value, threshold.thresholdValue, threshold.comparison)) continue;
    const { rows: [existing] } = await client.query(
      `SELECT * FROM bi_kpi_breaches
        WHERE org_id = $1 AND store_id IS NOT DISTINCT FROM $2 AND kpi = $3
          AND status IN ('open', 'acknowledged') ORDER BY created_at DESC LIMIT 1`,
      [orgId, storeId, threshold.kpi],
    );
    if (existing) {
      breaches.push({ ...normalizeBreach(existing), deduped: true });
      continue;
    }
    const { rows: [row] } = await client.query(
      `INSERT INTO bi_kpi_breaches (org_id, store_id, kpi, threshold_value, actual_value, breach_date)
       VALUES ($1, $2, $3, $4, $5, $6) RETURNING *`,
      [orgId, storeId, threshold.kpi, threshold.thresholdValue, actual.value, date],
    );
    const breach = { ...normalizeBreach(row), deduped: false };
    breaches.push(breach);
    const alert = await fireKpiAlertOnce(client, orgId, {
      kpi: threshold.kpi, storeId, date,
      thresholdValue: threshold.thresholdValue, actualValue: actual.value,
    });
    if (alert) alerts.push(alert);
  }
  const { rows: [scoreRow] } = await client.query(
    `SELECT score FROM bi_health_scores WHERE org_id = $1 AND store_id IS NOT DISTINCT FROM $2 AND score_date = $3::date`,
    [orgId, storeId, date],
  );
  return { score: scoreRow ? Number(scoreRow.score) : null, breaches, unknowns, alerts };
}

export async function listKpiBreaches(client, orgId, { storeId = null, status = null, kpi = null } = {}) {
  if (status !== null && !BREACH_STATUSES.includes(status)) throw healthError("invalid_status", `unknown breach status: ${status}`);
  if (kpi !== null && !HEALTH_KPIS.includes(kpi)) throw healthError("invalid_kpi", `unknown KPI: ${kpi}`);
  const conditions = ["org_id = $1"];
  const params = [orgId];
  if (storeId !== null) { params.push(storeId); conditions.push(`store_id = $${params.length}`); }
  if (status !== null) { params.push(status); conditions.push(`status = $${params.length}`); }
  if (kpi !== null) { params.push(kpi); conditions.push(`kpi = $${params.length}`); }
  const { rows } = await client.query(
    `SELECT * FROM bi_kpi_breaches WHERE ${conditions.join(" AND ")} ORDER BY breach_date DESC, created_at DESC`,
    params,
  );
  return rows.map(normalizeBreach);
}

// --- Breach transitions ---

async function transitionBreach(client, orgId, breachId, to, { resolvedBy = null } = {}) {
  const { rows: [breach] } = await client.query(
    "SELECT id, status FROM bi_kpi_breaches WHERE id = $1 AND org_id = $2",
    [breachId, orgId],
  );
  if (!breach) throw healthError("breach_not_found", "no such KPI breach in this org");
  const { rows: [edge] } = await client.query(
    "SELECT 1 AS ok FROM state_transitions WHERE entity = 'bi_kpi_breaches' AND from_status IS NOT DISTINCT FROM $1 AND to_status = $2",
    [breach.status, to],
  );
  if (!edge) throw healthError("invalid_transition", `KPI breach cannot move from ${breach.status} to ${to}`);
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
    `UPDATE bi_kpi_breaches SET ${sets.join(", ")} WHERE id = $${params.length} RETURNING *`,
    params,
  );
  return normalizeBreach(updated);
}

export async function acknowledgeBreach(client, orgId, breachId) {
  return transitionBreach(client, orgId, breachId, "acknowledged");
}

export async function resolveBreach(client, orgId, breachId, { resolvedBy = null } = {}) {
  return transitionBreach(client, orgId, breachId, "resolved", { resolvedBy });
}

// --- Scheduler job ---

// The `health_scoreboard` scheduler job: score + breach-check every
// store in the org (or one store when storeId is given) for the
// day. Returns { stores, scores, breaches }.
export async function runHealthScoreboard(client, orgId, { storeId = null, date = todayUtc() } = {}) {
  validateDate(date);
  let storeIds;
  if (storeId !== null) {
    await assertStore(client, orgId, storeId);
    storeIds = [storeId];
  } else {
    storeIds = await orgStoreIds(client, orgId);
  }
  const scores = [];
  const breaches = [];
  for (const id of storeIds) {
    const scored = await computeHealthScore(client, orgId, { storeId: id, date });
    scores.push({ storeId: id, score: scored.score, scoreDate: scored.scoreDate, unknowns: scored.unknowns });
    const checked = await checkKpiBreaches(client, orgId, { storeId: id, date });
    breaches.push(...checked.breaches);
  }
  return { stores: storeIds, scores, breaches };
}
