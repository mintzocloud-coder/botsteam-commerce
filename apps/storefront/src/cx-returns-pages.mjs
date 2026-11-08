// @botsteam-commerce/storefront — Wave 0062, CX reliability:
// Returns admin pages + the customer /returns page.
//
// INTEGRATOR WIRING (admin.mjs / server.mjs — this file changes
// neither; the integrator adds the dispatch):
//   import { returnsQueuePage, returnDetailPage, returnReasonsPage,
//            returnActionRoute, addReturnReasonRoute,
//            toggleReturnReasonRoute } from "./cx-returns-pages.mjs";
//   import { customerReturnsPage } from "./cx-returns-pages.mjs";
//   // handleAdmin POST (CSRF is checked in handleAdmin before
//   // dispatch, exactly as for the BI routes):
//   //   /admin/cx/returns/:id/approve|reject|receive|complete|cancel
//   //     -> returnActionRoute(client, orgId, { returnId, action, memberId, traceId })
//   //   /admin/cx/returns/reasons          -> addReturnReasonRoute(client, orgId, { form, memberId, traceId })
//   //   /admin/cx/returns/reasons/toggle   -> toggleReturnReasonRoute(client, orgId, { form, memberId, traceId })
//   // handleAdmin GET:
//   //   /admin/cx/returns          -> returnsQueuePage(client, orgId, url)
//   //   /admin/cx/returns/:id      -> returnDetailPage(client, orgId, returnId, url)
//   //   /admin/cx/returns/reasons  -> returnReasonsPage(client, orgId, url)
//   //   + ADMIN_NAV entry { href: "/admin/cx/returns", label: "Returns" }
//   // server.mjs GET /returns (after resolveCustomerSession):
//   //   -> customerReturnsPage(client, store.storeId, session.customer_id)
//
// NOTE on helpers (integrator, Wave 0062): admin.mjs now exports
// renderAdminPage, table, storeFilter, getStores, getOrgName,
// writeAdminAudit and denyWithoutPermission, and this module
// imports them — no local copies. The engine comes from the core
// package index. escapeHtml lives in ./render.mjs.

import { escapeHtml } from "./render.mjs";
import {
  renderAdminPage,
  table,
  storeFilter,
  getStores,
  getOrgName,
  writeAdminAudit,
  denyWithoutPermission,
} from "./admin.mjs";
import {
  getOrSeedReturnReasons,
  listReturnReasons,
  addReturnReason,
  setReturnReasonEnabled,
  transitionReturn,
  listReturns,
  getReturn,
  getReturnRates,
  listCustomerReturns,
  RETURN_STATUSES,
} from "@botsteam-commerce/commerce-core";

const ACTION_TO_STATUS = {
  approve: "approved",
  reject: "rejected",
  receive: "received",
  complete: "completed",
  cancel: "cancelled",
};

/** GET /admin/cx/returns — the owner queue, newest first, with per-reason rates from real rows. */
export async function returnsQueuePage(client, orgId, url, error = null) {
  const orgName = await getOrgName(client, orgId);
  const stores = await getStores(client);
  const storeId = url.searchParams.get("store") || "";
  const status = url.searchParams.get("status") || "";
  const from = url.searchParams.get("from") || "";
  const to = url.searchParams.get("to") || "";
  const returns = await listReturns(client, orgId, {
    storeId: storeId || null,
    status: status || null,
  });
  const rates = await getReturnRates(client, orgId, {
    storeId: storeId || null,
    from: from || null,
    to: to || null,
  });
  const body = `
${error ? `<p class="error">${escapeHtml(error)}</p>` : ""}
<h1>Returns</h1>
<p>Return requests (RMA) across the org, newest first. Refunds for a return are processed through the existing refunds flow — this queue records no money itself. Receiving a return does not change stock: there is no label provider and no restock automation in this wave.</p>
<form method="get" action="/admin/cx/returns"><label>Store <select name="store"><option value="">All stores</option>${stores.map((s) => `<option value="${s.id}"${s.id === storeId ? " selected" : ""}>${escapeHtml(s.name)}</option>`).join("")}</select></label> <label>Status <select name="status"><option value="">All statuses</option>${RETURN_STATUSES.map((s) => `<option value="${s}"${s === status ? " selected" : ""}>${escapeHtml(s)}</option>`).join("")}</select></label> <label>From <input type="date" name="from" value="${escapeHtml(from)}"></label> <label>To <input type="date" name="to" value="${escapeHtml(to)}"></label> <button type="submit">Filter</button></form>
<h2>Returns by reason</h2>
<p>${rates.total === 0 ? "No returns in this window." : `Returns in this window: <strong>${rates.total}</strong>. Shares are counts over real return rows only.`}</p>
${table(["Reason", "Returns", "Share"], rates.rates.map((r) => [
  escapeHtml(r.label),
  String(r.count),
  rates.total === 0 ? "—" : `${(r.share * 100).toFixed(1)}%`,
]))}
<h2>Queue</h2>
${table(["RMA", "Order", "Customer", "Reason", "Status", "Requested", ""], returns.map((r) => [
  escapeHtml(r.rmaNumber ?? "—"),
  `<a href="/admin/orders">${escapeHtml(r.orderNumber ?? "")}</a>`,
  escapeHtml(r.customerEmail ?? r.customerName ?? "—"),
  escapeHtml(r.reasonKey ?? "unrecorded"),
  escapeHtml(r.status),
  escapeHtml(new Date(r.createdAt).toISOString().slice(0, 10)),
  `<a href="/admin/cx/returns/${r.id}">Detail</a>`,
]))}
<p><a href="/admin/cx/returns/reasons">Return reasons</a> &middot; <a href="/admin/refunds">Refunds</a></p>`;
  return { status: 200, html: renderAdminPage({ orgName, title: "Returns", body }) };
}

/** GET /admin/cx/returns/:id — one return with its per-line breakdown and refunds. */
export async function returnDetailPage(client, orgId, returnId, url, error = null) {
  const orgName = await getOrgName(client, orgId);
  const detail = await getReturn(client, orgId, returnId);
  if (!detail) {
    return { status: 404, html: renderAdminPage({ orgName, title: "Return not found", body: "<p>This return does not exist in your org.</p>" }) };
  }
  const nextActions = {
    requested: ["approve", "reject", "cancel"],
    approved: ["receive", "cancel"],
    received: ["complete"],
    rejected: [],
    completed: [],
    cancelled: [],
  }[detail.status] ?? [];
  const body = `
${error ? `<p class="error">${escapeHtml(error)}</p>` : ""}
<h1>Return ${escapeHtml(detail.rmaNumber ?? "")}</h1>
<p>Order: <strong>${escapeHtml(detail.orderNumber ?? "")}</strong> &middot; Customer: ${escapeHtml(detail.customerEmail ?? detail.customerName ?? "—")} &middot; Status: <strong>${escapeHtml(detail.status)}</strong> &middot; Reason: ${escapeHtml(detail.reasonKey ?? "unrecorded")} — ${escapeHtml(detail.reason)}</p>
<p>Requested ${escapeHtml(new Date(detail.createdAt).toISOString().slice(0, 10))} by ${escapeHtml(detail.requestedBy ?? "—")}.</p>
<h2>Lines</h2>
${detail.lines.length === 0
  ? "<p>Whole-order return — no per-line breakdown was given.</p>"
  : table(["Product", "SKU", "Returned", "Ordered", "Unit price", "Reason"], detail.lines.map((l) => [
      escapeHtml(l.product_name ?? ""),
      escapeHtml(l.sku ?? ""),
      String(l.quantity),
      String(l.ordered_quantity),
      `${l.unit_price_minor} ${escapeHtml(l.currency ?? "")}`,
      escapeHtml(l.reason_key ?? "—"),
    ]))}
<h2>Refunds</h2>
${detail.refunds.length === 0
  ? "<p>No refund recorded for this return yet — refunds go through the refunds flow, not this queue.</p>"
  : table(["Amount", "Currency", "Status", "Date"], detail.refunds.map((r) => [
      String(r.amount_minor),
      escapeHtml(r.currency),
      escapeHtml(r.status),
      escapeHtml(new Date(r.created_at).toISOString().slice(0, 10)),
    ]))}
${nextActions.length === 0
  ? "<p>No further transitions from this status.</p>"
  : `<h2>Actions</h2><p>${nextActions.map((a) => `<form method="post" action="/admin/cx/returns/${detail.id}/${a}" style="display:inline"><button type="submit">${escapeHtml(a[0].toUpperCase() + a.slice(1))}</button></form>`).join(" ")}</p>`}
<p>Receiving a return does not change stock — there is no restock automation in this wave.</p>
<p><a href="/admin/cx/returns">Back to the returns queue</a></p>`;
  return { status: 200, html: renderAdminPage({ orgName, title: `Return ${detail.rmaNumber ?? ""}`, body }) };
}

/** GET /admin/cx/returns/reasons — the owner-manageable reason taxonomy. */
export async function returnReasonsPage(client, orgId, url, error = null) {
  const orgName = await getOrgName(client, orgId);
  await getOrSeedReturnReasons(client, orgId);
  const reasons = await listReturnReasons(client, orgId);
  const body = `
${error ? `<p class="error">${escapeHtml(error)}</p>` : ""}
<h1>Return reasons</h1>
<p>The reason taxonomy customers pick from when requesting a return. The 8 canonical reasons are seeded on first use; owners can add their own (lowercase snake_case keys) or disable ones they no longer want. Disabling a reason does not rewrite past returns — they keep their recorded key.</p>
${table(["Key", "Label", "Enabled", ""], reasons.map((r) => [
  escapeHtml(r.reasonKey),
  escapeHtml(r.label),
  r.enabled ? "yes" : "no",
  `<form method="post" action="/admin/cx/returns/reasons/toggle" style="display:inline"><input type="hidden" name="reason_key" value="${escapeHtml(r.reasonKey)}"><input type="hidden" name="enabled" value="${r.enabled ? "0" : "1"}"><button type="submit">${r.enabled ? "Disable" : "Enable"}</button></form>`,
]))}
<h2>Add a reason</h2>
<form method="post" action="/admin/cx/returns/reasons"><label>Key (lowercase snake_case) <input name="reason_key" required></label> <label>Label <input name="label" required></label> <button type="submit">Add reason</button></form>
<p><a href="/admin/cx/returns">Back to the returns queue</a></p>`;
  return { status: 200, html: renderAdminPage({ orgName, title: "Return reasons", body }) };
}

/** POST /admin/cx/returns/:id/:action — approve / reject / receive / complete / cancel. */
export async function returnActionRoute(client, orgId, { returnId, action, memberId, traceId }) {
  const denied = await denyWithoutPermission(client, orgId, memberId, "cx.returns.manage");
  if (denied) return denied;
  const toStatus = ACTION_TO_STATUS[action];
  if (!toStatus) return returnDetailPage(client, orgId, returnId, { searchParams: new URLSearchParams() }, `Unknown return action: ${action}`);
  try {
    const updated = await transitionReturn(client, orgId, returnId, toStatus, { memberId });
    await writeAdminAudit(client, { orgId, memberId, entityType: "return_requests", entityId: returnId, action: `cx_return_${action}`, details: { to_status: toStatus }, traceId });
    return { status: 303, redirect: `/admin/cx/returns/${updated.id}` };
  } catch (err) {
    if (err.code === "invalid_transition") {
      return returnDetailPage(client, orgId, returnId, { searchParams: new URLSearchParams() }, err.message);
    }
    return returnDetailPage(client, orgId, returnId, { searchParams: new URLSearchParams() }, err.message);
  }
}

/** POST /admin/cx/returns/reasons — add one reason (form: reason_key, label). */
export async function addReturnReasonRoute(client, orgId, { form, memberId, traceId }) {
  const denied = await denyWithoutPermission(client, orgId, memberId, "cx.returns.manage");
  if (denied) return denied;
  const reasonKey = (form.get("reason_key") ?? "").trim();
  const label = (form.get("label") ?? "").trim();
  try {
    const reason = await addReturnReason(client, orgId, { reasonKey, label });
    await writeAdminAudit(client, { orgId, memberId, entityType: "cx_return_reasons", entityId: reason.id, action: "cx_return_reason_added", details: { reason_key: reasonKey, label }, traceId });
    return { status: 303, redirect: "/admin/cx/returns/reasons" };
  } catch (err) {
    return returnReasonsPage(client, orgId, { searchParams: new URLSearchParams() }, err.message);
  }
}

/** POST /admin/cx/returns/reasons/toggle — enable/disable one reason (form: reason_key, enabled 1/0). */
export async function toggleReturnReasonRoute(client, orgId, { form, memberId, traceId }) {
  const denied = await denyWithoutPermission(client, orgId, memberId, "cx.returns.manage");
  if (denied) return denied;
  const reasonKey = (form.get("reason_key") ?? "").trim();
  const enabled = form.get("enabled") !== "0";
  try {
    const reason = await setReturnReasonEnabled(client, orgId, reasonKey, enabled);
    await writeAdminAudit(client, { orgId, memberId, entityType: "cx_return_reasons", entityId: reason.id, action: "cx_return_reason_toggled", details: { reason_key: reasonKey, enabled }, traceId });
    return { status: 303, redirect: "/admin/cx/returns/reasons" };
  } catch (err) {
    return returnReasonsPage(client, orgId, { searchParams: new URLSearchParams() }, err.message);
  }
}

/**
 * GET /returns — the signed-in customer's own return requests
 * (standalone customer page, not an admin page). The integrator
 * wires it in server.mjs after resolveCustomerSession, passing
 * the store + customer from the session. Lists RMA, status and
 * an order link per return; a customer sees only their own.
 */
export async function customerReturnsPage(client, storeId, customerId) {
  const { rows: [store] } = await client.query("SELECT name FROM stores WHERE id = $1", [storeId]);
  const returns = await listCustomerReturns(client, storeId, customerId);
  const rows = returns.map((r) => `<tr><td>${escapeHtml(r.rmaNumber ?? "—")}</td><td><a href="/account/orders/${r.orderId}">${escapeHtml(r.orderNumber ?? "")}</a></td><td>${escapeHtml(r.status)}</td><td>${escapeHtml(r.reasonKey ?? "unrecorded")}</td><td>${escapeHtml(new Date(r.createdAt).toISOString().slice(0, 10))}</td></tr>`).join("");
  const body = returns.length === 0
    ? "<p>You have no returns yet.</p>"
    : `<table><thead><tr><th>RMA</th><th>Order</th><th>Status</th><th>Reason</th><th>Requested</th></tr></thead><tbody>${rows}</tbody></table>`;
  return {
    status: 200,
    html: `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>My returns — ${escapeHtml(store?.name ?? "Store")}</title></head>
<body>
<header><h1>My returns</h1></header>
<main>${body}<p><a href="/account">Back to my account</a></p></main>
</body>
</html>`,
  };
}

export { storeFilter, getStores };
