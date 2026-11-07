// @botsteam-commerce/commerce-core — Enterprise P0, module 2:
// AI Self-Evaluation Engine.
//
// Every AI forecast is recorded with its prediction; when the actual
// outcome arrives, accuracy is computed (hit rate, error, calibration)
// per rule, per department, per time window. A rule whose accuracy
// falls below its threshold is flagged and its weight is lowered —
// the system learns which of its own judgements to trust.
//
// No accuracy claim without a recorded actual: an unresolved
// prediction has no accuracy — never zero, never a guess, never the
// forecast repeated back as its own actual.
//
// Value shape (predicted and actual share it):
//   { value?: number, unit?: "minor" | "percent" | "count",
//     direction?: "up" | "down", outcome?: string,
//     confidence?: number (0-100, predicted only),
//     tolerance?: number (predicted only, default 0.10) }
// At least one of value / direction / outcome must be present.
// Money is always integer minor units.

import { walkMachine, DEPARTMENTS } from "./ai-manager.mjs";

export const PREDICTION_SUBJECT_TYPES = [
  "opportunity",
  "simulation",
  "experiment",
  "radar_rule",
  "forecast",
  "brief_metric",
];

export const PREDICTION_STATUSES = ["open", "resolved", "expired"];
export const RULE_WEIGHT_STATUSES = ["trusted", "watch", "flagged"];

// A rule needs this many resolved predictions in the window before
// its weight may move — fewer is insufficient evidence, stated so.
export const MIN_SAMPLES_FOR_WEIGHT = 5;
export const DEFAULT_TOLERANCE = 0.1;
export const WEIGHT_FLOOR = 0.1;
export const TRUSTED_HIT_RATE = 0.7;
export const FLAG_HIT_RATE = 0.5;
// A Twin simulation's forecast is graded for 30 days after it runs.
export const TWIN_PREDICTION_HORIZON_DAYS = 30;

function evaluationError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

function isFiniteNumber(v) {
  return typeof v === "number" && Number.isFinite(v);
}

// Validate + normalize a predicted/actual value. Returns a clean
// copy with only the known keys. Throws on a shape the engine
// cannot grade.
export function normalizePredictionValue(raw, { forActual = false } = {}) {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    throw evaluationError("invalid_prediction_value", "a prediction value must be an object with a value, a direction, or an outcome");
  }
  const out = {};
  if (raw.value !== undefined) {
    if (!isFiniteNumber(raw.value)) throw evaluationError("invalid_prediction_value", "value must be a finite number");
    out.value = raw.value;
  }
  if (raw.unit !== undefined) {
    if (!["minor", "percent", "count"].includes(raw.unit)) throw evaluationError("invalid_prediction_value", "unit must be minor, percent, or count");
    out.unit = raw.unit;
  }
  if (raw.direction !== undefined) {
    if (!["up", "down"].includes(raw.direction)) throw evaluationError("invalid_prediction_value", "direction must be up or down");
    out.direction = raw.direction;
  }
  if (raw.outcome !== undefined) {
    if (typeof raw.outcome !== "string" || raw.outcome.trim().length === 0) throw evaluationError("invalid_prediction_value", "outcome must be a non-empty string");
    out.outcome = raw.outcome.trim();
  }
  if (out.value === undefined && out.direction === undefined && out.outcome === undefined) {
    throw evaluationError("invalid_prediction_value", "a prediction value needs a value, a direction, or an outcome");
  }
  if (!forActual) {
    if (raw.confidence !== undefined) {
      if (!isFiniteNumber(raw.confidence) || raw.confidence < 0 || raw.confidence > 100) throw evaluationError("invalid_prediction_value", "confidence must be between 0 and 100");
      out.confidence = raw.confidence;
    }
    if (raw.tolerance !== undefined) {
      if (!isFiniteNumber(raw.tolerance) || raw.tolerance < 0 || raw.tolerance > 1) throw evaluationError("invalid_prediction_value", "tolerance must be between 0 and 1");
      out.tolerance = raw.tolerance;
    }
  }
  return out;
}

// --- Accuracy (pure) ---

// Grade one resolved prediction. Numeric first, then direction,
// then outcome. A numeric forecast graded against a non-numeric
// actual (or the reverse) is unmeasurable — the caller must supply
// a comparable actual, not a guess.
export function computeAccuracy(predictedRaw, actualRaw) {
  const predicted = normalizePredictionValue(predictedRaw);
  const actual = normalizePredictionValue(actualRaw, { forActual: true });
  const tolerance = predicted.tolerance ?? DEFAULT_TOLERANCE;
  if (predicted.value !== undefined || actual.value !== undefined) {
    if (predicted.value === undefined || actual.value === undefined) {
      throw evaluationError("prediction_unmeasurable", "a numeric forecast needs a numeric actual");
    }
    const absError = Math.abs(actual.value - predicted.value);
    let relError;
    if (predicted.value === 0) relError = actual.value === 0 ? 0 : null;
    else relError = absError / Math.abs(predicted.value);
    const hit = relError === null ? false : relError <= tolerance;
    return { hit, absError, relError, note: relError === null ? "forecast was zero, so no relative error exists" : null };
  }
  if (predicted.direction !== undefined || actual.direction !== undefined) {
    if (predicted.direction === undefined || actual.direction === undefined) {
      throw evaluationError("prediction_unmeasurable", "a directional forecast needs a directional actual");
    }
    return { hit: predicted.direction === actual.direction, absError: null, relError: null, note: null };
  }
  if (predicted.outcome === undefined || actual.outcome === undefined) {
    throw evaluationError("prediction_unmeasurable", "an outcome forecast needs an outcome actual");
  }
  return { hit: predicted.outcome === actual.outcome, absError: null, relError: null, note: null };
}

// --- Predictions ---

export async function recordPrediction(client, orgId, { storeId = null, subjectType, subjectId = null, rule, department, predicted, horizonAt = null, note = null }) {
  if (!PREDICTION_SUBJECT_TYPES.includes(subjectType)) {
    throw evaluationError("invalid_subject_type", `subject_type must be one of ${PREDICTION_SUBJECT_TYPES.join(", ")}`);
  }
  if (typeof rule !== "string" || rule.trim().length === 0 || rule.trim().length > 100) {
    throw evaluationError("invalid_rule", "a prediction needs a rule name of 1-100 characters");
  }
  if (!DEPARTMENTS.includes(department)) {
    throw evaluationError("invalid_department", `department must be one of the 20 AI departments`);
  }
  const predictedValue = normalizePredictionValue(predicted);
  // Idempotent: one open prediction per subject + rule. A re-scan
  // records nothing twice; the existing open prediction is returned.
  const { rows: existing } = await client.query(
    `SELECT * FROM ai_predictions WHERE org_id = $1 AND subject_type = $2 AND subject_id IS NOT DISTINCT FROM $3 AND rule = $4 AND status = 'open' ORDER BY created_at DESC LIMIT 1`,
    [orgId, subjectType, subjectId, rule.trim()],
  );
  if (existing.length > 0) return existing[0];
  const { rows: [row] } = await client.query(
    `INSERT INTO ai_predictions (org_id, store_id, subject_type, subject_id, rule, department, predicted_value, horizon_at, note)
     VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8, $9) RETURNING *`,
    [orgId, storeId, subjectType, subjectId, rule.trim(), department, JSON.stringify(predictedValue), horizonAt, note],
  );
  return row;
}

export async function getPrediction(client, orgId, id) {
  const { rows: [row] } = await client.query("SELECT * FROM ai_predictions WHERE id = $1", [id]);
  if (!row) throw evaluationError("prediction_not_found", "no such prediction");
  void orgId;
  return row;
}

export async function listPredictions(client, orgId, { status = null, rule = null, department = null, limit = 20 } = {}) {
  const conditions = [];
  const params = [];
  if (status) {
    if (!PREDICTION_STATUSES.includes(status)) throw evaluationError("invalid_status", `status must be one of ${PREDICTION_STATUSES.join(", ")}`);
    params.push(status);
    conditions.push(`status = $${params.length}`);
  }
  if (rule) {
    params.push(rule);
    conditions.push(`rule = $${params.length}`);
  }
  if (department) {
    params.push(department);
    conditions.push(`department = $${params.length}`);
  }
  params.push(limit);
  const { rows } = await client.query(
    `SELECT * FROM ai_predictions ${conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : ""} ORDER BY created_at DESC LIMIT $${params.length}`,
    params,
  );
  void orgId;
  return rows;
}

// Resolve an open prediction with its actual outcome. The accuracy
// is computed here, from the two recorded values — never supplied
// by the caller.
export async function recordActual(client, orgId, predictionId, { actual, note = null }) {
  const prediction = await getPrediction(client, orgId, predictionId);
  if (prediction.status !== "open") {
    throw evaluationError("prediction_not_open", `only an open prediction can be resolved (this one is ${prediction.status})`);
  }
  const actualValue = normalizePredictionValue(actual, { forActual: true });
  const accuracy = computeAccuracy(prediction.predicted_value, actualValue);
  await client.query(
    `UPDATE ai_predictions SET actual_value = $2::jsonb, accuracy = $3::jsonb, resolved_at = now(), note = COALESCE($4, note) WHERE id = $1`,
    [predictionId, JSON.stringify(actualValue), JSON.stringify(accuracy), note],
  );
  await walkMachine(client, "ai_predictions", "ai_predictions", predictionId, "resolved");
  return getPrediction(client, orgId, predictionId);
}

// Open predictions past their horizon never resolve on their own —
// expire them so the accuracy tables never count a stale open
// prediction as pending forever.
export async function expirePredictions(client, orgId, { now = new Date() } = {}) {
  const { rows } = await client.query(
    "SELECT id FROM ai_predictions WHERE status = 'open' AND horizon_at IS NOT NULL AND horizon_at < $1 ORDER BY created_at",
    [now.toISOString()],
  );
  for (const row of rows) {
    await walkMachine(client, "ai_predictions", "ai_predictions", row.id, "expired");
  }
  void orgId;
  return { expired: rows.length, ids: rows.map((r) => r.id) };
}

// --- Accuracy aggregation ---

// Accuracy per rule + department over resolved predictions in the
// window. hitRate / errors / calibration are null when there is
// nothing to measure — never zero.
export async function getAccuracy(client, orgId, { rule = null, department = null, from = null, to = null } = {}) {
  const conditions = ["status = 'resolved'"];
  const params = [];
  if (rule) {
    params.push(rule);
    conditions.push(`rule = $${params.length}`);
  }
  if (department) {
    params.push(department);
    conditions.push(`department = $${params.length}`);
  }
  if (from) {
    params.push(from);
    conditions.push(`resolved_at >= $${params.length}`);
  }
  if (to) {
    params.push(to);
    conditions.push(`resolved_at < $${params.length}`);
  }
  const { rows } = await client.query(
    `SELECT rule, department, COUNT(*)::int AS n,
            COUNT(*) FILTER (WHERE (accuracy->>'hit')::boolean) AS hits,
            AVG((accuracy->>'absError')::numeric) FILTER (WHERE accuracy->>'absError' IS NOT NULL) AS mean_abs_error,
            AVG((accuracy->>'relError')::numeric) FILTER (WHERE accuracy->>'relError' IS NOT NULL) AS mean_rel_error
     FROM ai_predictions WHERE ${conditions.join(" AND ")} GROUP BY rule, department ORDER BY rule, department`,
    params,
  );
  // Calibration: for predictions that carried a confidence, bucket
  // by decile and compare the stated confidence against the
  // observed hit rate in that bucket.
  const { rows: confident } = await client.query(
    `SELECT (predicted_value->>'confidence')::numeric AS confidence, (accuracy->>'hit')::boolean AS hit
     FROM ai_predictions WHERE ${conditions.join(" AND ")} AND predicted_value ? 'confidence'`,
    params,
  );
  const buckets = new Map();
  for (const row of confident) {
    const bucket = Math.floor(Number(row.confidence) / 10) * 10;
    const entry = buckets.get(bucket) ?? { n: 0, hits: 0 };
    entry.n += 1;
    if (row.hit) entry.hits += 1;
    buckets.set(bucket, entry);
  }
  const bucketRows = [...buckets.entries()].map(([bucket, entry]) => ({
    confidenceBucket: bucket,
    n: entry.n,
    hitRate: entry.n > 0 ? entry.hits / entry.n : null,
  }));
  let calibration = null;
  if (bucketRows.length > 0) {
    const errors = bucketRows.map((b) => Math.abs(b.confidenceBucket / 100 + 0.05 - b.hitRate));
    calibration = 1 - errors.reduce((a, b) => a + b, 0) / errors.length;
  }
  const rules = rows.map((r) => ({
    rule: r.rule,
    department: r.department,
    n: r.n,
    hits: Number(r.hits),
    hitRate: r.n > 0 ? Number(r.hits) / r.n : null,
    meanAbsError: r.mean_abs_error === null ? null : Number(r.mean_abs_error),
    meanRelError: r.mean_rel_error === null ? null : Number(r.mean_rel_error),
  }));
  const totalN = rules.reduce((a, r) => a + r.n, 0);
  const totalHits = rules.reduce((a, r) => a + r.hits, 0);
  void orgId;
  return {
    rules,
    overall: {
      n: totalN,
      hits: totalHits,
      hitRate: totalN > 0 ? totalHits / totalN : null,
      calibration,
      calibrationBuckets: bucketRows,
    },
  };
}

// --- Rule weights ---

export async function listRuleWeights(client, orgId) {
  const { rows } = await client.query("SELECT * FROM ai_rule_weights ORDER BY rule");
  void orgId;
  return rows;
}

export async function getRuleWeight(client, orgId, rule) {
  const { rows: [row] } = await client.query("SELECT * FROM ai_rule_weights WHERE rule = $1", [rule]);
  void orgId;
  return row ?? null;
}

// Grade every rule with enough resolved predictions in the window
// and move its weight: accurate rules earn trust (weight up toward
// 1), mediocre rules are watched, inaccurate rules are flagged and
// their weight is halved (floor 0.10). A rule with fewer than
// MIN_SAMPLES resolved predictions is skipped — insufficient
// evidence is stated, never guessed at.
export async function evaluateRuleWeights(client, orgId, { windowDays = 30 } = {}) {
  const from = new Date(Date.now() - windowDays * 24 * 60 * 60 * 1000).toISOString();
  const { rules } = await getAccuracy(client, orgId, { from });
  const evaluated = [];
  const skipped = [];
  for (const row of rules) {
    if (row.n < MIN_SAMPLES_FOR_WEIGHT) {
      skipped.push({ rule: row.rule, department: row.department, n: row.n, reason: "insufficient_evidence" });
      continue;
    }
    const existing = await getRuleWeight(client, orgId, row.rule);
    const currentWeight = existing ? Number(existing.weight) : 1;
    let targetWeight = currentWeight;
    let targetStatus;
    if (row.hitRate >= TRUSTED_HIT_RATE) {
      targetWeight = Math.min(1, currentWeight + 0.1);
      targetStatus = "trusted";
    } else if (row.hitRate >= FLAG_HIT_RATE) {
      targetStatus = "watch";
    } else {
      targetWeight = Math.max(WEIGHT_FLOOR, currentWeight * 0.5);
      targetStatus = "flagged";
    }
    targetWeight = Math.round(targetWeight * 100) / 100;
    let weightRow = existing;
    if (!weightRow) {
      const { rows: [created] } = await client.query(
        `INSERT INTO ai_rule_weights (org_id, rule, department, weight, status) VALUES ($1, $2, $3, 1.00, 'trusted') RETURNING *`,
        [orgId, row.rule, row.department],
      );
      weightRow = created;
    }
    if (weightRow.status !== targetStatus) {
      await walkMachine(client, "ai_rule_weights", "ai_rule_weights", weightRow.id, targetStatus);
    }
    const { rows: [updated] } = await client.query(
      `UPDATE ai_rule_weights SET weight = $2, last_n = $3, last_hit_rate = $4, evaluated_at = now() WHERE id = $1 RETURNING *`,
      [weightRow.id, targetWeight, row.n, row.hitRate],
    );
    evaluated.push({ rule: row.rule, department: row.department, n: row.n, hitRate: row.hitRate, weight: Number(updated.weight), status: updated.status });
  }
  return { evaluated, skipped };
}

// --- Integrations ---

// A Twin simulation with a known expected contribution is a real
// forecast — record it so the actual can grade it later. A
// simulation whose contribution is unknown records nothing: an
// unknown forecast is not a prediction.
export async function recordTwinPrediction(client, orgId, simulation) {
  const expected = simulation?.outputs?.expectedContributionMinor;
  if (typeof expected !== "number" || !Number.isInteger(expected)) return null;
  const kind = simulation.kind ?? "what_if";
  const departmentByKind = {
    launch: "product_launch",
    price_change: "pricing_manager",
    budget_change: "finance_manager",
    new_store: "store_designer",
    what_if: "ai_ceo",
  };
  const horizon = new Date(Date.now() + TWIN_PREDICTION_HORIZON_DAYS * 24 * 60 * 60 * 1000);
  return recordPrediction(client, orgId, {
    storeId: simulation.store_id ?? null,
    subjectType: "simulation",
    subjectId: simulation.id,
    rule: `twin_${kind}`,
    department: departmentByKind[kind] ?? "ai_ceo",
    predicted: { value: expected, unit: "minor" },
    horizonAt: horizon.toISOString(),
  });
}

// An opportunity prediction needs an explicit forecast value — the
// caller supplies it. The radar does not invent one: a rule with no
// honest forecast records no prediction. Opportunities carry no
// department column, so the rule names the department that owns the
// judgement (overridable by the caller).
export const OPPORTUNITY_RULE_DEPARTMENTS = {
  R1: "marketing_manager",
  R2: "pricing_manager",
  R3: "marketing_manager",
  R4: "inventory_manager",
};

export async function recordOpportunityPrediction(client, orgId, opportunity, rule, { forecastMinor, horizonDays = 30, department = null } = {}) {
  if (typeof forecastMinor !== "number" || !Number.isInteger(forecastMinor)) return null;
  const horizon = new Date(Date.now() + horizonDays * 24 * 60 * 60 * 1000);
  return recordPrediction(client, orgId, {
    storeId: opportunity.store_id ?? null,
    subjectType: "opportunity",
    subjectId: opportunity.id,
    rule,
    department: department ?? OPPORTUNITY_RULE_DEPARTMENTS[rule] ?? "ai_ceo",
    predicted: { value: forecastMinor, unit: "minor" },
    horizonAt: horizon.toISOString(),
  });
}
