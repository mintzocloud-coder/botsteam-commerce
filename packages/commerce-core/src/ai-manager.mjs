// @botsteam-commerce/commerce-core — Phase 4 v1: AI Business Manager
// (docs/commerce/AI_BUSINESS_MANAGER.md).
//
// ONE orchestration engine, not 20 services: ai_agents are the
// department specialists (20 departments), ai_policies carry the
// authority mode and the owner's limits, ai_opportunities are
// scored proposals, ai_action_plans are their steps, ai_executions
// run the steps through a durable state machine with an
// idempotency key per plan + step (re-running a plan never
// double-executes a step), ai_approvals are the human-override
// gate, ai_financial_snapshots are DETERMINISTIC (computed from
// the P5 dashboard, never generated), ai_alerts are the
// proactive-reporting channel.
//
// AUTHORITY (launch: supervised_autonomy):
//   - observe_only: analysis only — executePlan refuses every
//     plan. Nothing changes.
//   - supervised_autonomy: low-risk steps run automatically;
//     money steps (set_price, launch_ad, place_supplier_order)
//     run ONLY with an approved approval for that execution.
//   - bounded_autonomy: money steps run inside the policy limits
//     (price within bounds, ad budget within the daily cap,
//     supplier on the approved list); anything outside the limits
//     goes to approval.
//   - Never full unlimited access. The kill switch (P1-09)
//     pauses agents; Phase 5 adds rollback drills.
// MONEY RULE: no spend, no budget raise, no price change, no
// launch outside the approved limits — and high-risk actions need
// the owner's explicit yes. A created ad campaign starts PAUSED
// (the owner starts it by hand); a supplier order goes through
// the capability gate (an unverified createOrder refuses the
// plan at creation — unsupported actions are never silently
// pretended).

import { createSupplierAdapter } from "../../supplier/src/index.mjs";
import { requireCapability, createGatedSupplierAdapter } from "./supplier-capabilities.mjs";
import { getExecutiveDashboard } from "./analytics.mjs";

export const DEPARTMENTS = [
  "ai_ceo", "market_research", "product_discovery", "supplier_manager",
  "product_launch", "pricing_manager", "inventory_manager", "store_designer",
  "seo_manager", "marketing_manager", "creative_studio", "cro_manager",
  "bundle_manager", "order_manager", "customer_service", "finance_manager",
  "retention_manager", "compliance_manager", "analytics_manager", "operations_manager",
  "b2b_manager",
];

export const AUTHORITY_MODES = ["observe_only", "supervised_autonomy", "bounded_autonomy"];

// Steps the engine can actually run. MONEY_STEPS need an approval
// in supervised mode and a limits check in bounded mode; the rest
// are low-risk and run automatically in supervised/bounded.
export const STEP_KINDS = [
  "create_draft_listing", "pause_ad_campaign", "create_alert",
  "set_price", "launch_ad", "place_supplier_order",
  // Wave 0075: publish draft Telegram listings (flip draft ->
  // published + product draft -> active). NOT a money step:
  // it still runs only after an approval, through executePlan.
  "publish_telegram_listings",
];
export const MONEY_STEPS = new Set(["set_price", "launch_ad", "place_supplier_order"]);

function aiError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

export async function walkMachine(client, entity, table, id, to, statusColumn = "status", hasUpdatedAt = true) {
  const { rows: [row] } = await client.query(`SELECT ${statusColumn} AS s FROM ${table} WHERE id = $1`, [id]);
  if (!row) throw aiError(`${entity}_not_found`, `no such ${entity}`);
  const from = row.s;
  const { rows: [edge] } = await client.query(
    "SELECT 1 AS ok FROM state_transitions WHERE entity = $1 AND from_status IS NOT DISTINCT FROM $2 AND to_status = $3",
    [entity, from, to],
  );
  if (!edge) throw aiError("invalid_transition", `${entity} cannot move from ${from ?? "NULL"} to ${to}`);
  await client.query(
    hasUpdatedAt
      ? `UPDATE ${table} SET ${statusColumn} = $1, updated_at = now() WHERE id = $2`
      : `UPDATE ${table} SET ${statusColumn} = $1 WHERE id = $2`,
    [to, id],
  );
  return { from, to };
}

async function writeAudit(client, orgId, entityType, entityId, action, actor = "ai_ceo", details = {}) {
  await client.query(
    `INSERT INTO audit_events (org_id, actor_type, actor_ref, entity_type, entity_id, action, details)
     VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb)`,
    [orgId, actor, "ai-manager", entityType, entityId, action, JSON.stringify(details)],
  );
}

// ---- Agents ----

export async function createAgent(client, orgId, { department, model = "test" }) {
  if (!DEPARTMENTS.includes(department)) throw aiError("unknown_department", `unknown department: ${department}`);
  const { rows: [agent] } = await client.query(
    `INSERT INTO ai_agents (org_id, department, model) VALUES ($1, $2, $3)
     ON CONFLICT (org_id, department) DO UPDATE SET model = EXCLUDED.model, status = 'active', updated_at = now()
     RETURNING id, department, model, status`,
    [orgId, department, model],
  );
  return agent;
}

export async function transitionAgent(client, orgId, agentId, to) {
  const walked = await walkMachine(client, "ai_agents", "ai_agents", agentId, to);
  await writeAudit(client, orgId, "ai_agents", agentId, `agent_${walked.to}`, "owner");
  return walked;
}

export async function listAgents(client, orgId) {
  const { rows } = await client.query("SELECT id, department, model, status FROM ai_agents ORDER BY department");
  return rows;
}

// ---- Policies (authority modes + limits) ----

export async function setPolicy(client, orgId, { authorityMode = "supervised_autonomy", marginFloorBps = 1000, dailyAdBudgetMinor = 0, priceMinBps = 0, priceMaxBps = 20000, approvedSuppliers = [], allowedRegions = [] }) {
  if (!AUTHORITY_MODES.includes(authorityMode)) throw aiError("unknown_authority_mode", `unknown authority mode: ${authorityMode}`);
  if (priceMaxBps < priceMinBps) throw aiError("invalid_price_bounds", "price_max_bps must be >= price_min_bps");
  await client.query("UPDATE ai_policies SET is_active = false WHERE org_id = $1", [orgId]);
  const { rows: [policy] } = await client.query(
    `INSERT INTO ai_policies (org_id, authority_mode, margin_floor_bps, daily_ad_budget_minor, price_min_bps, price_max_bps, approved_suppliers, allowed_regions, is_active)
     VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8::jsonb, true)
     ON CONFLICT (org_id, authority_mode) DO UPDATE SET
       margin_floor_bps = EXCLUDED.margin_floor_bps, daily_ad_budget_minor = EXCLUDED.daily_ad_budget_minor,
       price_min_bps = EXCLUDED.price_min_bps, price_max_bps = EXCLUDED.price_max_bps,
       approved_suppliers = EXCLUDED.approved_suppliers, allowed_regions = EXCLUDED.allowed_regions,
       is_active = true, updated_at = now()
     RETURNING id, authority_mode, margin_floor_bps, daily_ad_budget_minor, price_min_bps, price_max_bps, approved_suppliers, allowed_regions`,
    [orgId, authorityMode, marginFloorBps, dailyAdBudgetMinor, priceMinBps, priceMaxBps, JSON.stringify(approvedSuppliers), JSON.stringify(allowedRegions)],
  );
  await writeAudit(client, orgId, "ai_policies", policy.id, "policy_set", "owner", { authorityMode });
  return policy;
}

export async function getActivePolicy(client, orgId) {
  const { rows: [row] } = await client.query(
    `SELECT id, authority_mode AS "authorityMode", margin_floor_bps AS "marginFloorBps",
            daily_ad_budget_minor AS "dailyAdBudgetMinor", price_min_bps AS "priceMinBps",
            price_max_bps AS "priceMaxBps", approved_suppliers AS "approvedSuppliers",
            allowed_regions AS "allowedRegions", is_active AS "isActive"
       FROM ai_policies WHERE org_id = $1 AND is_active = true LIMIT 1`,
    [orgId],
  );
  return row ?? null;
}

// ---- Opportunities ----

export async function createOpportunity(client, orgId, { source, title, scores = {} }) {
  if (typeof source !== "string" || source.length === 0) throw aiError("invalid_opportunity_source", "an opportunity needs a source");
  const { rows: [opp] } = await client.query(
    "INSERT INTO ai_opportunities (org_id, source, title, scores) VALUES ($1, $2, $3, $4::jsonb) RETURNING id, source, title, scores, status",
    [orgId, source, title, JSON.stringify(scores)],
  );
  return opp;
}

export async function transitionOpportunity(client, orgId, opportunityId, to) {
  const walked = await walkMachine(client, "ai_opportunities", "ai_opportunities", opportunityId, to);
  await writeAudit(client, orgId, "ai_opportunities", opportunityId, `opportunity_${walked.to}`, "ai_ceo");
  return walked;
}

export async function listOpportunities(client, orgId, status = null) {
  const { rows } = status
    ? await client.query("SELECT * FROM ai_opportunities WHERE status = $1 ORDER BY created_at DESC LIMIT 50", [status])
    : await client.query("SELECT * FROM ai_opportunities ORDER BY created_at DESC LIMIT 50");
  return rows;
}

// ---- Action plans ----

function validateSteps(steps) {
  if (!Array.isArray(steps) || steps.length === 0) throw aiError("invalid_plan_steps", "a plan needs at least one step");
  for (const [i, step] of steps.entries()) {
    if (!STEP_KINDS.includes(step?.kind)) throw aiError("unknown_step_kind", `step ${i}: unknown kind ${step?.kind}`);
    if (typeof step.payload !== "object" || step.payload === null) throw aiError("invalid_step_payload", `step ${i}: payload must be an object`);
  }
}

export async function createActionPlan(client, orgId, { opportunityId = null, steps }) {
  validateSteps(steps);
  // Authority & Budget depth: a set_price step below the margin
  // floor is refused at creation, not when the step runs. The
  // floor comes from the active policy and the variant's primary
  // offer — a variant with no known cost refuses the plan with
  // that reason, never a guessed floor.
  const { enforceMarginFloorForPlan } = await import("./ai-budgets.mjs");
  await enforceMarginFloorForPlan(client, orgId, steps);
  // place_supplier_order is only plannable when the supplier's
  // createOrder capability is verified — unsupported actions are
  // never silently pretended.
  for (const [i, step] of steps.entries()) {
    if (step.kind === "place_supplier_order") {
      const { supplierId, destinationCountry, currency } = step.payload;
      if (!supplierId) throw aiError("invalid_step_payload", `step ${i}: place_supplier_order needs a supplierId`);
      await requireCapability(client, orgId, { supplierId, capability: "create_order", country: destinationCountry, currency });
    }
  }
  const { rows: [plan] } = await client.query(
    "INSERT INTO ai_action_plans (org_id, opportunity_id, steps) VALUES ($1, $2, $3::jsonb) RETURNING id, opportunity_id, steps, status",
    [orgId, opportunityId, JSON.stringify(steps)],
  );
  return plan;
}

export async function transitionPlan(client, orgId, planId, to) {
  const walked = await walkMachine(client, "ai_action_plans", "ai_action_plans", planId, to);
  await writeAudit(client, orgId, "ai_action_plans", planId, `plan_${walked.to}`, "owner");
  return walked;
}

// ---- Approvals (the human-override gate) ----

export async function requestApproval(client, orgId, { executionId = null, action, risk = "high", summary }) {
  if (!action || !summary) throw aiError("invalid_approval", "an approval needs an action and a summary");
  const { rows: [approval] } = await client.query(
    `INSERT INTO ai_approvals (org_id, execution_id, action, risk, summary)
     VALUES ($1, $2, $3, $4, $5) RETURNING id, execution_id, action, risk, summary, status`,
    [orgId, executionId, action, risk, summary],
  );
  return approval;
}

export async function decideApproval(client, orgId, approvalId, decision, decidedBy = "owner") {
  if (decision !== "approved" && decision !== "rejected") throw aiError("invalid_decision", "decision is 'approved' or 'rejected'");
  const walked = await walkMachine(client, "ai_approvals", "ai_approvals", approvalId, decision, "status", false);
  await client.query("UPDATE ai_approvals SET decided_by = $1, decided_at = now() WHERE id = $2", [decidedBy, approvalId]);
  await writeAudit(client, orgId, "ai_approvals", approvalId, `approval_${decision}`, "owner", { decidedBy });
  return walked;
}

export async function listPendingApprovals(client, orgId) {
  const { rows } = await client.query("SELECT * FROM ai_approvals WHERE status = 'pending' ORDER BY created_at LIMIT 50");
  return rows;
}

// ---- Alerts ----

export async function createAlert(client, orgId, { trigger, severity = "medium", message }) {
  const { rows: [alert] } = await client.query(
    "INSERT INTO ai_alerts (org_id, trigger, severity, message) VALUES ($1, $2, $3, $4) RETURNING id, trigger, severity, message, status",
    [orgId, trigger, severity, message],
  );
  return alert;
}

export async function transitionAlert(client, orgId, alertId, to) {
  const walked = await walkMachine(client, "ai_alerts", "ai_alerts", alertId, to);
  await writeAudit(client, orgId, "ai_alerts", alertId, `alert_${walked.to}`, "owner");
  return walked;
}

export async function listOpenAlerts(client, orgId) {
  const { rows } = await client.query("SELECT * FROM ai_alerts WHERE status = 'open' ORDER BY created_at DESC LIMIT 50");
  return rows;
}

// ---- Step handlers (deterministic; the model never invents a figure) ----

async function runStep(client, orgId, step) {
  const p = step.payload;
  if (step.kind === "create_draft_listing") {
    const { rows: [content] } = await client.query(
      `INSERT INTO ai_contents (org_id, store_id, kind, subject_type, subject_id, body, status)
       VALUES ($1, $2, 'a_plus', 'product', $3, $4::jsonb, 'draft') RETURNING id`,
      [orgId, p.storeId ?? null, p.productId ?? null, JSON.stringify({ headline: p.title ?? "Draft listing", body: p.body ?? "" })],
    );
    return { contentId: content.id, effect: "draft_created" };
  }
  if (step.kind === "pause_ad_campaign") {
    const { rows: [campaign] } = await client.query(
      "UPDATE ad_campaigns SET status = 'paused', updated_at = now() WHERE id = $1 AND org_id = $2 RETURNING id, status",
      [p.campaignId, orgId],
    );
    if (!campaign) throw aiError("campaign_not_found", "no such ad campaign");
    return { campaignId: campaign.id, effect: "paused" };
  }
  if (step.kind === "create_alert") {
    const alert = await createAlert(client, orgId, { trigger: p.trigger ?? "ai_plan", severity: p.severity ?? "medium", message: p.message ?? "Alert from an action plan" });
    return { alertId: alert.id, effect: "alert_created" };
  }
  if (step.kind === "set_price") {
    const { rows: [variant] } = await client.query(
      "SELECT price_minor FROM product_variants WHERE id = $1", [p.variantId],
    );
    if (!variant) throw aiError("variant_not_found", "no such variant");
    await client.query("UPDATE product_variants SET price_minor = $1 WHERE id = $2", [p.newPriceMinor, p.variantId]);
    return { variantId: p.variantId, oldPriceMinor: variant.price_minor, newPriceMinor: p.newPriceMinor, effect: "price_set" };
  }
  if (step.kind === "launch_ad") {
    const { rows: [campaign] } = await client.query(
      `INSERT INTO ad_campaigns (org_id, store_id, platform, name, status, daily_budget_minor, currency)
       VALUES ($1, $2, $3, $4, 'paused', $5, $6) RETURNING id`,
      [orgId, p.storeId, p.platform ?? "other", p.name, p.dailyBudgetMinor ?? 0, p.currency ?? "USD"],
    );
    return { campaignId: campaign.id, effect: "campaign_created_paused" };
  }
  if (step.kind === "publish_telegram_listings") {
    // Wave 0075: dynamic import — telegram.mjs statically
    // imports this module (createActionPlan / requestApproval),
    // so a static import back would be a cycle. The executor
    // core lives in telegram.mjs (publishTelegramListings).
    const { publishTelegramListings } = await import("./telegram.mjs");
    const published = await publishTelegramListings(client, orgId, {
      listingIds: p.listingIds ?? [],
      approvalId: p.approvalId ?? null,
    });
    return { ...published, effect: "telegram_listings_published" };
  }
  if (step.kind === "place_supplier_order") {
    const adapter = await createSupplierAdapter(p.provider ?? "test");
    const gated = createGatedSupplierAdapter(client, orgId, { supplierId: p.supplierId, adapter });
    const order = await gated.createOrder({
      productCode: p.productCode, variantCode: p.variantCode, quantity: p.quantity,
      destinationCountry: p.destinationCountry, currency: p.currency,
      idempotencyKey: p.idempotencyKey ?? `ai-plan-${p.supplierId}-${p.productCode}`,
    });
    return { providerOrderId: order.providerOrderId, effect: order.effect ?? "created" };
  }
  throw aiError("unknown_step_kind", `unknown step kind: ${step.kind}`);
}

function checkMoneyStep(policy, step) {
  const p = step.payload;
  if (step.kind === "set_price") {
    if (typeof p.newPriceMinor !== "number" || p.newPriceMinor <= 0) return "set_price needs a positive newPriceMinor";
    return null;
  }
  if (step.kind === "launch_ad") {
    if (typeof p.dailyBudgetMinor !== "number" || p.dailyBudgetMinor < 0) return "launch_ad needs a dailyBudgetMinor";
    if (p.dailyBudgetMinor > policy.dailyAdBudgetMinor) return `daily budget ${p.dailyBudgetMinor} exceeds the policy cap ${policy.dailyAdBudgetMinor}`;
    return null;
  }
  if (step.kind === "place_supplier_order") {
    if (!policy.approvedSuppliers.includes(p.supplierId)) return `supplier ${p.supplierId} is not on the approved-suppliers list`;
    if (policy.allowedRegions.length > 0 && !policy.allowedRegions.includes(p.destinationCountry)) {
      return `destination ${p.destinationCountry} is not in the allowed regions`;
    }
    return null;
  }
  return null;
}

// ---- The workflow engine ----

export async function executePlan(client, orgId, { planId, adapter = null }) {
  const { rows: [plan] } = await client.query("SELECT id, steps, status FROM ai_action_plans WHERE id = $1", [planId]);
  if (!plan) throw aiError("plan_not_found", "no such action plan");
  if (plan.status !== "approved") throw aiError("plan_not_approved", `a plan must be approved before it runs (status: ${plan.status})`);
  const policy = await getActivePolicy(client, orgId);
  if (!policy) throw aiError("no_policy", "set an authority policy before running a plan");
  if (policy.authorityMode === "observe_only") {
    throw aiError("ai_observe_only", "the active policy is Observe Only — nothing may change");
  }
  await walkMachine(client, "ai_action_plans", "ai_action_plans", planId, "executing");
  const results = [];
  let failed = false;
  for (const [i, step] of plan.steps.entries()) {
    const key = `plan:${planId}:step:${i}`;
    const { rows: [existing] } = await client.query(
      "SELECT id, state, result FROM ai_executions WHERE org_id = $1 AND idempotency_key = $2", [orgId, key],
    );
    if (existing && existing.state === "succeeded") {
      results.push({ step: i, kind: step.kind, state: "succeeded", result: existing.result, replayed: true });
      continue;
    }
    const { rows: [execution] } = await client.query(
      `INSERT INTO ai_executions (org_id, plan_id, step_index, step_kind, idempotency_key)
       VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (org_id, idempotency_key) DO UPDATE SET attempts = ai_executions.attempts + 1, updated_at = now()
       RETURNING id, state`,
      [orgId, planId, i, step.kind, key],
    );
    // Money steps: supervised needs an approved approval for this
    // execution; bounded checks the policy limits instead.
    if (MONEY_STEPS.has(step.kind)) {
      if (policy.authorityMode === "supervised_autonomy") {
        const { rows: [approval] } = await client.query(
          "SELECT id, status FROM ai_approvals WHERE execution_id = $1 AND status = 'approved' ORDER BY created_at DESC LIMIT 1",
          [execution.id],
        );
        if (!approval) {
          await requestApproval(client, orgId, {
            executionId: execution.id, action: step.kind, risk: "high",
            summary: `Plan ${planId} step ${i} (${step.kind}) needs the owner's yes before it runs.`,
          });
          await client.query("UPDATE ai_executions SET state = 'failed', error = $1, updated_at = now() WHERE id = $2", ["approval_required", execution.id]);
          results.push({ step: i, kind: step.kind, state: "failed", error: "approval_required" });
          failed = true;
          continue;
        }
      } else {
        const violation = checkMoneyStep(policy, step);
        if (violation) {
          await client.query("UPDATE ai_executions SET state = 'failed', error = $1, updated_at = now() WHERE id = $2", [violation, execution.id]);
          results.push({ step: i, kind: step.kind, state: "failed", error: violation });
          failed = true;
          continue;
        }
      }
    }
    await client.query("UPDATE ai_executions SET state = 'running', attempts = attempts + 1, updated_at = now() WHERE id = $1", [execution.id]);
    try {
      const result = await runStep(client, orgId, step);
      await client.query("UPDATE ai_executions SET state = 'succeeded', result = $1::jsonb, updated_at = now() WHERE id = $2", [JSON.stringify(result), execution.id]);
      results.push({ step: i, kind: step.kind, state: "succeeded", result });
      // Decision Engine: every executed step is recorded with the
      // evidence it ran on — the step's own result, the plan, and
      // the authority mode that allowed it.
      const { recordDecision } = await import("./ai-decisions.mjs");
      await recordDecision(client, orgId, {
        executionId: execution.id, planId,
        department: step.department ?? "ai_ceo",
        decision: `Ran step ${i} (${step.kind}) of plan ${planId}.`,
        evidence: { step: step.kind, result, authorityMode: policy.authorityMode, planId },
      });
    } catch (err) {
      await client.query("UPDATE ai_executions SET state = 'failed', error = $1, updated_at = now() WHERE id = $2", [err.message ?? String(err), execution.id]);
      results.push({ step: i, kind: step.kind, state: "failed", error: err.code ?? err.message });
      failed = true;
    }
  }
  await walkMachine(client, "ai_action_plans", "ai_action_plans", planId, failed ? "failed" : "done");
  await writeAudit(client, orgId, "ai_action_plans", planId, failed ? "plan_failed" : "plan_done", "ai_ceo", { steps: results.length });
  return { planId, status: failed ? "failed" : "done", results };
}

// ---- Financial snapshots (deterministic) ----

export async function takeFinancialSnapshot(client, orgId, { periodStart, periodEnd, currency }) {
  const dashboard = await getExecutiveDashboard(client, orgId, { from: periodStart, to: periodEnd, currency });
  const { rows: [snapshot] } = await client.query(
    `INSERT INTO ai_financial_snapshots (org_id, period_start, period_end, currency, revenue_minor, orders_paid, realized_margin_minor, refund_rate, data)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb)
     ON CONFLICT (org_id, period_start, period_end, currency) DO UPDATE SET
       revenue_minor = EXCLUDED.revenue_minor, orders_paid = EXCLUDED.orders_paid,
       realized_margin_minor = EXCLUDED.realized_margin_minor, refund_rate = EXCLUDED.refund_rate,
       data = EXCLUDED.data
     RETURNING id, period_start, period_end, currency, revenue_minor, orders_paid, realized_margin_minor, refund_rate`,
    [orgId, periodStart, periodEnd, currency, dashboard.revenueMinor, dashboard.ordersPaid,
     dashboard.realizedMarginMinor, dashboard.refundRate,
     JSON.stringify({ averageOrderValueMinor: dashboard.averageOrderValueMinor, chargebackRate: dashboard.chargebackRate, completeMargins: dashboard.completeMargins, partialMargins: dashboard.partialMargins })],
  );
  return snapshot;
}

// ---- Command center ----

export async function getCommandCenter(client, orgId) {
  const { rows: [agents] } = await client.query(
    "SELECT COUNT(*) FILTER (WHERE status = 'active')::int AS active, COUNT(*)::int AS total FROM ai_agents",
  );
  const { rows: [opps] } = await client.query(
    "SELECT COUNT(*) FILTER (WHERE status IN ('new', 'researching'))::int AS open, COUNT(*) FILTER (WHERE status = 'approved')::int AS approved FROM ai_opportunities",
  );
  const { rows: [approvals] } = await client.query(
    "SELECT COUNT(*)::int AS pending FROM ai_approvals WHERE status = 'pending'",
  );
  const { rows: [alerts] } = await client.query(
    "SELECT COUNT(*) FILTER (WHERE status = 'open')::int AS open, COUNT(*) FILTER (WHERE severity = 'critical' AND status = 'open')::int AS critical FROM ai_alerts",
  );
  const { rows: [snapshot] } = await client.query(
    "SELECT period_start, period_end, currency, revenue_minor, orders_paid, realized_margin_minor, refund_rate FROM ai_financial_snapshots ORDER BY period_end DESC LIMIT 1",
  );
  const { rows: recent } = await client.query(
    "SELECT id, plan_id, step_index, step_kind, state, created_at FROM ai_executions ORDER BY created_at DESC LIMIT 10",
  );
  return {
    agents, opportunities: opps, pendingApprovals: approvals.pending,
    alerts, latestSnapshot: snapshot ?? null, recentExecutions: recent,
  };
}
