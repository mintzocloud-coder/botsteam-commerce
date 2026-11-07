// @botsteam-commerce/commerce-core — P1-08 policy engine, JS entry point.
//
// The decision itself lives in the database (evaluate_policy): same
// org + action + context always yields the same decision, and every
// evaluation is written to policy_decisions by the function. This
// helper is only a typed call into that function.
//
// Contract: the caller must run this inside a transaction with
// app.org_id set to the org being evaluated (see db-setup.mjs
// asOrg()). Evaluating another org without switching org raises
// (a caller bug, never a silent deny).
import { sql } from "drizzle-orm";

export const POLICY_EFFECTS = ["allow", "deny", "require_approval"];

/**
 * Evaluate an action against the org's policies.
 * @param {object} tx - a Drizzle transaction (or db) with app.org_id set.
 * @param {string} orgId - the org whose policies decide.
 * @param {string} action - e.g. 'supplier.purchase'.
 * @param {object} context - plain JSON: amount_minor, currency,
 *   store_id, supplier_id, channel, actor_type.
 * @returns {Promise<{decision: string, policyId: string | null, reason: string}>}
 */
export async function evaluatePolicy(tx, orgId, action, context) {
  const { rows } = await tx.execute(
    sql`SELECT * FROM evaluate_policy(${orgId}, ${action}, ${JSON.stringify(context ?? {})}::jsonb)`,
  );
  const row = rows[0];
  return { decision: row.decision, policyId: row.policy_id, reason: row.reason };
}
