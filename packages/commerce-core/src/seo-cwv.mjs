// @botsteam-commerce/commerce-core — Wave 0067 (FINAL), Builder D:
// Core Web Vitals measurements (Blueprint §63#12).
//
// s67_cwv_measurements is a facts table (no machine): one row per
// measured page load, with the source named (rum | playwright |
// lighthouse). There is NO RUM beacon in this wave — there is no
// real traffic to measure, so a beacon would record nothing; the
// honest source for now is the Playwright measurement run
// (tests/e2e/s67-cwv.test.mjs), which loads real rendered pages
// on the local stack and records via recordCwvMeasurement.
// Budgets are the standard web.dev thresholds: LCP <= 2500ms,
// INP <= 200ms, CLS <= 0.1. A measurement that misses a budget
// is recorded as a miss with the reason — never fudged. An
// unmeasured metric stays NULL (unknown), never 0: a page load
// with no interaction produces no INP sample, and 0 would claim
// an instant interaction that never happened.
//
// Conventions: functions take (client, orgId, ...) first, never
// BEGIN/COMMIT; Zod-validated inputs; errors are Error objects
// with a `.code` property.

import { z } from "zod";

function cwvError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

export const CWV_BUDGETS = { lcpMs: 2500, inpMs: 200, clsMilli: 100 };
export const CWV_SOURCES = ["rum", "playwright", "lighthouse"];

const recordSchema = z.object({
  storeId: z.string().uuid().nullable().optional(),
  pagePath: z.string().trim().min(1).max(500),
  lcpMs: z.number().int().min(0).nullable().optional(),
  inpMs: z.number().int().min(0).nullable().optional(),
  clsMilli: z.number().int().min(0).nullable().optional(),
  source: z.enum(CWV_SOURCES),
  measuredAt: z.string().datetime({ offset: true }).optional(),
});

function normalizeMeasurement(row) {
  if (!row) return row;
  return {
    id: row.id,
    orgId: row.org_id,
    storeId: row.store_id ?? null,
    pagePath: row.page_path,
    lcpMs: row.lcp_ms === null ? null : Number(row.lcp_ms),
    inpMs: row.inp_ms === null ? null : Number(row.inp_ms),
    clsMilli: row.cls_milli === null ? null : Number(row.cls_milli),
    source: row.source,
    measuredAt: row.measured_at,
    createdAt: row.created_at,
  };
}

/**
 * Evaluate one measurement against the budgets. Returns
 * { passes, failures, unmeasured }: a NULL metric is unmeasured
 * (listed, never counted as a pass or a fail); a measured metric
 * over budget is a failure naming the metric, the value and the
 * budget. `passes` is true only when every MEASURED metric is
 * within budget and at least one metric was measured.
 */
export function evaluateCwvMeasurement(measurement) {
  const failures = [];
  const unmeasured = [];
  const checks = [
    ["lcpMs", measurement?.lcpMs, CWV_BUDGETS.lcpMs, "ms"],
    ["inpMs", measurement?.inpMs, CWV_BUDGETS.inpMs, "ms"],
    ["clsMilli", measurement?.clsMilli, CWV_BUDGETS.clsMilli, "milli"],
  ];
  let measured = 0;
  for (const [name, value, budget, unit] of checks) {
    if (value === null || value === undefined) { unmeasured.push(name); continue; }
    measured += 1;
    if (value > budget) failures.push(`${name} ${value}${unit} exceeds budget ${budget}${unit}`);
  }
  return { passes: measured > 0 && failures.length === 0, failures, unmeasured, measured };
}

/**
 * Record one Core Web Vitals measurement. At least one metric
 * must be present — a row with all three NULL measures nothing.
 * The source is named on the row (rum | playwright | lighthouse).
 */
export async function recordCwvMeasurement(client, orgId, input) {
  const parsed = recordSchema.parse(input ?? {});
  if (parsed.lcpMs == null && parsed.inpMs == null && parsed.clsMilli == null) {
    throw cwvError("cwv_nothing_measured", "at least one of lcpMs, inpMs, clsMilli must be present");
  }
  const { rows: [row] } = await client.query(
    `INSERT INTO s67_cwv_measurements (org_id, store_id, page_path, lcp_ms, inp_ms, cls_milli, source, measured_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, COALESCE($8::timestamptz, now())) RETURNING *`,
    [orgId, parsed.storeId ?? null, parsed.pagePath, parsed.lcpMs ?? null,
     parsed.inpMs ?? null, parsed.clsMilli ?? null, parsed.source, parsed.measuredAt ?? null],
  );
  const measurement = normalizeMeasurement(row);
  return { ...measurement, evaluation: evaluateCwvMeasurement(measurement) };
}

/** Latest measurement for a page (optionally one store), or null. */
export async function getLatestCwv(client, orgId, { storeId = null, pagePath }) {
  if (typeof pagePath !== "string" || pagePath.trim().length === 0) {
    throw cwvError("cwv_bad_page_path", "pagePath is required");
  }
  const params = [orgId, pagePath];
  let storeFilter = "";
  if (storeId !== null) { params.push(storeId); storeFilter = ` AND store_id = $${params.length}`; }
  const { rows: [row] } = await client.query(
    `SELECT * FROM s67_cwv_measurements WHERE org_id = $1 AND page_path = $2${storeFilter}
      ORDER BY measured_at DESC, created_at DESC LIMIT 1`,
    params,
  );
  const measurement = normalizeMeasurement(row) ?? null;
  if (!measurement) return null;
  return { ...measurement, evaluation: evaluateCwvMeasurement(measurement) };
}

/** Measurements for the org, newest first. Filters: storeId, pagePath, source. */
export async function listCwvMeasurements(client, orgId, { storeId, pagePath, source, limit = 100 } = {}) {
  if (source !== undefined && !CWV_SOURCES.includes(source)) {
    throw cwvError("cwv_bad_source", `unknown CWV source: ${source}`);
  }
  if (!Number.isInteger(limit) || limit < 1 || limit > 500) {
    throw cwvError("invalid_limit", "limit must be an integer between 1 and 500");
  }
  const where = ["org_id = $1"];
  const params = [orgId];
  if (storeId !== undefined) { params.push(storeId); where.push(`store_id = $${params.length}`); }
  if (pagePath !== undefined) { params.push(pagePath); where.push(`page_path = $${params.length}`); }
  if (source !== undefined) { params.push(source); where.push(`source = $${params.length}`); }
  params.push(limit);
  const { rows } = await client.query(
    `SELECT * FROM s67_cwv_measurements WHERE ${where.join(" AND ")} ORDER BY measured_at DESC, created_at DESC LIMIT $${params.length}`,
    params,
  );
  return rows.map((r) => ({ ...normalizeMeasurement(r), evaluation: evaluateCwvMeasurement(normalizeMeasurement(r)) }));
}
