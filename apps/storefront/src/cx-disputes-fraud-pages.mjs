// cx-disputes-fraud-pages.mjs — Wave 0062, CX reliability admin pages:
// Supplier Disputes queue/detail + Fraud review queue/detail.
//
// NEW module: the integrator wires dispatch, nav and routes into
// admin.mjs / handleAdmin later. Page functions return
// { status: 200, html } and POST action functions return
// { status: 303, redirect } (or re-render the page with an error),
// following the biLeaksPage / biDetectLeaksRoute conventions in
// admin.mjs exactly: forms use URLSearchParams via form.get(...),
// writes call requirePermission first, every write is stamped by
// writeAdminAudit, and a refused member gets a 403 with nothing
// written.
//
// NOTE on helpers (integrator, Wave 0062): table, getStores,
// getOrgName and writeAdminAudit are imported from ./admin.mjs
// (exported there now). renderAdminPage stays local on purpose:
// this module renders a short CX nav, and its tests assert that
// output. Engines come from the core package index.
//
// CSRF and the owner session are enforced by the server /
// handleAdmin layer around these functions (server.mjs injects
// the csrf_token hidden input into every POST form and verifies
// it before dispatch), exactly as for the BI pages — these
// functions never see a request without a verified session.

import { escapeHtml, formatPrice } from "./render.mjs";
import { requirePermission } from "../../../packages/commerce-core/src/rbac.mjs";
import { table, getStores, getOrgName, writeAdminAudit } from "./admin.mjs";
import {
  DISPUTE_TYPES,
  DISPUTE_STATUSES,
  DISPUTE_EVIDENCE_TYPES,
  openDispute,
  addDisputeEvidence,
  transitionDispute,
  proposeResolution,
  resolveDispute,
  listDisputes,
  getDispute,
} from "@botsteam-commerce/commerce-core";
import {
  FRAUD_RULE_KEYS,
  FRAUD_REVIEW_THRESHOLD,
  getOrSeedFraudRules,
  setFraudRule,
  scoreOrder,
  transitionFraudReview,
  getFraudReview,
  listFraudReviews,
} from "@botsteam-commerce/commerce-core";

const CX_NAV = [
  { href: "/admin", label: "Overview" },
  { href: "/admin/stores", label: "Stores" },
  { href: "/admin/products", label: "Products" },
  { href: "/admin/orders", label: "Orders" },
  { href: "/admin/customers", label: "Customers" },
  { href: "/admin/cx/disputes", label: "Supplier Disputes" },
  { href: "/admin/cx/fraud", label: "Fraud Reviews" },
];

function renderAdminPage({ orgName, title, body }) {
  const nav = CX_NAV.map((n) => `<a href="${n.href}">${escapeHtml(n.label)}</a>`).join(" | ");
  return `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(title)} — Admin</title>
<meta name="robots" content="noindex, nofollow"></head>
<body>
<header><h1>Admin — ${escapeHtml(orgName)}</h1><nav>${nav}</nav></header>
<main><h2>${escapeHtml(title)}</h2>${body}</main>
</body>
</html>`;
}

async function denyWithoutPermission(client, orgId, memberId, permission) {
  try {
    await requirePermission(client, orgId, memberId, permission);
    return null;
  } catch (err) {
    if (err.code === "permission_denied") return { status: 403, html: "<h1>Forbidden</h1>" };
    throw err;
  }
}

function errorBlock(error) {
  return error ? `<p class="error">${escapeHtml(error)}</p>` : "";
}

export async function disputesQueuePage(client, orgId, url, error = null) {
  const orgName = await getOrgName(client, orgId);
  const stores = await getStores(client);
  const storeId = url.searchParams.get("store") || "";
  const supplierId = url.searchParams.get("supplier") || "";
  const status = url.searchParams.get("status") || "";
  const disputes = await listDisputes(client, orgId, {
    storeId: storeId || null,
    supplierId: supplierId || null,
    status: status || null,
  });
  const { rows: suppliers } = await client.query("SELECT id, name FROM suppliers ORDER BY name");
  const supplierNames = new Map(suppliers.map((s) => [s.id, s.name]));
  const body = `
${errorBlock(error)}
<h1>Supplier Disputes</h1>
<p>Owner-managed dispute cases against suppliers. Resolving a case records the agreed amounts on the case only — it moves no money. An actual refund goes through the refunds flow and is linked here as refund evidence.</p>
<form method="get" action="/admin/cx/disputes"><label>Store <select name="store"><option value="">All stores</option>${stores.map((s) => `<option value="${s.id}"${s.id === storeId ? " selected" : ""}>${escapeHtml(s.name)}</option>`).join("")}</select></label> <label>Supplier <select name="supplier"><option value="">All suppliers</option>${suppliers.map((s) => `<option value="${s.id}"${s.id === supplierId ? " selected" : ""}>${escapeHtml(s.name)}</option>`).join("")}</select></label> <label>Status <select name="status"><option value="">All statuses</option>${DISPUTE_STATUSES.map((s) => `<option value="${s}"${s === status ? " selected" : ""}>${escapeHtml(s)}</option>`).join("")}</select></label> <button type="submit">Filter</button></form>
<h2>Open a dispute</h2>
<form method="post" action="/admin/cx/disputes/open"><label>Store <select name="store_id"><option value="">—</option>${stores.map((s) => `<option value="${s.id}">${escapeHtml(s.name)}</option>`).join("")}</select></label> <label>Supplier <select name="supplier_id" required>${suppliers.map((s) => `<option value="${s.id}">${escapeHtml(s.name)}</option>`).join("")}</select></label> <label>Type <select name="dispute_type">${DISPUTE_TYPES.map((t) => `<option value="${t}">${escapeHtml(t)}</option>`).join("")}</select></label> <label>Amount (minor) <input name="amount_minor" type="number" min="0"></label> <label>Currency <input name="currency" maxlength="3" placeholder="USD"></label> <label>Summary <input name="summary" required></label> <button type="submit">Open dispute</button></form>
<h2>Disputes</h2>
${table(["Opened", "Supplier", "Type", "Summary", "Amount", "Status", ""], disputes.map((d) => [
  escapeHtml(new Date(d.createdAt).toISOString().slice(0, 10)),
  escapeHtml(supplierNames.get(d.supplierId) ?? d.supplierId),
  escapeHtml(d.disputeType),
  escapeHtml(d.summary),
  d.amountMinor === null ? "—" : formatPrice(d.amountMinor, d.currency ?? "USD"),
  escapeHtml(d.status),
  `<a href="/admin/cx/disputes/${d.id}">View</a>`,
]))}
<p><a href="/admin/cx/fraud">Fraud Reviews</a></p>`;
  return { status: 200, html: renderAdminPage({ orgName, title: "Supplier Disputes", body }) };
}

export async function disputeDetailPage(client, orgId, disputeId, url = null, error = null) {
  const orgName = await getOrgName(client, orgId);
  let dispute;
  try {
    dispute = await getDispute(client, orgId, disputeId);
  } catch (err) {
    return { status: 200, html: renderAdminPage({ orgName, title: "Supplier Dispute", body: `${errorBlock(err.message)}<p>No such dispute.</p>` }) };
  }
  const { rows: [supplier] } = await client.query("SELECT name FROM suppliers WHERE id = $1", [dispute.supplierId]);
  const evidenceLabel = (e) => (e.referenceId ? `${e.evidenceType}:${String(e.referenceId).slice(0, 8)}` : e.evidenceType);
  const body = `
${errorBlock(error)}
<h1>Supplier Dispute</h1>
<p>Supplier: <strong>${escapeHtml(supplier?.name ?? dispute.supplierId)}</strong> · Type: <strong>${escapeHtml(dispute.disputeType)}</strong> · Status: <strong>${escapeHtml(dispute.status)}</strong></p>
<p>${escapeHtml(dispute.summary)}</p>
<p>Amount: <strong>${dispute.amountMinor === null ? "—" : formatPrice(dispute.amountMinor, dispute.currency ?? "USD")}</strong>${dispute.resolution ? ` · Resolution: <strong>${escapeHtml(dispute.resolution)}</strong>` : ""}</p>
<h2>Evidence</h2>
${table(["Type", "Reference", "Note", "Added"], dispute.evidence.map((e) => [
  escapeHtml(e.evidenceType),
  escapeHtml(evidenceLabel(e)),
  escapeHtml(e.note || "—"),
  escapeHtml(new Date(e.createdAt).toISOString().slice(0, 10)),
]))}
${dispute.status === "resolved" || dispute.status === "closed" ? "<p>This dispute is closed to new evidence.</p>" : `
<h2>Add evidence</h2>
<form method="post" action="/admin/cx/disputes/${dispute.id}/evidence"><label>Type <select name="evidence_type">${DISPUTE_EVIDENCE_TYPES.map((t) => `<option value="${t}">${escapeHtml(t)}</option>`).join("")}</select></label> <label>Reference ID <input name="reference_id" placeholder="UUID of the order, purchase, tracking event or refund"></label> <label>Note <input name="note"></label> <button type="submit">Add evidence</button></form>
<h2>Propose a resolution</h2>
<form method="post" action="/admin/cx/disputes/${dispute.id}/propose"><label>Resolution <input name="resolution" required></label> <button type="submit">Propose resolution</button></form>
<h2>Resolve</h2>
<p>Records the agreed amounts on the case only — it moves no money. Issue any actual refund through the refunds flow and link it as refund evidence.</p>
<form method="post" action="/admin/cx/disputes/${dispute.id}/resolve"><label>Amount (minor) <input name="amount_minor" type="number" min="0"></label> <label>Currency <input name="currency" maxlength="3" placeholder="USD"></label> <label>Resolution <input name="resolution"></label> <button type="submit">Resolve dispute</button></form>
<form method="post" action="/admin/cx/disputes/${dispute.id}/close"><button type="submit">Close dispute</button></form>`}
<p><a href="/admin/cx/disputes">Back to disputes</a></p>`;
  return { status: 200, html: renderAdminPage({ orgName, title: "Supplier Dispute", body }) };
}

export async function fraudQueuePage(client, orgId, url, error = null) {
  const orgName = await getOrgName(client, orgId);
  const stores = await getStores(client);
  const storeId = url.searchParams.get("store") || "";
  const status = url.searchParams.get("status") || "";
  const reviews = await listFraudReviews(client, orgId, { storeId: storeId || null, status: status || null });
  const rules = await getOrSeedFraudRules(client, orgId);
  const body = `
${errorBlock(error)}
<h1>Fraud Reviews</h1>
<p>Scoring never auto-cancels an order and never blocks a payment — a score at or above ${FRAUD_REVIEW_THRESHOLD} opens a review for the owner to decide. The billing/shipping mismatch rule cannot be evaluated: no billing or shipping address is stored per order, so it always scores 0 and says so.</p>
<form method="get" action="/admin/cx/fraud"><label>Store <select name="store"><option value="">All stores</option>${stores.map((s) => `<option value="${s.id}"${s.id === storeId ? " selected" : ""}>${escapeHtml(s.name)}</option>`).join("")}</select></label> <label>Status <select name="status"><option value="">All statuses</option>${["flagged", "reviewing", "cleared", "confirmed_fraud"].map((s) => `<option value="${s}"${s === status ? " selected" : ""}>${escapeHtml(s)}</option>`).join("")}</select></label> <button type="submit">Filter</button></form>
<h2>Score an order</h2>
<form method="post" action="/admin/cx/fraud/score"><label>Order ID <input name="order_id" required placeholder="UUID"></label> <button type="submit">Score order</button></form>
<h2>Rules</h2>
${table(["Rule", "Enabled", "Weight", "Config"], rules.map((r) => [
  escapeHtml(r.ruleKey),
  r.enabled ? "yes" : "no",
  String(r.weight),
  escapeHtml(JSON.stringify(r.config)),
]))}
<h2>Set a rule</h2>
<form method="post" action="/admin/cx/fraud/rules"><label>Rule <select name="rule_key">${FRAUD_RULE_KEYS.map((k) => `<option value="${k}">${escapeHtml(k)}</option>`).join("")}</select></label> <label>Weight <input name="weight" type="number" min="0" max="100" required></label> <label>Enabled <select name="enabled"><option value="1">yes</option><option value="0">no</option></select></label> <button type="submit">Save rule</button></form>
<h2>Reviews</h2>
${table(["Opened", "Order", "Score", "Triggered rules", "Status", ""], reviews.map((r) => [
  escapeHtml(new Date(r.createdAt).toISOString().slice(0, 10)),
  escapeHtml(String(r.orderId).slice(0, 8)),
  String(r.score),
  escapeHtml(r.triggeredRules.filter((t) => t.points > 0).map((t) => t.rule).join(", ") || "—"),
  escapeHtml(r.status),
  `<a href="/admin/cx/fraud/${r.id}">Review</a>`,
]))}
<p><a href="/admin/cx/disputes">Supplier Disputes</a></p>`;
  return { status: 200, html: renderAdminPage({ orgName, title: "Fraud Reviews", body }) };
}

export async function fraudReviewDetailPage(client, orgId, reviewId, url = null, error = null) {
  const orgName = await getOrgName(client, orgId);
  let review;
  try {
    review = await getFraudReview(client, orgId, reviewId);
  } catch (err) {
    return { status: 200, html: renderAdminPage({ orgName, title: "Fraud Review", body: `${errorBlock(err.message)}<p>No such review.</p>` }) };
  }
  const { rows: [order] } = await client.query(
    "SELECT order_number, total_minor, currency, status FROM merchant_orders WHERE id = $1",
    [review.orderId],
  );
  const body = `
${errorBlock(error)}
<h1>Fraud Review</h1>
<p>Order: <strong>${escapeHtml(order?.order_number ?? String(review.orderId).slice(0, 8))}</strong> · Total: <strong>${order ? formatPrice(order.total_minor, order.currency) : "—"}</strong> · Order status: <strong>${escapeHtml(order?.status ?? "—")}</strong> · Score: <strong>${review.score}</strong> / ${FRAUD_REVIEW_THRESHOLD} threshold · Status: <strong>${escapeHtml(review.status)}</strong></p>
<p>Confirming fraud records the decision only — it cancels no order and touches no payment.</p>
<h2>Triggered rules</h2>
${table(["Rule", "Points", "Evidence"], review.triggeredRules.map((t) => [
  escapeHtml(t.rule),
  String(t.points),
  escapeHtml(JSON.stringify(t.evidence ?? {})),
]))}
${review.status === "flagged" ? `
<form method="post" action="/admin/cx/fraud/${review.id}/reviewing"><button type="submit">Start reviewing</button></form>
<form method="post" action="/admin/cx/fraud/${review.id}/clear"><button type="submit">Clear</button></form>` : ""}
${review.status === "reviewing" ? `
<form method="post" action="/admin/cx/fraud/${review.id}/clear"><button type="submit">Clear</button></form>
<form method="post" action="/admin/cx/fraud/${review.id}/confirm-fraud"><button type="submit">Confirm fraud</button></form>` : ""}
<p><a href="/admin/cx/fraud">Back to fraud reviews</a></p>`;
  return { status: 200, html: renderAdminPage({ orgName, title: "Fraud Review", body }) };
}

// --- POST actions (dispatched by admin.mjs once wired) ---

export async function disputeCreateRoute(client, orgId, { form, memberId, traceId }) {
  const denied = await denyWithoutPermission(client, orgId, memberId, "cx.disputes.manage");
  if (denied) return denied;
  try {
    const amountRaw = (form.get("amount_minor") ?? "").trim();
    const dispute = await openDispute(client, orgId, {
      storeId: form.get("store_id") || null,
      supplierId: form.get("supplier_id"),
      supplierPurchaseId: form.get("supplier_purchase_id") || null,
      orderId: form.get("order_id") || null,
      disputeType: form.get("dispute_type"),
      amountMinor: amountRaw === "" ? null : Number(amountRaw),
      currency: (form.get("currency") ?? "").trim() || null,
      summary: form.get("summary"),
    });
    await writeAdminAudit(client, { orgId, memberId, entityType: "cx_supplier_disputes", entityId: dispute.id, action: "cx_dispute_opened", details: { supplier_id: dispute.supplierId, dispute_type: dispute.disputeType }, traceId });
    return { status: 303, redirect: `/admin/cx/disputes/${dispute.id}` };
  } catch (err) {
    return disputesQueuePage(client, orgId, { searchParams: new URLSearchParams() }, err.message);
  }
}

export async function disputeEvidenceRoute(client, orgId, { disputeId, form, memberId, traceId }) {
  const denied = await denyWithoutPermission(client, orgId, memberId, "cx.disputes.manage");
  if (denied) return denied;
  try {
    const { evidence } = await addDisputeEvidence(client, orgId, disputeId, {
      evidenceType: form.get("evidence_type"),
      referenceId: (form.get("reference_id") ?? "").trim() || null,
      note: form.get("note") ?? "",
      createdBy: memberId,
    });
    await writeAdminAudit(client, { orgId, memberId, entityType: "cx_dispute_evidence", entityId: evidence.id, action: "cx_dispute_evidence_added", details: { dispute_id: disputeId, evidence_type: evidence.evidenceType }, traceId });
    return { status: 303, redirect: `/admin/cx/disputes/${disputeId}` };
  } catch (err) {
    return disputeDetailPage(client, orgId, disputeId, null, err.message);
  }
}

export async function disputeProposeRoute(client, orgId, { disputeId, form, memberId, traceId }) {
  const denied = await denyWithoutPermission(client, orgId, memberId, "cx.disputes.manage");
  if (denied) return denied;
  try {
    await proposeResolution(client, orgId, disputeId, form.get("resolution"), { memberId });
    await writeAdminAudit(client, { orgId, memberId, entityType: "cx_supplier_disputes", entityId: disputeId, action: "cx_dispute_resolution_proposed", details: {}, traceId });
    return { status: 303, redirect: `/admin/cx/disputes/${disputeId}` };
  } catch (err) {
    return disputeDetailPage(client, orgId, disputeId, null, err.message);
  }
}

export async function disputeResolveRoute(client, orgId, { disputeId, form, memberId, traceId }) {
  const denied = await denyWithoutPermission(client, orgId, memberId, "cx.disputes.manage");
  if (denied) return denied;
  try {
    const amountRaw = (form.get("amount_minor") ?? "").trim();
    await resolveDispute(client, orgId, disputeId, {
      amountMinor: amountRaw === "" ? null : Number(amountRaw),
      currency: (form.get("currency") ?? "").trim() || null,
      resolution: (form.get("resolution") ?? "").trim() || null,
      memberId,
    });
    await writeAdminAudit(client, { orgId, memberId, entityType: "cx_supplier_disputes", entityId: disputeId, action: "cx_dispute_resolved", details: { amount_minor: amountRaw === "" ? null : Number(amountRaw) }, traceId });
    return { status: 303, redirect: `/admin/cx/disputes/${disputeId}` };
  } catch (err) {
    return disputeDetailPage(client, orgId, disputeId, null, err.message);
  }
}

export async function disputeTransitionRoute(client, orgId, { disputeId, toStatus, memberId, traceId }) {
  const denied = await denyWithoutPermission(client, orgId, memberId, "cx.disputes.manage");
  if (denied) return denied;
  try {
    await transitionDispute(client, orgId, disputeId, toStatus, { memberId });
    await writeAdminAudit(client, { orgId, memberId, entityType: "cx_supplier_disputes", entityId: disputeId, action: `cx_dispute_${toStatus}`, details: {}, traceId });
    return { status: 303, redirect: `/admin/cx/disputes/${disputeId}` };
  } catch (err) {
    return disputeDetailPage(client, orgId, disputeId, null, err.message);
  }
}

export async function fraudScoreRoute(client, orgId, { form, memberId, traceId }) {
  const denied = await denyWithoutPermission(client, orgId, memberId, "cx.fraud.review");
  if (denied) return denied;
  const orderId = (form.get("order_id") ?? "").trim();
  try {
    const result = await scoreOrder(client, orgId, orderId);
    await writeAdminAudit(client, { orgId, memberId, entityType: "cx_fraud_reviews", entityId: result.review?.id ?? orderId, action: "cx_fraud_order_scored", details: { order_id: orderId, score: result.score, review_id: result.review?.id ?? null }, traceId });
    return { status: 303, redirect: result.review ? `/admin/cx/fraud/${result.review.id}` : "/admin/cx/fraud" };
  } catch (err) {
    return fraudQueuePage(client, orgId, { searchParams: new URLSearchParams() }, err.message);
  }
}

export async function fraudRuleRoute(client, orgId, { form, memberId, traceId }) {
  const denied = await denyWithoutPermission(client, orgId, memberId, "cx.fraud.review");
  if (denied) return denied;
  try {
    const rule = await setFraudRule(client, orgId, form.get("rule_key"), {
      weight: Number(form.get("weight")),
      enabled: form.get("enabled") !== "0",
    });
    await writeAdminAudit(client, { orgId, memberId, entityType: "cx_fraud_rules", entityId: rule.id, action: "cx_fraud_rule_set", details: { rule_key: rule.ruleKey, weight: rule.weight, enabled: rule.enabled }, traceId });
    return { status: 303, redirect: "/admin/cx/fraud" };
  } catch (err) {
    return fraudQueuePage(client, orgId, { searchParams: new URLSearchParams() }, err.message);
  }
}

export async function fraudReviewTransitionRoute(client, orgId, { reviewId, toStatus, memberId, traceId }) {
  const denied = await denyWithoutPermission(client, orgId, memberId, "cx.fraud.review");
  if (denied) return denied;
  try {
    await transitionFraudReview(client, orgId, reviewId, toStatus, { memberId });
    await writeAdminAudit(client, { orgId, memberId, entityType: "cx_fraud_reviews", entityId: reviewId, action: `cx_fraud_review_${toStatus}`, details: {}, traceId });
    return { status: 303, redirect: `/admin/cx/fraud/${reviewId}` };
  } catch (err) {
    return fraudReviewDetailPage(client, orgId, reviewId, null, err.message);
  }
}
