// @botsteam-commerce/commerce-core — Wave 0065, BI Wave 2:
// Portfolio Allocator (Blueprint §51).
//
// ONE unified capital budget per org per period, with ONE
// approval covering the whole allocation. This module builds NO
// third allocator: underneath it drives the two engines that
// already exist —
//   * P1 cross-store allocation (p1.mjs): scoreStores refreshes
//     the per-store contribution scores the cross-store engine
//     allocates on.
//   * P2 profit allocation (p2.mjs): buildProfitPlan places each
//     bucket's approved amount into that store's open, floored,
//     EV-ranked profit opportunities — the allocation math is
//     P2's, never reimplemented here.
// A budget bucket resolves to a store before P2 runs: a 'store'
// bucket names the store, a 'product' bucket resolves through
// the product's store, a 'campaign' bucket through the ad
// campaign's store. A bucket that resolves to no store is
// reported with the reason (no_target / store_not_found /
// product_not_found / campaign_not_found) and its amount is
// simply not placed — never guessed onto another store.
//
// Money is integer minor units. Allocations never exceed the
// budget total: create requires the allocations to sum EXACTLY
// to the total, setPortfolioAllocation refuses any change that
// would take the sum over it, and submit re-checks the sum.
//
// Approval (ai-manager.mjs requestApproval/decideApproval):
// submit creates ONE approval (action 'approve_portfolio_budget',
// summary names the budget id) and decidePortfolioBudget decides
// that same approval — approved_by/approved_at are recorded on
// the budget. Rejected is terminal for that submission (there is
// no rejected -> draft edge).
//
// Grading (ai-evaluation.mjs): execute records ONE prediction,
// rule 'portfolio_allocation', subject 'forecast' on the budget,
// predicted value = the total expected contribution the P2 plans
// placed (minor units), department finance_manager, horizon at
// the period end. It is graded exactly like the P2 rule
// 'profit_allocation' in executeProfitAllocation — and like
// that rule, it needs NO seed row in ai_rule_weights:
// evaluateRuleWeights creates the weight row itself once a rule
// has >= MIN_SAMPLES_FOR_WEIGHT (5) resolved predictions. If a
// coordinator still wants a seed row, the INSERT is:
//   INSERT INTO ai_rule_weights (org_id, rule, department,
//     weight, status) VALUES (<org>, 'portfolio_allocation',
//     'finance_manager', 1.00, 'trusted');
// (per-org; the engine works without it.)
//
// What 'executed' means here, stated plainly: a portfolio
// allocation is 'executed' when the P2 plan placed its full
// amount into opportunities (executed_amount_minor). The P2
// allocations the drive creates stay 'proposed' — their own
// approve/execute flow (approveProfitAllocation /
// executeProfitAllocation, member-gated) is unchanged, and no
// spend happens in this module. completePortfolioBudget only
// completes a budget whose every allocation is fully placed.
//
// Machine (state_transitions, migration 0065):
//   draft -> pending_approval -> approved / rejected;
//   approved -> executing -> completed; approved -> cancelled.

import { walkMachine, requestApproval, decideApproval } from "./ai-manager.mjs";
import { recordPrediction } from "./ai-evaluation.mjs";
import { scoreStores } from "./p1.mjs";
import { buildProfitPlan } from "./p2.mjs";

export const PORTFOLIO_BUDGET_STATUSES = ["draft", "pending_approval", "approved", "rejected", "executing", "completed", "cancelled"];
export const PORTFOLIO_ALLOCATION_BUCKETS = ["store", "product", "campaign"];
export const PORTFOLIO_ALLOCATION_STATUSES = ["planned", "allocated", "executed"];
export const PORTFOLIO_APPROVAL_ACTION = "approve_portfolio_budget";
export const PORTFOLIO_PREDICTION_RULE = "portfolio_allocation";

function portfolioError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

function isInt(v) {
  return Number.isInteger(v);
}

function validateDate(value, code) {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value) || Number.isNaN(Date.parse(`${value}T00:00:00Z`))) {
    throw portfolioError(code, "period dates must be YYYY-MM-DD calendar dates");
  }
  return value;
}

function validateCurrency(currency) {
  if (typeof currency !== "string" || !/^[A-Z]{3}$/.test(currency)) {
    throw portfolioError("portfolio_budget_bad_currency", "currency must be a 3-letter code");
  }
  return currency;
}

function validateAllocations(allocations) {
  if (!Array.isArray(allocations)) throw portfolioError("portfolio_budget_bad_allocations", "allocations must be an array");
  for (const [i, a] of allocations.entries()) {
    if (!PORTFOLIO_ALLOCATION_BUCKETS.includes(a?.bucket)) {
      throw portfolioError("portfolio_budget_bad_bucket", `allocation ${i}: bucket must be store, product or campaign`);
    }
    if (a.targetId !== null && a.targetId !== undefined && typeof a.targetId !== "string") {
      throw portfolioError("portfolio_budget_bad_target", `allocation ${i}: target_id must be a uuid or null`);
    }
    if (!isInt(a?.amountMinor) || a.amountMinor < 0) {
      throw portfolioError("portfolio_budget_bad_amount", `allocation ${i}: amount_minor must be an integer >= 0 in minor units`);
    }
  }
  return allocations;
}

async function getBudgetRow(client, budgetId) {
  const { rows: [row] } = await client.query("SELECT * FROM bi_portfolio_budgets WHERE id = $1", [budgetId]);
  if (!row) throw portfolioError("portfolio_budget_not_found", "no such portfolio budget");
  return row;
}

async function getAllocationRow(client, allocationId) {
  const { rows: [row] } = await client.query("SELECT * FROM bi_portfolio_allocations WHERE id = $1", [allocationId]);
  if (!row) throw portfolioError("portfolio_allocation_not_found", "no such portfolio allocation");
  return row;
}

async function sumAllocations(client, budgetId, excludeId = null) {
  const { rows: [row] } = await client.query(
    excludeId
      ? "SELECT COALESCE(SUM(amount_minor), 0)::int AS total FROM bi_portfolio_allocations WHERE budget_id = $1 AND id <> $2"
      : "SELECT COALESCE(SUM(amount_minor), 0)::int AS total FROM bi_portfolio_allocations WHERE budget_id = $1",
    excludeId ? [budgetId, excludeId] : [budgetId],
  );
  return Number(row.total);
}

async function insertAllocation(client, orgId, budgetId, { bucket, targetId = null, amountMinor }) {
  const { rows: [row] } = await client.query(
    `INSERT INTO bi_portfolio_allocations (org_id, budget_id, bucket, target_id, amount_minor)
     VALUES ($1, $2, $3, $4, $5) RETURNING *`,
    [orgId, budgetId, bucket, targetId ?? null, amountMinor],
  );
  return row;
}

async function findApproval(client, budgetId) {
  const { rows: [row] } = await client.query(
    `SELECT * FROM ai_approvals WHERE action = $1 AND summary LIKE $2 ORDER BY created_at DESC LIMIT 1`,
    [PORTFOLIO_APPROVAL_ACTION, `%${budgetId}%`],
  );
  return row ?? null;
}

export async function createPortfolioBudget(client, orgId, { periodStart, periodEnd, totalMinor, currency = "INR", allocations = [] }) {
  validateDate(periodStart, "portfolio_budget_bad_period");
  validateDate(periodEnd, "portfolio_budget_bad_period");
  if (periodEnd < periodStart) throw portfolioError("portfolio_budget_bad_period", "period_end must be on or after period_start");
  if (!isInt(totalMinor) || totalMinor < 0) {
    throw portfolioError("portfolio_budget_bad_total", "total_minor must be an integer >= 0 in minor units");
  }
  validateCurrency(currency);
  validateAllocations(allocations);
  const sum = allocations.reduce((s, a) => s + a.amountMinor, 0);
  if (sum !== totalMinor) {
    throw portfolioError("portfolio_budget_sum_mismatch", `allocations sum to ${sum} minor but the budget total is ${totalMinor} minor — they must be equal`);
  }
  const { rows: [budget] } = await client.query(
    `INSERT INTO bi_portfolio_budgets (org_id, period_start, period_end, total_minor, currency)
     VALUES ($1, $2, $3, $4, $5) RETURNING *`,
    [orgId, periodStart, periodEnd, totalMinor, currency],
  );
  const created = [];
  for (const a of allocations) {
    created.push(await insertAllocation(client, orgId, budget.id, a));
  }
  return { ...budget, allocations: created };
}

// Add or change one allocation while the budget is still a draft.
// The sum of allocations may never exceed the budget total.
export async function setPortfolioAllocation(client, orgId, budgetId, { allocationId = null, bucket, targetId = null, amountMinor }) {
  const budget = await getBudgetRow(client, budgetId);
  if (budget.status !== "draft") {
    throw portfolioError("portfolio_budget_not_editable", `allocations can only change while a budget is a draft (this one is ${budget.status})`);
  }
  if (!PORTFOLIO_ALLOCATION_BUCKETS.includes(bucket)) {
    throw portfolioError("portfolio_budget_bad_bucket", "bucket must be store, product or campaign");
  }
  if (!isInt(amountMinor) || amountMinor < 0) {
    throw portfolioError("portfolio_budget_bad_amount", "amount_minor must be an integer >= 0 in minor units");
  }
  if (allocationId) {
    const existing = await getAllocationRow(client, allocationId);
    if (existing.budget_id !== budgetId) throw portfolioError("portfolio_allocation_not_found", "no such allocation under this budget");
    const others = await sumAllocations(client, budgetId, allocationId);
    if (others + amountMinor > budget.total_minor) {
      throw portfolioError("portfolio_allocation_exceeds_budget", `allocations would sum to ${others + amountMinor} minor, over the budget total ${budget.total_minor}`);
    }
    const { rows: [row] } = await client.query(
      `UPDATE bi_portfolio_allocations SET bucket = $1, target_id = $2, amount_minor = $3, updated_at = now() WHERE id = $4 RETURNING *`,
      [bucket, targetId ?? null, amountMinor, allocationId],
    );
    return row;
  }
  const current = await sumAllocations(client, budgetId);
  if (current + amountMinor > budget.total_minor) {
    throw portfolioError("portfolio_allocation_exceeds_budget", `allocations would sum to ${current + amountMinor} minor, over the budget total ${budget.total_minor}`);
  }
  return insertAllocation(client, orgId, budgetId, { bucket, targetId, amountMinor });
}

export async function submitPortfolioBudget(client, orgId, budgetId) {
  const budget = await getBudgetRow(client, budgetId);
  if (budget.status !== "draft") {
    throw portfolioError("portfolio_budget_not_draft", `only a draft budget can be submitted (this one is ${budget.status})`);
  }
  const sum = await sumAllocations(client, budgetId);
  if (sum !== budget.total_minor) {
    throw portfolioError("portfolio_budget_sum_mismatch", `allocations sum to ${sum} minor but the budget total is ${budget.total_minor} minor — they must be equal before submission`);
  }
  await walkMachine(client, "bi_portfolio_budgets", "bi_portfolio_budgets", budgetId, "pending_approval");
  const approval = await requestApproval(client, orgId, {
    action: PORTFOLIO_APPROVAL_ACTION,
    risk: "high",
    summary: `Approve portfolio budget ${budgetId}: ${budget.total_minor} ${budget.currency} for ${budget.period_start.toISOString().slice(0, 10)} to ${budget.period_end.toISOString().slice(0, 10)}.`,
  });
  return { budget: await getBudgetRow(client, budgetId), approval };
}

// Decide the SINGLE approval that covers the whole allocation.
// approvalId may be given (the one submit created); otherwise the
// latest pending approval for this budget is used. Rejected is
// terminal for that submission.
export async function decidePortfolioBudget(client, orgId, budgetId, decision, { decidedBy = "owner", approvalId = null } = {}) {
  if (decision !== "approved" && decision !== "rejected") {
    throw portfolioError("portfolio_invalid_decision", "decision is 'approved' or 'rejected'");
  }
  const budget = await getBudgetRow(client, budgetId);
  if (budget.status !== "pending_approval") {
    throw portfolioError("portfolio_budget_not_pending", `only a pending budget can be decided (this one is ${budget.status})`);
  }
  let approval;
  if (approvalId) {
    const { rows: [row] } = await client.query("SELECT * FROM ai_approvals WHERE id = $1", [approvalId]);
    if (!row) throw portfolioError("portfolio_approval_not_found", "no such approval");
    approval = row;
  } else {
    approval = await findApproval(client, budgetId);
    if (!approval) throw portfolioError("portfolio_approval_not_found", "no approval exists for this budget — submit it first");
  }
  if (approval.action !== PORTFOLIO_APPROVAL_ACTION) {
    throw portfolioError("portfolio_approval_mismatch", `this approval is for '${approval.action}', not '${PORTFOLIO_APPROVAL_ACTION}'`);
  }
  if (approval.status === "pending") {
    await decideApproval(client, orgId, approval.id, decision, decidedBy);
  } else if (approval.status !== decision) {
    throw portfolioError("portfolio_approval_mismatch", `the approval is already ${approval.status}, which does not match the '${decision}' decision`);
  }
  if (decision === "approved") {
    await client.query("UPDATE bi_portfolio_budgets SET approved_by = $1, approved_at = now() WHERE id = $2", [decidedBy, budgetId]);
  }
  await walkMachine(client, "bi_portfolio_budgets", "bi_portfolio_budgets", budgetId, decision);
  return getPortfolioBudget(client, orgId, budgetId);
}

// Resolve one allocation's bucket target to the store its P2 plan
// runs in. Returns { storeId } or { storeId: null, reason }.
async function resolveAllocationStore(client, allocation) {
  if (allocation.bucket === "store") {
    if (!allocation.target_id) return { storeId: null, reason: "no_target" };
    const { rows: [store] } = await client.query("SELECT id FROM stores WHERE id = $1", [allocation.target_id]);
    if (!store) return { storeId: null, reason: "store_not_found" };
    return { storeId: store.id, reason: null };
  }
  if (allocation.bucket === "product") {
    if (!allocation.target_id) return { storeId: null, reason: "no_target" };
    const { rows: [product] } = await client.query("SELECT store_id FROM products WHERE id = $1", [allocation.target_id]);
    if (!product) return { storeId: null, reason: "product_not_found" };
    return { storeId: product.store_id, reason: null };
  }
  // campaign
  if (!allocation.target_id) return { storeId: null, reason: "no_target" };
  const { rows: [campaign] } = await client.query("SELECT store_id FROM ad_campaigns WHERE id = $1", [allocation.target_id]);
  if (!campaign) return { storeId: null, reason: "campaign_not_found" };
  return { storeId: campaign.store_id, reason: null };
}

export async function executePortfolioBudget(client, orgId, budgetId) {
  const budget = await getBudgetRow(client, budgetId);
  if (budget.status !== "approved") {
    throw portfolioError("portfolio_budget_not_approved", `only an approved budget can execute (this one is ${budget.status})`);
  }
  const { rows: allocations } = await client.query(
    "SELECT * FROM bi_portfolio_allocations WHERE budget_id = $1 ORDER BY created_at",
    [budgetId],
  );
  // P1 underneath: refresh the cross-store contribution scores the
  // P1 allocator allocates on. (Proposing a cross-store move needs
  // a product + two stores the budget does not choose; the scores
  // are the P1 engine's input, refreshed here with real sales.)
  const p1Scores = await scoreStores(client, orgId);
  const driven = [];
  let totalAllocatedMinor = 0;
  let totalExpectedMinor = 0;
  for (const allocation of allocations) {
    const { storeId, reason } = await resolveAllocationStore(client, allocation);
    if (!storeId) {
      driven.push({
        allocationId: allocation.id, bucket: allocation.bucket, targetId: allocation.target_id,
        amountMinor: allocation.amount_minor, executedAmountMinor: 0, status: "planned",
        storeId: null, p2AllocationIds: [], expectedContributionMinor: 0, reason,
      });
      continue;
    }
    // P2 underneath: place this bucket's approved amount into the
    // store's open, floored, EV-ranked opportunities. P2 owns the
    // allocation math; this module only passes the amount through.
    const plan = await buildProfitPlan(client, orgId, {
      storeId, availableBudgetMinor: allocation.amount_minor, dailyBudgetMinor: allocation.amount_minor,
    });
    const allocatedMinor = plan.allocatedMinor;
    const expectedMinor = plan.allocations.reduce((s, a) => s + Number(a.expected_contribution_minor ?? 0), 0);
    const status = allocatedMinor === allocation.amount_minor ? "executed" : allocatedMinor > 0 ? "allocated" : "planned";
    driven.push({
      allocationId: allocation.id, bucket: allocation.bucket, targetId: allocation.target_id,
      amountMinor: allocation.amount_minor, executedAmountMinor: allocatedMinor, status,
      storeId, p2AllocationIds: plan.allocations.map((a) => a.id), expectedContributionMinor: expectedMinor,
      reason: allocatedMinor === allocation.amount_minor ? null : allocatedMinor > 0 ? "partially_funded" : "no_open_opportunities",
    });
    totalAllocatedMinor += allocatedMinor;
    totalExpectedMinor += expectedMinor;
  }
  await walkMachine(client, "bi_portfolio_budgets", "bi_portfolio_budgets", budgetId, "executing");
  for (const d of driven) {
    await client.query(
      "UPDATE bi_portfolio_allocations SET status = $1, executed_amount_minor = $2, updated_at = now() WHERE id = $3",
      [d.status, d.executedAmountMinor, d.allocationId],
    );
  }
  // One prediction for grading: the expected contribution of the
  // capital placed, horizon at the period end.
  const horizon = new Date(`${budget.period_end.toISOString().slice(0, 10)}T23:59:59Z`);
  const prediction = await recordPrediction(client, orgId, {
    storeId: null,
    subjectType: "forecast",
    subjectId: budgetId,
    rule: PORTFOLIO_PREDICTION_RULE,
    department: "finance_manager",
    predicted: { value: totalExpectedMinor, unit: "minor" },
    horizonAt: horizon.toISOString(),
    note: `portfolio budget ${budgetId} executed: placed ${totalAllocatedMinor} of ${budget.total_minor} minor`,
  });
  const execution = {
    budgetId, totalMinor: budget.total_minor, totalAllocatedMinor, totalExpectedContributionMinor: totalExpectedMinor,
    p1StoreScores: p1Scores.map((s) => ({ storeId: s.storeId ?? s.store_id, score: s.contribution_per_unit_minor ?? s.score ?? null, reason: s.reason ?? null })),
    allocations: driven,
  };
  return { budget: await getBudgetRow(client, budgetId), execution, prediction };
}

export async function completePortfolioBudget(client, orgId, budgetId) {
  const budget = await getBudgetRow(client, budgetId);
  if (budget.status !== "executing") {
    throw portfolioError("portfolio_budget_not_executing", `only an executing budget can complete (this one is ${budget.status})`);
  }
  const { rows: pending } = await client.query(
    "SELECT id, bucket, amount_minor, executed_amount_minor FROM bi_portfolio_allocations WHERE budget_id = $1 AND status <> 'executed' ORDER BY created_at",
    [budgetId],
  );
  if (pending.length > 0) {
    const err = portfolioError(
      "portfolio_budget_not_fully_executed",
      `${pending.length} allocation(s) are not fully executed yet — complete only when every allocation is executed`,
    );
    err.incomplete = pending;
    throw err;
  }
  await walkMachine(client, "bi_portfolio_budgets", "bi_portfolio_budgets", budgetId, "completed");
  return getPortfolioBudget(client, orgId, budgetId);
}

export async function cancelPortfolioBudget(client, orgId, budgetId) {
  await walkMachine(client, "bi_portfolio_budgets", "bi_portfolio_budgets", budgetId, "cancelled");
  return getPortfolioBudget(client, orgId, budgetId);
}

export async function getPortfolioBudget(client, orgId, budgetId) {
  const budget = await getBudgetRow(client, budgetId);
  const { rows: allocations } = await client.query(
    "SELECT * FROM bi_portfolio_allocations WHERE budget_id = $1 ORDER BY created_at",
    [budgetId],
  );
  const approval = await findApproval(client, budgetId);
  const { rows: [prediction] } = await client.query(
    "SELECT * FROM ai_predictions WHERE subject_type = 'forecast' AND subject_id = $1 AND rule = $2 ORDER BY created_at DESC LIMIT 1",
    [budgetId, PORTFOLIO_PREDICTION_RULE],
  );
  const allocatedMinor = allocations.reduce((s, a) => s + Number(a.executed_amount_minor ?? 0), 0);
  return {
    ...budget,
    allocations,
    approval: approval ?? null,
    prediction: prediction ?? null,
    executionStatus: {
      totalMinor: budget.total_minor,
      allocatedMinor,
      fullyExecuted: allocations.length > 0 && allocations.every((a) => a.status === "executed"),
      allocationsExecuted: allocations.filter((a) => a.status === "executed").length,
      allocationsTotal: allocations.length,
    },
  };
}

export async function listPortfolioBudgets(client, orgId, { status = null, limit = 50 } = {}) {
  const params = [orgId];
  let where = "org_id = $1";
  if (status) {
    if (!PORTFOLIO_BUDGET_STATUSES.includes(status)) throw portfolioError("portfolio_budget_bad_status", `unknown portfolio budget status: ${status}`);
    params.push(status);
    where += ` AND status = $${params.length}`;
  }
  params.push(limit);
  const { rows } = await client.query(
    `SELECT * FROM bi_portfolio_budgets WHERE ${where} ORDER BY period_start DESC, created_at DESC LIMIT $${params.length}`,
    params,
  );
  return rows;
}
