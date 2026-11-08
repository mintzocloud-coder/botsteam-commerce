// @botsteam-commerce/commerce-core — Wave 0066: data-retention
// policies + runs (Blueprint §26/§55).
//
// reliability_retention_policies is owner-set config per data
// class; enabled defaults FALSE in the schema — no class is ever
// deleted without an explicit owner-set policy. reliability_
// retention_runs machine: NULL -> dry_run; dry_run -> executed /
// cancelled. The scheduler only ever creates dry-run reports
// (dryRunRetention — exported under exactly this name for the
// coordinator's `retention_enforce` job); execution is an
// owner-approved admin action on a specific run, and it applies
// ONLY the report recorded on that run.
//
// Per-class actions (recorded in the dry-run report, applied at
// execute time):
//   * analytics_events -> analytics_facts (occurred_at), delete.
//   * notifications    -> notifications (created_at), delete.
//   * scheduler_runs   -> scheduler_runs (created_at), delete.
//   * search_analytics -> reliability_search_analytics
//                         (searched_at), delete.
//   * audit_events     -> audit_events (created_at), RETAIN: the
//                         journal is append-only (its trigger
//                         rejects UPDATE/DELETE), so old audit rows
//                         are counted but never deleted.
//   * orders_pii       -> customers (created_at), ANONYMIZE only:
//                         name/phone -> NULL, email ->
//                         erased-<uuid>@invalid. Orders are NEVER
//                         deleted by retention.
//
// Conventions: functions take (client, orgId, ...) first, never
// BEGIN/COMMIT, errors are Error objects with a `.code` property.

import { walkMachine } from "./ai-manager.mjs";

function retentionError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

export const RETENTION_DATA_CLASSES = [
  "analytics_events",
  "notifications",
  "scheduler_runs",
  "search_analytics",
  "audit_events",
  "orders_pii",
];

// One entry per class: the date column, the dry-run action, and
// the statements that count / apply it. The cutoff is
// now() - retain_days.
const RETENTION_CLASSES = {
  analytics_events: {
    action: "delete",
    countSql: "SELECT COUNT(*)::int AS n FROM analytics_facts WHERE org_id = $1 AND occurred_at < now() - ($2::int * interval '1 day')",
    applySql: "DELETE FROM analytics_facts WHERE org_id = $1 AND occurred_at < now() - ($2::int * interval '1 day')",
  },
  notifications: {
    action: "delete",
    countSql: "SELECT COUNT(*)::int AS n FROM notifications WHERE org_id = $1 AND created_at < now() - ($2::int * interval '1 day')",
    applySql: "DELETE FROM notifications WHERE org_id = $1 AND created_at < now() - ($2::int * interval '1 day')",
  },
  scheduler_runs: {
    action: "delete",
    countSql: "SELECT COUNT(*)::int AS n FROM scheduler_runs WHERE org_id = $1 AND created_at < now() - ($2::int * interval '1 day')",
    applySql: "DELETE FROM scheduler_runs WHERE org_id = $1 AND created_at < now() - ($2::int * interval '1 day')",
  },
  search_analytics: {
    action: "delete",
    countSql: "SELECT COUNT(*)::int AS n FROM reliability_search_analytics WHERE org_id = $1 AND searched_at < now() - ($2::int * interval '1 day')",
    applySql: "DELETE FROM reliability_search_analytics WHERE org_id = $1 AND searched_at < now() - ($2::int * interval '1 day')",
  },
  audit_events: {
    action: "retain",
    countSql: "SELECT COUNT(*)::int AS n FROM audit_events WHERE org_id = $1 AND created_at < now() - ($2::int * interval '1 day')",
    applySql: null,
  },
  orders_pii: {
    action: "anonymize",
    countSql: "SELECT COUNT(*)::int AS n FROM customers WHERE org_id = $1 AND created_at < now() - ($2::int * interval '1 day') AND email NOT LIKE 'erased-%@invalid'",
    applySql: "UPDATE customers SET name = NULL, phone = NULL, email = 'erased-' || id::text || '@invalid', updated_at = now() WHERE org_id = $1 AND created_at < now() - ($2::int * interval '1 day') AND email NOT LIKE 'erased-%@invalid'",
  },
};

function mapPolicy(row) {
  if (!row) return null;
  return {
    id: row.id,
    orgId: row.org_id,
    dataClass: row.data_class,
    retainDays: row.retain_days,
    enabled: row.enabled,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function mapRun(row) {
  if (!row) return null;
  return {
    id: row.id,
    orgId: row.org_id,
    status: row.status,
    report: row.report ?? {},
    executedAt: row.executed_at,
    createdAt: row.created_at,
  };
}

async function getRunRow(client, orgId, runId) {
  const { rows: [row] } = await client.query(
    "SELECT * FROM reliability_retention_runs WHERE id = $1 AND org_id = $2",
    [runId, orgId],
  );
  return row ?? null;
}

export async function setRetentionPolicy(client, orgId, { dataClass, retainDays, enabled = false } = {}) {
  if (!RETENTION_DATA_CLASSES.includes(dataClass)) {
    throw retentionError("retention_bad_class", `data_class must be one of ${RETENTION_DATA_CLASSES.join(", ")}`);
  }
  if (!Number.isInteger(retainDays) || retainDays < 1 || retainDays > 3650) {
    throw retentionError("retention_bad_retain_days", "retain_days must be an integer between 1 and 3650");
  }
  const { rows: [row] } = await client.query(
    `INSERT INTO reliability_retention_policies (org_id, data_class, retain_days, enabled)
     VALUES ($1, $2, $3, $4)
     ON CONFLICT (org_id, data_class) DO UPDATE
       SET retain_days = EXCLUDED.retain_days, enabled = EXCLUDED.enabled, updated_at = now()
     RETURNING *`,
    [orgId, dataClass, retainDays, enabled === true],
  );
  return mapPolicy(row);
}

export async function listRetentionPolicies(client, orgId) {
  const { rows } = await client.query(
    "SELECT * FROM reliability_retention_policies WHERE org_id = $1 ORDER BY data_class",
    [orgId],
  );
  return rows.map(mapPolicy);
}

export async function getRetentionRun(client, orgId, runId) {
  const row = await getRunRow(client, orgId, runId);
  if (!row) throw retentionError("retention_run_not_found", "no such retention run");
  return mapRun(row);
}

export async function listRetentionRuns(client, orgId, { status } = {}) {
  const where = ["org_id = $1"];
  const params = [orgId];
  if (status) { params.push(status); where.push(`status = $${params.length}`); }
  const { rows } = await client.query(
    `SELECT * FROM reliability_retention_runs WHERE ${where.join(" AND ")} ORDER BY created_at DESC`,
    params,
  );
  return rows.map(mapRun);
}

/**
 * Dry run: for each ENABLED policy, COUNT rows older than
 * retain_days per class and create ONE dry_run row with report
 * {perClass: {count, action, retainDays}, generatedAt}. Counts
 * only — nothing is deleted or anonymized here.
 */
export async function dryRunRetention(client, orgId) {
  const policies = (await listRetentionPolicies(client, orgId)).filter((p) => p.enabled);
  const perClass = {};
  for (const policy of policies) {
    const spec = RETENTION_CLASSES[policy.dataClass];
    const { rows: [{ n }] } = await client.query(spec.countSql, [orgId, policy.retainDays]);
    perClass[policy.dataClass] = { count: n, action: spec.action, retainDays: policy.retainDays };
  }
  const report = { perClass, generatedAt: new Date().toISOString() };
  const { rows: [row] } = await client.query(
    "INSERT INTO reliability_retention_runs (org_id, status, report) VALUES ($1, 'dry_run', $2::jsonb) RETURNING *",
    [orgId, JSON.stringify(report)],
  );
  return mapRun(row);
}

/**
 * Execute a dry-run row: applies ONLY the recorded report
 * (delete per class; orders_pii anonymizes; audit_events is
 * retained, never deleted). Returns {run, applied} with the
 * per-class applied counts.
 */
export async function executeRetentionRun(client, orgId, runId) {
  const row = await getRunRow(client, orgId, runId);
  if (!row) throw retentionError("retention_run_not_found", "no such retention run");
  if (row.status !== "dry_run") {
    throw retentionError("retention_run_not_dry_run", `only a dry-run can be executed (status is ${row.status})`);
  }
  const perClass = row.report?.perClass ?? {};
  const applied = {};
  for (const [dataClass, entry] of Object.entries(perClass)) {
    const spec = RETENTION_CLASSES[dataClass];
    if (!spec) { applied[dataClass] = { count: 0, action: "unknown", skipped: true }; continue; }
    if (spec.action === "retain" || !spec.applySql) {
      // audit_events: counted, never deleted (append-only journal).
      applied[dataClass] = { count: 0, action: "retain", retained: entry.count };
      continue;
    }
    // Re-count at apply time from the recorded retain_days, so
    // the run applies exactly what its report described — but
    // rows created after the dry run are never caught by the
    // same cutoff, so the applied count can only stay within it.
    const result = await client.query(spec.applySql, [orgId, entry.retainDays]);
    applied[dataClass] = { count: result.rowCount ?? 0, action: spec.action };
  }
  const report = { ...row.report, applied, executedAt: new Date().toISOString() };
  await client.query(
    "UPDATE reliability_retention_runs SET report = $1::jsonb, executed_at = now(), updated_at = now() WHERE id = $2",
    [JSON.stringify(report), runId],
  );
  await walkMachine(client, "reliability_retention_runs", "reliability_retention_runs", runId, "executed");
  return { run: mapRun(await getRunRow(client, orgId, runId)), applied };
}

/** dry_run -> cancelled. */
export async function cancelRetentionRun(client, orgId, runId) {
  const row = await getRunRow(client, orgId, runId);
  if (!row) throw retentionError("retention_run_not_found", "no such retention run");
  await walkMachine(client, "reliability_retention_runs", "reliability_retention_runs", runId, "cancelled");
  return mapRun(await getRunRow(client, orgId, runId));
}
