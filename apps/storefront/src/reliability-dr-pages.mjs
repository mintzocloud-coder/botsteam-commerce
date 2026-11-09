// @botsteam-commerce/storefront — Wave 0066, Reliability (Builder B):
// DR restore drill admin page.
//
// INTEGRATOR WIRING (admin.mjs / server.mjs — this file changes
// neither; the integrator adds the dispatch):
//   import { drPage, drRunRoute } from "./reliability-dr-pages.mjs";
//   // handleAdmin POST (CSRF is checked in handleAdmin before
//   // dispatch, exactly as for the 0061 BI routes):
//   //   /admin/reliability/dr/run  -> drRunRoute
//   // handleAdmin GET:
//   //   /admin/reliability/dr      -> drPage
//   // + ADMIN_NAV entry: { href: "/admin/reliability/dr", label: "DR Restore Drill" }.
//   // The engine import below is relative because the
//   // @botsteam-commerce/commerce-core index does not export
//   // reliability-dr.mjs yet; once the coordinator adds the export
//   // the integrator may switch it to the package import.
//
// Permission: reliability.dr.manage.
//
// The Run route needs an owner pool (a pg Pool whose user has
// CREATEDB) to create the drill's temporary database — the
// integrator passes it as the `owner` option. If it cannot supply
// one, runRestoreDrill fails closed by design: the click still
// records a FAILED drill row with failure_reason
// 'drill_owner_connection_missing' and the page shows it — the
// drill is never reported as passed without a real rebuild.
//
// Honesty rules, enforced here, not just in the engine:
// - RPO is the configured backup window (PITR 7 days retained),
//   stated not measured — a null rpo_minutes shows as unknown,
//   never as 0 minutes.
// - RTO is the measured rebuild time (duration_ms); a drill with
//   no finished run shows no RTO, never 0.
// - A failed drill is shown as failed with its named reason.

import { escapeHtml } from "./render.mjs";
import {
  renderAdminPage,
  table,
  getOrgName,
  writeAdminAudit,
  denyWithoutPermission,
} from "./admin.mjs";
import {
  runRestoreDrill,
  listDrills,
} from "../../../packages/commerce-core/src/reliability-dr.mjs";

export const RELIABILITY_DR_PERMISSIONS = {
  dr: "reliability.dr.manage",
};

async function gateView(client, orgId, memberId, permission) {
  if (memberId === null || memberId === undefined) return null;
  return denyWithoutPermission(client, orgId, memberId, permission);
}

function formatRto(drill) {
  if (drill === null || drill.rtoMinutes === null || drill.rtoMinutes === undefined) return "unknown";
  return `${Number(drill.rtoMinutes).toFixed(2)} minutes`;
}

function formatRpo(drill) {
  if (drill === null || drill.rpoMinutes === null || drill.rpoMinutes === undefined) {
    return "unknown (not measured — backup window is PITR 7 days retained, stated not measured)";
  }
  return `${drill.rpoMinutes} minutes`;
}

function formatChecks(drill) {
  if (!drill || !drill.checks) return "—";
  const c = drill.checks;
  return `migrations applied: ${c.migrationsApplied ?? "?"} / 69 · state total: ${c.stateTotal ?? "?"} / 755 · smoke query: ${c.smokeOk ? "passed" : "not passed"} · RPO basis: ${escapeHtml(c.rpo?.basis ?? "?")} (measured: ${c.rpo?.measured ? "yes" : "no"})`;
}

/** GET /admin/reliability/dr — the latest drill + RPO/RTO + drill history. */
export async function drPage(client, orgId, url, { memberId = null } = {}, error = null) {
  const denied = await gateView(client, orgId, memberId, RELIABILITY_DR_PERMISSIONS.dr);
  if (denied) return denied;
  const orgName = await getOrgName(client, orgId);
  const drills = await listDrills(client, orgId, { limit: 20 });
  const latest = drills[0] ?? null;
  const body = `
${error ? `<p class="error">${escapeHtml(error)}</p>` : ""}
<h1>DR Restore Drill</h1>
<p>A drill rebuilds the whole schema from the migration files into a temporary database, checks the migration count (69) and the state total (755) plus a smoke query, then drops the temporary database. It never touches the staging database or production data. The RTO is the measured rebuild time; the RPO is the configured backup window (PITR, 7 days retained) — stated, never measured, never shown as 0.</p>
<p><a href="/admin/reliability/dlq">Dead-letter queue</a></p>
<h2>Latest drill</h2>
${latest ? `<p>Status: <strong>${escapeHtml(latest.status)}</strong> · Run: ${escapeHtml(latest.createdAt?.toISOString?.().slice(0, 19).replace("T", " ") ?? String(latest.createdAt ?? ""))} · Duration: ${latest.durationMs === null || latest.durationMs === undefined ? "unknown" : `${latest.durationMs} ms`}</p>
<p>RTO (measured rebuild): ${escapeHtml(formatRto(latest))} · RPO: ${escapeHtml(formatRpo(latest))}</p>
<p>Checks: ${formatChecks(latest)}</p>
${latest.failureReason ? `<p>Failure reason: <strong>${escapeHtml(latest.failureReason)}</strong></p>` : ""}`
  : "<p>No drill has run yet — run one below.</p>"}
<h2>Run a drill</h2>
<form method="post" action="/admin/reliability/dr/run"><button type="submit">Run restore drill</button></form>
<p>Running a drill creates and drops a temporary database named reliability_drill_&lt;random&gt;. It takes a few seconds.</p>
<h2>History — last ${drills.length} drill(s)</h2>
${table(["Run", "Status", "Duration (ms)", "RTO", "Failure reason"], drills.map((d) => [
  escapeHtml(d.createdAt?.toISOString?.().slice(0, 19).replace("T", " ") ?? String(d.createdAt ?? "")),
  escapeHtml(d.status),
  d.durationMs === null || d.durationMs === undefined ? "unknown" : String(d.durationMs),
  escapeHtml(formatRto(d)),
  escapeHtml(d.failureReason ?? "—"),
]))}
`;
  return { status: 200, html: renderAdminPage({ orgName, title: "DR Restore Drill", body }) };
}

/** POST /admin/reliability/dr/run — run one drill and show the result. */
export async function drRunRoute(client, orgId, { form, memberId, traceId, owner = null } = {}) {
  const denied = await denyWithoutPermission(client, orgId, memberId, RELIABILITY_DR_PERMISSIONS.dr);
  if (denied) return denied;
  try {
    const drill = await runRestoreDrill(client, orgId, { owner });
    await writeAdminAudit(client, {
      orgId,
      memberId,
      entityType: "reliability_drills",
      entityId: drill.id,
      action: "reliability_drill_run",
      details: { status: drill.status, duration_ms: drill.durationMs, failure_reason: drill.failureReason ?? null },
      traceId,
    });
    return { status: 303, redirect: "/admin/reliability/dr" };
  } catch (err) {
    return drPage(client, orgId, { searchParams: new URLSearchParams() }, { memberId }, err.message);
  }
}
