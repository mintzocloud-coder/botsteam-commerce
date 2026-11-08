// @botsteam-commerce/commerce-core — Phase 4 v2, system 2:
// Opportunity Radar.
//
// The Radar scans what the business already knows — the product
// report, the campaign report, the competitor prices — and turns
// it into scored opportunities. Every rule is deterministic and
// every score carries its inputs, so the owner can audit why a
// number is what it is. A rule fires only on real rows; a variant
// with no sales is not "low demand", it is a variant with no
// sales, and the opportunity says so. The Radar never creates a
// duplicate: while an open opportunity with the same source
// exists, the rule stays quiet.
//
// Rules:
//   R1 promote — a variant with a known positive contribution and
//     no ad campaign: the margin is real, the promotion is not.
//   R2 price — a competitor's stored price for the same product is
//     more than 10% below ours: the gap is the opportunity.
//   R3 waste — a campaign spent money and its ROAS is below 1:
//     every unit of spend returned less than a unit of revenue.
//   R4 stale — a variant with a primary offer and zero orders in
//     the window: the listing is live and nobody bought it.
//
// Scores are 0-100, computed from the rule's inputs (the formula
// is in the scores object under `inputs`, next to the result).

import { getProductReport, getCampaignReport } from "./reports.mjs";
import { createOpportunity } from "./ai-manager.mjs";
import { recordOpportunityPrediction } from "./ai-evaluation.mjs";

const OPEN_STATUSES = ["new", "researching", "approved", "planned", "executing"];

async function openOpportunityExists(client, orgId, source) {
  const { rows: [row] } = await client.query(
    `SELECT id FROM ai_opportunities WHERE org_id = $1 AND source = $2 AND status = ANY($3::text[]) LIMIT 1`,
    [orgId, source, OPEN_STATUSES],
  );
  return row ?? null;
}

// Wave 0065 (BI Wave 2): a newly created opportunity records its
// prediction here, in the one production path that creates Radar
// opportunities — scanOpportunities via maybeCreate (called by the
// admin scan route and the launch flow's optimize step). Only a
// rule with an honest forecast in minor units records one: the
// caller passes forecastMinor, or omits it and nothing is
// recorded — a rule with no honest forecast (R2, a price gap with
// unknown future units) records no prediction rather than an
// invented one. The prediction is graded later through the admin
// record-actual flow / AI dashboard, like every other opportunity
// forecast. A re-scan that finds the open opportunity records
// nothing twice.
async function maybeCreate(client, orgId, { source, title, scores, rule = null, forecastMinor = null, horizonDays = 30 }) {
  const existing = await openOpportunityExists(client, orgId, source);
  if (existing) return { created: false, opportunityId: existing.id, predictionId: null };
  const opportunity = await createOpportunity(client, orgId, { source, title, scores });
  let predictionId = null;
  if (rule !== null && Number.isInteger(forecastMinor)) {
    const prediction = await recordOpportunityPrediction(client, orgId, opportunity, rule, { forecastMinor, horizonDays });
    predictionId = prediction?.id ?? null;
  }
  return { created: true, opportunityId: opportunity.id, predictionId };
}

export async function scanOpportunities(client, orgId, { from, to, currency = "USD" } = {}) {
  const created = [];
  const skipped = [];
  // Wave 0065: the forecast horizon for R1/R3/R4 predictions is
  // the scanned window's own length — each forecast repeats the
  // window's measured value over an equal-length window.
  const windowDays = Math.max(1, Math.round((new Date(to) - new Date(from)) / 86400000));
  const productReport = await getProductReport(client, orgId, { from, to, currency });
  // Campaign metrics are DATE-dated: a ±1h window would exclude
  // today's row entirely (metric_date < to::date fails when to is
  // today). The campaign rule therefore scans whole days — the
  // day before `from` through the day after `to` — and says so.
  const dayFloor = new Date(new Date(from).toISOString().slice(0, 10) + "T00:00:00.000Z");
  dayFloor.setUTCDate(dayFloor.getUTCDate() - 1);
  const dayCeil = new Date(new Date(to).toISOString().slice(0, 10) + "T00:00:00.000Z");
  dayCeil.setUTCDate(dayCeil.getUTCDate() + 2);
  const campaignReport = await getCampaignReport(client, orgId, { from: dayFloor.toISOString(), to: dayCeil.toISOString() });
  const campaignNames = new Set(campaignReport.campaigns.map((c) => c.name));

  // R1 — promote a profitable variant that has no campaign.
  // Campaigns are not linked to products in the schema, so the
  // link is a name heuristic: a campaign whose name mentions the
  // product counts as promoting it. A weak link is stated, not
  // hidden — the opportunity's scores carry the inputs either way.
  for (const variant of productReport.variants) {
    if (variant.contributionMinor === null || variant.contributionMinor <= 0) continue;
    if ([...campaignNames].some((name) => name.toLowerCase().includes(variant.productName.toLowerCase().slice(0, 12)))) continue;
    const source = `radar:r1:${variant.variantId}`;
    const result = await maybeCreate(client, orgId, {
      source,
      title: `Promote ${variant.productName} (${variant.sku}) — contribution ${currency} ${(variant.contributionMinor / 100).toFixed(2)} on ${variant.units} unit(s)`,
      scores: {
        demand: Math.min(90, 40 + variant.units * 10),
        profitability: Math.min(95, 50 + Math.round((variant.contributionMinor / Math.max(1, variant.revenueMinor)) * 50)),
        reliability: variant.supplierName ? 70 : 40,
        saturation: 50,
        risk: 30,
        // Wave 0065: the forecast is the scanned window's total
        // contribution, repeated over an equal-length window if the
        // variant is promoted — the same trailing-window standard
        // as the profit-leak forecasts.
        expected_value_minor: variant.contributionMinor,
        inputs: { units: variant.units, revenueMinor: variant.revenueMinor, contributionMinor: variant.contributionMinor, supplier: variant.supplierName ?? null },
      },
      rule: "R1",
      forecastMinor: variant.contributionMinor,
      horizonDays: windowDays,
    });
    (result.created ? created : skipped).push({ rule: "R1", source, ...result });
  }

  // R2 — a competitor's stored price is >10% below ours.
  // One row per product + competitor: a product with several
  // variants has one price gap, not one per variant.
  const { rows: priceGaps } = await client.query(
    `SELECT DISTINCT ON (p.id, comp.id) p.id AS product_id, p.name AS product_name,
            MIN(v.sku) AS sku, MIN(v.price_minor) AS our_price_minor,
            cp.price_minor AS competitor_price_minor, comp.name AS competitor_name
     FROM competitor_prices cp
     JOIN competitors comp ON comp.id = cp.competitor_id
     JOIN products p ON p.id = cp.product_id
     JOIN product_variants v ON v.product_id = p.id AND v.status = 'active'
     WHERE cp.currency = v.currency AND cp.price_minor * 10 < v.price_minor * 9
     GROUP BY p.id, comp.id, cp.price_minor, comp.name`,
    [],
  );
  for (const gap of priceGaps) {
    const source = `radar:r2:${gap.product_id}:${gap.competitor_name}`;
    const gapBps = Math.round((1 - gap.competitor_price_minor / gap.our_price_minor) * 10000);
    // Wave 0065: R2 records NO prediction — a price gap in minor
    // per unit times unknown future units is not a forecast, and
    // the engine records no invented one. The opportunity still
    // carries the gap; its scores carry no expected_value_minor.
    const result = await maybeCreate(client, orgId, {
      source,
      title: `${gap.competitor_name} sells ${gap.product_name} ${Math.round(gapBps / 100)}% below our price`,
      scores: {
        demand: 60, profitability: 40, reliability: 60, saturation: 70, risk: 50,
        inputs: { ourPriceMinor: gap.our_price_minor, competitorPriceMinor: gap.competitor_price_minor, competitor: gap.competitor_name, gapBps },
      },
    });
    (result.created ? created : skipped).push({ rule: "R2", source, ...result });
  }

  // R3 — a campaign whose ROAS is below 1.
  for (const campaign of campaignReport.campaigns) {
    if (campaign.spendMinor <= 0 || campaign.roas === null || campaign.roas >= 1) continue;
    const source = `radar:r3:${campaign.campaignId}`;
    // Wave 0065: the forecast is the avoidable loss in the scanned
    // window (spend minus revenue) if the campaign keeps running
    // as-is, repeated over an equal-length window.
    const avoidableLossMinor = campaign.spendMinor - campaign.revenueMinor;
    const result = await maybeCreate(client, orgId, {
      source,
      title: `Review ${campaign.name} — spent ${currency} ${(campaign.spendMinor / 100).toFixed(2)}, returned ${currency} ${(campaign.revenueMinor / 100).toFixed(2)} (ROAS ${campaign.roas.toFixed(2)})`,
      scores: {
        demand: 40, profitability: 20, reliability: 60, saturation: 50, risk: 70,
        expected_value_minor: avoidableLossMinor,
        inputs: { spendMinor: campaign.spendMinor, revenueMinor: campaign.revenueMinor, roas: campaign.roas },
      },
      rule: "R3",
      forecastMinor: avoidableLossMinor,
      horizonDays: windowDays,
    });
    (result.created ? created : skipped).push({ rule: "R3", source, ...result });
  }

  // R4 — a variant with a primary offer and zero paid orders in the
  // window. The product report only lists variants that sold, so
  // this rule needs its own query: an active variant with a primary
  // offer and no paid order line in the window.
  const { rows: stale } = await client.query(
    `SELECT v.id AS variant_id, p.name AS product_name, v.sku, s.name AS supplier_name
       FROM product_variants v
       JOIN products p ON p.id = v.product_id
       JOIN stores st ON st.id = p.store_id
       JOIN supplier_offers so ON so.variant_id = v.id AND so.is_primary = true
       LEFT JOIN supplier_products sp ON sp.id = so.supplier_product_id
       LEFT JOIN suppliers s ON s.id = sp.supplier_id
      WHERE st.org_id = $1 AND v.status = 'active'
        AND NOT EXISTS (
          SELECT 1 FROM merchant_order_lines mol
          JOIN merchant_orders mo ON mo.id = mol.order_id
          WHERE mol.variant_id = v.id AND mo.status = ANY($2)
            AND mo.created_at >= $3 AND mo.created_at < $4
        )`,
    [orgId, ["paid", "processing", "fulfilled", "delivered"], from, to],
  );
  for (const variant of stale) {
    const source = `radar:r4:${variant.variant_id}`;
    const result = await maybeCreate(client, orgId, {
      source,
      title: `Review ${variant.product_name} (${variant.sku}) — live with a supplier offer and zero paid orders in this window`,
      scores: {
        demand: 20, profitability: 30, reliability: variant.supplier_name ? 70 : 40, saturation: 60, risk: 40,
        // Wave 0065: the forecast is zero — zero contribution over
        // an equal-length window if nothing changes. A zero forecast
        // is still a falsifiable prediction, graded when the
        // variant's next-window contribution is known.
        expected_value_minor: 0,
        inputs: { orders: 0, supplier: variant.supplier_name ?? null },
      },
      rule: "R4",
      forecastMinor: 0,
      horizonDays: windowDays,
    });
    (result.created ? created : skipped).push({ rule: "R4", source, ...result });
  }

  return { created, skipped, rulesRun: ["R1", "R2", "R3", "R4"] };
}
