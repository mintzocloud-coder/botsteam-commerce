// @botsteam-commerce/commerce-core — Wave 0061, BI Wave 1:
// Profit Leakage Detection (Blueprint §51).
//
// Read-only engine: it aggregates real rows and records leaks in
// bi_profit_leaks, fires threshold alerts in ai_alerts, and records
// next-day leak forecasts in ai_predictions. It never changes
// prices, orders, suppliers, or campaigns. Anything it proposes
// goes through the AI Manager opportunity/plan/approval flow —
// there are no direct writes to other domains here.
//
// Honesty rules (the same ones the finance reports keep):
//  * Every leak comes from a real stored row. Nothing is estimated.
//  * Money is always integer minor units. A leak row keeps the
//    currency of its source row; the run's totals are converted to
//    the requested reporting currency with convertMinor — a missing
//    FX rate makes that leak's contribution unknown
//    (fx_rate_missing), never a guessed conversion.
//  * Unknowns stay unknown (null + a named reason in `unknowns`),
//    never zero, never guessed.
//  * A zero amount is not a leak: only positive amounts get a row.
//
// Per-type sources (verified against the migrations + code, not
// assumed):
//  * refund — refunds.status = 'succeeded', dated by created_at
//    (the same window convention computeOurTotals in
//    settlements.mjs uses). refunds has NO fee column, so the leak
//    is the refunded amount only; the PSP fee is a separate type.
//  * chargeback — chargebacks.status IN ('lost', 'accepted'): the
//    money is gone for good only then (opened/won are not leaks).
//    Amount is amount_minor + fee_minor, the same sum
//    computeOrderMargin uses.
//  * below_floor_discount — merchant_orders.discount_minor > 0
//    with a promotion_usages row (the applied record). The floor
//    room is recomputed with the SAME formula evaluatePromotions
//    in promotions.mjs uses (primary offer cost + active policy
//    margin_floor_bps, variant minimum, lowest known cost); the
//    leak is max(0, applied discount - floor room). Refused
//    promotions are never persisted, so the refused count comes
//    from a live evaluatePromotions re-run of the order's cart and
//    is labelled as-of-detection-time, never as the historical
//    refused set. checkMarginFloor (ai-budgets.mjs) is NOT used:
//    it throws when no policy exists, while evaluation treats a
//    missing policy as 0 bps — the promotions.mjs formula matches
//    evaluation behaviour. A line with no cost/minimum data has
//    no floor (room = full line total), so a leak needs at least
//    one line with known floor data; otherwise the order is
//    reported unknown (no_floor_data).
//  * unrecovered_psp_fee — the capture fee the PSP keeps when the
//    revenue is refunded. Source: settlement_lines.fee_minor
//    joined to the capture payment_event exactly as
//    computeOrderMargin does (pe.provider_event_id = sl.ref AND
//    pe.event_type = 'captured'). No settlement line means the PSP
//    has not reported — unknown (no_settlement_line_for_capture),
//    not zero. The fee is attributed once per order, to its
//    FIRST succeeded refund; later partial refunds of the same
//    order add nothing, so the fee is never double-counted.
//    A cancelled order with no refund is out of scope: no revenue
//    was returned, so its capture fee is an ordinary cost, not a
//    leak. A cancelled-and-refunded order is covered via its refund.
//  * supplier_cost_drift — UNKNOWN (no_cost_history). There is no
//    supplier_offers history table (the current row is the only
//    cost), merchant_order_lines record no cost at placement, and
//    price_quotes carry the selling price only. A drift number
//    would have to invent the old cost, so the detector reports
//    unknown instead of a leak. (supplier_purchases.cost_minor is
//    a per-order fulfilment total with no per-variant split, so it
//    cannot attribute a per-variant drift either.)
//  * zero_conversion_ad_spend — getCampaignReport (reports.mjs)
//    for [date, date+1), restricted to this store's campaigns:
//    spend_minor > 0 with conversions = 0. Nothing is duplicated
//    from ad-optimisation.mjs or ads-hub.mjs.
//
// Thresholds (bi_leak_thresholds) are interpreted in the run's
// reporting currency — the table carries no currency column, so
// owners should set thresholds in the currency they run detection
// in. A disabled threshold row fires nothing. With no row, the
// DEFAULT_LEAK_THRESHOLDS below apply (documented, owner-adjustable
// via setLeakThreshold). Two alerts can fire per type per day, both
// deduped while open exactly like fireRiskAlerts in ai-risk.mjs:
//  * one leak crossing: trigger profit_leak:single:<type>:<leakId>
//  * the day's total per type crossing: trigger
//    profit_leak:daily:<type>:<date>
//
// Forecasts (ai-evaluation.mjs): per type, the trailing 7-day mean
// of recorded daily totals including today (days with no recorded
// leaks count as zero — meaningful only when detection has run
// daily), recorded as a `forecast` prediction for the next day, rule
// profit_leak_forecast:<type>:<currency>, department
// finance_manager. The next detection run for that date resolves
// the open forecast with the actual total. A type whose trailing
// window has an unconvertible leak records no forecast
// (fx_rate_missing) instead of a guessed one.

import { computeOrderMargin } from "./analytics.mjs";
import { getCampaignReport } from "./reports.mjs";
import { convertMinor } from "./ai-truth.mjs";
import { recordPrediction, recordActual } from "./ai-evaluation.mjs";
import { evaluatePromotions } from "./promotions.mjs";

export const LEAK_TYPES = [
  "refund",
  "chargeback",
  "below_floor_discount",
  "unrecovered_psp_fee",
  "supplier_cost_drift",
  "zero_conversion_ad_spend",
];

export const LEAK_STATUSES = ["detected", "acknowledged", "resolved"];

// Default alert thresholds, minor units in the run's reporting
// currency. Deliberately round and documented — the owner tunes
// them per store via setLeakThreshold; a default is not a fact.
export const DEFAULT_LEAK_THRESHOLDS = {
  refund: 100000,
  chargeback: 50000,
  below_floor_discount: 50000,
  unrecovered_psp_fee: 10000,
  supplier_cost_drift: 50000,
  zero_conversion_ad_spend: 100000,
};

const FORECAST_WINDOW_DAYS = 7;
const FORECAST_DEPARTMENT = "finance_manager";

function leakError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

function validateDate(date) {
  if (typeof date !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(date) || Number.isNaN(Date.parse(`${date}T00:00:00Z`))) {
    throw leakError("invalid_date", "date must be a YYYY-MM-DD calendar date");
  }
  return date;
}

function validateCurrency(currency) {
  if (typeof currency !== "string" || !/^[A-Z]{3}$/.test(currency)) {
    throw leakError("invalid_currency", "currency must be a 3-letter ISO code");
  }
  return currency;
}

function nextDate(date) {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + 1);
  return d.toISOString().slice(0, 10);
}

function addDays(date, n) {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

function asDate(value) {
  if (value instanceof Date) return value.toISOString().slice(0, 10);
  return String(value).slice(0, 10);
}

function normalizeLeak(row) {
  if (!row) return row;
  return {
    id: row.id,
    orgId: row.org_id,
    storeId: row.store_id,
    leakDate: asDate(row.leak_date),
    leakType: row.leak_type,
    amountMinor: Number(row.amount_minor),
    currency: row.currency,
    referenceType: row.reference_type,
    referenceId: row.reference_id,
    details: row.details ?? {},
    status: row.status,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function normalizeThreshold(row) {
  if (!row) return row;
  return {
    id: row.id,
    orgId: row.org_id,
    storeId: row.store_id,
    leakType: row.leak_type,
    thresholdMinor: Number(row.threshold_minor),
    enabled: row.enabled,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

// Insert one leak row, idempotently: the UNIQUE key
// (org, store, leak_date, leak_type, reference_type, reference_id)
// makes a second detection of the same leak a no-op, and the
// existing row is returned so callers (alerts, totals) see it.
async function insertLeak(client, leak) {
  const { rows } = await client.query(
    `INSERT INTO bi_profit_leaks (org_id, store_id, leak_date, leak_type, amount_minor, currency, reference_type, reference_id, details)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb)
     ON CONFLICT (org_id, store_id, leak_date, leak_type, reference_type, reference_id) DO NOTHING
     RETURNING *`,
    [leak.orgId, leak.storeId, leak.leakDate, leak.leakType, leak.amountMinor, leak.currency,
     leak.referenceType, leak.referenceId, JSON.stringify(leak.details ?? {})],
  );
  if (rows.length > 0) return normalizeLeak(rows[0]);
  const { rows: existing } = await client.query(
    `SELECT * FROM bi_profit_leaks
      WHERE org_id = $1 AND store_id IS NOT DISTINCT FROM $2 AND leak_date = $3 AND leak_type = $4
        AND reference_type IS NOT DISTINCT FROM $5 AND reference_id IS NOT DISTINCT FROM $6`,
    [leak.orgId, leak.storeId, leak.leakDate, leak.leakType, leak.referenceType, leak.referenceId],
  );
  return normalizeLeak(existing[0]);
}

// Margin context for a leak's order, via the shared margin engine.
// Best-effort: a margin that cannot be computed never blocks leak
// detection — the leak is real, its margin is unknown.
async function marginContext(client, orgId, orderId) {
  if (!orderId) return { realizedMarginMinor: null, marginStatus: null, reason: "no order" };
  try {
    const margin = await computeOrderMargin(client, orgId, orderId);
    return {
      realizedMarginMinor: margin.realizedMarginMinor,
      marginStatus: margin.marginStatus,
      missing: margin.missing,
    };
  } catch (err) {
    return { realizedMarginMinor: null, marginStatus: null, reason: err.message };
  }
}

// --- Detectors (each returns { leaks, unknowns, diagnostics }) ---

async function detectRefunds(client, orgId, storeId, date) {
  const { rows } = await client.query(
    `SELECT r.id, r.order_id, r.amount_minor, r.currency
       FROM refunds r JOIN merchant_orders o ON o.id = r.order_id
      WHERE o.store_id = $1 AND r.status = 'succeeded'
        AND r.created_at >= $2::date AND r.created_at < ($2::date + interval '1 day')
      ORDER BY r.created_at, r.id`,
    [storeId, date],
  );
  const leaks = [];
  for (const r of rows) {
    const amount = Number(r.amount_minor);
    if (amount <= 0) continue;
    const margin = await marginContext(client, orgId, r.order_id);
    leaks.push(await insertLeak(client, {
      orgId, storeId, leakDate: date, leakType: "refund", amountMinor: amount,
      currency: r.currency, referenceType: "refund", referenceId: r.id,
      details: { orderId: r.order_id, margin },
    }));
  }
  return { leaks, unknowns: [], diagnostics: { rowsChecked: rows.length } };
}

async function detectChargebacks(client, orgId, storeId, date) {
  const { rows } = await client.query(
    `SELECT cb.id, cb.order_id, cb.amount_minor, cb.fee_minor, cb.currency
       FROM chargebacks cb JOIN merchant_orders o ON o.id = cb.order_id
      WHERE cb.org_id = $1 AND o.store_id = $2 AND cb.status IN ('lost', 'accepted')
        AND cb.created_at >= $3::date AND cb.created_at < ($3::date + interval '1 day')
      ORDER BY cb.created_at, cb.id`,
    [orgId, storeId, date],
  );
  const leaks = [];
  for (const cb of rows) {
    const amount = Number(cb.amount_minor) + Number(cb.fee_minor);
    if (amount <= 0) continue;
    const margin = await marginContext(client, orgId, cb.order_id);
    leaks.push(await insertLeak(client, {
      orgId, storeId, leakDate: date, leakType: "chargeback", amountMinor: amount,
      currency: cb.currency, referenceType: "chargeback", referenceId: cb.id,
      details: {
        orderId: cb.order_id,
        amountMinor: Number(cb.amount_minor),
        feeMinor: Number(cb.fee_minor),
        margin,
      },
    }));
  }
  return { leaks, unknowns: [], diagnostics: { rowsChecked: rows.length } };
}

// The margin-floor room for one order's lines, using the exact
// formula evaluatePromotions (promotions.mjs) uses: the floor price
// is the highest of the policy floor (primary cost + margin floor),
// the variant minimum, and the lowest known supplier cost; a line
// with no floor data at all has room = its full line total.
async function floorRoomForOrder(client, orgId, lines) {
  const variantIds = [...new Set(lines.map((l) => l.variant_id))];
  const { rows: primaryRows } = await client.query(
    "SELECT variant_id, cost_minor FROM supplier_offers WHERE variant_id = ANY($1::uuid[]) AND is_primary = true",
    [variantIds],
  );
  const primaryCost = new Map(primaryRows.map((r) => [r.variant_id, Number(r.cost_minor)]));
  const { rows: minCostRows } = await client.query(
    "SELECT variant_id, MIN(cost_minor) AS cost_minor FROM supplier_offers WHERE variant_id = ANY($1::uuid[]) GROUP BY variant_id",
    [variantIds],
  );
  const minCost = new Map(minCostRows.map((r) => [r.variant_id, Number(r.cost_minor)]));
  const { rows: variantRows } = await client.query(
    "SELECT id, product_id, min_price_minor FROM product_variants WHERE id = ANY($1::uuid[])",
    [variantIds],
  );
  const variantById = new Map(variantRows.map((r) => [r.id, r]));
  const { rows: [policyRow] } = await client.query(
    "SELECT margin_floor_bps FROM ai_policies WHERE org_id = $1 AND is_active = true LIMIT 1",
    [orgId],
  );
  const marginFloorBps = policyRow ? Number(policyRow.margin_floor_bps) : 0;

  let room = 0;
  let floorKnown = false;
  const perLine = [];
  for (const line of lines) {
    const qty = Number(line.quantity);
    const unitPrice = Number(line.unit_price_minor);
    const lineTotal = qty * unitPrice;
    const primary = primaryCost.get(line.variant_id);
    const policyFloor = primary === undefined ? 0 : Math.ceil((primary * (10000 + marginFloorBps)) / 10000);
    const variantMin = variantById.get(line.variant_id)?.min_price_minor;
    const floorPrice = Math.max(policyFloor, variantMin === null || variantMin === undefined ? 0 : Number(variantMin), minCost.get(line.variant_id) ?? 0);
    if (primary !== undefined || variantMin !== null || minCost.has(line.variant_id)) floorKnown = true;
    const lineRoom = floorPrice === 0 ? lineTotal : Math.max(0, (unitPrice - floorPrice) * qty);
    room += lineRoom;
    perLine.push({ variantId: line.variant_id, unitPriceMinor: unitPrice, quantity: qty, floorPriceMinor: floorPrice, roomMinor: lineRoom });
  }
  return { room, floorKnown, marginFloorBps, perLine, variantById };
}

async function detectBelowFloorDiscounts(client, orgId, storeId, date) {
  const { rows: orders } = await client.query(
    `SELECT o.id, o.discount_minor, o.currency
       FROM merchant_orders o
      WHERE o.store_id = $1 AND o.discount_minor > 0
        AND o.created_at >= $2::date AND o.created_at < ($2::date + interval '1 day')
        AND EXISTS (SELECT 1 FROM promotion_usages pu WHERE pu.order_id = o.id)
      ORDER BY o.created_at, o.id`,
    [storeId, date],
  );
  const leaks = [];
  const unknowns = [];
  let refusedLiveCount = 0;
  let refusedLiveMinor = 0;
  for (const order of orders) {
    const discount = Number(order.discount_minor);
    const { rows: usages } = await client.query(
      `SELECT pu.promotion_id, p.name, p.kind FROM promotion_usages pu
         JOIN promotions p ON p.id = pu.promotion_id WHERE pu.order_id = $1 ORDER BY pu.used_at, pu.promotion_id`,
      [order.id],
    );
    const { rows: lines } = await client.query(
      "SELECT variant_id, quantity, unit_price_minor FROM merchant_order_lines WHERE order_id = $1",
      [order.id],
    );
    const { room, floorKnown, marginFloorBps, perLine, variantById } = await floorRoomForOrder(client, orgId, lines);
    // Refused vs applied, counted separately. Applied is the
    // historical record (promotion_usages). Refused is never
    // persisted, so it comes from a live re-evaluation of the
    // order's cart — labelled as-of-now, because a promotion's
    // status or window may have changed since the order.
    let refused = { count: null, floorCutMinor: null, reason: "live re-evaluation unavailable for this order" };
    try {
      const evalLines = lines.map((l) => ({
        productId: variantById.get(l.variant_id)?.product_id,
        variantId: l.variant_id,
        quantity: Number(l.quantity),
        unitPriceMinor: Number(l.unit_price_minor),
      })).filter((l) => l.productId);
      if (evalLines.length === lines.length && evalLines.length > 0) {
        const subtotal = evalLines.reduce((s, l) => s + l.quantity * l.unitPriceMinor, 0);
        const evaluation = await evaluatePromotions(client, {
          storeId, currency: order.currency, lines: evalLines, subtotalMinor: subtotal, couponCode: null, customerId: null,
        });
        refused = {
          count: evaluation.refused.length,
          floorCutMinor: evaluation.refused.reduce((s, r) => s + Number(r.floorCutMinor ?? 0), 0),
          refused: evaluation.refused,
          evaluatedAt: new Date().toISOString(),
          note: "Live re-evaluation as of detection time; a promotion's status or window may have changed since the order was placed.",
        };
        refusedLiveCount += evaluation.refused.length;
        refusedLiveMinor += refused.floorCutMinor;
      } else {
        refused = { count: null, floorCutMinor: null, reason: "order lines have no product to re-evaluate" };
      }
    } catch (err) {
      refused = { count: null, floorCutMinor: null, reason: `live re-evaluation failed: ${err.message}` };
    }
    if (!floorKnown) {
      unknowns.push({
        leakType: "below_floor_discount",
        reason: "no_floor_data",
        referenceType: "order",
        referenceId: order.id,
        detail: "No line of this order has a known supplier cost, primary offer, or variant minimum, so no margin floor exists to measure the discount against.",
      });
      continue;
    }
    const leakAmount = Math.max(0, discount - room);
    if (leakAmount <= 0) continue;
    const margin = await marginContext(client, orgId, order.id);
    leaks.push(await insertLeak(client, {
      orgId, storeId, leakDate: date, leakType: "below_floor_discount", amountMinor: leakAmount,
      currency: order.currency, referenceType: "order", referenceId: order.id,
      details: {
        appliedDiscountMinor: discount,
        floorRoomMinor: room,
        marginFloorBps,
        appliedPromotions: usages.map((u) => ({ promotionId: u.promotion_id, name: u.name, kind: u.kind })),
        appliedCount: usages.length,
        refused,
        perLine,
        margin,
      },
    }));
  }
  return { leaks, unknowns, diagnostics: { ordersChecked: orders.length, refusedLiveCount, refusedLiveMinor } };
}

async function detectUnrecoveredPspFees(client, orgId, storeId, date) {
  // Succeeded refunds of the day, first refund per order only (the
  // capture fee is attributed once — see the module header).
  const { rows } = await client.query(
    `SELECT r.id, r.order_id, r.currency
       FROM refunds r JOIN merchant_orders o ON o.id = r.order_id
      WHERE o.store_id = $1 AND r.status = 'succeeded'
        AND r.created_at >= $2::date AND r.created_at < ($2::date + interval '1 day')
        AND NOT EXISTS (
          SELECT 1 FROM refunds earlier
           WHERE earlier.order_id = r.order_id AND earlier.status = 'succeeded'
             AND (earlier.created_at, earlier.id) < (r.created_at, r.id)
        )
      ORDER BY r.created_at, r.id`,
    [storeId, date],
  );
  const leaks = [];
  const unknowns = [];
  for (const r of rows) {
    // The PSP's reported fee on this order's capture(s) — the same
    // join computeOrderMargin uses. A fee line with 0 is a known
    // zero (no leak); no line at all is unknown, not zero.
    const { rows: [fees] } = await client.query(
      `SELECT COALESCE(SUM(sl.fee_minor), 0)::int AS total, COUNT(sl.id)::int AS n
         FROM settlement_lines sl
         JOIN payment_events pe ON pe.provider_event_id = sl.ref AND pe.event_type = 'captured'
         JOIN payment_intents pi ON pi.id = pe.payment_intent_id
        WHERE pi.order_id = $1`,
      [r.order_id],
    );
    if (fees.n === 0) {
      unknowns.push({
        leakType: "unrecovered_psp_fee",
        reason: "no_settlement_line_for_capture",
        referenceType: "refund",
        referenceId: r.id,
        detail: "No settlement line reports a fee for this order's capture, so whether the PSP kept a fee on the refunded order is unknown, not zero.",
      });
      continue;
    }
    const fee = Number(fees.total);
    if (fee <= 0) continue;
    leaks.push(await insertLeak(client, {
      orgId, storeId, leakDate: date, leakType: "unrecovered_psp_fee", amountMinor: fee,
      currency: r.currency, referenceType: "refund", referenceId: r.id,
      details: { orderId: r.order_id, captureFeeLines: fees.n },
    }));
  }
  return { leaks, unknowns, diagnostics: { rowsChecked: rows.length } };
}

async function detectZeroConversionAdSpend(client, orgId, storeId, date) {
  const { rows: campaigns } = await client.query(
    "SELECT id FROM ad_campaigns WHERE org_id = $1 AND store_id = $2",
    [orgId, storeId],
  );
  const storeCampaignIds = new Set(campaigns.map((c) => c.id));
  if (storeCampaignIds.size === 0) return { leaks: [], unknowns: [], diagnostics: { rowsChecked: 0 } };
  const report = await getCampaignReport(client, orgId, { from: date, to: nextDate(date) });
  const leaks = [];
  for (const campaign of report.campaigns) {
    if (!storeCampaignIds.has(campaign.campaignId)) continue;
    if (campaign.spendMinor <= 0 || campaign.conversions !== 0) continue;
    leaks.push(await insertLeak(client, {
      orgId, storeId, leakDate: date, leakType: "zero_conversion_ad_spend", amountMinor: campaign.spendMinor,
      currency: campaign.currency, referenceType: "ad_campaign", referenceId: campaign.campaignId,
      details: {
        campaignName: campaign.name,
        platform: campaign.platform,
        impressions: campaign.impressions,
        clicks: campaign.clicks,
        conversions: campaign.conversions,
        revenueMinor: campaign.revenueMinor,
      },
    }));
  }
  return { leaks, unknowns: [], diagnostics: { rowsChecked: report.campaigns.filter((c) => storeCampaignIds.has(c.campaignId)).length } };
}

// --- Thresholds + alerts ---

async function effectiveThreshold(client, orgId, storeId, leakType) {
  const { rows: [row] } = await client.query(
    "SELECT threshold_minor, enabled FROM bi_leak_thresholds WHERE org_id = $1 AND store_id = $2 AND leak_type = $3",
    [orgId, storeId, leakType],
  );
  if (!row) return { thresholdMinor: DEFAULT_LEAK_THRESHOLDS[leakType], source: "default" };
  if (!row.enabled) return { thresholdMinor: null, source: "disabled" };
  return { thresholdMinor: Number(row.threshold_minor), source: "threshold_row" };
}

// One ai_alert per trigger while it stays open — the exact dedupe
// fireRiskAlerts (ai-risk.mjs) uses.
async function fireAlertOnce(client, orgId, trigger, message) {
  const { rows: [existing] } = await client.query(
    "SELECT id FROM ai_alerts WHERE org_id = $1 AND trigger = $2 AND status = 'open' LIMIT 1",
    [orgId, trigger],
  );
  if (existing) return null;
  const { rows: [alert] } = await client.query(
    `INSERT INTO ai_alerts (org_id, trigger, severity, message)
     VALUES ($1, $2, 'high', $3) RETURNING id, trigger, severity, message`,
    [orgId, trigger, message],
  );
  return alert;
}

async function fireThresholdAlerts(client, orgId, storeId, date, currency, leaks, byType) {
  const opened = [];
  const thresholds = {};
  for (const leakType of LEAK_TYPES) {
    thresholds[leakType] = await effectiveThreshold(client, orgId, storeId, leakType);
  }
  for (const leak of leaks) {
    const { thresholdMinor } = thresholds[leak.leakType];
    if (thresholdMinor === null) continue;
    let converted;
    try {
      converted = await convertMinor(client, leak.amountMinor, leak.currency, currency);
    } catch {
      continue; // Unconvertible: cannot be compared to a threshold — it is already in `unknowns`.
    }
    if (converted < thresholdMinor) continue;
    const alert = await fireAlertOnce(
      client, orgId,
      `profit_leak:single:${leak.leakType}:${leak.id}`,
      `Profit leak ${leak.leakType} of ${converted} ${currency} on ${date} crosses its threshold of ${thresholdMinor} ${currency} (leak ${leak.id}).`,
    );
    if (alert) opened.push(alert);
  }
  for (const leakType of LEAK_TYPES) {
    const total = byType[leakType] ?? 0;
    if (total <= 0) continue;
    const { thresholdMinor } = thresholds[leakType];
    if (thresholdMinor === null || total < thresholdMinor) continue;
    const alert = await fireAlertOnce(
      client, orgId,
      `profit_leak:daily:${leakType}:${date}`,
      `Daily profit leaks of type ${leakType} total ${total} ${currency} on ${date}, crossing the threshold of ${thresholdMinor} ${currency}.`,
    );
    if (alert) opened.push(alert);
  }
  return opened;
}

// --- Forecasts ---

function forecastRule(leakType, currency) {
  return `profit_leak_forecast:${leakType}:${currency}`;
}

async function resolveForecasts(client, orgId, storeId, date, currency, byType) {
  const resolved = [];
  const skipped = [];
  for (const leakType of LEAK_TYPES) {
    const { rows } = await client.query(
      `SELECT * FROM ai_predictions WHERE org_id = $1 AND subject_type = 'forecast' AND rule = $2
        AND status = 'open' AND horizon_at::date = $3::date`,
      [orgId, forecastRule(leakType, currency), date],
    );
    for (const prediction of rows) {
      // Only resolve a forecast made for this store (or store-less).
      if (prediction.store_id !== null && prediction.store_id !== storeId) continue;
      try {
        const actual = await recordActual(client, orgId, prediction.id, {
          actual: { value: byType[leakType] ?? 0, unit: "minor" },
        });
        resolved.push({ leakType, predictionId: prediction.id, actualMinor: byType[leakType] ?? 0, accuracy: actual.accuracy ?? null });
      } catch (err) {
        if (err.code) skipped.push({ leakType, predictionId: prediction.id, reason: err.code, detail: err.message });
        else throw err;
      }
    }
  }
  return { resolved, skipped };
}

async function recordForecasts(client, orgId, storeId, date, currency) {
  const recorded = [];
  const skipped = [];
  const from = addDays(date, -FORECAST_WINDOW_DAYS + 1);
  const { rows } = await client.query(
    `SELECT leak_type, amount_minor, currency FROM bi_profit_leaks
      WHERE org_id = $1 AND store_id = $2 AND leak_date >= $3::date AND leak_date <= $4::date`,
    [orgId, storeId, from, date],
  );
  for (const leakType of LEAK_TYPES) {
    const typeRows = rows.filter((r) => r.leak_type === leakType);
    let total = 0;
    let failed = null;
    for (const r of typeRows) {
      try {
        total += await convertMinor(client, Number(r.amount_minor), r.currency, currency);
      } catch (err) {
        failed = err;
        break;
      }
    }
    if (failed) {
      skipped.push({ leakType, reason: failed.code ?? "conversion_failed", detail: failed.message });
      continue;
    }
    const forecast = Math.round(total / FORECAST_WINDOW_DAYS);
    try {
      const prediction = await recordPrediction(client, orgId, {
        storeId,
        subjectType: "forecast",
        subjectId: null,
        rule: forecastRule(leakType, currency),
        department: FORECAST_DEPARTMENT,
        predicted: { value: forecast, unit: "minor" },
        horizonAt: new Date(`${nextDate(date)}T00:00:00Z`).toISOString(),
        note: `Trailing ${FORECAST_WINDOW_DAYS}-day mean of recorded ${leakType} leaks for the store, including today (days with no recorded leaks count as zero); forecast for ${nextDate(date)} in ${currency}.`,
      });
      recorded.push({ leakType, predictionId: prediction.id, forecastMinor: forecast, horizonDate: nextDate(date) });
    } catch (err) {
      if (err.code) skipped.push({ leakType, reason: err.code, detail: err.message });
      else throw err;
    }
  }
  return { recorded, skipped };
}

// --- Public API ---

// Detect + record leaks for one store on one day, in one reporting
// currency. Idempotent: re-running the same day records nothing
// twice (UNIQUE key) and fires no duplicate alerts. Never
// BEGIN/COMMITs — the caller owns the transaction.
export async function detectProfitLeaks(client, orgId, { storeId, date, currency }) {
  validateDate(date);
  validateCurrency(currency);
  if (!storeId) throw leakError("invalid_store", "storeId is required");
  const { rows: [store] } = await client.query("SELECT id FROM stores WHERE id = $1 AND org_id = $2", [storeId, orgId]);
  if (!store) throw leakError("invalid_store", "no such store in this org");

  const allLeaks = [];
  const unknowns = [
    // supplier_cost_drift has no data source at all (see the module
    // header): no offer history, no cost recorded at placement.
    {
      leakType: "supplier_cost_drift",
      reason: "no_cost_history",
      referenceType: null,
      referenceId: null,
      detail: "No supplier_offers history exists and order lines record no cost at placement (price_quotes carry the selling price only), so a cost drift cannot be measured from real rows.",
    },
  ];
  const diagnostics = {};

  const detectors = [
    ["refund", detectRefunds],
    ["chargeback", detectChargebacks],
    ["below_floor_discount", detectBelowFloorDiscounts],
    ["unrecovered_psp_fee", detectUnrecoveredPspFees],
    ["zero_conversion_ad_spend", detectZeroConversionAdSpend],
  ];
  for (const [type, detect] of detectors) {
    const { leaks, unknowns: typeUnknowns, diagnostics: typeDiagnostics } = await detect(client, orgId, storeId, date);
    allLeaks.push(...leaks);
    unknowns.push(...typeUnknowns);
    diagnostics[type] = typeDiagnostics;
  }

  // Totals in the reporting currency. A leak whose currency cannot
  // be converted stays recorded (in its own currency) but leaves
  // the totals — it is listed in `unknowns`, never guessed.
  const byType = {};
  for (const leakType of LEAK_TYPES) byType[leakType] = 0;
  for (const leak of allLeaks) {
    try {
      byType[leak.leakType] += await convertMinor(client, leak.amountMinor, leak.currency, currency);
    } catch (err) {
      unknowns.push({
        leakType: leak.leakType,
        reason: err.code ?? "conversion_failed",
        referenceType: leak.referenceType,
        referenceId: leak.referenceId,
        detail: `Recorded in ${leak.currency} but cannot be converted to ${currency}: ${err.message}`,
      });
    }
  }
  const totalMinor = Object.values(byType).reduce((s, v) => s + v, 0);

  const alerts = await fireThresholdAlerts(client, orgId, storeId, date, currency, allLeaks, byType);

  // Forecasts: resolve yesterday's forecast for today, then
  // forecast tomorrow. Best-effort per type — a forecast failure
  // never loses a leak. Domain errors are reported as skipped;
  // unexpected errors still throw.
  const forecastResolution = await resolveForecasts(client, orgId, storeId, date, currency, byType);
  const forecastRecording = await recordForecasts(client, orgId, storeId, date, currency);
  const predictions = {
    resolved: forecastResolution.resolved,
    recorded: forecastRecording.recorded,
    skipped: [...forecastResolution.skipped, ...forecastRecording.skipped],
  };

  return { leaks: allLeaks, totalMinor, byType, unknowns, alerts, predictions, diagnostics };
}

export async function listLeaks(client, orgId, { storeId = null, from = null, to = null, leakType = null, status = null } = {}) {
  if (leakType !== null && !LEAK_TYPES.includes(leakType)) throw leakError("invalid_leak_type", `unknown leak type: ${leakType}`);
  if (status !== null && !LEAK_STATUSES.includes(status)) throw leakError("invalid_status", `unknown leak status: ${status}`);
  if (from !== null) validateDate(from);
  if (to !== null) validateDate(to);
  const conditions = ["org_id = $1"];
  const params = [orgId];
  if (storeId !== null) { params.push(storeId); conditions.push(`store_id = $${params.length}`); }
  if (from !== null) { params.push(from); conditions.push(`leak_date >= $${params.length}::date`); }
  if (to !== null) { params.push(to); conditions.push(`leak_date <= $${params.length}::date`); }
  if (leakType !== null) { params.push(leakType); conditions.push(`leak_type = $${params.length}`); }
  if (status !== null) { params.push(status); conditions.push(`status = $${params.length}`); }
  const { rows } = await client.query(
    `SELECT * FROM bi_profit_leaks WHERE ${conditions.join(" AND ")} ORDER BY leak_date DESC, created_at DESC`,
    params,
  );
  return rows.map(normalizeLeak);
}

// Status machine via the state_transitions table (the same check
// walkMachine in ai-manager.mjs performs, without importing its
// heavy supplier-adapter chain). Anything outside
// detected -> acknowledged / resolved and acknowledged -> resolved
// throws a .code error.
async function transitionLeak(client, orgId, leakId, to) {
  const { rows: [leak] } = await client.query(
    "SELECT id, status FROM bi_profit_leaks WHERE id = $1 AND org_id = $2",
    [leakId, orgId],
  );
  if (!leak) throw leakError("leak_not_found", "no such profit leak in this org");
  const { rows: [edge] } = await client.query(
    "SELECT 1 AS ok FROM state_transitions WHERE entity = 'bi_profit_leaks' AND from_status IS NOT DISTINCT FROM $1 AND to_status = $2",
    [leak.status, to],
  );
  if (!edge) throw leakError("invalid_transition", `profit leak cannot move from ${leak.status} to ${to}`);
  const { rows: [updated] } = await client.query(
    "UPDATE bi_profit_leaks SET status = $1, updated_at = now() WHERE id = $2 RETURNING *",
    [to, leakId],
  );
  return normalizeLeak(updated);
}

export async function acknowledgeLeak(client, orgId, leakId) {
  return transitionLeak(client, orgId, leakId, "acknowledged");
}

export async function resolveLeak(client, orgId, leakId) {
  return transitionLeak(client, orgId, leakId, "resolved");
}

export async function listLeakThresholds(client, orgId, { storeId = null } = {}) {
  const conditions = ["org_id = $1"];
  const params = [orgId];
  if (storeId !== null) { params.push(storeId); conditions.push(`store_id = $${params.length}`); }
  const { rows } = await client.query(
    `SELECT * FROM bi_leak_thresholds WHERE ${conditions.join(" AND ")} ORDER BY leak_type`,
    params,
  );
  return rows.map(normalizeThreshold);
}

export async function setLeakThreshold(client, orgId, { storeId, leakType, thresholdMinor, enabled = true }) {
  if (!storeId) throw leakError("invalid_store", "storeId is required");
  if (!LEAK_TYPES.includes(leakType)) throw leakError("invalid_leak_type", `unknown leak type: ${leakType}`);
  if (!Number.isInteger(thresholdMinor) || thresholdMinor < 0) {
    throw leakError("invalid_threshold", "thresholdMinor must be an integer >= 0");
  }
  if (typeof enabled !== "boolean") throw leakError("invalid_threshold", "enabled must be a boolean");
  const { rows: [store] } = await client.query("SELECT id FROM stores WHERE id = $1 AND org_id = $2", [storeId, orgId]);
  if (!store) throw leakError("invalid_store", "no such store in this org");
  const { rows: [row] } = await client.query(
    `INSERT INTO bi_leak_thresholds (org_id, store_id, leak_type, threshold_minor, enabled)
     VALUES ($1, $2, $3, $4, $5)
     ON CONFLICT (org_id, store_id, leak_type) DO UPDATE
       SET threshold_minor = EXCLUDED.threshold_minor, enabled = EXCLUDED.enabled, updated_at = now()
     RETURNING *`,
    [orgId, storeId, leakType, thresholdMinor, enabled],
  );
  return normalizeThreshold(row);
}
