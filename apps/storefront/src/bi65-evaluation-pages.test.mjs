// @botsteam-commerce/storefront — Wave 0065, BI Wave 2:
// Direct-import tests for bi65-evaluation-pages.mjs (the module is
// not wired into admin.mjs yet — the integrator adds the dispatch —
// so these tests import the page + route functions directly and
// call them with an org-scoped client, instead of going through
// HTTP).
//
//   TEST_DATABASE_URL=postgres://commerce_test:commerce_test@localhost:5432/commerce_test_b65b node --test bi65-evaluation-pages.test.mjs
//
// Test files run serially because every file resets the same disposable database.
// DO NOT run concurrently with other DB-backed suites: setupTestDb drops every table.
import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { setupTestDb, teardownTestDb, asOrg, hasDb, skipReason } from "../../../packages/commerce-core/src/db-setup.mjs";
import { recordPrediction, recordActual } from "../../../packages/commerce-core/src/ai-evaluation.mjs";
import {
  evaluationReportPage,
  gradeDemandForecastRoute,
  gradeCreativeWinnerRoute,
  gradeClvCohortRoute,
  gradeChurnSignalRoute,
} from "./bi65-evaluation-pages.mjs";

let ctx;
test.before(async () => {
  if (!hasDb) return;
  ctx = await setupTestDb();
});
test.after(async () => {
  if (ctx) await teardownTestDb(ctx);
});

async function runAsOrg(orgId, fn) {
  return asOrg(ctx.app, orgId, fn);
}

const reportUrl = (search = "") => new URL(`http://admin.test/admin/bi/evaluations${search}`);

async function seed(orgId, slug) {
  return runAsOrg(orgId, async (c) => {
    await c.query("INSERT INTO organizations (id, slug, name) VALUES ($1, $2, $3)", [orgId, slug, `${slug} Org`]);
    const { rows: [brand] } = await c.query("INSERT INTO brands (org_id, slug, name) VALUES ($1, $2, $3) RETURNING id", [orgId, `${slug}-brand`, `${slug} Brand`]);
    const { rows: [store] } = await c.query(
      "INSERT INTO stores (org_id, brand_id, slug, name, default_currency, default_country) VALUES ($1, $2, $3, $4, 'USD', 'US') RETURNING id",
      [orgId, brand.id, `${slug}-store`, `${slug} Store`],
    );
    const { rows: [owner] } = await c.query("INSERT INTO organization_members (org_id, user_id, role) VALUES ($1, $2, 'owner') RETURNING id", [orgId, `owner-${randomUUID()}`]);
    const { rows: [member] } = await c.query("INSERT INTO organization_members (org_id, user_id, role) VALUES ($1, $2, 'member') RETURNING id", [orgId, `member-${randomUUID()}`]);
    const { rows: [product] } = await c.query(
      "INSERT INTO products (store_id, brand_id, slug, name, status) VALUES ($1, $2, $3, $4, 'active') RETURNING id",
      [store.id, brand.id, `${slug}-widget`, `${slug} Widget`],
    );
    const { rows: [variant] } = await c.query(
      "INSERT INTO product_variants (product_id, sku, price_minor, currency, status) VALUES ($1, $2, 1999, 'USD', 'active') RETURNING id",
      [product.id, `${slug}-SKU`],
    );
    const { rows: [customer] } = await c.query("INSERT INTO customers (org_id, email, name) VALUES ($1, $2, $3) RETURNING id", [orgId, `buyer-${randomUUID()}@example.test`, "Buyer"]);
    return { store, owner, member, product, variant, customer };
  });
}

test("bi65 pages: the evaluation report shows accuracy, weights, awaiting actuals and per-rule lists", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const { store, variant } = await seed(orgId, "bi65-pages");
  const { demandId, churnId } = await runAsOrg(orgId, async (c) => {
    const demand = await recordPrediction(c, orgId, {
      storeId: store.id, subjectType: "forecast", subjectId: randomUUID(),
      rule: "demand_forecast", department: "inventory_manager",
      predicted: { value: 30, unit: "count" },
    });
    const creative = await recordPrediction(c, orgId, {
      storeId: store.id, subjectType: "experiment", subjectId: randomUUID(),
      rule: "creative_winner", department: "creative_studio",
      predicted: { value: 8, unit: "percent" },
    });
    await recordActual(c, orgId, creative.id, { actual: { value: 9, unit: "percent" } });
    const churn = await recordPrediction(c, orgId, {
      storeId: store.id, subjectType: "forecast", subjectId: randomUUID(),
      rule: "churn_signal", department: "retention_manager",
      predicted: { outcome: "no_order_next_30d" },
    });
    // A weight row with too little evidence behind it would be a
    // guess; the fixture inserts the row a real evaluation would
    // have created for a rule that earned it (5 resolved hits).
    await c.query(
      "INSERT INTO ai_rule_weights (org_id, rule, department, weight, status, last_n, last_hit_rate, evaluated_at) VALUES ($1, 'creative_winner', 'creative_studio', 1.00, 'trusted', 5, 1.0000, now())",
      [orgId],
    );
    void variant;
    return { demandId: demand.id, churnId: churn.id };
  });
  const page = await runAsOrg(orgId, async (c) => evaluationReportPage(c, orgId, reportUrl(), {}));
  assert.equal(page.status, 200);
  assert.match(page.html, /Evaluation report/);
  assert.match(page.html, /demand_forecast/);
  assert.match(page.html, /creative_winner/);
  assert.match(page.html, /churn_signal/);
  assert.match(page.html, /trusted/, "the creative_winner weight row shows its status");
  assert.match(page.html, /Predictions awaiting an actual \(2 open\)/, "demand + churn are open; the creative prediction resolved");
  assert.match(page.html, /insufficient evidence/, "demand_forecast has no weight row yet — stated, never guessed");
  assert.match(page.html, /grade-demand/);
  assert.match(page.html, /grade-creative/);
  assert.match(page.html, /grade-clv/);
  assert.match(page.html, /grade-churn/);
  assert.match(page.html, /Self-evaluation page/, "hand-recording an actual lives on the existing page, not duplicated here");
  const detail = await runAsOrg(orgId, async (c) => evaluationReportPage(c, orgId, reportUrl("?rule=demand_forecast"), {}));
  assert.equal(detail.status, 200);
  assert.match(detail.html, /Predictions for rule demand_forecast/);
  assert.match(detail.html, new RegExp(demandId.slice(0, 8)), "the per-rule list names the demand prediction");
  assert.match(detail.html, /Back to all rules/);
  void churnId;
});

test("bi65 pages: grade-demand route grades a real forecast, audits it, and refuses a second grade", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const { store, owner, member, variant } = await seed(orgId, "bi65-pages-demand");
  const forecastId = await runAsOrg(orgId, async (c) => {
    const { rows: [forecast] } = await c.query(
      "INSERT INTO p1_demand_forecasts (org_id, store_id, variant_id, horizon_days, forecast_units, daily_rate, confidence_bps, method, inputs) VALUES ($1, $2, $3, 30, 30, 1, 10000, 'moving_average', '{}'::jsonb) RETURNING id",
      [orgId, store.id, variant.id],
    );
    await recordPrediction(c, orgId, {
      storeId: store.id, subjectType: "forecast", subjectId: forecast.id,
      rule: "demand_forecast", department: "inventory_manager",
      predicted: { value: 30, unit: "count" },
    });
    return forecast.id;
  });
  // A member with no bi.manage permission fails closed.
  const denied = await runAsOrg(orgId, async (c) => gradeDemandForecastRoute(c, orgId, { form: new URLSearchParams({ forecast_id: forecastId }), memberId: member.id, traceId: randomUUID() }));
  assert.equal(denied.status, 403, "a member without bi.manage is denied");
  const deniedNull = await runAsOrg(orgId, async (c) => gradeDemandForecastRoute(c, orgId, { form: new URLSearchParams({ forecast_id: forecastId }), memberId: null, traceId: randomUUID() }));
  assert.equal(deniedNull.status, 403, "a null memberId fails closed");
  // The owner grades it: no orders sold in the window, so the 30-unit
  // forecast resolves against a realised 0.
  const graded = await runAsOrg(orgId, async (c) => gradeDemandForecastRoute(c, orgId, { form: new URLSearchParams({ forecast_id: forecastId }), memberId: owner.id, traceId: randomUUID() }));
  assert.equal(graded.status, 303, "a successful grade redirects to the report");
  assert.equal(graded.redirect, "/admin/bi/evaluations");
  const resolved = await runAsOrg(orgId, async (c) => {
    const { rows: [row] } = await c.query("SELECT status, actual_value, accuracy FROM ai_predictions WHERE rule = 'demand_forecast'");
    return row;
  });
  assert.equal(resolved.status, "resolved");
  assert.deepEqual(resolved.actual_value, { value: 0, unit: "count" });
  assert.equal(resolved.accuracy.hit, false);
  const audit = await runAsOrg(orgId, async (c) => {
    const { rows } = await c.query("SELECT action, details FROM audit_events WHERE entity_type = 'p1_demand_forecasts' AND entity_id = $1", [forecastId]);
    return rows;
  });
  assert.equal(audit.length, 1, "the grade is audited");
  assert.equal(audit[0].action, "bi65_demand_forecast_graded");
  assert.equal(audit[0].details.realisedUnits, 0);
  // A second grade is refused, and the refusal is shown on the page.
  const again = await runAsOrg(orgId, async (c) => gradeDemandForecastRoute(c, orgId, { form: new URLSearchParams({ forecast_id: forecastId }), memberId: owner.id, traceId: randomUUID() }));
  assert.equal(again.status, 200, "a refused grade re-renders the report instead of redirecting");
  assert.match(again.html, /Not graded: no open demand_forecast prediction exists for this forecast/);
  // A missing forecast ID is a plain error on the page, not a crash.
  const missing = await runAsOrg(orgId, async (c) => gradeDemandForecastRoute(c, orgId, { form: new URLSearchParams({}), memberId: owner.id, traceId: randomUUID() }));
  assert.equal(missing.status, 200);
  assert.match(missing.html, /a demand forecast ID is required/);
});

test("bi65 pages: grade-churn refuses before the horizon ends; grade-creative requires a period; grade-clv reports a missing prediction", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const { store, owner, member, customer } = await seed(orgId, "bi65-pages-grades");
  const signalId = await runAsOrg(orgId, async (c) => {
    const { rows: [signal] } = await c.query(
      "INSERT INTO p1_churn_signals (org_id, store_id, customer_id, signal, detail) VALUES ($1, $2, $3, 'inactive_90d', '{}'::jsonb) RETURNING id",
      [orgId, store.id, customer.id],
    );
    await recordPrediction(c, orgId, {
      storeId: store.id, subjectType: "forecast", subjectId: signal.id,
      rule: "churn_signal", department: "retention_manager",
      predicted: { outcome: "no_order_next_30d" },
    });
    return signal.id;
  });
  const churnDenied = await runAsOrg(orgId, async (c) => gradeChurnSignalRoute(c, orgId, { form: new URLSearchParams({ signal_id: signalId }), memberId: member.id, traceId: randomUUID() }));
  assert.equal(churnDenied.status, 403, "grade-churn also enforces bi.manage");
  const churn = await runAsOrg(orgId, async (c) => gradeChurnSignalRoute(c, orgId, { form: new URLSearchParams({ signal_id: signalId }), memberId: owner.id, traceId: randomUUID() }));
  assert.equal(churn.status, 200, "grading before the horizon ends re-renders the report");
  assert.match(churn.html, /Not graded: the 30-day horizon has not ended yet/);
  const noPeriod = await runAsOrg(orgId, async (c) => gradeCreativeWinnerRoute(c, orgId, { form: new URLSearchParams({ creative_id: randomUUID() }), memberId: owner.id, traceId: randomUUID() }));
  assert.equal(noPeriod.status, 200);
  assert.match(noPeriod.html, /a measurement period \(period_start \/ period_end\) is required/);
  const noPrediction = await runAsOrg(orgId, async (c) => gradeClvCohortRoute(c, orgId, { form: new URLSearchParams({ cohort_id: randomUUID() }), memberId: owner.id, traceId: randomUUID() }));
  assert.equal(noPrediction.status, 200);
  assert.match(noPrediction.html, /no such p1_clv_cohorts row/, "an unknown cohort ID surfaces the engine error on the page");
});
