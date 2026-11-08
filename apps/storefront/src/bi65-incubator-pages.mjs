// @botsteam-commerce/storefront — Wave 0065, BI Wave 2:
// Incubator pipeline admin board.
//
// INTEGRATOR WIRING (admin.mjs / server.mjs — this file changes
// neither; the integrator adds the dispatch):
//   import { incubatorBoardPage, incubatorCreateRoute,
//     incubatorValidateRoute, incubatorLaunchRoute,
//     incubatorGraduateRoute, incubatorKillRoute } from "./bi65-incubator-pages.mjs";
//   // handleAdmin POST (CSRF is checked in handleAdmin before
//   // dispatch, exactly as for the 0061 BI routes):
//   //   /admin/bi/incubator                  -> incubatorCreateRoute
//   //   /admin/bi/incubator/:id/validate     -> incubatorValidateRoute
//   //   /admin/bi/incubator/:id/launch       -> incubatorLaunchRoute
//   //   /admin/bi/incubator/:id/graduate     -> incubatorGraduateRoute
//   //   /admin/bi/incubator/:id/kill         -> incubatorKillRoute
//   // handleAdmin GET:
//   //   /admin/bi/incubator (?idea=<id> for gate history)
//   // + ADMIN_NAV entry: { href: "/admin/bi/incubator", label: "Incubator" }.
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
// Graduate / kill: the owner's decision IS the approval. The
// route opens an approval via requestApproval and records the
// owner's decision on it via decideApproval (ai-manager.mjs),
// then passes the approved approvalId to the engine — the
// approval row + the gate row + the idea's decision JSONB are
// the evidence record. A rejected decision never reaches the
// engine: the idea stays as it is and the board says so.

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
  DEFAULT_INCUBATOR_CAP,
  createIdea,
  validateIdea,
  launchIdea,
  graduateIdea,
  killIdea,
  listIdeas,
  getIdea,
} from "../../../packages/commerce-core/src/bi-incubator.mjs";
import {
  requestApproval,
  decideApproval,
} from "../../../packages/commerce-core/src/ai-manager.mjs";

export const BI65_PERMISSION = "bi.manage";
export const INCUBATOR_PERMISSION = "bi.manage";

function biLinks() {
  return `<p><a href="/admin/bi/incubator">Incubator</a> &middot; <a href="/admin/bi/trends">Trends</a> &middot; <a href="/admin/bi/market-expansion">Market Expansion</a></p>`;
}

async function gateView(client, orgId, memberId, permission) {
  if (memberId === null || memberId === undefined) return null;
  return denyWithoutPermission(client, orgId, memberId, permission);
}

function parseIntField(form, name, { min = null } = {}) {
  const raw = (form.get(name) ?? "").trim();
  if (raw === "") return null;
  const n = Number(raw);
  if (!Number.isInteger(n)) return null;
  if (min !== null && n < min) return null;
  return n;
}

function errorBlock(error) {
  return error ? `<p class="error">${escapeHtml(error)}</p>` : "";
}

function noticeBlock(notice) {
  return notice ? `<p><strong>${escapeHtml(notice)}</strong></p>` : "";
}

function boardUrl(ideaId) {
  return ideaId ? `/admin/bi/incubator?idea=${ideaId}` : "/admin/bi/incubator";
}

/** GET /admin/bi/incubator — pipeline board + per-idea evidence, gate history and action forms. */
export async function incubatorBoardPage(client, orgId, url, { memberId = null } = {}, error = null, notice = null) {
  const denied = await gateView(client, orgId, memberId, BI65_PERMISSION);
  if (denied) return denied;
  const orgName = await getOrgName(client, orgId);
  const stores = await getStores(client);
  const status = url.searchParams.get("status") || "";
  const selectedId = url.searchParams.get("idea") || "";
  const ideas = await listIdeas(client, orgId, { status: status || null });
  let detail = null;
  let detailError = null;
  if (selectedId) {
    try {
      detail = await getIdea(client, orgId, selectedId);
    } catch (err) {
      detailError = err.message;
    }
  }
  const body = `
${errorBlock(error)}
${noticeBlock(notice)}
${detailError ? `<p class="error">${escapeHtml(detailError)}</p>` : ""}
<h1>Incubator</h1>
<p>One pipeline per idea: idea &rarr; validating &rarr; launching &rarr; graduated / killed. Parallel incubations are capped at ${DEFAULT_INCUBATOR_CAP} active ideas by default (owner-settable per acceptance — see the cap field below; there is no persisted cap setting yet, so the cap is the named default unless a form overrides it). Validation needs a niche score (scoreNiche, reused) plus a supplier with a verified create_order capability. Graduating or killing needs the owner's yes, recorded as an approval.</p>
${biLinks()}
<form method="get" action="/admin/bi/incubator"><label>Status <select name="status"><option value="">All statuses</option>${["idea", "validating", "launching", "graduated", "killed"].map((s) => `<option value="${s}"${s === status ? " selected" : ""}>${escapeHtml(s)}</option>`).join("")}</select></label> <button type="submit">Filter</button></form>
<h2>New idea</h2>
<form method="post" action="/admin/bi/incubator"><p><label>Name <input name="name" required maxlength="200"></label>
<label>Niche <input name="niche" required maxlength="200"></label>
<label>Parallel cap <input name="cap" type="number" min="0" value="${DEFAULT_INCUBATOR_CAP}"></label>
<button type="submit">Create idea</button></p></form>
<h2>Pipeline</h2>
${table(["Idea", "Niche", "Status", "Niche score", "Launch flow", ""], ideas.map((idea) => [
  escapeHtml(idea.name),
  escapeHtml(idea.niche),
  escapeHtml(idea.status),
  idea.nicheScore === null ? "not scored yet" : String(idea.nicheScore),
  idea.launchFlowId ? escapeHtml(idea.launchFlowId.slice(0, 8)) : "—",
  `<a href="/admin/bi/incubator?idea=${idea.id}">Evidence &amp; gates</a>`,
]))}
${detail ? `
<h2>Idea: ${escapeHtml(detail.idea.name)}</h2>
<p>Status: <strong>${escapeHtml(detail.idea.status)}</strong> &middot; Niche: ${escapeHtml(detail.idea.niche)} &middot; Niche score: ${detail.idea.nicheScore === null ? "not scored yet" : String(detail.idea.nicheScore)}</p>
${detail.idea.decision ? `<p>Decision: ${escapeHtml(detail.idea.decision.action)} by ${escapeHtml(detail.idea.decision.decidedBy ?? "—")} (approval ${escapeHtml(String(detail.idea.decision.approvalId ?? "—").slice(0, 8))})</p>` : ""}
<h3>Gate history</h3>
${table(["Gate", "Decision", "Decided by", "When", "Evidence"], detail.gates.map((g) => [
  escapeHtml(g.gate),
  escapeHtml(g.decision),
  escapeHtml(g.decidedBy ?? "—"),
  escapeHtml(new Date(g.decidedAt).toISOString().slice(0, 19).replace("T", " ")),
  escapeHtml(JSON.stringify(g.evidence).slice(0, 300)),
]))}
${detail.idea.status === "idea" ? `
<h3>Validate</h3>
<p>Needs all four niche-evidence numbers (scoreNiche) plus a supplier with a verified create_order capability. A rejection records the gate and leaves the idea here for re-validation.</p>
<form method="post" action="/admin/bi/incubator/${detail.idea.id}/validate"><p>
<label>Competitor count <input name="competitor_count" type="number" min="0" required></label>
<label>Demand index (0–100) <input name="demand_index" type="number" min="0" max="100" required></label>
<label>Avg margin (bps) <input name="avg_margin_bps" type="number" min="0" required></label>
<label>Saturation index (0–100) <input name="saturation_index" type="number" min="0" max="100" required></label>
<label>Parallel cap <input name="cap" type="number" min="0" value="${DEFAULT_INCUBATOR_CAP}"></label>
<button type="submit">Validate</button></p></form>` : ""}
${detail.idea.status === "validating" ? `
<h3>Launch</h3>
<p>Creates the 9-step launch flow and binds it to this idea (the flow is created, not run here).</p>
<form method="post" action="/admin/bi/incubator/${detail.idea.id}/launch"><p><label>Store <select name="store_id">${stores.map((s) => `<option value="${s.id}">${escapeHtml(s.name)}</option>`).join("")}</select></label>
<button type="submit">Create launch flow</button></p></form>` : ""}
${detail.idea.status === "launching" ? `
<h3>Graduate / kill — owner decision</h3>
<p>Either action opens an approval and records your decision on it; the engine only runs on an approved decision.</p>
<form method="post" action="/admin/bi/incubator/${detail.idea.id}/graduate"><p><label>Owner decision <select name="decision"><option value="approved">Approve graduation</option><option value="rejected">Reject graduation</option></select></label>
<button type="submit">Graduate</button></p></form>
<form method="post" action="/admin/bi/incubator/${detail.idea.id}/kill"><p><label>Owner decision <select name="decision"><option value="approved">Approve kill</option><option value="rejected">Reject kill</option></select></label>
<button type="submit">Kill</button></p></form>` : ""}
${(detail.idea.status === "idea" || detail.idea.status === "validating") ? `
<h3>Kill — owner decision</h3>
<p>An idea can be killed from idea or validating with the owner's yes, recorded as an approval.</p>
<form method="post" action="/admin/bi/incubator/${detail.idea.id}/kill"><p><label>Owner decision <select name="decision"><option value="approved">Approve kill</option><option value="rejected">Reject kill</option></select></label>
<button type="submit">Kill</button></p></form>` : ""}
` : "<p>Pick an idea to see its evidence, gate history and actions.</p>"}`;
  return { status: 200, html: renderAdminPage({ orgName, title: "Incubator", body }) };
}

/** POST /admin/bi/incubator — create an idea. */
export async function incubatorCreateRoute(client, orgId, { form, memberId, traceId }) {
  const denied = await denyWithoutPermission(client, orgId, memberId, BI65_PERMISSION);
  if (denied) return denied;
  const cap = parseIntField(form, "cap", { min: 0 }) ?? DEFAULT_INCUBATOR_CAP;
  try {
    const idea = await createIdea(client, orgId, {
      name: (form.get("name") ?? "").trim(),
      niche: (form.get("niche") ?? "").trim(),
      cap,
    });
    await writeAdminAudit(client, { orgId, memberId, entityType: "bi_incubator_ideas", entityId: idea.id, action: "bi_incubator_idea_created", details: { name: idea.name, niche: idea.niche, cap }, traceId });
    return { status: 303, redirect: boardUrl(idea.id) };
  } catch (err) {
    return incubatorBoardPage(client, orgId, { searchParams: new URLSearchParams() }, { memberId }, err.message);
  }
}

/** POST /admin/bi/incubator/:id/validate — run the validate gate. */
export async function incubatorValidateRoute(client, orgId, { ideaId, form, memberId, traceId }) {
  const denied = await denyWithoutPermission(client, orgId, memberId, BI65_PERMISSION);
  if (denied) return denied;
  const nicheEvidence = {
    competitorCount: parseIntField(form, "competitor_count", { min: 0 }),
    demandIndex: parseIntField(form, "demand_index", { min: 0 }),
    avgMarginBps: parseIntField(form, "avg_margin_bps", { min: 0 }),
    saturationIndex: parseIntField(form, "saturation_index", { min: 0 }),
  };
  const cap = parseIntField(form, "cap", { min: 0 }) ?? DEFAULT_INCUBATOR_CAP;
  if (Object.values(nicheEvidence).some((v) => v === null)) {
    return incubatorBoardPage(client, orgId, { searchParams: new URLSearchParams({ idea: ideaId }) }, { memberId }, "All four niche-evidence numbers are required to validate.");
  }
  try {
    const result = await validateIdea(client, orgId, ideaId, { nicheEvidence, decidedBy: "owner", cap });
    await writeAdminAudit(client, { orgId, memberId, entityType: "bi_incubator_ideas", entityId: ideaId, action: result.approved ? "bi_incubator_validated" : "bi_incubator_validation_rejected", details: { nicheScore: result.nicheScore, approved: result.approved }, traceId });
    if (!result.approved) {
      return incubatorBoardPage(client, orgId, { searchParams: new URLSearchParams({ idea: ideaId }) }, { memberId }, `Validation rejected (niche score ${result.nicheScore}): no supplier has a verified create_order capability. The idea stays in the pipeline for re-validation.`);
    }
    return { status: 303, redirect: boardUrl(ideaId) };
  } catch (err) {
    return incubatorBoardPage(client, orgId, { searchParams: new URLSearchParams({ idea: ideaId }) }, { memberId }, err.message);
  }
}

/** POST /admin/bi/incubator/:id/launch — create + bind the 9-step launch flow. */
export async function incubatorLaunchRoute(client, orgId, { ideaId, form, memberId, traceId }) {
  const denied = await denyWithoutPermission(client, orgId, memberId, BI65_PERMISSION);
  if (denied) return denied;
  const storeId = (form.get("store_id") ?? "").trim();
  try {
    const result = await launchIdea(client, orgId, ideaId, { storeId, decidedBy: "owner" });
    await writeAdminAudit(client, { orgId, memberId, entityType: "bi_incubator_ideas", entityId: ideaId, action: "bi_incubator_launched", details: { storeId, launchFlowId: result.launchFlow.id }, traceId });
    return { status: 303, redirect: boardUrl(ideaId) };
  } catch (err) {
    return incubatorBoardPage(client, orgId, { searchParams: new URLSearchParams({ idea: ideaId }) }, { memberId }, err.message);
  }
}

// Shared graduate/kill route body: open the approval, record the
// owner's decision on it, and only then run the engine on an
// approved decision. A rejected decision never reaches the engine.
async function ownerDecisionRoute(client, orgId, { ideaId, form, memberId, traceId, action, engine }) {
  const denied = await denyWithoutPermission(client, orgId, memberId, BI65_PERMISSION);
  if (denied) return denied;
  const decision = (form.get("decision") ?? "approved").trim();
  if (decision !== "approved" && decision !== "rejected") {
    return incubatorBoardPage(client, orgId, { searchParams: new URLSearchParams({ idea: ideaId }) }, { memberId }, "Owner decision must be approved or rejected.");
  }
  try {
    const approval = await requestApproval(client, orgId, {
      action: `bi_incubator_${action}:${ideaId}`,
      risk: "high",
      summary: `Owner decision on incubator ${action} for idea ${ideaId}`,
    });
    await decideApproval(client, orgId, approval.id, decision, "owner");
    if (decision === "rejected") {
      await writeAdminAudit(client, { orgId, memberId, entityType: "bi_incubator_ideas", entityId: ideaId, action: `bi_incubator_${action}_rejected`, details: { approvalId: approval.id }, traceId });
      return incubatorBoardPage(client, orgId, { searchParams: new URLSearchParams({ idea: ideaId }) }, { memberId }, `Owner rejected the ${action} — the idea stays as it is.`);
    }
    const result = await engine(client, orgId, ideaId, { approvalId: approval.id, decidedBy: "owner" });
    await writeAdminAudit(client, { orgId, memberId, entityType: "bi_incubator_ideas", entityId: ideaId, action: `bi_incubator_${action}d`, details: { approvalId: approval.id, status: result.idea.status }, traceId });
    return { status: 303, redirect: boardUrl(ideaId) };
  } catch (err) {
    return incubatorBoardPage(client, orgId, { searchParams: new URLSearchParams({ idea: ideaId }) }, { memberId }, err.message);
  }
}

/** POST /admin/bi/incubator/:id/graduate — owner-approved graduation. */
export async function incubatorGraduateRoute(client, orgId, args) {
  return ownerDecisionRoute(client, orgId, { ...args, action: "graduate", engine: graduateIdea });
}

/** POST /admin/bi/incubator/:id/kill — owner-approved kill. */
export async function incubatorKillRoute(client, orgId, args) {
  return ownerDecisionRoute(client, orgId, { ...args, action: "kill", engine: killIdea });
}
