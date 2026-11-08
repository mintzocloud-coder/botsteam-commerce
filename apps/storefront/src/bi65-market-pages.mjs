// @botsteam-commerce/storefront — Wave 0065, BI Wave 2:
// Market-expansion ranking admin page.
//
// INTEGRATOR WIRING (admin.mjs / server.mjs — this file changes
// neither; the integrator adds the dispatch):
//   import { marketExpansionPage, marketRecomputeRoute } from "./bi65-market-pages.mjs";
//   // handleAdmin POST (CSRF is checked in handleAdmin before
//   // dispatch, exactly as for the 0061 BI routes):
//   //   /admin/bi/market-expansion/recompute -> marketRecomputeRoute
//   // handleAdmin GET:
//   //   /admin/bi/market-expansion (?store=<id>&product=<id>&date=<YYYY-MM-DD>)
//   // + ADMIN_NAV entry: { href: "/admin/bi/market-expansion", label: "Market Expansion" }.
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
// Honesty, enforced here, not just in the engine: the ranking
// reuses evaluateProductMarket (no second scorer); the checklist
// shows real rows (a missing rule is unchecked, never claimed);
// payment eligibility is store-level — the test PSP publishes no
// per-country support list, so country-specific payment
// eligibility is unknown, not claimed.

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
  MARKET_CHECKLIST_KEYS,
  rankMarkets,
  listMarketRankings,
} from "../../../packages/commerce-core/src/bi-market-expansion.mjs";

export const BI65_PERMISSION = "bi.manage";
export const MARKET_PERMISSION = "bi.manage";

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

function checkCell(check) {
  if (!check) return "—";
  if (check.pass) return "✓ yes";
  const reason = check.evidence?.reason ?? "";
  const unpublished = check.evidence?.unpublished;
  const detail = unpublished ? ` (unpublished: ${unpublished.join(", ")})` : reason ? ` (${reason})` : "";
  return `✗ no${detail}`;
}

/** GET /admin/bi/market-expansion — ranked table + per-market checklist status. */
export async function marketExpansionPage(client, orgId, url, { memberId = null } = {}, error = null) {
  const denied = await gateView(client, orgId, memberId, BI65_PERMISSION);
  if (denied) return denied;
  const orgName = await getOrgName(client, orgId);
  const stores = await getStores(client);
  const storeId = url.searchParams.get("store") || stores[0]?.id || "";
  const productId = url.searchParams.get("product") || "";
  const date = url.searchParams.get("date") || "";
  const dateValid = /^\d{4}-\d{2}-\d{2}$/.test(date) && !Number.isNaN(Date.parse(`${date}T00:00:00Z`));
  const { rows: products } = storeId
    ? await client.query("SELECT id, name FROM products WHERE store_id = $1 ORDER BY name", [storeId])
    : { rows: [] };
  const pickedProductId = productId || products[0]?.id || "";
  const rankings = pickedProductId
    ? await listMarketRankings(client, orgId, { productId: pickedProductId, rankingDate: dateValid ? date : null, limit: 100 })
    : [];
  const today = new Date().toISOString().slice(0, 10);
  const body = `
${errorBlock(error)}
<h1>Market Expansion</h1>
<p>Cross-country ranking for one product, reusing evaluateProductMarket (one call per candidate country — no second scorer). Candidate countries come from the store's own country plus its shipping/tax rule countries, never a hardcoded world list. Each market's checklist is a real check: a missing rule shows unchecked, never claimed. Payment eligibility is store-level — the test PSP publishes no per-country support list, so country-specific payment eligibility is unknown, not claimed. A country whose evaluation recommends no selling model is skipped, never scored zero.</p>
${biLinks()}
<form method="get" action="/admin/bi/market-expansion"><label>Store <select name="store"><option value="">— pick a store —</option>${stores.map((s) => `<option value="${s.id}"${s.id === storeId ? " selected" : ""}>${escapeHtml(s.name)}</option>`).join("")}</select></label> <label>Product <select name="product"><option value="">— pick a product —</option>${products.map((p) => `<option value="${p.id}"${p.id === pickedProductId ? " selected" : ""}>${escapeHtml(p.name)}</option>`).join("")}</select></label> <label>Date <input type="date" name="date" value="${escapeHtml(date)}"></label> <button type="submit">Show</button></form>
${pickedProductId ? `
<h2>Recompute</h2>
<form method="post" action="/admin/bi/market-expansion/recompute"><input type="hidden" name="store_id" value="${escapeHtml(storeId)}"><input type="hidden" name="product_id" value="${escapeHtml(pickedProductId)}"> <label>Date <input type="date" name="date" value="${escapeHtml(date || today)}" required></label> <button type="submit">Rank markets for this product and day</button></form>
<h2>Ranked markets</h2>
${table(["Rank", "Country", "Score (minor / unit)", "Recommended model", "Ready", "Payment", "Shipping", "Tax", "Policy", "Supplier"], rankings.map((r) => [
  String(r.rank),
  escapeHtml(r.country),
  String(r.score),
  escapeHtml(r.readiness.recommendedModel ?? "—"),
  r.readiness.ready ? "✓ ready" : "✗ not ready",
  ...MARKET_CHECKLIST_KEYS.map((key) => checkCell(r.checklist[key])),
]))}` : "<p>Pick a store and a product to see its market ranking.</p>"}`;
  return { status: 200, html: renderAdminPage({ orgName, title: "Market Expansion", body }) };
}

/** POST /admin/bi/market-expansion/recompute — rank markets for one product/day. */
export async function marketRecomputeRoute(client, orgId, { form, memberId, traceId }) {
  const denied = await denyWithoutPermission(client, orgId, memberId, BI65_PERMISSION);
  if (denied) return denied;
  const storeId = (form.get("store_id") ?? "").trim();
  const productId = (form.get("product_id") ?? "").trim();
  const date = (form.get("date") ?? "").trim();
  try {
    const result = await rankMarkets(client, orgId, { storeId, productId, date });
    await writeAdminAudit(client, { orgId, memberId, entityType: "bi_market_rankings", entityId: productId, action: "bi_market_rankings_recomputed", details: { storeId, productId, date, rankings: result.rankings.length, skipped: result.skipped.length }, traceId });
    return { status: 303, redirect: `/admin/bi/market-expansion?store=${storeId}&product=${productId}&date=${date}` };
  } catch (err) {
    return marketExpansionPage(client, orgId, { searchParams: new URLSearchParams({ store: storeId, product: productId, date }) }, { memberId }, err.message);
  }
}
