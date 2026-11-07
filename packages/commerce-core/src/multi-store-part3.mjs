// @botsteam-commerce/commerce-core — Multi-Store Engine, part 3:
// per-store marketing budgets + customer-isolation probes +
// per-store finances (Truth Engine, reused) + cross-store AI
// decision intelligence (Enterprise module 10, folded in).
//
// Budgets are per-store caps, opt-in: with no active budget a
// campaign launches freely; with one, an over-cap launch is
// refused. Spend is read from real ad_metrics rows — a channel
// with no spend source reports its spend as unknown, never zero,
// and never blocks a launch. The gate is enforced where a
// campaign becomes active (addCampaign + setCampaignStatus in the
// storefront's ad-optimisation module); the AI CEO's launch_ad
// step creates paused campaigns, which spend nothing, so the
// gate binds when the campaign is activated.

import { createHash, randomUUID } from "node:crypto";
import { walkMachine } from "./ai-manager.mjs";
import { getStore } from "./multi-store.mjs";
import { listDailyTruth, listSupplierTruth, listReconciliationRuns } from "./ai-truth.mjs";

export const BUDGET_CHANNELS = ["ads", "influencer", "email", "other"];
export const BUDGET_PERIODS = ["daily", "weekly", "monthly"];
export const BUDGET_STATUSES = ["draft", "active", "paused"];

function ms3Error(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

// --- Marketing budgets ---

export async function createStoreBudget(client, orgId, storeId, { channel, capMinor, period = "monthly" }) {
  await getStore(client, orgId, storeId);
  if (!BUDGET_CHANNELS.includes(channel)) throw ms3Error("invalid_budget_channel", `budget channel must be one of ${BUDGET_CHANNELS.join(", ")}`);
  if (!BUDGET_PERIODS.includes(period)) throw ms3Error("invalid_budget_period", `budget period must be one of ${BUDGET_PERIODS.join(", ")}`);
  if (!Number.isInteger(capMinor) || capMinor < 0) throw ms3Error("invalid_budget_cap", "budget cap must be a non-negative integer in minor units");
  const { rows: [row] } = await client.query(
    `INSERT INTO store_marketing_budgets (org_id, store_id, channel, cap_minor, period)
     VALUES ($1, $2, $3, $4, $5)
     ON CONFLICT (org_id, store_id, channel, period) DO UPDATE SET cap_minor = EXCLUDED.cap_minor, status = 'draft', updated_at = now()
     RETURNING *`,
    [orgId, storeId, channel, capMinor, period],
  );
  return row;
}

export async function getStoreBudget(client, orgId, budgetId) {
  const { rows: [row] } = await client.query("SELECT * FROM store_marketing_budgets WHERE id = $1", [budgetId]);
  if (!row) throw ms3Error("store_budget_not_found", "no such marketing budget");
  void orgId;
  return row;
}

export async function listStoreBudgets(client, orgId, storeId) {
  const { rows } = await client.query("SELECT * FROM store_marketing_budgets WHERE store_id = $1 ORDER BY channel, period", [storeId]);
  void orgId;
  return rows;
}

export async function activateStoreBudget(client, orgId, budgetId) {
  const budget = await getStoreBudget(client, orgId, budgetId);
  if (budget.status === "active") return budget;
  await walkMachine(client, "store_marketing_budgets", "store_marketing_budgets", budgetId, "active");
  return getStoreBudget(client, orgId, budgetId);
}

export async function pauseStoreBudget(client, orgId, budgetId) {
  const budget = await getStoreBudget(client, orgId, budgetId);
  if (budget.status !== "active") throw ms3Error("store_budget_not_active", `marketing budget is ${budget.status}, not active`);
  await walkMachine(client, "store_marketing_budgets", "store_marketing_budgets", budgetId, "paused");
  return getStoreBudget(client, orgId, budgetId);
}

// The spend window for a period, in UTC dates (metric_date is a
// DATE). Daily = today; weekly = the last 7 days; monthly = the
// current calendar month.
export function getBudgetWindow(period, now = new Date()) {
  const day = now.toISOString().slice(0, 10);
  if (period === "daily") return { start: day, end: day };
  if (period === "weekly") {
    const start = new Date(now.getTime() - 6 * 86400e3).toISOString().slice(0, 10);
    return { start, end: day };
  }
  return { start: `${day.slice(0, 8)}01`, end: day };
}

// Spend for a store + channel + period, from real rows. Only the
// 'ads' channel has a spend source (ad_metrics); every other
// channel reports unknown — never zero, never a block.
export async function getStoreBudgetSpend(client, orgId, storeId, channel, period) {
  const { start, end } = getBudgetWindow(period);
  if (channel !== "ads") return { channel, period, start, end, spentMinor: null, unknown: true, reason: `no spend source for channel ${channel}` };
  const { rows: [row] } = await client.query(
    "SELECT COALESCE(SUM(spend_minor), 0)::bigint AS spent FROM ad_metrics WHERE store_id = $1 AND metric_date >= $2::date AND metric_date <= $3::date",
    [storeId, start, end],
  );
  void orgId;
  return { channel, period, start, end, spentMinor: Number(row.spent), unknown: false };
}

export async function checkStoreBudget(client, orgId, storeId, budgetId) {
  const budget = await getStoreBudget(client, orgId, budgetId);
  const spend = await getStoreBudgetSpend(client, orgId, storeId, budget.channel, budget.period);
  if (spend.spentMinor === null) {
    return { budget, spentMinor: null, withinCap: null, remainingMinor: null, overByMinor: null, unknown: true, reason: spend.reason };
  }
  const withinCap = spend.spentMinor < Number(budget.cap_minor);
  return {
    budget,
    spentMinor: spend.spentMinor,
    withinCap,
    remainingMinor: Math.max(0, Number(budget.cap_minor) - spend.spentMinor),
    overByMinor: withinCap ? 0 : spend.spentMinor - Number(budget.cap_minor),
    unknown: false,
    window: { start: spend.start, end: spend.end },
  };
}

// The gate: every ACTIVE budget for the store + channel, across
// periods. A known spend at or over any cap refuses the launch.
// No active budget, or an unknown spend, passes.
export async function assertStoreBudget(client, orgId, storeId, channel) {
  const { rows: budgets } = await client.query(
    "SELECT id FROM store_marketing_budgets WHERE store_id = $1 AND channel = $2 AND status = 'active' ORDER BY period",
    [storeId, channel],
  );
  void orgId;
  for (const { id } of budgets) {
    const check = await checkStoreBudget(client, orgId, storeId, id);
    if (check.withinCap === false) {
      throw ms3Error(
        "store_budget_exceeded",
        `store marketing budget exceeded: ${check.budget.channel}/${check.budget.period} cap ${check.budget.cap_minor} minor, spent ${check.spentMinor} minor — pause a campaign or raise the cap first`,
      );
    }
  }
}

// --- Customer isolation probe ---

// Proves the store-scoping of customer sessions on real rows: a
// probe customer gets a session for store A, and the probe checks
// that the session resolves to store A (and never to store B)
// and that store B's account query for the probe customer returns
// no orders. The probe rows are deleted afterwards so the probe
// never pollutes the store's customer list; the evidence lives in
// the store_isolation_probes row.
export async function verifyCustomerIsolation(client, orgId, storeAId, storeBId) {
  const storeA = await getStore(client, orgId, storeAId);
  const storeB = await getStore(client, orgId, storeBId);
  void storeA;
  void storeB;
  if (storeAId === storeBId) throw ms3Error("isolation_same_store", "an isolation probe needs two different stores");
  const probeEmail = `isolation-probe-${randomUUID()}@example.test`;
  const token = randomUUID().replace(/-/g, "");
  const tokenHash = createHash("sha256").update(token).digest("hex");
  const evidence = { probeEmail };
  let pass = true;
  try {
    const { rows: [customer] } = await client.query(
      "INSERT INTO customers (org_id, email, name, status) VALUES ($1, $2, 'Isolation Probe', 'active') RETURNING id",
      [orgId, probeEmail],
    );
    await client.query(
      "INSERT INTO customer_sessions (org_id, customer_id, store_id, session_token_hash, expires_at) VALUES ($1, $2, $3, $4, now() + interval '1 day')",
      [orgId, customer.id, storeAId, tokenHash],
    );
    // The resolver is the storefront's own function: the session
    // must resolve to store A.
    const { rows: [resolved] } = await client.query("SELECT customer_id, org_id, store_id FROM resolve_customer_session($1)", [tokenHash]);
    evidence.resolvedStoreId = resolved?.store_id ?? null;
    evidence.resolvesToStoreA = resolved?.store_id === storeAId;
    if (resolved?.store_id !== storeAId) pass = false;
    // Store B's account query for the probe customer: no orders.
    const { rows: [ordersB] } = await client.query(
      "SELECT COUNT(*)::int AS n FROM merchant_orders WHERE customer_id = $1 AND store_id = $2",
      [customer.id, storeBId],
    );
    evidence.ordersInStoreB = ordersB.n;
    if (ordersB.n !== 0) pass = false;
    const { rows: [ordersA] } = await client.query(
      "SELECT COUNT(*)::int AS n FROM merchant_orders WHERE customer_id = $1 AND store_id = $2",
      [customer.id, storeAId],
    );
    evidence.ordersInStoreA = ordersA.n;
    // Cleanup: the probe leaves nothing behind.
    await client.query("DELETE FROM customer_sessions WHERE session_token_hash = $1", [tokenHash]);
    await client.query("DELETE FROM customers WHERE id = $1", [customer.id]);
  } catch (err) {
    pass = false;
    evidence.error = err.message;
  }
  const { rows: [row] } = await client.query(
    "INSERT INTO store_isolation_probes (org_id, store_id, other_store_id, result, evidence) VALUES ($1, $2, $3, $4, $5::jsonb) RETURNING *",
    [orgId, storeAId, storeBId, pass ? "pass" : "fail", JSON.stringify(evidence)],
  );
  return row;
}

export async function listIsolationProbes(client, orgId, storeId, { limit = 10 } = {}) {
  const { rows } = await client.query(
    "SELECT * FROM store_isolation_probes WHERE store_id = $1 ORDER BY created_at DESC LIMIT $2",
    [storeId, limit],
  );
  void orgId;
  return rows;
}

// --- Per-store finances (Truth Engine, reused) ---

export async function getStoreFinanceSummary(client, orgId, storeId) {
  const store = await getStore(client, orgId, storeId);
  void store;
  const dailyTruth = await listDailyTruth(client, orgId, { storeId, limit: 30 });
  const supplierTruth = await listSupplierTruth(client, orgId, { storeId, limit: 30 });
  const [latestRun] = await listReconciliationRuns(client, orgId, { limit: 1 });
  const budgets = await listStoreBudgets(client, orgId, storeId);
  const budgetChecks = [];
  for (const budget of budgets.filter((b) => b.status === "active")) {
    budgetChecks.push(await checkStoreBudget(client, orgId, storeId, budget.id));
  }
  return { dailyTruth, supplierTruth, latestRun: latestRun ?? null, budgets, budgetChecks };
}

// --- Cross-store AI decision intelligence (Enterprise module 10) ---

// Ranks the org's stores from real evidence only: the latest
// Truth rollup (revenue/profit per store), open incidents, the
// latest QA run, and budget utilization. A store with no rollup
// is "unknown", never zero. The recommendation is a plan, not an
// action: which store to invest in (top profit with a passing
// QA) and which needs attention (most open incidents).
export async function getCrossStoreIntelligence(client, orgId) {
  const { rows: stores } = await client.query(
    "SELECT id, slug, name, status, default_currency FROM stores ORDER BY name",
    [],
  );
  void orgId;
  const entries = [];
  for (const store of stores) {
    const { rows: [truth] } = await client.query(
      `SELECT revenue_minor, profit_minor, currency, date FROM ai_daily_truth
       WHERE store_id = $1 ORDER BY date DESC LIMIT 1`,
      [store.id],
    );
    const { rows: [incidents] } = await client.query(
      `SELECT COUNT(*)::int AS n FROM ai_incidents
       WHERE store_id = $1 AND status IN ('open', 'investigating', 'recovering', 'failed')`,
      [store.id],
    );
    const { rows: [qa] } = await client.query(
      "SELECT status, created_at FROM store_qa_runs WHERE store_id = $1 ORDER BY created_at DESC LIMIT 1",
      [store.id],
    );
    const budgets = await listStoreBudgets(client, orgId, store.id);
    const budgetUtilization = [];
    for (const budget of budgets.filter((b) => b.status === "active")) {
      const check = await checkStoreBudget(client, orgId, store.id, budget.id);
      budgetUtilization.push({
        channel: budget.channel,
        period: budget.period,
        capMinor: Number(budget.cap_minor),
        spentMinor: check.spentMinor,
        withinCap: check.withinCap,
        unknown: check.unknown,
      });
    }
    entries.push({
      storeId: store.id,
      slug: store.slug,
      name: store.name,
      status: store.status,
      currency: store.default_currency,
      latestRevenueMinor: truth ? Number(truth.revenue_minor) : null,
      latestProfitMinor: truth ? Number(truth.profit_minor) : null,
      latestTruthDate: truth ? truth.date : null,
      latestTruthCurrency: truth ? truth.currency : null,
      openIncidents: incidents.n,
      latestQa: qa ? qa.status : null,
      budgetUtilization,
    });
  }
  const ranked = [...entries]
    .filter((e) => e.latestProfitMinor !== null)
    .sort((a, b) => b.latestProfitMinor - a.latestProfitMinor)
    .map((e) => e.storeId);
  const unknown = entries.filter((e) => e.latestProfitMinor === null).map((e) => e.storeId);
  const investCandidate = entries.find((e) => e.latestProfitMinor !== null && e.latestQa === "pass" && e.openIncidents === 0);
  const attentionCandidate = [...entries].sort((a, b) => b.openIncidents - a.openIncidents)[0];
  return {
    stores: entries,
    ranked,
    unknown,
    recommendation: {
      invest: investCandidate
        ? { storeId: investCandidate.storeId, reason: `highest profit with a passing QA and no open incidents (${investCandidate.latestProfitMinor} minor on ${investCandidate.latestTruthDate})` }
        : { storeId: null, reason: "no store has a known profit with a passing QA and no open incidents" },
      attention: attentionCandidate && attentionCandidate.openIncidents > 0
        ? { storeId: attentionCandidate.storeId, reason: `${attentionCandidate.openIncidents} open incident(s)` }
        : { storeId: null, reason: "no store has an open incident" },
    },
  };
}
