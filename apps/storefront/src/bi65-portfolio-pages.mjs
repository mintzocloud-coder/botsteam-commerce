// @botsteam-commerce/storefront — Wave 0065, BI Wave 2:
// Admin pages + POST routes for portfolio budgets
// (bi-portfolio.mjs).
//
// INTEGRATOR WIRING (admin.mjs / server.mjs — this file changes
// neither; the integrator adds the dispatch):
//   import { portfolioPage, portfolioCreateRoute,
//     portfolioAllocationRoute, portfolioSubmitRoute,
//     portfolioDecideRoute, portfolioExecuteRoute,
//     portfolioCompleteRoute, portfolioCancelRoute }
//     from "./bi65-portfolio-pages.mjs";
//   // handleAdmin GET:
//   //   /admin/bi/portfolio            -> portfolioPage
//   //   /admin/bi/portfolio?budget=<id> -> detail view
//   // handleAdmin POST (CSRF is checked in handleAdmin before
//   // dispatch, exactly as for the 0061 BI routes):
//   //   /admin/bi/portfolio                    -> portfolioCreateRoute
//   //   /admin/bi/portfolio/:id/allocations    -> portfolioAllocationRoute
//   //   /admin/bi/portfolio/:id/submit         -> portfolioSubmitRoute
//   //   /admin/bi/portfolio/:id/decide         -> portfolioDecideRoute
//   //   /admin/bi/portfolio/:id/execute        -> portfolioExecuteRoute
//   //   /admin/bi/portfolio/:id/complete       -> portfolioCompleteRoute
//   //   /admin/bi/portfolio/:id/cancel         -> portfolioCancelRoute
//   // + ADMIN_NAV entry: { href: "/admin/bi/portfolio", label: "Portfolio Budgets" }.
//
// Conventions copied from cx-experience-pages.mjs: helpers
// (renderAdminPage / table / getStores / getOrgName /
// writeAdminAudit / denyWithoutPermission) are imported from
// ./admin.mjs — no local copies. The session + CSRF gates live in
// handleAdmin/server.mjs and run BEFORE dispatch, so — exactly
// like the 0061/0062/0063 routes — these route functions assume
// they are called post-CSRF-check and only enforce the RBAC
// permission themselves (bi.manage).
//
// Page functions take { memberId }: when the wiring passes one,
// the view permission is enforced; when it does not, the page
// renders (the BI GET pattern — the owner session gate already
// ran). A null memberId on a POST route fails closed (denied).
//
// Honesty rules, enforced here, not just in the engine:
// - allocations must sum exactly to the budget total; the page
//   shows the running sum against the total.
// - ONE approval covers the whole allocation; the page shows
//   that approval's status, never per-bucket approvals.
// - execution status shows what the P1/P2 drive actually placed
//   (executed_amount_minor per bucket); a bucket the drive could
//   not place stays planned with its reason, and complete is
//   refused until every bucket is fully placed.
// - the 'portfolio_allocation' prediction is shown with its
//   forecast value and horizon, labelled a forecast, never a
//   realised result.

import { escapeHtml, formatPrice } from "./render.mjs";
import {
  renderAdminPage,
  table,
  getStores,
  getOrgName,
  writeAdminAudit,
  denyWithoutPermission,
} from "./admin.mjs";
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
} from "../../../packages/commerce-core/src/bi-portfolio.mjs";

const PERMISSION = "bi.manage";

async function gateView(client, orgId, memberId) {
  if (memberId === null || memberId === undefined) return null;
  return denyWithoutPermission(client, orgId, memberId, PERMISSION);
}

function parseIntField(form, name, { min = null } = {}) {
  const raw = (form.get(name) ?? "").trim();
  if (raw === "") return null;
  const n = Number(raw);
  if (!Number.isInteger(n)) return null;
  if (min !== null && n < min) return null;
  return n;
}

function parseTextField(form, name) {
  const raw = (form.get(name) ?? "").trim();
  return raw === "" ? null : raw;
}

function dateText(value) {
  if (!value) return "—";
  return value instanceof Date ? value.toISOString().slice(0, 10) : String(value).slice(0, 10);
}

/** GET /admin/bi/portfolio — list + one budget's detail. */
export async function portfolioPage(client, orgId, url, { memberId = null } = {}, error = null, notice = null) {
  const denied = await gateView(client, orgId, memberId);
  if (denied) return denied;
  const orgName = await getOrgName(client, orgId);
  const budgets = await listPortfolioBudgets(client, orgId, { limit: 100 });
  const pickedId = url.searchParams.get("budget") || "";
  let picked = null;
  if (pickedId) {
    try {
      picked = await getPortfolioBudget(client, orgId, pickedId);
    } catch {
      picked = null;
    }
  }
  const body = `
${error ? `<p class="error">${escapeHtml(error)}</p>` : ""}
${notice ? `<p class="notice">${escapeHtml(notice)}</p>` : ""}
<h1>Portfolio Budgets</h1>
<p>One unified capital budget per period, one approval for the whole allocation. Execution drives the P1 store scorer and the P2 profit-allocation planner with the approved amounts — no third allocator. A 'portfolio_allocation' forecast is recorded at execution for later grading.</p>
<h2>New budget</h2>
<form method="post" action="/admin/bi/portfolio">
<p><label>Period start <input name="period_start" type="date" required></label>
<label>Period end <input name="period_end" type="date" required></label>
<label>Total (minor) <input name="total_minor" type="number" min="0" required></label>
<label>Currency <input name="currency" value="INR" maxlength="3"></label></p>
<p>First allocation (its amount must equal the total — allocations must sum exactly to it; more buckets can be added while the budget is a draft, as long as the sum stays at or under the total): <label>Bucket <select name="bucket"><option value="store">store</option><option value="product">product</option><option value="campaign">campaign</option></select></label>
<label>Target ID (store / product / campaign) <input name="target_id"></label>
<label>Amount (minor) <input name="amount_minor" type="number" min="0" required></label></p>
<p><button type="submit">Create budget</button></p></form>
<h2>Budgets</h2>
${table(["Period", "Total", "Currency", "Status", "Approved by", ""], budgets.map((b) => [
  `${escapeHtml(dateText(b.period_start))} to ${escapeHtml(dateText(b.period_end))}`,
  formatPrice(b.total_minor, b.currency),
  escapeHtml(b.currency),
  escapeHtml(b.status),
  escapeHtml(b.approved_by ?? "—"),
  `<a href="/admin/bi/portfolio?budget=${b.id}">Detail</a>`,
]))}
${picked ? `
<h2>Budget ${escapeHtml(picked.id.slice(0, 8))} — ${escapeHtml(picked.status)}</h2>
<p>Period: ${escapeHtml(dateText(picked.period_start))} to ${escapeHtml(dateText(picked.period_end))} &middot; Total: ${formatPrice(picked.total_minor, picked.currency)} &middot; Allocated (executed): ${formatPrice(picked.executionStatus.allocatedMinor, picked.currency)} &middot; ${picked.executionStatus.allocationsExecuted}/${picked.executionStatus.allocationsTotal} allocations executed</p>
${picked.approval ? `<p>Approval (${escapeHtml(picked.approval.action)}): <strong>${escapeHtml(picked.approval.status)}</strong>${picked.approved_by ? ` by ${escapeHtml(picked.approved_by)} at ${escapeHtml(dateText(picked.approved_at))}` : ""}</p>` : "<p>No approval requested yet — submit the budget to create the one approval for the whole allocation.</p>"}
${picked.prediction ? `<p>Forecast (${escapeHtml(PORTFOLIO_PREDICTION_RULE)}): expected contribution ${formatPrice(picked.prediction.predicted_value?.value ?? 0, picked.currency)} — a forecast, not a realised result; status ${escapeHtml(picked.prediction.status)}.</p>` : ""}
<h3>Allocations (must sum to the total: ${formatPrice(picked.allocations.reduce((s, a) => s + Number(a.amount_minor), 0), picked.currency)} of ${formatPrice(picked.total_minor, picked.currency)})</h3>
${table(["Bucket", "Target", "Amount", "Executed", "Status"], picked.allocations.map((a) => [
  escapeHtml(a.bucket),
  a.target_id ? escapeHtml(a.target_id.slice(0, 8)) : "—",
  formatPrice(a.amount_minor, picked.currency),
  formatPrice(a.executed_amount_minor, picked.currency),
  escapeHtml(a.status),
]))}
${picked.status === "draft" ? `
<h3>Add allocation</h3>
<form method="post" action="/admin/bi/portfolio/${picked.id}/allocations">
<p><label>Bucket <select name="bucket"><option value="store">store</option><option value="product">product</option><option value="campaign">campaign</option></select></label>
<label>Target ID (store / product / campaign) <input name="target_id"></label>
<label>Amount (minor) <input name="amount_minor" type="number" min="0" required></label>
<button type="submit">Add allocation</button></p></form>
<form method="post" action="/admin/bi/portfolio/${picked.id}/submit" style="display:inline"><button type="submit">Submit for approval</button></form>` : ""}
${picked.status === "pending_approval" ? `
<h3>Decide the approval</h3>
<form method="post" action="/admin/bi/portfolio/${picked.id}/decide">
<p><label>Decision <select name="decision"><option value="approved">Approve</option><option value="rejected">Reject</option></select></label>
<button type="submit">Decide</button></p></form>` : ""}
${picked.status === "approved" ? `
<form method="post" action="/admin/bi/portfolio/${picked.id}/execute" style="display:inline"><button type="submit">Execute (drive P1/P2 with the approved amounts)</button></form>
<form method="post" action="/admin/bi/portfolio/${picked.id}/cancel" style="display:inline"><button type="submit">Cancel</button></form>` : ""}
${picked.status === "executing" ? `<form method="post" action="/admin/bi/portfolio/${picked.id}/complete" style="display:inline"><button type="submit">Complete (only when every allocation is executed)</button></form>` : ""}
` : ""}
<p><a href="/admin/bi/price-experiments">Price Experiments</a></p>`;
  return { status: 200, html: renderAdminPage({ orgName, title: "Portfolio Budgets", body }) };
}

function pageUrl(budgetId) {
  return `/admin/bi/portfolio${budgetId ? `?budget=${budgetId}` : ""}`;
}

/** POST /admin/bi/portfolio — create a draft budget. */
export async function portfolioCreateRoute(client, orgId, { form, memberId, traceId }) {
  const denied = await denyWithoutPermission(client, orgId, memberId, PERMISSION);
  if (denied) return denied;
  const periodStart = parseTextField(form, "period_start") ?? "";
  const periodEnd = parseTextField(form, "period_end") ?? "";
  const totalMinor = parseIntField(form, "total_minor", { min: 0 });
  const currency = parseTextField(form, "currency") ?? "INR";
  const firstAmount = parseIntField(form, "amount_minor", { min: 0 });
  try {
    if (totalMinor === null) throw new Error("total_minor must be an integer >= 0 in minor units");
    const allocations = firstAmount === null ? [] : [{
      bucket: parseTextField(form, "bucket") ?? "",
      targetId: parseTextField(form, "target_id"),
      amountMinor: firstAmount,
    }];
    const budget = await createPortfolioBudget(client, orgId, { periodStart, periodEnd, totalMinor, currency, allocations });
    await writeAdminAudit(client, { orgId, memberId, entityType: "bi_portfolio_budgets", entityId: budget.id, action: "bi_portfolio_budget_created", details: { period_start: periodStart, period_end: periodEnd, total_minor: totalMinor, currency }, traceId });
    return { status: 303, redirect: pageUrl(budget.id) };
  } catch (err) {
    return portfolioPage(client, orgId, new URL("http://test/admin/bi/portfolio"), { memberId }, err.message);
  }
}

/** POST /admin/bi/portfolio/:id/allocations — add one allocation to a draft. */
export async function portfolioAllocationRoute(client, orgId, { budgetId, form, memberId, traceId }) {
  const denied = await denyWithoutPermission(client, orgId, memberId, PERMISSION);
  if (denied) return denied;
  try {
    const allocation = await setPortfolioAllocation(client, orgId, budgetId, {
      bucket: parseTextField(form, "bucket") ?? "",
      targetId: parseTextField(form, "target_id"),
      amountMinor: parseIntField(form, "amount_minor", { min: 0 }) ?? -1,
    });
    await writeAdminAudit(client, { orgId, memberId, entityType: "bi_portfolio_allocations", entityId: allocation.id, action: "bi_portfolio_allocation_set", details: { budget_id: budgetId, bucket: allocation.bucket, amount_minor: allocation.amount_minor }, traceId });
    return { status: 303, redirect: pageUrl(budgetId) };
  } catch (err) {
    return portfolioPage(client, orgId, new URL(`http://test${pageUrl(budgetId)}`), { memberId }, err.message);
  }
}

/** POST /admin/bi/portfolio/:id/submit */
export async function portfolioSubmitRoute(client, orgId, { budgetId, memberId, traceId }) {
  const denied = await denyWithoutPermission(client, orgId, memberId, PERMISSION);
  if (denied) return denied;
  try {
    const { budget } = await submitPortfolioBudget(client, orgId, budgetId);
    await writeAdminAudit(client, { orgId, memberId, entityType: "bi_portfolio_budgets", entityId: budgetId, action: "bi_portfolio_budget_submitted", details: { total_minor: budget.total_minor }, traceId });
    return { status: 303, redirect: pageUrl(budgetId) };
  } catch (err) {
    return portfolioPage(client, orgId, new URL(`http://test${pageUrl(budgetId)}`), { memberId }, err.message);
  }
}

/** POST /admin/bi/portfolio/:id/decide */
export async function portfolioDecideRoute(client, orgId, { budgetId, form, memberId, traceId }) {
  const denied = await denyWithoutPermission(client, orgId, memberId, PERMISSION);
  if (denied) return denied;
  const decision = parseTextField(form, "decision") ?? "";
  try {
    const budget = await decidePortfolioBudget(client, orgId, budgetId, decision, { decidedBy: "owner" });
    await writeAdminAudit(client, { orgId, memberId, entityType: "bi_portfolio_budgets", entityId: budgetId, action: `bi_portfolio_budget_${decision}`, details: {}, traceId });
    return { status: 303, redirect: pageUrl(budgetId) };
  } catch (err) {
    return portfolioPage(client, orgId, new URL(`http://test${pageUrl(budgetId)}`), { memberId }, err.message);
  }
}

/** POST /admin/bi/portfolio/:id/execute */
export async function portfolioExecuteRoute(client, orgId, { budgetId, memberId, traceId }) {
  const denied = await denyWithoutPermission(client, orgId, memberId, PERMISSION);
  if (denied) return denied;
  try {
    const { execution } = await executePortfolioBudget(client, orgId, budgetId);
    await writeAdminAudit(client, { orgId, memberId, entityType: "bi_portfolio_budgets", entityId: budgetId, action: "bi_portfolio_budget_executed", details: { total_allocated_minor: execution.totalAllocatedMinor, total_expected_minor: execution.totalExpectedContributionMinor }, traceId });
    return { status: 303, redirect: pageUrl(budgetId) };
  } catch (err) {
    return portfolioPage(client, orgId, new URL(`http://test${pageUrl(budgetId)}`), { memberId }, err.message);
  }
}

/** POST /admin/bi/portfolio/:id/complete */
export async function portfolioCompleteRoute(client, orgId, { budgetId, memberId, traceId }) {
  const denied = await denyWithoutPermission(client, orgId, memberId, PERMISSION);
  if (denied) return denied;
  try {
    await completePortfolioBudget(client, orgId, budgetId);
    await writeAdminAudit(client, { orgId, memberId, entityType: "bi_portfolio_budgets", entityId: budgetId, action: "bi_portfolio_budget_completed", details: {}, traceId });
    return { status: 303, redirect: pageUrl(budgetId) };
  } catch (err) {
    return portfolioPage(client, orgId, new URL(`http://test${pageUrl(budgetId)}`), { memberId }, err.message);
  }
}

/** POST /admin/bi/portfolio/:id/cancel */
export async function portfolioCancelRoute(client, orgId, { budgetId, memberId, traceId }) {
  const denied = await denyWithoutPermission(client, orgId, memberId, PERMISSION);
  if (denied) return denied;
  try {
    await cancelPortfolioBudget(client, orgId, budgetId);
    await writeAdminAudit(client, { orgId, memberId, entityType: "bi_portfolio_budgets", entityId: budgetId, action: "bi_portfolio_budget_cancelled", details: {}, traceId });
    return { status: 303, redirect: pageUrl(budgetId) };
  } catch (err) {
    return portfolioPage(client, orgId, new URL(`http://test${pageUrl(budgetId)}`), { memberId }, err.message);
  }
}
