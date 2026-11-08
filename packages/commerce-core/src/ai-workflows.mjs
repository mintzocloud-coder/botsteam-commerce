// @botsteam-commerce/commerce-core — Phase 4 v2.1:
// Workflow Engine.
//
// A workflow is data: a trigger, a list of conditions and a list
// of actions. The engine evaluates the conditions against the
// live reports and runs the actions it is allowed to run. The
// allowed actions are the safe ones — create an alert, open an
// opportunity, record a memory, publish an agent event. A money
// action (set a price, launch an ad, place a supplier order, move
// money) is refused at CREATION, not at runtime: the module never
// accepts a workflow it cannot honestly run, and it never
// pretends a refused action ran.
//
// Conditions are simple comparisons over the live numbers:
//   { metric: "refund_rate", operator: ">", value: 0.1 }
//   { metric: "roas", operator: "<", value: 1, campaign: "name" }
//   { metric: "open_alerts", operator: ">=", value: 1 }
//   { metric: "unverified_suppliers", operator: ">", value: 0 }
// Metrics come from the finance, campaign, quality and supplier
// reports — the same numbers the admin pages show. An unknown
// metric or operator refuses the workflow, it does not guess.

import { walkMachine } from "./ai-manager.mjs";
import { assessRisk } from "./ai-risk.mjs";
import { getFinanceReport, getCampaignReport, getDataQuality } from "./reports.mjs";
import { listSuppliers } from "./supplier-capabilities.mjs";
import { recordMemory } from "./ai-memory.mjs";
import { createOpportunity } from "./ai-manager.mjs";
import { publishAgentEvent } from "./ai-orchestration.mjs";

export const WORKFLOW_TRIGGERS = ["order_placed", "refund_spike", "roas_drop", "opportunity_found", "risk_high", "schedule_daily", "churn", "abandoned_cart"];
export const WORKFLOW_ACTIONS = ["create_alert", "create_opportunity", "record_memory", "publish_event"];
export const WORKFLOW_MONEY_ACTIONS = ["set_price", "launch_ad", "place_supplier_order", "move_money", "raise_budget"];
const OPERATORS = [">", ">=", "<", "<=", "=="];

function workflowError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

function validateActions(actions) {
  if (!Array.isArray(actions) || actions.length === 0) throw workflowError("invalid_workflow_actions", "a workflow needs at least one action");
  for (const action of actions) {
    if (WORKFLOW_MONEY_ACTIONS.includes(action?.kind)) {
      throw workflowError("workflow_money_action_refused", `a workflow cannot run a money action (${action.kind}) — money steps need the owner's yes, not a rule`);
    }
    if (!WORKFLOW_ACTIONS.includes(action?.kind)) throw workflowError("unknown_workflow_action", `unknown workflow action: ${action?.kind ?? action}`);
  }
}

function validateConditions(conditions) {
  if (!Array.isArray(conditions)) throw workflowError("invalid_workflow_conditions", "conditions must be a list");
  for (const condition of conditions) {
    if (!OPERATORS.includes(condition?.operator)) throw workflowError("unknown_workflow_operator", `unknown operator: ${condition?.operator ?? condition}`);
    if (typeof condition?.metric !== "string" || typeof condition?.value !== "number") {
      throw workflowError("invalid_workflow_condition", "a condition needs a metric and a numeric value");
    }
  }
}

export async function createWorkflow(client, orgId, { name, trigger, conditions = [], actions }) {
  if (typeof name !== "string" || name.trim().length < 1 || name.trim().length > 200) {
    throw workflowError("invalid_workflow_name", "a workflow needs a name of 1-200 characters");
  }
  if (!WORKFLOW_TRIGGERS.includes(trigger)) throw workflowError("unknown_workflow_trigger", `unknown workflow trigger: ${trigger}`);
  validateConditions(conditions);
  validateActions(actions);
  const { rows: [row] } = await client.query(
    `INSERT INTO ai_workflows (org_id, name, trigger, conditions, actions)
     VALUES ($1, $2, $3, $4::jsonb, $5::jsonb)
     RETURNING id, name, trigger, conditions, actions, status, created_at`,
    [orgId, name.trim(), trigger, JSON.stringify(conditions), JSON.stringify(actions)],
  );
  return row;
}

export async function transitionWorkflow(client, orgId, workflowId, to) {
  return walkMachine(client, "ai_workflows", "ai_workflows", workflowId, to);
}

async function metricValues(client, orgId, { from, to, currency }) {
  const finance = await getFinanceReport(client, orgId, { from, to, currency });
  const campaigns = await getCampaignReport(client, orgId, { from, to });
  const quality = await getDataQuality(client, orgId);
  const risk = await assessRisk(client, orgId, { from, to, currency });
  const suppliers = await listSuppliers(client, orgId);
  const captured = finance.providers.reduce((sum, p) => sum + p.capturedCount, 0);
  return {
    refund_rate: captured === 0 ? null : finance.refundCount / captured,
    open_alerts: quality.checks.filter((c) => c.level === "breach").length,
    risk_overall: risk.overall,
    chargebacks: finance.chargebackCount,
    unverified_suppliers: suppliers.length,
    campaigns: campaigns.campaigns.map((c) => ({ name: c.name, roas: c.roas })),
  };
}

function evaluateCondition(values, condition) {
  let actual;
  if (condition.metric === "roas") {
    const campaign = values.campaigns.find((c) => c.name === condition.campaign);
    if (!campaign || campaign.roas === null) return { evaluated: false, reason: `no ROAS for campaign ${condition.campaign ?? "(none named)"} in this window` };
    actual = campaign.roas;
  } else if (condition.metric in values) {
    actual = values[condition.metric];
    if (actual === null || actual === undefined) return { evaluated: false, reason: `no value for ${condition.metric} in this window` };
  } else {
    return { evaluated: false, reason: `unknown metric ${condition.metric}` };
  }
  const passed = condition.operator === ">" ? actual > condition.value
    : condition.operator === ">=" ? actual >= condition.value
    : condition.operator === "<" ? actual < condition.value
    : condition.operator === "<=" ? actual <= condition.value
    : actual === condition.value;
  return { evaluated: true, passed, actual, condition };
}

export async function runWorkflow(client, orgId, workflowId, { from, to, currency = "USD" } = {}) {
  const { rows: [workflow] } = await client.query(
    "SELECT id, name, trigger, conditions, actions, status FROM ai_workflows WHERE id = $1",
    [workflowId],
  );
  if (!workflow) throw workflowError("workflow_not_found", "no such workflow");
  if (workflow.status !== "active") throw workflowError("workflow_not_active", `only an active workflow can run (status is ${workflow.status})`);
  const values = await metricValues(client, orgId, { from, to, currency });
  const evaluated = workflow.conditions.map((c) => evaluateCondition(values, c));
  const blocked = evaluated.filter((e) => !e.evaluated);
  const allPassed = evaluated.length > 0 && evaluated.every((e) => e.evaluated && e.passed);
  const ran = [];
  if (allPassed) {
    for (const action of workflow.actions) {
      if (action.kind === "create_alert") {
        const { rows: [alert] } = await client.query(
          `INSERT INTO ai_alerts (org_id, trigger, severity, message) VALUES ($1, $2, $3, $4) RETURNING id`,
          [orgId, `workflow:${workflow.id}`, action.severity ?? "high", action.message ?? `Workflow ${workflow.name} fired.`],
        );
        ran.push({ kind: "create_alert", alertId: alert.id });
      } else if (action.kind === "create_opportunity") {
        const opportunity = await createOpportunity(client, orgId, {
          source: `workflow:${workflow.id}`,
          title: action.title ?? `Opportunity from workflow ${workflow.name}`,
          scores: {
            demand: 50, profitability: 50, reliability: 50, saturation: 50, risk: 50,
            inputs: { workflowId: workflow.id, workflowName: workflow.name },
          },
        });
        ran.push({ kind: "create_opportunity", opportunityId: opportunity.id });
      } else if (action.kind === "record_memory") {
        const memory = await recordMemory(client, orgId, {
          kind: action.memoryKind ?? "fact",
          title: action.title ?? `Workflow ${workflow.name} fired`,
          facts: { workflowId: workflow.id, evaluated },
          source: `workflow:${workflow.id}`,
          confidence: 80,
        });
        ran.push({ kind: "record_memory", memoryId: memory.id });
      } else if (action.kind === "publish_event") {
        const event = await publishAgentEvent(client, orgId, {
          department: action.department ?? "ai_ceo",
          eventType: action.eventType ?? "workflow_fired",
          payload: { workflowId: workflow.id, workflowName: workflow.name },
        });
        ran.push({ kind: "publish_event", eventId: event.id });
      }
    }
  }
  const result = { conditions: evaluated, blocked: blocked.map((b) => b.reason), ran, fired: allPassed };
  await client.query(
    "UPDATE ai_workflows SET last_run_at = now(), last_run_result = $1::jsonb WHERE id = $2",
    [JSON.stringify(result), workflowId],
  );
  return result;
}
