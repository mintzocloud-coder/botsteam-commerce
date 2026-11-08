// @botsteam-commerce/storefront — Wave 0065, BI Wave 2:
// Evaluation report admin pages.
//
// The Self-Evaluation Engine (0045) already has its admin home at
// /admin/ai/evaluations (accuracy, weights, record-an-actual,
// re-evaluate, expire). This module is the BI Wave 2 report that
// closes the evaluation gaps: it shows, for every rule the
// production code now records predictions for (demand_forecast,
// creative_winner, clv_forecast, churn_signal, twin_*, R1/R3/R4,
// plus the older competitor_price_move / profit_allocation /
// strategy_recommendation), the accuracy, the rule weight with its
// trusted/watch/flagged status, the predictions still awaiting
// their actual, and a per-rule prediction list — and it grades the
// four new rules through their real grade functions.
//
// INTEGRATOR WIRING (admin.mjs / server.mjs — this file changes
// neither; the integrator adds the dispatch):
//   import { evaluationReportPage, gradeDemandForecastRoute,
//     gradeCreativeWinnerRoute, gradeClvCohortRoute,
//     gradeChurnSignalRoute } from "./bi65-evaluation-pages.mjs";
//   // handleAdmin POST (CSRF is checked in handleAdmin before
//   // dispatch, exactly as for the 0062/0063 CX routes):
//   //   /admin/bi/evaluations/grade-demand     -> gradeDemandForecastRoute
//   //   /admin/bi/evaluations/grade-creative   -> gradeCreativeWinnerRoute
//   //   /admin/bi/evaluations/grade-clv        -> gradeClvCohortRoute
//   //   /admin/bi/evaluations/grade-churn      -> gradeChurnSignalRoute
//   // handleAdmin GET:
//   //   /admin/bi/evaluations                 -> evaluationReportPage
//   //   /admin/bi/evaluations?rule=<rule>      -> evaluationReportPage (that rule's predictions)
//   // + ADMIN_NAV entry { href: "/admin/bi/evaluations", label: "Evaluation Report" }.
//
// Conventions copied from cx-experience-pages.mjs: helpers
// (renderAdminPage / table / getOrgName / writeAdminAudit /
// denyWithoutPermission) are imported from ./admin.mjs — no local
// copies. The session + CSRF gates live in handleAdmin/server.mjs
// and run BEFORE dispatch, so — exactly like the 0062 routes —
// these route functions assume they are called post-CSRF-check
// and only enforce the RBAC permission themselves.
//
// Permissions: all four POST routes require "bi.manage" (the
// existing BI permission). A null memberId on a POST route fails
// closed (denied). The GET page renders under the owner session
// gate (the BI GET pattern); it takes no memberId.
//
// Honesty rules, enforced here, not just in the engines:
// - An open prediction has no accuracy — the page shows "awaiting
//   actual", never a hit rate for it.
// - A rule with too little evidence shows "insufficient evidence"
//   via its missing weight row, never a guessed weight.
// - Grading is always against a real actual source (later sales,
//   a later creative period, a recomputed cohort average, orders
//   inside the churn window) — the grade functions refuse to
//   grade when that source does not exist yet, and the page
//   reports the refusal instead of a made-up result.

import { escapeHtml } from "./render.mjs";
import {
  renderAdminPage,
  table,
  getOrgName,
  writeAdminAudit,
  denyWithoutPermission,
} from "./admin.mjs";
import {
  getAccuracy,
  listRuleWeights,
  listPredictions,
} from "../../../packages/commerce-core/src/ai-evaluation.mjs";
import {
  gradeDemandForecast,
  gradeCreativeWinner,
  gradeClvCohort,
  gradeChurnSignal,
} from "../../../packages/commerce-core/src/p1.mjs";

const BI65_EVALUATION_RULES = [
  "demand_forecast",
  "creative_winner",
  "clv_forecast",
  "churn_signal",
];

function hitRateCell(hitRate) {
  return hitRate === null || hitRate === undefined ? "—" : `${(Number(hitRate) * 100).toFixed(1)}%`;
}

function predictionRow(x) {
  return [
    escapeHtml(x.id.slice(0, 8)),
    `${escapeHtml(x.subject_type)}:${x.subject_id ? escapeHtml(x.subject_id.slice(0, 8)) : "—"}`,
    escapeHtml(x.rule),
    escapeHtml(x.department),
    escapeHtml(x.status),
    escapeHtml(JSON.stringify(x.predicted_value)),
    x.actual_value ? escapeHtml(JSON.stringify(x.actual_value)) : "—",
    x.accuracy?.hit === undefined ? "—" : String(x.accuracy.hit),
    x.horizon_at ? new Date(x.horizon_at).toISOString().slice(0, 10) : "—",
    new Date(x.created_at).toISOString().slice(0, 10),
  ];
}

/** GET /admin/bi/evaluations — the Wave 0065 evaluation report. */
export async function evaluationReportPage(client, orgId, url, { memberId = null } = {}, error = null) {
  void memberId;
  const orgName = await getOrgName(client, orgId);
  const ruleFilter = url?.searchParams?.get("rule") || "";
  const { rules, overall } = await getAccuracy(client, orgId, {});
  const weights = await listRuleWeights(client, orgId);
  const open = await listPredictions(client, orgId, { status: "open", limit: 50 });
  const byRule = new Map();
  for (const p of await listPredictions(client, orgId, { limit: 50 })) {
    const entry = byRule.get(p.rule) ?? { rule: p.rule, open: 0, resolved: 0, expired: 0 };
    if (p.status === "open") entry.open += 1;
    else if (p.status === "resolved") entry.resolved += 1;
    else entry.expired += 1;
    byRule.set(p.rule, entry);
  }
  const weightByRule = new Map(weights.map((w) => [w.rule, w]));
  const accuracyByRule = new Map(rules.map((r) => [`${r.rule}:${r.department}`, r]));
  const detail = ruleFilter ? await listPredictions(client, orgId, { rule: ruleFilter, limit: 50 }) : [];
  const body = `
<p>The AI grades its own forecasts. Every production forecast — demand, creative winners, CLV cohorts, churn signals, Twin simulations and Radar opportunities — records a prediction when it is made, and the prediction is graded only when its real actual arrives. An open prediction has no accuracy yet; a rule with fewer than 5 resolved predictions has no weight row yet (insufficient evidence, never a guess).</p>
${error ? `<p class="error">${escapeHtml(error)}</p>` : ""}
<h2>Accuracy (all resolved predictions)</h2>
<p>Resolved: ${overall.n} · hits: ${overall.hits} · hit rate: ${hitRateCell(overall.hitRate)} · calibration: ${overall.calibration === null ? "—" : overall.calibration.toFixed(2)}</p>
${table(["Rule", "Department", "Resolved", "Hits", "Hit rate", "Mean abs error", "Mean rel error"], rules.map((r) => [escapeHtml(r.rule), escapeHtml(r.department), r.n, r.hits, hitRateCell(r.hitRate), r.meanAbsError === null ? "—" : r.meanAbsError.toFixed(2), r.meanRelError === null ? "—" : `${(r.meanRelError * 100).toFixed(1)}%`]))}
<h2>Rule weights</h2>
${table(["Rule", "Department", "Weight", "Status", "Last n", "Last hit rate", "Evaluated"], weights.map((w) => [escapeHtml(w.rule), escapeHtml(w.department), Number(w.weight).toFixed(2), escapeHtml(w.status), w.last_n ?? "—", w.last_hit_rate === null ? "—" : `${(Number(w.last_hit_rate) * 100).toFixed(1)}%`, w.evaluated_at ? new Date(w.evaluated_at).toLocaleString() : "—"]))}
<p>Rules recorded this wave with no weight row yet have too little evidence to weight: ${BI65_EVALUATION_RULES.filter((r) => !weightByRule.has(r)).map((r) => escapeHtml(r)).join(", ") || "none — every new rule has been weighted"}.</p>
<h2>Predictions by rule</h2>
${table(["Rule", "Open (awaiting actual)", "Resolved", "Expired", "Hit rate", "Weight / status", ""], [...byRule.values()].map((e) => {
  const accuracy = [...accuracyByRule.values()].find((r) => r.rule === e.rule);
  const weight = weightByRule.get(e.rule);
  return [escapeHtml(e.rule), e.open, e.resolved, e.expired, hitRateCell(accuracy?.hitRate), weight ? `${Number(weight.weight).toFixed(2)} / ${escapeHtml(weight.status)}` : "insufficient evidence", `<a href="/admin/bi/evaluations?rule=${encodeURIComponent(e.rule)}">Open</a>`];
}))}
<h2>Predictions awaiting an actual (${open.length} open)</h2>
${table(["Prediction", "Subject", "Rule", "Department", "Status", "Forecast", "Actual", "Hit", "Horizon", "Created"], open.map(predictionRow))}
${ruleFilter ? `<h2>Predictions for rule ${escapeHtml(ruleFilter)} (${detail.length})</h2>
${table(["Prediction", "Subject", "Rule", "Department", "Status", "Forecast", "Actual", "Hit", "Horizon", "Created"], detail.map(predictionRow))}
<p><a href="/admin/bi/evaluations">Back to all rules</a></p>` : ""}
<h2>Grade a prediction from its real actual</h2>
<p>Each grade runs the production grade function — the actual comes from real rows, never from the forecast itself. A grade that has nothing to grade against yet is refused, and the refusal is shown instead of a result.</p>
<form method="post" action="/admin/bi/evaluations/grade-demand">
<label>Demand forecast ID <input name="forecast_id" required></label>
<button type="submit">Grade demand forecast (units sold in its horizon window)</button>
</form>
<form method="post" action="/admin/bi/evaluations/grade-creative">
<label>Creative ID <input name="creative_id" required></label>
<label>Measurement period start (date) <input name="period_start" required></label>
<label>Measurement period end (date) <input name="period_end" required></label>
<button type="submit">Grade creative winner (winner's conversion rate in the later period)</button>
</form>
<form method="post" action="/admin/bi/evaluations/grade-clv">
<label>CLV cohort ID <input name="cohort_id" required></label>
<button type="submit">Grade CLV cohort (recomputed average CLV)</button>
</form>
<form method="post" action="/admin/bi/evaluations/grade-churn">
<label>Churn signal ID <input name="signal_id" required></label>
<button type="submit">Grade churn signal (return order inside the 30-day window)</button>
</form>
<p>To record an actual by hand, re-evaluate rule weights, or expire predictions past their horizon, use the existing <a href="/admin/ai/evaluations">Self-evaluation page</a>.</p>`;
  return { status: 200, html: renderAdminPage({ orgName, title: "Evaluation report", body }) };
}

function evaluationPageWithError(client, orgId, message) {
  return evaluationReportPage(client, orgId, new URL("http://admin.test/admin/bi/evaluations"), {}, message);
}

/** POST /admin/bi/evaluations/grade-demand */
export async function gradeDemandForecastRoute(client, orgId, { form, memberId, traceId }) {
  const denied = await denyWithoutPermission(client, orgId, memberId, "bi.manage");
  if (denied) return denied;
  const forecastId = (form.get("forecast_id") ?? "").trim();
  try {
    if (!forecastId) throw new Error("a demand forecast ID is required");
    const result = await gradeDemandForecast(client, orgId, forecastId, {});
    if (!result.graded) return evaluationPageWithError(client, orgId, `Not graded: ${result.reason}`);
    await writeAdminAudit(client, { orgId, memberId, entityType: "p1_demand_forecasts", entityId: forecastId, action: "bi65_demand_forecast_graded", details: { graded: true, realisedUnits: result.realisedUnits, hit: result.prediction.accuracy?.hit ?? null }, traceId });
    return { status: 303, redirect: "/admin/bi/evaluations" };
  } catch (err) {
    return evaluationPageWithError(client, orgId, err.message);
  }
}

/** POST /admin/bi/evaluations/grade-creative */
export async function gradeCreativeWinnerRoute(client, orgId, { form, memberId, traceId }) {
  const denied = await denyWithoutPermission(client, orgId, memberId, "bi.manage");
  if (denied) return denied;
  const creativeId = (form.get("creative_id") ?? "").trim();
  const periodStart = (form.get("period_start") ?? "").trim();
  const periodEnd = (form.get("period_end") ?? "").trim();
  try {
    if (!creativeId) throw new Error("a creative ID is required");
    if (!periodStart || !periodEnd) throw new Error("a measurement period (period_start / period_end) is required");
    const result = await gradeCreativeWinner(client, orgId, creativeId, { periodStart, periodEnd });
    if (!result.graded) return evaluationPageWithError(client, orgId, `Not graded: ${result.reason}`);
    await writeAdminAudit(client, { orgId, memberId, entityType: "p1_creatives", entityId: creativeId, action: "bi65_creative_winner_graded", details: { graded: true, actualRatePercent: result.actualRatePercent, hit: result.prediction.accuracy?.hit ?? null }, traceId });
    return { status: 303, redirect: "/admin/bi/evaluations" };
  } catch (err) {
    return evaluationPageWithError(client, orgId, err.message);
  }
}

/** POST /admin/bi/evaluations/grade-clv */
export async function gradeClvCohortRoute(client, orgId, { form, memberId, traceId }) {
  const denied = await denyWithoutPermission(client, orgId, memberId, "bi.manage");
  if (denied) return denied;
  const cohortId = (form.get("cohort_id") ?? "").trim();
  try {
    if (!cohortId) throw new Error("a CLV cohort ID is required");
    const result = await gradeClvCohort(client, orgId, cohortId, {});
    if (!result.graded) return evaluationPageWithError(client, orgId, `Not graded: ${result.reason}`);
    await writeAdminAudit(client, { orgId, memberId, entityType: "p1_clv_cohorts", entityId: cohortId, action: "bi65_clv_cohort_graded", details: { graded: true, realisedAvgClvMinor: result.realisedAvgClvMinor, hit: result.prediction.accuracy?.hit ?? null }, traceId });
    return { status: 303, redirect: "/admin/bi/evaluations" };
  } catch (err) {
    return evaluationPageWithError(client, orgId, err.message);
  }
}

/** POST /admin/bi/evaluations/grade-churn */
export async function gradeChurnSignalRoute(client, orgId, { form, memberId, traceId }) {
  const denied = await denyWithoutPermission(client, orgId, memberId, "bi.manage");
  if (denied) return denied;
  const signalId = (form.get("signal_id") ?? "").trim();
  try {
    if (!signalId) throw new Error("a churn signal ID is required");
    const result = await gradeChurnSignal(client, orgId, signalId, {});
    if (!result.graded) return evaluationPageWithError(client, orgId, `Not graded: ${result.reason}`);
    await writeAdminAudit(client, { orgId, memberId, entityType: "p1_churn_signals", entityId: signalId, action: "bi65_churn_signal_graded", details: { graded: true, returned: result.returned, hit: result.prediction.accuracy?.hit ?? null }, traceId });
    return { status: 303, redirect: "/admin/bi/evaluations" };
  } catch (err) {
    return evaluationPageWithError(client, orgId, err.message);
  }
}
