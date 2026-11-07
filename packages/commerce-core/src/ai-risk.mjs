// @botsteam-commerce/commerce-core — Phase 4 v2, system 9:
// Risk & Fraud.
//
// A deterministic risk assessment over the same records the
// finance and quality reports read — no model, no guess. Five
// areas, each scored 0-100 from its own inputs, and the overall
// score is the worst area (a business is as risky as its riskiest
// part, and the report says which part that is). A high area
// (>= 70) opens one ai_alert per area, deduped while it stays
// open — the same dedupe the data-quality monitors use.
//
// Thresholds (documented, so the owner can argue with them):
//   refunds — refund rate (refunded orders / captured orders):
//     < 5% -> 10, < 10% -> 40, < 20% -> 70, else 90.
//   chargebacks — open or lost in the window: 0 -> 10, 1 -> 50,
//     2+ -> 85.
//   settlements — open variances: 0 -> 10, 1 -> 60, 2+ -> 90.
//   orphaned events — order_paid facts with no paid order:
//     0 -> 10, any -> 90 (money recorded with no order behind it).
//   late facts — facts arriving >24h late: 0 -> 10, 1-5 -> 40,
//     6+ -> 70.

import { getFinanceReport, getDataQuality } from "./reports.mjs";

const RISK_AREAS = ["refunds", "chargebacks", "settlements", "orphaned_events", "late_facts"];

function scoreRefunds(finance) {
  const captured = finance.providers.reduce((sum, p) => sum + p.capturedCount, 0);
  const refunded = finance.refundCount;
  if (captured === 0) return { score: 10, detail: "no captured orders in this window — nothing to measure", inputs: { captured, refunded } };
  const rate = refunded / captured;
  const score = rate < 0.05 ? 10 : rate < 0.10 ? 40 : rate < 0.20 ? 70 : 90;
  return { score, detail: `${refunded} refunded of ${captured} captured (${(rate * 100).toFixed(1)}%)`, inputs: { captured, refunded, rate } };
}

function scoreChargebacks(finance) {
  const count = finance.chargebackCount;
  const score = count === 0 ? 10 : count === 1 ? 50 : 85;
  return { score, detail: `${count} chargeback(s) in this window`, inputs: { count, amountMinor: finance.chargebackAmountMinor, feesMinor: finance.chargebackFeesMinor } };
}

function scoreSettlements(quality) {
  const check = quality.checks.find((c) => c.check === "open_settlement_variances");
  const count = check?.count ?? 0;
  const score = count === 0 ? 10 : count === 1 ? 60 : 90;
  return { score, detail: `${count} open settlement variance(s)`, inputs: { count } };
}

function scoreOrphaned(quality) {
  const check = quality.checks.find((c) => c.check === "orphaned_paid_events");
  const count = check?.count ?? 0;
  const score = count === 0 ? 10 : 90;
  return { score, detail: count === 0 ? "every recorded payment has an order behind it" : `${count} payment event(s) with no paid order behind them`, inputs: { count } };
}

function scoreLate(quality) {
  const check = quality.checks.find((c) => c.check === "late_events_24h");
  const count = check?.count ?? 0;
  const score = count === 0 ? 10 : count <= 5 ? 40 : 70;
  return { score, detail: `${count} fact(s) arrived more than 24 hours late`, inputs: { count } };
}

export async function assessRisk(client, orgId, { from, to, currency = "USD" } = {}) {
  const finance = await getFinanceReport(client, orgId, { from, to, currency });
  const quality = await getDataQuality(client, orgId);
  const areas = {
    refunds: scoreRefunds(finance),
    chargebacks: scoreChargebacks(finance),
    settlements: scoreSettlements(quality),
    orphaned_events: scoreOrphaned(quality),
    late_facts: scoreLate(quality),
  };
  const overall = Math.max(...RISK_AREAS.map((a) => areas[a].score));
  const level = overall < 40 ? "low" : overall < 70 ? "medium" : "high";
  return {
    window: { from, to, currency },
    overall, level,
    areas: RISK_AREAS.map((area) => ({ area, ...areas[area] })),
    note: "Each area is scored from real records only; the overall score is the worst area, and the report names which one it is.",
  };
}

export async function fireRiskAlerts(client, orgId, assessment) {
  const opened = [];
  for (const area of assessment.areas) {
    if (area.score < 70) continue;
    const trigger = `risk:${area.area}`;
    const { rows: [existing] } = await client.query(
      "SELECT id FROM ai_alerts WHERE org_id = $1 AND trigger = $2 AND status = 'open' LIMIT 1",
      [orgId, trigger],
    );
    if (existing) continue;
    const { rows: [alert] } = await client.query(
      `INSERT INTO ai_alerts (org_id, trigger, severity, message)
       VALUES ($1, $2, 'high', $3) RETURNING id, trigger, severity, message`,
      [orgId, trigger, `Risk is high in ${area.area}: ${area.detail}.`],
    );
    opened.push(alert);
  }
  return { opened };
}
