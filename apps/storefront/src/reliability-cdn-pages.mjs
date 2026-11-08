// @botsteam-commerce/storefront — Wave 0066: CDN admin pages.
//
// INTEGRATOR WIRING (admin.mjs / server.mjs — this file changes
// neither; the integrator adds the dispatch):
//   import { cdnPage, cdnSaveRoute, cdnInvalidateRoute } from "./reliability-cdn-pages.mjs";
//   // handleAdmin POST (CSRF is checked in handleAdmin before
//   // dispatch, exactly as for the 0061 BI routes):
//   //   /admin/reliability/cdn/save       -> cdnSaveRoute
//   //   /admin/reliability/cdn/invalidate -> cdnInvalidateRoute
//   // handleAdmin GET:
//   //   /admin/reliability/cdn            -> cdnPage
//   // + ADMIN_NAV entry: { href: "/admin/reliability/cdn", label: "CDN" }.
//
// Permission: reliability.cdn.manage. Page functions take
// { memberId }: when the wiring passes one, the view permission is
// enforced; when it does not, the page renders (the BI GET pattern
// — the owner session gate already ran). A null memberId on a POST
// route fails closed (denied) and the write never runs.
//
// Honesty rules, enforced here, not just in the engine:
// - provider 'none' means no CDN is connected; an invalidation
//   recorded as 'not_connected' is shown as not delivered, never
//   as purged.
// - No live CDN account exists; the page never claims a purge
//   reached an edge.

import { escapeHtml } from "./render.mjs";
import {
  renderAdminPage,
  table,
  getOrgName,
  writeAdminAudit,
  denyWithoutPermission,
} from "./admin.mjs";
import {
  getCdnConfig,
  saveCdnConfig,
  requestInvalidation,
  listInvalidations,
  CDN_DEFAULT_SECONDS,
} from "../../../packages/commerce-core/src/reliability-cdn.mjs";

export const RELIABILITY_CDN_PERMISSIONS = {
  cdn: "reliability.cdn.manage",
};

async function gateView(client, orgId, memberId, permission) {
  if (memberId === null || memberId === undefined) return null;
  return denyWithoutPermission(client, orgId, memberId, permission);
}

/** GET /admin/reliability/cdn — the CDN config + invalidation log. */
export async function cdnPage(client, orgId, url, { memberId = null } = {}, error = null) {
  const denied = await gateView(client, orgId, memberId, RELIABILITY_CDN_PERMISSIONS.cdn);
  if (denied) return denied;
  const orgName = await getOrgName(client, orgId);
  const config = await getCdnConfig(client, orgId);
  const invalidations = await listInvalidations(client, orgId, { limit: 20 });
  const rules = config?.cacheRules ?? {};
  const body = `
${error ? `<p class="error">${escapeHtml(error)}</p>` : ""}
<h1>CDN</h1>
<p>Provider-agnostic CDN config and the invalidation log. Provider <strong>none</strong> means no CDN is connected — an invalidation then records as <em>not_connected</em> and is never claimed as delivered. No live CDN account is connected in this deployment.</p>
<h2>Configuration</h2>
<p>Current: provider <strong>${escapeHtml(config?.provider ?? "none")}</strong>${config?.origin ? `, origin ${escapeHtml(config.origin)}` : ""}, ${config?.enabled ? "enabled" : "disabled or not configured"}. Cache rules (seconds): pages ${rules.pages_seconds ?? CDN_DEFAULT_SECONDS.pages}, media ${rules.media_seconds ?? CDN_DEFAULT_SECONDS.media}, feeds ${rules.feeds_seconds ?? CDN_DEFAULT_SECONDS.feeds}.</p>
<form method="post" action="/admin/reliability/cdn/save">
<p><label>Provider <input name="provider" value="${escapeHtml(config?.provider ?? "none")}"></label>
<label>Origin <input name="origin" value="${escapeHtml(config?.origin ?? "")}"></label>
<label>Enabled <select name="enabled"><option value="1"${config?.enabled ? " selected" : ""}>yes</option><option value="0"${config?.enabled ? "" : " selected"}>no</option></select></label></p>
<p><label>Pages (seconds) <input name="pages_seconds" type="number" min="0" value="${rules.pages_seconds ?? CDN_DEFAULT_SECONDS.pages}"></label>
<label>Media (seconds) <input name="media_seconds" type="number" min="0" value="${rules.media_seconds ?? CDN_DEFAULT_SECONDS.media}"></label>
<label>Feeds (seconds) <input name="feeds_seconds" type="number" min="0" value="${rules.feeds_seconds ?? CDN_DEFAULT_SECONDS.feeds}"></label></p>
<p><button type="submit">Save CDN config</button></p></form>
<h2>Request an invalidation</h2>
<form method="post" action="/admin/reliability/cdn/invalidate">
<p><label>Path <input name="path" placeholder="/products/widget" required></label> <button type="submit">Invalidate</button></p></form>
<p>With no provider connected the request is recorded as <em>not_connected</em> — nothing is purged and nothing is claimed to be.</p>
<h2>Invalidation log</h2>
${table(["Path", "Status", "Reason", "Requested"], invalidations.map((i) => [
  escapeHtml(i.path),
  escapeHtml(i.status),
  escapeHtml(i.reason ?? "—"),
  escapeHtml(i.createdAt ?? ""),
]))}
`;
  return { status: 200, html: renderAdminPage({ orgName, title: "CDN", body }) };
}

/** POST /admin/reliability/cdn/save — upsert the CDN config. */
export async function cdnSaveRoute(client, orgId, { form, memberId, traceId }) {
  const denied = await denyWithoutPermission(client, orgId, memberId, RELIABILITY_CDN_PERMISSIONS.cdn);
  if (denied) return denied;
  try {
    const cacheRules = {};
    for (const [field, key] of [["pages_seconds", "pages_seconds"], ["media_seconds", "media_seconds"], ["feeds_seconds", "feeds_seconds"]]) {
      const raw = (form.get(field) ?? "").trim();
      if (raw !== "") {
        const n = Number(raw);
        if (!Number.isInteger(n) || n < 0) throw new Error(`${field} must be a whole number of seconds, or empty.`);
        cacheRules[key] = n;
      }
    }
    const saved = await saveCdnConfig(client, orgId, {
      provider: (form.get("provider") ?? "none").trim() || "none",
      origin: (form.get("origin") ?? "").trim() || null,
      enabled: form.get("enabled") === "1",
      cacheRules,
    });
    await writeAdminAudit(client, { orgId, memberId, entityType: "reliability_cdn_configs", entityId: saved.id, action: "reliability_cdn_config_saved", details: { provider: saved.provider, origin: saved.origin, enabled: saved.enabled, cache_rules: saved.cacheRules }, traceId });
    return { status: 303, redirect: "/admin/reliability/cdn" };
  } catch (err) {
    const message = err.issues ? `Invalid CDN config: ${err.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ")}` : err.message;
    return cdnPage(client, orgId, { searchParams: new URLSearchParams() }, { memberId }, message);
  }
}

/** POST /admin/reliability/cdn/invalidate — request a path invalidation. */
export async function cdnInvalidateRoute(client, orgId, { form, memberId, traceId }) {
  const denied = await denyWithoutPermission(client, orgId, memberId, RELIABILITY_CDN_PERMISSIONS.cdn);
  if (denied) return denied;
  const path = (form.get("path") ?? "").trim();
  try {
    if (!path) throw new Error("Give a path to invalidate.");
    const inv = await requestInvalidation(client, orgId, { path });
    await writeAdminAudit(client, { orgId, memberId, entityType: "reliability_cdn_invalidations", entityId: inv.id, action: "reliability_cdn_invalidation_requested", details: { path: inv.path, status: inv.status, reason: inv.reason }, traceId });
    return { status: 303, redirect: "/admin/reliability/cdn" };
  } catch (err) {
    return cdnPage(client, orgId, { searchParams: new URLSearchParams() }, { memberId }, err.message);
  }
}
