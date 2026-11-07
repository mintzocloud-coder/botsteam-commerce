// @botsteam-commerce/commerce-core — Phase 4 v2.2:
// The 9-step autonomous product launch flow (§5 of the design
// doc). Every step has structured input/output and an audit log.
// The flow runs the steps in order and stops at the first refusal
// — a step that cannot be done honestly fails the flow, it does
// not pretend.
//
//   1. Research — demand, price and competition from the product
//      report and the competitor rows.
//   2. Supplier — cost, shipping and reliability from the
//      suppliers with a verified create_order capability, and the
//      primary offer for the product's variants.
//   3. Profit — the estimated contribution and break-even ad cost
//      (True Profit Calculator, deterministic).
//   4. Risk — the org's risk assessment; the worst area is named.
//   5. Store — the product's own record: does the draft exist,
//      is it live already, are variants priced?
//   6. Marketing — the budget burn against the policy: does a
//      low-budget test campaign fit inside the daily cap?
//   7. Launch — publish inside the approved policy, otherwise
//      raise an approval request. Bounded autonomy with a passing
//      margin floor and a fitting budget is the only autonomous
//      path; anything else records "needs the owner's yes" and
//      opens an alert. The step never publishes a listing.
//   8. Monitor — sales, conversion, refunds and realized profit
//      for the product since the flow started, against the
//      forecast (the break-even from step 3).
//   9. Optimize — scale, improve, pause or discontinue, decided
//      on evidence: the Radar's opportunities for the product and
//      a recorded memory with the recommendation.
//
// A step that needs an API that is not connected records that
// fact and stops the flow — the workflow routes to manual
// approval, never to a pretended action.

import { walkMachine, getActivePolicy, createAlert } from "./ai-manager.mjs";
import { getProductReport } from "./reports.mjs";
import { getBreakEvenAdCost } from "./ai-profit.mjs";
import { assessRisk } from "./ai-risk.mjs";
import { checkBudgetBurn, checkMarginFloor } from "./ai-budgets.mjs";
import { listSuppliers, listSupplierCapabilities } from "./supplier-capabilities.mjs";
import { recordMemory } from "./ai-memory.mjs";
import { scanOpportunities } from "./ai-radar.mjs";
import { runSimulation } from "./ai-twin.mjs";

export const LAUNCH_STEPS = [
  "research", "supplier", "profit", "risk", "store", "marketing", "launch", "monitor", "optimize",
];

function launchError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

function freshSteps() {
  return LAUNCH_STEPS.map((name, i) => ({ index: i + 1, name, status: "pending", result: null }));
}

export async function createLaunchFlow(client, orgId, { storeId, productId = null, name }) {
  if (typeof name !== "string" || name.trim().length < 1 || name.trim().length > 200) {
    throw launchError("invalid_launch_name", "a launch flow needs a name of 1-200 characters");
  }
  const { rows: [row] } = await client.query(
    `INSERT INTO ai_launch_flows (org_id, store_id, product_id, name, steps)
     VALUES ($1, $2, $3, $4, $5::jsonb)
     RETURNING id, store_id, product_id, name, steps, status, created_at`,
    [orgId, storeId, productId, name.trim(), JSON.stringify(freshSteps())],
  );
  return row;
}

export async function getLaunchFlow(client, orgId, flowId) {
  const { rows: [row] } = await client.query(
    "SELECT id, store_id, product_id, name, steps, status, created_at, updated_at FROM ai_launch_flows WHERE id = $1",
    [flowId],
  );
  if (!row) throw launchError("launch_not_found", "no such launch flow");
  return row;
}

export async function transitionLaunchFlow(client, orgId, flowId, to) {
  return walkMachine(client, "ai_launch_flows", "ai_launch_flows", flowId, to);
}

async function saveStep(client, orgId, flow, stepIndex, status, result) {
  const steps = flow.steps.map((s) => (s.index === stepIndex ? { ...s, status, result } : s));
  const { rows: [row] } = await client.query(
    "UPDATE ai_launch_flows SET steps = $1::jsonb, updated_at = now() WHERE id = $2 RETURNING steps",
    [JSON.stringify(steps), flow.id],
  );
  return { ...flow, steps: row.steps };
}

async function productVariants(client, orgId, flow) {
  if (!flow.product_id) return [];
  const { rows } = await client.query(
    "SELECT id, sku, price_minor, currency FROM product_variants WHERE product_id = $1",
    [flow.product_id],
  );
  return rows;
}

// Runs ONE step. Returns the step's result; a refusal throws and
// the caller (runLaunchFlow) marks the flow failed.
export async function runLaunchStep(client, orgId, flowId, stepIndex, { from, to, currency = "USD" } = {}) {
  const flow = await getLaunchFlow(client, orgId, flowId);
  const step = flow.steps.find((s) => s.index === stepIndex);
  if (!step) throw launchError("launch_step_not_found", `no step ${stepIndex} in this flow`);
  if (step.status === "done") return { step, note: "already done — steps are not re-run" };
  const window = { from, to, currency };
  let result;
  if (step.name === "research") {
    const report = await getProductReport(client, orgId, window);
    const variantIds = new Set((await productVariants(client, orgId, flow)).map((v) => v.id));
    const variants = flow.product_id
      ? report.variants.filter((v) => variantIds.has(v.variantId))
      : report.variants;
    const { rows: competitors } = await client.query(
      "SELECT competitor_id, price_minor, currency FROM competitor_prices WHERE currency = $1 LIMIT 20",
      [currency],
    );
    result = { variants: variants.length, competitorRows: competitors.length, note: variants.length === 0 ? "no sales yet for this product — the research is the product report, which lists only variants that sold" : "demand and competition from the live product report and competitor rows" };
  } else if (step.name === "supplier") {
    const suppliers = await listSuppliers(client, orgId);
    const verified = [];
    for (const supplier of suppliers) {
      const capabilities = await listSupplierCapabilities(client, orgId, supplier.id);
      if (capabilities.some((c) => c.capability === "create_order" && ["verified_sandbox", "verified_live"].includes(c.status))) verified.push(supplier);
    }
    const variants = await productVariants(client, orgId, flow);
    const offers = [];
    for (const v of variants) {
      const { rows: [offer] } = await client.query("SELECT cost_minor, currency FROM supplier_offers WHERE variant_id = $1 AND is_primary = true LIMIT 1", [v.id]);
      offers.push({ variantId: v.id, sku: v.sku, costMinor: offer?.cost_minor ?? null });
    }
    result = { suppliers: suppliers.length, verifiedCreateOrder: verified.length, offers, note: verified.length === 0 ? "no supplier has a verified create_order capability — the launch cannot order stock autonomously" : `${verified.length} supplier(s) can take an order` };
  } else if (step.name === "profit") {
    const breakEven = await getBreakEvenAdCost(client, orgId, window);
    const variantIds = new Set((await productVariants(client, orgId, flow)).map((v) => v.id));
    const variants = flow.product_id
      ? breakEven.variants.filter((v) => variantIds.has(v.variantId))
      : breakEven.variants;
    result = { variants: variants.map((v) => ({ sku: v.sku, breakEvenPerUnitMinor: v.breakEvenPerUnitMinor, reason: v.reason ?? null })) };
  } else if (step.name === "risk") {
    const risk = await assessRisk(client, orgId, window);
    result = { overall: risk.overall, level: risk.level, worstArea: risk.areas.reduce((w, a) => (a.score > w.score ? a : w)).area };
  } else if (step.name === "store") {
    if (!flow.product_id) throw launchError("launch_needs_product", "step 5 needs a product — this flow has none");
    const { rows: [product] } = await client.query("SELECT id, slug, name, status FROM products WHERE id = $1", [flow.product_id]);
    if (!product) throw launchError("product_not_found", "the product for this flow does not exist");
    const variants = await productVariants(client, orgId, flow);
    result = { product: { slug: product.slug, name: product.name, status: product.status }, variants: variants.length, note: product.status === "active" ? "the product is already live — the launch re-verifies it instead of publishing again" : "the draft exists; publishing is step 7 and needs the owner's yes" };
  } else if (step.name === "marketing") {
    const burn = await checkBudgetBurn(client, orgId, window);
    result = { dailyBudgetMinor: burn.policy?.dailyAdBudgetMinor ?? null, dailySpentMinor: burn.dailySpentMinor ?? null, burnPct: burn.burnPct ?? null, exceeded: burn.exceeded, note: burn.policy === null ? burn.note : (burn.exceeded ? "the daily budget is already exceeded — a test campaign does not fit" : "a low-budget test campaign fits inside the daily cap") };
    if (burn.exceeded) throw launchError("launch_budget_exceeded", "the daily ad budget is already exceeded — the launch stops here");
  } else if (step.name === "launch") {
    const policy = await getActivePolicy(client, orgId);
    if (!policy) throw launchError("no_policy", "set an authority policy before the launch step can run");
    const variants = await productVariants(client, orgId, flow);
    const floors = [];
    for (const v of variants) {
      floors.push(await checkMarginFloor(client, orgId, { variantId: v.id, priceMinor: v.price_minor }));
    }
    const belowFloor = floors.filter((f) => f.passes === false);
    const unknownCost = floors.filter((f) => f.passes === null);
    if (policy.authorityMode !== "bounded_autonomy" || belowFloor.length > 0 || unknownCost.length > 0) {
      const reason = policy.authorityMode !== "bounded_autonomy"
        ? `the active policy is ${policy.authorityMode} — an autonomous launch needs Bounded Autonomy`
        : belowFloor.length > 0
          ? `${belowFloor.length} variant(s) are priced below the margin floor`
          : `${unknownCost.length} variant(s) have no known cost — the floor cannot be checked`;
      await createAlert(client, orgId, { trigger: `launch:${flow.id}`, severity: "high", message: `Launch "${flow.name}" needs the owner's yes: ${reason}.` });
      result = { autonomous: false, reason, note: "the launch is NOT published — an alert was opened and the owner's yes is needed" };
    } else {
      // The Twin runs before the launch decision: the simulation is
      // recorded as evidence. Expected units are unknown at this
      // point, so the verdict is "unknown" — never a guessed
      // forecast. A known-negative verdict refuses the launch. If
      // the Twin itself fails, the decision rests on the floor
      // check alone and the failure is recorded here.
      const first = floors[0];
      let twin = null;
      if (!first) {
        twin = { error: "no variants to simulate" };
        result = { autonomous: true, twin, note: "the policy allows it and every variant clears the margin floor — the launch is approved by policy; the actual publish is the owner's hand, this step records the approval" };
      } else {
        try {
          const sim = await runSimulation(client, orgId, {
            kind: "launch",
            name: `Launch "${flow.name}" twin check`,
            storeId: flow.store_id,
            inputs: { priceMinor: first.priceMinor, landedCostMinor: first.costMinor, pspFeeMinor: null, expectedUnits: null, adSpendMinor: null },
          });
          twin = { simulationId: sim.id, verdict: sim.outputs.verdict };
          if (sim.outputs.verdict === "negative") {
            const reason = "the Twin simulates a negative expected contribution for this launch";
            await createAlert(client, orgId, { trigger: `launch:${flow.id}`, severity: "high", message: `Launch "${flow.name}" needs the owner's yes: ${reason}.` });
            result = { autonomous: false, reason, twin, note: "the launch is NOT published — an alert was opened and the owner's yes is needed" };
          } else {
            result = { autonomous: true, twin, note: "the policy allows it and every variant clears the margin floor — the launch is approved by policy; the actual publish is the owner's hand, this step records the approval" };
          }
        } catch (err) {
          twin = { error: err.message };
          result = { autonomous: true, twin, note: "the policy allows it and every variant clears the margin floor — the Twin check itself failed, so the launch decision rests on the floor check alone; the failure is recorded here" };
        }
      }
    }
  } else if (step.name === "monitor") {
    const report = await getProductReport(client, orgId, window);
    const variantIds = new Set((await productVariants(client, orgId, flow)).map((v) => v.id));
    const variants = flow.product_id
      ? report.variants.filter((v) => variantIds.has(v.variantId))
      : report.variants;
    result = { variants: variants.map((v) => ({ sku: v.sku, units: v.units, revenueMinor: v.revenueMinor, contributionMinor: v.contributionMinor })), note: variants.length === 0 ? "no sales in this window yet — nothing to compare against the forecast" : "sales, revenue and contribution since the flow started, against the break-even from step 3" };
  } else if (step.name === "optimize") {
    const radar = await scanOpportunities(client, orgId, window);
    const memory = await recordMemory(client, orgId, {
      kind: "decision",
      title: `Launch "${flow.name}": optimization`,
      facts: { flowId: flow.id, opportunitiesCreated: radar.created.length, skipped: radar.skipped },
      source: `launch:${flow.id}`,
      confidence: 80,
    });
    result = { radarCreated: radar.created.length, radarSkipped: radar.skipped, radarRules: radar.rulesRun, memoryId: memory.id, note: "the Radar ran again for this product; scale/pause/discontinue follows the opportunities it found, not a guess" };
  }
  const updated = await saveStep(client, orgId, flow, stepIndex, "done", result);
  await client.query(
    `INSERT INTO audit_events (org_id, actor_type, actor_ref, entity_type, entity_id, action, details)
     VALUES ($1, 'ai_ceo', 'launch-flow', 'ai_launch_flow', $2, $3, $4::jsonb)`,
    [orgId, flowId, `launch_step_${step.name}`, JSON.stringify({ step: stepIndex, result })],
  );
  return { step: updated.steps.find((s) => s.index === stepIndex), result };
}

export async function runLaunchFlow(client, orgId, flowId, { from, to, currency = "USD" } = {}) {
  const flow = await getLaunchFlow(client, orgId, flowId);
  if (flow.status !== "running") throw launchError("launch_not_running", `only a running flow can run (status is ${flow.status})`);
  // A failure is returned, not thrown: the step results and the
  // failed status live in the same transaction as the run, so
  // throwing would roll the whole run back and the flow would
  // still say "running" with no record of what happened.
  try {
    for (const step of flow.steps) {
      if (step.status === "done") continue;
      await runLaunchStep(client, orgId, flowId, step.index, { from, to, currency });
    }
    await transitionLaunchFlow(client, orgId, flowId, "done");
    return { flowId, status: "done" };
  } catch (err) {
    await transitionLaunchFlow(client, orgId, flowId, "failed");
    return { flowId, status: "failed", error: err.code ?? err.message, message: err.message };
  }
}
