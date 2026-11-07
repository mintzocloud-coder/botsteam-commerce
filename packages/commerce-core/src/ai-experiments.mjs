// @botsteam-commerce/commerce-core — Phase 4 v2, system 7:
// Experimentation Lab.
//
// Controlled tests on headlines, banners, descriptions, pricing,
// bundles and landing pages. An experiment is born 'draft', runs,
// and concludes — the conclusion is computed from the observed
// counts only. The lab never declares a winner on too few samples:
// below 100 visitors per variant the result says so in plain
// language, with the rates shown and no winner named. A winner
// is the variant with the higher observed rate, and the result
// always carries both rates, both sample sizes and the difference
// — so the owner can see exactly how thin the evidence is.
// Outcomes are append-only rows; the conclusion re-reads them,
// so a late outcome can never silently rewrite a closed test
// (a concluded experiment refuses new outcomes).

import { walkMachine } from "./ai-manager.mjs";

export const EXPERIMENT_METRICS = ["conversion", "revenue_per_visitor", "click_through"];
export const MIN_SAMPLES_PER_VARIANT = 100;

function experimentError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

export async function createExperiment(client, orgId, { storeId = null, name, hypothesis, variantA = {}, variantB = {}, trafficSplitB = 50, metric = "conversion" }) {
  if (typeof name !== "string" || name.trim().length < 1 || name.trim().length > 200) {
    throw experimentError("invalid_experiment_name", "an experiment needs a name of 1-200 characters");
  }
  if (typeof hypothesis !== "string" || hypothesis.trim().length < 1 || hypothesis.trim().length > 1000) {
    throw experimentError("invalid_experiment_hypothesis", "an experiment needs a hypothesis of 1-1000 characters");
  }
  if (!EXPERIMENT_METRICS.includes(metric)) throw experimentError("unknown_experiment_metric", `unknown experiment metric: ${metric}`);
  if (!Number.isInteger(trafficSplitB) || trafficSplitB < 0 || trafficSplitB > 100) {
    throw experimentError("invalid_traffic_split", "traffic_split_b must be an integer 0-100");
  }
  for (const [label, variant] of [["variant_a", variantA], ["variant_b", variantB]]) {
    if (variant === null || typeof variant !== "object" || Array.isArray(variant)) {
      throw experimentError("invalid_experiment_variant", `${label} must be a JSON object`);
    }
  }
  const { rows: [row] } = await client.query(
    `INSERT INTO ai_experiments (org_id, store_id, name, hypothesis, variant_a, variant_b, traffic_split_b, metric)
     VALUES ($1, $2, $3, $4, $5::jsonb, $6::jsonb, $7, $8)
     RETURNING id, name, hypothesis, variant_a, variant_b, traffic_split_b, metric, status, created_at`,
    [orgId, storeId, name.trim(), hypothesis.trim(), JSON.stringify(variantA), JSON.stringify(variantB), trafficSplitB, metric],
  );
  return row;
}

export async function transitionExperiment(client, orgId, experimentId, to) {
  return walkMachine(client, "ai_experiments", "ai_experiments", experimentId, to);
}

export async function getExperiment(client, orgId, experimentId) {
  const { rows: [row] } = await client.query(
    "SELECT id, name, hypothesis, variant_a, variant_b, traffic_split_b, metric, status, result, created_at FROM ai_experiments WHERE id = $1",
    [experimentId],
  );
  if (!row) throw experimentError("experiment_not_found", "no such experiment");
  const { rows: outcomes } = await client.query(
    `SELECT variant, COALESCE(SUM(visitors), 0)::int AS visitors,
            COALESCE(SUM(conversions), 0)::int AS conversions,
            COALESCE(SUM(revenue_minor), 0)::int AS revenue_minor
     FROM ai_experiment_outcomes WHERE experiment_id = $1 GROUP BY variant ORDER BY variant`,
    [experimentId],
  );
  return { ...row, outcomes };
}

export async function recordOutcome(client, orgId, experimentId, { variant, visitors, conversions, revenueMinor = 0 }) {
  if (variant !== "a" && variant !== "b") throw experimentError("invalid_experiment_variant", "variant must be 'a' or 'b'");
  if (!Number.isInteger(visitors) || visitors < 0 || !Number.isInteger(conversions) || conversions < 0 || conversions > visitors) {
    throw experimentError("invalid_experiment_outcome", "visitors and conversions must be non-negative integers with conversions <= visitors");
  }
  const { rows: [experiment] } = await client.query("SELECT status FROM ai_experiments WHERE id = $1", [experimentId]);
  if (!experiment) throw experimentError("experiment_not_found", "no such experiment");
  if (experiment.status !== "running") {
    throw experimentError("experiment_not_running", `outcomes can only be recorded while an experiment is running (status is ${experiment.status})`);
  }
  const { rows: [row] } = await client.query(
    `INSERT INTO ai_experiment_outcomes (experiment_id, org_id, variant, visitors, conversions, revenue_minor)
     VALUES ($1, $2, $3, $4, $5, $6) RETURNING id, variant, visitors, conversions, revenue_minor, recorded_at`,
    [experimentId, orgId, variant, visitors, conversions, revenueMinor],
  );
  return row;
}

// The conclusion: rates and sample sizes from the observed
// outcomes, a winner only when both variants have at least
// MIN_SAMPLES_PER_VARIANT visitors. Anything else is "too few
// samples" — the rates are still shown, the winner is not named.
export async function concludeExperiment(client, orgId, experimentId) {
  const experiment = await getExperiment(client, orgId, experimentId);
  if (experiment.status !== "running") {
    throw experimentError("experiment_not_running", `only a running experiment can conclude (status is ${experiment.status})`);
  }
  const byVariant = { a: { visitors: 0, conversions: 0, revenueMinor: 0 }, b: { visitors: 0, conversions: 0, revenueMinor: 0 } };
  for (const o of experiment.outcomes) {
    byVariant[o.variant] = { visitors: o.visitors, conversions: o.conversions, revenueMinor: o.revenue_minor };
  }
  const rate = (v) => (v.visitors === 0 ? 0 : v.conversions / v.visitors);
  const rateA = rate(byVariant.a);
  const rateB = rate(byVariant.b);
  const enoughSamples = byVariant.a.visitors >= MIN_SAMPLES_PER_VARIANT && byVariant.b.visitors >= MIN_SAMPLES_PER_VARIANT;
  const result = {
    metric: experiment.metric,
    variantA: { ...byVariant.a, rate: rateA },
    variantB: { ...byVariant.b, rate: rateB },
    difference: rateB - rateA,
    enoughSamples,
    winner: !enoughSamples ? null : rateB > rateA ? "b" : rateA > rateB ? "a" : "tie",
    note: !enoughSamples
      ? `Too few samples to call a winner — ${MIN_SAMPLES_PER_VARIANT} visitors per variant are needed, and this test has ${byVariant.a.visitors} (A) and ${byVariant.b.visitors} (B). The rates above are what was observed, nothing more.`
      : rateA === rateB
        ? "The two variants converted at the same observed rate — no winner."
        : `Variant ${rateB > rateA ? "B" : "A"} converted higher by ${Math.abs(rateB - rateA).toFixed(4)} on the observed samples.`,
    concludedAt: new Date().toISOString(),
  };
  await client.query("UPDATE ai_experiments SET result = $1::jsonb WHERE id = $2", [JSON.stringify(result), experimentId]);
  await transitionExperiment(client, orgId, experimentId, "concluded");
  return { ...experiment, result, status: "concluded" };
}
