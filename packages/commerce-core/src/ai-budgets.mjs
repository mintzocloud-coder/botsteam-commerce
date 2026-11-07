// @botsteam-commerce/commerce-core — Phase 4 v2.2:
// Authority & Budget Control (depth).
//
// Two checks the v1 engine did not have:
//   1. Budget burn — the policy's daily ad budget against what
//      was actually spent, over a window, with the burn as a
//      percentage. Every check is recorded (ai_budget_checks is
//      append-only): the check is a fact, not a claim.
//   2. Margin-floor enforcement at PLAN CREATION — a set_price
//      step whose new price is below cost x (1 + margin floor)
//      is refused before the plan exists, not when the step runs.
//      The floor comes from the active policy; the cost comes from
//      the variant's primary offer. A variant with no primary
//      offer has no known cost, so the floor cannot be checked —
//      the plan is refused with that reason, not guessed through.
//
// checkMoneyStep (ai-manager.mjs) already enforces the daily ad
// budget cap at execution time for launch_ad steps; this module
// is the creation-time and reporting side of the same authority.

import { getActivePolicy, walkMachine } from "./ai-manager.mjs";
import { getCampaignReport } from "./reports.mjs";

function budgetError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

export async function checkBudgetBurn(client, orgId, { from, to, currency = "USD" } = {}) {
  const policy = await getActivePolicy(client, orgId);
  if (!policy) {
    return { policy: null, note: "no active authority policy — set one before the burn can be checked", exceeded: null };
  }
  const campaigns = await getCampaignReport(client, orgId, { from, to });
  const spentMinor = campaigns.campaigns.reduce((sum, c) => sum + c.spendMinor, 0);
  const windowDays = Math.max(1, Math.ceil((new Date(to) - new Date(from)) / 86400e3));
  const dailyBudgetMinor = policy.dailyAdBudgetMinor;
  const dailySpentMinor = Math.round(spentMinor / windowDays);
  const burnPct = dailyBudgetMinor === 0 ? (spentMinor > 0 ? 100 : 0) : Math.round((dailySpentMinor / dailyBudgetMinor) * 100);
  const exceeded = dailySpentMinor > dailyBudgetMinor;
  const { rows: [check] } = await client.query(
    `INSERT INTO ai_budget_checks (org_id, period_start, period_end, currency, daily_budget_minor, spent_minor, exceeded)
     VALUES ($1, $2, $3, $4, $5, $6, $7)
     RETURNING id, period_start, period_end, currency, daily_budget_minor, spent_minor, exceeded, created_at`,
    [orgId, from, to, currency, dailyBudgetMinor, spentMinor, exceeded],
  );
  return {
    policy: { authorityMode: policy.authorityMode, dailyAdBudgetMinor: dailyBudgetMinor, marginFloorBps: policy.marginFloorBps },
    windowDays, spentMinor, dailySpentMinor, burnPct, exceeded, checkId: check.id,
  };
}

// The margin floor for one variant at one price. Returns passes:
// true/false, or null when the cost is unknown (no primary offer)
// — with the reason, never a guessed floor.
export async function checkMarginFloor(client, orgId, { variantId, priceMinor }) {
  const policy = await getActivePolicy(client, orgId);
  if (!policy) throw budgetError("no_policy", "set an authority policy before the margin floor can be checked");
  const { rows: [offer] } = await client.query(
    "SELECT id, cost_minor, currency FROM supplier_offers WHERE variant_id = $1 AND is_primary = true LIMIT 1",
    [variantId],
  );
  if (!offer) {
    return { variantId, priceMinor, costMinor: null, floorPriceMinor: null, marginFloorBps: policy.marginFloorBps, passes: null, reason: "no primary supplier offer for this variant — the cost is unknown, so the floor cannot be checked" };
  }
  // The floor is the higher of the policy floor and the variant's
  // own minimum price (set by the Prices sheet's
  // minimum_allowed_price). The binding floor is named, never
  // silently chosen.
  const policyFloor = Math.ceil((offer.cost_minor * (10000 + policy.marginFloorBps)) / 10000);
  const { rows: [variant] } = await client.query("SELECT min_price_minor FROM product_variants WHERE id = $1", [variantId]);
  const variantMinimum = variant?.min_price_minor ?? null;
  const floorPriceMinor = Math.max(policyFloor, variantMinimum ?? 0);
  return {
    variantId, priceMinor, costMinor: offer.cost_minor, currency: offer.currency,
    floorPriceMinor, marginFloorBps: policy.marginFloorBps,
    variantMinimum,
    floorSource: variantMinimum !== null && variantMinimum > policyFloor ? "variant_minimum" : "policy",
    passes: priceMinor >= floorPriceMinor,
  };
}

// Enforced by createActionPlan (ai-manager.mjs): a set_price step
// below the margin floor refuses the whole plan at creation.
export async function enforceMarginFloorForPlan(client, orgId, steps) {
  for (const [i, step] of steps.entries()) {
    if (step.kind !== "set_price") continue;
    const p = step.payload ?? {};
    if (typeof p.newPriceMinor !== "number" || typeof p.variantId !== "string") {
      throw budgetError("invalid_set_price_step", `step ${i}: set_price needs a variantId and a newPriceMinor`);
    }
    const check = await checkMarginFloor(client, orgId, { variantId: p.variantId, priceMinor: p.newPriceMinor });
    if (check.passes === null) {
      throw budgetError("margin_floor_unknown", `step ${i}: ${check.reason}`);
    }
    if (!check.passes) {
      throw budgetError("margin_floor_violated", `step ${i}: the new price ${p.newPriceMinor} is below the margin floor ${check.floorPriceMinor} (cost ${check.costMinor} + ${check.marginFloorBps} bps)`);
    }
  }
}

export async function listBudgetChecks(client, orgId, { limit = 20 } = {}) {
  const { rows } = await client.query(
    "SELECT id, period_start, period_end, currency, daily_budget_minor, spent_minor, exceeded, created_at FROM ai_budget_checks ORDER BY created_at DESC LIMIT $1",
    [limit],
  );
  return rows;
}
