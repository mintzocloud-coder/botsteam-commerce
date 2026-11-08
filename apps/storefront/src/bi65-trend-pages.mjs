// @botsteam-commerce/storefront — Wave 0065, BI Wave 2:
// Internal-demand trend signals admin page.
//
// INTEGRATOR WIRING (admin.mjs / server.mjs — this file changes
// neither; the integrator adds the dispatch):
//   import { trendsPage, trendsRecomputeRoute } from "./bi65-trend-pages.mjs";
//   // handleAdmin POST (CSRF is checked in handleAdmin before
//   // dispatch, exactly as for the 0061 BI routes):
//   //   /admin/bi/trends/recompute -> trendsRecomputeRoute
//   // handleAdmin GET:
//   //   /admin/bi/trends (?store=<id>&kind=<kind>&date=<YYYY-MM-DD>)
//   // + ADMIN_NAV entry: { href: "/admin/bi/trends", label: "Trends" }.
//
// Conventions copied from cx-experience-pages.mjs: helpers
// (renderAdminPage / table / getStores / getOrgName /
// writeAdminAudit / denyWithoutPermission) are imported from
// ./admin.mjs — no local copies. The session + CSRF gates live in
// handleAdmin/server.mjs and run BEFORE dispatch, so — exactly
// like the 0061 BI routes — these route functions assume they are
// called post-CSRF-check and only enforce the RBAC permission
// themselves.
//
// Permission (existing, RBAC_PERMISSIONS): bi.manage. Page
// functions take { memberId }: when the wiring passes one, the
// view permission is enforced; when it does not, the page
// renders (the BI GET pattern — the owner session gate already
// ran). A null memberId on a POST route fails closed (denied).
//
// Honesty, enforced here, not just in the engine: every signal
// on this page is labelled an internal-demand signal, never
// market truth. Search-term signals are org-wide (analytics_facts
// carries no store); category signals are per-store.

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
  TREND_LABEL,
  computeTrendSignals,
  listTrendSignals,
} from "../../../packages/commerce-core/src/bi-trend.mjs";

export const BI65_PERMISSION = "bi.manage";
export const TRENDS_PERMISSION = "bi.manage";

function biLinks() {
  return `<p><a href="/admin/bi/incubator">Incubator</a> &middot; <a href="/admin/bi/trends">Trends</a> &middot; <a href="/admin/bi/market-expansion">Market Expansion</a></p>`;
}

async function gateView(client, orgId, memberId, permission) {
  if (memberId === null || memberId === undefined) return null;
  return denyWithoutPermission(client, orgId, memberId, permission);
}

function errorBlock(error) {
  return error ? `<p class="error">${escapeHtml(error)}</p>` : "";
}

/** GET /admin/bi/trends — signals table by kind, with direction / velocity and the internal-demand label. */
export async function trendsPage(client, orgId, url, { memberId = null } = {}, error = null) {
  const denied = await gateView(client, orgId, memberId, BI65_PERMISSION);
  if (denied) return denied;
  const orgName = await getOrgName(client, orgId);
  const stores = await getStores(client);
  const storeId = url.searchParams.get("store") || stores[0]?.id || "";
  const kind = url.searchParams.get("kind") || "";
  const date = url.searchParams.get("date") || "";
  const dateValid = /^\d{4}-\d{2}-\d{2}$/.test(date) && !Number.isNaN(Date.parse(`${date}T00:00:00Z`));
  const storeName = new Map(stores.map((s) => [s.id, s.name]));
  const all = await listTrendSignals(client, orgId, {
    kind: kind || null,
    from: dateValid ? date : null,
    to: dateValid ? date : null,
    limit: 100,
  });
  // A store filter shows that store's category signals plus the
  // org-wide search signals (store_id NULL) — search events carry
  // no store, so they belong to every store's view, not one.
  const signals = storeId ? all.filter((s) => s.storeId === storeId || s.storeId === null) : all;
  const today = new Date().toISOString().slice(0, 10);
  const body = `
${errorBlock(error)}
<h1>Trends</h1>
<p>Every row below is an ${escapeHtml(TREND_LABEL)} — what this store's own buyers searched for and bought. It is <strong>not market truth</strong>: no external trend source exists and no scraping is done. Score is today's internal-demand count; velocity is today minus the trailing 7-day daily mean; direction follows the sign of the velocity. Signals below a sample of 5 are not emitted at all (unknown, not zero). Search-term signals are org-wide; category signals are per-store.</p>
${biLinks()}
<form method="get" action="/admin/bi/trends"><label>Store <select name="store"><option value="">All stores</option>${stores.map((s) => `<option value="${s.id}"${s.id === storeId ? " selected" : ""}>${escapeHtml(s.name)}</option>`).join("")}</select></label> <label>Kind <select name="kind"><option value="">All kinds</option>${["search_term", "category"].map((k) => `<option value="${k}"${k === kind ? " selected" : ""}>${escapeHtml(k)}</option>`).join("")}</select></label> <label>Date <input type="date" name="date" value="${escapeHtml(date)}"></label> <button type="submit">Filter</button></form>
<h2>Recompute</h2>
<form method="post" action="/admin/bi/trends/recompute"><label>Store <select name="store_id">${stores.map((s) => `<option value="${s.id}"${s.id === storeId ? " selected" : ""}>${escapeHtml(s.name)}</option>`).join("")}</select></label> <label>Date <input type="date" name="date" value="${escapeHtml(date || today)}" required></label> <button type="submit">Recompute signals for this store and day</button></form>
<h2>Signals</h2>
${table(["Date", "Kind", "Term", "Score (today)", "Direction", "Velocity", "Sample", "Scope"], signals.map((s) => [
  escapeHtml(s.signalDate),
  escapeHtml(s.kind),
  escapeHtml(s.term),
  String(s.score),
  escapeHtml(s.direction),
  String(s.velocity),
  String(s.sampleSize),
  s.storeId === null ? "org-wide" : escapeHtml(storeName.get(s.storeId) ?? s.storeId.slice(0, 8)),
]))}`;
  return { status: 200, html: renderAdminPage({ orgName, title: "Trends", body }) };
}

/** POST /admin/bi/trends/recompute — recompute one store/day of signals. */
export async function trendsRecomputeRoute(client, orgId, { form, memberId, traceId }) {
  const denied = await denyWithoutPermission(client, orgId, memberId, BI65_PERMISSION);
  if (denied) return denied;
  const storeId = (form.get("store_id") ?? "").trim();
  const date = (form.get("date") ?? "").trim();
  try {
    const result = await computeTrendSignals(client, orgId, { storeId, date });
    await writeAdminAudit(client, { orgId, memberId, entityType: "bi_trend_signals", entityId: storeId, action: "bi_trends_recomputed", details: { storeId, date, signals: result.signals.length, skippedBelowMinimum: result.skippedBelowMinimum.length }, traceId });
    return { status: 303, redirect: `/admin/bi/trends?store=${storeId}&date=${date}` };
  } catch (err) {
    return trendsPage(client, orgId, { searchParams: new URLSearchParams({ store: storeId, date }) }, { memberId }, err.message);
  }
}
