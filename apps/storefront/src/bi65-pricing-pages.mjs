// @botsteam-commerce/storefront — Wave 0065, BI Wave 2:
// Admin pages + POST routes for price experiments
// (bi-price-experiments.mjs).
//
// INTEGRATOR WIRING (admin.mjs / server.mjs — this file changes
// neither; the integrator adds the dispatch):
//   import { priceExperimentsPage, priceExperimentCreateRoute,
//     priceExperimentStartRoute, priceExperimentOutcomeRoute,
//     priceExperimentConcludeRoute,
//     priceExperimentRequestApprovalRoute, priceExperimentApplyRoute,
//     priceExperimentCancelRoute, priceExperimentDiscardRoute }
//     from "./bi65-pricing-pages.mjs";
//   // handleAdmin GET:
//   //   /admin/bi/price-experiments            -> priceExperimentsPage
//   //   /admin/bi/price-experiments?experiment=<id> -> detail view
//   // handleAdmin POST (CSRF is checked in handleAdmin before
//   // dispatch, exactly as for the 0061 BI routes):
//   //   /admin/bi/price-experiments           -> priceExperimentCreateRoute
//   //   /admin/bi/price-experiments/:id/start -> priceExperimentStartRoute
//   //   /admin/bi/price-experiments/:id/outcome -> priceExperimentOutcomeRoute
//   //   /admin/bi/price-experiments/:id/conclude -> priceExperimentConcludeRoute
//   //   /admin/bi/price-experiments/:id/request-approval -> priceExperimentRequestApprovalRoute
//   //   /admin/bi/price-experiments/:id/apply -> priceExperimentApplyRoute
//   //   /admin/bi/price-experiments/:id/cancel -> priceExperimentCancelRoute
//   //   /admin/bi/price-experiments/:id/discard -> priceExperimentDiscardRoute
//   // + ADMIN_NAV entry: { href: "/admin/bi/price-experiments", label: "Price Experiments" }.
//
// Conventions copied from cx-experience-pages.mjs: helpers
// (renderAdminPage / table / getStores / getOrgName /
// writeAdminAudit / denyWithoutPermission) are imported from
// ./admin.mjs — no local copies. The session + CSRF gates live in
// handleAdmin/server.mjs and run BEFORE dispatch, so — exactly
// like the 0061/0062/0063 routes — these route functions assume
// they are called post-CSRF-check and only enforce the RBAC
// permission themselves (bi.manage).
//
// Page functions take { memberId }: when the wiring passes one,
// the view permission is enforced; when it does not, the page
// renders (the BI GET pattern — the owner session gate already
// ran). A null memberId on a POST route fails closed (denied).
//
// Honesty rules, enforced here, not just in the engine:
// - the winner is by margin per visitor, never revenue alone —
//   the page shows revenue AND conversion AND margin per arm.
// - a below-floor winner is refused at conclude time and the
//   page shows the refusal (floor price, cost, margin floor)
//   instead of a winner.
// - applying a winner needs an approved approval first; the page
//   never applies on a bare button press without one.

import { escapeHtml, formatPrice } from "./render.mjs";
import {
  renderAdminPage,
  table,
  getStores,
  getOrgName,
  writeAdminAudit,
  denyWithoutPermission,
} from "./admin.mjs";
import {
  createPriceExperiment,
  startPriceExperiment,
  cancelPriceExperiment,
  discardPriceExperiment,
  getPriceExperiment,
  listPriceExperiments,
  recordPriceOutcome,
  concludePriceExperiment,
  requestApplyApproval,
  applyPriceExperimentWinner,
  PRICE_EXPERIMENT_APPROVAL_ACTION,
} from "../../../packages/commerce-core/src/bi-price-experiments.mjs";

const PERMISSION = "bi.manage";

async function gateView(client, orgId, memberId) {
  if (memberId === null || memberId === undefined) return null;
  return denyWithoutPermission(client, orgId, memberId, PERMISSION);
}

function parseIntField(form, name, { min = null } = {}) {
  const raw = (form.get(name) ?? "").trim();
  if (raw === "") return null;
  const n = Number(raw);
  if (!Number.isInteger(n)) return null;
  if (min !== null && n < min) return null;
  return n;
}

function parseTextField(form, name) {
  const raw = (form.get(name) ?? "").trim();
  return raw === "" ? null : raw;
}

function money(minor, currency) {
  if (minor === null || minor === undefined) return "unknown";
  return formatPrice(minor, currency);
}

function armSummary(arm, currency) {
  if (!arm) return "no outcomes recorded yet";
  const rate = (v) => (v === null || v === undefined ? "unknown" : Number(v).toFixed(2));
  return `visitors ${arm.visitors ?? 0} · conversions ${arm.conversions ?? 0} · rate ${rate(arm.conversionRate)} · revenue ${money(arm.revenueMinor, currency)} · margin ${money(arm.marginMinor, currency)}${arm.marginKnown ? "" : " (margin unknown)"} · margin/visitor ${rate(arm.marginPerVisitor)}`;
}

/** GET /admin/bi/price-experiments — list + one experiment's detail. */
export async function priceExperimentsPage(client, orgId, url, { memberId = null } = {}, error = null, notice = null) {
  const denied = await gateView(client, orgId, memberId);
  if (denied) return denied;
  const orgName = await getOrgName(client, orgId);
  const stores = await getStores(client);
  const storeId = url.searchParams.get("store") || stores[0]?.id || "";
  const pickedId = url.searchParams.get("experiment") || "";
  const experiments = await listPriceExperiments(client, orgId, { storeId: storeId || null, limit: 100 });
  const { rows: variants } = experiments.length === 0
    ? { rows: [] }
    : await client.query(
      "SELECT v.id, v.sku, v.price_minor, v.currency FROM product_variants v WHERE v.id = ANY($1::uuid[])",
      [experiments.map((e) => e.variant_id)],
    );
  const variantById = new Map(variants.map((v) => [v.id, v]));
  let picked = null;
  if (pickedId) {
    try {
      picked = await getPriceExperiment(client, orgId, pickedId);
    } catch {
      picked = null;
    }
  }
  const pickedVariant = picked ? variantById.get(picked.variant_id) ?? null : null;
  const body = `
${error ? `<p class="error">${escapeHtml(error)}</p>` : ""}
${notice ? `<p class="notice">${escapeHtml(notice)}</p>` : ""}
<h1>Price Experiments</h1>
<p>Price A vs B on one variant, decided by margin per visitor — never revenue alone. Both prices are checked against the variant's margin floor at creation, and a winning price below the floor is refused at conclude time. Applying a winner needs an approved approval first.</p>
<form method="get" action="/admin/bi/price-experiments"><label>Store <select name="store"><option value="">— pick a store —</option>${stores.map((s) => `<option value="${s.id}"${s.id === storeId ? " selected" : ""}>${escapeHtml(s.name)}</option>`).join("")}</select></label> <button type="submit">Show</button></form>
<h2>New experiment</h2>
<form method="post" action="/admin/bi/price-experiments"><input type="hidden" name="store_id" value="${escapeHtml(storeId)}">
<p><label>Variant ID <input name="variant_id" required></label>
<label>Price A (minor) <input name="price_a_minor" type="number" min="1" required></label>
<label>Price B (minor) <input name="price_b_minor" type="number" min="1" required></label>
<label>Currency <input name="currency" value="INR" maxlength="3"></label>
<button type="submit">Create experiment</button></p></form>
<h2>Experiments</h2>
${table(["Variant", "Price A", "Price B", "Currency", "Status", "Winner", "Floor checked", ""], experiments.map((e) => {
  const v = variantById.get(e.variant_id);
  return [
    escapeHtml(v ? `${v.sku}` : e.variant_id.slice(0, 8)),
    money(e.price_a_minor, e.currency),
    money(e.price_b_minor, e.currency),
    escapeHtml(e.currency),
    escapeHtml(e.status),
    e.winner ? `Price ${e.winner.toUpperCase()}` : "—",
    e.floor_checked ? "yes" : "no",
    `<a href="/admin/bi/price-experiments?store=${storeId}&experiment=${e.id}">Detail</a>`,
  ];
}))}
${picked ? `
<h2>Experiment ${escapeHtml(picked.id.slice(0, 8))} — ${escapeHtml(picked.status)}</h2>
<p>Variant: ${escapeHtml(pickedVariant ? pickedVariant.sku : picked.variant_id)} &middot; Price A ${money(picked.price_a_minor, picked.currency)} &middot; Price B ${money(picked.price_b_minor, picked.currency)} &middot; Winner: ${picked.winner ? `Price ${picked.winner.toUpperCase()}` : "none yet"} &middot; Floor checked: ${picked.floor_checked ? "yes" : "no"}</p>
<p>Arm A — ${escapeHtml(armSummary(picked.results?.a, picked.currency))}</p>
<p>Arm B — ${escapeHtml(armSummary(picked.results?.b, picked.currency))}</p>
${picked.results?.winnerReason ? `<p>Conclusion: ${escapeHtml(picked.results.winnerReason)}${picked.results.note ? ` — ${escapeHtml(picked.results.note)}` : ""}</p>` : ""}
${picked.results?.floorCheck ? `<p>Floor check on the winning price ${money(picked.results.floorCheck.winnerPriceMinor, picked.currency)}: floor ${money(picked.results.floorCheck.floorPriceMinor, picked.currency)} (cost ${money(picked.results.floorCheck.costMinor, picked.currency)}) — ${picked.results.floorCheck.passes ? "passes" : "FAILS: the winner is below the floor and cannot be applied"}</p>` : ""}
${picked.status === "draft" ? `<form method="post" action="/admin/bi/price-experiments/${picked.id}/start" style="display:inline"><button type="submit">Start</button></form>` : ""}
${picked.status === "running" ? `
<h3>Record outcomes</h3>
<form method="post" action="/admin/bi/price-experiments/${picked.id}/outcome">
<p><label>Arm <select name="variant"><option value="a">A</option><option value="b">B</option></select></label>
<label>Visitors <input name="visitors" type="number" min="0" required></label>
<label>Conversions <input name="conversions" type="number" min="0" required></label>
<label>Revenue (minor) <input name="revenue_minor" type="number" min="0" value="0"></label>
<label>Order IDs (comma-separated, for margin) <input name="order_ids" size="40"></label>
<button type="submit">Record outcome</button></p></form>
<form method="post" action="/admin/bi/price-experiments/${picked.id}/conclude" style="display:inline"><button type="submit">Conclude</button></form>
<form method="post" action="/admin/bi/price-experiments/${picked.id}/cancel" style="display:inline"><button type="submit">Cancel</button></form>` : ""}
${picked.status === "concluded" && picked.winner ? `
<h3>Apply the winner</h3>
<p>Applying needs an approved approval (action '${escapeHtml(PRICE_EXPERIMENT_APPROVAL_ACTION)}'). Request one, have the owner approve it, then apply with its ID.</p>
<form method="post" action="/admin/bi/price-experiments/${picked.id}/request-approval" style="display:inline"><button type="submit">Request approval</button></form>
<form method="post" action="/admin/bi/price-experiments/${picked.id}/apply">
<p><label>Approval ID <input name="approval_id" required></label> <button type="submit">Apply winner (Price ${picked.winner.toUpperCase()} — ${money(picked.winner === "a" ? picked.price_a_minor : picked.price_b_minor, picked.currency)})</button></p></form>
<form method="post" action="/admin/bi/price-experiments/${picked.id}/discard" style="display:inline"><button type="submit">Discard</button></form>` : ""}
${picked.status === "concluded" && !picked.winner ? `<form method="post" action="/admin/bi/price-experiments/${picked.id}/discard" style="display:inline"><button type="submit">Discard (no winner)</button></form>` : ""}
` : ""}
<p><a href="/admin/bi/portfolio">Portfolio Budgets</a></p>`;
  return { status: 200, html: renderAdminPage({ orgName, title: "Price Experiments", body }) };
}

function pageUrl(storeId, experimentId) {
  return `/admin/bi/price-experiments?store=${storeId ?? ""}${experimentId ? `&experiment=${experimentId}` : ""}`;
}

/** POST /admin/bi/price-experiments — create. */
export async function priceExperimentCreateRoute(client, orgId, { form, memberId, traceId }) {
  const denied = await denyWithoutPermission(client, orgId, memberId, PERMISSION);
  if (denied) return denied;
  const storeId = parseTextField(form, "store_id") ?? "";
  const variantId = parseTextField(form, "variant_id") ?? "";
  const priceAMinor = parseIntField(form, "price_a_minor", { min: 1 });
  const priceBMinor = parseIntField(form, "price_b_minor", { min: 1 });
  const currency = parseTextField(form, "currency") ?? "INR";
  try {
    if (priceAMinor === null || priceBMinor === null) throw new Error("both prices must be positive integers in minor units");
    const experiment = await createPriceExperiment(client, orgId, { storeId, variantId, priceAMinor, priceBMinor, currency });
    await writeAdminAudit(client, { orgId, memberId, entityType: "bi_price_experiments", entityId: experiment.id, action: "bi_price_experiment_created", details: { store_id: storeId, variant_id: variantId, price_a_minor: priceAMinor, price_b_minor: priceBMinor, currency }, traceId });
    return { status: 303, redirect: pageUrl(storeId, experiment.id) };
  } catch (err) {
    return priceExperimentsPage(client, orgId, new URL(`http://test${pageUrl(storeId, "")}`), { memberId }, err.message);
  }
}

/** POST /admin/bi/price-experiments/:id/start */
export async function priceExperimentStartRoute(client, orgId, { experimentId, memberId, traceId }) {
  const denied = await denyWithoutPermission(client, orgId, memberId, PERMISSION);
  if (denied) return denied;
  try {
    const experiment = await startPriceExperiment(client, orgId, experimentId);
    await writeAdminAudit(client, { orgId, memberId, entityType: "bi_price_experiments", entityId: experimentId, action: "bi_price_experiment_started", details: {}, traceId });
    return { status: 303, redirect: pageUrl(experiment.store_id, experimentId) };
  } catch (err) {
    return priceExperimentsPage(client, orgId, new URL("http://test/admin/bi/price-experiments"), { memberId }, err.message);
  }
}

/** POST /admin/bi/price-experiments/:id/outcome */
export async function priceExperimentOutcomeRoute(client, orgId, { experimentId, form, memberId, traceId }) {
  const denied = await denyWithoutPermission(client, orgId, memberId, PERMISSION);
  if (denied) return denied;
  try {
    const orderIds = (form.get("order_ids") ?? "").split(",").map((s) => s.trim()).filter(Boolean);
    const outcome = await recordPriceOutcome(client, orgId, experimentId, {
      variant: (form.get("variant") ?? "").trim(),
      visitors: parseIntField(form, "visitors", { min: 0 }) ?? -1,
      conversions: parseIntField(form, "conversions", { min: 0 }) ?? -1,
      revenueMinor: parseIntField(form, "revenue_minor", { min: 0 }) ?? 0,
      orderIds,
    });
    const experiment = await getPriceExperiment(client, orgId, experimentId);
    await writeAdminAudit(client, { orgId, memberId, entityType: "bi_price_experiments", entityId: experimentId, action: "bi_price_experiment_outcome_recorded", details: { variant: outcome.variant, visitors: outcome.visitors, conversions: outcome.conversions, margin_known: outcome.marginKnown }, traceId });
    return { status: 303, redirect: pageUrl(experiment.store_id, experimentId) };
  } catch (err) {
    return priceExperimentsPage(client, orgId, new URL("http://test/admin/bi/price-experiments"), { memberId }, err.message);
  }
}

/** POST /admin/bi/price-experiments/:id/conclude */
export async function priceExperimentConcludeRoute(client, orgId, { experimentId, memberId, traceId }) {
  const denied = await denyWithoutPermission(client, orgId, memberId, PERMISSION);
  if (denied) return denied;
  try {
    const experiment = await concludePriceExperiment(client, orgId, experimentId);
    await writeAdminAudit(client, { orgId, memberId, entityType: "bi_price_experiments", entityId: experimentId, action: "bi_price_experiment_concluded", details: { winner: experiment.winner, floor_checked: experiment.floor_checked }, traceId });
    return { status: 303, redirect: pageUrl(experiment.store_id, experimentId) };
  } catch (err) {
    const detail = err.code === "price_experiment_below_floor" && err.floorCheck
      ? `${err.message} (winning price ${err.floorCheck.winnerPriceMinor}, floor ${err.floorCheck.floorPriceMinor})`
      : err.message;
    return priceExperimentsPage(client, orgId, new URL("http://test/admin/bi/price-experiments"), { memberId }, detail);
  }
}

/** POST /admin/bi/price-experiments/:id/request-approval */
export async function priceExperimentRequestApprovalRoute(client, orgId, { experimentId, memberId, traceId }) {
  const denied = await denyWithoutPermission(client, orgId, memberId, PERMISSION);
  if (denied) return denied;
  try {
    const approval = await requestApplyApproval(client, orgId, experimentId);
    const experiment = await getPriceExperiment(client, orgId, experimentId);
    await writeAdminAudit(client, { orgId, memberId, entityType: "bi_price_experiments", entityId: experimentId, action: "bi_price_experiment_apply_approval_requested", details: { approval_id: approval.id }, traceId });
    return priceExperimentsPage(
      client, orgId,
      new URL(`http://test${pageUrl(experiment.store_id, experimentId)}`),
      { memberId }, null,
      `Approval requested — ID ${approval.id}. Have the owner approve it, then apply with this ID.`,
    );
  } catch (err) {
    return priceExperimentsPage(client, orgId, new URL("http://test/admin/bi/price-experiments"), { memberId }, err.message);
  }
}

/** POST /admin/bi/price-experiments/:id/apply */
export async function priceExperimentApplyRoute(client, orgId, { experimentId, form, memberId, traceId }) {
  const denied = await denyWithoutPermission(client, orgId, memberId, PERMISSION);
  if (denied) return denied;
  const approvalId = parseTextField(form, "approval_id") ?? "";
  try {
    const applied = await applyPriceExperimentWinner(client, orgId, experimentId, { approvalId });
    await writeAdminAudit(client, { orgId, memberId, entityType: "bi_price_experiments", entityId: experimentId, action: "bi_price_experiment_applied", details: { approval_id: approvalId, plan_id: applied.planId, old_price_minor: applied.oldPriceMinor, new_price_minor: applied.newPriceMinor }, traceId });
    return { status: 303, redirect: pageUrl(applied.experiment.store_id, experimentId) };
  } catch (err) {
    const detail = err.code === "price_experiment_execution_approval_required" && err.approvalId
      ? `${err.message} (per-execution approval ${err.approvalId})`
      : err.message;
    return priceExperimentsPage(client, orgId, new URL("http://test/admin/bi/price-experiments"), { memberId }, detail);
  }
}

/** POST /admin/bi/price-experiments/:id/cancel */
export async function priceExperimentCancelRoute(client, orgId, { experimentId, memberId, traceId }) {
  const denied = await denyWithoutPermission(client, orgId, memberId, PERMISSION);
  if (denied) return denied;
  try {
    const experiment = await cancelPriceExperiment(client, orgId, experimentId);
    await writeAdminAudit(client, { orgId, memberId, entityType: "bi_price_experiments", entityId: experimentId, action: "bi_price_experiment_cancelled", details: {}, traceId });
    return { status: 303, redirect: pageUrl(experiment.store_id, experimentId) };
  } catch (err) {
    return priceExperimentsPage(client, orgId, new URL("http://test/admin/bi/price-experiments"), { memberId }, err.message);
  }
}

/** POST /admin/bi/price-experiments/:id/discard */
export async function priceExperimentDiscardRoute(client, orgId, { experimentId, memberId, traceId }) {
  const denied = await denyWithoutPermission(client, orgId, memberId, PERMISSION);
  if (denied) return denied;
  try {
    const experiment = await discardPriceExperiment(client, orgId, experimentId);
    await writeAdminAudit(client, { orgId, memberId, entityType: "bi_price_experiments", entityId: experimentId, action: "bi_price_experiment_discarded", details: {}, traceId });
    return { status: 303, redirect: pageUrl(experiment.store_id, experimentId) };
  } catch (err) {
    return priceExperimentsPage(client, orgId, new URL("http://test/admin/bi/price-experiments"), { memberId }, err.message);
  }
}
