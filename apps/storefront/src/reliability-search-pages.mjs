// @botsteam-commerce/storefront — Wave 0066: search analytics admin
// page (read-only).
//
// INTEGRATOR WIRING (admin.mjs / server.mjs — this file changes
// neither; the integrator adds the dispatch):
//   import { searchAnalyticsPage } from "./reliability-search-pages.mjs";
//   // handleAdmin GET:
//   //   /admin/reliability/search        -> searchAnalyticsPage
//   // + ADMIN_NAV entry: { href: "/admin/reliability/search", label: "Search Analytics" }.
//
// Permission: reliability.cdn.manage (read-only page; no POST routes).
// Page functions take { memberId }: when the wiring passes one, the
// view permission is enforced; when it does not, the page renders
// (the BI GET pattern — the owner session gate already ran).
//
// Honesty rule: only consented searches are ever recorded (the
// engine writes a row only when consent=true), so this table shows
// consented queries only — a query without consent is absent, never
// shown as zero.

import { escapeHtml } from "./render.mjs";
import {
  renderAdminPage,
  table,
  getOrgName,
  denyWithoutPermission,
} from "./admin.mjs";
import { listSearchAnalytics } from "../../../packages/commerce-core/src/reliability-search.mjs";

export const RELIABILITY_SEARCH_PERMISSIONS = {
  searchAnalytics: "reliability.cdn.manage",
};

async function gateView(client, orgId, memberId, permission) {
  if (memberId === null || memberId === undefined) return null;
  return denyWithoutPermission(client, orgId, memberId, permission);
}

/** GET /admin/reliability/search — consented search queries, newest first. */
export async function searchAnalyticsPage(client, orgId, url, { memberId = null } = {}, error = null) {
  const denied = await gateView(client, orgId, memberId, RELIABILITY_SEARCH_PERMISSIONS.searchAnalytics);
  if (denied) return denied;
  const orgName = await getOrgName(client, orgId);
  const rows = await listSearchAnalytics(client, orgId, { limit: 50 });
  const body = `
${error ? `<p class="error">${escapeHtml(error)}</p>` : ""}
<h1>Search Analytics</h1>
<p>Recorded search queries with their result counts. Only searches with visitor consent are recorded — a query without consent never appears here.</p>
${table(["Query", "Results", "Searched at"], rows.map((r) => [
  escapeHtml(r.query),
  String(r.resultCount),
  escapeHtml(r.searchedAt ?? ""),
]))}
`;
  return { status: 200, html: renderAdminPage({ orgName, title: "Search Analytics", body }) };
}
