// bi-lifecycle.mjs — Wave 0065 BI Wave 2: product lifecycle stages +
// end-of-life actions.
//
// Stage assignment is computed from REAL signals only, and every
// assignment stores the named signals + the rule that fired in
// bi_lifecycle_stages.evidence — never an unexplained assignment.
//
// Signals (computeLifecycleSignals, window WINDOW_DAYS = 28):
//   * sales velocity — merchant_order_lines on non-cancelled orders,
//     split into a recent half / earlier half of the window.
//   * demand forecast trend — generateForecast (p1.mjs) per variant:
//     the new forecast vs the latest previous forecast row,
//     compared on daily_rate (forecast_units can be 0 on a dead
//     weekday via p1's seasonality factor even for a selling
//     variant — see forecastDirectionForVariant).
//     'up' / 'down' / 'flat' on a ±10% band; null when no prior
//     forecast exists. Forecast counts paid orders only (p1 rule);
//     velocity counts non-cancelled orders (sizing rule) — the two
//     are different measures and the evidence says which is which.
//   * stockout rate — inventory_records variants of the product
//     with available_quantity = 0, in bps; null when the product
//     has no inventory rows (unknown, never 0).
//   * return rate — computeProductReturnRate (bi-returns-prevention),
//     returns / ordered in bps over the window; null with no orders.
//   * catalog quality — scoreCatalog's scoreProduct (bi-catalog-
//     quality.mjs), reused, never forked.
//
// Rules (determineLifecycleTarget, first match wins):
//   new          orders_total = 0                        (new_no_orders)
//   end_of_life  declining signals AND (quality <
//                LOW_QUALITY_SCORE (40) OR zero velocity over the
//                whole window)                          (eol_*)
//   declining    velocity falling (>20% drop vs earlier half) OR
//                return rate >= HIGH_RETURN_RATE_BPS (1500, 15%) OR
//                dormant (zero velocity in both halves) (declining_*)
//   growing      velocity rising (>20% vs earlier half, or sales
//                only in the recent half) AND forecast 'up'
//                                                       (growing_rising_forecast_up)
//   mature       everything else with orders            (mature_stable)
//
// Machine (state_transitions, entity 'bi_lifecycle_stages'):
//   NULL -> new; new -> growing; growing -> mature;
//   mature -> declining; declining -> end_of_life;
//   growing -> declining; mature -> end_of_life.
// There are NO backward edges: a product that recovers from
// 'declining' stays put (evidence records the unreachable target)
// instead of an illegal walk. assignLifecycleStage moves at most
// ONE legal step toward the target per call — a fresh product is
// always born 'new' (the only NULL edge), then walks forward on
// later recomputes. transitionLifecycleStage is the explicit
// walker: an illegal edge throws lifecycle_illegal_transition.
//
// EOL actions (bi_lifecycle_actions): request -> approved /
// rejected (via the EXISTING ai-manager approval flow —
// requestApproval / decideApproval, never a second approval
// table); approved -> executed / cancelled. Execution goes
// through the EXISTING product archive status ('archived', the
// same status the import engine writes) for 'delist' only.
// 'liquidate' and 'return_to_supplier' have NO existing execution
// path in the repo, so executeLifecycleAction throws
// lifecycle_action_not_executable for them instead of deleting
// anything. Nothing here ever DELETEs a product.
//
// Conventions: (client, orgId, ...) first, never BEGIN/COMMIT;
// errors carry a `.code`.

import { generateForecast } from "./p1.mjs";
import { scoreProduct } from "./bi-catalog-quality.mjs";
import { walkMachine, requestApproval, decideApproval } from "./ai-manager.mjs";
import { computeProductReturnRate } from "./bi-returns-prevention.mjs";

export const LIFECYCLE_STAGES = Object.freeze(["new", "growing", "mature", "declining", "end_of_life"]);
export const LIFECYCLE_ACTIONS = Object.freeze(["delist", "liquidate", "return_to_supplier"]);
export const LIFECYCLE_WINDOW_DAYS = 28;
export const VELOCITY_RISE_BPS = 2000; // recent half > earlier half by 20% = rising
export const VELOCITY_FALL_BPS = -2000; // recent half < earlier half by 20% = falling
export const HIGH_RETURN_RATE_BPS = 1500; // 15% return rate = declining signal
export const LOW_QUALITY_SCORE = 40; // quality below 40 + declining = end of life
export const FORECAST_TREND_BAND_BPS = 1000; // ±10% forecast move = flat

const STAGE_INDEX = new Map(LIFECYCLE_STAGES.map((s, i) => [s, i]));

function lifecycleError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

function requireId(value, name) {
  if (typeof value !== "string" || value.trim() === "") throw lifecycleError("invalid_id", `${name} is required`);
  return value;
}

async function loadProduct(client, orgId, storeId, productId) {
  const { rows: [product] } = await client.query(
    `SELECT p.id, p.store_id, p.name, p.status FROM products p
      JOIN stores s ON s.id = p.store_id
     WHERE p.id = $1 AND p.store_id = $2 AND s.org_id = $3`,
    [productId, storeId, orgId],
  );
  if (!product) throw lifecycleError("product_not_found", `no product ${productId} in store ${storeId} of this org`);
  return product;
}

async function loadStageRow(client, orgId, storeId, productId) {
  const { rows: [row] } = await client.query(
    `SELECT * FROM bi_lifecycle_stages WHERE org_id = $1 AND store_id = $2 AND product_id = $3`,
    [orgId, storeId, productId],
  );
  return row ?? null;
}

function normalizeStageRow(row) {
  if (!row) return null;
  return {
    id: row.id, orgId: row.org_id, storeId: row.store_id, productId: row.product_id,
    stage: row.stage, evidence: row.evidence ?? {}, assignedAt: row.assigned_at,
    createdAt: row.created_at, updatedAt: row.updated_at,
  };
}

/** Forecast trend for one variant: new forecast vs latest prior row.
 *  The trend compares daily_rate, not forecast_units: p1 applies a
 *  weekday seasonality factor that is legitimately 0 when the
 *  current weekday had no sales in the window, which would zero
 *  forecast_units even for a selling variant. */
async function forecastDirectionForVariant(client, orgId, storeId, variantId, now) {
  const { rows: [prior] } = await client.query(
    `SELECT forecast_units, daily_rate FROM p1_demand_forecasts
      WHERE org_id = $1 AND store_id = $2 AND variant_id = $3
      ORDER BY created_at DESC LIMIT 1`,
    [orgId, storeId, variantId],
  );
  const fresh = await generateForecast(client, orgId, storeId, variantId, { horizonDays: 30, now });
  const priorRate = prior ? Number(prior.daily_rate) : null;
  const freshRate = Number(fresh.daily_rate);
  const freshUnits = Number(fresh.forecast_units);
  if (priorRate === null) return { direction: null, priorRate, freshRate, freshUnits, reason: "no_prior_forecast" };
  if (priorRate === 0 && freshRate === 0) return { direction: "flat", priorRate, freshRate, freshUnits, reason: null };
  if (priorRate === 0) return { direction: "up", priorRate, freshRate, freshUnits, reason: null };
  const changeBps = Math.round(((freshRate - priorRate) / priorRate) * 10000);
  if (changeBps > FORECAST_TREND_BAND_BPS) return { direction: "up", priorRate, freshRate, freshUnits, reason: null };
  if (changeBps < -FORECAST_TREND_BAND_BPS) return { direction: "down", priorRate, freshRate, freshUnits, reason: null };
  return { direction: "flat", priorRate, freshRate, freshUnits, reason: null };
}

/** All five named signals for one product. Never guesses: a signal
 *  with no source data is null with a named reason in `unknowns`. */
export async function computeLifecycleSignals(client, orgId, storeId, productId, { now = new Date(), windowDays = LIFECYCLE_WINDOW_DAYS } = {}) {
  requireId(orgId, "orgId");
  requireId(storeId, "storeId");
  requireId(productId, "productId");
  const product = await loadProduct(client, orgId, storeId, productId);
  const since = new Date(now.getTime() - windowDays * 24 * 3600 * 1000);
  const half = new Date(now.getTime() - (windowDays / 2) * 24 * 3600 * 1000);
  const { rows: [orders] } = await client.query(
    `SELECT COUNT(DISTINCT o.id)::int AS orders_total,
            COALESCE(SUM(mol.quantity) FILTER (WHERE o.created_at >= $4), 0)::int AS velocity_recent,
            COALESCE(SUM(mol.quantity) FILTER (WHERE o.created_at < $4), 0)::int AS velocity_earlier,
            COALESCE(SUM(mol.quantity), 0)::int AS velocity_window
       FROM merchant_orders o
       JOIN merchant_order_lines mol ON mol.order_id = o.id
       JOIN product_variants v ON v.id = mol.variant_id
      WHERE o.store_id = $1 AND v.product_id = $2 AND o.status <> 'cancelled'
        AND o.created_at >= $3`,
    [storeId, productId, since.toISOString(), half.toISOString()],
  );
  const { rows: [totalOrders] } = await client.query(
    `SELECT COUNT(DISTINCT o.id)::int AS n
       FROM merchant_orders o
       JOIN merchant_order_lines mol ON mol.order_id = o.id
       JOIN product_variants v ON v.id = mol.variant_id
      WHERE o.store_id = $1 AND v.product_id = $2 AND o.status <> 'cancelled'`,
    [storeId, productId],
  );
  const { rows: variants } = await client.query(
    `SELECT id FROM product_variants WHERE product_id = $1 ORDER BY created_at`,
    [productId],
  );
  let forecastDirection = null;
  let forecastUnits = null;
  let forecastDailyRate = null;
  let forecastReason = null;
  if (variants.length === 0) {
    forecastReason = "no_variants";
  } else {
    const directions = [];
    for (const variant of variants) {
      const d = await forecastDirectionForVariant(client, orgId, storeId, variant.id, now);
      directions.push(d);
      forecastUnits = d.freshUnits;
    }
    const ups = directions.filter((d) => d.direction === "up").length;
    const downs = directions.filter((d) => d.direction === "down").length;
    if (ups > 0 && downs === 0) forecastDirection = "up";
    else if (downs > 0 && ups === 0) forecastDirection = "down";
    else if (ups === 0 && downs === 0 && directions.every((d) => d.direction === null)) { forecastDirection = null; forecastReason = "no_prior_forecast"; }
    else forecastDirection = "flat";
    forecastDailyRate = directions[0]?.freshRate ?? null;
  }
  const { rows: [stock] } = await client.query(
    `SELECT COUNT(*)::int AS total,
            COUNT(*) FILTER (WHERE available_quantity = 0)::int AS stocked_out
       FROM inventory_records ir
       JOIN product_variants v ON v.id = ir.variant_id
      WHERE v.product_id = $1`,
    [productId],
  );
  const stockoutRateBps = stock.total === 0 ? null : Math.round((stock.stocked_out * 10000) / stock.total);
  const returnRate = await computeProductReturnRate(client, orgId, storeId, productId, { windowDays, now });
  const quality = await scoreProduct(client, orgId, productId);
  const velocityChangeBps = orders.velocity_earlier === 0
    ? (orders.velocity_recent > 0 ? null : 0)
    : Math.round(((orders.velocity_recent - orders.velocity_earlier) / orders.velocity_earlier) * 10000);
  const unknowns = {};
  if (stock.total === 0) unknowns.stockoutRate = "no_inventory_rows";
  if (returnRate.rateBps === null) unknowns.returnRate = returnRate.reason ?? "no_orders_in_window";
  if (forecastDirection === null) unknowns.forecastDirection = forecastReason ?? "no_prior_forecast";
  return {
    productId: product.id,
    productStatus: product.status,
    ordersTotal: totalOrders.n,
    ordersWindow: Number(orders.velocity_window),
    velocityRecent: Number(orders.velocity_recent),
    velocityEarlier: Number(orders.velocity_earlier),
    velocityChangeBps,
    forecastDirection,
    forecastUnits,
    forecastDailyRate,
    stockoutRateBps,
    stockoutVariants: Number(stock.stocked_out),
    inventoryVariants: Number(stock.total),
    returnRateBps: returnRate.rateBps,
    returnOrdersCount: returnRate.ordersCount,
    returnReturnsCount: returnRate.returnsCount,
    qualityScore: quality.score,
    windowDays,
    unknowns,
  };
}

/** Pure rule evaluation over signals from computeLifecycleSignals. */
export function determineLifecycleTarget(signals) {
  if (signals.ordersTotal === 0) return { target: "new", rule: "new_no_orders" };
  const rising = signals.velocityEarlier === 0
    ? signals.velocityRecent > 0
    : signals.velocityChangeBps !== null && signals.velocityChangeBps > VELOCITY_RISE_BPS;
  const falling = signals.velocityEarlier > 0
    && signals.velocityChangeBps !== null && signals.velocityChangeBps < VELOCITY_FALL_BPS;
  const dormant = signals.velocityRecent === 0 && signals.velocityEarlier === 0;
  const returnHigh = signals.returnRateBps !== null && signals.returnRateBps >= HIGH_RETURN_RATE_BPS;
  const declining = falling || returnHigh || dormant;
  if (declining) {
    const zeroVelocity = signals.velocityRecent === 0 && signals.velocityEarlier === 0;
    if ((signals.qualityScore !== null && signals.qualityScore < LOW_QUALITY_SCORE) || zeroVelocity) {
      return {
        target: "end_of_life",
        rule: signals.qualityScore !== null && signals.qualityScore < LOW_QUALITY_SCORE
          ? "eol_declining_low_quality" : "eol_declining_zero_velocity",
      };
    }
    return { target: "declining", rule: falling ? "declining_velocity_falling" : returnHigh ? "declining_return_rate_high" : "declining_dormant" };
  }
  if (rising && signals.forecastDirection === "up") return { target: "growing", rule: "growing_rising_forecast_up" };
  return { target: "mature", rule: "mature_stable" };
}

function stepToward(current, target) {
  const ci = STAGE_INDEX.get(current);
  const ti = STAGE_INDEX.get(target);
  if (ti <= ci) return null; // no backward edge exists; stay put
  // Use the machine's shortcut edges where they exist: growing can
  // jump straight to declining, mature straight to end_of_life.
  if (current === "growing" && (target === "declining" || target === "end_of_life")) return "declining";
  if (current === "mature" && target === "end_of_life") return "end_of_life";
  return LIFECYCLE_STAGES[ci + 1];
}

/**
 * Assign (or re-assign) the lifecycle stage for one product.
 * First assignment always inserts 'new' (the only NULL edge);
 * later calls walk at most one legal step toward the computed
 * target. Returns { stage, targetStage, rule, evidence, ... }.
 */
export async function assignLifecycleStage(client, orgId, storeId, productId, { now = new Date(), windowDays = LIFECYCLE_WINDOW_DAYS } = {}) {
  requireId(orgId, "orgId");
  requireId(storeId, "storeId");
  requireId(productId, "productId");
  const signals = await computeLifecycleSignals(client, orgId, storeId, productId, { now, windowDays });
  const { target, rule } = determineLifecycleTarget(signals);
  const existing = await loadStageRow(client, orgId, storeId, productId);
  const evidence = { ...signals, rule, targetStage: target, thresholds: { velocityRiseBps: VELOCITY_RISE_BPS, velocityFallBps: VELOCITY_FALL_BPS, highReturnRateBps: HIGH_RETURN_RATE_BPS, lowQualityScore: LOW_QUALITY_SCORE, windowDays } };
  if (!existing) {
    const { rows: [row] } = await client.query(
      `INSERT INTO bi_lifecycle_stages (org_id, store_id, product_id, stage, evidence, assigned_at)
       VALUES ($1, $2, $3, 'new', $4::jsonb, now()) RETURNING *`,
      [orgId, storeId, productId, JSON.stringify({ ...evidence, note: target === "new" ? null : "first assignment is always 'new' (the only NULL machine edge); the computed target is recorded and the stage walks forward on later recomputes" })],
    );
    return { ...normalizeStageRow(row), targetStage: target, rule };
  }
  if (existing.stage === target) {
    const { rows: [row] } = await client.query(
      `UPDATE bi_lifecycle_stages SET evidence = $1::jsonb, assigned_at = now(), updated_at = now()
        WHERE id = $2 RETURNING *`,
      [JSON.stringify(evidence), existing.id],
    );
    return { ...normalizeStageRow(row), targetStage: target, rule };
  }
  const next = stepToward(existing.stage, target);
  if (next === null) {
    const { rows: [row] } = await client.query(
      `UPDATE bi_lifecycle_stages SET evidence = $1::jsonb, assigned_at = now(), updated_at = now()
        WHERE id = $2 RETURNING *`,
      [JSON.stringify({ ...evidence, note: "computed target is behind the current stage; the machine has no backward edge, so the stage stays put" }), existing.id],
    );
    return { ...normalizeStageRow(row), targetStage: target, rule };
  }
  const walked = await walkLifecycleStage(client, existing.id, next);
  void walked;
  const { rows: [row] } = await client.query(
    `UPDATE bi_lifecycle_stages SET evidence = $1::jsonb, assigned_at = now(), updated_at = now()
      WHERE id = $2 RETURNING *`,
    [JSON.stringify(evidence), existing.id],
  );
  return { ...normalizeStageRow(row), targetStage: target, rule };
}

/** Explicit machine walk; an illegal edge throws
 *  lifecycle_illegal_transition (named, not a bare DB error). */
export async function walkLifecycleStage(client, stageId, to) {
  requireId(stageId, "stageId");
  if (!LIFECYCLE_STAGES.includes(to)) throw lifecycleError("invalid_lifecycle_stage", `unknown lifecycle stage: ${to}`);
  try {
    return await walkMachine(client, "bi_lifecycle_stages", "bi_lifecycle_stages", stageId, to, "stage");
  } catch (err) {
    if (err.code === "invalid_transition") {
      throw lifecycleError("lifecycle_illegal_transition", `bi_lifecycle_stages cannot move to ${to}: ${err.message}`);
    }
    throw err;
  }
}

/** Explicit transition by stage row id (test + admin use). */
export async function transitionLifecycleStage(client, orgId, stageId, to) {
  requireId(orgId, "orgId");
  const { rows: [row] } = await client.query(
    `SELECT * FROM bi_lifecycle_stages WHERE id = $1 AND org_id = $2`,
    [stageId, orgId],
  );
  if (!row) throw lifecycleError("lifecycle_stage_not_found", `no lifecycle stage ${stageId} in this org`);
  await walkLifecycleStage(client, stageId, to);
  const { rows: [updated] } = await client.query(
    `SELECT * FROM bi_lifecycle_stages WHERE id = $1`,
    [stageId],
  );
  return normalizeStageRow(updated);
}

export async function getLifecycleStage(client, orgId, storeId, productId) {
  requireId(orgId, "orgId");
  return normalizeStageRow(await loadStageRow(client, orgId, storeId, productId));
}

export async function listLifecycleStages(client, orgId, { storeId = null, stage = null, limit = 100 } = {}) {
  requireId(orgId, "orgId");
  const safeLimit = Math.min(Math.max(Number(limit) || 100, 1), 500);
  const conditions = ["org_id = $1"];
  const params = [orgId];
  if (storeId) { params.push(storeId); conditions.push(`store_id = $${params.length}`); }
  if (stage) {
    if (!LIFECYCLE_STAGES.includes(stage)) throw lifecycleError("invalid_lifecycle_stage", `unknown lifecycle stage: ${stage}`);
    params.push(stage); conditions.push(`stage = $${params.length}`);
  }
  params.push(safeLimit);
  const { rows } = await client.query(
    `SELECT * FROM bi_lifecycle_stages WHERE ${conditions.join(" AND ")} ORDER BY assigned_at DESC LIMIT $${params.length}`,
    params,
  );
  return rows.map(normalizeStageRow);
}

// --- EOL actions ---

function normalizeActionRow(row) {
  if (!row) return null;
  return {
    id: row.id, orgId: row.org_id, storeId: row.store_id, productId: row.product_id,
    action: row.action, reason: row.reason, status: row.status,
    decidedBy: row.decided_by ?? null, decidedAt: row.decided_at ?? null,
    createdAt: row.created_at, updatedAt: row.updated_at,
  };
}

function approvalActionString(action, productId) {
  return `lifecycle_action:${action}:${productId}`;
}

/**
 * Request an end-of-life action. The product must currently be
 * end_of_life (else lifecycle_action_requires_eol). Creates the
 * bi_lifecycle_actions row AND the approval in the EXISTING
 * ai-manager flow (requestApproval) — one approval, no second
 * approval table. Returns { action, approvalId }.
 */
export async function requestLifecycleAction(client, orgId, { storeId, productId, action, reason, requestedBy = "owner" }) {
  requireId(orgId, "orgId");
  requireId(storeId, "storeId");
  requireId(productId, "productId");
  if (!LIFECYCLE_ACTIONS.includes(action)) throw lifecycleError("invalid_lifecycle_action", `action must be one of: ${LIFECYCLE_ACTIONS.join(", ")}`);
  const cleanReason = (reason ?? "").trim();
  if (cleanReason.length < 1 || cleanReason.length > 500) throw lifecycleError("invalid_lifecycle_reason", "reason is required (1-500 characters)");
  const product = await loadProduct(client, orgId, storeId, productId);
  void product;
  const stage = await loadStageRow(client, orgId, storeId, productId);
  if (!stage || stage.stage !== "end_of_life") {
    throw lifecycleError("lifecycle_action_requires_eol", `end-of-life actions need the product at stage end_of_life (current: ${stage?.stage ?? "unassigned"})`);
  }
  const { rows: [row] } = await client.query(
    `INSERT INTO bi_lifecycle_actions (org_id, store_id, product_id, action, reason, status)
     VALUES ($1, $2, $3, $4, $5, 'requested') RETURNING *`,
    [orgId, storeId, productId, action, cleanReason],
  );
  const approval = await requestApproval(client, orgId, {
    action: approvalActionString(action, productId),
    risk: "high",
    summary: `End-of-life action '${action}' for product ${productId} in store ${storeId}: ${cleanReason}`,
  });
  void requestedBy;
  return { action: normalizeActionRow(row), approvalId: approval.id };
}

/**
 * Decide an EOL action through the EXISTING approval flow:
 * decideApproval on the linked ai_approvals row, then walk the
 * action requested -> approved / rejected. decision is
 * 'approved' or 'rejected'.
 */
export async function decideLifecycleAction(client, orgId, actionId, decision, decidedBy = "owner", { approvalId = null } = {}) {
  requireId(orgId, "orgId");
  requireId(actionId, "actionId");
  if (decision !== "approved" && decision !== "rejected") throw lifecycleError("invalid_lifecycle_decision", "decision is 'approved' or 'rejected'");
  const { rows: [row] } = await client.query(
    `SELECT * FROM bi_lifecycle_actions WHERE id = $1 AND org_id = $2`,
    [actionId, orgId],
  );
  if (!row) throw lifecycleError("lifecycle_action_not_found", `no lifecycle action ${actionId} in this org`);
  if (row.status !== "requested") throw lifecycleError("lifecycle_action_not_requested", `lifecycle action ${actionId} is ${row.status}, not requested`);
  let approval;
  if (approvalId) {
    const { rows: [found] } = await client.query(
      `SELECT * FROM ai_approvals WHERE id = $1 AND org_id = $2`,
      [approvalId, orgId],
    );
    approval = found ?? null;
  } else {
    const { rows: [found] } = await client.query(
      `SELECT * FROM ai_approvals WHERE org_id = $1 AND action = $2 AND status = 'pending' ORDER BY created_at DESC LIMIT 1`,
      [orgId, approvalActionString(row.action, row.product_id)],
    );
    approval = found ?? null;
  }
  if (!approval) throw lifecycleError("lifecycle_approval_not_found", `no pending approval for lifecycle action ${actionId} — request it first`);
  try {
    await decideApproval(client, orgId, approval.id, decision, decidedBy);
  } catch (err) {
    if (err.code === "invalid_transition") throw lifecycleError("lifecycle_approval_already_decided", `approval ${approval.id} was already decided`);
    throw err;
  }
  try {
    await walkMachine(client, "bi_lifecycle_actions", "bi_lifecycle_actions", actionId, decision);
  } catch (err) {
    if (err.code === "invalid_transition") throw lifecycleError("lifecycle_illegal_transition", `bi_lifecycle_actions cannot move to ${decision}: ${err.message}`);
    throw err;
  }
  await client.query(
    `UPDATE bi_lifecycle_actions SET decided_by = $1, decided_at = now() WHERE id = $2`,
    [decidedBy, actionId],
  );
  const { rows: [updated] } = await client.query(`SELECT * FROM bi_lifecycle_actions WHERE id = $1`, [actionId]);
  return normalizeActionRow(updated);
}

/**
 * Execute an APPROVED action. 'delist' archives the product via
 * the EXISTING product archive status ('archived' — the same
 * status the import engine writes; products carry no delete and
 * no state machine of their own). 'liquidate' and
 * 'return_to_supplier' have no existing execution path anywhere
 * in the repo, so they throw lifecycle_action_not_executable and
 * the action stays approved — nothing is deleted, ever.
 */
export async function executeLifecycleAction(client, orgId, actionId, { executedBy = "owner" } = {}) {
  requireId(orgId, "orgId");
  requireId(actionId, "actionId");
  const { rows: [row] } = await client.query(
    `SELECT * FROM bi_lifecycle_actions WHERE id = $1 AND org_id = $2`,
    [actionId, orgId],
  );
  if (!row) throw lifecycleError("lifecycle_action_not_found", `no lifecycle action ${actionId} in this org`);
  if (row.status !== "approved") {
    throw lifecycleError("lifecycle_action_not_approved", `lifecycle action ${actionId} is ${row.status} — only an approved action can execute (approval gate)`);
  }
  if (row.action !== "delist") {
    throw lifecycleError(
      "lifecycle_action_not_executable",
      `action '${row.action}' has no existing execution path in this codebase (no liquidation flow, no supplier-return flow) — the action stays approved and nothing was changed`,
    );
  }
  await client.query(
    `UPDATE products SET status = 'archived', updated_at = now()
      WHERE id = $1 AND store_id = $2`,
    [row.product_id, row.store_id],
  );
  try {
    await walkMachine(client, "bi_lifecycle_actions", "bi_lifecycle_actions", actionId, "executed");
  } catch (err) {
    if (err.code === "invalid_transition") throw lifecycleError("lifecycle_illegal_transition", `bi_lifecycle_actions cannot move to executed: ${err.message}`);
    throw err;
  }
  const { rows: [updated] } = await client.query(`SELECT * FROM bi_lifecycle_actions WHERE id = $1`, [actionId]);
  void executedBy;
  return { ...normalizeActionRow(updated), productStatus: "archived" };
}

/** Cancel an approved action (approved -> cancelled). */
export async function cancelLifecycleAction(client, orgId, actionId) {
  requireId(orgId, "orgId");
  requireId(actionId, "actionId");
  const { rows: [row] } = await client.query(
    `SELECT * FROM bi_lifecycle_actions WHERE id = $1 AND org_id = $2`,
    [actionId, orgId],
  );
  if (!row) throw lifecycleError("lifecycle_action_not_found", `no lifecycle action ${actionId} in this org`);
  try {
    await walkMachine(client, "bi_lifecycle_actions", "bi_lifecycle_actions", actionId, "cancelled");
  } catch (err) {
    if (err.code === "invalid_transition") throw lifecycleError("lifecycle_illegal_transition", `bi_lifecycle_actions cannot move from ${row.status} to cancelled: ${err.message}`);
    throw err;
  }
  const { rows: [updated] } = await client.query(`SELECT * FROM bi_lifecycle_actions WHERE id = $1`, [actionId]);
  return normalizeActionRow(updated);
}

export async function listLifecycleActions(client, orgId, { storeId = null, productId = null, status = null, limit = 100 } = {}) {
  requireId(orgId, "orgId");
  const safeLimit = Math.min(Math.max(Number(limit) || 100, 1), 500);
  const conditions = ["org_id = $1"];
  const params = [orgId];
  if (storeId) { params.push(storeId); conditions.push(`store_id = $${params.length}`); }
  if (productId) { params.push(productId); conditions.push(`product_id = $${params.length}`); }
  if (status) { params.push(status); conditions.push(`status = $${params.length}`); }
  params.push(safeLimit);
  const { rows } = await client.query(
    `SELECT * FROM bi_lifecycle_actions WHERE ${conditions.join(" AND ")} ORDER BY created_at DESC LIMIT $${params.length}`,
    params,
  );
  return rows.map(normalizeActionRow);
}

// Scheduler job function (coordinator registers as
// `lifecycle_recompute`): assign stages for every product of the
// store. Returns { recomputed, stages: { new, growing, ... }, products }.
export async function recomputeLifecycle(client, orgId, { storeId, now = new Date(), windowDays = LIFECYCLE_WINDOW_DAYS } = {}) {
  requireId(orgId, "orgId");
  requireId(storeId, "storeId");
  const { rows: [store] } = await client.query(
    `SELECT id FROM stores WHERE id = $1 AND org_id = $2`,
    [storeId, orgId],
  );
  if (!store) throw lifecycleError("store_not_found", `no store ${storeId} in this org`);
  const { rows: products } = await client.query(
    `SELECT id FROM products WHERE store_id = $1 ORDER BY created_at`,
    [storeId],
  );
  const stages = { new: 0, growing: 0, mature: 0, declining: 0, end_of_life: 0 };
  const assigned = [];
  for (const product of products) {
    const result = await assignLifecycleStage(client, orgId, storeId, product.id, { now, windowDays });
    stages[result.stage] += 1;
    assigned.push(result);
  }
  return { recomputed: assigned.length, stages, products: assigned };
}
