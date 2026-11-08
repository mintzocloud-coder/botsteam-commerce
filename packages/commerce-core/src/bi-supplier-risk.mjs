// @botsteam-commerce/commerce-core — Wave 0061 BI Wave 1:
// Supplier Risk Intelligence (Blueprint §51 / §44 / §47).
//
// Extends P2 Supplier Quality (computeSupplierQuality in p2.mjs):
// one combined risk score per supplier per store per day, 0-100,
// higher = riskier, with every contributing factor named in the
// `factors` JSONB of bi_supplier_risk_scores — never a single
// opaque number.
//
// FACTOR WEIGHTS (sum 100) and how each factor contributes:
//
//   on_time      30 pts — P2 on_time_bps. Severity 0 at the P2 watch
//                        level (9500 bps) and 1 at 5000 bps:
//                        severity = clamp((9500 - bps) / 4500).
//   defect       20 pts — P2 defect_bps. Severity 0 at the P2 watch
//                        level (200 bps) and 1 at 2000 bps:
//                        severity = clamp((bps - 200) / 1800).
//   refund       15 pts — P2 refund_bps. Severity 0 at the P2 watch
//                        level (500 bps) and 1 at 5000 bps:
//                        severity = clamp((bps - 500) / 4500).
//   concentration 25 pts — share of the store's paid order value
//                        going through this supplier. Severity 0 at
//                        2500 bps and 1 at 10000 bps:
//                        severity = clamp((bps - 2500) / 7500).
//                        A share over 5000 bps (> 50%) is flagged
//                        as single-supplier dependence.
//   cost_drift   10 pts — cost increase only (a fall is not a risk).
//                        Severity 0 at no increase and 1 at a
//                        doubling (10000 bps): severity =
//                        clamp(drift_bps / 10000).
//
//   risk_score = round(sum of the five point contributions), 0-100.
//   A factor with no data contributes 0 points and stays null in
//   `factors` — unknown is never zero, never guessed.
//
// CONCENTRATION — join path, verified against the schema and P2:
//   paid order value is attributed to a supplier through
//   supplier_purchases (order_id -> supplier_id), the same link P2
//   uses for defect/refund attribution. The share is the supplier's
//   attributed paid order value over the store's total paid order
//   value in the 90-day window. An order fulfilled by two suppliers
//   counts toward both, so shares can sum past 10000 bps; the flag
//   only fires on the supplier's own share. Active-variant share
//   uses the primary-offer path: product_variants -> products
//   (store_id) with a primary supplier_offer whose supplier_product
//   belongs to the supplier.
//
// COST DRIFT — source check, verified against the schema:
//   supplier_offers holds only the CURRENT cost_minor (updated_at
//   records when it changed, never what it was) — there is no offer
//   history table anywhere, and merchant_order_lines / price_quotes
//   record the SELLING price, not cost. The only cost history is
//   supplier_purchases.cost_minor over time (the cost actually paid
//   per purchase). Drift is therefore latest purchase cost minus
//   earliest purchase cost for this supplier in this store, in
//   integer minor units plus bps against the earliest cost. With
//   fewer than two purchases there is no drift to measure:
//   0 purchases -> cost_drift "no_history", 1 purchase ->
//   "insufficient_history", both with cost_drift_bps null.
//
// EARLY WARNINGS — ai_alerts, copying fireRiskAlerts (ai-risk.mjs)
//   exactly: one open alert per trigger, deduped while it stays
//   open, severity 'high'. Triggers:
//     supplier_risk:high:<supplierId>          score >= 70
//     supplier_risk:concentration:<supplierId> share > 5000 bps
//
// READ-ONLY ENGINE: it aggregates and records (bi_supplier_risk_scores
// rows + ai_alerts rows). It never changes suppliers, offers, or
// orders, and it never suspends a supplier itself. Calling
// computeSupplierQuality reuses P2's own quality gate as-is — a
// below-threshold supplier is suspended by P2 (p2_supplier_quality
// status + create_order capability), owner-reviewed, unchanged by
// this engine; the suppliers.status column itself is never touched.
//
// Money is always integer minor units. Module functions never
// BEGIN/COMMIT — the caller owns the transaction. Errors are Error
// objects with a .code property.

import {
  computeSupplierQuality,
  P2_QUALITY_WINDOW_DAYS,
  P2_QUALITY_WATCH_ON_TIME_BPS,
  P2_QUALITY_WATCH_DEFECT_BPS,
  P2_QUALITY_WATCH_REFUND_BPS,
} from "./p2.mjs";

export const BI_RISK_WINDOW_DAYS = P2_QUALITY_WINDOW_DAYS;
export const BI_RISK_ALERT_SCORE = 70;
export const BI_RISK_CONCENTRATION_MAX_BPS = 5000;
export const BI_RISK_WEIGHTS = {
  on_time: 30,
  defect: 20,
  refund: 15,
  concentration: 25,
  cost_drift: 10,
};

// Severity anchors: 0 (healthy) at the P2 watch level, 1 (full
// contribution) at the stated level. See the header comment.
const ON_TIME_FULL_BPS = 5000;
const DEFECT_FULL_BPS = 2000;
const REFUND_FULL_BPS = 5000;
const CONCENTRATION_ZERO_BPS = 2500;
const COST_DRIFT_FULL_BPS = 10000;

const PAID_ORDER_STATUSES = ["paid", "processing", "fulfilled", "delivered", "refunded", "partially_refunded"];

function riskError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

function clamp01(v) {
  return Math.max(0, Math.min(1, v));
}

function severityBetween(bps, zeroBps, fullBps) {
  if (bps === null || bps === undefined) return null;
  if (fullBps > zeroBps) return clamp01((bps - zeroBps) / (fullBps - zeroBps));
  return clamp01((zeroBps - bps) / (zeroBps - fullBps));
}

function points(weight, severity) {
  if (severity === null) return 0;
  return Math.round(weight * severity);
}

function parseScoreDate(date) {
  if (date === undefined || date === null) {
    return new Date().toISOString().slice(0, 10);
  }
  const text = date instanceof Date ? date.toISOString().slice(0, 10) : String(date);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(text)) {
    throw riskError("bi_risk_bad_date", "date must be YYYY-MM-DD");
  }
  const parsed = new Date(`${text}T00:00:00.000Z`);
  if (Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== text) {
    throw riskError("bi_risk_bad_date", "date must be a valid calendar date");
  }
  return text;
}

async function assertOrgStore(client, orgId, storeId) {
  if (!orgId || typeof orgId !== "string") throw riskError("bi_risk_bad_org", "orgId is required");
  if (!storeId || typeof storeId !== "string") throw riskError("bi_risk_bad_store", "storeId is required");
  const { rows: [row] } = await client.query(
    "SELECT id FROM stores WHERE id = $1 AND org_id = $2",
    [storeId, orgId],
  );
  if (!row) throw riskError("bi_risk_store_not_found", "no such store in this org");
  return row;
}

async function loadConcentration(client, orgId, storeId, supplierId, since, nowEnd) {
  // Paid order value, attributed via supplier_purchases (P2's link).
  const { rows: [storeValue] } = await client.query(
    `SELECT COALESCE(SUM(total_minor), 0)::int AS paid
     FROM merchant_orders
     WHERE store_id = $1 AND status = ANY($2::text[])
       AND created_at >= $3 AND created_at <= $4`,
    [storeId, PAID_ORDER_STATUSES, since.toISOString(), nowEnd.toISOString()],
  );
  const { rows: [supplierValue] } = await client.query(
    `SELECT COALESCE(SUM(mo.total_minor), 0)::int AS paid
     FROM merchant_orders mo
     WHERE mo.store_id = $1 AND mo.status = ANY($2::text[])
       AND mo.created_at >= $3 AND mo.created_at <= $4
       AND EXISTS (SELECT 1 FROM supplier_purchases sp
                   WHERE sp.order_id = mo.id AND sp.supplier_id = $5)`,
    [storeId, PAID_ORDER_STATUSES, since.toISOString(), nowEnd.toISOString(), supplierId],
  );
  // Active-variant share via the primary-offer path.
  const { rows: [variants] } = await client.query(
    `SELECT COUNT(*)::int AS total,
            COUNT(*) FILTER (WHERE EXISTS (
              SELECT 1 FROM supplier_offers o
              JOIN supplier_products sprod ON sprod.id = o.supplier_product_id
              WHERE o.variant_id = pv.id AND o.is_primary AND sprod.supplier_id = $2
            ))::int AS supplier
     FROM product_variants pv
     JOIN products p ON p.id = pv.product_id
     WHERE p.store_id = $1 AND pv.status = 'active'`,
    [storeId, supplierId],
  );
  const storePaid = Number(storeValue.paid);
  const supplierPaid = Number(supplierValue.paid);
  const concentrationBps = storePaid > 0 ? Math.round((supplierPaid * 10000) / storePaid) : null;
  const variantBps = variants.total > 0 ? Math.round((variants.supplier * 10000) / variants.total) : null;
  return {
    storePaidValueMinor: storePaid,
    supplierPaidValueMinor: supplierPaid,
    concentrationBps,
    concentrationFlag: concentrationBps !== null && concentrationBps > BI_RISK_CONCENTRATION_MAX_BPS,
    variantConcentrationBps: variantBps,
    supplierActiveVariants: Number(variants.supplier),
    storeActiveVariants: Number(variants.total),
  };
}

async function loadCostDrift(client, storeId, supplierId, nowEnd) {
  // The only cost history: supplier_purchases.cost_minor over time.
  const { rows: purchases } = await client.query(
    `SELECT sp.cost_minor, sp.created_at
     FROM supplier_purchases sp
     JOIN merchant_orders mo ON mo.id = sp.order_id
     WHERE sp.supplier_id = $1 AND mo.store_id = $2 AND sp.created_at <= $3
     ORDER BY sp.created_at ASC, sp.id ASC`,
    [supplierId, storeId, nowEnd.toISOString()],
  );
  if (purchases.length === 0) {
    return { costDrift: "no_history", costDriftMinor: null, costDriftBps: null, purchaseCount: 0, firstCostMinor: null, latestCostMinor: null };
  }
  if (purchases.length === 1) {
    return { costDrift: "insufficient_history", costDriftMinor: null, costDriftBps: null, purchaseCount: 1, firstCostMinor: Number(purchases[0].cost_minor), latestCostMinor: Number(purchases[0].cost_minor) };
  }
  const first = Number(purchases[0].cost_minor);
  const latest = Number(purchases[purchases.length - 1].cost_minor);
  const driftMinor = latest - first;
  if (first === 0) {
    return { costDrift: "zero_base_cost", costDriftMinor: driftMinor, costDriftBps: null, purchaseCount: purchases.length, firstCostMinor: first, latestCostMinor: latest };
  }
  return {
    costDrift: "measured",
    costDriftMinor: driftMinor,
    costDriftBps: Math.round((driftMinor * 10000) / first),
    purchaseCount: purchases.length,
    firstCostMinor: first,
    latestCostMinor: latest,
  };
}

async function fireSupplierRiskAlerts(client, orgId, { supplierId, supplierName, riskScore, factors }) {
  // Same pattern as fireRiskAlerts (ai-risk.mjs): one open alert
  // per trigger, deduped while it stays open, severity 'high'.
  const opened = [];
  const triggers = [];
  if (riskScore >= BI_RISK_ALERT_SCORE) {
    triggers.push({
      trigger: `supplier_risk:high:${supplierId}`,
      message: `Supplier risk is high for ${supplierName}: score ${riskScore}/100 (on-time ${factors.on_time_bps ?? "unknown"} bps, defect ${factors.defect_bps ?? "unknown"} bps, refund ${factors.refund_bps ?? "unknown"} bps).`,
    });
  }
  if (factors.concentration_flag) {
    triggers.push({
      trigger: `supplier_risk:concentration:${supplierId}`,
      message: `Supplier ${supplierName} carries ${(factors.concentration_bps / 100).toFixed(1)}% of this store's paid order value, over the 50% single-supplier limit.`,
    });
  }
  for (const { trigger, message } of triggers) {
    const { rows: [existing] } = await client.query(
      "SELECT id FROM ai_alerts WHERE org_id = $1 AND trigger = $2 AND status = 'open' LIMIT 1",
      [orgId, trigger],
    );
    if (existing) continue;
    const { rows: [alert] } = await client.query(
      `INSERT INTO ai_alerts (org_id, trigger, severity, message)
       VALUES ($1, $2, 'high', $3) RETURNING id, trigger, severity, message`,
      [orgId, trigger, message],
    );
    opened.push(alert);
  }
  return opened;
}

export async function scoreSupplierRisk(client, orgId, { storeId, date } = {}) {
  await assertOrgStore(client, orgId, storeId);
  const scoreDate = parseScoreDate(date);
  const nowEnd = new Date(`${scoreDate}T23:59:59.999Z`);
  const since = new Date(nowEnd.getTime() - BI_RISK_WINDOW_DAYS * 24 * 60 * 60 * 1000);

  const { rows: suppliers } = await client.query(
    "SELECT id, name, status FROM suppliers WHERE org_id = $1 ORDER BY name",
    [orgId],
  );

  const scoredRows = [];
  let alertsOpened = 0;
  for (const supplier of suppliers) {
    // P2 quality, reused — never re-queried here. Its row carries
    // on_time_bps / defect_bps / refund_bps (null when unknown).
    const quality = await computeSupplierQuality(client, orgId, {
      supplierId: supplier.id,
      windowDays: BI_RISK_WINDOW_DAYS,
      now: nowEnd,
    });
    const concentration = await loadConcentration(client, orgId, storeId, supplier.id, since, nowEnd);
    const drift = await loadCostDrift(client, storeId, supplier.id, nowEnd);

    const onTimeSeverity = severityBetween(quality.on_time_bps, P2_QUALITY_WATCH_ON_TIME_BPS, ON_TIME_FULL_BPS);
    const defectSeverity = severityBetween(quality.defect_bps, P2_QUALITY_WATCH_DEFECT_BPS, DEFECT_FULL_BPS);
    const refundSeverity = severityBetween(quality.refund_bps, P2_QUALITY_WATCH_REFUND_BPS, REFUND_FULL_BPS);
    const concentrationSeverity = concentration.concentrationBps === null
      ? null
      : severityBetween(concentration.concentrationBps, CONCENTRATION_ZERO_BPS, 10000);
    const driftSeverity = drift.costDriftBps === null
      ? null
      : clamp01(drift.costDriftBps / COST_DRIFT_FULL_BPS);

    const onTimePoints = points(BI_RISK_WEIGHTS.on_time, onTimeSeverity);
    const defectPoints = points(BI_RISK_WEIGHTS.defect, defectSeverity);
    const refundPoints = points(BI_RISK_WEIGHTS.refund, refundSeverity);
    const concentrationPoints = points(BI_RISK_WEIGHTS.concentration, concentrationSeverity);
    const driftPoints = points(BI_RISK_WEIGHTS.cost_drift, driftSeverity);
    const riskScore = Math.max(0, Math.min(100,
      onTimePoints + defectPoints + refundPoints + concentrationPoints + driftPoints));

    const factors = {
      window_days: BI_RISK_WINDOW_DAYS,
      on_time_bps: quality.on_time_bps,
      defect_bps: quality.defect_bps,
      refund_bps: quality.refund_bps,
      delivered_orders: quality.delivered_orders,
      returns_count: quality.returns_count,
      refunded_minor: Number(quality.refunded_minor),
      paid_minor: Number(quality.paid_minor),
      quality_status: quality.status,
      on_time_points: onTimePoints,
      defect_points: defectPoints,
      refund_points: refundPoints,
      concentration_bps: concentration.concentrationBps,
      concentration_flag: concentration.concentrationFlag,
      concentration_points: concentrationPoints,
      variant_concentration_bps: concentration.variantConcentrationBps,
      supplier_active_variants: concentration.supplierActiveVariants,
      store_active_variants: concentration.storeActiveVariants,
      supplier_paid_value_minor: concentration.supplierPaidValueMinor,
      store_paid_value_minor: concentration.storePaidValueMinor,
      cost_drift: drift.costDrift,
      cost_drift_minor: drift.costDriftMinor,
      cost_drift_bps: drift.costDriftBps,
      cost_drift_points: driftPoints,
      first_cost_minor: drift.firstCostMinor,
      latest_cost_minor: drift.latestCostMinor,
      purchase_count: drift.purchaseCount,
      weights: { ...BI_RISK_WEIGHTS },
    };

    const { rows: [row] } = await client.query(
      `INSERT INTO bi_supplier_risk_scores (org_id, store_id, supplier_id, score_date, risk_score, factors)
       VALUES ($1, $2, $3, $4, $5, $6)
       ON CONFLICT (org_id, store_id, supplier_id, score_date)
       DO UPDATE SET risk_score = EXCLUDED.risk_score, factors = EXCLUDED.factors
       RETURNING *`,
      [orgId, storeId, supplier.id, scoreDate, riskScore, JSON.stringify(factors)],
    );
    scoredRows.push(row);

    const opened = await fireSupplierRiskAlerts(client, orgId, {
      supplierId: supplier.id,
      supplierName: supplier.name,
      riskScore,
      factors,
    });
    alertsOpened += opened.length;
  }

  scoredRows.sort((a, b) => b.risk_score - a.risk_score || String(a.supplier_id).localeCompare(String(b.supplier_id)));
  return { scored: scoredRows.length, highest: scoredRows, alertsOpened };
}

export async function listSupplierRisk(client, orgId, { storeId, date } = {}) {
  await assertOrgStore(client, orgId, storeId);
  let scoreDate = date === undefined || date === null ? null : parseScoreDate(date);
  if (scoreDate === null) {
    const { rows: [latest] } = await client.query(
      "SELECT MAX(score_date)::text AS d FROM bi_supplier_risk_scores WHERE org_id = $1 AND store_id = $2",
      [orgId, storeId],
    );
    if (!latest?.d) return [];
    scoreDate = latest.d;
  }
  const { rows } = await client.query(
    `SELECT * FROM bi_supplier_risk_scores
     WHERE org_id = $1 AND store_id = $2 AND score_date = $3
     ORDER BY risk_score DESC, supplier_id ASC`,
    [orgId, storeId, scoreDate],
  );
  return rows;
}

export async function getSupplierRisk(client, orgId, supplierId) {
  if (!orgId || typeof orgId !== "string") throw riskError("bi_risk_bad_org", "orgId is required");
  if (!supplierId || typeof supplierId !== "string") throw riskError("bi_risk_bad_supplier", "supplierId is required");
  const { rows: [row] } = await client.query(
    `SELECT * FROM bi_supplier_risk_scores
     WHERE org_id = $1 AND supplier_id = $2
     ORDER BY score_date DESC LIMIT 1`,
    [orgId, supplierId],
  );
  return row ?? null;
}
