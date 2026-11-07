// @botsteam-commerce/commerce-core — Phase 4 v2.1:
// Decision Engine (depth).
//
// A decision is a record, not a claim: what was decided, on what
// evidence (the numbers at decision time, snapshotted into the
// row), and what happened afterwards. A decision without evidence
// is refused — the engine never records "the AI decided" with
// nothing behind it. The outcome starts 'pending' and is updated
// when the result is known: confirmed (the expected result
// happened), reversed (the decision was undone), failed (the
// execution failed). The decisions page reads these rows, so the
// owner can audit every AI decision against its evidence.

import { DEPARTMENTS } from "./ai-manager.mjs";

function decisionError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

export async function recordDecision(client, orgId, { executionId = null, planId = null, opportunityId = null, department, decision, evidence = {} }) {
  if (!DEPARTMENTS.includes(department)) throw decisionError("unknown_department", `unknown department: ${department}`);
  if (typeof decision !== "string" || decision.trim().length < 1 || decision.trim().length > 500) {
    throw decisionError("invalid_decision", "a decision needs a text of 1-500 characters");
  }
  if (evidence === null || typeof evidence !== "object" || Array.isArray(evidence) || Object.keys(evidence).length === 0) {
    throw decisionError("decision_needs_evidence", "a decision needs evidence — the numbers it was based on, snapshotted");
  }
  const { rows: [row] } = await client.query(
    `INSERT INTO ai_decisions (org_id, execution_id, plan_id, opportunity_id, department, decision, evidence)
     VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb)
     RETURNING id, execution_id, plan_id, opportunity_id, department, decision, evidence, outcome, created_at`,
    [orgId, executionId, planId, opportunityId, department, decision.trim(), JSON.stringify(evidence)],
  );
  return row;
}

export async function setDecisionOutcome(client, orgId, decisionId, outcome) {
  if (!["pending", "confirmed", "reversed", "failed"].includes(outcome)) {
    throw decisionError("invalid_decision_outcome", `unknown decision outcome: ${outcome}`);
  }
  const { rows: [row] } = await client.query(
    "UPDATE ai_decisions SET outcome = $1, updated_at = now() WHERE id = $2 RETURNING id, outcome",
    [outcome, decisionId],
  );
  if (!row) throw decisionError("decision_not_found", "no such decision");
  return row;
}

export async function listDecisions(client, orgId, { limit = 50 } = {}) {
  const { rows } = await client.query(
    `SELECT id, execution_id, plan_id, opportunity_id, department, decision, evidence, outcome, created_at
     FROM ai_decisions ORDER BY created_at DESC LIMIT $1`,
    [limit],
  );
  return rows;
}
