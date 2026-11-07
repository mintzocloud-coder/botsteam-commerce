// @botsteam-commerce/commerce-core — P5-07/08/09/12 reports.
//
// Every report reads real records; a value with no record is
// shown as unknown (null + a note), never as zero. The product
// report's per-variant figure is a *contribution* (line revenue
// less the primary supplier offer) — freight, tax and PSP fees
// live at order level, so they belong to the finance report's
// realized margin, not to a variant. The campaign report's SEO
// section has no source connected and says so instead of
// inventing numbers. Data-quality monitors (P5-12) check the
// same rules the foundation set — unknown != zero, late facts,
// open variances, orphaned events — and a breach opens one
// ai_alert (deduped while an open alert for the same trigger
// exists).

import { computeOrderMargin } from "./analytics.mjs";

const PAID_ORDER_STATUSES = ["paid", "processing", "fulfilled", "delivered", "refunded", "partially_refunded"];

function reportError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

function windowParams(from, to) {
  if (!from || !to || Number.isNaN(new Date(from).getTime()) || Number.isNaN(new Date(to).getTime())) {
    throw reportError("invalid_report_window", "a report needs a valid from and to");
  }
  return [from, to];
}

// P5-07: product / variant / supplier / fulfillment. Units and
// revenue come from the lines of paid orders in the window;
// supplier cost from the primary offer per variant; fulfillment
// counts from the fulfillments of those orders.
export async function getProductReport(client, orgId, { from, to, currency }) {
  windowParams(from, to);
  const { rows } = await client.query(
    `SELECT v.id AS variant_id, p.id AS product_id, p.name AS product_name, v.sku,
            s.name AS supplier_name, so.cost_minor AS supplier_cost_minor, so.currency AS supplier_currency,
            COALESCE(SUM(mol.quantity), 0)::int AS units,
            COALESCE(SUM(mol.quantity * mol.unit_price_minor), 0)::int AS revenue_minor,
            COUNT(DISTINCT mo.id)::int AS orders
       FROM merchant_order_lines mol
       JOIN merchant_orders mo ON mo.id = mol.order_id
       JOIN stores st ON st.id = mo.store_id
       JOIN product_variants v ON v.id = mol.variant_id
       JOIN products p ON p.id = v.product_id
       LEFT JOIN supplier_offers so ON so.variant_id = v.id AND so.is_primary = true
       LEFT JOIN supplier_products sp ON sp.id = so.supplier_product_id
       LEFT JOIN suppliers s ON s.id = sp.supplier_id
      WHERE st.org_id = $1 AND mo.status = ANY($2) AND mo.currency = $3
        AND mo.created_at >= $4 AND mo.created_at < $5
      GROUP BY v.id, p.id, p.name, v.sku, s.name, so.cost_minor, so.currency
      ORDER BY revenue_minor DESC`,
    [orgId, PAID_ORDER_STATUSES, currency, from, to],
  );
  const variants = rows.map((r) => {
    const supplierCost = r.supplier_currency === currency && r.supplier_cost_minor !== null
      ? r.supplier_cost_minor * r.units
      : null;
    return {
      variantId: r.variant_id,
      productId: r.product_id,
      productName: r.product_name,
      sku: r.sku,
      supplierName: r.supplier_name,
      units: r.units,
      orders: r.orders,
      revenueMinor: r.revenue_minor,
      // Contribution, not margin: order-level freight/tax/fees are
      // not allocated to a variant. Unknown when the primary offer
      // is missing or in another currency (no guessed FX).
      contributionMinor: supplierCost === null ? null : r.revenue_minor - supplierCost,
      contributionUnknownReason: supplierCost === null
        ? (r.supplier_cost_minor === null ? "no primary supplier offer for this variant" : `primary offer in ${r.supplier_currency}, order in ${currency}`)
        : null,
    };
  });
  const { rows: fulfil } = await client.query(
    `SELECT f.status, COUNT(*)::int AS n
       FROM fulfillments f JOIN merchant_orders mo ON mo.id = f.order_id
       JOIN stores st ON st.id = mo.store_id
      WHERE st.org_id = $1 AND mo.status = ANY($2) AND mo.currency = $3
        AND mo.created_at >= $4 AND mo.created_at < $5
      GROUP BY f.status ORDER BY f.status`,
    [orgId, PAID_ORDER_STATUSES, currency, from, to],
  );
  const { rows: [unfulfilled] } = await client.query(
    `SELECT COUNT(*)::int AS n FROM merchant_orders mo
       JOIN stores st ON st.id = mo.store_id
      WHERE st.org_id = $1 AND mo.status = ANY($2) AND mo.currency = $3
        AND mo.created_at >= $4 AND mo.created_at < $5
        AND NOT EXISTS (SELECT 1 FROM fulfillments f WHERE f.order_id = mo.id)`,
    [orgId, PAID_ORDER_STATUSES, currency, from, to],
  );
  return { from, to, currency, variants, fulfillment: { byStatus: fulfil, ordersWithoutFulfillment: unfulfilled.n } };
}

// P5-08: PSP / finance / profit / settlement. Captured, refunded
// and chargeback money from the PSP's own records; settlements
// from the imported batches (expected vs actual payout, and the
// difference); profit from the realized margins — complete rows
// only, partial rows counted separately.
export async function getFinanceReport(client, orgId, { from, to, currency }) {
  windowParams(from, to);
  const { rows: providers } = await client.query(
    `SELECT pi.provider,
            COALESCE(SUM(CASE WHEN pe.event_type = 'captured' THEN pi.amount_minor ELSE 0 END), 0)::int AS captured_minor,
            COUNT(DISTINCT pi.id) FILTER (WHERE pe.event_type = 'captured')::int AS captured_count
       FROM payment_intents pi JOIN payment_events pe ON pe.payment_intent_id = pi.id
      WHERE pi.currency = $1 AND pe.received_at >= $2 AND pe.received_at < $3
      GROUP BY pi.provider ORDER BY pi.provider`,
    [currency, from, to],
  );
  const { rows: [refunds] } = await client.query(
    "SELECT COALESCE(SUM(amount_minor), 0)::int AS total, COUNT(*)::int AS n FROM refunds WHERE status = 'succeeded' AND currency = $1 AND created_at >= $2 AND created_at < $3",
    [currency, from, to],
  );
  const { rows: [chargebacks] } = await client.query(
    "SELECT COALESCE(SUM(amount_minor), 0)::int AS amount, COALESCE(SUM(fee_minor), 0)::int AS fees, COUNT(*)::int AS n FROM chargebacks WHERE status IN ('lost', 'accepted') AND currency = $1 AND created_at >= $2 AND created_at < $3",
    [currency, from, to],
  );
  const { rows: batches } = await client.query(
    `SELECT id, provider, batch_id, status, captured_minor, refunded_minor, fees_minor,
            payout_minor, captured_delta_minor, refunded_delta_minor, fees_delta_minor,
            payout_delta_minor, count_delta, range_start, range_end
       FROM settlement_batches WHERE currency = $1 AND created_at >= $2 AND created_at < $3 ORDER BY created_at DESC`,
    [currency, from, to],
  );
  const { rows: paidOrders } = await client.query(
    `SELECT DISTINCT pi.order_id AS id FROM payment_intents pi JOIN payment_events pe ON pe.payment_intent_id = pi.id AND pe.event_type = 'captured'
      WHERE pi.currency = $1 AND pe.received_at >= $2 AND pe.received_at < $3`,
    [currency, from, to],
  );
  const margins = [];
  for (const paid of paidOrders) margins.push(await computeOrderMargin(client, orgId, paid.id));
  const complete = margins.filter((m) => m.marginStatus === "complete");
  const partial = margins.filter((m) => m.marginStatus === "partial");
  return {
    from, to, currency,
    providers: providers.map((p) => ({ provider: p.provider, capturedMinor: p.captured_minor, capturedCount: p.captured_count })),
    refundedMinor: refunds.total,
    refundCount: refunds.n,
    chargebackAmountMinor: chargebacks.amount,
    chargebackFeesMinor: chargebacks.fees,
    chargebackCount: chargebacks.n,
    settlements: batches.map((b) => ({
      batchId: b.batch_id, provider: b.provider, status: b.status,
      expectedPayoutMinor: b.payout_minor, payoutDeltaMinor: b.payout_delta_minor,
      capturedDeltaMinor: b.captured_delta_minor, refundedDeltaMinor: b.refunded_delta_minor,
      feesDeltaMinor: b.fees_delta_minor, countDelta: b.count_delta,
      rangeStart: b.range_start, rangeEnd: b.range_end,
    })),
    realizedMarginMinor: complete.reduce((sum, m) => sum + m.realizedMarginMinor, 0),
    completeMargins: complete.length,
    partialMargins: partial.length,
    partialOrderIds: partial.map((m) => m.orderId),
  };
}

// P5-09: customer cohorts by first-order month. A cohort's repeat
// rate is repeat customers over the cohort's customers; revenue is
// the cohort's paid orders in the window's currency.
export async function getCohorts(client, orgId, { currency }) {
  const { rows } = await client.query(
    `SELECT to_char(date_trunc('month', first_order), 'YYYY-MM') AS cohort,
            COUNT(*)::int AS customers,
            COUNT(*) FILTER (WHERE order_count > 1)::int AS repeat_customers,
            COALESCE(SUM(order_count), 0)::int AS orders,
            COALESCE(SUM(revenue_minor), 0)::int AS revenue_minor
       FROM (
         SELECT mo.customer_id, MIN(mo.created_at) AS first_order, COUNT(*)::int AS order_count,
                COALESCE(SUM(mo.total_minor), 0)::int AS revenue_minor
           FROM merchant_orders mo JOIN stores st ON st.id = mo.store_id
          WHERE st.org_id = $1 AND mo.status = ANY($2) AND mo.currency = $3 AND mo.customer_id IS NOT NULL
          GROUP BY mo.customer_id
       ) c GROUP BY cohort ORDER BY cohort`,
    [orgId, PAID_ORDER_STATUSES, currency],
  );
  return rows.map((r) => ({
    cohort: r.cohort,
    customers: r.customers,
    repeatCustomers: r.repeat_customers,
    repeatRate: r.customers === 0 ? 0 : r.repeat_customers / r.customers,
    orders: r.orders,
    revenueMinor: r.revenue_minor,
  }));
}

// P5-09: campaigns + creative from ad_metrics; SEO has no source
// connected and says so. CTR is null when there were no
// impressions; ROAS is null when there was no spend.
export async function getCampaignReport(client, orgId, { from, to }) {
  windowParams(from, to);
  const { rows } = await client.query(
    `SELECT c.id, c.name, c.platform, c.status, c.currency,
            COALESCE(SUM(m.spend_minor), 0)::int AS spend_minor,
            COALESCE(SUM(m.impressions), 0)::int AS impressions,
            COALESCE(SUM(m.clicks), 0)::int AS clicks,
            COALESCE(SUM(m.conversions), 0)::int AS conversions,
            COALESCE(SUM(m.revenue_minor), 0)::int AS revenue_minor
       FROM ad_campaigns c LEFT JOIN ad_metrics m ON m.campaign_id = c.id AND m.metric_date >= $2::date AND m.metric_date < $3::date
      WHERE c.org_id = $1 GROUP BY c.id ORDER BY c.name`,
    [orgId, from, to],
  );
  return {
    from, to,
    campaigns: rows.map((r) => ({
      campaignId: r.id, name: r.name, platform: r.platform, status: r.status, currency: r.currency,
      spendMinor: r.spend_minor, impressions: r.impressions, clicks: r.clicks,
      conversions: r.conversions, revenueMinor: r.revenue_minor,
      ctr: r.impressions === 0 ? null : r.clicks / r.impressions,
      roas: r.spend_minor === 0 ? null : r.revenue_minor / r.spend_minor,
    })),
    seo: {
      status: "no_source",
      note: "No search-console source is connected, so SEO positions, clicks and impressions are not shown — a number here would be invented.",
    },
  };
}

// P5-12: data-quality monitors. Each check is ok, warning or
// breach; a breach is what opens an alert.
export async function getDataQuality(client, orgId) {
  const checks = [];
  const { rows: [late] } = await client.query(
    "SELECT COUNT(*)::int AS n FROM analytics_facts WHERE org_id = $1 AND quality = 'late' AND received_at >= now() - interval '24 hours'",
    [orgId],
  );
  checks.push({
    check: "late_events_24h", status: late.n === 0 ? "ok" : "warning", count: late.n,
    detail: late.n === 0 ? "No facts arrived more than 24h late in the last day." : `${late.n} facts arrived more than 24h after they happened — the funnel may undercount the window they belong to.`,
  });
  const { rows: [partial] } = await client.query(
    "SELECT COUNT(*)::int AS n FROM order_margins WHERE org_id = $1 AND margin_status = 'partial'",
    [orgId],
  );
  checks.push({
    check: "partial_margins", status: partial.n === 0 ? "ok" : "warning", count: partial.n,
    detail: partial.n === 0 ? "Every computed margin is complete." : `${partial.n} orders have a partial margin — an input is missing, so their profit is unknown, not zero.`,
  });
  const { rows: [variance] } = await client.query(
    "SELECT COUNT(*)::int AS n FROM settlement_batches WHERE org_id = $1 AND status = 'variance'",
    [orgId],
  );
  checks.push({
    check: "open_settlement_variances", status: variance.n === 0 ? "ok" : "breach", count: variance.n,
    detail: variance.n === 0 ? "No settlement batch is sitting on an unresolved variance." : `${variance.n} settlement batches reconciled with a variance and are still unresolved — the PSP's money and ours disagree.`,
  });
  const { rows: [orphans] } = await client.query(
    `SELECT COUNT(*)::int AS n FROM analytics_facts f
      WHERE f.org_id = $1 AND f.event_type = 'order_paid'
        AND NOT EXISTS (SELECT 1 FROM merchant_orders mo WHERE mo.id = (f.payload->>'orderId')::uuid AND mo.status = ANY($2))`,
    [orgId, PAID_ORDER_STATUSES],
  );
  checks.push({
    check: "orphaned_paid_events", status: orphans.n === 0 ? "ok" : "breach", count: orphans.n,
    detail: orphans.n === 0 ? "Every recorded order_paid event has a paid order behind it." : `${orphans.n} order_paid events have no paid order behind them — a recording or a payment that never landed.`,
  });
  const { rows: latest } = await client.query(
    `SELECT event_type, MAX(received_at) AS last_received FROM analytics_facts WHERE org_id = $1 GROUP BY event_type ORDER BY event_type`,
    [orgId],
  );
  const stale = latest.filter((r) => Date.now() - new Date(r.last_received).getTime() > 24 * 3600 * 1000);
  checks.push({
    check: "stale_event_types", status: stale.length === 0 ? "ok" : "warning", count: stale.length,
    detail: stale.length === 0
      ? "Every recorded event type has arrived in the last 24 hours."
      : `No event for ${stale.map((r) => r.event_type).join(", ")} in the last 24 hours — either nothing happened, or the recording stopped.`,
    eventTypes: stale.map((r) => r.event_type),
  });
  return { checkedAt: new Date().toISOString(), checks, breaches: checks.filter((c) => c.status === "breach").length };
}

// P5-12: a breach opens one ai_alert per trigger — deduped while
// an open alert for the same trigger already exists.
export async function fireQualityAlerts(client, orgId) {
  const { checks } = await getDataQuality(client, orgId);
  const opened = [];
  for (const check of checks.filter((c) => c.status === "breach")) {
    const trigger = `data_quality:${check.check}`;
    const { rows: [existing] } = await client.query(
      "SELECT id FROM ai_alerts WHERE org_id = $1 AND trigger = $2 AND status = 'open' LIMIT 1",
      [orgId, trigger],
    );
    if (existing) continue;
    const severity = check.check === "orphaned_paid_events" ? "critical" : "high";
    const { rows: [alert] } = await client.query(
      "INSERT INTO ai_alerts (org_id, trigger, severity, message) VALUES ($1, $2, $3, $4) RETURNING id, trigger, severity",
      [orgId, trigger, severity, check.detail],
    );
    opened.push(alert);
  }
  return { opened };
}
