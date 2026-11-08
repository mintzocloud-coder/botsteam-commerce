// @botsteam-commerce/storefront — Wave 0066, Reliability (Builder B):
// Outbox dead-letter queue admin page.
//
// INTEGRATOR WIRING (admin.mjs / server.mjs — this file changes
// neither; the integrator adds the dispatch):
//   import { dlqPage, dlqRedriveRoute, dlqDiscardRoute } from "./reliability-dlq-pages.mjs";
//   // handleAdmin POST (CSRF is checked in handleAdmin before
//   // dispatch, exactly as for the 0061 BI routes):
//   //   /admin/reliability/dlq/:id/redrive  -> dlqRedriveRoute
//   //   /admin/reliability/dlq/:id/discard -> dlqDiscardRoute
//   // handleAdmin GET:
//   //   /admin/reliability/dlq             -> dlqPage
//   // + ADMIN_NAV entry: { href: "/admin/reliability/dlq", label: "Dead-letter Queue" }.
//   // The engine import below is relative because the
//   // @botsteam-commerce/commerce-core index does not export
//   // reliability-dlq.mjs yet; once the coordinator adds the export
//   // the integrator may switch it to the package import.
//
// Permission: reliability.dlq.manage.
//
// Honesty rules: a redrive retries delivery through the relay —
// it never claims the message was delivered, and a redriven row
// that fails again returns to dead. A discard drops the retry,
// it never deletes the outbox row and never claims delivery.

import { escapeHtml } from "./render.mjs";
import {
  renderAdminPage,
  table,
  getOrgName,
  writeAdminAudit,
  denyWithoutPermission,
} from "./admin.mjs";
import {
  listDlq,
  redriveDlq,
  discardDlq,
} from "../../../packages/commerce-core/src/reliability-dlq.mjs";

export const RELIABILITY_DLQ_PERMISSIONS = {
  dlq: "reliability.dlq.manage",
};

async function gateView(client, orgId, memberId, permission) {
  if (memberId === null || memberId === undefined) return null;
  return denyWithoutPermission(client, orgId, memberId, permission);
}

/** GET /admin/reliability/dlq — dead-letter outbox rows, newest first. */
export async function dlqPage(client, orgId, url, { memberId = null } = {}, error = null) {
  const denied = await gateView(client, orgId, memberId, RELIABILITY_DLQ_PERMISSIONS.dlq);
  if (denied) return denied;
  const orgName = await getOrgName(client, orgId);
  const status = url.searchParams.get("status") || "";
  const rows = await listDlq(client, orgId, { status: status || null });
  const deadCount = rows.filter((r) => r.status === "dead").length;
  const body = `
${error ? `<p class="error">${escapeHtml(error)}</p>` : ""}
<h1>Dead-letter Queue</h1>
<p>Outbox messages that failed every delivery attempt (5 by default) land here. Redrive puts the message back to pending so the relay tries again — it never claims delivery, and a redriven message that fails again returns to dead. Discard drops the retry; the outbox row stays dead. Nothing here is ever delivered by this page itself.</p>
<p><a href="/admin/reliability/dr">DR Restore Drill</a></p>
<p><a href="/admin/reliability/dlq">All</a> &middot; <a href="/admin/reliability/dlq?status=dead">Dead${deadCount > 0 ? ` (${deadCount})` : ""}</a> &middot; <a href="/admin/reliability/dlq?status=redriven">Redriven</a> &middot; <a href="/admin/reliability/dlq?status=discarded">Discarded</a></p>
${table(["Destination", "Event", "Attempts", "Failure reason", "Status", "Redriven at", ""], rows.map((r) => [
  escapeHtml(r.destination),
  escapeHtml(r.eventType),
  String(r.attempts),
  escapeHtml(r.failureReason),
  escapeHtml(r.status),
  r.redrivenAt ? escapeHtml(r.redrivenAt.toISOString().slice(0, 19).replace("T", " ")) : "—",
  r.status === "dead"
    ? `<form method="post" action="/admin/reliability/dlq/${r.id}/redrive" style="display:inline"><input type="hidden" name="dlq_id" value="${r.id}"><button type="submit">Redrive</button></form> <form method="post" action="/admin/reliability/dlq/${r.id}/discard" style="display:inline"><input type="hidden" name="dlq_id" value="${r.id}"><button type="submit">Discard</button></form>`
    : "",
]))}
`;
  return { status: 200, html: renderAdminPage({ orgName, title: "Dead-letter Queue", body }) };
}

/** POST /admin/reliability/dlq/:id/redrive — retry a dead message. */
export async function dlqRedriveRoute(client, orgId, { form, dlqId, memberId, traceId } = {}) {
  const denied = await denyWithoutPermission(client, orgId, memberId, RELIABILITY_DLQ_PERMISSIONS.dlq);
  if (denied) return denied;
  const id = dlqId ?? form?.get("dlq_id") ?? "";
  try {
    if (!id) throw new Error("Pick a dead-letter message first.");
    const redriven = await redriveDlq(client, orgId, id);
    await writeAdminAudit(client, {
      orgId,
      memberId,
      entityType: "reliability_dlq_messages",
      entityId: redriven.id,
      action: "reliability_dlq_redriven",
      details: { outbox_message_id: redriven.outboxMessageId, status: redriven.status },
      traceId,
    });
    return { status: 303, redirect: "/admin/reliability/dlq" };
  } catch (err) {
    return dlqPage(client, orgId, { searchParams: new URLSearchParams() }, { memberId }, err.message);
  }
}

/** POST /admin/reliability/dlq/:id/discard — drop the retry for a dead message. */
export async function dlqDiscardRoute(client, orgId, { form, dlqId, memberId, traceId } = {}) {
  const denied = await denyWithoutPermission(client, orgId, memberId, RELIABILITY_DLQ_PERMISSIONS.dlq);
  if (denied) return denied;
  const id = dlqId ?? form?.get("dlq_id") ?? "";
  try {
    if (!id) throw new Error("Pick a dead-letter message first.");
    const discarded = await discardDlq(client, orgId, id);
    await writeAdminAudit(client, {
      orgId,
      memberId,
      entityType: "reliability_dlq_messages",
      entityId: discarded.id,
      action: "reliability_dlq_discarded",
      details: { outbox_message_id: discarded.outboxMessageId, status: discarded.status },
      traceId,
    });
    return { status: 303, redirect: "/admin/reliability/dlq" };
  } catch (err) {
    return dlqPage(client, orgId, { searchParams: new URLSearchParams() }, { memberId }, err.message);
  }
}
