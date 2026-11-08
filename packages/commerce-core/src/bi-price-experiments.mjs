// @botsteam-commerce/commerce-core — Wave 0065, BI Wave 2:
// Price Experiments (Blueprint §52).
//
// Price as a first-class metric on top of the Experimentation Lab
// (ai-experiments.mjs) — NOT a second lab. Assignment/outcome
// mechanics, the MIN_SAMPLES_PER_VARIANT = 100 rule, and the
// "too few samples names no winner" conclusion are all reused
// from the Lab; this module adds only what is price-specific:
//
//   * create validates BOTH prices against the variant's margin
//     floor (checkMarginFloor, ai-budgets.mjs) — a price below the
//     floor is refused at creation, exactly like a set_price plan
//     step, and a variant with no known cost refuses with
//     margin_floor_unknown, never a guessed floor.
//   * recordPriceOutcome records revenue + conversion + MARGIN
//     per arm. The margin comes from computeOrderMargin
//     (analytics.mjs) over the order ids the caller attaches to
//     the arm — never revenue alone, and an order whose margin is
//     unknown makes the arm's margin unknown (null + named
//     reasons), never a partial sum passed off as complete.
//   * concludePriceExperiment picks the winner by MARGIN PER
//     VISITOR (the Lab's higher-observed-rate rule, applied to
//     the margin rate), and only when both arms have >= 100
//     visitors AND both margins are known.
//   * CONCLUDE-TIME FLOOR GUARDRAIL: the floor can move after
//     creation (cost rises, policy floor rises, variant minimum
//     rises). If the winning arm's price is below the floor at
//     conclude time, conclude REFUSES with
//     price_experiment_below_floor, floor_checked stays false,
//     and the experiment stays running — a below-floor winner can
//     NEVER be applied.
//   * applyPriceExperimentWinner applies the winner ONLY through
//     the existing price-change approval path: it requires an
//     approved ai_approvals row (action 'apply_price_experiment',
//     via requestApproval/decideApproval), re-checks the floor,
//     then sets the variant price through the AI Manager action
//     plan (createActionPlan set_price + executePlan — which
//     enforces the floor a third time at plan creation). There is
//     no direct UPDATE of product_variants anywhere in this file.
//     In supervised_autonomy mode the plan's own execution
//     approval is a second, per-execution gate: the first execute
//     fails with approval_required and apply throws
//     price_experiment_execution_approval_required carrying that
//     approval's id; once the owner approves it, calling apply
//     again resumes the SAME plan (idempotent re-run) and
//     completes. The applied change is also logged in
//     d2c_price_changes, like every other price change.
//
// Machine (state_transitions, migration 0065):
//   draft -> running -> concluded / cancelled;
//   concluded -> applied / discarded.
// Money is integer minor units throughout.

import { walkMachine, requestApproval, transitionPlan, createActionPlan, executePlan } from "./ai-manager.mjs";
import { checkMarginFloor } from "./ai-budgets.mjs";
import { MIN_SAMPLES_PER_VARIANT } from "./ai-experiments.mjs";
import { computeOrderMargin } from "./analytics.mjs";

export { MIN_SAMPLES_PER_VARIANT };
export const PRICE_EXPERIMENT_STATUSES = ["draft", "running", "concluded", "cancelled", "applied", "discarded"];
export const PRICE_EXPERIMENT_APPROVAL_ACTION = "apply_price_experiment";

function priceError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

function isInt(v) {
  return Number.isInteger(v);
}

async function getRow(client, experimentId) {
  const { rows: [row] } = await client.query("SELECT * FROM bi_price_experiments WHERE id = $1", [experimentId]);
  if (!row) throw priceError("price_experiment_not_found", "no such price experiment");
  return row;
}

async function assertFloor(client, orgId, variantId, priceMinor) {
  const check = await checkMarginFloor(client, orgId, { variantId, priceMinor });
  if (check.passes === null) {
    throw priceError("margin_floor_unknown", `price ${priceMinor}: ${check.reason}`);
  }
  if (!check.passes) {
    throw priceError("margin_floor_violated", `price ${priceMinor} is below the margin floor ${check.floorPriceMinor} (cost ${check.costMinor} + ${check.marginFloorBps} bps)`);
  }
  return check;
}

export async function createPriceExperiment(client, orgId, { storeId, variantId, priceAMinor, priceBMinor, currency = "INR" }) {
  const { rows: [variant] } = await client.query(
    `SELECT v.id, v.price_minor, v.currency, p.store_id FROM product_variants v
       JOIN products p ON p.id = v.product_id WHERE v.id = $1`,
    [variantId],
  );
  if (!variant) throw priceError("price_experiment_variant_not_found", "no such variant");
  if (variant.store_id !== storeId) throw priceError("price_experiment_store_mismatch", "the variant belongs to another store");
  if (typeof currency !== "string" || !/^[A-Z]{3}$/.test(currency)) {
    throw priceError("price_experiment_bad_currency", "currency must be a 3-letter code");
  }
  if (currency !== variant.currency) {
    throw priceError("price_experiment_currency_mismatch", `the experiment currency ${currency} does not match the variant currency ${variant.currency}`);
  }
  if (!isInt(priceAMinor) || priceAMinor <= 0 || !isInt(priceBMinor) || priceBMinor <= 0) {
    throw priceError("price_experiment_bad_price", "both experiment prices must be positive integers in minor units");
  }
  if (priceAMinor === priceBMinor) {
    throw priceError("price_experiment_same_price", "the two experiment prices must differ — identical prices test nothing");
  }
  // Both arms against the margin floor at creation.
  await assertFloor(client, orgId, variantId, priceAMinor);
  await assertFloor(client, orgId, variantId, priceBMinor);
  const { rows: [row] } = await client.query(
    `INSERT INTO bi_price_experiments (org_id, store_id, variant_id, price_a_minor, price_b_minor, currency)
     VALUES ($1, $2, $3, $4, $5, $6) RETURNING *`,
    [orgId, storeId, variantId, priceAMinor, priceBMinor, currency],
  );
  return row;
}

export async function transitionPriceExperiment(client, orgId, experimentId, to) {
  return walkMachine(client, "bi_price_experiments", "bi_price_experiments", experimentId, to);
}

export async function startPriceExperiment(client, orgId, experimentId) {
  await transitionPriceExperiment(client, orgId, experimentId, "running");
  return getRow(client, experimentId);
}

export async function cancelPriceExperiment(client, orgId, experimentId) {
  await transitionPriceExperiment(client, orgId, experimentId, "cancelled");
  return getRow(client, experimentId);
}

export async function discardPriceExperiment(client, orgId, experimentId) {
  await transitionPriceExperiment(client, orgId, experimentId, "discarded");
  return getRow(client, experimentId);
}

export async function getPriceExperiment(client, orgId, experimentId) {
  return getRow(client, experimentId);
}

export async function listPriceExperiments(client, orgId, { storeId = null, status = null, limit = 50 } = {}) {
  const params = [orgId];
  const conditions = ["org_id = $1"];
  if (storeId) {
    params.push(storeId);
    conditions.push(`store_id = $${params.length}`);
  }
  if (status) {
    if (!PRICE_EXPERIMENT_STATUSES.includes(status)) throw priceError("price_experiment_bad_status", `unknown price experiment status: ${status}`);
    params.push(status);
    conditions.push(`status = $${params.length}`);
  }
  params.push(limit);
  const { rows } = await client.query(
    `SELECT * FROM bi_price_experiments WHERE ${conditions.join(" AND ")} ORDER BY created_at DESC LIMIT $${params.length}`,
    params,
  );
  return rows;
}

// Record one outcome batch for one arm. orderIds attach real paid
// orders to the arm; their margins come from computeOrderMargin.
// Visitors/conversions follow the Lab's validation (conversions <=
// visitors); revenue is the arm's observed revenue in minor units.
export async function recordPriceOutcome(client, orgId, experimentId, { variant, visitors, conversions, revenueMinor = 0, orderIds = [] }) {
  if (variant !== "a" && variant !== "b") throw priceError("invalid_experiment_variant", "variant must be 'a' or 'b'");
  if (!isInt(visitors) || visitors < 0 || !isInt(conversions) || conversions < 0 || conversions > visitors) {
    throw priceError("invalid_experiment_outcome", "visitors and conversions must be non-negative integers with conversions <= visitors");
  }
  if (!isInt(revenueMinor) || revenueMinor < 0) {
    throw priceError("invalid_experiment_outcome", "revenue_minor must be a non-negative integer in minor units");
  }
  if (!Array.isArray(orderIds) || orderIds.some((id) => typeof id !== "string")) {
    throw priceError("invalid_experiment_outcome", "order_ids must be an array of order ids");
  }
  const experiment = await getRow(client, experimentId);
  if (experiment.status !== "running") {
    throw priceError("price_experiment_not_running", `outcomes can only be recorded while a price experiment is running (status is ${experiment.status})`);
  }
  // Margin per attached order, via computeOrderMargin. Any unknown
  // margin makes the arm's margin unknown — never a partial sum.
  let marginMinor = 0;
  let marginKnown = true;
  const marginMissingReasons = [];
  const seenOrderIds = [...new Set(orderIds)];
  for (const orderId of seenOrderIds) {
    const margin = await computeOrderMargin(client, orgId, orderId);
    if (margin.realizedMarginMinor === null) {
      marginKnown = false;
      marginMissingReasons.push(...margin.missing.map((m) => `${orderId.slice(0, 8)}: ${m}`));
    } else {
      marginMinor += margin.realizedMarginMinor;
    }
  }
  if (!marginKnown) marginMinor = null;
  const results = experiment.results ?? {};
  const prev = results[variant] ?? { visitors: 0, conversions: 0, revenueMinor: 0, marginMinor: null, marginKnown: true, orderIds: [], marginMissingReasons: [] };
  const next = {
    visitors: prev.visitors + visitors,
    conversions: prev.conversions + conversions,
    revenueMinor: prev.revenueMinor + revenueMinor,
    marginMinor: marginKnown && prev.marginKnown ? (prev.marginMinor ?? 0) + (marginMinor ?? 0) : null,
    marginKnown: marginKnown && prev.marginKnown,
    orderIds: [...new Set([...(prev.orderIds ?? []), ...seenOrderIds])],
    marginMissingReasons: [...new Set([...(prev.marginMissingReasons ?? []), ...marginMissingReasons])],
  };
  // An arm with no attached orders has no margin evidence at all.
  if (next.orderIds.length === 0) {
    next.marginMinor = null;
    next.marginKnown = false;
    next.marginMissingReasons = ["no orders attached to this arm — the margin is unknown, never zero"];
  }
  const merged = { ...results, [variant]: next };
  await client.query("UPDATE bi_price_experiments SET results = $1::jsonb, updated_at = now() WHERE id = $2", [JSON.stringify(merged), experimentId]);
  return { experimentId, variant, ...next };
}

function armRates(arm) {
  const visitors = arm?.visitors ?? 0;
  const conversions = arm?.conversions ?? 0;
  const revenueMinor = arm?.revenueMinor ?? 0;
  const marginMinor = arm?.marginMinor ?? null;
  const marginKnown = arm?.marginKnown === true && marginMinor !== null;
  return {
    visitors,
    conversions,
    revenueMinor,
    marginMinor,
    marginKnown,
    conversionRate: visitors === 0 ? 0 : conversions / visitors,
    revenuePerVisitor: visitors === 0 ? 0 : revenueMinor / visitors,
    marginPerVisitor: !marginKnown || visitors === 0 ? null : marginMinor / visitors,
  };
}

// Conclude: winner by margin per visitor, under the Lab's rule
// (both arms >= MIN_SAMPLES_PER_VARIANT visitors, both margins
// known). The conclude-time floor guardrail runs on the winning
// arm's price BEFORE anything concludes: a below-floor winner
// refuses with price_experiment_below_floor and the experiment
// stays running with floor_checked false.
export async function concludePriceExperiment(client, orgId, experimentId) {
  const experiment = await getRow(client, experimentId);
  if (experiment.status !== "running") {
    throw priceError("price_experiment_not_running", `only a running price experiment can conclude (status is ${experiment.status})`);
  }
  const armA = armRates(experiment.results?.a);
  const armB = armRates(experiment.results?.b);
  const enoughSamples = armA.visitors >= MIN_SAMPLES_PER_VARIANT && armB.visitors >= MIN_SAMPLES_PER_VARIANT;
  let winner = null;
  let winnerReason;
  if (!enoughSamples) {
    winnerReason = "too_few_samples";
  } else if (!armA.marginKnown || !armB.marginKnown) {
    winnerReason = "margin_unknown";
  } else if (armA.marginPerVisitor === armB.marginPerVisitor) {
    winnerReason = "tie";
  } else {
    winner = armB.marginPerVisitor > armA.marginPerVisitor ? "b" : "a";
    winnerReason = "higher_margin_per_visitor";
  }
  const results = {
    ...(experiment.results ?? {}),
    a: armA,
    b: armB,
    metric: "margin_per_visitor",
    enoughSamples,
    winner,
    winnerReason,
    note: !enoughSamples
      ? `Too few samples to call a winner — ${MIN_SAMPLES_PER_VARIANT} visitors per variant are needed, and this test has ${armA.visitors} (A) and ${armB.visitors} (B). The rates above are what was observed, nothing more.`
      : winnerReason === "margin_unknown"
        ? "The margin of at least one arm is unknown (no complete order margin attached) — a winner cannot be named on revenue alone."
        : winnerReason === "tie"
          ? "The two prices earned the same margin per visitor — no winner."
          : `Price ${winner === "b" ? "B" : "A"} earned the higher margin per visitor by ${Math.abs(armB.marginPerVisitor - armA.marginPerVisitor).toFixed(2)} minor units.`,
    concludedAt: new Date().toISOString(),
  };
  if (winner) {
    // Conclude-time floor guardrail on the winning arm's price.
    const winnerPrice = winner === "a" ? experiment.price_a_minor : experiment.price_b_minor;
    const floor = await checkMarginFloor(client, orgId, { variantId: experiment.variant_id, priceMinor: winnerPrice });
    const floorCheck = {
      winner,
      winnerPriceMinor: winnerPrice,
      floorPriceMinor: floor.floorPriceMinor,
      costMinor: floor.costMinor,
      marginFloorBps: floor.marginFloorBps,
      passes: floor.passes,
      reason: floor.passes === null ? floor.reason ?? "the margin floor is unknown" : null,
    };
    results.floorCheck = floorCheck;
    if (floor.passes === null || !floor.passes) {
      // Refuse with NO partial write: the computed results and the
      // floor check ride on the thrown error (a write-then-throw
      // would be rolled back by any caller running in a
      // transaction, and the experiment must stay running with
      // floor_checked false either way).
      results.winner = null;
      results.winnerReason = floor.passes === null ? "floor_unknown" : "below_floor";
      const err = priceError(
        floor.passes === null ? "price_experiment_floor_unknown" : "price_experiment_below_floor",
        floor.passes === null
          ? `the winning price ${winnerPrice} cannot be checked against the margin floor: ${floorCheck.reason}`
          : `the winning price ${winnerPrice} is below the margin floor ${floor.floorPriceMinor} (cost ${floor.costMinor} + ${floor.marginFloorBps} bps) — the experiment stays running and the winner cannot be applied`,
      );
      err.results = results;
      err.floorCheck = floorCheck;
      err.winner = winner;
      throw err;
    }
    results.winner = winner;
    await client.query(
      `UPDATE bi_price_experiments SET results = $1::jsonb, winner = $2, floor_checked = true, concluded_at = now(), updated_at = now() WHERE id = $3`,
      [JSON.stringify(results), winner, experimentId],
    );
    await transitionPriceExperiment(client, orgId, experimentId, "concluded");
  } else {
    results.floorCheck = null;
    await client.query(
      `UPDATE bi_price_experiments SET results = $1::jsonb, winner = NULL, concluded_at = now(), updated_at = now() WHERE id = $2`,
      [JSON.stringify(results), experimentId],
    );
    await transitionPriceExperiment(client, orgId, experimentId, "concluded");
  }
  return getRow(client, experimentId);
}

// The approval gate for applying a winner: one ai_approvals row,
// action 'apply_price_experiment', decided by the owner.
export async function requestApplyApproval(client, orgId, experimentId) {
  const experiment = await getRow(client, experimentId);
  if (experiment.status !== "concluded") {
    throw priceError("price_experiment_not_concluded", `only a concluded price experiment can be applied (status is ${experiment.status})`);
  }
  if (!experiment.winner) {
    throw priceError("price_experiment_no_winner", "this experiment concluded with no winner, so there is nothing to apply");
  }
  const winnerPrice = experiment.winner === "a" ? experiment.price_a_minor : experiment.price_b_minor;
  return requestApproval(client, orgId, {
    action: PRICE_EXPERIMENT_APPROVAL_ACTION,
    risk: "high",
    summary: `Apply price experiment ${experimentId}: set variant ${experiment.variant_id} to the winning price ${winnerPrice} ${experiment.currency} (winner ${experiment.winner}).`,
  });
}

async function findExecutionApproval(client, planId) {
  const { rows: [row] } = await client.query(
    `SELECT id FROM ai_approvals WHERE action = 'set_price' AND status = 'pending' AND summary LIKE $1 ORDER BY created_at DESC LIMIT 1`,
    [`%Plan ${planId} step%`],
  );
  return row ?? null;
}

// Apply the concluded winner. Requires an approved approval row;
// sets the variant price ONLY through the AI Manager action plan
// (set_price step + executePlan) and logs the change in
// d2c_price_changes. Never a direct UPDATE of product_variants.
export async function applyPriceExperimentWinner(client, orgId, experimentId, { approvalId, decidedBy = "owner" } = {}) {
  void decidedBy;
  const experiment = await getRow(client, experimentId);
  if (experiment.status !== "concluded") {
    throw priceError("price_experiment_not_concluded", `only a concluded price experiment can be applied (status is ${experiment.status})`);
  }
  if (!experiment.winner) {
    throw priceError("price_experiment_no_winner", "this experiment concluded with no winner, so there is nothing to apply");
  }
  if (!approvalId) {
    throw priceError("price_experiment_approval_required", "applying a price experiment winner needs an approved approval (action 'apply_price_experiment') — request one first");
  }
  const { rows: [approval] } = await client.query("SELECT id, action, status FROM ai_approvals WHERE id = $1", [approvalId]);
  if (!approval) {
    throw priceError("price_experiment_approval_required", "no such approval — applying a price experiment winner needs an approved approval");
  }
  if (approval.action !== PRICE_EXPERIMENT_APPROVAL_ACTION) {
    throw priceError("price_experiment_approval_mismatch", `this approval is for '${approval.action}', not '${PRICE_EXPERIMENT_APPROVAL_ACTION}'`);
  }
  if (approval.status !== "approved") {
    throw priceError("price_experiment_approval_required", `the apply approval is ${approval.status} — it must be approved before the winner can be applied`);
  }
  const winnerPrice = experiment.winner === "a" ? experiment.price_a_minor : experiment.price_b_minor;
  // Floor re-check at apply time (the floor may have moved since conclude).
  const floor = await checkMarginFloor(client, orgId, { variantId: experiment.variant_id, priceMinor: winnerPrice });
  if (floor.passes === null) {
    throw priceError("price_experiment_floor_unknown", `the winning price ${winnerPrice} cannot be checked against the margin floor: ${floor.reason}`);
  }
  if (!floor.passes) {
    throw priceError("price_experiment_below_floor", `the winning price ${winnerPrice} is below the margin floor ${floor.floorPriceMinor} — it cannot be applied`);
  }
  // The price change goes through the existing AI Manager plan
  // path. Reuse the stored plan on a retry (supervised mode:
  // the first execute fails pending the per-execution approval,
  // and the retry resumes the same plan — idempotent re-run).
  let planId = experiment.results?.planId ?? null;
  if (!planId) {
    const plan = await createActionPlan(client, orgId, {
      steps: [{ kind: "set_price", payload: { variantId: experiment.variant_id, newPriceMinor: winnerPrice } }],
    });
    planId = plan.id;
    await client.query("UPDATE bi_price_experiments SET results = results || $1::jsonb, updated_at = now() WHERE id = $2", [JSON.stringify({ planId }), experimentId]);
  }
  const { rows: [plan] } = await client.query("SELECT status FROM ai_action_plans WHERE id = $1", [planId]);
  if (!plan) throw priceError("price_experiment_plan_missing", "the stored action plan for this experiment is gone");
  if (plan.status === "draft" || plan.status === "failed") {
    await transitionPlan(client, orgId, planId, "approved");
  } else if (plan.status !== "approved") {
    throw priceError("price_experiment_plan_not_runnable", `the action plan is ${plan.status} and cannot run`);
  }
  const execution = await executePlan(client, orgId, { planId });
  if (execution.status !== "done") {
    const needsApproval = execution.results?.some((r) => r.error === "approval_required");
    if (needsApproval) {
      const pending = await findExecutionApproval(client, planId);
      const err = priceError(
        "price_experiment_execution_approval_required",
        "the price change needs the owner's yes on its per-execution approval first — approve it, then apply again to resume the same plan",
      );
      err.planId = planId;
      err.approvalId = pending?.id ?? null;
      throw err;
    }
    throw priceError("price_experiment_execution_failed", `the price-change plan failed: ${JSON.stringify(execution.results)}`);
  }
  const stepResult = execution.results?.[0]?.result ?? {};
  const oldPriceMinor = stepResult.oldPriceMinor ?? null;
  await client.query(
    `INSERT INTO d2c_price_changes (org_id, rule_id, variant_id, old_price_minor, new_price_minor, reason)
     VALUES ($1, NULL, $2, $3, $4, $5)`,
    [orgId, experiment.variant_id, oldPriceMinor ?? winnerPrice, winnerPrice, `price experiment ${experimentId}: winner ${experiment.winner} applied`],
  );
  await client.query(
    "UPDATE bi_price_experiments SET results = results || $1::jsonb, updated_at = now() WHERE id = $2",
    [JSON.stringify({ appliedApprovalId: approvalId, appliedPlanId: planId, appliedAt: new Date().toISOString() }), experimentId],
  );
  await transitionPriceExperiment(client, orgId, experimentId, "applied");
  return { experiment: await getRow(client, experimentId), planId, execution, oldPriceMinor, newPriceMinor: winnerPrice, approvalId };
}
