// @botsteam-commerce/commerce-core — Wave 0065, BI Wave 2:
// Incubator pipeline (Blueprint §49/§51/§52).
//
// ONE entity, one machine: idea -> validating -> launching ->
// graduated / killed, with validating -> killed and idea -> killed
// as the early exits. The edges live in state_transitions (migration
// 0065) and every move goes through walkMachine (ai-manager.mjs),
// so an illegal transition throws `invalid_transition` — never a
// silent no-op.
//
// Gates (bi_incubator_gates, append-only history):
//   validate — niche score + supplier validation. The niche score
//     is scoreNiche from multi-store.mjs, REUSED, never re-scored:
//     evidence must carry competitorCount, demandIndex,
//     avgMarginBps and saturationIndex, and scoreNiche's own
//     `niche_evidence_incomplete` error is the refusal when they
//     are missing. Supplier validation is the launch flow's
//     supplier-step check (ai-launch.mjs runLaunchStep step 2):
//     a supplier with a VERIFIED create_order capability
//     (verified_sandbox or verified_live). The per-variant primary
//     offer part of that step does NOT apply here — an idea has no
//     product yet, so there is no variant to price; that is
//     recorded in the gate evidence, not silently skipped.
//     Approved only when BOTH hold; a rejection records the gate
//     row and leaves the idea in `idea` so it can be re-validated.
//   launch — requires the 9-step launch flow: createLaunchFlow
//     (ai-launch.mjs) creates it and launch_flow_id binds it.
//     The flow is CREATED here, not run — running needs a product
//     and a window, and this gate only proves the flow exists.
//   graduate / kill — require OWNER APPROVAL through the existing
//     approval flow (ai-manager.mjs requestApproval /
//     decideApproval). This module never invents a second approval:
//     graduateIdea/killIdea take an approvalId and refuse
//     (`incubator_approval_required` / `incubator_approval_not_granted`)
//     unless that ai_approvals row is `approved`. The gate row +
//     the idea's decision JSONB are the evidence record of the
//     decision.
//
// Parallel-incubation cap:
//   DEFAULT_INCUBATOR_CAP = 3 active incubations (idea +
//   validating + launching). Enforced at acceptance: createIdea
//   and validateIdea both throw `incubator_quota_exceeded` past
//   the cap.
//   HONEST GAP — no persisted owner setting exists for this cap:
//   store_flags is BOOLEAN-only and store-scoped (migration 0017),
//   ai_policies has no cap column, and migration 0065 adds no
//   settings table; this builder may not add a migration. So the
//   owner-settable value is the explicit `cap` option on
//   createIdea / validateIdea (the admin page exposes it as a
//   field), defaulting to DEFAULT_INCUBATOR_CAP. A future
//   migration adding a numeric org setting should replace the
//   option with a stored value — until then the cap is NOT
//   claimed to be persisted.
//
// Never BEGIN/COMMITs — the caller owns the transaction. Money is
// integer minor units wherever it appears (it does not here: the
// incubator scores niches, it does not price anything).

import { scoreNiche } from "./multi-store.mjs";
import { createLaunchFlow } from "./ai-launch.mjs";
import { listSuppliers, listSupplierCapabilities } from "./supplier-capabilities.mjs";
import { walkMachine } from "./ai-manager.mjs";

export const DEFAULT_INCUBATOR_CAP = 3;
export const ACTIVE_INCUBATOR_STATUSES = ["idea", "validating", "launching"];
export const INCUBATOR_STATUSES = ["idea", "validating", "launching", "graduated", "killed"];
export const INCUBATOR_GATES = ["validate", "launch", "graduate", "kill"];

function incubatorError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

function validateCap(cap) {
  if (!Number.isInteger(cap) || cap < 0) {
    throw incubatorError("invalid_incubator_cap", "cap must be an integer >= 0");
  }
  return cap;
}

function normalizeIdea(row) {
  if (!row) return row;
  return {
    id: row.id,
    orgId: row.org_id,
    storeId: row.store_id,
    name: row.name,
    niche: row.niche,
    status: row.status,
    nicheScore: row.niche_score === null || row.niche_score === undefined ? null : Number(row.niche_score),
    evidence: row.evidence ?? {},
    launchFlowId: row.launch_flow_id,
    decision: row.decision ?? null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function normalizeGate(row) {
  if (!row) return row;
  return {
    id: row.id,
    orgId: row.org_id,
    ideaId: row.idea_id,
    gate: row.gate,
    decision: row.decision,
    evidence: row.evidence ?? {},
    decidedBy: row.decided_by,
    decidedAt: row.decided_at,
    createdAt: row.created_at,
  };
}

async function getIdeaRow(client, orgId, ideaId) {
  const { rows: [row] } = await client.query(
    "SELECT * FROM bi_incubator_ideas WHERE id = $1 AND org_id = $2",
    [ideaId, orgId],
  );
  if (!row) throw incubatorError("incubator_idea_not_found", "no such incubator idea in this org");
  return row;
}

async function activeIncubationCount(client, orgId, { excludeIdeaId = null } = {}) {
  const params = [orgId];
  let sql = "SELECT count(*)::int AS n FROM bi_incubator_ideas WHERE org_id = $1 AND status = ANY($2)";
  params.push(ACTIVE_INCUBATOR_STATUSES);
  if (excludeIdeaId !== null) {
    params.push(excludeIdeaId);
    sql += ` AND id <> $${params.length}`;
  }
  const { rows: [row] } = await client.query(sql, params);
  return row.n;
}

async function recordGate(client, orgId, ideaId, gate, decision, evidence, decidedBy) {
  const { rows: [row] } = await client.query(
    `INSERT INTO bi_incubator_gates (org_id, idea_id, gate, decision, evidence, decided_by)
     VALUES ($1, $2, $3, $4, $5::jsonb, $6) RETURNING *`,
    [orgId, ideaId, gate, decision, JSON.stringify(evidence ?? {}), decidedBy ?? null],
  );
  return normalizeGate(row);
}

// The launch flow's supplier-step check, reused: suppliers with a
// verified create_order capability. No product exists at idea
// stage, so the per-variant primary-offer part of that step is
// not applicable — recorded in the evidence, not pretended.
export async function validateSuppliersForIdea(client, orgId) {
  const suppliers = await listSuppliers(client, orgId);
  const verified = [];
  for (const supplier of suppliers) {
    const capabilities = await listSupplierCapabilities(client, orgId, supplier.id);
    const createOrder = capabilities.find((c) => c.capability === "create_order");
    if (createOrder && ["verified_sandbox", "verified_live"].includes(createOrder.status)) {
      verified.push({
        supplierId: supplier.id,
        name: supplier.name,
        status: createOrder.status,
        scope: createOrder.scope ?? { countries: [], currencies: [] },
      });
    }
  }
  return {
    suppliers: suppliers.length,
    verifiedCreateOrder: verified,
    verifiedCount: verified.length,
    note: "No product exists at idea stage, so the launch flow's per-variant primary-offer check is not applicable here; only the verified create_order capability is checked.",
  };
}

/** Create an idea in status `idea`. Past the parallel cap, throws `incubator_quota_exceeded`. */
export async function createIdea(client, orgId, { name, niche, evidence = {}, storeId = null, cap = DEFAULT_INCUBATOR_CAP } = {}) {
  const cleanName = typeof name === "string" ? name.trim() : "";
  const cleanNiche = typeof niche === "string" ? niche.trim() : "";
  if (cleanName.length < 1 || cleanName.length > 200) {
    throw incubatorError("invalid_idea_name", "an incubator idea needs a name of 1-200 characters");
  }
  if (cleanNiche.length < 1 || cleanNiche.length > 200) {
    throw incubatorError("invalid_idea_niche", "an incubator idea needs a niche of 1-200 characters");
  }
  if (typeof evidence !== "object" || evidence === null || Array.isArray(evidence)) {
    throw incubatorError("invalid_idea_evidence", "evidence must be an object");
  }
  const capValue = validateCap(cap);
  if (storeId !== null) {
    const { rows: [store] } = await client.query("SELECT id FROM stores WHERE id = $1 AND org_id = $2", [storeId, orgId]);
    if (!store) throw incubatorError("invalid_store", "no such store in this org");
  }
  const active = await activeIncubationCount(client, orgId);
  if (active >= capValue) {
    throw incubatorError(
      "incubator_quota_exceeded",
      `parallel incubations are capped at ${capValue} (currently ${active} active: idea, validating or launching) — graduate or kill one before starting another`,
    );
  }
  const { rows: [row] } = await client.query(
    `INSERT INTO bi_incubator_ideas (org_id, store_id, name, niche, status, evidence)
     VALUES ($1, $2, $3, $4, 'idea', $5::jsonb) RETURNING *`,
    [orgId, storeId, cleanName, cleanNiche, JSON.stringify(evidence)],
  );
  return normalizeIdea(row);
}

/**
 * Validate an idea (idea -> validating).
 * Gate requires: a niche score from scoreNiche (evidence
 * `nicheEvidence` with competitorCount, demandIndex, avgMarginBps,
 * saturationIndex) AND a verified supplier (create_order). Both
 * hold -> gate approved + transition. Either fails -> gate
 * rejected + the idea stays in `idea` for re-validation. A niche
 * score that cannot be computed throws scoreNiche's
 * `niche_evidence_incomplete` — the gate cannot be judged.
 */
export async function validateIdea(client, orgId, ideaId, { nicheEvidence, decidedBy = "owner", cap = DEFAULT_INCUBATOR_CAP } = {}) {
  const idea = await getIdeaRow(client, orgId, ideaId);
  if (idea.status !== "idea") {
    throw incubatorError("invalid_transition", `incubator idea cannot move from ${idea.status} to validating`);
  }
  const capValue = validateCap(cap);
  const active = await activeIncubationCount(client, orgId, { excludeIdeaId: ideaId });
  if (active >= capValue) {
    throw incubatorError(
      "incubator_quota_exceeded",
      `parallel incubations are capped at ${capValue} (currently ${active} other active incubations) — graduate or kill one before validating another`,
    );
  }
  if (typeof nicheEvidence !== "object" || nicheEvidence === null) {
    throw incubatorError("incubator_evidence_incomplete", "validation needs niche evidence: competitorCount, demandIndex, avgMarginBps, saturationIndex");
  }
  // REUSED scorer — its own incomplete-evidence error propagates.
  const nicheScore = scoreNiche(nicheEvidence);
  const supplierValidation = await validateSuppliersForIdea(client, orgId);
  const approved = supplierValidation.verifiedCount > 0;
  const evidence = {
    nicheScore,
    nicheEvidence,
    supplierValidation,
    approvedReason: approved
      ? "niche score computed and at least one supplier has a verified create_order capability"
      : "niche score computed but no supplier has a verified create_order capability",
  };
  await client.query(
    "UPDATE bi_incubator_ideas SET niche_score = $1, evidence = $2::jsonb, updated_at = now() WHERE id = $3",
    [nicheScore, JSON.stringify({ ...(idea.evidence ?? {}), nicheEvidence, supplierValidation }), ideaId],
  );
  const gate = await recordGate(client, orgId, ideaId, "validate", approved ? "approved" : "rejected", evidence, decidedBy);
  if (!approved) {
    return { idea: normalizeIdea(await getIdeaRow(client, orgId, ideaId)), gate, approved, nicheScore, supplierValidation };
  }
  await walkMachine(client, "bi_incubator_ideas", "bi_incubator_ideas", ideaId, "validating");
  return { idea: normalizeIdea(await getIdeaRow(client, orgId, ideaId)), gate, approved, nicheScore, supplierValidation };
}

/**
 * Launch an idea (validating -> launching). Creates the 9-step
 * launch flow (createLaunchFlow) and binds launch_flow_id. The
 * flow is created, not run — running needs a product and a
 * window, and this gate only proves the flow exists.
 */
export async function launchIdea(client, orgId, ideaId, { storeId, decidedBy = "owner" } = {}) {
  const idea = await getIdeaRow(client, orgId, ideaId);
  if (idea.status !== "validating") {
    throw incubatorError("invalid_transition", `incubator idea cannot move from ${idea.status} to launching`);
  }
  if (!storeId) throw incubatorError("invalid_store", "launching an idea needs a storeId for the launch flow");
  const { rows: [store] } = await client.query("SELECT id FROM stores WHERE id = $1 AND org_id = $2", [storeId, orgId]);
  if (!store) throw incubatorError("invalid_store", "no such store in this org");
  const flowName = `Incubator: ${idea.name}`.slice(0, 200);
  const flow = await createLaunchFlow(client, orgId, { storeId, productId: null, name: flowName });
  await client.query(
    "UPDATE bi_incubator_ideas SET launch_flow_id = $1, store_id = $2, updated_at = now() WHERE id = $3",
    [flow.id, storeId, ideaId],
  );
  const gate = await recordGate(client, orgId, ideaId, "launch", "approved", {
    launchFlowId: flow.id,
    storeId,
    steps: 9,
    note: "The 9-step launch flow was created and bound; it is not run here — running needs a product and a window.",
  }, decidedBy);
  await walkMachine(client, "bi_incubator_ideas", "bi_incubator_ideas", ideaId, "launching");
  return { idea: normalizeIdea(await getIdeaRow(client, orgId, ideaId)), gate, launchFlow: flow };
}

async function requireApprovedApproval(client, orgId, approvalId, action) {
  if (!approvalId) {
    throw incubatorError(
      "incubator_approval_required",
      `${action} needs the owner's yes first: request an approval via requestApproval (ai-manager.mjs) and decide it approved, then pass its approvalId`,
    );
  }
  const { rows: [approval] } = await client.query(
    "SELECT id, status FROM ai_approvals WHERE id = $1 AND org_id = $2",
    [approvalId, orgId],
  );
  if (!approval) throw incubatorError("incubator_approval_not_found", "no such approval in this org");
  if (approval.status !== "approved") {
    throw incubatorError("incubator_approval_not_granted", `the approval for ${action} is ${approval.status}, not approved — the idea stays as it is`);
  }
  return approval;
}

/** Graduate an idea (launching -> graduated). Requires an APPROVED ai_approvals row. */
export async function graduateIdea(client, orgId, ideaId, { approvalId, decidedBy = "owner" } = {}) {
  const idea = await getIdeaRow(client, orgId, ideaId);
  if (idea.status !== "launching") {
    throw incubatorError("invalid_transition", `incubator idea cannot move from ${idea.status} to graduated`);
  }
  await requireApprovedApproval(client, orgId, approvalId, "graduation");
  const decision = { action: "graduate", approvalId, decidedBy, decidedAt: new Date().toISOString() };
  const gate = await recordGate(client, orgId, ideaId, "graduate", "approved", decision, decidedBy);
  await client.query(
    "UPDATE bi_incubator_ideas SET decision = $1::jsonb, updated_at = now() WHERE id = $2",
    [JSON.stringify(decision), ideaId],
  );
  await walkMachine(client, "bi_incubator_ideas", "bi_incubator_ideas", ideaId, "graduated");
  return { idea: normalizeIdea(await getIdeaRow(client, orgId, ideaId)), gate };
}

/** Kill an idea (idea | validating | launching -> killed). Requires an APPROVED ai_approvals row. */
export async function killIdea(client, orgId, ideaId, { approvalId, decidedBy = "owner" } = {}) {
  const idea = await getIdeaRow(client, orgId, ideaId);
  if (!["idea", "validating", "launching"].includes(idea.status)) {
    throw incubatorError("invalid_transition", `incubator idea cannot move from ${idea.status} to killed`);
  }
  await requireApprovedApproval(client, orgId, approvalId, "kill");
  const decision = { action: "kill", approvalId, decidedBy, decidedAt: new Date().toISOString() };
  const gate = await recordGate(client, orgId, ideaId, "kill", "approved", decision, decidedBy);
  await client.query(
    "UPDATE bi_incubator_ideas SET decision = $1::jsonb, updated_at = now() WHERE id = $2",
    [JSON.stringify(decision), ideaId],
  );
  await walkMachine(client, "bi_incubator_ideas", "bi_incubator_ideas", ideaId, "killed");
  return { idea: normalizeIdea(await getIdeaRow(client, orgId, ideaId)), gate };
}

/** Pipeline board data: ideas newest first, optionally filtered by status. */
export async function listIdeas(client, orgId, { status = null } = {}) {
  if (status !== null && !INCUBATOR_STATUSES.includes(status)) {
    throw incubatorError("invalid_status", `unknown incubator status: ${status}`);
  }
  const params = [orgId];
  let where = "org_id = $1";
  if (status !== null) {
    params.push(status);
    where += ` AND status = $${params.length}`;
  }
  const { rows } = await client.query(
    `SELECT * FROM bi_incubator_ideas WHERE ${where} ORDER BY created_at DESC`,
    params,
  );
  return rows.map(normalizeIdea);
}

/** One idea + its full gate history (newest first). */
export async function getIdea(client, orgId, ideaId) {
  const idea = normalizeIdea(await getIdeaRow(client, orgId, ideaId));
  const { rows } = await client.query(
    "SELECT * FROM bi_incubator_gates WHERE org_id = $1 AND idea_id = $2 ORDER BY decided_at DESC, created_at DESC",
    [orgId, ideaId],
  );
  return { idea, gates: rows.map(normalizeGate) };
}
