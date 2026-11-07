// @botsteam-commerce/commerce-core — Phase 4 v2.1:
// True Profit Calculator (completion).
//
// computeOrderMargin (P5) gives the per-order margin. True Profit
// is the business-level answer: what the business actually kept
// in a window, after everything that took a cut. Every component
// is named, and every unknown is stated — a number the records
// cannot support is never filled in.
//
//   true profit = realized margin (complete orders only)
//               - ad spend (from the campaign report)
//               - AI operating cost (known cost only; jobs without
//                 a recorded cost are counted, never priced at zero)
//               - chargeback fees
//   The partial-margin orders are counted separately, not folded
//   into the total — folding them in would pretend a guess is a
//   figure.
//
// Break-even ad cost per variant: the contribution per unit is
// the most the business can spend to acquire one unit and still
// break even. It comes from the product report (revenue - primary
// offer cost, per unit). A variant with no primary offer has no
// break-even — the answer is unknown, with the reason.

import { getFinanceReport, getProductReport, getCampaignReport } from "./reports.mjs";
import { getAiDashboard } from "./ai-dashboard.mjs";

export async function getTrueProfit(client, orgId, { from, to, currency = "USD" } = {}) {
  const finance = await getFinanceReport(client, orgId, { from, to, currency });
  const campaigns = await getCampaignReport(client, orgId, { from, to });
  const ai = await getAiDashboard(client, orgId, { from, to });
  const adSpendMinor = campaigns.campaigns.reduce((sum, c) => sum + c.spendMinor, 0);
  const components = {
    realizedMarginMinor: finance.realizedMarginMinor,
    completeMargins: finance.completeMargins,
    partialMargins: finance.partialMargins,
    partialOrderIds: finance.partialOrderIds,
    adSpendMinor,
    aiCostKnownMinor: ai.cost.knownCostMinor,
    aiCostUnknownJobs: ai.cost.unknownCostJobs,
    chargebackFeesMinor: finance.chargebackFeesMinor,
  };
  const trueProfitMinor = components.realizedMarginMinor - adSpendMinor - components.aiCostKnownMinor - components.chargebackFeesMinor;
  return {
    from, to, currency,
    ...components,
    trueProfitMinor,
    note: "Realized margin covers complete orders only; partial orders are counted, not folded in. AI cost covers only jobs with a recorded cost — the unknown-cost jobs are counted above, never priced at zero.",
  };
}

export async function getBreakEvenAdCost(client, orgId, { from, to, currency = "USD" } = {}) {
  const report = await getProductReport(client, orgId, { from, to, currency });
  return {
    from, to, currency,
    variants: report.variants.map((v) => {
      if (v.contributionMinor === null || v.units === 0) {
        return {
          variantId: v.variantId, productName: v.productName, sku: v.sku,
          breakEvenPerUnitMinor: null,
          reason: v.contributionMinor === null
            ? v.contributionUnknownReason
            : "no units sold in this window — no contribution per unit to measure",
        };
      }
      return {
        variantId: v.variantId, productName: v.productName, sku: v.sku,
        breakEvenPerUnitMinor: Math.floor(v.contributionMinor / v.units),
        units: v.units, contributionMinor: v.contributionMinor,
      };
    }),
  };
}
