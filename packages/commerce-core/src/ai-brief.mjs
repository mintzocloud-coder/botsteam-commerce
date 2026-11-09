// @botsteam-commerce/commerce-core — Phase 4 v2.1:
// Proactive Reporting — the morning brief.
//
// A deterministic digest of the business, for the start of the
// day: yesterday's orders, revenue and refunds; the open alerts;
// the pending approvals; the top open opportunities; the risk
// level; the AI cost. Every number is read from the same reports
// the admin pages show — the brief adds no prose, invents no
// figure, and says plainly where a number is unknown. The brief
// is computed on demand (GET /admin/ai/reports); the scheduled
// delivery is a later step, not a number invented here.

import { getExecutiveDashboard } from "./analytics.mjs";
import { getFinanceReport } from "./reports.mjs";
import { getAiDashboard } from "./ai-dashboard.mjs";
import { assessRisk } from "./ai-risk.mjs";
import { listOpportunities, listPendingApprovals, listOpenAlerts } from "./ai-manager.mjs";
import { completeChat, listProviders } from "./llm.mjs";

// `asOf` is the day the brief is read for (default: today) —
// "yesterday" is the UTC day before it. The parameter exists so a
// brief for a past date can be recomputed; it is not a test hook.
export async function getMorningBrief(client, orgId, { currency = "USD", asOf = new Date() } = {}) {
  const now = new Date(asOf);
  const todayStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
  const yesterdayStart = new Date(todayStart);
  yesterdayStart.setUTCDate(yesterdayStart.getUTCDate() - 1);
  const from = yesterdayStart.toISOString();
  const to = todayStart.toISOString();
  const dashboard = await getExecutiveDashboard(client, orgId, { from, to, currency });
  const finance = await getFinanceReport(client, orgId, { from, to, currency });
  const ai = await getAiDashboard(client, orgId, { from, to });
  const risk = await assessRisk(client, orgId, { from, to, currency });
  const opportunities = await listOpportunities(client, orgId);
  const pending = await listPendingApprovals(client, orgId);
  const alerts = await listOpenAlerts(client, orgId);
  // Wave 0069: OPTIONAL AI-drafted narrative over the brief NUMBERS
  // ONLY (aggregated counts, no titles, no PII). The deterministic
  // numbers above stay authoritative; the narrative is labelled
  // AI-drafted (or test-labelled) and may be null when no LLM is
  // available. Shape: { narrative: text|null, llmUsed, fallbackReason }.
  let narrative = { narrative: null, llmUsed: false, fallbackReason: "llm_endpoint_not_configured" };
  try {
    const providers = await listProviders(client, orgId);
    if (providers.some((p) => p.enabled)) {
      const result = await completeChat(client, orgId, {
        task: "draft_brief_narrative",
        tier: "summarize",
        messages: [
          { role: "system", content: "Draft one short morning-brief narrative from the aggregated numbers only. Never invent figures. Label test output as test." },
          {
            role: "user",
            content: `Yesterday: orders ${dashboard.ordersPaid}, revenueMinor ${dashboard.revenueMinor}, refunds ${finance.refundCount}, refundedMinor ${finance.refundedMinor}, chargebacks ${finance.chargebackCount}. Risk level ${risk.level}. Open opportunities ${opportunities.filter((o) => ["new", "researching"].includes(o.status)).length}, pending approvals ${pending.length}, open alerts ${alerts.length}. Draft one short narrative.`,
          },
        ],
      });
      narrative = { narrative: result.text ?? null, llmUsed: result.llmUsed, fallbackReason: result.fallbackReason ?? null };
    }
  } catch (error) {
    // A PII refusal (impossible with numbers only) or any other
    // chat failure leaves the deterministic brief intact.
    narrative = { narrative: null, llmUsed: false, fallbackReason: error?.code ?? "llm_request_failed" };
  }
  return {
    date: from.slice(0, 10),
    currency,
    yesterday: {
      orders: dashboard.ordersPaid,
      revenueMinor: dashboard.revenueMinor,
      refunds: finance.refundCount,
      refundedMinor: finance.refundedMinor,
      chargebacks: finance.chargebackCount,
    },
    risk: { overall: risk.overall, level: risk.level, worstArea: risk.areas.reduce((worst, a) => (a.score > worst.score ? a : worst)).area },
    aiCostKnownMinor: ai.cost.knownCostMinor,
    aiCostUnknownJobs: ai.cost.unknownCostJobs,
    openOpportunities: opportunities.filter((o) => ["new", "researching"].includes(o.status)).length,
    pendingApprovals: pending.length,
    openAlerts: alerts.length,
    topOpportunities: opportunities.filter((o) => ["new", "researching"].includes(o.status)).slice(0, 5).map((o) => ({ id: o.id, title: o.title, source: o.source })),
    narrative,
    note: "Every number is from yesterday's records. Where a number is unknown it is stated as unknown in the reports this brief reads.",
  };
}
