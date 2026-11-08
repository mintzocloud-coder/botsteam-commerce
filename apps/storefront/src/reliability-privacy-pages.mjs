// @botsteam-commerce/storefront — Wave 0066: DSAR + consent/CMP +
// retention admin pages.
//
// INTEGRATOR WIRING (admin.mjs / server.mjs — this file changes
// neither; the integrator adds the dispatch):
//   import { dsarPage, dsarCreateRoute, dsarStartRoute,
//     dsarFulfillRoute, dsarRejectRoute, dsarEraseRoute,
//     dsarExportRoute, consentPage, cmpSaveRoute, retentionPage,
//     retentionPolicyRoute, retentionDryRunRoute,
//     retentionExecuteRoute, retentionCancelRoute }
//     from "./reliability-privacy-pages.mjs";
//   // handleAdmin POST (CSRF is checked in handleAdmin before
//   // dispatch, exactly as for the 0061 BI routes):
//   //   /admin/reliability/dsar/create   -> dsarCreateRoute
//   //   /admin/reliability/dsar/:id/start|fulfill|reject|erase
//   //                                    -> dsarStartRoute / dsarFulfillRoute /
//   //                                       dsarRejectRoute / dsarEraseRoute
//   //   /admin/reliability/cmp/save      -> cmpSaveRoute
//   //   /admin/reliability/retention/policy|dry-run -> retentionPolicyRoute /
//   //                                       retentionDryRunRoute
//   //   /admin/reliability/retention/:id/execute|cancel
//   //                                    -> retentionExecuteRoute /
//   //                                       retentionCancelRoute
//   // handleAdmin GET:
//   //   /admin/reliability/dsar          -> dsarPage
//   //   /admin/reliability/dsar/:id/export -> dsarExportRoute
//   //     (download: returns {status:200, bytes, contentType,
//   //      filename} — the JSON export as an attachment, never
//   //      emailed, never stored)
//   //   /admin/reliability/consent      -> consentPage
//   //   /admin/reliability/retention    -> retentionPage
//   // + ADMIN_NAV entries for the three pages.
//
// Permission: reliability.privacy.manage (added to
// RBAC_PERMISSIONS in Wave 0066). Page functions take
// { memberId }: when the wiring passes one, the view permission
// is enforced; when it does not, the page renders (the BI GET
// pattern — the owner session gate already ran). A null memberId
// on a POST route fails closed (denied) and the write never runs.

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
  createDsarRequest,
  startDsar,
  buildDsarExport,
  fulfillDsar,
  rejectDsar,
  eraseCustomerData,
  listDsarRequests,
} from "../../../packages/commerce-core/src/reliability-dsar.mjs";
import {
  consentStats,
  saveCmpConfig,
  getCmpConfig,
  listConsentRecords,
} from "../../../packages/commerce-core/src/reliability-consent.mjs";
import {
  setRetentionPolicy,
  listRetentionPolicies,
  dryRunRetention,
  executeRetentionRun,
  cancelRetentionRun,
  listRetentionRuns,
  RETENTION_DATA_CLASSES,
} from "../../../packages/commerce-core/src/reliability-retention.mjs";

export const RELIABILITY_PRIVACY_PERMISSIONS = {
  privacy: "reliability.privacy.manage",
};

async function gateView(client, orgId, memberId, permission) {
  if (memberId === null || memberId === undefined) return null;
  return denyWithoutPermission(client, orgId, memberId, permission);
}

function pageUrl(params = {}) {
  return { searchParams: new URLSearchParams(params) };
}

function privacyLinks() {
  return `<p><a href="/admin/reliability/dsar">Data-Subject Requests</a> &middot; <a href="/admin/reliability/consent">Consent &amp; CMP</a> &middot; <a href="/admin/reliability/retention">Retention</a> &middot; <a href="/admin/reliability/mfa">Two-Step Verification (MFA)</a></p>`;
}

// --- DSAR ------------------------------------------------------------------

/** GET /admin/reliability/dsar — request queue + create form. */
export async function dsarPage(client, orgId, url, { memberId = null } = {}, error = null) {
  const denied = await gateView(client, orgId, memberId, RELIABILITY_PRIVACY_PERMISSIONS.privacy);
  if (denied) return denied;
  const orgName = await getOrgName(client, orgId);
  const requests = await listDsarRequests(client, orgId);
  const { rows: customers } = await client.query(
    "SELECT id, email, name FROM customers WHERE org_id = $1 ORDER BY email LIMIT 100",
    [orgId],
  );
  const body = `
${error ? `<p class="error">${escapeHtml(error)}</p>` : ""}
<h1>Data-Subject Requests</h1>
<p>Access and erasure requests from customers. Exports are generated on demand for the owner download — never emailed, never stored. Only a summary (keys, counts, exported time) is kept on the request. Erasure anonymizes name, phone and email; the customer row stays so orders and ledger history keep their references.</p>
${privacyLinks()}
<h2>New request</h2>
<form method="post" action="/admin/reliability/dsar/create">
<p><label>Customer <select name="customer_id" required>${customers.map((c) => `<option value="${c.id}">${escapeHtml(c.email)}${c.name ? ` (${escapeHtml(c.name)})` : ""}</option>`).join("") || "<option value=\"\">— no customers yet —</option>"}</select></label>
<label>Requester email <input type="email" name="requester_email" required></label>
<label>Type <select name="type"><option value="access">Access (export)</option><option value="erasure">Erasure (anonymize)</option></select></label>
<button type="submit">Create request</button></p></form>
<h2>Requests</h2>
${table(["Type", "Requester", "Status", "Summary", ""], requests.map((r) => [
  escapeHtml(r.type),
  escapeHtml(r.requesterEmail),
  escapeHtml(r.status),
  r.status === "fulfilled"
    ? escapeHtml(`keys: ${(r.summary.keys ?? []).join(", ")}; counts: ${JSON.stringify(r.summary.counts ?? {})}`)
    : r.status === "rejected"
      ? escapeHtml(`rejected: ${r.rejectionReason ?? ""}`)
      : r.summary?.anonymized
        ? escapeHtml(`anonymized ${r.summary.anonymized.fields.join(", ")}`)
        : "—",
  (r.status === "received" ? `<form method="post" action="/admin/reliability/dsar/${r.id}/start" style="display:inline"><button type="submit">Start</button></form> ` : "") +
  (r.status === "in_progress" ? `<form method="post" action="/admin/reliability/dsar/${r.id}/fulfill" style="display:inline"><button type="submit">Fulfill</button></form> ` : "") +
  (r.status === "in_progress" && r.type === "erasure" ? `<form method="post" action="/admin/reliability/dsar/${r.id}/erase" style="display:inline"><button type="submit">Erase customer data</button></form> ` : "") +
  (r.status === "in_progress" || r.status === "fulfilled" ? `<a href="/admin/reliability/dsar/${r.id}/export">Download export</a> ` : "") +
  (r.status === "received" || r.status === "in_progress" ? `<form method="post" action="/admin/reliability/dsar/${r.id}/reject" style="display:inline"><input type="text" name="reason" placeholder="Rejection reason" required> <button type="submit">Reject</button></form>` : ""),
]))}
`;
  return { status: 200, html: renderAdminPage({ orgName, title: "Data-Subject Requests", body }) };
}

/** POST /admin/reliability/dsar/create */
export async function dsarCreateRoute(client, orgId, { form, memberId, traceId }) {
  const denied = await denyWithoutPermission(client, orgId, memberId, RELIABILITY_PRIVACY_PERMISSIONS.privacy);
  if (denied) return denied;
  try {
    const request = await createDsarRequest(client, orgId, {
      customerId: (form.get("customer_id") ?? "").trim() || null,
      requesterEmail: form.get("requester_email") ?? "",
      type: form.get("type") ?? "",
    });
    await writeAdminAudit(client, { orgId, memberId, entityType: "reliability_dsar_requests", entityId: request.id, action: "reliability_dsar_created", details: { type: request.type, customer_id: request.customerId }, traceId });
    return { status: 303, redirect: "/admin/reliability/dsar" };
  } catch (err) {
    return dsarPage(client, orgId, pageUrl(), { memberId }, err.message);
  }
}

/** POST /admin/reliability/dsar/:id/start */
export async function dsarStartRoute(client, orgId, { dsarId, memberId, traceId }) {
  const denied = await denyWithoutPermission(client, orgId, memberId, RELIABILITY_PRIVACY_PERMISSIONS.privacy);
  if (denied) return denied;
  try {
    const request = await startDsar(client, orgId, dsarId);
    await writeAdminAudit(client, { orgId, memberId, entityType: "reliability_dsar_requests", entityId: dsarId, action: "reliability_dsar_started", details: { status: request.status }, traceId });
    return { status: 303, redirect: "/admin/reliability/dsar" };
  } catch (err) {
    return dsarPage(client, orgId, pageUrl(), { memberId }, err.message);
  }
}

/** POST /admin/reliability/dsar/:id/fulfill — stores the summary; the export itself is downloaded via dsarExportRoute. */
export async function dsarFulfillRoute(client, orgId, { dsarId, memberId, traceId }) {
  const denied = await denyWithoutPermission(client, orgId, memberId, RELIABILITY_PRIVACY_PERMISSIONS.privacy);
  if (denied) return denied;
  try {
    const { dsar } = await fulfillDsar(client, orgId, dsarId);
    await writeAdminAudit(client, { orgId, memberId, entityType: "reliability_dsar_requests", entityId: dsarId, action: "reliability_dsar_fulfilled", details: { counts: dsar.summary.counts }, traceId });
    return { status: 303, redirect: "/admin/reliability/dsar" };
  } catch (err) {
    return dsarPage(client, orgId, pageUrl(), { memberId }, err.message);
  }
}

/** POST /admin/reliability/dsar/:id/reject — reason required. */
export async function dsarRejectRoute(client, orgId, { form, dsarId, memberId, traceId }) {
  const denied = await denyWithoutPermission(client, orgId, memberId, RELIABILITY_PRIVACY_PERMISSIONS.privacy);
  if (denied) return denied;
  try {
    const request = await rejectDsar(client, orgId, dsarId, { reason: form.get("reason") ?? "" });
    await writeAdminAudit(client, { orgId, memberId, entityType: "reliability_dsar_requests", entityId: dsarId, action: "reliability_dsar_rejected", details: { reason: request.rejectionReason }, traceId });
    return { status: 303, redirect: "/admin/reliability/dsar" };
  } catch (err) {
    return dsarPage(client, orgId, pageUrl(), { memberId }, err.message);
  }
}

/** POST /admin/reliability/dsar/:id/erase — anonymize the customer's personal fields. */
export async function dsarEraseRoute(client, orgId, { dsarId, memberId, traceId }) {
  const denied = await denyWithoutPermission(client, orgId, memberId, RELIABILITY_PRIVACY_PERMISSIONS.privacy);
  if (denied) return denied;
  try {
    const { dsar } = await eraseCustomerData(client, orgId, dsarId);
    await writeAdminAudit(client, { orgId, memberId, entityType: "reliability_dsar_requests", entityId: dsarId, action: "reliability_dsar_erased", details: { customer_id: dsar.summary.anonymized.customerId }, traceId });
    return { status: 303, redirect: "/admin/reliability/dsar" };
  } catch (err) {
    return dsarPage(client, orgId, pageUrl(), { memberId }, err.message);
  }
}

/**
 * GET /admin/reliability/dsar/:id/export — the JSON export as a
 * file download (Content-Disposition attachment, set by the
 * server from `filename`). Only for in-progress / fulfilled
 * requests; never emailed, never stored.
 */
export async function dsarExportRoute(client, orgId, { dsarId, memberId }) {
  const denied = await gateView(client, orgId, memberId, RELIABILITY_PRIVACY_PERMISSIONS.privacy);
  if (denied) return denied;
  const { rows: [row] } = await client.query(
    "SELECT * FROM reliability_dsar_requests WHERE id = $1 AND org_id = $2",
    [dsarId, orgId],
  );
  if (!row) return { status: 404, html: renderAdminPage({ orgName: await getOrgName(client, orgId), title: "Not found", body: "<p>This request does not exist.</p>" }) };
  if (row.status !== "in_progress" && row.status !== "fulfilled") {
    return dsarPage(client, orgId, pageUrl(), { memberId }, "Start the request before downloading its export.");
  }
  if (!row.customer_id) return dsarPage(client, orgId, pageUrl(), { memberId }, "This request has no customer to export.");
  const exportJson = await buildDsarExport(client, orgId, row.customer_id);
  return {
    status: 200,
    bytes: Buffer.from(JSON.stringify(exportJson, null, 2), "utf8"),
    contentType: "application/json",
    filename: `dsar-${dsarId}.json`,
  };
}

// --- Consent / CMP -----------------------------------------------------------

/** GET /admin/reliability/consent — consent stats + CMP config per store. */
export async function consentPage(client, orgId, url, { memberId = null } = {}, error = null) {
  const denied = await gateView(client, orgId, memberId, RELIABILITY_PRIVACY_PERMISSIONS.privacy);
  if (denied) return denied;
  const orgName = await getOrgName(client, orgId);
  const stores = await getStores(client);
  const storeId = url.searchParams.get("store") || stores[0]?.id || "";
  const stats = await consentStats(client, orgId, storeId ? { storeId } : {});
  const config = storeId ? await getCmpConfig(client, orgId, { storeId }) : null;
  const recent = storeId ? await listConsentRecords(client, orgId, { storeId }) : [];
  const body = `
${error ? `<p class="error">${escapeHtml(error)}</p>` : ""}
<h1>Consent &amp; CMP</h1>
<p>Visitor consent is stored by the sha256 of the consent cookie token — never the token itself. Granted can only move to withdrawn; rejected can only move to granted; granular can move to granted or withdrawn. The banner copy below is what visitors see.</p>
${privacyLinks()}
<form method="get" action="/admin/reliability/consent"><label>Store <select name="store"><option value="">— pick a store —</option>${stores.map((s) => `<option value="${s.id}"${s.id === storeId ? " selected" : ""}>${escapeHtml(s.name)}</option>`).join("")}</select></label> <button type="submit">Show</button></form>
${storeId ? `
<h2>Consent counts — this store</h2>
${table(["Status", "Visitors"], stats.map((s) => [escapeHtml(s.status), String(s.count)]))}
<h2>Consent banner (CMP)</h2>
<form method="post" action="/admin/reliability/cmp/save"><input type="hidden" name="store_id" value="${escapeHtml(storeId)}">
<p><label>Title <input type="text" name="banner_title" value="${escapeHtml(config?.bannerCopy?.title ?? "")}"></label></p>
<p><label>Message <input type="text" name="banner_message" value="${escapeHtml(config?.bannerCopy?.message ?? "")}"></label></p>
<p><label>Enabled <select name="enabled"><option value="1"${config?.enabled !== false ? " selected" : ""}>yes</option><option value="0"${config?.enabled === false ? " selected" : ""}>no</option></select></label>
<button type="submit">Save banner</button></p></form>
<h2>Recent consent records</h2>
${table(["Visitor (hash)", "Status", "Updated"], recent.slice(0, 50).map((r) => [
  escapeHtml(r.visitorTokenHash.slice(0, 12)),
  escapeHtml(r.status),
  escapeHtml(String(r.updatedAt)),
]))}
` : "<p>Pick a store to see its consent counts and banner.</p>"}
`;
  return { status: 200, html: renderAdminPage({ orgName, title: "Consent & CMP", body }) };
}

/** POST /admin/reliability/cmp/save — upsert the banner config for one store. */
export async function cmpSaveRoute(client, orgId, { form, memberId, traceId }) {
  const denied = await denyWithoutPermission(client, orgId, memberId, RELIABILITY_PRIVACY_PERMISSIONS.privacy);
  if (denied) return denied;
  const storeId = (form.get("store_id") ?? "").trim() || null;
  try {
    const bannerCopy = {
      title: (form.get("banner_title") ?? "").trim(),
      message: (form.get("banner_message") ?? "").trim(),
    };
    const config = await saveCmpConfig(client, orgId, { storeId, bannerCopy, enabled: form.get("enabled") !== "0" });
    await writeAdminAudit(client, { orgId, memberId, entityType: "reliability_cmp_configs", entityId: config.id, action: "reliability_cmp_config_saved", details: { store_id: storeId, enabled: config.enabled }, traceId });
    return { status: 303, redirect: `/admin/reliability/consent?store=${storeId ?? ""}` };
  } catch (err) {
    return consentPage(client, orgId, pageUrl({ store: storeId ?? "" }), { memberId }, err.message);
  }
}

// --- Retention ---------------------------------------------------------------

/** GET /admin/reliability/retention — policies + dry-run history. */
export async function retentionPage(client, orgId, url, { memberId = null } = {}, error = null) {
  const denied = await gateView(client, orgId, memberId, RELIABILITY_PRIVACY_PERMISSIONS.privacy);
  if (denied) return denied;
  const orgName = await getOrgName(client, orgId);
  const policies = await listRetentionPolicies(client, orgId);
  const runs = await listRetentionRuns(client, orgId);
  const body = `
${error ? `<p class="error">${escapeHtml(error)}</p>` : ""}
<h1>Retention</h1>
<p>Owner-set retention per data class. Nothing is deleted without an explicit enabled policy. A dry run only counts — execution is a separate owner-approved action on a specific run, and it applies only that run's recorded report. Orders are never deleted: the orders_pii class only anonymizes customer personal data. Audit events are counted but never deleted — the journal is append-only.</p>
${privacyLinks()}
<h2>Policies</h2>
${table(["Data class", "Retain (days)", "Enabled"], policies.map((p) => [
  escapeHtml(p.dataClass),
  String(p.retainDays),
  p.enabled ? "yes" : "no",
]))}
<h3>Set a policy</h3>
<form method="post" action="/admin/reliability/retention/policy">
<p><label>Data class <select name="data_class">${RETENTION_DATA_CLASSES.map((c) => `<option value="${c}">${escapeHtml(c)}</option>`).join("")}</select></label>
<label>Retain days <input type="number" name="retain_days" min="1" max="3650" required></label>
<label>Enabled <select name="enabled"><option value="1">yes</option><option value="0">no</option></select></label>
<button type="submit">Save policy</button></p></form>
<h2>Dry run</h2>
<form method="post" action="/admin/reliability/retention/dry-run"><p><button type="submit">Run a dry run for all enabled policies</button></p></form>
<p>The scheduler's <code>retention_enforce</code> job creates dry runs the same way — execution is always a human action here.</p>
<h2>Runs</h2>
${table(["Status", "Report", "Executed", ""], runs.map((r) => [
  escapeHtml(r.status),
  escapeHtml(JSON.stringify(r.report?.perClass ?? {})),
  r.executedAt ? escapeHtml(String(r.executedAt)) : "—",
  r.status === "dry_run"
    ? `<form method="post" action="/admin/reliability/retention/${r.id}/execute" style="display:inline"><button type="submit">Execute</button></form> <form method="post" action="/admin/reliability/retention/${r.id}/cancel" style="display:inline"><button type="submit">Cancel</button></form>`
    : "",
]))}
`;
  return { status: 200, html: renderAdminPage({ orgName, title: "Retention", body }) };
}

/** POST /admin/reliability/retention/policy */
export async function retentionPolicyRoute(client, orgId, { form, memberId, traceId }) {
  const denied = await denyWithoutPermission(client, orgId, memberId, RELIABILITY_PRIVACY_PERMISSIONS.privacy);
  if (denied) return denied;
  try {
    const policy = await setRetentionPolicy(client, orgId, {
      dataClass: form.get("data_class") ?? "",
      retainDays: Number(form.get("retain_days")),
      enabled: form.get("enabled") === "1",
    });
    await writeAdminAudit(client, { orgId, memberId, entityType: "reliability_retention_policies", entityId: policy.id, action: "reliability_retention_policy_set", details: { data_class: policy.dataClass, retain_days: policy.retainDays, enabled: policy.enabled }, traceId });
    return { status: 303, redirect: "/admin/reliability/retention" };
  } catch (err) {
    return retentionPage(client, orgId, pageUrl(), { memberId }, err.message);
  }
}

/** POST /admin/reliability/retention/dry-run */
export async function retentionDryRunRoute(client, orgId, { memberId, traceId }) {
  const denied = await denyWithoutPermission(client, orgId, memberId, RELIABILITY_PRIVACY_PERMISSIONS.privacy);
  if (denied) return denied;
  try {
    const run = await dryRunRetention(client, orgId);
    await writeAdminAudit(client, { orgId, memberId, entityType: "reliability_retention_runs", entityId: run.id, action: "reliability_retention_dry_run", details: { report: run.report }, traceId });
    return { status: 303, redirect: "/admin/reliability/retention" };
  } catch (err) {
    return retentionPage(client, orgId, pageUrl(), { memberId }, err.message);
  }
}

/** POST /admin/reliability/retention/:id/execute */
export async function retentionExecuteRoute(client, orgId, { runId, memberId, traceId }) {
  const denied = await denyWithoutPermission(client, orgId, memberId, RELIABILITY_PRIVACY_PERMISSIONS.privacy);
  if (denied) return denied;
  try {
    const { run, applied } = await executeRetentionRun(client, orgId, runId);
    await writeAdminAudit(client, { orgId, memberId, entityType: "reliability_retention_runs", entityId: run.id, action: "reliability_retention_executed", details: { applied }, traceId });
    return { status: 303, redirect: "/admin/reliability/retention" };
  } catch (err) {
    return retentionPage(client, orgId, pageUrl(), { memberId }, err.message);
  }
}

/** POST /admin/reliability/retention/:id/cancel */
export async function retentionCancelRoute(client, orgId, { runId, memberId, traceId }) {
  const denied = await denyWithoutPermission(client, orgId, memberId, RELIABILITY_PRIVACY_PERMISSIONS.privacy);
  if (denied) return denied;
  try {
    const run = await cancelRetentionRun(client, orgId, runId);
    await writeAdminAudit(client, { orgId, memberId, entityType: "reliability_retention_runs", entityId: run.id, action: "reliability_retention_cancelled", details: { status: run.status }, traceId });
    return { status: 303, redirect: "/admin/reliability/retention" };
  } catch (err) {
    return retentionPage(client, orgId, pageUrl(), { memberId }, err.message);
  }
}
