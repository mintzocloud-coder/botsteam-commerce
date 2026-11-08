// @botsteam-commerce/storefront — Wave 0062 CX reliability admin
// pages (delivery promises, promise accuracy, duty rates, dunning).
//
// NEW module: the integrator wires dispatch + nav into admin.mjs
// later (routes are listed at the bottom of this file). It is NOT
// imported by admin.mjs yet, so these pages are unreachable by
// HTTP until that wiring lands — the tests below call the page and
// route functions directly.
//
// Conventions copied from admin.mjs (biLeaksPage + its POST
// dispatch). Helpers (renderAdminPage / table / getOrgName /
// getStores / writeAdminAudit / denyWithoutPermission) are now
// imported from ./admin.mjs — no local copies. The session +
// CSRF gates live in handleAdmin/server.mjs and run BEFORE
// dispatch, so — exactly like the BI routes — these route
// functions assume they are called post-CSRF-check and only
// enforce the RBAC permission themselves.
//
// Permissions (already in RBAC_PERMISSIONS):
// - views: cx.promises.view
// - duty edits + import backfill: cx.duty.manage
// - dunning actions: cx.dunning.manage
// - record-delivery + accuracy recompute: cx.promises.view (the
//   only promises permission that exists; both only record facts
//   already observed, they never invent a delivery or a rate).
// A null memberId fails closed (denied) — hasPermission returns
// false for it. Page functions take an optional { memberId }:
// when the wiring passes one, the view permission is enforced;
// when it does not (the BI GET pattern — the owner session gate
// already ran), the page renders.

import { escapeHtml, formatPrice } from "./render.mjs";
import {
  renderAdminPage,
  table,
  getStores,
  getOrgName,
  writeAdminAudit,
  denyWithoutPermission,
} from "./admin.mjs";
import { findStuckPayments } from "@botsteam-commerce/commerce-core";
import {
  listPromises,
  recordDelivery,
  getPromiseAccuracy,
  recomputePromiseOutcomes,
} from "@botsteam-commerce/commerce-core";
import {
  listDutyRates,
  setDutyRate,
  backfillProductOriginFromImports,
} from "@botsteam-commerce/commerce-core";
import {
  listDunningAttempts,
  scheduleDunningAttempt,
  transitionDunningAttempt,
  resolveDunningAttempt,
  DUNNING_ACTIONS,
} from "@botsteam-commerce/commerce-core";

function cxLinks() {
  return `<p><a href="/admin/cx/promises">Delivery Promises</a> &middot; <a href="/admin/cx/accuracy">Promise Accuracy</a> &middot; <a href="/admin/cx/duty">Duty Rates</a> &middot; <a href="/admin/cx/dunning">Dunning</a></p>`;
}

async function gateView(client, orgId, memberId) {
  if (memberId === null || memberId === undefined) return null;
  return denyWithoutPermission(client, orgId, memberId, "cx.promises.view");
}

/** GET /admin/cx/promises — every recorded promise, with filters and a record-delivery form per pending row. */
export async function promisesPage(client, orgId, url, { memberId = null } = {}, error = null) {
  const denied = await gateView(client, orgId, memberId);
  if (denied) return denied;
  const orgName = await getOrgName(client, orgId);
  const stores = await getStores(client);
  const storeId = url.searchParams.get("store") || "";
  const supplierId = url.searchParams.get("supplier") || "";
  const outcome = url.searchParams.get("outcome") || "";
  const from = url.searchParams.get("from") || "";
  const to = url.searchParams.get("to") || "";
  const promises = await listPromises(client, orgId, {
    storeId: storeId || null,
    supplierId: supplierId || null,
    outcome: outcome || null,
    from: from || null,
    to: to || null,
  });
  const { rows: suppliers } = await client.query("SELECT id, name FROM suppliers WHERE org_id = $1 ORDER BY name", [orgId]);
  const today = new Date().toISOString().slice(0, 10);
  const body = `
${error ? `<p class="error">${escapeHtml(error)}</p>` : ""}
<h1>Delivery Promises</h1>
<p>One promised date range per order line, computed at placement from the supplier offer's lead time + the transit estimate for the shipping country. An outcome is a recorded fact — a promise is never marked delivered until a delivery is actually recorded.</p>
${cxLinks()}
<form method="get" action="/admin/cx/promises"><label>Store <select name="store"><option value="">All stores</option>${stores.map((s) => `<option value="${s.id}"${s.id === storeId ? " selected" : ""}>${escapeHtml(s.name)}</option>`).join("")}</select></label> <label>Supplier <select name="supplier"><option value="">All suppliers</option>${suppliers.map((s) => `<option value="${s.id}"${s.id === supplierId ? " selected" : ""}>${escapeHtml(s.name)}</option>`).join("")}</select></label> <label>Outcome <select name="outcome"><option value="">All outcomes</option>${["pending", "on_time", "late", "unknown"].map((o) => `<option value="${o}"${o === outcome ? " selected" : ""}>${escapeHtml(o)}</option>`).join("")}</select></label> <label>From <input type="date" name="from" value="${escapeHtml(from)}"></label> <label>To <input type="date" name="to" value="${escapeHtml(to)}"></label> <button type="submit">Filter</button></form>
<h2>Promises</h2>
${table(["Promised", "Order", "Supplier", "Basis", "Outcome", "Delivered", ""], promises.map((p) => {
  const supplier = suppliers.find((s) => s.id === p.supplierId);
  return [
    escapeHtml(`${p.promisedFrom} – ${p.promisedTo}`),
    escapeHtml(String(p.orderId).slice(0, 8)),
    escapeHtml(supplier?.name ?? "—"),
    escapeHtml(p.basis),
    escapeHtml(p.outcome),
    p.actualDeliveredAt ? escapeHtml(new Date(p.actualDeliveredAt).toISOString().slice(0, 10)) : "—",
    p.outcome === "pending"
      ? `<form method="post" action="/admin/cx/promises/${p.id}/deliver" style="display:inline"><input type="date" name="delivered_at" value="${today}" required> <button type="submit">Record delivery</button></form>`
      : "",
  ];
}))}`;
  return { status: 200, html: renderAdminPage({ orgName, title: "Delivery Promises", body }) };
}

/** POST /admin/cx/promises/:id/deliver — record an observed delivery (date only; outcome derives from promised_to). */
export async function recordDeliveryRoute(client, orgId, { promiseId, form, memberId, traceId }) {
  const denied = await denyWithoutPermission(client, orgId, memberId, "cx.promises.view");
  if (denied) return denied;
  try {
    const { rows: [promise] } = await client.query("SELECT order_id FROM cx_delivery_promises WHERE id = $1 AND org_id = $2", [promiseId, orgId]);
    if (!promise) return promisesPage(client, orgId, { searchParams: new URLSearchParams() }, { memberId }, "No such delivery promise in this org.");
    const deliveredAt = (form.get("delivered_at") ?? "").trim();
    if (!/^\d{4}-\d{2}-\d{2}$/.test(deliveredAt)) return promisesPage(client, orgId, { searchParams: new URLSearchParams() }, { memberId }, "Delivered date must be a YYYY-MM-DD date.");
    const updated = await recordDelivery(client, orgId, { orderId: promise.order_id, deliveredAt: `${deliveredAt}T00:00:00Z` });
    await writeAdminAudit(client, { orgId, memberId, entityType: "cx_delivery_promises", entityId: promiseId, action: "cx_promise_delivered", details: { delivered_at: deliveredAt, outcome: updated[0]?.outcome ?? null }, traceId });
    return { status: 303, redirect: "/admin/cx/promises" };
  } catch (err) {
    return promisesPage(client, orgId, { searchParams: new URLSearchParams() }, { memberId }, err.message);
  }
}

/** GET /admin/cx/accuracy — per-supplier on-time rates from real promise rows. */
export async function promiseAccuracyPage(client, orgId, url, { memberId = null } = {}, error = null) {
  const denied = await gateView(client, orgId, memberId);
  if (denied) return denied;
  const orgName = await getOrgName(client, orgId);
  const stores = await getStores(client);
  const storeId = url.searchParams.get("store") || "";
  const from = url.searchParams.get("from") || "";
  const to = url.searchParams.get("to") || "";
  const accuracy = await getPromiseAccuracy(client, orgId, { storeId: storeId || null, from: from || null, to: to || null });
  const { rows: suppliers } = await client.query("SELECT id, name FROM suppliers WHERE org_id = $1 ORDER BY name", [orgId]);
  const body = `
${error ? `<p class="error">${escapeHtml(error)}</p>` : ""}
<h1>Promise Accuracy</h1>
<p>On-time rates from real delivery promises only. A supplier with no delivered promises has no rate — never 0 by default.</p>
${cxLinks()}
<form method="get" action="/admin/cx/accuracy"><label>Store <select name="store"><option value="">All stores</option>${stores.map((s) => `<option value="${s.id}"${s.id === storeId ? " selected" : ""}>${escapeHtml(s.name)}</option>`).join("")}</select></label> <label>From <input type="date" name="from" value="${escapeHtml(from)}"></label> <label>To <input type="date" name="to" value="${escapeHtml(to)}"></label> <button type="submit">Filter</button></form>
<h2>Recompute outcomes</h2>
<form method="post" action="/admin/cx/accuracy/recompute"><button type="submit">Recompute outcomes from delivered fulfilments</button></form>
<p>Flips pending promises whose order now has a delivered fulfilment to on-time or late, from the recorded delivery date.</p>
<h2>Per-supplier accuracy</h2>
${accuracy.length === 0 ? "<p>No promises recorded for these filters.</p>" : table(
  ["Supplier", "Promises", "On time", "Late", "Pending", "On-time rate"],
  accuracy.map((a) => {
    const supplier = suppliers.find((s) => s.id === a.supplierId);
    return [
      escapeHtml(supplier?.name ?? "—"),
      String(a.promises),
      String(a.onTime),
      String(a.late),
      String(a.pending),
      a.onTimeRate === null ? "— (nothing delivered yet)" : `${(a.onTimeRate * 100).toFixed(1)}%`,
    ];
  }),
)}`;
  return { status: 200, html: renderAdminPage({ orgName, title: "Promise Accuracy", body }) };
}

/** POST /admin/cx/accuracy/recompute — flip pending promises from delivered fulfilments. */
export async function accuracyRecomputeRoute(client, orgId, { memberId, traceId }) {
  const denied = await denyWithoutPermission(client, orgId, memberId, "cx.promises.view");
  if (denied) return denied;
  try {
    const result = await recomputePromiseOutcomes(client, orgId);
    await writeAdminAudit(client, { orgId, memberId, entityType: "cx_delivery_promises", entityId: null, action: "cx_promise_accuracy_recomputed", details: result, traceId });
    return { status: 303, redirect: "/admin/cx/accuracy" };
  } catch (err) {
    return promiseAccuracyPage(client, orgId, { searchParams: new URLSearchParams() }, { memberId }, err.message);
  }
}

/** GET /admin/cx/duty — duty rates per country + the import backfill. */
export async function dutyRatesPage(client, orgId, url, { memberId = null } = {}, error = null) {
  void url;
  const denied = await gateView(client, orgId, memberId);
  if (denied) return denied;
  const orgName = await getOrgName(client, orgId);
  const rates = await listDutyRates(client, orgId);
  const body = `
${error ? `<p class="error">${escapeHtml(error)}</p>` : ""}
<h1>Duty Rates</h1>
<p>Per-country duty rates used for the checkout estimate only. These are rough defaults (source seed_estimate), not legal rates — replace them with real rates. Duty is always shown separately from tax and never changes the order total. A product with no HS code gets no duty estimate at all, never a guessed number.</p>
${cxLinks()}
<h2>Rates</h2>
${table(["Country", "Rate (bps)", "De minimis (minor)", "Source"], rates.map((r) => [
  escapeHtml(r.countryCode),
  String(r.dutyRateBps),
  r.deMinimisMinor === null ? "none on file" : String(r.deMinimisMinor),
  escapeHtml(r.source),
]))}
<h2>Set a rate</h2>
<form method="post" action="/admin/cx/duty"><label>Country <input name="country_code" maxlength="2" size="2" required placeholder="US"></label> <label>Rate (bps, 0–10000) <input name="duty_rate_bps" type="number" min="0" max="10000" required></label> <label>De minimis (minor, blank = none) <input name="de_minimis_minor" type="number" min="0"></label> <button type="submit">Save rate</button></form>
<h2>Backfill HS code + country of origin</h2>
<p>Products imported before this wave have no HS code or country of origin stored. The backfill refills them from the latest stored import rows — only columns that are still empty, never overwriting a stored value.</p>
<form method="post" action="/admin/cx/duty/backfill"><button type="submit">Backfill from latest imports</button></form>`;
  return { status: 200, html: renderAdminPage({ orgName, title: "Duty Rates", body }) };
}

/** POST /admin/cx/duty — save one country's duty rate. */
export async function dutySaveRoute(client, orgId, { form, memberId, traceId }) {
  const denied = await denyWithoutPermission(client, orgId, memberId, "cx.duty.manage");
  if (denied) return denied;
  try {
    const countryCode = (form.get("country_code") ?? "").trim().toUpperCase();
    const deMinimisRaw = (form.get("de_minimis_minor") ?? "").trim();
    const rate = await setDutyRate(client, orgId, countryCode, {
      dutyRateBps: Number(form.get("duty_rate_bps")),
      deMinimisMinor: deMinimisRaw === "" ? null : Number(deMinimisRaw),
    });
    await writeAdminAudit(client, { orgId, memberId, entityType: "cx_duty_rates", entityId: rate.id, action: "cx_duty_rate_set", details: { country_code: countryCode, duty_rate_bps: rate.dutyRateBps, de_minimis_minor: rate.deMinimisMinor }, traceId });
    return { status: 303, redirect: "/admin/cx/duty" };
  } catch (err) {
    return dutyRatesPage(client, orgId, { searchParams: new URLSearchParams() }, { memberId }, err.message);
  }
}

/** POST /admin/cx/duty/backfill — refill empty hs_code / country_of_origin from the latest import rows. */
export async function dutyBackfillRoute(client, orgId, { memberId, traceId }) {
  const denied = await denyWithoutPermission(client, orgId, memberId, "cx.duty.manage");
  if (denied) return denied;
  try {
    const result = await backfillProductOriginFromImports(client, orgId, {});
    await writeAdminAudit(client, { orgId, memberId, entityType: "products", entityId: null, action: "cx_product_origin_backfilled", details: result, traceId });
    return { status: 303, redirect: "/admin/cx/duty" };
  } catch (err) {
    return dutyRatesPage(client, orgId, { searchParams: new URLSearchParams() }, { memberId }, err.message);
  }
}

/** GET /admin/cx/dunning — stuck payments + every dunning attempt. */
export async function dunningPage(client, orgId, url, { memberId = null } = {}, error = null) {
  void url;
  const denied = await gateView(client, orgId, memberId);
  if (denied) return denied;
  const orgName = await getOrgName(client, orgId);
  const stuck = await findStuckPayments(client, orgId);
  const attempts = await listDunningAttempts(client, orgId, {});
  const body = `
${error ? `<p class="error">${escapeHtml(error)}</p>` : ""}
<h1>Dunning</h1>
<p>Stuck payments and the dunning attempts on them. At most 3 retry attempts per order, then the order escalates to manual review. Capturing held funds needs a bounded-autonomy policy — without it the attempt records needs_manual_review and no capture is attempted. Customer notices are queued records only; nothing actually sends.</p>
${cxLinks()}
<h2>Stuck payments now</h2>
<p>Failed: <strong>${stuck.failed.length}</strong> &middot; Authorized-only: <strong>${stuck.authorizedOnly.length}</strong> &middot; Captured, unconfirmed: <strong>${stuck.capturedUnconfirmed.length}</strong> &middot; Mismatched: <strong>${stuck.mismatched.length}</strong> &middot; Stale quotes: <strong>${stuck.staleQuotes.length}</strong></p>
<h2>Schedule an attempt</h2>
<form method="post" action="/admin/cx/dunning/schedule"><label>Order <input name="order_id" size="36" required placeholder="order UUID"></label> <label>Action <select name="action">${DUNNING_ACTIONS.map((a) => `<option value="${a}">${escapeHtml(a)}</option>`).join("")}</select></label> <button type="submit">Schedule attempt</button></form>
<h2>Attempts</h2>
${table(["Attempt", "Order", "Action", "Status", "Detail"], attempts.map((a) => [
  String(a.attemptNo),
  escapeHtml(String(a.orderId).slice(0, 8)),
  escapeHtml(a.action),
  escapeHtml(a.status),
  a.status === "scheduled"
    ? `<form method="post" action="/admin/cx/dunning/${a.id}/review" style="display:inline"><button type="submit">Mark reviewed</button></form>`
    : escapeHtml(JSON.stringify(a.detail ?? {})),
]))}`;
  return { status: 200, html: renderAdminPage({ orgName, title: "Dunning", body }) };
}

/** POST /admin/cx/dunning/schedule — schedule the next attempt for an order. */
export async function dunningScheduleRoute(client, orgId, { form, memberId, traceId }) {
  const denied = await denyWithoutPermission(client, orgId, memberId, "cx.dunning.manage");
  if (denied) return denied;
  try {
    const orderId = (form.get("order_id") ?? "").trim();
    const action = (form.get("action") ?? "").trim();
    const attempt = await scheduleDunningAttempt(client, orgId, { orderId, action });
    await writeAdminAudit(client, { orgId, memberId, entityType: "cx_dunning_attempts", entityId: attempt.id, action: "cx_dunning_attempt_scheduled", details: { order_id: orderId, action, attempt_no: attempt.attemptNo }, traceId });
    return { status: 303, redirect: "/admin/cx/dunning" };
  } catch (err) {
    return dunningPage(client, orgId, { searchParams: new URLSearchParams() }, { memberId }, err.message);
  }
}

/** POST /admin/cx/dunning/:id/review — escalate an attempt to needs_manual_review (scheduled goes attempted first). */
export async function dunningReviewRoute(client, orgId, { attemptId, memberId, traceId }) {
  const denied = await denyWithoutPermission(client, orgId, memberId, "cx.dunning.manage");
  if (denied) return denied;
  try {
    const { rows: [attempt] } = await client.query("SELECT status FROM cx_dunning_attempts WHERE id = $1 AND org_id = $2", [attemptId, orgId]);
    if (!attempt) return dunningPage(client, orgId, { searchParams: new URLSearchParams() }, { memberId }, "No such dunning attempt in this org.");
    if (attempt.status === "scheduled") await transitionDunningAttempt(client, orgId, attemptId, "attempted");
    const resolved = await resolveDunningAttempt(client, orgId, attemptId, "needs_manual_review", { reason: "manual_review" });
    await writeAdminAudit(client, { orgId, memberId, entityType: "cx_dunning_attempts", entityId: attemptId, action: "cx_dunning_attempt_reviewed", details: { status: resolved.status }, traceId });
    return { status: 303, redirect: "/admin/cx/dunning" };
  } catch (err) {
    return dunningPage(client, orgId, { searchParams: new URLSearchParams() }, { memberId }, err.message);
  }
}

// --- Integrator wiring (admin.mjs handleAdmin, GET + POST) ---
// GET:
//   /admin/cx/promises  -> promisesPage(client, orgId, url, { memberId })
//   /admin/cx/accuracy  -> promiseAccuracyPage(client, orgId, url, { memberId })
//   /admin/cx/duty      -> dutyRatesPage(client, orgId, url, { memberId })
//   /admin/cx/dunning   -> dunningPage(client, orgId, url, { memberId })
// POST (handleAdmin already verifies the CSRF token before dispatch):
//   /admin/cx/promises/:id/deliver -> recordDeliveryRoute(client, orgId, { promiseId, form, memberId, traceId })
//   /admin/cx/accuracy/recompute  -> accuracyRecomputeRoute(client, orgId, { memberId, traceId })
//   /admin/cx/duty                -> dutySaveRoute(client, orgId, { form, memberId, traceId })
//   /admin/cx/duty/backfill       -> dutyBackfillRoute(client, orgId, { memberId, traceId })
//   /admin/cx/dunning/schedule    -> dunningScheduleRoute(client, orgId, { form, memberId, traceId })
//   /admin/cx/dunning/:id/review  -> dunningReviewRoute(client, orgId, { attemptId, memberId, traceId })
// Nav: add the four CX links to ADMIN_NAV in admin.mjs (this
// module's copy already lists them).
