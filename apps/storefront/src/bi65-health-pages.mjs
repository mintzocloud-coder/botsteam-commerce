// @botsteam-commerce/storefront — Wave 0065, BI Wave 2 (part 1):
// Health Scoreboard admin page.
//
// INTEGRATOR WIRING (admin.mjs / server.mjs — this file changes
// neither; the integrator adds the dispatch):
//   import { healthScoreboardPage, healthComputeRoute,
//     healthThresholdRoute, healthThresholdRemoveRoute,
//     healthBreachRoute } from "./bi65-health-pages.mjs";
//   // handleAdmin POST (CSRF is checked in handleAdmin before
//   // dispatch, exactly as for the 0061 BI routes):
//   //   /admin/bi/health/compute          -> healthComputeRoute
//   //   /admin/bi/health/thresholds       -> healthThresholdRoute
//   //   /admin/bi/health/thresholds/remove -> healthThresholdRemoveRoute
//   //   /admin/bi/health/breaches/:id/acknowledge|resolve
//   //                                      -> healthBreachRoute
//   // handleAdmin GET:
//   //   /admin/bi/health                  -> healthScoreboardPage
//   // + ADMIN_NAV entry: { href: "/admin/bi/health", label: "Health Scoreboard" }.
//   // The engine import below is relative because the
//   // @botsteam-commerce/commerce-core index does not export
//   // bi-health.mjs yet; once the coordinator adds the export the
//   // integrator may switch it to the package import.
//
// Conventions copied from cx-experience-pages.mjs: helpers
// (renderAdminPage / table / getStores / getOrgName /
// writeAdminAudit / denyWithoutPermission) are imported from
// ./admin.mjs — no local copies. The session + CSRF gates live in
// handleAdmin/server.mjs and run BEFORE dispatch, so — exactly
// like the 0061/0063 routes — these route functions assume they
// are called post-CSRF-check and only enforce the RBAC permission
// themselves.
//
// Permission (existing, from Wave 0061): bi.manage — the same
// permission the Profit Leakage / Catalog Quality / Supplier Risk
// pages use. Page functions take { memberId }: when the wiring
// passes one, the view permission is enforced; when it does not,
// the page renders (the BI GET pattern — the owner session gate
// already ran). A null memberId on a POST route fails closed
// (denied).
//
// Honesty rules, enforced here, not just in the engine:
// - A score is shown with its named components — never a single
//   opaque number — and a day with no score says "not computed
//   yet", never 0.
// - KPI actuals that are null (no denominator, no spend, no
//   campaigns) are shown as "unknown", never 0.
// - Breach alerts are records of what was detected; the page
//   never claims money moved or anything was fixed.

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
  HEALTH_KPIS,
  KPI_DEFAULT_COMPARISON,
  computeHealthScore,
  listHealthScores,
  setKpiThreshold,
  listKpiThresholds,
  removeKpiThreshold,
  checkKpiBreaches,
  listKpiBreaches,
  acknowledgeBreach,
  resolveBreach,
} from "../../../packages/commerce-core/src/bi-health.mjs";

export const BI65_HEALTH_PERMISSIONS = {
  health: "bi.manage",
};

const TREND_DAYS = 14;

async function gateView(client, orgId, memberId, permission) {
  if (memberId === null || memberId === undefined) return null;
  return denyWithoutPermission(client, orgId, memberId, permission);
}

function biHealthLinks() {
  return `<p><a href="/admin/bi/leaks">Profit Leakage</a> &middot; <a href="/admin/bi/catalog-quality">Catalog Quality</a> &middot; <a href="/admin/bi/supplier-risk">Supplier Risk</a> &middot; <a href="/admin/ai/health">AI Health</a> &middot; <a href="/admin/ai/incidents">Incidents</a></p>`;
}

function formatBps(value) {
  if (value === null || value === undefined) return "unknown";
  return `${(Number(value) / 100).toFixed(2)}%`;
}

/** GET /admin/bi/health — the scoreboard: latest score + 14-day trend + KPI thresholds + breach history. */
export async function healthScoreboardPage(client, orgId, url, { memberId = null } = {}, error = null) {
  const denied = await gateView(client, orgId, memberId, BI65_HEALTH_PERMISSIONS.health);
  if (denied) return denied;
  const orgName = await getOrgName(client, orgId);
  const stores = await getStores(client);
  const storeId = url.searchParams.get("store") || stores[0]?.id || "";
  const date = url.searchParams.get("date") || new Date().toISOString().slice(0, 10);
  const latest = storeId ? (await listHealthScores(client, orgId, { storeId, limit: 1 }))[0] ?? null : null;
  const trend = storeId ? await listHealthScores(client, orgId, { storeId, limit: TREND_DAYS }) : [];
  const thresholds = await listKpiThresholds(client, orgId, { storeId: storeId || null });
  const breaches = storeId ? await listKpiBreaches(client, orgId, { storeId }) : [];
  const openBreaches = breaches.filter((b) => b.status !== "resolved");
  const body = `
${error ? `<p class="error">${escapeHtml(error)}</p>` : ""}
<h1>Health Scoreboard</h1>
<p>One composite health score per store per day, 0–100, built from real signals only: live QA probes, open incidents, stale outbox/inbox work and data-quality checks. Every input is named in the breakdown — never a single opaque number. A day with no score says so; it is never shown as 0.</p>
${biHealthLinks()}
<form method="get" action="/admin/bi/health"><label>Store <select name="store"><option value="">— pick a store —</option>${stores.map((s) => `<option value="${s.id}"${s.id === storeId ? " selected" : ""}>${escapeHtml(s.name)}</option>`).join("")}</select></label> <label>Date <input type="date" name="date" value="${escapeHtml(date)}"></label> <button type="submit">Show</button></form>
${storeId ? `
<h2>Latest score</h2>
${latest ? `<p>Score on <strong>${escapeHtml(latest.scoreDate)}</strong>: <strong>${latest.score}</strong> / 100</p>
<p>Probes: ${latest.components.probes?.passed ?? "?"} / ${latest.components.probes?.total ?? "?"} passed${(latest.components.probes?.failed ?? []).length > 0 ? ` — failing: ${escapeHtml(latest.components.probes.failed.join(", "))}` : ""} &middot; Open incidents: ${latest.components.incidents?.openCount ?? "?"}${latest.components.incidents?.worstSeverity ? ` (worst: ${escapeHtml(latest.components.incidents.worstSeverity)})` : ""} &middot; Stale outbox: ${latest.components.stale?.staleOutboxPending ?? "?"} pending, ${latest.components.stale?.unappliedPaymentEvents ?? "?"} unapplied payment events, ${latest.components.stale?.staleInboxMessages ?? "?"} stale inbox messages &middot; Data quality: ${latest.components.dataQuality === null ? "unknown (could not run)" : `${latest.components.dataQuality.breaches} breaches, ${latest.components.dataQuality.warnings} warnings`}</p>
<p>Deductions — probes ${latest.components.deductions?.probes ?? "?"} · incidents ${latest.components.deductions?.incidents ?? "?"} · stale ${latest.components.deductions?.stale ?? "?"} · data quality ${latest.components.deductions?.dataQuality ?? "?"}</p>`
  : "<p>No score computed for this store yet — run the scoreboard below.</p>"}
<h2>Compute the scoreboard</h2>
<form method="post" action="/admin/bi/health/compute"><input type="hidden" name="store_id" value="${escapeHtml(storeId)}"><label>Date <input type="date" name="date" value="${escapeHtml(date)}"></label> <button type="submit">Compute score + check KPI breaches for this store and day</button></form>
<p>Computing runs the live QA probes (a failing probe opens an incident, as on the Incidents page) and checks every enabled KPI threshold for the day.</p>
<h2>Trend — last ${TREND_DAYS} scored days</h2>
${table(["Date", "Score", "Probes passed", "Open incidents", "Stale outbox"], trend.map((s) => [
  escapeHtml(s.scoreDate),
  String(s.score),
  `${s.components.probes?.passed ?? "?"} / ${s.components.probes?.total ?? "?"}`,
  String(s.components.incidents?.openCount ?? "?"),
  String(s.components.stale?.staleOutboxPending ?? "?"),
]))}
<h2>KPI thresholds</h2>
<p>Owner-set. A rate KPI breaches when the actual crosses the threshold in the stated direction; ad ROAS breaches when it falls <em>below</em> its floor. A KPI with no measurable actual on a day (no orders, no spend, no campaigns) is unknown — it never breaches and never shows as 0.</p>
${table(["KPI", "Scope", "Threshold", "Comparison", "Enabled", ""], thresholds.map((t) => [
  escapeHtml(t.kpi),
  t.storeId === null ? "org-wide" : escapeHtml(stores.find((s) => s.id === t.storeId)?.name ?? t.storeId.slice(0, 8)),
  t.kpi === "stockout_count" ? String(t.thresholdValue) : formatBps(t.thresholdValue),
  escapeHtml(t.comparison),
  t.enabled ? "yes" : "no",
  `<form method="post" action="/admin/bi/health/thresholds/remove" style="display:inline"><input type="hidden" name="store_id" value="${t.storeId ?? ""}"><input type="hidden" name="kpi" value="${escapeHtml(t.kpi)}"><button type="submit">Remove</button></form>`,
]))}
<h3>Set a threshold</h3>
<form method="post" action="/admin/bi/health/thresholds"><input type="hidden" name="store_id" value="${escapeHtml(storeId)}">
<p><label>Scope <select name="scope"><option value="store">This store</option><option value="org">Org-wide</option></select></label>
<label>KPI <select name="kpi">${HEALTH_KPIS.map((k) => `<option value="${k}">${escapeHtml(k)}</option>`).join("")}</select></label>
<label>Threshold (basis points; stockout_count is a plain count) <input name="threshold_value" type="number" min="0" step="any" required></label>
<label>Comparison <select name="comparison"><option value="gt">breach when actual &gt; threshold</option><option value="lt">breach when actual &lt; threshold</option></select></label>
<label>Enabled <select name="enabled"><option value="1">yes</option><option value="0">no</option></select></label>
<button type="submit">Save threshold</button></p></form>
<p>Defaults: rates and counts breach when too high (gt); ad ROAS breaches when too low (lt, default ${KPI_DEFAULT_COMPARISON.ad_roas_bps}).</p>
<h2>KPI breaches${openBreaches.length > 0 ? ` — ${openBreaches.length} open` : ""}</h2>
${table(["Date", "KPI", "Threshold", "Actual", "Status", "Resolved by", ""], breaches.map((b) => [
  escapeHtml(b.breachDate),
  escapeHtml(b.kpi),
  b.kpi === "stockout_count" ? String(b.thresholdValue) : formatBps(b.thresholdValue),
  b.kpi === "stockout_count" ? String(b.actualValue) : formatBps(b.actualValue),
  escapeHtml(b.status),
  escapeHtml(b.resolvedBy ?? "—"),
  b.status === "open"
    ? `<form method="post" action="/admin/bi/health/breaches/${b.id}/acknowledge" style="display:inline"><button type="submit">Acknowledge</button></form> <form method="post" action="/admin/bi/health/breaches/${b.id}/resolve" style="display:inline"><button type="submit">Resolve</button></form>`
    : b.status === "acknowledged"
      ? `<form method="post" action="/admin/bi/health/breaches/${b.id}/resolve" style="display:inline"><button type="submit">Resolve</button></form>`
      : "",
]))}
<p><a href="/admin/ai/health">AI Health</a> — the live probe + incident view this score is built from.</p>
` : "<p>Pick a store to see its health scoreboard.</p>"}`;
  return { status: 200, html: renderAdminPage({ orgName, title: "Health Scoreboard", body }) };
}

/** POST /admin/bi/health/compute — score one store/day + check its KPI breaches. */
export async function healthComputeRoute(client, orgId, { form, memberId, traceId }) {
  const denied = await denyWithoutPermission(client, orgId, memberId, BI65_HEALTH_PERMISSIONS.health);
  if (denied) return denied;
  const storeId = (form.get("store_id") ?? "").trim();
  const date = (form.get("date") ?? "").trim() || new Date().toISOString().slice(0, 10);
  try {
    if (!storeId) throw new Error("Pick a store first.");
    const scored = await computeHealthScore(client, orgId, { storeId, date });
    const checked = await checkKpiBreaches(client, orgId, { storeId, date });
    await writeAdminAudit(client, { orgId, memberId, entityType: "bi_health_scores", entityId: scored.id, action: "bi_health_scoreboard_computed", details: { store_id: storeId, date, score: scored.score, breaches: checked.breaches.length }, traceId });
    return { status: 303, redirect: `/admin/bi/health?store=${storeId}&date=${date}` };
  } catch (err) {
    return healthScoreboardPage(client, orgId, { searchParams: new URLSearchParams({ store: storeId, date }) }, { memberId }, err.message);
  }
}

/** POST /admin/bi/health/thresholds — set (upsert) a KPI threshold. */
export async function healthThresholdRoute(client, orgId, { form, memberId, traceId }) {
  const denied = await denyWithoutPermission(client, orgId, memberId, BI65_HEALTH_PERMISSIONS.health);
  if (denied) return denied;
  const storeId = (form.get("store_id") ?? "").trim();
  const scope = (form.get("scope") ?? "store").trim();
  const kpi = (form.get("kpi") ?? "").trim();
  try {
    const threshold = await setKpiThreshold(client, orgId, {
      storeId: scope === "org" ? null : (storeId || null),
      kpi,
      thresholdValue: Number(form.get("threshold_value")),
      comparison: (form.get("comparison") ?? "").trim() || undefined,
      enabled: form.get("enabled") !== "0",
    });
    await writeAdminAudit(client, { orgId, memberId, entityType: "bi_kpi_thresholds", entityId: threshold.id, action: "bi_kpi_threshold_set", details: { store_id: threshold.storeId, kpi, threshold_value: threshold.thresholdValue, comparison: threshold.comparison, enabled: threshold.enabled }, traceId });
    return { status: 303, redirect: `/admin/bi/health?store=${storeId}` };
  } catch (err) {
    const message = err.issues ? `Invalid threshold: ${err.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ")}` : err.message;
    return healthScoreboardPage(client, orgId, { searchParams: new URLSearchParams({ store: storeId }) }, { memberId }, message);
  }
}

/** POST /admin/bi/health/thresholds/remove — delete a KPI threshold. */
export async function healthThresholdRemoveRoute(client, orgId, { form, memberId, traceId }) {
  const denied = await denyWithoutPermission(client, orgId, memberId, BI65_HEALTH_PERMISSIONS.health);
  if (denied) return denied;
  const storeId = (form.get("store_id") ?? "").trim() || null;
  const kpi = (form.get("kpi") ?? "").trim();
  try {
    const removed = await removeKpiThreshold(client, orgId, { storeId, kpi });
    await writeAdminAudit(client, { orgId, memberId, entityType: "bi_kpi_thresholds", entityId: removed.id, action: "bi_kpi_threshold_removed", details: { store_id: storeId, kpi }, traceId });
    return { status: 303, redirect: `/admin/bi/health?store=${storeId ?? ""}` };
  } catch (err) {
    return healthScoreboardPage(client, orgId, { searchParams: new URLSearchParams({ store: storeId ?? "" }) }, { memberId }, err.message);
  }
}

/** POST /admin/bi/health/breaches/:id/acknowledge|resolve. */
export async function healthBreachRoute(client, orgId, { breachId, action, memberId, traceId }) {
  const denied = await denyWithoutPermission(client, orgId, memberId, BI65_HEALTH_PERMISSIONS.health);
  if (denied) return denied;
  try {
    const { rows: [breach] } = await client.query("SELECT store_id FROM bi_kpi_breaches WHERE id = $1 AND org_id = $2", [breachId, orgId]);
    const updated = action === "acknowledge"
      ? await acknowledgeBreach(client, orgId, breachId)
      : await resolveBreach(client, orgId, breachId, { resolvedBy: memberId });
    await writeAdminAudit(client, { orgId, memberId, entityType: "bi_kpi_breaches", entityId: breachId, action: action === "acknowledge" ? "bi_kpi_breach_acknowledged" : "bi_kpi_breach_resolved", details: { status: updated.status }, traceId });
    return { status: 303, redirect: `/admin/bi/health?store=${breach?.store_id ?? ""}` };
  } catch (err) {
    return healthScoreboardPage(client, orgId, { searchParams: new URLSearchParams() }, { memberId }, err.message);
  }
}
