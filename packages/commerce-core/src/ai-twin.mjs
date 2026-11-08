// @botsteam-commerce/commerce-core — Enterprise P0, module 1:
// Digital Business Twin + Commerce Simulation Lab (shared infra).
//
// The Twin is a point-in-time copy of the business: a snapshot of
// the real facts (products, variants, offers, policy, campaigns)
// taken the moment a simulation runs. A simulation never changes
// the business — it only computes outcomes, deterministically, from
// the snapshot + the scenario inputs.
//
// Every calculator is pure and shared: the Twin and the Simulation
// Lab are the same infrastructure. An unknown input produces an
// unknown output, never a guessed one — a simulation with no
// expected units says "unknown", it does not invent a forecast.
// Money is always integer minor units.

import { walkMachine } from "./ai-manager.mjs";
import { recordTwinPrediction } from "./ai-evaluation.mjs";

export const SIMULATION_KINDS = [
  "launch",
  "price_change",
  "budget_change",
  "new_store",
  "what_if",
];

export const SIMULATION_STATUSES = [
  "draft",
  "running",
  "done",
  "failed",
  "cancelled",
];

function twinError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

function isKnownInt(v) {
  return typeof v === "number" && Number.isInteger(v);
}

// --- Deterministic calculators (pure; shared by Twin + Sim Lab) ---

// Contribution of one unit: price minus landed cost minus PSP fees.
// Any unknown input -> null, never zero.
export function contributionPerUnit({ priceMinor, landedCostMinor, pspFeeMinor = 0 }) {
  if (!isKnownInt(priceMinor) || !isKnownInt(landedCostMinor) || !isKnownInt(pspFeeMinor)) return null;
  return priceMinor - landedCostMinor - pspFeeMinor;
}

// The most ad spend one unit can carry before it loses money:
// exactly its contribution. Same formula as getBreakEvenAdCost.
export function breakEvenAdCostPerUnit(contributionMinor) {
  if (!isKnownInt(contributionMinor)) return null;
  return contributionMinor;
}

// Funnel projection: each step multiplies the previous by a rate.
// An unknown rate -> that step and everything after it is unknown.
export function projectFunnel({ visits, visitToCartRateBps, cartToCheckoutRateBps, checkoutToPaidRateBps }) {
  if (!isKnownInt(visits)) return { visits: null, cart: null, checkout: null, paid: null, unknown: ["visits"] };
  const unknown = [];
  let cart = null;
  let checkout = null;
  let paid = null;
  if (!isKnownInt(visitToCartRateBps)) unknown.push("visitToCartRateBps");
  else cart = Math.floor((visits * visitToCartRateBps) / 10000);
  if (cart === null) unknown.push("cartToCheckoutRateBps", "checkoutToPaidRateBps");
  else {
    if (!isKnownInt(cartToCheckoutRateBps)) unknown.push("cartToCheckoutRateBps");
    else checkout = Math.floor((cart * cartToCheckoutRateBps) / 10000);
    if (checkout === null) unknown.push("checkoutToPaidRateBps");
    else if (!isKnownInt(checkoutToPaidRateBps)) unknown.push("checkoutToPaidRateBps");
    else paid = Math.floor((checkout * checkoutToPaidRateBps) / 10000);
  }
  return { visits, cart, checkout, paid, unknown };
}

// Cash impact of a scenario: units sold times contribution, minus
// ad spend and fixed costs. Any unknown input -> null.
export function projectCashImpact({ units, contributionPerUnitMinor, adSpendMinor = 0, fixedCostsMinor = 0 }) {
  if (!isKnownInt(units) || !isKnownInt(contributionPerUnitMinor) || !isKnownInt(adSpendMinor) || !isKnownInt(fixedCostsMinor)) return null;
  return units * contributionPerUnitMinor - adSpendMinor - fixedCostsMinor;
}

// Runway in days from cash and daily burn. Same rule as the Cash
// Flow Manager: no burn or no cash -> null, never infinity.
export function projectRunway({ cashMinor, dailyBurnMinor }) {
  if (!isKnownInt(cashMinor) || !isKnownInt(dailyBurnMinor)) return null;
  if (dailyBurnMinor <= 0 || cashMinor <= 0) return null;
  return Math.floor(cashMinor / dailyBurnMinor);
}

// --- Twin snapshot: point-in-time facts, from real rows only ---

export async function createTwinSnapshot(client, orgId, { storeId = null } = {}) {
  const storeFilter = storeId ? "AND s.id = $2" : "";
  const params = storeId ? [orgId, storeId] : [orgId];
  const { rows: [products] } = await client.query(
    `SELECT COUNT(*)::int AS total,
            COUNT(*) FILTER (WHERE p.status = 'active')::int AS active
     FROM products p JOIN stores s ON s.id = p.store_id
     WHERE s.org_id = $1 ${storeFilter}`,
    params,
  );
  const { rows: [variants] } = await client.query(
    `SELECT COUNT(*)::int AS total,
            COUNT(*) FILTER (WHERE v.status = 'active')::int AS active,
            COUNT(*) FILTER (WHERE v.price_minor IS NULL)::int AS unpriced
     FROM product_variants v JOIN products p ON p.id = v.product_id
     JOIN stores s ON s.id = p.store_id
     WHERE s.org_id = $1 ${storeFilter}`,
    params,
  );
  const { rows: [offers] } = await client.query(
    `SELECT COUNT(*)::int AS "primaryOffers",
            COUNT(*) FILTER (WHERE o.cost_minor IS NULL)::int AS "unknownCost"
     FROM supplier_offers o JOIN product_variants v ON v.id = o.variant_id
     JOIN products p ON p.id = v.product_id
     JOIN stores s ON s.id = p.store_id
     WHERE s.org_id = $1 AND o.is_primary = true ${storeFilter}`,
    params,
  );
  const { rows: [campaigns] } = await client.query(
    `SELECT COUNT(*) FILTER (WHERE status = 'active')::int AS active,
            COALESCE(SUM(daily_budget_minor) FILTER (WHERE status = 'active'), 0)::int AS "dailyBudgetMinor"
     FROM ad_campaigns WHERE org_id = $1`,
    [orgId],
  );
  const { rows: [policy] } = await client.query(
    `SELECT authority_mode, margin_floor_bps, daily_ad_budget_minor
     FROM ai_policies WHERE org_id = $1 AND is_active = true ORDER BY created_at DESC LIMIT 1`,
    [orgId],
  );
  return {
    generatedAt: new Date().toISOString(),
    storeId,
    products: { total: products.total, active: products.active },
    variants: { total: variants.total, active: variants.active, unpriced: variants.unpriced },
    offers: { primaryOffers: offers.primaryOffers, unknownCost: offers.unknownCost },
    campaigns: { active: campaigns.active, dailyBudgetMinor: campaigns.dailyBudgetMinor },
    policy: policy
      ? { authorityMode: policy.authority_mode, marginFloorBps: policy.margin_floor_bps, dailyAdBudgetMinor: policy.daily_ad_budget_minor }
      : null,
  };
}

// --- Simulations ---

function checkInputs(inputs, required) {
  const unknown = [];
  for (const key of required) {
    if (!isKnownInt(inputs[key])) unknown.push(key);
  }
  return unknown;
}

function computeOutputs(kind, inputs) {
  if (kind === "launch") {
    // An unknown PSP fee is treated as 0 in the arithmetic but named
    // in `unknown` — the contribution excludes PSP fees then, and the
    // output says so. It is never silently a real zero.
    const contribution = contributionPerUnit({ priceMinor: inputs.priceMinor, landedCostMinor: inputs.landedCostMinor, pspFeeMinor: inputs.pspFeeMinor ?? 0 });
    const unknown = checkInputs(inputs, ["priceMinor", "landedCostMinor"]);
    if (!isKnownInt(inputs.pspFeeMinor)) unknown.push("pspFeeMinor");
    if (!isKnownInt(inputs.expectedUnits)) unknown.push("expectedUnits");
    if (!isKnownInt(inputs.adSpendMinor)) unknown.push("adSpendMinor");
    const expectedContribution = contribution === null || !isKnownInt(inputs.expectedUnits) || !isKnownInt(inputs.adSpendMinor)
      ? null
      : projectCashImpact({ units: inputs.expectedUnits, contributionPerUnitMinor: contribution, adSpendMinor: inputs.adSpendMinor, fixedCostsMinor: 0 });
    const verdict = expectedContribution === null ? "unknown" : expectedContribution >= 0 ? "positive" : "negative";
    return { contributionPerUnitMinor: contribution, breakEvenAdCostPerUnitMinor: breakEvenAdCostPerUnit(contribution), expectedContributionMinor: expectedContribution, verdict, unknown };
  }
  if (kind === "price_change") {
    const oldContribution = contributionPerUnit({ priceMinor: inputs.oldPriceMinor, landedCostMinor: inputs.landedCostMinor, pspFeeMinor: inputs.pspFeeMinor ?? 0 });
    const newContribution = contributionPerUnit({ priceMinor: inputs.newPriceMinor, landedCostMinor: inputs.landedCostMinor, pspFeeMinor: inputs.pspFeeMinor ?? 0 });
    const unknown = checkInputs(inputs, ["oldPriceMinor", "newPriceMinor", "landedCostMinor"]);
    if (!isKnownInt(inputs.pspFeeMinor)) unknown.push("pspFeeMinor");
    if (!isKnownInt(inputs.expectedUnits)) unknown.push("expectedUnits");
    const deltaPerUnit = oldContribution === null || newContribution === null ? null : newContribution - oldContribution;
    const deltaTotal = deltaPerUnit === null || !isKnownInt(inputs.expectedUnits) ? null : deltaPerUnit * inputs.expectedUnits;
    const verdict = deltaTotal === null ? "unknown" : deltaTotal >= 0 ? "positive" : "negative";
    return { oldContributionPerUnitMinor: oldContribution, newContributionPerUnitMinor: newContribution, deltaPerUnitMinor: deltaPerUnit, deltaTotalMinor: deltaTotal, verdict, unknown };
  }
  if (kind === "budget_change") {
    const unknown = checkInputs(inputs, ["dailyBudgetMinor", "days"]);
    if (!isKnownInt(inputs.expectedOrdersPerDay)) unknown.push("expectedOrdersPerDay");
    if (!isKnownInt(inputs.contributionPerUnitMinor)) unknown.push("contributionPerUnitMinor");
    const totalSpend = isKnownInt(inputs.dailyBudgetMinor) && isKnownInt(inputs.days) ? inputs.dailyBudgetMinor * inputs.days : null;
    const expectedContribution = totalSpend === null || !isKnownInt(inputs.expectedOrdersPerDay) || !isKnownInt(inputs.contributionPerUnitMinor) || !isKnownInt(inputs.days)
      ? null
      : inputs.expectedOrdersPerDay * inputs.days * inputs.contributionPerUnitMinor - totalSpend;
    const verdict = expectedContribution === null ? "unknown" : expectedContribution >= 0 ? "positive" : "negative";
    return { totalSpendMinor: totalSpend, expectedContributionMinor: expectedContribution, verdict, unknown };
  }
  if (kind === "new_store") {
    const unknown = checkInputs(inputs, ["expectedMonthlyOrders", "avgContributionPerUnitMinor", "monthlyFixedMinor"]);
    const monthlyContribution = unknown.length > 0
      ? null
      : inputs.expectedMonthlyOrders * inputs.avgContributionPerUnitMinor - inputs.monthlyFixedMinor;
    const verdict = monthlyContribution === null ? "unknown" : monthlyContribution >= 0 ? "positive" : "negative";
    return { monthlyContributionMinor: monthlyContribution, verdict, unknown };
  }
  // what_if: funnel + cash impact from whatever the caller supplies.
  const funnel = projectFunnel({
    visits: inputs.visits ?? null,
    visitToCartRateBps: inputs.visitToCartRateBps ?? null,
    cartToCheckoutRateBps: inputs.cartToCheckoutRateBps ?? null,
    checkoutToPaidRateBps: inputs.checkoutToPaidRateBps ?? null,
  });
  const cashImpact = funnel.paid === null
    ? null
    : projectCashImpact({ units: funnel.paid, contributionPerUnitMinor: inputs.contributionPerUnitMinor ?? null, adSpendMinor: inputs.adSpendMinor ?? 0, fixedCostsMinor: inputs.fixedCostsMinor ?? 0 });
  const unknown = [...funnel.unknown];
  if (!isKnownInt(inputs.contributionPerUnitMinor)) unknown.push("contributionPerUnitMinor");
  const verdict = cashImpact === null ? "unknown" : cashImpact >= 0 ? "positive" : "negative";
  return { funnel, cashImpactMinor: cashImpact, verdict, unknown };
}

export async function runSimulation(client, orgId, { kind, name, storeId = null, inputs = {} }) {
  if (!SIMULATION_KINDS.includes(kind)) throw twinError("invalid_simulation_kind", `kind must be one of ${SIMULATION_KINDS.join(", ")}`);
  if (typeof name !== "string" || name.trim().length < 1 || name.trim().length > 200) {
    throw twinError("invalid_simulation_name", "a simulation needs a name of 1-200 characters");
  }
  if (typeof inputs !== "object" || inputs === null || Array.isArray(inputs)) {
    throw twinError("invalid_simulation_inputs", "inputs must be an object");
  }
  const snapshot = await createTwinSnapshot(client, orgId, { storeId });
  const { rows: [sim] } = await client.query(
    `INSERT INTO ai_simulations (org_id, store_id, kind, name, inputs, snapshot, status)
     VALUES ($1, $2, $3, $4, $5::jsonb, $6::jsonb, 'draft') RETURNING id, status`,
    [orgId, storeId, kind, name.trim(), JSON.stringify(inputs), JSON.stringify(snapshot)],
  );
  await walkMachine(client, "ai_simulations", "ai_simulations", sim.id, "running");
  try {
    const outputs = computeOutputs(kind, inputs);
    const { rows: [done] } = await client.query(
      `UPDATE ai_simulations SET outputs = $1::jsonb, updated_at = now() WHERE id = $2 RETURNING id, org_id, store_id, kind, name, inputs, snapshot, outputs, status, created_at, updated_at`,
      [JSON.stringify(outputs), sim.id],
    );
    await walkMachine(client, "ai_simulations", "ai_simulations", sim.id, "done");
    // Wave 0065 (BI Wave 2): every simulation run auto-records its
    // prediction here, in runSimulation's path — the Twin, the
    // Simulation Lab and the launch flow all run through this one
    // function, so no caller can forget it. recordTwinPrediction is
    // idempotent per simulation + rule, so the admin simulation
    // route's explicit call afterwards records nothing twice; a
    // simulation with no known expected contribution records
    // nothing — an unknown forecast is not a prediction. The
    // simulation math above is untouched.
    await recordTwinPrediction(client, orgId, done);
    return { ...done, status: "done" };
  } catch (err) {
    await walkMachine(client, "ai_simulations", "ai_simulations", sim.id, "failed");
    throw err;
  }
}

export async function getSimulation(client, orgId, id) {
  const { rows: [row] } = await client.query(
    "SELECT id, org_id, store_id, kind, name, inputs, snapshot, outputs, status, created_at, updated_at FROM ai_simulations WHERE id = $1",
    [id],
  );
  if (!row || row.org_id !== orgId) throw twinError("simulation_not_found", "no such simulation");
  return row;
}

export async function listSimulations(client, orgId, { limit = 20 } = {}) {
  const { rows } = await client.query(
    "SELECT id, org_id, store_id, kind, name, status, created_at FROM ai_simulations ORDER BY created_at DESC LIMIT $1",
    [Math.max(1, Math.min(100, limit))],
  );
  return rows;
}

export async function transitionSimulation(client, orgId, id, to) {
  const sim = await getSimulation(client, orgId, id);
  void sim;
  return walkMachine(client, "ai_simulations", "ai_simulations", id, to);
}
