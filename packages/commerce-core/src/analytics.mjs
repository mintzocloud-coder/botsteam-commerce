// @botsteam-commerce/commerce-core — P5 analytics foundation
// (P5-01 taxonomy, P5-02 fact ingestion, P5-04 finance projections,
//  P5-05 metric registry, P5-06 executive dashboard).
//
// THE RULES (master plan §P5, P5-12):
//   - Every number comes from a real record. No fake figures, no
//     estimates presented as facts. A dashboard value that cannot
//     be computed from records is shown as unknown, never as zero.
//   - Unknown != zero: a margin input with no record makes the
//     margin NULL and the row 'partial'. The lineage lists exactly
//     which source records each input came from.
//   - Zero denominators are safe: a rate over no orders is 0, and
//     the registry records that rule per metric.
//   - Facts are append-only and deduped by (org, source,
//     source_event_id): a re-delivery inserts nothing and is
//     reported as a duplicate, never counted twice.
//   - Buyer-behaviour events (page_view, product_view) are in the
//     taxonomy as consent-gated and NOT IMPLEMENTED: recording one
//     is refused. Operational events need no consent; they are the
//     system's own records of what it did.

// P5-01: the canonical event taxonomy. `source` is the system that
// emits the event; `consentRequired` marks buyer-behaviour events;
// `implemented` is false for events the system does not record yet.
export const ANALYTICS_EVENT_TYPES = {
  order_placed: { source: "storefront", consentRequired: false, implemented: true, description: "A checkout completed and an order was placed" },
  order_paid: { source: "api", consentRequired: false, implemented: true, description: "A payment intent was captured and the order was confirmed paid" },
  order_refunded: { source: "api", consentRequired: false, implemented: true, description: "A refund succeeded against an order" },
  payment_captured: { source: "psp", consentRequired: false, implemented: true, description: "The PSP reported a capture" },
  payment_failed: { source: "psp", consentRequired: false, implemented: true, description: "The PSP reported a failed payment" },
  chargeback_opened: { source: "psp", consentRequired: false, implemented: true, description: "A chargeback was opened against an order" },
  chargeback_resolved: { source: "psp", consentRequired: false, implemented: true, description: "A chargeback was resolved (won, lost, or accepted)" },
  settlement_imported: { source: "api", consentRequired: false, implemented: true, description: "A PSP settlement batch was imported" },
  settlement_variance: { source: "api", consentRequired: false, implemented: true, description: "A settlement batch reconciled with a variance" },
  settlement_resolved: { source: "api", consentRequired: false, implemented: true, description: "A settlement variance was resolved by hand" },
  // P5-03 funnel steps (operational: the system's own transaction
  // records, same line as order_placed — passive browsing stays
  // consent-gated and unrecorded below).
  cart_created: { source: "storefront", consentRequired: false, implemented: true, description: "A guest cart was created" },
  cart_item_added: { source: "storefront", consentRequired: false, implemented: true, description: "A variant was added to a cart" },
  checkout_started: { source: "storefront", consentRequired: false, implemented: true, description: "A checkout session was created for a cart" },
  supplier_registered: { source: "api", consentRequired: false, implemented: true, description: "A supplier was registered" },
  capability_verified: { source: "api", consentRequired: false, implemented: true, description: "A supplier capability was verified" },
  page_view: { source: "storefront", consentRequired: true, implemented: false, description: "A buyer viewed a page — consent-gated, not recorded yet" },
  product_view: { source: "storefront", consentRequired: true, implemented: false, description: "A buyer viewed a product — consent-gated, not recorded yet" },
  // §39 (2026-11-08): explicit buyer actions — the visitor chose to
  // do these, so they are recorded like cart and checkout actions,
  // not like passive browsing. Passive views (page_view,
  // product_view) stay consent-gated and unrecorded: there is no
  // consent flow yet, and recording them without one would break
  // the P5 privacy rule. add_to_cart is cart_item_added above.
  search_submitted: { source: "storefront", consentRequired: false, implemented: true, description: "A buyer submitted a search query" },
  filter_applied: { source: "storefront", consentRequired: false, implemented: true, description: "A buyer applied listing filters (category, price, rating or availability)" },
  variant_selected: { source: "storefront", consentRequired: false, implemented: true, description: "A buyer selected a variant on a product page" },
  bundle_viewed: { source: "storefront", consentRequired: false, implemented: true, description: "A bundle was shown on a product page" },
  bundle_added: { source: "storefront", consentRequired: false, implemented: true, description: "A buyer added a bundle to the cart" },
  recommendation_clicked: { source: "storefront", consentRequired: false, implemented: true, description: "A buyer followed a product recommendation" },
  video_engaged: { source: "storefront", consentRequired: false, implemented: true, description: "A buyer played a shoppable video" },
  support_contacted: { source: "storefront", consentRequired: false, implemented: true, description: "A buyer submitted the contact form" },
  // Wave 0063 visual search (§45/§50): the buyer chose to submit
  // an image, so it is recorded like search_submitted — only the
  // derived signature (histogram + aHash) is stored, never the
  // uploaded image and never any customer PII.
  visual_search_submitted: { source: "storefront", consentRequired: false, implemented: true, description: "A buyer submitted an image for visual search" },
};

// P5-05: the canonical metric registry. Definitions live in code so
// every org — including ones created after migration 0037 — sees
// them; metric_definitions holds only an org's own additions and
// overrides, merged by listMetrics.
export const METRIC_DEFINITIONS = [
  { name: "revenue", description: "Captured order value in the window, less refunds and chargebacks", unit: "minor", zeroDenominator: "zero" },
  { name: "orders_paid", description: "Orders that reached paid in the window", unit: "count", zeroDenominator: "zero" },
  { name: "average_order_value", description: "Revenue divided by paid orders", unit: "minor", zeroDenominator: "zero" },
  { name: "refund_rate", description: "Refunded minor divided by captured minor", unit: "ratio", zeroDenominator: "zero" },
  { name: "chargeback_rate", description: "Lost/accepted chargeback minor divided by captured minor", unit: "ratio", zeroDenominator: "zero" },
  { name: "realized_margin", description: "Revenue less refunds, chargebacks, supplier cost, freight, tax and PSP fees — complete margins only", unit: "minor", zeroDenominator: "zero" },
  { name: "margin_rate", description: "Realized margin divided by revenue — complete margins only", unit: "ratio", zeroDenominator: "zero" },
  { name: "settlements_matched", description: "Settlement batches reconciled clean in the window", unit: "count", zeroDenominator: "zero" },
  { name: "settlements_variance", description: "Settlement batches with a variance in the window", unit: "count", zeroDenominator: "zero" },
];

function analyticsError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

// P5-02: raw fact ingestion. Validates the type against the
// taxonomy, flags late arrival (occurred more than 24h before
// receipt), and dedups on (org, source, source_event_id).
export async function recordAnalyticsEvent(client, orgId, { type, sourceEventId, occurredAt, payload = {} }) {
  const definition = ANALYTICS_EVENT_TYPES[type];
  if (!definition) throw analyticsError("analytics_event_unknown_type", `unknown analytics event type: ${type}`);
  if (!definition.implemented) {
    throw analyticsError("analytics_event_not_implemented", `${type} is consent-gated buyer behaviour and is not recorded yet`);
  }
  if (typeof sourceEventId !== "string" || sourceEventId.length === 0) {
    throw analyticsError("analytics_event_no_source_id", "an analytics event needs a source_event_id for dedup");
  }
  const occurred = new Date(occurredAt);
  if (Number.isNaN(occurred.getTime())) throw analyticsError("analytics_event_bad_time", "occurredAt must be a valid timestamp");
  const quality = Date.now() - occurred.getTime() > 24 * 3600 * 1000 ? "late" : "on_time";
  const { rows: [inserted] } = await client.query(
    `INSERT INTO analytics_facts (org_id, event_type, source, source_event_id, occurred_at, payload, quality)
     VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7)
     ON CONFLICT (org_id, source, source_event_id) DO NOTHING RETURNING id, quality`,
    [orgId, type, definition.source, sourceEventId, occurred.toISOString(), JSON.stringify(payload), quality],
  );
  if (!inserted) return { duplicate: true, quality: "duplicate" };
  return { duplicate: false, factId: inserted.id, quality: inserted.quality };
}

// P5-05: the metric registry — canonical definitions plus the
// org's own rows (an org row with the same name overrides the
// canonical one).
export async function listMetrics(client, orgId) {
  const { rows } = await client.query(
    "SELECT name, description, unit, zero_denominator AS \"zeroDenominator\" FROM metric_definitions ORDER BY name",
  );
  const byName = new Map(METRIC_DEFINITIONS.map((m) => [m.name, { ...m, source: "canonical" }]));
  for (const row of rows) byName.set(row.name, { ...row, source: "org" });
  return [...byName.values()].sort((a, b) => a.name.localeCompare(b.name));
}

export async function addMetricDefinition(client, orgId, { name, description, unit, zeroDenominator = "zero" }) {
  if (typeof name !== "string" || !/^[a-z][a-z0-9_]{2,60}$/.test(name)) {
    throw analyticsError("invalid_metric_name", "a metric name is lowercase snake_case, 3-60 chars");
  }
  if (zeroDenominator !== "zero" && zeroDenominator !== "null") {
    throw analyticsError("invalid_zero_denominator", "zero_denominator is 'zero' or 'null'");
  }
  const { rows: [row] } = await client.query(
    `INSERT INTO metric_definitions (org_id, name, description, unit, zero_denominator)
     VALUES ($1, $2, $3, $4, $5)
     ON CONFLICT (org_id, name) DO UPDATE SET description = EXCLUDED.description, unit = EXCLUDED.unit, zero_denominator = EXCLUDED.zero_denominator
     RETURNING id, name`,
    [orgId, name, description, unit, zeroDenominator],
  );
  return row;
}

// P5-04: the per-order realized-margin projection. Every input
// comes from a real record; any input with no record makes the
// margin NULL and the row 'partial' — never zero. The lineage
// records exactly which source records each input came from.
export async function computeOrderMargin(client, orgId, orderId) {
  const { rows: [order] } = await client.query(
    "SELECT id, order_number, status, currency, freight_minor, tax_minor FROM merchant_orders WHERE id = $1",
    [orderId],
  );
  if (!order) throw analyticsError("order_not_found", "no such order");
  const missing = [];
  const lineage = { intentIds: [], refundIds: [], chargebackIds: [], offerIds: [], settlementLineIds: [] };

  const { rows: intents } = await client.query(
    "SELECT id, amount_minor FROM payment_intents WHERE order_id = $1 AND status IN ('captured', 'succeeded')",
    [orderId],
  );
  const revenue = intents.length === 0 ? null : intents.reduce((sum, i) => sum + i.amount_minor, 0);
  if (revenue === null) missing.push("revenue (no captured intent)");
  lineage.intentIds = intents.map((i) => i.id);

  const { rows: refunds } = await client.query(
    "SELECT id, amount_minor FROM refunds WHERE order_id = $1 AND status = 'succeeded'",
    [orderId],
  );
  const refunded = refunds.reduce((sum, r) => sum + r.amount_minor, 0);
  lineage.refundIds = refunds.map((r) => r.id);

  const { rows: chargebacks } = await client.query(
    "SELECT id, amount_minor, fee_minor FROM chargebacks WHERE order_id = $1 AND status IN ('lost', 'accepted')",
    [orderId],
  );
  const chargeback = chargebacks.reduce((sum, cb) => sum + cb.amount_minor + cb.fee_minor, 0);
  lineage.chargebackIds = chargebacks.map((cb) => cb.id);

  // Supplier cost: the primary offer per variant, in the order's
  // currency. A line with no primary offer — or an offer in another
  // currency — makes the cost unknown (FX conversion of supplier
  // cost is a P5-05 follow-up, not a guess).
  const { rows: lines } = await client.query(
    "SELECT variant_id, quantity FROM merchant_order_lines WHERE order_id = $1",
    [orderId],
  );
  let supplierCost = 0;
  for (const line of lines) {
    const { rows: [offer] } = await client.query(
      "SELECT id, cost_minor, currency FROM supplier_offers WHERE variant_id = $1 AND is_primary = true LIMIT 1",
      [line.variant_id],
    );
    if (!offer) {
      supplierCost = null;
      missing.push(`supplier cost (no primary offer for variant ${line.variant_id})`);
      break;
    }
    if (offer.currency !== order.currency) {
      supplierCost = null;
      missing.push(`supplier cost (offer in ${offer.currency}, order in ${order.currency})`);
      break;
    }
    supplierCost += offer.cost_minor * line.quantity;
    lineage.offerIds.push(offer.id);
  }

  // PSP fees: the settlement lines that report a fee for this
  // order's capture events. No settlement line at all means the
  // PSP has not reported — unknown, not zero. A line with fee 0
  // means the PSP reported no fee — known zero.
  let pspFees = null;
  if (intents.length > 0) {
    const { rows: [fees] } = await client.query(
      `SELECT COALESCE(SUM(sl.fee_minor), 0)::int AS total, COUNT(sl.id)::int AS n
         FROM settlement_lines sl
         JOIN payment_events pe ON pe.provider_event_id = sl.ref AND pe.event_type = 'captured'
        WHERE pe.payment_intent_id = ANY($1)`,
      [intents.map((i) => i.id)],
    );
    if (fees.n > 0) {
      pspFees = fees.total;
      const { rows: lineRows } = await client.query(
        `SELECT sl.id FROM settlement_lines sl
           JOIN payment_events pe ON pe.provider_event_id = sl.ref AND pe.event_type = 'captured'
          WHERE pe.payment_intent_id = ANY($1)`,
        [intents.map((i) => i.id)],
      );
      lineage.settlementLineIds = lineRows.map((r) => r.id);
    } else {
      missing.push("psp fees (no settlement line for the capture)");
    }
  } else {
    missing.push("psp fees (no captured intent)");
  }

  const inputs = [revenue, refunded, chargeback, supplierCost, order.freight_minor, order.tax_minor, pspFees];
  const complete = inputs.every((v) => v !== null);
  const margin = complete
    ? revenue - refunded - chargeback - supplierCost - order.freight_minor - order.tax_minor - pspFees
    : null;
  const { rows: [saved] } = await client.query(
    `INSERT INTO order_margins (org_id, order_id, currency, revenue_minor, refunded_minor, chargeback_minor,
       supplier_cost_minor, freight_minor, tax_minor, psp_fees_minor, realized_margin_minor, margin_status, lineage)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13::jsonb)
     ON CONFLICT (org_id, order_id) DO UPDATE SET
       revenue_minor = EXCLUDED.revenue_minor, refunded_minor = EXCLUDED.refunded_minor,
       chargeback_minor = EXCLUDED.chargeback_minor, supplier_cost_minor = EXCLUDED.supplier_cost_minor,
       freight_minor = EXCLUDED.freight_minor, tax_minor = EXCLUDED.tax_minor,
       psp_fees_minor = EXCLUDED.psp_fees_minor, realized_margin_minor = EXCLUDED.realized_margin_minor,
       margin_status = EXCLUDED.margin_status, lineage = EXCLUDED.lineage, computed_at = now()
     RETURNING id, margin_status, realized_margin_minor`,
    [orgId, orderId, order.currency, revenue, refunded, chargeback, supplierCost,
     order.freight_minor, order.tax_minor, pspFees, margin,
     complete ? "complete" : "partial", JSON.stringify({ ...lineage, missing })],
  );
  return {
    orderId, orderNumber: order.order_number, status: order.status, currency: order.currency,
    revenueMinor: revenue, refundedMinor: refunded, chargebackMinor: chargeback,
    supplierCostMinor: supplierCost, freightMinor: order.freight_minor, taxMinor: order.tax_minor,
    pspFeesMinor: pspFees, realizedMarginMinor: margin, marginStatus: saved.margin_status, missing,
  };
}

// P5-06: the executive dashboard. Everything is computed live from
// real records for the window — nothing is read from a stale
// projection without recomputing it first. Rates are zero when
// their denominator is zero (per the registry); margins aggregate
// complete rows only, and partial rows are counted separately so
// the unknown is visible, never hidden in a zero.
export async function getExecutiveDashboard(client, orgId, { from, to, currency }) {
  const { rows: [captured] } = await client.query(
    `SELECT COUNT(DISTINCT pi.order_id)::int AS orders, COALESCE(SUM(pi.amount_minor), 0)::int AS total
       FROM payment_intents pi JOIN payment_events pe ON pe.payment_intent_id = pi.id AND pe.event_type = 'captured'
      WHERE pi.currency = $1 AND pe.received_at >= $2 AND pe.received_at < $3`,
    [currency, from, to],
  );
  const { rows: [refunded] } = await client.query(
    "SELECT COALESCE(SUM(amount_minor), 0)::int AS total FROM refunds WHERE status = 'succeeded' AND currency = $1 AND created_at >= $2 AND created_at < $3",
    [currency, from, to],
  );
  const { rows: [chargebacks] } = await client.query(
    "SELECT COALESCE(SUM(amount_minor + fee_minor), 0)::int AS total FROM chargebacks WHERE status IN ('lost', 'accepted') AND currency = $1 AND created_at >= $2 AND created_at < $3",
    [currency, from, to],
  );
  const { rows: [settlements] } = await client.query(
    `SELECT COUNT(*) FILTER (WHERE status = 'matched')::int AS matched,
            COUNT(*) FILTER (WHERE status = 'variance')::int AS variance
       FROM settlement_batches WHERE currency = $1 AND created_at >= $2 AND created_at < $3`,
    [currency, from, to],
  );
  // Recompute the margins for the orders paid in this window, then
  // aggregate the complete ones.
  const { rows: paidOrders } = await client.query(
    `SELECT DISTINCT pi.order_id AS id, mo.order_number, mo.status
       FROM payment_intents pi JOIN payment_events pe ON pe.payment_intent_id = pi.id AND pe.event_type = 'captured'
       JOIN merchant_orders mo ON mo.id = pi.order_id
      WHERE pi.currency = $1 AND pe.received_at >= $2 AND pe.received_at < $3 ORDER BY mo.order_number LIMIT 100`,
    [currency, from, to],
  );
  const margins = [];
  for (const paid of paidOrders) {
    margins.push(await computeOrderMargin(client, orgId, paid.id));
  }
  const complete = margins.filter((m) => m.marginStatus === "complete");
  const partial = margins.filter((m) => m.marginStatus === "partial");
  const revenue = captured.total - refunded.total - chargebacks.total;
  const realizedMargin = complete.reduce((sum, m) => sum + m.realizedMarginMinor, 0);
  return {
    from, to, currency,
    revenueMinor: revenue,
    ordersPaid: captured.orders,
    averageOrderValueMinor: captured.orders === 0 ? 0 : Math.round(revenue / captured.orders),
    refundRate: captured.total === 0 ? 0 : refunded.total / captured.total,
    chargebackRate: captured.total === 0 ? 0 : chargebacks.total / captured.total,
    realizedMarginMinor: realizedMargin,
    marginRate: revenue === 0 ? 0 : realizedMargin / revenue,
    completeMargins: complete.length,
    partialMargins: partial.length,
    settlementsMatched: settlements.matched,
    settlementsVariance: settlements.variance,
    margins: margins.map((m) => ({
      orderId: m.orderId, orderNumber: m.orderNumber, status: m.status,
      revenueMinor: m.revenueMinor, realizedMarginMinor: m.realizedMarginMinor,
      marginStatus: m.marginStatus, missing: m.missing,
    })),
  };
}

export async function listOrderMargins(client, orgId) {
  const { rows } = await client.query(
    `SELECT om.order_id, mo.order_number, mo.status, om.currency, om.revenue_minor, om.realized_margin_minor,
            om.margin_status, om.computed_at
       FROM order_margins om JOIN merchant_orders mo ON mo.id = om.order_id
      ORDER BY om.computed_at DESC LIMIT 100`,
  );
  return rows;
}
