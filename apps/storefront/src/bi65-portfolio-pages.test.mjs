// Direct-import tests for the Wave 0065 portfolio admin pages +
// POST routes (bi65-portfolio-pages.mjs): rendering, the
// bi.manage RBAC gate (null member fails closed, owner passes),
// and the full route flow create -> allocation -> submit ->
// decide -> execute -> complete, plus the complete-refused path.
//
//   TEST_DATABASE_URL=postgres://commerce_test:commerce_test@localhost:5432/commerce_test_b65e node --test apps/storefront/src/bi65-portfolio-pages.test.mjs
//
// Test files run serially because every file resets the same
// disposable database. DO NOT run concurrently with other
// DB-backed suites: setupTestDb drops every table.
import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { setupTestDb, teardownTestDb, asOrg, hasDb, skipReason } from "../../../packages/commerce-core/src/db-setup.mjs";
import { createProfitOpportunity } from "../../../packages/commerce-core/src/p2.mjs";
import {
  portfolioPage,
  portfolioCreateRoute,
  portfolioAllocationRoute,
  portfolioSubmitRoute,
  portfolioDecideRoute,
  portfolioExecuteRoute,
  portfolioCompleteRoute,
  portfolioCancelRoute,
} from "./bi65-portfolio-pages.mjs";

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

function form(fields) {
  return new URLSearchParams(fields);
}

async function seedScenario(orgId, slug, { withOpportunity = false } = {}) {
  let storeId;
  let ownerMemberId;
  await runAsOrg(orgId, async (c) => {
    await c.query("INSERT INTO organizations (id, slug, name) VALUES ($1, $2, $3)", [orgId, slug, `${slug} Org`]);
    const { rows: [brand] } = await c.query(
      "INSERT INTO brands (org_id, slug, name) VALUES ($1, $2, $3) RETURNING id",
      [orgId, `${slug}-brand`, `${slug} Brand`],
    );
    const { rows: [store] } = await c.query(
      "INSERT INTO stores (org_id, brand_id, slug, name, default_currency, default_country) VALUES ($1, $2, $3, $4, $5, 'IN') RETURNING id",
      [orgId, brand.id, `${slug}-store`, `${slug} Store`, "INR"],
    );
    storeId = store.id;
    if (withOpportunity) {
      await createProfitOpportunity(c, orgId, {
        storeId, sourceType: "manual", name: "Page Opp",
        expectedContributionMinor: 20000, requiredSpendMinor: 10000, floorOk: true,
      });
    }
    const { rows: [member] } = await c.query(
      "INSERT INTO organization_members (org_id, user_id, role) VALUES ($1, 'owner-user', 'owner') RETURNING id",
      [orgId],
    );
    ownerMemberId = member.id;
  });
  return { storeId, ownerMemberId };
}

async function createBudgetViaRoutes(orgId, storeId, ownerMemberId, totalMinor) {
  let budgetId;
  await runAsOrg(orgId, async (c) => {
    const created = await portfolioCreateRoute(c, orgId, { form: form({ period_start: "2026-11-01", period_end: "2026-11-30", total_minor: String(totalMinor), currency: "INR", bucket: "store", target_id: storeId, amount_minor: String(totalMinor) }), memberId: ownerMemberId, traceId: "t1" });
    assert.equal(created.status, 303);
    budgetId = new URL(`http://test${created.redirect}`).searchParams.get("budget");
  });
  return budgetId;
}

test("portfolio pages: the list renders and the create route enforces bi.manage", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const { storeId, ownerMemberId } = await seedScenario(orgId, "pg-pf");
  const page = await runAsOrg(orgId, async (c) =>
    portfolioPage(c, orgId, new URL("http://test/admin/bi/portfolio")),
  );
  assert.equal(page.status, 200);
  assert.ok(page.html.includes("Portfolio Budgets"));
  assert.ok(page.html.includes("one approval for the whole allocation"));
  const denied = await runAsOrg(orgId, async (c) =>
    portfolioCreateRoute(c, orgId, { form: form({ period_start: "2026-11-01", period_end: "2026-11-30", total_minor: "10000", currency: "INR" }), memberId: null, traceId: "t1" }),
  );
  assert.equal(denied.status, 403);
  // A sum mismatch is impossible at create (no allocations yet),
  // but a bad period re-renders with the error.
  const bad = await runAsOrg(orgId, async (c) =>
    portfolioCreateRoute(c, orgId, { form: form({ period_start: "2026-11-30", period_end: "2026-11-01", total_minor: "10000", currency: "INR" }), memberId: ownerMemberId, traceId: "t1" }),
  );
  assert.equal(bad.status, 200);
  assert.ok(bad.html.includes("period_end must be on or after period_start"));
  const created = await runAsOrg(orgId, async (c) =>
    portfolioCreateRoute(c, orgId, { form: form({ period_start: "2026-11-01", period_end: "2026-11-30", total_minor: "10000", currency: "INR", bucket: "store", target_id: storeId, amount_minor: "10000" }), memberId: ownerMemberId, traceId: "t1" }),
  );
  assert.equal(created.status, 303);
  assert.ok(created.redirect.includes("/admin/bi/portfolio?budget="));
  // A second budget: created with its full allocation, then one
  // more minor unit through the allocation route is refused
  // (allocations never exceed the total).
  let secondId;
  await runAsOrg(orgId, async (c) => {
    const second = await portfolioCreateRoute(c, orgId, { form: form({ period_start: "2026-12-01", period_end: "2026-12-31", total_minor: "15000", currency: "INR", bucket: "store", target_id: storeId, amount_minor: "15000" }), memberId: ownerMemberId, traceId: "t1" });
    assert.equal(second.status, 303);
    secondId = new URL(`http://test${second.redirect}`).searchParams.get("budget");
    const over = await portfolioAllocationRoute(c, orgId, { budgetId: secondId, form: form({ bucket: "store", target_id: storeId, amount_minor: "1" }), memberId: ownerMemberId, traceId: "t1" });
    assert.equal(over.status, 200);
    assert.ok(over.html.includes("over the budget total"));
  });
  void secondId;
});

test("portfolio pages: full route flow to completed, with one approval for the whole allocation", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const { storeId, ownerMemberId } = await seedScenario(orgId, "pg-pf-flow", { withOpportunity: true });
  const budgetId = await createBudgetViaRoutes(orgId, storeId, ownerMemberId, 10000);
  const submitted = await runAsOrg(orgId, async (c) =>
    portfolioSubmitRoute(c, orgId, { budgetId, memberId: ownerMemberId, traceId: "t1" }),
  );
  assert.equal(submitted.status, 303);
  let detail = await runAsOrg(orgId, async (c) =>
    portfolioPage(c, orgId, new URL(`http://test/admin/bi/portfolio?budget=${budgetId}`)),
  );
  assert.ok(detail.html.includes("pending_approval"));
  assert.ok(detail.html.includes("approve_portfolio_budget"));
  const decided = await runAsOrg(orgId, async (c) =>
    portfolioDecideRoute(c, orgId, { budgetId, form: form({ decision: "approved" }), memberId: ownerMemberId, traceId: "t1" }),
  );
  assert.equal(decided.status, 303);
  detail = await runAsOrg(orgId, async (c) =>
    portfolioPage(c, orgId, new URL(`http://test/admin/bi/portfolio?budget=${budgetId}`)),
  );
  assert.ok(detail.html.includes("approved"));
  assert.ok(detail.html.includes("owner"), "approved_by is shown");
  const executed = await runAsOrg(orgId, async (c) =>
    portfolioExecuteRoute(c, orgId, { budgetId, memberId: ownerMemberId, traceId: "t1" }),
  );
  assert.equal(executed.status, 303);
  detail = await runAsOrg(orgId, async (c) =>
    portfolioPage(c, orgId, new URL(`http://test/admin/bi/portfolio?budget=${budgetId}`)),
  );
  assert.ok(detail.html.includes("executing"));
  assert.ok(detail.html.includes("portfolio_allocation"), "the forecast prediction is shown");
  assert.ok(detail.html.includes("1/1 allocations executed"));
  const completed = await runAsOrg(orgId, async (c) =>
    portfolioCompleteRoute(c, orgId, { budgetId, memberId: ownerMemberId, traceId: "t1" }),
  );
  assert.equal(completed.status, 303);
  detail = await runAsOrg(orgId, async (c) =>
    portfolioPage(c, orgId, new URL(`http://test/admin/bi/portfolio?budget=${budgetId}`)),
  );
  assert.ok(detail.html.includes("completed"));
});

test("portfolio pages: complete is refused until every allocation is executed", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const { storeId, ownerMemberId } = await seedScenario(orgId, "pg-pf-thin");
  const budgetId = await createBudgetViaRoutes(orgId, storeId, ownerMemberId, 10000);
  await runAsOrg(orgId, async (c) => {
    await portfolioSubmitRoute(c, orgId, { budgetId, memberId: ownerMemberId, traceId: "t1" });
    await portfolioDecideRoute(c, orgId, { budgetId, form: form({ decision: "approved" }), memberId: ownerMemberId, traceId: "t1" });
    const executed = await portfolioExecuteRoute(c, orgId, { budgetId, memberId: ownerMemberId, traceId: "t1" });
    assert.equal(executed.status, 303);
  });
  // No open opportunities, so nothing was placed — complete
  // re-renders with the refusal instead of completing.
  const refused = await runAsOrg(orgId, async (c) =>
    portfolioCompleteRoute(c, orgId, { budgetId, memberId: ownerMemberId, traceId: "t1" }),
  );
  assert.equal(refused.status, 200);
  assert.ok(refused.html.includes("not fully executed"));
  const detail = await runAsOrg(orgId, async (c) =>
    portfolioPage(c, orgId, new URL(`http://test/admin/bi/portfolio?budget=${budgetId}`)),
  );
  assert.ok(detail.html.includes("executing"));
  // Cancel is not available from executing; the decide route on a
  // non-pending budget re-renders with the error.
  const badDecide = await runAsOrg(orgId, async (c) =>
    portfolioDecideRoute(c, orgId, { budgetId, form: form({ decision: "approved" }), memberId: ownerMemberId, traceId: "t1" }),
  );
  assert.equal(badDecide.status, 200);
  assert.ok(badDecide.html.includes("only a pending budget can be decided"));
});

test("portfolio pages: reject through the route is terminal, and cancel works from approved", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const { storeId, ownerMemberId } = await seedScenario(orgId, "pg-pf-reject");
  const budgetId = await createBudgetViaRoutes(orgId, storeId, ownerMemberId, 5000);
  await runAsOrg(orgId, async (c) => {
    await portfolioSubmitRoute(c, orgId, { budgetId, memberId: ownerMemberId, traceId: "t1" });
    const decided = await portfolioDecideRoute(c, orgId, { budgetId, form: form({ decision: "rejected" }), memberId: ownerMemberId, traceId: "t1" });
    assert.equal(decided.status, 303);
  });
  const detail = await runAsOrg(orgId, async (c) =>
    portfolioPage(c, orgId, new URL(`http://test/admin/bi/portfolio?budget=${budgetId}`)),
  );
  assert.ok(detail.html.includes("rejected"));
  const second = await createBudgetViaRoutes(orgId, storeId, ownerMemberId, 7000);
  await runAsOrg(orgId, async (c) => {
    await portfolioSubmitRoute(c, orgId, { budgetId: second, memberId: ownerMemberId, traceId: "t1" });
    await portfolioDecideRoute(c, orgId, { budgetId: second, form: form({ decision: "approved" }), memberId: ownerMemberId, traceId: "t1" });
    const cancelled = await portfolioCancelRoute(c, orgId, { budgetId: second, memberId: ownerMemberId, traceId: "t1" });
    assert.equal(cancelled.status, 303);
  });
  const cancelledDetail = await runAsOrg(orgId, async (c) =>
    portfolioPage(c, orgId, new URL(`http://test/admin/bi/portfolio?budget=${second}`)),
  );
  assert.ok(cancelledDetail.html.includes("cancelled"));
});
