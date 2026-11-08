// Real-Postgres tests for the Wave 0065 portfolio allocator
// (bi-portfolio.mjs): one unified capital budget per org per
// period, allocations that must sum exactly to the total, ONE
// approval covering the whole allocation, execution that drives
// the P1 scorer + the P2 profit-allocation planner underneath,
// and a 'portfolio_allocation' prediction recorded for grading.
//
//   TEST_DATABASE_URL=postgres://commerce_test:commerce_test@localhost:5432/commerce_test_b65e node --test packages/commerce-core/src/bi-portfolio.test.mjs
//
// Test files run serially because every file resets the same
// disposable database. DO NOT run concurrently with other
// DB-backed suites: setupTestDb drops every table.
import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { setupTestDb, teardownTestDb, asOrg, hasDb, skipReason } from "./db-setup.mjs";
import { requestApproval, decideApproval } from "./ai-manager.mjs";
import { evaluateRuleWeights, recordActual, listPredictions } from "./ai-evaluation.mjs";
import { createProfitOpportunity, listProfitAllocations } from "./p2.mjs";
import {
  createPortfolioBudget,
  setPortfolioAllocation,
  submitPortfolioBudget,
  decidePortfolioBudget,
  executePortfolioBudget,
  completePortfolioBudget,
  cancelPortfolioBudget,
  listPortfolioBudgets,
  getPortfolioBudget,
  PORTFOLIO_PREDICTION_RULE,
} from "./bi-portfolio.mjs";

let ctx;

test.before(async () => {
  if (!hasDb) return;
  ctx = await setupTestDb();
});
test.after(async () => {
  if (ctx) await teardownTestDb(ctx);
});

function runAsOrg(orgId, fn) {
  return asOrg(ctx.app, orgId, fn);
}

async function seedOrgStore(client, orgId, slug, currency = "INR") {
  await client.query("INSERT INTO organizations (id, slug, name) VALUES ($1, $2, $3)", [orgId, slug, `${slug} Org`]);
  const { rows: [brand] } = await client.query(
    "INSERT INTO brands (org_id, slug, name) VALUES ($1, $2, $3) RETURNING id",
    [orgId, `${slug}-brand`, `${slug} Brand`],
  );
  const { rows: [store] } = await client.query(
    "INSERT INTO stores (org_id, brand_id, slug, name, default_currency, default_country) VALUES ($1, $2, $3, $4, $5, 'IN') RETURNING id",
    [orgId, brand.id, `${slug}-store`, `${slug} Store`, currency],
  );
  const { rows: [product] } = await client.query(
    "INSERT INTO products (store_id, brand_id, slug, name, status) VALUES ($1, $2, $3, $4, 'active') RETURNING id",
    [store.id, brand.id, `${slug}-product`, `${slug} Product`],
  );
  return { brandId: brand.id, storeId: store.id, productId: product.id };
}

async function seedManualOpportunity(client, orgId, storeId, name, expectedMinor, requiredMinor) {
  return createProfitOpportunity(client, orgId, {
    storeId, sourceType: "manual", name,
    expectedContributionMinor: expectedMinor, requiredSpendMinor: requiredMinor, floorOk: true,
  });
}

test("portfolio: create requires allocations to sum exactly to the total", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  let storeId;
  let productId;
  await runAsOrg(orgId, async (c) => {
    const seeded = await seedOrgStore(c, orgId, "pf-sum");
    storeId = seeded.storeId;
    productId = seeded.productId;
  });
  await assert.rejects(
    runAsOrg(orgId, async (c) => {
      await createPortfolioBudget(c, orgId, {
        periodStart: "2026-11-01", periodEnd: "2026-11-30", totalMinor: 100000, currency: "INR",
        allocations: [{ bucket: "store", targetId: storeId, amountMinor: 60000 }],
      });
    }),
    (err) => err.code === "portfolio_budget_sum_mismatch",
  );
  await assert.rejects(
    runAsOrg(orgId, async (c) => {
      await createPortfolioBudget(c, orgId, {
        periodStart: "2026-11-30", periodEnd: "2026-11-01", totalMinor: 0, currency: "INR", allocations: [],
      });
    }),
    (err) => err.code === "portfolio_budget_bad_period",
  );
  await assert.rejects(
    runAsOrg(orgId, async (c) => {
      await createPortfolioBudget(c, orgId, {
        periodStart: "2026-11-01", periodEnd: "2026-11-30", totalMinor: 1000, currency: "INR",
        allocations: [{ bucket: "region", targetId: null, amountMinor: 1000 }],
      });
    }),
    (err) => err.code === "portfolio_budget_bad_bucket",
  );
  let budget;
  await runAsOrg(orgId, async (c) => {
    budget = await createPortfolioBudget(c, orgId, {
      periodStart: "2026-11-01", periodEnd: "2026-11-30", totalMinor: 100000, currency: "INR",
      allocations: [
        { bucket: "store", targetId: storeId, amountMinor: 60000 },
        { bucket: "product", targetId: productId, amountMinor: 40000 },
      ],
    });
  });
  assert.equal(budget.status, "draft");
  assert.equal(budget.allocations.length, 2);
  assert.equal(budget.total_minor, 100000);
});

test("portfolio: allocations can change while draft, never over the total, never after submit", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  let storeId;
  await runAsOrg(orgId, async (c) => {
    const seeded = await seedOrgStore(c, orgId, "pf-edit");
    storeId = seeded.storeId;
  });
  let budget;
  await runAsOrg(orgId, async (c) => {
    budget = await createPortfolioBudget(c, orgId, {
      periodStart: "2026-11-01", periodEnd: "2026-11-30", totalMinor: 50000, currency: "INR",
      allocations: [{ bucket: "store", targetId: storeId, amountMinor: 50000 }],
    });
  });
  await assert.rejects(
    runAsOrg(orgId, async (c) => {
      await setPortfolioAllocation(c, orgId, budget.id, { bucket: "store", targetId: storeId, amountMinor: 1 });
    }),
    (err) => err.code === "portfolio_allocation_exceeds_budget",
  );
  let updated;
  await runAsOrg(orgId, async (c) => {
    updated = await setPortfolioAllocation(c, orgId, budget.id, {
      allocationId: budget.allocations[0].id, bucket: "store", targetId: storeId, amountMinor: 30000,
    });
  });
  assert.equal(updated.amount_minor, 30000);
  // Top the draft back up to the total, then submit.
  await runAsOrg(orgId, async (c) => {
    await setPortfolioAllocation(c, orgId, budget.id, { bucket: "store", targetId: storeId, amountMinor: 20000 });
    await submitPortfolioBudget(c, orgId, budget.id);
  });
  await assert.rejects(
    runAsOrg(orgId, async (c) => {
      await setPortfolioAllocation(c, orgId, budget.id, { bucket: "store", targetId: storeId, amountMinor: 1000 });
    }),
    (err) => err.code === "portfolio_budget_not_editable",
  );
});

test("portfolio: one approval covers the whole allocation — approve records approved_by/at, reject is terminal", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  let storeId;
  await runAsOrg(orgId, async (c) => {
    const seeded = await seedOrgStore(c, orgId, "pf-approval");
    storeId = seeded.storeId;
  });
  // Reject path.
  let rejected;
  await runAsOrg(orgId, async (c) => {
    rejected = await createPortfolioBudget(c, orgId, {
      periodStart: "2026-11-01", periodEnd: "2026-11-30", totalMinor: 10000, currency: "INR",
      allocations: [{ bucket: "store", targetId: storeId, amountMinor: 10000 }],
    });
    const submitted = await submitPortfolioBudget(c, orgId, rejected.id);
    assert.equal(submitted.budget.status, "pending_approval");
    assert.equal(submitted.approval.action, "approve_portfolio_budget");
    assert.ok(submitted.approval.summary.includes(rejected.id), "the approval names the budget it covers");
    rejected = await decidePortfolioBudget(c, orgId, rejected.id, "rejected", { decidedBy: "owner" });
  });
  assert.equal(rejected.status, "rejected");
  assert.equal(rejected.approval.status, "rejected");
  assert.equal(rejected.approved_by, null);
  await assert.rejects(
    runAsOrg(orgId, async (c) => { await decidePortfolioBudget(c, orgId, rejected.id, "approved"); }),
    (err) => err.code === "portfolio_budget_not_pending",
  );
  // Approve path with an explicit approval id, and a wrong-action
  // approval is refused.
  let approved;
  await runAsOrg(orgId, async (c) => {
    approved = await createPortfolioBudget(c, orgId, {
      periodStart: "2026-12-01", periodEnd: "2026-12-31", totalMinor: 20000, currency: "INR",
      allocations: [{ bucket: "store", targetId: storeId, amountMinor: 20000 }],
    });
    await submitPortfolioBudget(c, orgId, approved.id);
  });
  let wrongApproval;
  await runAsOrg(orgId, async (c) => {
    wrongApproval = await requestApproval(c, orgId, { action: "set_price", risk: "high", summary: "Unrelated" });
  });
  await assert.rejects(
    runAsOrg(orgId, async (c) => { await decidePortfolioBudget(c, orgId, approved.id, "approved", { approvalId: wrongApproval.id }); }),
    (err) => err.code === "portfolio_approval_mismatch",
  );
  await runAsOrg(orgId, async (c) => {
    const full = await getPortfolioBudget(c, orgId, approved.id);
    approved = await decidePortfolioBudget(c, orgId, approved.id, "approved", { decidedBy: "owner", approvalId: full.approval.id });
  });
  assert.equal(approved.status, "approved");
  assert.equal(approved.approved_by, "owner");
  assert.ok(approved.approved_at, "approved_at is recorded");
  assert.equal(approved.approval.status, "approved");
});

test("portfolio: execute drives the P2 planner with the approved amounts and records a gradable prediction, then completes", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  let storeId;
  let productId;
  let campaignId;
  await runAsOrg(orgId, async (c) => {
    const seeded = await seedOrgStore(c, orgId, "pf-exec");
    storeId = seeded.storeId;
    productId = seeded.productId;
    const { rows: [campaign] } = await c.query(
      "INSERT INTO ad_campaigns (org_id, store_id, platform, name, status, daily_budget_minor, currency) VALUES ($1, $2, 'other', 'PF Campaign', 'paused', 1000, 'INR') RETURNING id",
      [orgId, storeId],
    );
    campaignId = campaign.id;
    // Three open manual opportunities, one per bucket (the P2
    // planner funds an opportunity once, even partially, so each
    // bucket needs its own open opportunity to place in full).
    // EVs 2.0x, 1.5x, 1.0x — the planner funds highest EV first.
    await seedManualOpportunity(c, orgId, storeId, "Opp A", 100000, 50000);
    await seedManualOpportunity(c, orgId, storeId, "Opp B", 45000, 30000);
    await seedManualOpportunity(c, orgId, storeId, "Opp C", 20000, 20000);
  });
  let budget;
  await runAsOrg(orgId, async (c) => {
    budget = await createPortfolioBudget(c, orgId, {
      periodStart: "2026-11-01", periodEnd: "2026-11-30", totalMinor: 100000, currency: "INR",
      allocations: [
        { bucket: "store", targetId: storeId, amountMinor: 50000 },
        { bucket: "product", targetId: productId, amountMinor: 30000 },
        { bucket: "campaign", targetId: campaignId, amountMinor: 20000 },
      ],
    });
  });
  await assert.rejects(
    runAsOrg(orgId, async (c) => { await executePortfolioBudget(c, orgId, budget.id); }),
    (err) => err.code === "portfolio_budget_not_approved",
  );
  await runAsOrg(orgId, async (c) => {
    await submitPortfolioBudget(c, orgId, budget.id);
    await decidePortfolioBudget(c, orgId, budget.id, "approved", { decidedBy: "owner" });
  });
  let executed;
  await runAsOrg(orgId, async (c) => { executed = await executePortfolioBudget(c, orgId, budget.id); });
  assert.equal(executed.budget.status, "executing");
  assert.equal(executed.execution.totalAllocatedMinor, 100000);
  // Store 50000 into Opp A (expected 100000), product 30000 into
  // Opp B (expected 45000), campaign 20000 into Opp C (expected
  // 20000). Total expected 165000.
  assert.equal(executed.execution.totalExpectedContributionMinor, 165000);
  assert.deepEqual(executed.execution.allocations.map((a) => a.status), ["executed", "executed", "executed"]);
  assert.deepEqual(executed.execution.allocations.map((a) => a.executedAmountMinor), [50000, 30000, 20000]);
  assert.equal(executed.prediction.rule, PORTFOLIO_PREDICTION_RULE);
  assert.equal(executed.prediction.subject_type, "forecast");
  assert.equal(executed.prediction.subject_id, budget.id);
  assert.equal(executed.prediction.predicted_value.value, 165000);
  assert.equal(executed.prediction.predicted_value.unit, "minor");
  // The P2 planner really ran: three proposed P2 allocations exist.
  const p2 = await runAsOrg(orgId, async (c) => listProfitAllocations(c, orgId, storeId));
  assert.equal(p2.length, 3);
  assert.equal(p2.reduce((s, a) => s + Number(a.amount_minor), 0), 100000);
  // The prediction grades like profit_allocation's: resolve it
  // against the actual and the accuracy is computed, not asserted.
  const resolved = await runAsOrg(orgId, async (c) =>
    recordActual(c, orgId, executed.prediction.id, { actual: { value: 165000, unit: "minor" }, note: "realised exactly as forecast" }),
  );
  assert.equal(resolved.status, "resolved");
  assert.equal(resolved.accuracy.hit, true);
  // One resolved prediction is insufficient evidence for a weight
  // move — the rule is skipped, never guessed at — and no seed
  // row was needed for the prediction to exist and grade.
  const weights = await runAsOrg(orgId, async (c) => evaluateRuleWeights(c, orgId, { windowDays: 30 }));
  assert.ok(weights.skipped.some((s) => s.rule === PORTFOLIO_PREDICTION_RULE && s.reason === "insufficient_evidence"));
  const full = await runAsOrg(orgId, async (c) => getPortfolioBudget(c, orgId, budget.id));
  assert.equal(full.executionStatus.fullyExecuted, true);
  assert.equal(full.executionStatus.allocatedMinor, 100000);
  let completed;
  await runAsOrg(orgId, async (c) => { completed = await completePortfolioBudget(c, orgId, budget.id); });
  assert.equal(completed.status, "completed");
  const listed = await runAsOrg(orgId, async (c) => listPortfolioBudgets(c, orgId, { status: "completed" }));
  assert.equal(listed.length, 1);
});

test("portfolio: execute places nothing without open opportunities, and complete refuses until fully executed", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  let storeId;
  await runAsOrg(orgId, async (c) => {
    const seeded = await seedOrgStore(c, orgId, "pf-empty");
    storeId = seeded.storeId;
  });
  let budget;
  await runAsOrg(orgId, async (c) => {
    budget = await createPortfolioBudget(c, orgId, {
      periodStart: "2026-11-01", periodEnd: "2026-11-30", totalMinor: 40000, currency: "INR",
      allocations: [
        { bucket: "store", targetId: storeId, amountMinor: 25000 },
        { bucket: "store", targetId: randomUUID(), amountMinor: 15000 },
      ],
    });
    await submitPortfolioBudget(c, orgId, budget.id);
    await decidePortfolioBudget(c, orgId, budget.id, "approved", { decidedBy: "owner" });
  });
  let executed;
  await runAsOrg(orgId, async (c) => { executed = await executePortfolioBudget(c, orgId, budget.id); });
  assert.equal(executed.budget.status, "executing");
  assert.equal(executed.execution.totalAllocatedMinor, 0);
  assert.equal(executed.execution.allocations[0].reason, "no_open_opportunities");
  assert.equal(executed.execution.allocations[1].reason, "store_not_found");
  assert.equal(executed.prediction.predicted_value.value, 0);
  const full = await runAsOrg(orgId, async (c) => getPortfolioBudget(c, orgId, budget.id));
  assert.equal(full.executionStatus.fullyExecuted, false);
  await assert.rejects(
    runAsOrg(orgId, async (c) => { await completePortfolioBudget(c, orgId, budget.id); }),
    (err) => err.code === "portfolio_budget_not_fully_executed",
  );
});

test("portfolio: cancel from approved, and list/get round-trip", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  let storeId;
  await runAsOrg(orgId, async (c) => {
    const seeded = await seedOrgStore(c, orgId, "pf-cancel");
    storeId = seeded.storeId;
  });
  let budget;
  await runAsOrg(orgId, async (c) => {
    budget = await createPortfolioBudget(c, orgId, {
      periodStart: "2026-11-01", periodEnd: "2026-11-30", totalMinor: 1000, currency: "INR",
      allocations: [{ bucket: "store", targetId: storeId, amountMinor: 1000 }],
    });
    await submitPortfolioBudget(c, orgId, budget.id);
    await decidePortfolioBudget(c, orgId, budget.id, "approved", { decidedBy: "owner" });
    budget = await cancelPortfolioBudget(c, orgId, budget.id);
  });
  assert.equal(budget.status, "cancelled");
  assert.equal(budget.allocations.length, 1);
  assert.equal(budget.approval.status, "approved");
  const listed = await runAsOrg(orgId, async (c) => listPortfolioBudgets(c, orgId, {}));
  assert.equal(listed.length, 1);
  void listPredictions;
});
