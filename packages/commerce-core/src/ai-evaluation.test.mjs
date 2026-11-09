import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { setupTestDb, teardownTestDb, asOrg, hasDb, skipReason } from "./db-setup.mjs";
import {
  computeAccuracy,
  normalizePredictionValue,
  recordPrediction,
  getPrediction,
  listPredictions,
  recordActual,
  expirePredictions,
  getAccuracy,
  evaluateRuleWeights,
  listRuleWeights,
  recordTwinPrediction,
  recordOpportunityPrediction,
  MIN_SAMPLES_FOR_WEIGHT,
} from "./ai-evaluation.mjs";
import { runSimulation } from "./ai-twin.mjs";
import { createOpportunity } from "./ai-manager.mjs";
import { getAiDashboard } from "./ai-dashboard.mjs";

// Real-Postgres tests for Enterprise P0 module 2: AI Self-Evaluation
// Engine. Predictions -> actuals -> accuracy per rule/department/
// window -> low-accuracy rules down-weighted + flagged. No accuracy
// claim without a recorded actual: an unresolved prediction has no
// accuracy, never zero, never a guess.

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

async function seedOrg(orgId, slug) {
  return runAsOrg(orgId, async (c) => {
    await c.query("INSERT INTO organizations (id, slug, name) VALUES ($1, $2, $3)", [orgId, slug, `${slug} Org`]);
    const { rows: [brand] } = await c.query("INSERT INTO brands (org_id, slug, name) VALUES ($1, $2, $3) RETURNING id", [orgId, `${slug}-brand`, `${slug} Brand`]);
    const { rows: [store] } = await c.query(
      "INSERT INTO stores (org_id, brand_id, slug, name, default_currency, default_country) VALUES ($1, $2, $3, $4, 'USD', 'US') RETURNING id",
      [orgId, brand.id, `${slug}-store`, `${slug} Store`],
    );
    return { store };
  });
}

async function record(orgId, { rule = "twin_launch", department = "product_launch", predicted = { value: 90000, unit: "minor" }, subjectType = "simulation", subjectId = null } = {}) {
  return runAsOrg(orgId, async (c) => recordPrediction(c, orgId, { subjectType, subjectId, rule, department, predicted }));
}

async function resolve(orgId, predictionId, actual) {
  return runAsOrg(orgId, async (c) => recordActual(c, orgId, predictionId, { actual }));
}

test("evaluation: accuracy math — numeric, directional, outcome, tolerance, unmeasurable", async () => {
  assert.deepEqual(computeAccuracy({ value: 1000 }, { value: 1050 }), { hit: true, absError: 50, relError: 0.05, note: null });
  assert.deepEqual(computeAccuracy({ value: 1000 }, { value: 1200 }), { hit: false, absError: 200, relError: 0.2, note: null });
  assert.deepEqual(computeAccuracy({ value: 1000, tolerance: 0.25 }, { value: 1200 }), { hit: true, absError: 200, relError: 0.2, note: null });
  assert.deepEqual(computeAccuracy({ value: 0 }, { value: 0 }), { hit: true, absError: 0, relError: 0, note: null });
  assert.deepEqual(computeAccuracy({ value: 0 }, { value: 5 }), { hit: false, absError: 5, relError: null, note: "forecast was zero, so no relative error exists" });
  assert.deepEqual(computeAccuracy({ direction: "up" }, { direction: "up" }), { hit: true, absError: null, relError: null, note: null });
  assert.deepEqual(computeAccuracy({ direction: "up" }, { direction: "down" }), { hit: false, absError: null, relError: null, note: null });
  assert.deepEqual(computeAccuracy({ outcome: "A wins" }, { outcome: "A wins" }), { hit: true, absError: null, relError: null, note: null });
  assert.deepEqual(computeAccuracy({ outcome: "A wins" }, { outcome: "B wins" }), { hit: false, absError: null, relError: null, note: null });
  assert.throws(() => computeAccuracy({ value: 1000 }, { direction: "up" }), (err) => err.code === "prediction_unmeasurable");
  assert.throws(() => normalizePredictionValue({}), (err) => err.code === "invalid_prediction_value");
  assert.throws(() => normalizePredictionValue({ confidence: 150, value: 1 }), (err) => err.code === "invalid_prediction_value");
  assert.deepEqual(normalizePredictionValue({ value: 5, confidence: 80, extra: "dropped" }), { value: 5, confidence: 80 });
});

test("evaluation: migration 0045 creates ai_predictions + ai_rule_weights with RLS forced + 10 new machine rows (state total 841)", { skip: !hasDb && skipReason }, async () => {
  const { rows } = await ctx.app.query(
    "SELECT table_name, string_agg(column_name, ',' ORDER BY ordinal_position) AS cols FROM information_schema.columns WHERE table_schema = 'public' AND table_name = ANY($1) GROUP BY table_name",
    [["ai_predictions", "ai_rule_weights"]],
  );
  assert.equal(rows.length, 2, "both tables must exist");
  const byTable = Object.fromEntries(rows.map((r) => [r.table_name, r.cols]));
  assert.equal(byTable.ai_predictions, "id,org_id,store_id,subject_type,subject_id,rule,department,predicted_value,actual_value,status,horizon_at,resolved_at,accuracy,note,created_at,updated_at");
  assert.equal(byTable.ai_rule_weights, "id,org_id,rule,department,weight,status,last_n,last_hit_rate,evaluated_at,created_at,updated_at");
  for (const table of ["ai_predictions", "ai_rule_weights"]) {
    const { rows: rls } = await ctx.app.query("SELECT relrowsecurity, relforcerowsecurity FROM pg_class WHERE relname = $1", [table]);
    assert.equal(rls[0].relrowsecurity, true, `${table} RLS enabled`);
    assert.equal(rls[0].relforcerowsecurity, true, `${table} RLS forced`);
    const { rows: policies } = await ctx.app.query("SELECT policyname FROM pg_policies WHERE tablename = $1", [table]);
    assert.deepEqual(policies.map((r) => r.policyname), ["org_isolation"], `${table} policy`);
  }
  const { rows: predMachine } = await ctx.owner.query(
    "SELECT from_status, to_status FROM state_transitions WHERE entity = 'ai_predictions' ORDER BY from_status NULLS FIRST, to_status",
  );
  assert.deepEqual(predMachine.map((r) => [r.from_status, r.to_status]), [[null, "open"], ["open", "expired"], ["open", "resolved"]]);
  const { rows: weightMachine } = await ctx.owner.query(
    "SELECT from_status, to_status FROM state_transitions WHERE entity = 'ai_rule_weights' ORDER BY from_status NULLS FIRST, to_status",
  );
  assert.deepEqual(weightMachine.map((r) => [r.from_status, r.to_status]), [
    [null, "trusted"], ["flagged", "trusted"], ["flagged", "watch"],
    ["trusted", "flagged"], ["trusted", "watch"], ["watch", "flagged"], ["watch", "trusted"],
  ]);
  const { rows: total } = await ctx.owner.query("SELECT COUNT(*)::int AS n FROM state_transitions");
  assert.equal(total[0].n, 841, "243 + 10 (0045 self-evaluation: 3 ai_predictions + 7 ai_rule_weights) + 18 (0046 qa: 13 ai_incidents + 5 ai_recoveries) + 5 (0047 truth: 5 ai_reconciliation_runs) = 353 + 8 (0049 multi-store part 2: 4 store_psp_configs + 4 store_policies) + 4 (0050 multi-store part 3: 4 store_marketing_budgets) + 29 (0051 B2B core: 5 companies + 4 price lists + 7 RFQs + 6 quotations + 7 POs) + 18 (0052 D2C extensions: 4 recommendations + 6 bundles + 5 subscriptions + 3 price rules) + 29 (0053 multi-vendor: 5 vendors + 5 vendor offers + 2 vendor commissions + 5 resellers + 5 affiliates + 2 affiliate orders + 5 gift orders) + 3 (0054 strategy engine: 3 strategy_evaluations) + 5 (0055 ux delight: 5 ux_product_videos) + 30 (0056 p1 growth: 30 machine rows across 7 p1 entities) + 28 (0057 p2 growth: 6 brand_checks + 6 supplier_quality + 5 profit_allocations + 4 lab_scenarios + 7 tenants) + 22 (0058 agentic commerce: 7 agent_sessions + 6 checkout_sessions + 4 delegated_tokens + 5 order_webhooks) + 22 (0059 ads hub: 6 provider_configs + 5 feeds + 3 tracking + 4 optimizations + 4 alerts) + 10 (0060 notifications: 4 notifications + 6 notification_providers) + 4 (0061 bi_profit_leaks) + 18 (0062 cx reliability: 8 supplier_disputes + 5 fraud_reviews + 5 dunning_attempts) + 17 (0063 cx experience: 5 loyalty_programs + 4 gift_cards + 5 size_exchanges + 3 creator_content) + 47 (0064 advanced modules: 3 pim_attribute_sets + 4 pim_enrichments + 3 pim_bulk_edits + 5 merch_rules + 7 saas_subscriptions + 7 saas_invoices + 5 saas_kyc_cases + 2 api_keys + 5 merchant_signups + 3 partner_sessions + 3 app_listings) + 40 (0065 bi wave 2: 4 bi_kpi_breaches + 7 bi_lifecycle_stages + 5 bi_lifecycle_actions + 7 bi_incubator_ideas + 6 bi_price_experiments + 7 bi_portfolio_budgets + 4 bi_return_recommendations) + 44 (0066: 4 slo_breaches + 4 drills + 4 cdn_invalidations + 5 mfa + 3 rate_blocks + 5 dsar + 7 consent + 3 retention_runs + 5 a11y + 4 dlq) + 63 (0067: 4 b2b2c_channels + 5 b2b2c_orders + 6 preorder_reservations + 4 digital_deliveries + 4 curated_boxes + 5 live_events + 6 distributor_accounts + 3 b2b_proforma_invoices + 6 b2b_contracts + 6 b2b_collections + 8 b2b_edi_documents + 6 substitute_proposals) + 17 (0068 voice: 13 voice_sessions + 4 voice_suggestions) + 3 (0069 llm brain: 3 brain_cycles) + 3 (0071 owner_conversations) + 13 (0072 whatsapp) + 35 (0073 supplier fallbacks) + 19 (0074: 1 fulfillments + 5 shipment_carriers + 13 shipment_ndr_cases)  + 16 (0075: 5 telegram_bots + 3 telegram_chats + 5 telegram_monitored_channels + 3 telegram_listings) = 841");
});

test("evaluation: record validates, re-recording the same open prediction returns it, resolving stores accuracy", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  await seedOrg(orgId, "eval-record");
  await assert.rejects(
    () => runAsOrg(orgId, async (c) => recordPrediction(c, orgId, { subjectType: "nope", subjectId: null, rule: "r", department: "ai_ceo", predicted: { value: 1 } })),
    (err) => err.code === "invalid_subject_type",
  );
  await assert.rejects(
    () => runAsOrg(orgId, async (c) => recordPrediction(c, orgId, { subjectType: "forecast", subjectId: null, rule: "r", department: "not_a_department", predicted: { value: 1 } })),
    (err) => err.code === "invalid_department",
  );
  const first = await record(orgId, { subjectId: randomUUID() });
  const again = await runAsOrg(orgId, async (c) => recordPrediction(c, orgId, { subjectType: "simulation", subjectId: first.subject_id, rule: "twin_launch", department: "product_launch", predicted: { value: 90000, unit: "minor" } }));
  assert.equal(again.id, first.id, "re-recording an open prediction returns the same row, never a duplicate");
  const resolved = await resolve(orgId, first.id, { value: 95000 });
  assert.equal(resolved.status, "resolved");
  assert.deepEqual(resolved.accuracy, { hit: true, absError: 5000, relError: 5000 / 90000, note: null });
  assert.ok(resolved.resolved_at);
  await assert.rejects(() => resolve(orgId, first.id, { value: 95000 }), (err) => err.code === "prediction_not_open");
  const second = await record(orgId, { subjectId: randomUUID() });
  await assert.rejects(() => resolve(orgId, second.id, { direction: "up" }), (err) => err.code === "prediction_unmeasurable");
  const stillOpen = await runAsOrg(orgId, async (c) => getPrediction(c, orgId, second.id));
  assert.equal(stillOpen.status, "open", "a refused actual leaves the prediction open");
});

test("evaluation: accuracy aggregates per rule and department, calibration from confidence, unknown when nothing is resolved", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  await seedOrg(orgId, "eval-accuracy");
  const empty = await runAsOrg(orgId, async (c) => getAccuracy(c, orgId, {}));
  assert.deepEqual(empty.rules, []);
  assert.equal(empty.overall.n, 0);
  assert.equal(empty.overall.hitRate, null, "no resolved predictions -> no hit rate, never zero");
  assert.equal(empty.overall.calibration, null);
  // twin_launch: 4 hits of 5 (80%) with confidence 80 each -> calibration near perfect.
  for (let i = 0; i < 5; i++) {
    const p = await record(orgId, { subjectId: randomUUID(), predicted: { value: 1000, unit: "minor", confidence: 80 } });
    await resolve(orgId, p.id, { value: i === 4 ? 2000 : 1050 });
  }
  // twin_price_change: 1 of 2 (50%).
  for (let i = 0; i < 2; i++) {
    const p = await record(orgId, { rule: "twin_price_change", department: "pricing_manager", subjectId: randomUUID(), predicted: { value: 1000, unit: "minor" } });
    await resolve(orgId, p.id, { value: i === 0 ? 1010 : 2000 });
  }
  const { rules, overall } = await runAsOrg(orgId, async (c) => getAccuracy(c, orgId, {}));
  assert.equal(rules.length, 2);
  const launch = rules.find((r) => r.rule === "twin_launch");
  assert.equal(launch.n, 5);
  assert.equal(launch.hits, 4);
  assert.equal(launch.hitRate, 0.8);
  assert.equal(launch.meanAbsError, 240);
  assert.equal(launch.meanRelError, 0.24);
  const price = rules.find((r) => r.rule === "twin_price_change");
  assert.equal(price.n, 2);
  assert.equal(price.hitRate, 0.5);
  assert.equal(overall.n, 7);
  assert.equal(overall.hits, 5);
  assert.ok(Math.abs(overall.calibration - 0.95) < 0.001, `calibration should be 0.95, got ${overall.calibration}`);
  assert.deepEqual(overall.calibrationBuckets, [{ confidenceBucket: 80, n: 5, hitRate: 0.8 }]);
  const byDept = await runAsOrg(orgId, async (c) => getAccuracy(c, orgId, { department: "pricing_manager" }));
  assert.equal(byDept.rules.length, 1);
  assert.equal(byDept.rules[0].rule, "twin_price_change");
});

test("evaluation: weights move only on enough evidence — trusted up, watch mid, flagged + halved low, floor 0.10", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  await seedOrg(orgId, "eval-weights");
  // Good rule: 5/5 hits -> trusted, weight stays 1.00 (already at the cap).
  for (let i = 0; i < 5; i++) {
    const p = await record(orgId, { rule: "good_rule", department: "ai_ceo", subjectId: randomUUID(), predicted: { value: 100 } });
    await resolve(orgId, p.id, { value: 101 });
  }
  // Mid rule: 3/5 hits (60%) -> watch, weight unchanged.
  for (let i = 0; i < 5; i++) {
    const p = await record(orgId, { rule: "mid_rule", department: "ai_ceo", subjectId: randomUUID(), predicted: { value: 100 } });
    await resolve(orgId, p.id, { value: i < 3 ? 101 : 200 });
  }
  // Bad rule: 1/5 hits (20%) -> flagged, weight halved to 0.50.
  for (let i = 0; i < 5; i++) {
    const p = await record(orgId, { rule: "bad_rule", department: "ai_ceo", subjectId: randomUUID(), predicted: { value: 100 } });
    await resolve(orgId, p.id, { value: i === 0 ? 101 : 200 });
  }
  // Thin rule: 2 resolved (both hits) -> skipped, no weight row at all.
  for (let i = 0; i < 2; i++) {
    const p = await record(orgId, { rule: "thin_rule", department: "ai_ceo", subjectId: randomUUID(), predicted: { value: 100 } });
    await resolve(orgId, p.id, { value: 101 });
  }
  const result = await runAsOrg(orgId, async (c) => evaluateRuleWeights(c, orgId, { windowDays: 30 }));
  assert.equal(result.evaluated.length, 3);
  assert.deepEqual(result.skipped, [{ rule: "thin_rule", department: "ai_ceo", n: 2, reason: "insufficient_evidence" }]);
  const byRule = Object.fromEntries(result.evaluated.map((r) => [r.rule, r]));
  assert.equal(byRule.good_rule.status, "trusted");
  assert.equal(byRule.good_rule.weight, 1);
  assert.equal(byRule.mid_rule.status, "watch");
  assert.equal(byRule.mid_rule.weight, 1);
  assert.equal(byRule.bad_rule.status, "flagged");
  assert.equal(byRule.bad_rule.weight, 0.5);
  const weights = await runAsOrg(orgId, async (c) => listRuleWeights(c, orgId));
  assert.equal(weights.length, 3);
  assert.equal(weights.find((w) => w.rule === "thin_rule"), undefined);
  // Second evaluation: the bad rule stays flagged and halves again (0.50 -> 0.25).
  const second = await runAsOrg(orgId, async (c) => evaluateRuleWeights(c, orgId, { windowDays: 30 }));
  assert.equal(second.evaluated.find((r) => r.rule === "bad_rule").weight, 0.25);
  // Recovery: resolve 5 fresh hits for the bad rule, with the old
  // misses backdated out of a 1-day window -> trusted again.
  await runAsOrg(orgId, async (c) => c.query(
    "UPDATE ai_predictions SET resolved_at = now() - interval '2 days' WHERE rule = 'bad_rule' AND (accuracy->>'hit')::boolean = false",
  ));
  for (let i = 0; i < MIN_SAMPLES_FOR_WEIGHT; i++) {
    const p = await record(orgId, { rule: "bad_rule", department: "ai_ceo", subjectId: randomUUID(), predicted: { value: 100 } });
    await resolve(orgId, p.id, { value: 101 });
  }
  const recovered = await runAsOrg(orgId, async (c) => evaluateRuleWeights(c, orgId, { windowDays: 1 }));
  assert.equal(recovered.evaluated.find((r) => r.rule === "bad_rule").status, "trusted");
});

test("evaluation: predictions past their horizon expire, future ones stay open", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  await seedOrg(orgId, "eval-expire");
  const past = await runAsOrg(orgId, async (c) => recordPrediction(c, orgId, {
    subjectType: "forecast", subjectId: randomUUID(), rule: "old_rule", department: "ai_ceo",
    predicted: { value: 10 }, horizonAt: new Date(Date.now() - 1000).toISOString(),
  }));
  const future = await runAsOrg(orgId, async (c) => recordPrediction(c, orgId, {
    subjectType: "forecast", subjectId: randomUUID(), rule: "new_rule", department: "ai_ceo",
    predicted: { value: 10 }, horizonAt: new Date(Date.now() + 86400e3).toISOString(),
  }));
  const result = await runAsOrg(orgId, async (c) => expirePredictions(c, orgId, {}));
  assert.equal(result.expired, 1);
  assert.deepEqual(result.ids, [past.id]);
  const rows = await runAsOrg(orgId, async (c) => listPredictions(c, orgId, {}));
  assert.equal(rows.find((r) => r.id === past.id).status, "expired");
  assert.equal(rows.find((r) => r.id === future.id).status, "open");
});

test("evaluation: a Twin simulation with a known contribution records a prediction; an unknown one records nothing", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const { store } = await seedOrg(orgId, "eval-twin");
  const known = await runAsOrg(orgId, async (c) => runSimulation(c, orgId, {
    kind: "launch", name: "Twin forecast", storeId: store.id,
    inputs: { priceMinor: 1999, landedCostMinor: 1000, pspFeeMinor: 49, expectedUnits: 100, adSpendMinor: 5000 },
  }));
  assert.equal(known.outputs.expectedContributionMinor, 90000);
  const prediction = await runAsOrg(orgId, async (c) => recordTwinPrediction(c, orgId, known));
  assert.ok(prediction);
  assert.equal(prediction.rule, "twin_launch");
  assert.equal(prediction.department, "product_launch");
  assert.equal(prediction.subject_type, "simulation");
  assert.equal(prediction.subject_id, known.id);
  assert.deepEqual(prediction.predicted_value, { value: 90000, unit: "minor" });
  const resolved = await resolve(orgId, prediction.id, { value: 95000 });
  assert.equal(resolved.accuracy.hit, true);
  const unknown = await runAsOrg(orgId, async (c) => runSimulation(c, orgId, {
    kind: "launch", name: "Twin unknown", storeId: store.id,
    inputs: { priceMinor: 1999, landedCostMinor: 1000, pspFeeMinor: null, expectedUnits: null, adSpendMinor: null },
  }));
  assert.equal(unknown.outputs.expectedContributionMinor, null);
  const none = await runAsOrg(orgId, async (c) => recordTwinPrediction(c, orgId, unknown));
  assert.equal(none, null, "an unknown forecast is not a prediction");
});

test("evaluation: an opportunity forecast resolves and the AI dashboard shows the actual", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  await seedOrg(orgId, "eval-dashboard");
  const opportunity = await runAsOrg(orgId, async (c) => createOpportunity(c, orgId, {
    source: "test:opp", title: "Test opportunity", scores: { expected_value_minor: 5000 },
  }));
  const before = await runAsOrg(orgId, async (c) => getAiDashboard(c, orgId, {}));
  const forecastBefore = before.forecastsVsActual.find((f) => f.opportunityId === opportunity.id);
  assert.equal(forecastBefore.forecastMinor, 5000);
  assert.equal(forecastBefore.actualMinor, null, "no resolved prediction yet -> actual unknown, never zero");
  const prediction = await runAsOrg(orgId, async (c) => recordOpportunityPrediction(c, orgId, opportunity, "R1", { forecastMinor: 5000 }));
  assert.ok(prediction);
  assert.equal(prediction.department, "marketing_manager");
  await resolve(orgId, prediction.id, { value: 5200 });
  const after = await runAsOrg(orgId, async (c) => getAiDashboard(c, orgId, {}));
  const forecastAfter = after.forecastsVsActual.find((f) => f.opportunityId === opportunity.id);
  assert.equal(forecastAfter.actualMinor, 5200);
  assert.equal(forecastAfter.hit, true);
  assert.equal(forecastAfter.relError, 200 / 5000);
});

test("evaluation: RLS isolation — another org sees none of this org's predictions", { skip: !hasDb && skipReason }, async () => {
  const orgA = randomUUID();
  const orgB = randomUUID();
  await seedOrg(orgA, "eval-rls-a");
  await seedOrg(orgB, "eval-rls-b");
  await record(orgA, { subjectId: randomUUID() });
  const seenByB = await runAsOrg(orgB, async (c) => listPredictions(c, orgB, {}));
  assert.equal(seenByB.length, 0);
  const seenByA = await runAsOrg(orgA, async (c) => listPredictions(c, orgA, {}));
  assert.equal(seenByA.length, 1);
});
