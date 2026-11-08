// @botsteam-commerce/storefront — Wave 0067 (FINAL, Builder D):
// §63 closure status + substitute-proposal admin pages.
//
// INTEGRATOR WIRING (admin.mjs — this file changes neither;
// the coordinator adds the dispatch):
//   import { acceptancePage, acceptanceMarkRoute, substitutesPage, substituteAcceptRoute, substituteRejectRoute, substituteCancelRoute } from "./s67-d-pages.mjs";
//   // handleAdmin POST (CSRF is checked in handleAdmin before
//   // dispatch, exactly as for the 0061 BI routes):
//   //   /admin/acceptance/:id/mark     -> acceptanceMarkRoute
//   //   /admin/substitutes/:id/accept  -> substituteAcceptRoute
//   //   /admin/substitutes/:id/reject  -> substituteRejectRoute
//   //   /admin/substitutes/:id/cancel  -> substituteCancelRoute
//   // handleAdmin GET:
//   //   /admin/acceptance              -> acceptancePage
//   //   /admin/substitutes             -> substitutesPage
//   // + ADMIN_NAV entries: { href: "/admin/acceptance", label: "Acceptance (§63)" },
//   //   { href: "/admin/substitutes", label: "Substitutes" }.
//   // All in a delimited region `// Wave 0067 (Builder D)`.
//
// Permission: acceptance.manage (registered in rbac.mjs).
// Page functions take { memberId }: when the wiring passes one,
// the view permission is enforced; when it does not, the page
// renders (the BI GET pattern — the owner session gate already
// ran). A null memberId on a POST route fails closed (denied).
//
// Honesty rules, enforced here, not just in the engine:
// - The §63 status table shows the status map as recorded; an
//   item is marked "pass" only with test evidence in the note,
//   and a mark never claims a test ran — the note must name it.
// - A substitute decision (accept/reject/cancel) is an owner
//   call recorded in the audit trail with the proposal id and
//   the engine's resulting status; accepting does NOT apply the
//   substitute to the order (applySubstitute is the engine step
//   that rewrites the order, with the refund rules).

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
  ACCEPTANCE_63_ITEMS,
  getAcceptance63Status,
  markAcceptance63Item,
} from "../../../packages/commerce-core/src/acceptance-63.mjs";
import {
  listSubstitutes,
  getSubstitute,
  acceptSubstitute,
  rejectSubstitute,
  cancelSubstitute,
} from "../../../packages/commerce-core/src/substitutes.mjs";

export const S67_D_PERMISSIONS = {
  acceptance: "acceptance.manage",
};

async function gate(client, orgId, memberId, permission) {
  if (memberId === null || memberId === undefined) {
    return { status: 403, html: "<h1>Forbidden</h1>" };
  }
  return denyWithoutPermission(client, orgId, memberId, permission);
}

async function gateView(client, orgId, memberId, permission) {
  if (memberId === null || memberId === undefined) return null;
  return gate(client, orgId, memberId, permission);
}

/** GET /admin/acceptance — the §63 status table: 12 items with status from the status map. */
export async function acceptancePage(client, orgId, url, { memberId = null } = {}, error = null) {
  const denied = await gateView(client, orgId, memberId, S67_D_PERMISSIONS.acceptance);
  if (denied) return denied;
  const orgName = await getOrgName(client, orgId);
  const statusFilter = url.searchParams.get("status") || "";
  const items = getAcceptance63Status().filter((item) => !statusFilter || item.status === statusFilter);
  const counts = ACCEPTANCE_63_ITEMS.reduce((acc, item) => {
    acc[item.status] = (acc[item.status] ?? 0) + 1;
    return acc;
  }, {});
  const body = `
${error ? `<p class="error">${escapeHtml(error)}</p>` : ""}
<h1>Acceptance — §63 Closure</h1>
<p>Twelve closure items from the Master Blueprint §63 acceptance list. An item is "pass" only when its closure test passes with evidence named in the note; "pending" means the test has not passed yet. Marking a status never claims a test ran — the note must name the test.</p>
<p>Pass: <strong>${counts.pass ?? 0}</strong> &middot; Partial: <strong>${counts.partial ?? 0}</strong> &middot; Pending: <strong>${counts.pending ?? 0}</strong></p>
<form method="get" action="/admin/acceptance"><label>Status <select name="status"><option value="">All statuses</option>${["pending", "pass", "partial"].map((s) => `<option value="${s}"${s === statusFilter ? " selected" : ""}>${s}</option>`).join("")}</select></label> <button type="submit">Filter</button></form>
${table(["#", "Item", "Status", "Evidence / note", ""], items.map((item) => [
  escapeHtml(String(item.id)),
  escapeHtml(item.title),
  escapeHtml(item.status),
  escapeHtml(item.note ?? "—"),
  `<form method="post" action="/admin/acceptance/${item.id}/mark" style="display:inline"><select name="status"><option value="pass">pass</option><option value="partial">partial</option><option value="pending">pending</option></select> <input type="text" name="note" placeholder="test evidence, e.g. acceptance-63-1" required> <button type="submit">Mark</button></form>`,
]))}
`;
  return { status: 200, html: renderAdminPage({ orgName, title: "Acceptance (§63)", body }) };
}

/** POST /admin/acceptance/:id/mark — mark one §63 item with a status + evidence note. */
export async function acceptanceMarkRoute(client, orgId, { itemId, status, note, memberId, traceId }) {
  const denied = await gate(client, orgId, memberId, S67_D_PERMISSIONS.acceptance);
  if (denied) return denied;
  try {
    if (!["pass", "partial", "pending"].includes(status)) throw new Error(`Unknown acceptance status: ${status}`);
    if (!note || !String(note).trim()) throw new Error("A §63 mark needs an evidence note naming the test");
    const updated = markAcceptance63Item(Number(itemId), status, String(note).trim());
    await writeAdminAudit(client, { orgId, memberId, entityType: "acceptance_63", entityId: null, action: "acceptance_63_marked", details: { itemId: Number(itemId), status: updated.status, title: updated.title, note: updated.note }, traceId });
    return { status: 303, redirect: "/admin/acceptance" };
  } catch (err) {
    return acceptancePage(client, orgId, { searchParams: new URLSearchParams() }, { memberId }, err.message);
  }
}

/** GET /admin/substitutes — the substitute-proposal queue: proposed/accepted rows with decision actions. */
export async function substitutesPage(client, orgId, url, { memberId = null } = {}, error = null) {
  const denied = await gateView(client, orgId, memberId, S67_D_PERMISSIONS.acceptance);
  if (denied) return denied;
  const orgName = await getOrgName(client, orgId);
  const stores = await getStores(client);
  const status = url.searchParams.get("status") || "";
  const storeId = url.searchParams.get("store") || "";
  const proposals = await listSubstitutes(client, orgId, {
    status: status || undefined,
    storeId: storeId || undefined,
  });
  const body = `
${error ? `<p class="error">${escapeHtml(error)}</p>` : ""}
<h1>Substitute Proposals</h1>
<p>Proposals raised when an ordered variant is out of stock. Accepting a proposal is an owner decision — it does not by itself rewrite the order; the engine's applySubstitute step does that (replacement order at the agreed price, refund of any overcharge, never a double charge). Expired proposals are swept by the scheduler.</p>
<form method="get" action="/admin/substitutes"><label>Store <select name="store"><option value="">All stores</option>${stores.map((s) => `<option value="${s.id}"${s.id === storeId ? " selected" : ""}>${escapeHtml(s.name)}</option>`).join("")}</select></label> <label>Status <select name="status"><option value="">All statuses</option>${["proposed", "accepted", "rejected", "expired", "fulfilled", "cancelled"].map((s) => `<option value="${s}"${s === status ? " selected" : ""}>${s}</option>`).join("")}</select></label> <button type="submit">Filter</button></form>
${table(["Proposal", "Order", "Original variant", "Substitute variant", "Price", "ETA (days)", "Status", ""], proposals.map((p) => [
  escapeHtml(String(p.id)),
  escapeHtml(String(p.orderId)),
  escapeHtml(String(p.originalVariantId)),
  escapeHtml(String(p.substituteVariantId)),
  escapeHtml(String(p.priceMinor)),
  escapeHtml(p.etaDays === null || p.etaDays === undefined ? "—" : String(p.etaDays)),
  escapeHtml(p.status),
  p.status === "proposed"
    ? `<form method="post" action="/admin/substitutes/${p.id}/accept" style="display:inline"><button type="submit">Accept</button></form> <form method="post" action="/admin/substitutes/${p.id}/reject" style="display:inline"><button type="submit">Reject</button></form> <form method="post" action="/admin/substitutes/${p.id}/cancel" style="display:inline"><button type="submit">Cancel</button></form>`
    : p.status === "accepted"
      ? `<form method="post" action="/admin/substitutes/${p.id}/cancel" style="display:inline"><button type="submit">Cancel</button></form>`
      : "",
]))}
<p>Store names: ${stores.map((s) => escapeHtml(s.name)).join(", ") || "no stores yet"}.</p>
`;
  return { status: 200, html: renderAdminPage({ orgName, title: "Substitute Proposals", body }) };
}

async function substituteDecisionRoute(client, orgId, { proposalId, action, memberId, traceId }) {
  const denied = await gate(client, orgId, memberId, S67_D_PERMISSIONS.acceptance);
  if (denied) return denied;
  try {
    const fn = { accept: acceptSubstitute, reject: rejectSubstitute, cancel: cancelSubstitute }[action];
    if (!fn) throw new Error(`Unknown substitute action: ${action}`);
    const updated = await fn(client, orgId, proposalId);
    await writeAdminAudit(client, { orgId, memberId, entityType: "substitute_proposals", entityId: String(proposalId), action: `substitute_${action}ed`, details: { status: updated.status, orderId: updated.order_id }, traceId });
    return { status: 303, redirect: "/admin/substitutes" };
  } catch (err) {
    return substitutesPage(client, orgId, { searchParams: new URLSearchParams() }, { memberId }, err.message);
  }
}

/** POST /admin/substitutes/:id/accept. */
export async function substituteAcceptRoute(client, orgId, args) {
  return substituteDecisionRoute(client, orgId, { ...args, action: "accept" });
}

/** POST /admin/substitutes/:id/reject. */
export async function substituteRejectRoute(client, orgId, args) {
  return substituteDecisionRoute(client, orgId, { ...args, action: "reject" });
}

/** POST /admin/substitutes/:id/cancel. */
export async function substituteCancelRoute(client, orgId, args) {
  return substituteDecisionRoute(client, orgId, { ...args, action: "cancel" });
}

// Re-exported for the coordinator: the page never proposes
// substitutes itself, but the module surface keeps the engine's
// read entry point one import away.
export { getSubstitute };
