// @botsteam-commerce/commerce-core — Enterprise P0, module 4:
// Financial Truth Engine.
//
// Reconciled profitability across every store, supplier, ad
// channel, and payout: orders' true profit (from margins, fees,
// refunds, and shipping) rolled up daily per store and per
// supplier, in one reporting currency per run, so the AI acts on
// reconciled numbers, not raw sales.
//
// Honesty rules, enforced here and nowhere else:
//  * Cross-currency rollup uses the pinned fx_rates
//    (get_fx_rate). A missing rate makes the order unknown —
//    never a guessed conversion.
//  * A margin that is partial, or an order with no margin at
//    all, contributes nothing to the money totals and is counted
//    in unknowns_count — never zero.
//  * The reconciliation run compares the day's orders against
//    the settlement batches, the ledger, and the ad metrics, and
//    reports the exact delta per source. It is 'reconciled' only
//    when every delta is zero, nothing is unknown, and no order
//    is in variance. A missing second source is named as
//    unknown, not treated as agreement.
//  * Supplier profit is attributed revenue minus attributed
//    supplier cost; freight, tax, and PSP fees stay at the
//    store level (named in the row's details), so store profit
//    is not the sum of supplier profits by design.

import { walkMachine } from "./ai-manager.mjs";

export const RECONCILIATION_STATUSES = ["running", "reconciled", "variance", "failed"];

// node-postgres returns BIGINT columns as strings; minor-unit
// amounts are JS numbers everywhere else in this codebase, so the
// engine normalizes its rows on the way out.
const MONEY_FIELDS = ["revenue_minor", "supplier_cost_minor", "freight_minor", "tax_minor", "psp_fees_minor", "refunds_minor", "chargebacks_minor", "ad_spend_minor", "profit_minor", "variance_minor"];
function normalizeRow(row) {
  if (!row) return row;
  for (const field of MONEY_FIELDS) {
    if (row[field] !== undefined && row[field] !== null) row[field] = Number(row[field]);
  }
  return row;
}

function truthError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

function validateRunInput({ date, reportingCurrency }) {
  if (typeof date !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(date) || Number.isNaN(Date.parse(`${date}T00:00:00Z`))) {
    throw truthError("invalid_date", "date must be a YYYY-MM-DD calendar date");
  }
  if (typeof reportingCurrency !== "string" || !/^[A-Z]{3}$/.test(reportingCurrency)) {
    throw truthError("invalid_currency", "reporting currency must be a 3-letter ISO code");
  }
}

// Convert a minor-unit amount with the pinned rate. Same currency
// is the identity. The ledger's convention holds: get_fx_rate(from,
// to) is the rate that turns `from` into `to`.
export async function convertMinor(client, amountMinor, fromCurrency, toCurrency) {
  // BIGINT columns arrive from pg as strings — coerce first, or the
  // same-currency identity path returns a string and callers add it
  // as text ("0" + "500" = "0500").
  const amount = Number(amountMinor);
  if (fromCurrency === toCurrency) return amount;
  const { rows: [row] } = await client.query("SELECT get_fx_rate($1, $2) AS rate", [fromCurrency, toCurrency]);
  if (row.rate === null) throw truthError("fx_rate_missing", `no pinned FX rate from ${fromCurrency} to ${toCurrency}`);
  return Math.round(amount * Number(row.rate));
}

async function loadCompleteMargin(client, orderId) {
  const { rows: [margin] } = await client.query(
    "SELECT * FROM order_margins WHERE order_id = $1",
    [orderId],
  );
  if (!margin) return { margin: null, reason: "no margin computed" };
  if (margin.margin_status !== "complete") return { margin: null, reason: "margin is partial" };
  return { margin, reason: null };
}

export async function computeDailyTruth(client, orgId, { storeId, date, reportingCurrency }) {
  validateRunInput({ date, reportingCurrency });
  const { rows: orders } = await client.query(
    `SELECT id, currency, total_minor FROM merchant_orders
     WHERE store_id = $1 AND created_at::date = $2 AND status <> 'cancelled'
     ORDER BY created_at`,
    [storeId, date],
  );
  const totals = { revenue: 0, supplierCost: 0, freight: 0, tax: 0, pspFees: 0, refunded: 0, chargeback: 0, adSpend: 0 };
  const unknowns = [];
  for (const order of orders) {
    const { margin, reason } = await loadCompleteMargin(client, order.id);
    if (!margin) {
      unknowns.push({ orderId: order.id, reason });
      continue;
    }
    try {
      totals.revenue += await convertMinor(client, margin.revenue_minor ?? 0, margin.currency, reportingCurrency);
      totals.supplierCost += await convertMinor(client, margin.supplier_cost_minor ?? 0, margin.currency, reportingCurrency);
      totals.freight += await convertMinor(client, margin.freight_minor ?? 0, margin.currency, reportingCurrency);
      totals.tax += await convertMinor(client, margin.tax_minor ?? 0, margin.currency, reportingCurrency);
      totals.pspFees += await convertMinor(client, margin.psp_fees_minor ?? 0, margin.currency, reportingCurrency);
      totals.refunded += await convertMinor(client, margin.refunded_minor ?? 0, margin.currency, reportingCurrency);
      totals.chargeback += await convertMinor(client, margin.chargeback_minor ?? 0, margin.currency, reportingCurrency);
    } catch (err) {
      if (err.code === "fx_rate_missing") {
        unknowns.push({ orderId: order.id, reason: err.message });
        continue;
      }
      throw err;
    }
  }
  const { rows: adRows } = await client.query(
    `SELECT am.spend_minor, ac.currency FROM ad_metrics am
     JOIN ad_campaigns ac ON ac.id = am.campaign_id
     WHERE am.store_id = $1 AND am.metric_date = $2`,
    [storeId, date],
  );
  for (const ad of adRows) {
    try {
      totals.adSpend += await convertMinor(client, ad.spend_minor, ad.currency, reportingCurrency);
    } catch (err) {
      if (err.code === "fx_rate_missing") {
        unknowns.push({ reason: `ad spend in ${ad.currency}: ${err.message}` });
        continue;
      }
      throw err;
    }
  }
  const profit = totals.revenue - totals.supplierCost - totals.freight - totals.tax - totals.pspFees - totals.refunded - totals.chargeback - totals.adSpend;
  const { rows: [row] } = await client.query(
    `INSERT INTO ai_daily_truth (org_id, store_id, date, currency, revenue_minor, supplier_cost_minor, freight_minor, tax_minor,
       psp_fees_minor, refunds_minor, chargebacks_minor, ad_spend_minor, profit_minor, orders_count, unknowns_count, details)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16::jsonb)
     ON CONFLICT (org_id, store_id, date, currency) DO UPDATE SET
       revenue_minor = EXCLUDED.revenue_minor, supplier_cost_minor = EXCLUDED.supplier_cost_minor,
       freight_minor = EXCLUDED.freight_minor, tax_minor = EXCLUDED.tax_minor,
       psp_fees_minor = EXCLUDED.psp_fees_minor, refunds_minor = EXCLUDED.refunds_minor,
       chargebacks_minor = EXCLUDED.chargebacks_minor, ad_spend_minor = EXCLUDED.ad_spend_minor,
       profit_minor = EXCLUDED.profit_minor, orders_count = EXCLUDED.orders_count,
       unknowns_count = EXCLUDED.unknowns_count, details = EXCLUDED.details, computed_at = now()
     RETURNING *`,
    [orgId, storeId, date, reportingCurrency, totals.revenue, totals.supplierCost, totals.freight, totals.tax,
     totals.pspFees, totals.refunded, totals.chargeback, totals.adSpend, profit, orders.length, unknowns.length,
     JSON.stringify({ unknowns, freightTaxFeesAreStoreLevel: true })],
  );
  return normalizeRow(row);
}

export async function computeSupplierTruth(client, orgId, { storeId, supplierId, date, reportingCurrency }) {
  validateRunInput({ date, reportingCurrency });
  const { rows: orders } = await client.query(
    `SELECT id, currency FROM merchant_orders
     WHERE store_id = $1 AND created_at::date = $2 AND status <> 'cancelled'
     ORDER BY created_at`,
    [storeId, date],
  );
  let revenue = 0;
  let supplierCost = 0;
  let counted = 0;
  const unknowns = [];
  for (const order of orders) {
    const { rows: lines } = await client.query(
      `SELECT mol.quantity, mol.unit_price_minor, so.cost_minor, so.currency AS offer_currency
         FROM merchant_order_lines mol
         JOIN supplier_offers so ON so.variant_id = mol.variant_id AND so.is_primary = true
         JOIN supplier_products sp ON sp.id = so.supplier_product_id
        WHERE mol.order_id = $1 AND sp.supplier_id = $2`,
      [order.id, supplierId],
    );
    if (lines.length === 0) continue;
    const { margin, reason } = await loadCompleteMargin(client, order.id);
    if (!margin) {
      unknowns.push({ orderId: order.id, reason });
      continue;
    }
    try {
      let lineRevenue = 0;
      let lineCost = 0;
      for (const line of lines) {
        lineRevenue += line.quantity * line.unit_price_minor;
        lineCost += line.quantity * line.cost_minor;
      }
      revenue += await convertMinor(client, lineRevenue, order.currency, reportingCurrency);
      supplierCost += await convertMinor(client, lineCost, order.currency, reportingCurrency);
      counted += 1;
    } catch (err) {
      if (err.code === "fx_rate_missing") {
        unknowns.push({ orderId: order.id, reason: err.message });
        continue;
      }
      throw err;
    }
  }
  const { rows: [row] } = await client.query(
    `INSERT INTO ai_supplier_truth (org_id, store_id, supplier_id, date, currency, revenue_minor, supplier_cost_minor, profit_minor, orders_count, unknowns_count, details)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11::jsonb)
     ON CONFLICT (org_id, store_id, supplier_id, date, currency) DO UPDATE SET
       revenue_minor = EXCLUDED.revenue_minor, supplier_cost_minor = EXCLUDED.supplier_cost_minor,
       profit_minor = EXCLUDED.profit_minor, orders_count = EXCLUDED.orders_count,
       unknowns_count = EXCLUDED.unknowns_count, details = EXCLUDED.details, computed_at = now()
     RETURNING *`,
    [orgId, storeId, supplierId, date, reportingCurrency, revenue, supplierCost, revenue - supplierCost, counted, unknowns.length,
     JSON.stringify({ unknowns, note: "freight, tax and PSP fees stay at the store level — supplier profit is attributed revenue minus attributed supplier cost" })],
  );
  return normalizeRow(row);
}

// --- Reconciliation ---

export async function getReconciliationRun(client, orgId, id) {
  const { rows: [row] } = await client.query("SELECT * FROM ai_reconciliation_runs WHERE id = $1", [id]);
  if (!row) throw truthError("reconciliation_not_found", "no such reconciliation run");
  void orgId;
  return normalizeRow(row);
}

export async function listReconciliationRuns(client, orgId, { limit = 20 } = {}) {
  const { rows } = await client.query(
    "SELECT * FROM ai_reconciliation_runs ORDER BY date DESC, created_at DESC LIMIT $1",
    [limit],
  );
  void orgId;
  return rows.map(normalizeRow);
}

export async function getDailyTruth(client, orgId, { storeId, date, currency }) {
  const { rows: [row] } = await client.query(
    "SELECT * FROM ai_daily_truth WHERE store_id = $1 AND date = $2 AND currency = $3",
    [storeId, date, currency],
  );
  void orgId;
  return row ?? null;
}

export async function listDailyTruth(client, orgId, { storeId = null, limit = 20 } = {}) {
  const params = [];
  let where = "";
  if (storeId) {
    params.push(storeId);
    where = "WHERE store_id = $1";
  }
  params.push(limit);
  const { rows } = await client.query(
    `SELECT * FROM ai_daily_truth ${where} ORDER BY date DESC, computed_at DESC LIMIT $${params.length}`,
    params,
  );
  void orgId;
  return rows.map(normalizeRow);
}

export async function listSupplierTruth(client, orgId, { storeId = null, supplierId = null, limit = 20 } = {}) {
  const conditions = [];
  const params = [];
  if (storeId) {
    params.push(storeId);
    conditions.push(`store_id = $${params.length}`);
  }
  if (supplierId) {
    params.push(supplierId);
    conditions.push(`supplier_id = $${params.length}`);
  }
  params.push(limit);
  const { rows } = await client.query(
    `SELECT * FROM ai_supplier_truth ${conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : ""} ORDER BY date DESC, computed_at DESC LIMIT $${params.length}`,
    params,
  );
  void orgId;
  return rows.map(normalizeRow);
}

export async function reconcileDay(client, orgId, { date, reportingCurrency }) {
  validateRunInput({ date, reportingCurrency });
  const { rows: [run] } = await client.query(
    `INSERT INTO ai_reconciliation_runs (org_id, date, currency) VALUES ($1, $2, $3) RETURNING *`,
    [orgId, date, reportingCurrency],
  );
  try {
    const { rows: stores } = await client.query("SELECT id FROM stores WHERE org_id = $1 ORDER BY created_at", [orgId]);
    const truthRows = [];
    for (const store of stores) {
      truthRows.push(await computeDailyTruth(client, orgId, { storeId: store.id, date, reportingCurrency }));
      const { rows: suppliers } = await client.query(
        `SELECT DISTINCT sp.supplier_id FROM merchant_order_lines mol
         JOIN merchant_orders mo ON mo.id = mol.order_id
         JOIN supplier_offers so ON so.variant_id = mol.variant_id AND so.is_primary = true
         JOIN supplier_products sp ON sp.id = so.supplier_product_id
         WHERE mo.store_id = $1 AND mo.created_at::date = $2 AND mo.status <> 'cancelled'`,
        [store.id, date],
      );
      for (const supplier of suppliers) {
        await computeSupplierTruth(client, orgId, { storeId: store.id, supplierId: supplier.supplier_id, date, reportingCurrency });
      }
    }
    const ordersRevenue = truthRows.reduce((s, r) => s + Number(r.revenue_minor), 0);
    const ordersRefunded = truthRows.reduce((s, r) => s + Number(r.refunds_minor), 0);
    const ordersFees = truthRows.reduce((s, r) => s + Number(r.psp_fees_minor), 0);
    const unknowns = truthRows.reduce((s, r) => s + r.unknowns_count, 0);

    // Settlements whose reported window covers the day.
    const { rows: batches } = await client.query(
      `SELECT provider, batch_id, status, captured_minor, refunded_minor, fees_minor, currency
         FROM settlement_batches WHERE range_start::date <= $1 AND range_end::date >= $1`,
      [date],
    );
    let settlements = null;
    if (batches.length > 0) {
      let captured = 0;
      let refunded = 0;
      let fees = 0;
      for (const batch of batches) {
        captured += await convertMinor(client, batch.captured_minor, batch.currency, reportingCurrency);
        refunded += await convertMinor(client, batch.refunded_minor, batch.currency, reportingCurrency);
        fees += await convertMinor(client, batch.fees_minor, batch.currency, reportingCurrency);
      }
      settlements = { captured, refunded, fees, batches: batches.map((b) => b.batch_id), varianceBatches: batches.filter((b) => b.status === "variance").map((b) => b.batch_id) };
    }

    // Ledger: revenue credits booked that day, in the run's currency.
    const { rows: [ledger] } = await client.query(
      `SELECT COUNT(le.id)::int AS entries,
              COALESCE(SUM(CASE WHEN la.account_type = 'revenue' AND le.entry_type = 'credit' THEN COALESCE(le.base_amount_minor, le.amount_minor) ELSE 0 END), 0)::bigint AS revenue
         FROM ledger_entries le
         JOIN ledger_accounts la ON la.id = le.account_id
         JOIN ledger_journals lj ON lj.id = le.journal_id
        WHERE le.org_id = $1 AND lj.reporting_currency = $2 AND lj.created_at::date = $3`,
      [orgId, reportingCurrency, date],
    );
    const ledgerSource = ledger.entries > 0 ? { revenue: Number(ledger.revenue), entries: ledger.entries } : null;

    // Ads: single-source — reported, never cross-checked.
    const { rows: adRows } = await client.query(
      `SELECT am.spend_minor, ac.currency FROM ad_metrics am
       JOIN ad_campaigns ac ON ac.id = am.campaign_id
       WHERE am.org_id = $1 AND am.metric_date = $2`,
      [orgId, date],
    );
    let adSpend = 0;
    for (const ad of adRows) adSpend += await convertMinor(client, ad.spend_minor, ad.currency, reportingCurrency);

    // Per-order check: complete margin and captured amount equals the order total.
    const { rows: dayOrders } = await client.query(
      `SELECT id, total_minor FROM merchant_orders
       WHERE store_id = ANY($1) AND created_at::date = $2 AND status <> 'cancelled'`,
      [stores.map((s) => s.id), date],
    );
    let matched = 0;
    const varianceOrders = [];
    for (const order of dayOrders) {
      const { margin } = await loadCompleteMargin(client, order.id);
      const { rows: intents } = await client.query(
        "SELECT COALESCE(SUM(amount_minor), 0)::int AS total FROM payment_intents WHERE order_id = $1 AND status IN ('captured', 'succeeded')",
        [order.id],
      );
      if (margin && intents[0].total === order.total_minor) matched += 1;
      else varianceOrders.push(order.id);
    }

    const deltas = {};
    if (settlements) {
      deltas.revenueVsSettlements = ordersRevenue - settlements.captured;
      deltas.refundsVsSettlements = ordersRefunded - settlements.refunded;
      deltas.feesVsSettlements = ordersFees - settlements.fees;
      if (settlements.varianceBatches.length > 0) deltas.settlementVarianceBatches = settlements.varianceBatches;
    }
    if (ledgerSource) deltas.revenueVsLedger = ordersRevenue - ledgerSource.revenue;
    const numericDeltas = Object.entries(deltas).filter(([, v]) => typeof v === "number").map(([, v]) => Math.abs(v));
    const varianceMinor = numericDeltas.length > 0 ? Math.max(...numericDeltas) : 0;
    const missingSources = [];
    if (!settlements) missingSources.push("settlements");
    if (!ledgerSource) missingSources.push("ledger");
    const clean = varianceMinor === 0 && unknowns === 0 && varianceOrders.length === 0 && missingSources.length === 0;
    const details = {
      orders: { revenue: ordersRevenue, refunded: ordersRefunded, fees: ordersFees, unknowns },
      settlements: settlements ?? { missing: true },
      ledger: ledgerSource ?? { missing: true },
      ads: { spendMinor: adSpend, rows: adRows.length, singleSource: true },
      deltas,
      missingSources,
      varianceOrderIds: varianceOrders,
    };
    const status = clean ? "reconciled" : "variance";
    await client.query(
      `UPDATE ai_reconciliation_runs SET orders_checked = $2, orders_matched = $3,
       orders_variance = $4, variance_minor = $5, details = $6::jsonb WHERE id = $1`,
      [run.id, dayOrders.length, matched, varianceOrders.length, varianceMinor, JSON.stringify(details)],
    );
    // walkMachine reads the current status ('running') and performs
    // the status UPDATE itself — never pre-set the status column.
    await walkMachine(client, "ai_reconciliation_runs", "ai_reconciliation_runs", run.id, status);
    return getReconciliationRun(client, orgId, run.id);
  } catch (err) {
    await client.query(
      "UPDATE ai_reconciliation_runs SET details = $2::jsonb WHERE id = $1",
      [run.id, JSON.stringify({ error: err.message, code: err.code ?? "reconciliation_failed" })],
    );
    await walkMachine(client, "ai_reconciliation_runs", "ai_reconciliation_runs", run.id, "failed");
    return getReconciliationRun(client, orgId, run.id);
  }
}
