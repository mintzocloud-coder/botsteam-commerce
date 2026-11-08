// @botsteam-commerce/commerce-core — Wave 0066, Reliability +
// Security + Docs: Accessibility findings (Blueprint §64).
//
// reliability_a11y_findings is the audit-findings register. `rule`
// names the WCAG criterion (e.g. "wcag2aa:color-contrast",
// "wcag2a:button-name"); `detail` carries the page + evidence
// (axe-core rule id, impacted nodes, the fix applied or the open
// owner). Machine (state_transitions, entity
// 'reliability_a11y_findings', enforced by walkMachine here AND
// by the DB trigger enforce_state_transition):
//   NULL -> open, open -> acknowledged / fixed / wont_fix,
//   acknowledged -> fixed.
// There is no acknowledged -> wont_fix edge and no reopening a
// fixed/wont_fix row: a regression is a NEW finding, so the audit
// trail never rewrites history.
//
// Conventions: functions take (client, orgId, ...) first, never
// BEGIN/COMMIT (the caller's transaction); errors are Error
// objects with a `.code` property; assert.rejects predicates in
// tests match on err.code.

import { z } from "zod";
import { walkMachine } from "./ai-manager.mjs";

function a11yError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

export const A11Y_SEVERITIES = ["critical", "serious", "moderate", "minor"];
export const A11Y_STATUSES = ["open", "acknowledged", "fixed", "wont_fix"];

// The decision targets the admin page offers. "acknowledge" and
// "fix" are the two live moves; "wont_fix" is an explicit owner
// call, recorded with the reason in `by`'s audit trail — never a
// silent drop.
export const A11Y_DECISIONS = ["acknowledge", "fix", "wont_fix"];
const DECISION_TO_STATUS = { acknowledge: "acknowledged", fix: "fixed", wont_fix: "wont_fix" };

const recordSchema = z.object({
  storeId: z.string().uuid().nullable().optional(),
  page: z.string().trim().min(1).max(500),
  rule: z.string().trim().min(1).max(200),
  severity: z.enum(A11Y_SEVERITIES),
  detail: z.record(z.string(), z.unknown()).optional().default({}),
});

function normalizeFinding(row) {
  if (!row) return row;
  return {
    id: row.id,
    orgId: row.org_id,
    storeId: row.store_id ?? null,
    page: row.page,
    rule: row.rule,
    severity: row.severity,
    status: row.status,
    detail: row.detail ?? {},
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

/** Record one audit finding, status 'open'. The audit script (not a human) is the usual caller. */
export async function recordA11yFinding(client, orgId, input) {
  const parsed = recordSchema.parse(input ?? {});
  const { rows: [row] } = await client.query(
    `INSERT INTO reliability_a11y_findings (org_id, store_id, page, rule, severity, detail)
     VALUES ($1, $2, $3, $4, $5, $6::jsonb) RETURNING *`,
    [orgId, parsed.storeId ?? null, parsed.page, parsed.rule, parsed.severity, JSON.stringify(parsed.detail)],
  );
  return normalizeFinding(row);
}

/** List findings for the org, newest first. Filters: storeId, status, severity, rule, page. */
export async function listA11yFindings(client, orgId, { storeId, status, severity, rule, page, limit = 100 } = {}) {
  const where = ["org_id = $1"];
  const params = [orgId];
  if (storeId !== undefined) { params.push(storeId); where.push(`store_id IS NOT DISTINCT FROM $${params.length}`); }
  if (status !== undefined) { params.push(status); where.push(`status = $${params.length}`); }
  if (severity !== undefined) { params.push(severity); where.push(`severity = $${params.length}`); }
  if (rule !== undefined) { params.push(rule); where.push(`rule = $${params.length}`); }
  if (page !== undefined) { params.push(page); where.push(`page = $${params.length}`); }
  params.push(limit);
  const { rows } = await client.query(
    `SELECT * FROM reliability_a11y_findings WHERE ${where.join(" AND ")} ORDER BY created_at DESC, id DESC LIMIT $${params.length}`,
    params,
  );
  return rows.map(normalizeFinding);
}

/** Fetch one finding in this org, or null. */
export async function getA11yFinding(client, orgId, id) {
  const { rows: [row] } = await client.query(
    "SELECT * FROM reliability_a11y_findings WHERE id = $1 AND org_id = $2",
    [id, orgId],
  );
  return normalizeFinding(row) ?? null;
}

/**
 * Decide a finding: acknowledge | fix | wont_fix. The machine
 * rejects anything else (e.g. fixed -> acknowledged, or
 * acknowledged -> wont_fix) with code `invalid_transition` via
 * walkMachine; an unknown id fails with `a11y_finding_not_found`;
 * an unknown decision fails with `invalid_a11y_decision`. `by` is
 * the deciding member id, kept in the returned row's detail only
 * as `decided_by` — the audit_events row is the admin page's job.
 */
export async function decideA11yFinding(client, orgId, id, { to, by = null } = {}) {
  if (!A11Y_DECISIONS.includes(to)) {
    throw a11yError("invalid_a11y_decision", `unknown a11y decision: ${String(to)} (expected one of ${A11Y_DECISIONS.join(", ")})`);
  }
  const existing = await getA11yFinding(client, orgId, id);
  if (!existing) throw a11yError("a11y_finding_not_found", `no such a11y finding: ${id}`);
  const target = DECISION_TO_STATUS[to];
  await walkMachine(client, "reliability_a11y_findings", "reliability_a11y_findings", id, target);
  if (by) {
    await client.query(
      `UPDATE reliability_a11y_findings
          SET detail = coalesce(detail, '{}'::jsonb) || jsonb_build_object('decided_by', $2::text, 'decision', $3::text)
        WHERE id = $1`,
      [id, by, to],
    );
  }
  return getA11yFinding(client, orgId, id);
}

/** Counts by status for the admin page header — open findings are the work queue. */
export async function countA11yFindingsByStatus(client, orgId, { storeId } = {}) {
  const params = [orgId];
  let where = "org_id = $1";
  if (storeId !== undefined) { params.push(storeId); where += ` AND store_id IS NOT DISTINCT FROM $2`; }
  const { rows } = await client.query(
    `SELECT status, COUNT(*)::int AS n FROM reliability_a11y_findings WHERE ${where} GROUP BY status`,
    params,
  );
  const counts = { open: 0, acknowledged: 0, fixed: 0, wont_fix: 0 };
  for (const row of rows) counts[row.status] = row.n;
  return counts;
}
