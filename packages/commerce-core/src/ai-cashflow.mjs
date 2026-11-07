// @botsteam-commerce/commerce-core — Phase 4 v2.2:
// Cash Flow Manager (depth).
//
// Cash in a window, from the records that actually move money:
//   expected — the settlement batches' payout (what the PSP said
//     it would pay);
//   received — the matched settlements' payout (what arrived);
//   cash — captured − refunded − chargebacks (amount + fees) − ad
//     spend − known AI cost. Every component is named; the
//     unknown-cost AI jobs are counted, never priced at zero.
//   daily burn — (ad spend + AI cost + chargeback fees) / window
//     days. The burn is what the business spends to keep running,
//     not what it took in.
//   runway — cash / daily burn, in whole days, or null when there
//     is no burn in the window (a runway from zero burn would be
//     a lie) or when the cash is negative.
// The snapshot is recorded (ai_cashflow_snapshots) so the runway
// can be compared over time instead of recomputed from memory.

import { getFinanceReport, getCampaignReport } from "./reports.mjs";
import { getAiDashboard } from "./ai-dashboard.mjs";

export async function getCashFlow(client, orgId, { from, to, currency = "USD" } = {}) {
  const finance = await getFinanceReport(client, orgId, { from, to, currency });
  const campaigns = await getCampaignReport(client, orgId, { from, to });
  const ai = await getAiDashboard(client, orgId, { from, to });
  const capturedMinor = finance.providers.reduce((sum, p) => sum + p.capturedMinor, 0);
  const adSpendMinor = campaigns.campaigns.reduce((sum, c) => sum + c.spendMinor, 0);
  const expectedMinor = finance.settlements.reduce((sum, s) => sum + s.expectedPayoutMinor, 0);
  const receivedMinor = finance.settlements
    .filter((s) => s.status === "matched")
    .reduce((sum, s) => sum + s.expectedPayoutMinor, 0);
  const cashMinor = capturedMinor - finance.refundedMinor - (finance.chargebackAmountMinor + finance.chargebackFeesMinor) - adSpendMinor - ai.cost.knownCostMinor;
  const windowDays = Math.max(1, Math.ceil((new Date(to) - new Date(from)) / 86400e3));
  const dailyBurnMinor = Math.round((adSpendMinor + ai.cost.knownCostMinor + finance.chargebackFeesMinor) / windowDays);
  const runwayDays = dailyBurnMinor <= 0 || cashMinor <= 0 ? null : Math.floor(cashMinor / dailyBurnMinor);
  const { rows: [snapshot] } = await client.query(
    `INSERT INTO ai_cashflow_snapshots (org_id, period_start, period_end, currency, expected_minor, received_minor, cash_minor, daily_burn_minor, runway_days)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
     RETURNING id, period_start, period_end, currency, expected_minor, received_minor, cash_minor, daily_burn_minor, runway_days, created_at`,
    [orgId, from, to, currency, expectedMinor, receivedMinor, cashMinor, dailyBurnMinor, runwayDays],
  );
  return {
    from, to, currency,
    expectedMinor, receivedMinor,
    receivedShortfallMinor: expectedMinor - receivedMinor,
    capturedMinor, refundedMinor: finance.refundedMinor,
    chargebacksMinor: finance.chargebackAmountMinor + finance.chargebackFeesMinor,
    adSpendMinor, aiCostKnownMinor: ai.cost.knownCostMinor, aiCostUnknownJobs: ai.cost.unknownCostJobs,
    cashMinor, windowDays, dailyBurnMinor, runwayDays, snapshotId: snapshot.id,
    note: runwayDays === null
      ? "No runway is stated: either nothing burned in this window, or the cash is not positive — a runway from zero burn would be a lie."
      : "Runway is cash divided by daily burn (ad spend + AI cost + chargeback fees), in whole days.",
  };
}

export async function listCashFlowSnapshots(client, orgId, { limit = 20 } = {}) {
  const { rows } = await client.query(
    "SELECT id, period_start, period_end, currency, expected_minor, received_minor, cash_minor, daily_burn_minor, runway_days, created_at FROM ai_cashflow_snapshots ORDER BY created_at DESC LIMIT $1",
    [limit],
  );
  return rows;
}
