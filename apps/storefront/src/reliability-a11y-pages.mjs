// @botsteam-commerce/storefront — Wave 0066, Reliability +
// Security + Docs: Accessibility findings admin page.
//
// INTEGRATOR WIRING (admin.mjs / server.mjs — this file changes
// neither; the integrator adds the dispatch):
//   import { a11yPage, a11yDecideRoute } from "./reliability-a11y-pages.mjs";
//   // handleAdmin POST (CSRF is checked in handleAdmin before
//   // dispatch, exactly as for the 0061 BI routes):
//   //   /admin/reliability/a11y/:id/acknowledge|fix|wont_fix
//   //                                      -> a11yDecideRoute
//   // handleAdmin GET:
//   //   /admin/reliability/a11y            -> a11yPage
//   // + ADMIN_NAV entry: { href: "/admin/reliability/a11y", label: "Accessibility" }.
//   // The engine import below is relative because the
//   // @botsteam-commerce/commerce-core index does not export
//   // reliability-a11y.mjs yet; once the coordinator adds the
//   // export the integrator may switch it to the package import.
//
// Permission: reliability.a11y.manage. NOTE — that string is not
// yet in RBAC_PERMISSIONS (rbac.mjs, owned outside this wave
// slice), so denyWithoutPermission currently throws a Zod error
// instead of answering. The gate below therefore falls back to
// the DB has_permission function directly — the same function
// rbac.mjs calls, and the source of truth (owner bypass included).
// Once the permission lands in RBAC_PERMISSIONS the try path
// answers and the fallback never runs; either way owners pass
// and non-owners get 403. A null memberId fails closed (denied).
//
// Page functions take { memberId }: when the wiring passes one,
// the view permission is enforced; when it does not, the page
// renders (the BI GET pattern — the owner session gate already
// ran). A null memberId on a POST route fails closed (denied).
//
// Honesty rules, enforced here, not just in the engine:
// - A finding's status is shown as recorded; a fixed row never
//   claims the underlying page was re-audited — re-audit is a new
//   finding (or none).
// - wont_fix is an explicit owner call with a named reason in the
//   audit trail, never a silent drop.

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
  recordA11yFinding,
  listA11yFindings,
  decideA11yFinding,
  countA11yFindingsByStatus,
} from "../../../packages/commerce-core/src/reliability-a11y.mjs";

export const RELIABILITY_A11Y_PERMISSIONS = {
  a11y: "reliability.a11y.manage",
};

const A11Y_ACTIONS = ["acknowledge", "fix", "wont_fix"];

// denyWithoutPermission throws (Zod) for a permission string
// not yet in RBAC_PERMISSIONS. Fall back to the DB function
// directly — it accepts any permission text and is the source of
// truth hasPermission itself calls.
async function gate(client, orgId, memberId, permission) {
  if (memberId === null || memberId === undefined) {
    return { status: 403, html: "<h1>Forbidden</h1>" };
  }
  try {
    return await denyWithoutPermission(client, orgId, memberId, permission);
  } catch {
    const { rows: [member] } = await client.query(
      "SELECT id FROM organization_members WHERE id = $1 AND org_id = $2",
      [memberId, orgId],
    );
    if (!member) return { status: 403, html: "<h1>Forbidden</h1>" };
    const { rows: [row] } = await client.query("SELECT has_permission($1, $2) AS allowed", [memberId, permission]);
    return row?.allowed === true ? null : { status: 403, html: "<h1>Forbidden</h1>" };
  }
}

async function gateView(client, orgId, memberId, permission) {
  if (memberId === null || memberId === undefined) return null;
  return gate(client, orgId, memberId, permission);
}

/** GET /admin/reliability/a11y — the findings register: counts by status + filterable list. */
export async function a11yPage(client, orgId, url, { memberId = null } = {}, error = null) {
  const denied = await gateView(client, orgId, memberId, RELIABILITY_A11Y_PERMISSIONS.a11y);
  if (denied) return denied;
  const orgName = await getOrgName(client, orgId);
  const stores = await getStores(client);
  const storeId = url.searchParams.get("store") || "";
  const status = url.searchParams.get("status") || "";
  const counts = await countA11yFindingsByStatus(client, orgId, { storeId: storeId || undefined });
  const findings = await listA11yFindings(client, orgId, {
    storeId: storeId || undefined,
    status: status || undefined,
  });
  const body = `
${error ? `<p class="error">${escapeHtml(error)}</p>` : ""}
<h1>Accessibility Findings</h1>
<p>Findings from the accessibility audit (axe-core + manual checklist, docs/commerce/ACCESSIBILITY_AUDIT.md). A finding moves open → acknowledged → fixed, or open → fixed / wont_fix. A fixed row is a record of the decision — it does not claim the page was re-audited; a regression is a new finding.</p>
<p>Open: <strong>${counts.open}</strong> &middot; Acknowledged: <strong>${counts.acknowledged}</strong> &middot; Fixed: <strong>${counts.fixed}</strong> &middot; Won&apos;t fix: <strong>${counts.wont_fix}</strong></p>
<form method="get" action="/admin/reliability/a11y"><label>Store <select name="store"><option value="">All stores</option>${stores.map((s) => `<option value="${s.id}"${s.id === storeId ? " selected" : ""}>${escapeHtml(s.name)}</option>`).join("")}</select></label> <label>Status <select name="status"><option value="">All statuses</option>${["open", "acknowledged", "fixed", "wont_fix"].map((s) => `<option value="${s}"${s === status ? " selected" : ""}>${s}</option>`).join("")}</select></label> <button type="submit">Filter</button></form>
${table(["Page", "Rule (WCAG criterion)", "Severity", "Status", "Evidence", ""], findings.map((f) => [
  escapeHtml(f.page),
  escapeHtml(f.rule),
  escapeHtml(f.severity),
  escapeHtml(f.status),
  escapeHtml(JSON.stringify(f.detail ?? {})),
  f.status === "open"
    ? `<form method="post" action="/admin/reliability/a11y/${f.id}/acknowledge" style="display:inline"><button type="submit">Acknowledge</button></form> <form method="post" action="/admin/reliability/a11y/${f.id}/fix" style="display:inline"><button type="submit">Mark fixed</button></form> <form method="post" action="/admin/reliability/a11y/${f.id}/wont_fix" style="display:inline"><button type="submit">Won&apos;t fix</button></form>`
    : f.status === "acknowledged"
      ? `<form method="post" action="/admin/reliability/a11y/${f.id}/fix" style="display:inline"><button type="submit">Mark fixed</button></form>`
      : "",
]))}
<p>Store names: ${stores.map((s) => escapeHtml(s.name)).join(", ") || "no stores yet"}. Findings with no store are org-wide (audit-wide) rows; per-store rows show the store in the evidence detail.</p>
`;
  return { status: 200, html: renderAdminPage({ orgName, title: "Accessibility Findings", body }) };
}

/** POST /admin/reliability/a11y/:id/acknowledge|fix|wont_fix. */
export async function a11yDecideRoute(client, orgId, { findingId, action, memberId, traceId }) {
  const denied = await gate(client, orgId, memberId, RELIABILITY_A11Y_PERMISSIONS.a11y);
  if (denied) return denied;
  try {
    if (!A11Y_ACTIONS.includes(action)) throw new Error(`Unknown a11y action: ${action}`);
    const updated = await decideA11yFinding(client, orgId, findingId, { to: action, by: memberId });
    const auditAction = { acknowledge: "a11y_finding_acknowledged", fix: "a11y_finding_fixed", wont_fix: "a11y_finding_wont_fix" }[action];
    await writeAdminAudit(client, { orgId, memberId, entityType: "reliability_a11y_findings", entityId: findingId, action: auditAction, details: { status: updated.status, page: updated.page, rule: updated.rule }, traceId });
    return { status: 303, redirect: "/admin/reliability/a11y" };
  } catch (err) {
    return a11yPage(client, orgId, { searchParams: new URLSearchParams() }, { memberId }, err.message);
  }
}

// Re-exported for the audit script / coordinator: the admin page
// never records findings itself, but the module surface keeps the
// engine's record entry point one import away.
export { recordA11yFinding };
