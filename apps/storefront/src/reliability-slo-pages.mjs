// @botsteam-commerce/storefront — Wave 0066, Reliability + Security + Docs:
// SLOs + error budgets and ops alert routing admin pages.
//
// INTEGRATOR WIRING (admin.mjs / server.mjs — this file changes
// neither; the integrator adds the dispatch):
//   import { sloPage, sloCreateRoute, sloBreachRoute,
//     alertRoutesPage, alertRouteSaveRoute } from "./reliability-slo-pages.mjs";
//   // handleAdmin POST (CSRF is checked in handleAdmin before
//   // dispatch, exactly as for the 0061 BI routes):
//   //   /admin/reliability/slos          -> sloCreateRoute
//   //   /admin/reliability/slos/breaches/:id/acknowledge|resolve
//   //                                      -> sloBreachRoute
//   //   /admin/reliability/alert-routes  -> alertRouteSaveRoute
//   // handleAdmin GET:
//   //   /admin/reliability/slos          -> sloPage
//   //   /admin/reliability/alert-routes  -> alertRoutesPage
//   // + ADMIN_NAV entries: { href: "/admin/reliability/slos", label: "SLOs" }
//   //   and { href: "/admin/reliability/alert-routes", label: "Alert Routes" }.
//   // The engine imports below are relative because the
//   // @botsteam-commerce/commerce-core index does not export the
//   // reliability modules yet; once the coordinator adds the
//   // export the integrator may switch them to the package import.
//
// Conventions copied from bi65-health-pages.mjs: helpers
// (renderAdminPage / table / getStores / getOrgName /
// writeAdminAudit / denyWithoutPermission) are imported from
// ./admin.mjs — no local copies. The session + CSRF gates live in
// handleAdmin/server.mjs and run BEFORE dispatch, so — exactly
// like the 0061/0063/0065 routes — these route functions assume
// they are called post-CSRF-check and only enforce the RBAC
// permission themselves.
//
// Permission: reliability.slo.manage (added to RBAC_PERMISSIONS
// in rbac.mjs — owners always pass; a non-owner member without
// it gets 403). Page functions take { memberId }: when the wiring
// passes one, the view permission is enforced; when it does not,
// the page renders (the BI GET pattern — the owner session gate
// already ran). A null memberId on a POST route fails closed
// (denied).
//
// Honesty rules, enforced here, not just in the engine:
// - An SLO actual that is null (no probe, no orders, no outbox
//   rows) is shown as "unknown" with its named reason, never 0.
// - A negative error budget is shown as exhausted, never hidden.
// - Alert routing never claims a send: a queued notification is
//   a queued row, and in_app / webhook routes are shown as
//   having no notification transport.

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
  SLO_SURFACES,
  createSlo,
  listSlos,
  listSloMeasurements,
  listSloBreaches,
  acknowledgeSloBreach,
  resolveSloBreach,
} from "../../../packages/commerce-core/src/reliability-slo.mjs";
import {
  ALERT_SEVERITIES,
  ALERT_CHANNELS,
  setAlertRoute,
  listAlertRoutes,
} from "../../../packages/commerce-core/src/reliability-ops-alerts.mjs";

export const RELIABILITY_SLO_PERMISSIONS = {
  slo: "reliability.slo.manage",
  alertRoutes: "reliability.slo.manage",
};

async function gateView(client, orgId, memberId, permission) {
  if (memberId === null || memberId === undefined) return null;
  return denyWithoutPermission(client, orgId, memberId, permission);
}

function formatBps(value) {
  if (value === null || value === undefined) return "unknown";
  return `${(Number(value) / 100).toFixed(2)}%`;
}

function formatBudget(value) {
  if (value === null || value === undefined) return "unknown";
  return `${(Number(value) / 100).toFixed(2)}%${Number(value) < 0 ? " (exhausted)" : ""}`;
}

function reliabilityLinks() {
  return `<p><a href="/admin/reliability/slos">SLOs</a> &middot; <a href="/admin/reliability/alert-routes">Alert Routes</a> &middot; <a href="/admin/bi/health">Health Scoreboard</a> &middot; <a href="/admin/ai/incidents">Incidents</a></p>`;
}

/** GET /admin/reliability/slos — SLO targets vs latest actual vs error budget, plus breaches. */
export async function sloPage(client, orgId, url, { memberId = null } = {}, error = null) {
  const denied = await gateView(client, orgId, memberId, RELIABILITY_SLO_PERMISSIONS.slo);
  if (denied) return denied;
  const orgName = await getOrgName(client, orgId);
  const stores = await getStores(client);
  const storeId = url.searchParams.get("store") || stores[0]?.id || "";
  const date = url.searchParams.get("date") || new Date().toISOString().slice(0, 10);
  const slos = await listSlos(client, orgId, { storeId: storeId || null });
  const latestBySlo = {};
  for (const slo of slos) {
    latestBySlo[slo.id] = (await listSloMeasurements(client, orgId, { sloId: slo.id, limit: 1 }))[0] ?? null;
  }
  const breaches = storeId ? await listSloBreaches(client, orgId, { storeId }) : await listSloBreaches(client, orgId, {});
  const openBreaches = breaches.filter((b) => b.status !== "resolved");
  const sloName = (slo) => (slo.storeId === null ? "org-wide" : escapeHtml(stores.find((s) => s.id === slo.storeId)?.name ?? slo.storeId.slice(0, 8)));
  const body = `
${error ? `<p class="error">${escapeHtml(error)}</p>` : ""}
<h1>SLOs &amp; Error Budgets</h1>
<p>Owner-set availability targets per surface over a rolling window. Every actual comes from real rows only: storefront from the checkout-flow probe, checkout from paid vs placed orders, webhooks from sent vs terminal outbox messages. The API surface has no probe, so its actual is always unknown — never a guessed 100%. A negative budget means the error budget is exhausted.</p>
${reliabilityLinks()}
<form method="get" action="/admin/reliability/slos"><label>Store <select name="store"><option value="">— all stores —</option>${stores.map((s) => `<option value="${s.id}"${s.id === storeId ? " selected" : ""}>${escapeHtml(s.name)}</option>`).join("")}</select></label> <label>Date <input type="date" name="date" value="${escapeHtml(date)}"></label> <button type="submit">Show</button></form>
<h2>SLOs</h2>
${table(["Surface", "Scope", "Target", "Window (days)", "Enabled", "Latest period", "Actual", "Budget remaining"], slos.map((slo) => {
  const latest = latestBySlo[slo.id];
  return [
    escapeHtml(slo.surface),
    sloName(slo),
    formatBps(slo.targetBps),
    String(slo.windowDays),
    slo.enabled ? "yes" : "no",
    latest ? `${escapeHtml(latest.periodStart)}..${escapeHtml(latest.periodEnd)}` : "not evaluated yet",
    latest ? (latest.actualBps === null ? `unknown (${escapeHtml(latest.notes?.reason ?? "unmeasurable")})` : formatBps(latest.actualBps)) : "not evaluated yet",
    latest ? formatBudget(latest.budgetRemainingBps) : "not evaluated yet",
  ];
}))}
<h3>Create an SLO</h3>
<form method="post" action="/admin/reliability/slos"><input type="hidden" name="store_id" value="${escapeHtml(storeId)}">
<p><label>Scope <select name="scope"><option value="store">This store</option><option value="org">Org-wide</option></select></label>
<label>Surface <select name="surface">${SLO_SURFACES.map((s) => `<option value="${s}">${escapeHtml(s)}</option>`).join("")}</select></label>
<label>Target (basis points, 0–10000) <input name="target_bps" type="number" min="0" max="10000" step="1" required></label>
<label>Window (days, 1–365) <input name="window_days" type="number" min="1" max="365" value="30" required></label>
<label>Enabled <select name="enabled"><option value="1">yes</option><option value="0">no</option></select></label>
<button type="submit">Save SLO</button></p></form>
<p>One SLO per (store, surface): saving again replaces the target, window and enabled flag, never duplicates.</p>
<h2>SLO breaches${openBreaches.length > 0 ? ` — ${openBreaches.length} open` : ""}</h2>
${table(["Period", "Surface", "Target", "Actual", "Status", "Resolved by", ""], breaches.map((b) => {
  const slo = slos.find((s) => s.id === b.sloId);
  return [
    escapeHtml(b.periodStart),
    escapeHtml(slo?.surface ?? "—"),
    formatBps(b.targetBps),
    formatBps(b.actualBps),
    escapeHtml(b.status),
    escapeHtml(b.resolvedBy ?? "—"),
    b.status === "open"
      ? `<form method="post" action="/admin/reliability/slos/breaches/${b.id}/acknowledge" style="display:inline"><button type="submit">Acknowledge</button></form> <form method="post" action="/admin/reliability/slos/breaches/${b.id}/resolve" style="display:inline"><button type="submit">Resolve</button></form>`
      : b.status === "acknowledged"
        ? `<form method="post" action="/admin/reliability/slos/breaches/${b.id}/resolve" style="display:inline"><button type="submit">Resolve</button></form>`
        : "",
  ];
}))}
<p>Evaluation runs on the scheduler (<code>slo_evaluate</code> job). A breach opens one alert and routes one notification per enabled email route for severity critical; the notification stays queued until an owner email / transport exists.</p>`;
  return { status: 200, html: renderAdminPage({ orgName, title: "SLOs & Error Budgets", body }) };
}

/** POST /admin/reliability/slos — create (upsert) an SLO. */
export async function sloCreateRoute(client, orgId, { form, memberId, traceId }) {
  const denied = await denyWithoutPermission(client, orgId, memberId, RELIABILITY_SLO_PERMISSIONS.slo);
  if (denied) return denied;
  const storeId = (form.get("store_id") ?? "").trim();
  const scope = (form.get("scope") ?? "store").trim();
  const surface = (form.get("surface") ?? "").trim();
  try {
    const slo = await createSlo(client, orgId, {
      storeId: scope === "org" ? null : (storeId || null),
      surface,
      targetBps: Number(form.get("target_bps")),
      windowDays: Number(form.get("window_days")),
      enabled: form.get("enabled") !== "0",
    });
    await writeAdminAudit(client, { orgId, memberId, entityType: "reliability_slos", entityId: slo.id, action: "reliability_slo_created", details: { store_id: slo.storeId, surface, target_bps: slo.targetBps, window_days: slo.windowDays, enabled: slo.enabled }, traceId });
    return { status: 303, redirect: `/admin/reliability/slos?store=${storeId}` };
  } catch (err) {
    const message = err.issues ? `Invalid SLO: ${err.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ")}` : err.message;
    return sloPage(client, orgId, { searchParams: new URLSearchParams({ store: storeId }) }, { memberId }, message);
  }
}

/** POST /admin/reliability/slos/breaches/:id/acknowledge|resolve. */
export async function sloBreachRoute(client, orgId, { breachId, action, memberId, traceId }) {
  const denied = await denyWithoutPermission(client, orgId, memberId, RELIABILITY_SLO_PERMISSIONS.slo);
  if (denied) return denied;
  try {
    const { rows: [breach] } = await client.query("SELECT store_id FROM reliability_slo_breaches WHERE id = $1 AND org_id = $2", [breachId, orgId]);
    const updated = action === "acknowledge"
      ? await acknowledgeSloBreach(client, orgId, breachId)
      : await resolveSloBreach(client, orgId, breachId, { resolvedBy: memberId });
    await writeAdminAudit(client, { orgId, memberId, entityType: "reliability_slo_breaches", entityId: breachId, action: action === "acknowledge" ? "reliability_slo_breach_acknowledged" : "reliability_slo_breach_resolved", details: { status: updated.status }, traceId });
    return { status: 303, redirect: `/admin/reliability/slos?store=${breach?.store_id ?? ""}` };
  } catch (err) {
    return sloPage(client, orgId, { searchParams: new URLSearchParams() }, { memberId }, err.message);
  }
}

/** GET /admin/reliability/alert-routes — severity -> channel routing config. */
export async function alertRoutesPage(client, orgId, url, { memberId = null } = {}, error = null) {
  const denied = await gateView(client, orgId, memberId, RELIABILITY_SLO_PERMISSIONS.alertRoutes);
  if (denied) return denied;
  const orgName = await getOrgName(client, orgId);
  const routes = await listAlertRoutes(client, orgId, {});
  const body = `
${error ? `<p class="error">${escapeHtml(error)}</p>` : ""}
<h1>Alert Routes</h1>
<p>Where an ops alert goes, per severity. Only the <code>email</code> channel queues a notification row (provider <code>email</code> — it stays queued until a provider is connected; nothing is ever claimed sent). <code>in_app</code> and <code>webhook</code> routes are recorded as configured but have no notification transport in this wave, so they never produce a queued row.</p>
${reliabilityLinks()}
<h2>Routes</h2>
${table(["Severity", "Channel", "Enabled"], routes.map((r) => [
  escapeHtml(r.severity),
  escapeHtml(r.channel),
  r.enabled ? "yes" : "no",
]))}
<h3>Save a route</h3>
<form method="post" action="/admin/reliability/alert-routes">
<p><label>Severity <select name="severity">${ALERT_SEVERITIES.map((s) => `<option value="${s}">${escapeHtml(s)}</option>`).join("")}</select></label>
<label>Channel <select name="channel">${ALERT_CHANNELS.map((c) => `<option value="${c}">${escapeHtml(c)}</option>`).join("")}</select></label>
<label>Enabled <select name="enabled"><option value="1">yes</option><option value="0">no</option></select></label>
<button type="submit">Save route</button></p></form>
<p>SLO breaches route at severity <code>critical</code>; scheduler / outbox / failed-payment findings route at <code>warning</code>; open incidents route at their own severity.</p>`;
  return { status: 200, html: renderAdminPage({ orgName, title: "Alert Routes", body }) };
}

/** POST /admin/reliability/alert-routes — save (upsert) one route. */
export async function alertRouteSaveRoute(client, orgId, { form, memberId, traceId }) {
  const denied = await denyWithoutPermission(client, orgId, memberId, RELIABILITY_SLO_PERMISSIONS.alertRoutes);
  if (denied) return denied;
  const severity = (form.get("severity") ?? "").trim();
  const channel = (form.get("channel") ?? "").trim();
  try {
    const route = await setAlertRoute(client, orgId, {
      severity,
      channel,
      enabled: form.get("enabled") !== "0",
    });
    await writeAdminAudit(client, { orgId, memberId, entityType: "reliability_alert_routes", entityId: route.id, action: "reliability_alert_route_saved", details: { severity, channel, enabled: route.enabled }, traceId });
    return { status: 303, redirect: "/admin/reliability/alert-routes" };
  } catch (err) {
    const message = err.issues ? `Invalid alert route: ${err.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ")}` : err.message;
    return alertRoutesPage(client, orgId, { searchParams: new URLSearchParams() }, { memberId }, message);
  }
}
