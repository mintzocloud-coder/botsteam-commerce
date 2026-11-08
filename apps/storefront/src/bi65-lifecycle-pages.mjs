// @botsteam-commerce/storefront — Wave 0065, BI Wave 2:
// Product lifecycle + returns-prevention admin pages.
//
// INTEGRATOR WIRING (admin.mjs / server.mjs — this file changes
// neither; the integrator adds the dispatch):
//   import { lifecyclePage, lifecycleActionRequestRoute,
//     lifecycleActionDecideRoute, lifecycleActionExecuteRoute,
//     lifecycleActionCancelRoute, returnsPreventionPage,
//     recommendationDecideRoute } from "./bi65-lifecycle-pages.mjs";
//   // handleAdmin POST (CSRF is checked in handleAdmin before
//   // dispatch, exactly as for the BI routes):
//   //   /admin/bi/lifecycle/actions            -> lifecycleActionRequestRoute(client, orgId, { form, memberId, traceId })
//   //   /admin/bi/lifecycle/actions/:id/approve|reject
//   //     -> lifecycleActionDecideRoute(client, orgId, { actionId, decision, memberId, traceId })
//   //   /admin/bi/lifecycle/actions/:id/execute -> lifecycleActionExecuteRoute(client, orgId, { actionId, memberId, traceId })
//   //   /admin/bi/lifecycle/actions/:id/cancel  -> lifecycleActionCancelRoute(client, orgId, { actionId, memberId, traceId })
//   //   /admin/bi/returns-prevention/:id/accept|dismiss|implement
//   //     -> recommendationDecideRoute(client, orgId, { recommendationId, decision, memberId, traceId })
//   // handleAdmin GET:
//   //   /admin/bi/lifecycle            -> lifecyclePage(client, orgId, url)
//   //   /admin/bi/returns-prevention   -> returnsPreventionPage(client, orgId, url)
//   //   + ADMIN_NAV entries for both pages.
//   // All POST routes are guarded by the bi.manage permission
//   // (denyWithoutPermission, same as the Wave 0061 BI routes).
//
// Honesty rules, enforced here, not just in the engines:
// - Every stage row shows its evidence (the named rule + signals)
//   — a stage is never shown without the reason it was assigned.
// - 'liquidate' / 'return_to_supplier' executions are refused by
//   the engine (no execution path exists); the page says so
//   instead of pretending the action ran.
// - Delist archives the product (status 'archived'); it never
//   deletes anything, and the page says exactly that.
//
// Conventions copied from cx-returns-pages.mjs: helpers
// (renderAdminPage / table / getStores / getOrgName /
// writeAdminAudit / denyWithoutPermission) are imported from
// ./admin.mjs — no local copies. The session + CSRF gates live in
// handleAdmin/server.mjs and run BEFORE dispatch, so these route
// functions assume they are called post-CSRF-check and only
// enforce the RBAC permission themselves.

import { escapeHtml } from "./render.mjs";
import {
  renderAdminPage,
  table,
  getStores,
  getOrgName,
  writeAdminAudit,
  denyWithoutPermission,
} from "./admin.mjs";
import {
  LIFECYCLE_STAGES,
  LIFECYCLE_ACTIONS,
  listLifecycleStages,
  listLifecycleActions,
  requestLifecycleAction,
  decideLifecycleAction,
  executeLifecycleAction,
  cancelLifecycleAction,
} from "../../../packages/commerce-core/src/bi-lifecycle.mjs";
import {
  PREVENTION_RATE_THRESHOLD_BPS,
  MIN_ORDERS_FOR_RECOMMENDATION,
  MIN_RETURNS_FOR_RECOMMENDATION,
  computeReturnRates,
  generatePreventionRecommendations,
  listRecommendations,
  decideRecommendation,
} from "../../../packages/commerce-core/src/bi-returns-prevention.mjs";

async function productNames(client, productIds) {
  const names = new Map();
  if (productIds.length === 0) return names;
  const { rows } = await client.query(
    `SELECT id, name, status FROM products WHERE id = ANY($1::uuid[])`,
    [productIds],
  );
  for (const row of rows) names.set(row.id, { name: row.name, status: row.status });
  return names;
}

function evidenceSummary(evidence) {
  if (!evidence || typeof evidence !== "object") return "—";
  const parts = [];
  if (evidence.rule) parts.push(`rule: ${evidence.rule}`);
  if (evidence.targetStage && evidence.targetStage !== evidence.stage) parts.push(`target: ${evidence.targetStage}`);
  if (evidence.velocityRecent !== undefined && evidence.velocityEarlier !== undefined) {
    parts.push(`velocity ${evidence.velocityEarlier} → ${evidence.velocityRecent} units / half-window`);
  }
  if (evidence.forecastDirection) parts.push(`forecast: ${evidence.forecastDirection}`);
  if (evidence.returnRateBps !== null && evidence.returnRateBps !== undefined) parts.push(`return rate: ${(evidence.returnRateBps / 100).toFixed(1)}%`);
  if (evidence.stockoutRateBps !== null && evidence.stockoutRateBps !== undefined) parts.push(`stockout: ${(evidence.stockoutRateBps / 100).toFixed(1)}%`);
  if (evidence.qualityScore !== null && evidence.qualityScore !== undefined) parts.push(`catalog quality: ${evidence.qualityScore}`);
  if (evidence.note) parts.push(evidence.note);
  return parts.join("; ") || "—";
}

/** GET /admin/bi/lifecycle — stage table with evidence + EOL actions. */
export async function lifecyclePage(client, orgId, url, error = null) {
  const orgName = await getOrgName(client, orgId);
  const stores = await getStores(client);
  const storeId = url.searchParams.get("store") || "";
  const stageFilter = url.searchParams.get("stage") || "";
  const stages = await listLifecycleStages(client, orgId, {
    storeId: storeId || null,
    stage: LIFECYCLE_STAGES.includes(stageFilter) ? stageFilter : null,
  });
  const actions = await listLifecycleActions(client, orgId, { storeId: storeId || null });
  const names = await productNames(client, [...new Set([...stages.map((s) => s.productId), ...actions.map((a) => a.productId)])]);
  const eolProducts = stages.filter((s) => s.stage === "end_of_life");
  const body = `
${error ? `<p class="error">${escapeHtml(error)}</p>` : ""}
<h1>Product Lifecycle</h1>
<p>One stage per product, computed from real signals (sales velocity, demand-forecast trend, stockout rate, return rate, catalog quality). Every row shows the named rule and signals that assigned it — a stage is never shown without its evidence. Stages move forward only (new → growing → mature → declining → end_of_life, with growing → declining and mature → end_of_life shortcuts); there is no backward edge, so a recovering product stays put until the machine allows the next step.</p>
<form method="get" action="/admin/bi/lifecycle"><label>Store <select name="store"><option value="">All stores</option>${stores.map((s) => `<option value="${s.id}"${s.id === storeId ? " selected" : ""}>${escapeHtml(s.name)}</option>`).join("")}</select></label> <label>Stage <select name="stage"><option value="">All stages</option>${LIFECYCLE_STAGES.map((s) => `<option value="${s}"${s === stageFilter ? " selected" : ""}>${escapeHtml(s)}</option>`).join("")}</select></label> <button type="submit">Filter</button></form>
<h2>Stages</h2>
${table(["Product", "Stage", "Evidence", "Assigned"], stages.map((s) => [
  escapeHtml(names.get(s.productId)?.name ?? s.productId),
  escapeHtml(s.stage),
  escapeHtml(evidenceSummary(s.evidence)),
  escapeHtml(new Date(s.assignedAt).toISOString().slice(0, 10)),
]))}
<h2>End-of-life actions</h2>
<p>Actions are requested only for end-of-life products, decided through the existing approval flow, and executed only after approval. Delist archives the product (status 'archived') — it never deletes anything. Liquidate and return-to-supplier have no execution path in the system, so executing them is refused rather than silently done.</p>
${table(["Product", "Action", "Reason", "Status", "Decided by", ""], actions.map((a) => [
  escapeHtml(names.get(a.productId)?.name ?? a.productId),
  escapeHtml(a.action),
  escapeHtml(a.reason),
  escapeHtml(a.status),
  escapeHtml(a.decidedBy ?? "—"),
  a.status === "requested"
    ? `<form method="post" action="/admin/bi/lifecycle/actions/${a.id}/approve" style="display:inline"><button type="submit">Approve</button></form> <form method="post" action="/admin/bi/lifecycle/actions/${a.id}/reject" style="display:inline"><button type="submit">Reject</button></form>`
    : a.status === "approved"
      ? `<form method="post" action="/admin/bi/lifecycle/actions/${a.id}/execute" style="display:inline"><button type="submit">Execute</button></form> <form method="post" action="/admin/bi/lifecycle/actions/${a.id}/cancel" style="display:inline"><button type="submit">Cancel</button></form>`
      : "",
]))}
<h2>Request an end-of-life action</h2>
${eolProducts.length === 0 ? "<p>No products are at end_of_life right now.</p>" : `
<form method="post" action="/admin/bi/lifecycle/actions"><label>Product <select name="product_id">${eolProducts.map((s) => `<option value="${s.productId}">${escapeHtml(names.get(s.productId)?.name ?? s.productId)}</option>`).join("")}</select></label> <label>Store <select name="store_id">${stores.map((s) => `<option value="${s.id}">${escapeHtml(s.name)}</option>`).join("")}</select></label> <label>Action <select name="action">${LIFECYCLE_ACTIONS.map((a) => `<option value="${a}">${escapeHtml(a)}</option>`).join("")}</select></label> <label>Reason <input name="reason" required maxlength="500"></label> <button type="submit">Request action</button></form>`}
<p><a href="/admin/bi/returns-prevention">Returns prevention</a> &middot; <a href="/admin/bi/catalog-quality">Catalog Quality</a></p>`;
  return { status: 200, html: renderAdminPage({ orgName, title: "Product Lifecycle", body }) };
}

/** POST /admin/bi/lifecycle/actions — request an EOL action (form: store_id, product_id, action, reason). */
export async function lifecycleActionRequestRoute(client, orgId, { form, memberId, traceId }) {
  const denied = await denyWithoutPermission(client, orgId, memberId, "bi.manage");
  if (denied) return denied;
  const storeId = (form.get("store_id") ?? "").trim();
  const productId = (form.get("product_id") ?? "").trim();
  const action = (form.get("action") ?? "").trim();
  const reason = (form.get("reason") ?? "").trim();
  try {
    const { action: created } = await requestLifecycleAction(client, orgId, { storeId, productId, action, reason });
    await writeAdminAudit(client, { orgId, memberId, entityType: "bi_lifecycle_actions", entityId: created.id, action: "bi_lifecycle_action_requested", details: { lifecycle_action: action, product_id: productId }, traceId });
    return { status: 303, redirect: "/admin/bi/lifecycle" };
  } catch (err) {
    return lifecyclePage(client, orgId, { searchParams: new URLSearchParams() }, err.message);
  }
}

/** POST /admin/bi/lifecycle/actions/:id/approve|reject — decide via the existing approval flow. */
export async function lifecycleActionDecideRoute(client, orgId, { actionId, decision, memberId, traceId }) {
  const denied = await denyWithoutPermission(client, orgId, memberId, "bi.manage");
  if (denied) return denied;
  if (decision !== "approved" && decision !== "rejected") {
    return lifecyclePage(client, orgId, { searchParams: new URLSearchParams() }, `Unknown lifecycle decision: ${decision}`);
  }
  try {
    const decided = await decideLifecycleAction(client, orgId, actionId, decision, "owner");
    await writeAdminAudit(client, { orgId, memberId, entityType: "bi_lifecycle_actions", entityId: decided.id, action: `bi_lifecycle_action_${decision}`, details: {}, traceId });
    return { status: 303, redirect: "/admin/bi/lifecycle" };
  } catch (err) {
    return lifecyclePage(client, orgId, { searchParams: new URLSearchParams() }, err.message);
  }
}

/** POST /admin/bi/lifecycle/actions/:id/execute — approved actions only; liquidate / return_to_supplier are refused by the engine. */
export async function lifecycleActionExecuteRoute(client, orgId, { actionId, memberId, traceId }) {
  const denied = await denyWithoutPermission(client, orgId, memberId, "bi.manage");
  if (denied) return denied;
  try {
    const executed = await executeLifecycleAction(client, orgId, actionId);
    await writeAdminAudit(client, { orgId, memberId, entityType: "bi_lifecycle_actions", entityId: executed.id, action: "bi_lifecycle_action_executed", details: { product_status: executed.productStatus }, traceId });
    return { status: 303, redirect: "/admin/bi/lifecycle" };
  } catch (err) {
    return lifecyclePage(client, orgId, { searchParams: new URLSearchParams() }, err.message);
  }
}

/** POST /admin/bi/lifecycle/actions/:id/cancel — approved -> cancelled. */
export async function lifecycleActionCancelRoute(client, orgId, { actionId, memberId, traceId }) {
  const denied = await denyWithoutPermission(client, orgId, memberId, "bi.manage");
  if (denied) return denied;
  try {
    const cancelled = await cancelLifecycleAction(client, orgId, actionId);
    await writeAdminAudit(client, { orgId, memberId, entityType: "bi_lifecycle_actions", entityId: cancelled.id, action: "bi_lifecycle_action_cancelled", details: {}, traceId });
    return { status: 303, redirect: "/admin/bi/lifecycle" };
  } catch (err) {
    return lifecyclePage(client, orgId, { searchParams: new URLSearchParams() }, err.message);
  }
}

/** GET /admin/bi/returns-prevention — per-reason rates + recommendations. */
export async function returnsPreventionPage(client, orgId, url, error = null) {
  const orgName = await getOrgName(client, orgId);
  const stores = await getStores(client);
  const storeId = url.searchParams.get("store") || stores[0]?.id || "";
  const status = url.searchParams.get("status") || "";
  let rates = null;
  if (storeId) {
    rates = await computeReturnRates(client, orgId, { storeId });
  }
  const recommendations = await listRecommendations(client, orgId, {
    storeId: storeId || null,
    status: status || null,
  });
  const names = await productNames(client, [...new Set(recommendations.filter((r) => r.productId).map((r) => r.productId))]);
  const rateRows = [];
  if (rates) {
    for (const product of rates.products) {
      for (const r of product.reasons) {
        if (r.returnsCount === 0) continue;
        rateRows.push([
          escapeHtml(product.productId ? (names.get(product.productId)?.name ?? product.productId) : "Store total"),
          escapeHtml(r.label),
          String(r.ordersCount),
          String(r.returnsCount),
          r.rateBps === null ? "—" : `${(r.rateBps / 100).toFixed(1)}%`,
        ]);
      }
    }
  }
  const body = `
${error ? `<p class="error">${escapeHtml(error)}</p>` : ""}
<h1>Returns Prevention</h1>
<p>Per-product, per-reason return rates from real return rows (returns / ordered, in the last 90 days). A recommendation fires only above ${PREVENTION_RATE_THRESHOLD_BPS / 100}% with at least ${MIN_ORDERS_FOR_RECOMMENDATION} orders and ${MIN_RETURNS_FOR_RECOMMENDATION} returns — tiny samples never produce one. Reasons reuse the 8 canonical return reasons; size_fit recommendations also quote the worst size from the sizing report, and not_as_described / defective ones quote negative model-scored sentiment where it applies.</p>
<form method="get" action="/admin/bi/returns-prevention"><label>Store <select name="store"><option value="">All stores</option>${stores.map((s) => `<option value="${s.id}"${s.id === storeId ? " selected" : ""}>${escapeHtml(s.name)}</option>`).join("")}</select></label> <label>Status <select name="status"><option value="">All statuses</option>${["open", "accepted", "dismissed", "implemented"].map((s) => `<option value="${s}"${s === status ? " selected" : ""}>${escapeHtml(s)}</option>`).join("")}</select></label> <button type="submit">Filter</button></form>
<h2>Return rates</h2>
${rateRows.length === 0 ? "<p>No returns in this window.</p>" : table(["Product", "Reason", "Ordered", "Returned", "Rate"], rateRows)}
<h2>Recommendations</h2>
${table(["Product", "Reason", "Rate", "Recommendation", "Status", ""], recommendations.map((r) => [
  escapeHtml(r.productId ? (names.get(r.productId)?.name ?? r.productId) : "Store total"),
  escapeHtml(r.reason),
  `${(r.rateBps / 100).toFixed(1)}% (${r.returnsCount} of ${r.ordersCount})`,
  escapeHtml(r.recommendation),
  escapeHtml(r.status),
  r.status === "open"
    ? `<form method="post" action="/admin/bi/returns-prevention/${r.id}/accept" style="display:inline"><button type="submit">Accept</button></form> <form method="post" action="/admin/bi/returns-prevention/${r.id}/dismiss" style="display:inline"><button type="submit">Dismiss</button></form>`
    : r.status === "accepted"
      ? `<form method="post" action="/admin/bi/returns-prevention/${r.id}/implement" style="display:inline"><button type="submit">Mark implemented</button></form>`
      : "",
]))}
<p><a href="/admin/bi/lifecycle">Product Lifecycle</a> &middot; <a href="/admin/cx/sizing">Sizing report</a></p>`;
  return { status: 200, html: renderAdminPage({ orgName, title: "Returns Prevention", body }) };
}

/** POST /admin/bi/returns-prevention/:id/accept|dismiss|implement. */
export async function recommendationDecideRoute(client, orgId, { recommendationId, decision, memberId, traceId }) {
  const denied = await denyWithoutPermission(client, orgId, memberId, "bi.manage");
  if (denied) return denied;
  const toDecision = { accept: "accepted", dismiss: "dismissed", implement: "implemented" }[decision];
  if (!toDecision) {
    return returnsPreventionPage(client, orgId, { searchParams: new URLSearchParams() }, `Unknown recommendation decision: ${decision}`);
  }
  try {
    const decided = await decideRecommendation(client, orgId, recommendationId, toDecision);
    await writeAdminAudit(client, { orgId, memberId, entityType: "bi_return_recommendations", entityId: decided.id, action: `bi_recommendation_${toDecision}`, details: {}, traceId });
    return { status: 303, redirect: "/admin/bi/returns-prevention" };
  } catch (err) {
    return returnsPreventionPage(client, orgId, { searchParams: new URLSearchParams() }, err.message);
  }
}

/** Re-exported for the integrator: regenerate recommendations for a store (used by the scheduler job page, if wired). */
export { generatePreventionRecommendations };
