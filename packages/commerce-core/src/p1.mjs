// @botsteam-commerce/commerce-core — Enterprise P1 growth engines:
// Competitor Intelligence Radar, Predictive Demand Engine, Automated
// Supplier Negotiation, AI Creative Performance Lab, Customer Lifetime
// Value Engine, Cross-Store Optimization.
//
// Honesty rules, same as every other engine in this package:
// - A forecast, a score or a recommendation is computed from recorded
//   rows only. An unknown input is named, never zero-filled silently.
// - A recommendation is a plan, not an action. Money moves only
//   through the owner's approval and the existing gates (margin
//   floor, ad budget cap, verified supplier capability).
// - A machine transition that is not in state_transitions is
//   refused by walkMachine; this module never writes a status
//   directly.

import { walkMachine } from "./ai-manager.mjs";
import { getVariantFloor } from "./b2b.mjs";
import { requireCapability } from "./supplier-capabilities.mjs";
import { recordPrediction, recordActual } from "./ai-evaluation.mjs";
import { MIN_SAMPLES_PER_VARIANT } from "./ai-experiments.mjs";
import { assertStoreBudget, listStoreBudgets } from "./multi-store-part3.mjs";

export const P1_PRICE_MOVE_THRESHOLD_BPS = 500;
export const P1_DEMAND_WINDOW_DAYS = 28;
export const P1_SAFETY_DAYS = 7;
export const P1_CHURN_DAYS = 90;
export const P1_ALLOCATION_WINDOW_DAYS = 30;

const PAID_ORDER_STATUSES = ["paid", "processing", "fulfilled", "delivered", "refunded", "partially_refunded"];

function p1Error(code, message) {
  const err = new Error(message);
  err.code = code;
  return err;
}

async function assertOrgStore(client, orgId, storeId) {
  const { rows } = await client.query(
    "SELECT id FROM stores WHERE id = $1 AND org_id = $2",
    [storeId, orgId],
  );
  if (rows.length === 0) throw p1Error("p1_store_not_found", "no such store in this organization");
  return rows[0];
}

async function assertStoreProduct(client, storeId, productId) {
  const { rows } = await client.query(
    "SELECT id FROM products WHERE id = $1 AND store_id = $2 AND status = 'active'",
    [productId, storeId],
  );
  if (rows.length === 0) throw p1Error("p1_product_not_found", "no such active product in this store");
  return rows[0];
}

async function assertStoreVariant(client, storeId, variantId) {
  const { rows } = await client.query(
    `SELECT v.id FROM product_variants v
      JOIN products p ON p.id = v.product_id
      JOIN stores s ON s.brand_id = p.brand_id
      WHERE v.id = $1 AND s.id = $2 AND v.status = 'active'`,
    [variantId, storeId],
  );
  if (rows.length === 0) throw p1Error("p1_variant_not_found", "no such active variant in this store");
  return rows[0];
}

async function assertStoreSupplier(client, orgId, supplierId) {
  const { rows } = await client.query(
    "SELECT id, adapter FROM suppliers WHERE id = $1 AND org_id = $2",
    [supplierId, orgId],
  );
  if (rows.length === 0) throw p1Error("p1_supplier_not_found", "no such supplier in this organization");
  return rows[0];
}

async function assertOwnerMember(client, orgId, memberId) {
  const { rows } = await client.query(
    "SELECT id FROM organization_members WHERE id = $1 AND org_id = $2 AND role = 'owner'",
    [memberId, orgId],
  );
  if (rows.length === 0) throw p1Error("p1_owner_approval_required", "only an owner member can approve this");
  return rows[0];
}

async function getRow(client, table, orgId, id) {
  const { rows } = await client.query(`SELECT * FROM ${table} WHERE id = $1 AND org_id = $2`, [id, orgId]);
  if (rows.length === 0) throw p1Error("p1_not_found", `no such ${table} row`);
  return rows[0];
}

// --- 5. Competitor Intelligence Radar ---

export async function createCompetitor(client, orgId, storeId, { name, source = "manual", url = null }) {
  await assertOrgStore(client, orgId, storeId);
  if (typeof name !== "string" || name.trim().length === 0 || name.trim().length > 200) {
    throw p1Error("p1_competitor_bad_name", "a competitor needs a name of 1-200 characters");
  }
  if (!["manual", "test", "live"].includes(source)) {
    throw p1Error("p1_competitor_bad_source", "source must be manual, test or live");
  }
  if (source === "live") {
    throw p1Error("p1_live_scraping_needs_approval", "live competitor scraping needs the owner's explicit yes first");
  }
  const { rows: [row] } = await client.query(
    `INSERT INTO p1_competitors (org_id, store_id, name, source, url)
     VALUES ($1, $2, $3, $4, $5) RETURNING *`,
    [orgId, storeId, name.trim(), source, url],
  );
  return row;
}

export async function archiveCompetitor(client, orgId, competitorId) {
  const competitor = await getRow(client, "p1_competitors", orgId, competitorId);
  const { rows: [row] } = await client.query(
    "UPDATE p1_competitors SET status = 'archived', updated_at = now() WHERE id = $1 RETURNING *",
    [competitor.id],
  );
  return row;
}

export async function listCompetitors(client, orgId, storeId) {
  await assertOrgStore(client, orgId, storeId);
  const { rows } = await client.query(
    "SELECT * FROM p1_competitors WHERE org_id = $1 AND store_id = $2 ORDER BY name",
    [orgId, storeId],
  );
  return rows;
}

export async function recordCompetitorPrice(client, orgId, storeId, competitorId, { productId = null, priceMinor, currency, source = "manual", note = null }) {
  await assertOrgStore(client, orgId, storeId);
  const competitor = await getRow(client, "p1_competitors", orgId, competitorId);
  if (competitor.store_id !== storeId) throw p1Error("p1_competitor_wrong_store", "this competitor belongs to another store");
  if (competitor.status !== "active") throw p1Error("p1_competitor_archived", "an archived competitor takes no new observations");
  if (productId) await assertStoreProduct(client, storeId, productId);
  if (!Number.isInteger(priceMinor) || priceMinor < 0) {
    throw p1Error("p1_competitor_bad_price", "an observed price must be a non-negative integer in minor units");
  }
  if (typeof currency !== "string" || currency.length !== 3) {
    throw p1Error("p1_competitor_bad_currency", "currency must be a 3-letter code");
  }
  if (!["manual", "test", "live"].includes(source)) {
    throw p1Error("p1_competitor_bad_source", "source must be manual, test or live");
  }
  if (source === "live") {
    throw p1Error("p1_live_scraping_needs_approval", "live competitor scraping needs the owner's explicit yes first");
  }
  const { rows: [previous] } = await client.query(
    `SELECT * FROM p1_competitor_prices WHERE competitor_id = $1 AND product_id IS NOT DISTINCT FROM $2
      ORDER BY observed_at DESC, created_at DESC LIMIT 1`,
    [competitorId, productId],
  );
  const { rows: [observation] } = await client.query(
    `INSERT INTO p1_competitor_prices (org_id, competitor_id, product_id, observed_price_minor, currency, source, note)
     VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING *`,
    [orgId, competitorId, productId, priceMinor, currency, source, note],
  );
  // The first observation is a baseline, never a move. A move beyond
  // the threshold opens a price event and records the observation as
  // a forecast prediction, so module 2 can grade the Radar.
  if (!previous) return { observation, event: null };
  let deltaBps;
  if (previous.observed_price_minor === 0) {
    deltaBps = priceMinor > 0 ? 10000 : 0;
  } else {
    deltaBps = Math.round(((priceMinor - previous.observed_price_minor) * 10000) / previous.observed_price_minor);
  }
  if (Math.abs(deltaBps) < P1_PRICE_MOVE_THRESHOLD_BPS) return { observation, event: null };
  const prediction = await recordPrediction(client, orgId, {
    storeId,
    subjectType: "radar_rule",
    subjectId: productId ?? competitorId,
    rule: "competitor_price_move",
    department: "ai_ceo",
    predicted: { value: priceMinor, unit: "minor" },
    note: previous.observed_price_minor === 0
      ? "previous observed price was zero, so the move is recorded as 100%"
      : `competitor moved from ${previous.observed_price_minor} to ${priceMinor} (${deltaBps} bps)`,
  });
  const { rows: [event] } = await client.query(
    `INSERT INTO p1_price_events (org_id, store_id, competitor_id, product_id, old_price_minor, new_price_minor, delta_bps, prediction_id)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING *`,
    [orgId, storeId, competitorId, productId, previous.observed_price_minor, priceMinor, deltaBps, prediction.id],
  );
  return { observation, event };
}

export async function listPriceEvents(client, orgId, storeId, { status = null } = {}) {
  await assertOrgStore(client, orgId, storeId);
  const params = [orgId, storeId];
  let where = "org_id = $1 AND store_id = $2";
  if (status) {
    params.push(status);
    where += ` AND status = $${params.length}`;
  }
  const { rows } = await client.query(
    `SELECT * FROM p1_price_events WHERE ${where} ORDER BY created_at DESC LIMIT 50`,
    params,
  );
  return rows;
}

export async function acknowledgePriceEvent(client, orgId, eventId) {
  const event = await getRow(client, "p1_price_events", orgId, eventId);
  await walkMachine(client, "p1_price_events", "p1_price_events", event.id, "acknowledged");
  return getRow(client, "p1_price_events", orgId, eventId);
}

export async function dismissPriceEvent(client, orgId, eventId) {
  const event = await getRow(client, "p1_price_events", orgId, eventId);
  await walkMachine(client, "p1_price_events", "p1_price_events", event.id, "dismissed");
  return getRow(client, "p1_price_events", orgId, eventId);
}

// Grade the Radar's own forecast: the next observation of the same
// competitor + product is the realised price. The accuracy is
// computed by recordActual from the two recorded values.
export async function gradeRadarPrediction(client, orgId, eventId) {
  const event = await getRow(client, "p1_price_events", orgId, eventId);
  if (!event.prediction_id) return { graded: false, reason: "this event carries no prediction" };
  const { rows: [latest] } = await client.query(
    `SELECT * FROM p1_competitor_prices WHERE competitor_id = $1 AND product_id IS NOT DISTINCT FROM $2
      ORDER BY observed_at DESC, created_at DESC LIMIT 1`,
    [event.competitor_id, event.product_id],
  );
  if (!latest || latest.observed_price_minor === event.new_price_minor) {
    return { graded: false, reason: "no newer observation exists to grade against yet" };
  }
  const resolved = await recordActual(client, orgId, event.prediction_id, {
    actual: { value: latest.observed_price_minor, unit: "minor" },
    note: `graded against the next observation (${latest.observed_price_minor})`,
  });
  return { graded: true, prediction: resolved };
}

// --- 6. Predictive Demand Engine ---

async function dailyDemand(client, storeId, variantId, windowDays, now = new Date()) {
  // The window is `windowDays` CALENDAR days: anchor `since` to UTC
  // midnight that many days ago, not to `now - windowDays` (a
  // timestamp). A timestamp start cuts the oldest day whenever
  // `now` is past the seed hour — the noon-seeded sales fell
  // outside the window after 12:00 UTC and the 28-day tests failed
  // with 27/28 (daily rate 0.964…, weekday factor 0.75) while
  // passing before noon. The day buckets below already enumerate
  // calendar days ending yesterday, so midnight is the matching
  // start; today's sales were never in the buckets either way.
  const since = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() - windowDays, 0, 0, 0, 0));
  // Group by the UTC date explicitly: the DB session timezone is
  // not UTC here (ASIA0), and DATE(created_at) in session time
  // would group by the session day. The date is returned as text:
  // node-pg parses a DATE into a Date at local midnight, and
  // .toISOString() on that shifts it back a day in IST — a text
  // 'YYYY-MM-DD' cannot shift.
  const { rows } = await client.query(
    `SELECT DATE(mo.created_at AT TIME ZONE 'UTC')::text AS day, COALESCE(SUM(mol.quantity), 0)::int AS units
       FROM merchant_orders mo
       JOIN merchant_order_lines mol ON mol.order_id = mo.id
      WHERE mo.store_id = $1 AND mol.variant_id = $2 AND mo.status = ANY($3)
        AND mo.created_at >= $4
      GROUP BY DATE(mo.created_at AT TIME ZONE 'UTC')`,
    [storeId, variantId, PAID_ORDER_STATUSES, since.toISOString()],
  );
  const byDay = new Map(rows.map((r) => [r.day, r.units]));
  const days = [];
  for (let i = 0; i < windowDays; i++) {
    const d = new Date(since.getTime() + i * 24 * 3600 * 1000);
    days.push({ date: d.toISOString().slice(0, 10), units: byDay.get(d.toISOString().slice(0, 10)) ?? 0 });
  }
  const totalUnits = days.reduce((sum, d) => sum + d.units, 0);
  const daysWithOrders = days.filter((d) => d.units > 0).length;
  return { days, totalUnits, daysWithOrders, dailyRate: totalUnits / windowDays };
}

export async function generateForecast(client, orgId, storeId, variantId, { horizonDays = 30, now = new Date() } = {}) {
  await assertOrgStore(client, orgId, storeId);
  await assertStoreVariant(client, storeId, variantId);
  if (!Number.isInteger(horizonDays) || horizonDays < 1 || horizonDays > 90) {
    throw p1Error("p1_forecast_bad_horizon", "horizon must be 1-90 days");
  }
  const { days, totalUnits, daysWithOrders, dailyRate } = await dailyDemand(client, storeId, variantId, P1_DEMAND_WINDOW_DAYS, now);
  // Seasonality: the same weekday over the window, against the overall
  // daily rate. With fewer than 2 same-weekday samples there is no
  // seasonality to speak of — the method stays moving_average.
  const weekday = now.getDay();
  const sameWeekday = days.filter((d) => new Date(`${d.date}T00:00:00Z`).getDay() === weekday);
  let method = "moving_average";
  let seasonality = 1;
  if (sameWeekday.length >= 2 && dailyRate > 0) {
    const weekdayRate = sameWeekday.reduce((sum, d) => sum + d.units, 0) / sameWeekday.length;
    seasonality = weekdayRate / dailyRate;
    if (seasonality !== 1) method = "seasonal";
  }
  const forecastUnits = dailyRate * seasonality * horizonDays;
  const confidenceBps = Math.round((daysWithOrders / P1_DEMAND_WINDOW_DAYS) * 10000);
  await client.query(
    "UPDATE p1_demand_forecasts SET status = 'superseded', updated_at = now() WHERE org_id = $1 AND store_id = $2 AND variant_id = $3 AND status = 'active'",
    [orgId, storeId, variantId],
  );
  const { rows: [row] } = await client.query(
    `INSERT INTO p1_demand_forecasts (org_id, store_id, variant_id, horizon_days, forecast_units, daily_rate, confidence_bps, method, inputs)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb) RETURNING *`,
    [orgId, storeId, variantId, horizonDays, forecastUnits, dailyRate, confidenceBps, method, JSON.stringify({
      windowDays: P1_DEMAND_WINDOW_DAYS,
      totalUnits,
      daysWithOrders,
      seasonality: method === "seasonal" ? seasonality : null,
      note: totalUnits === 0 ? "no paid orders in the window — the forecast is zero, not a guess" : null,
    })],
  );
  // Wave 0065 (BI Wave 2): the forecast is a real prediction — one
  // per forecast row (subject_id is the forecast row, so a fresh
  // forecast records a fresh prediction and a re-run never
  // double-records for the same row). Graded by
  // gradeDemandForecast against the units actually sold in the
  // horizon window; a zero forecast records a zero prediction, so
  // it is graded, never skipped.
  await recordPrediction(client, orgId, {
    storeId,
    subjectType: "forecast",
    subjectId: row.id,
    rule: "demand_forecast",
    department: "inventory_manager",
    predicted: { value: forecastUnits, unit: "count", confidence: Math.round(confidenceBps / 100) },
    horizonAt: new Date(now.getTime() + horizonDays * 24 * 3600 * 1000).toISOString(),
    note: `Demand forecast for variant ${variantId} (${method}, ${dailyRate} units/day over ${P1_DEMAND_WINDOW_DAYS} days): ${forecastUnits} units over ${horizonDays} days.`,
  });
  return row;
}

// Grade a demand forecast: the realised demand is the units of
// this variant actually sold (paid orders) between the forecast
// and the end of its horizon window (or `now`, whichever is
// earlier). No open prediction for the forecast — e.g. a forecast
// row seeded before Wave 0065 — grades nothing, and says so.
export async function gradeDemandForecast(client, orgId, forecastId, { now = new Date() } = {}) {
  const forecast = await getRow(client, "p1_demand_forecasts", orgId, forecastId);
  const at = now instanceof Date ? now : new Date(now);
  const { rows: [prediction] } = await client.query(
    `SELECT * FROM ai_predictions WHERE org_id = $1 AND subject_type = 'forecast' AND subject_id = $2 AND rule = 'demand_forecast' AND status = 'open' ORDER BY created_at DESC LIMIT 1`,
    [orgId, forecast.id],
  );
  if (!prediction) return { graded: false, reason: "no open demand_forecast prediction exists for this forecast" };
  const horizonEnd = new Date(new Date(forecast.created_at).getTime() + Number(forecast.horizon_days) * 24 * 3600 * 1000);
  const windowEnd = at < horizonEnd ? at : horizonEnd;
  const { rows: [{ units }] } = await client.query(
    `SELECT COALESCE(SUM(mol.quantity), 0)::int AS units
       FROM merchant_orders mo JOIN merchant_order_lines mol ON mol.order_id = mo.id
      WHERE mo.store_id = $1 AND mol.variant_id = $2 AND mo.status = ANY($3)
        AND mo.created_at >= $4 AND mo.created_at < $5`,
    [forecast.store_id, forecast.variant_id, PAID_ORDER_STATUSES, new Date(forecast.created_at).toISOString(), windowEnd.toISOString()],
  );
  let resolved;
  try {
    resolved = await recordActual(client, orgId, prediction.id, {
      actual: { value: units, unit: "count" },
      note: `realised ${units} unit(s) sold from ${new Date(forecast.created_at).toISOString().slice(0, 10)} to ${windowEnd.toISOString().slice(0, 10)}`,
    });
  } catch (err) {
    if (err.code === "prediction_not_open") return { graded: false, reason: "the prediction was already resolved or expired" };
    throw err;
  }
  return { graded: true, prediction: resolved, realisedUnits: units };
}

export async function listForecasts(client, orgId, storeId, { variantId = null } = {}) {
  await assertOrgStore(client, orgId, storeId);
  const params = [orgId, storeId];
  let where = "org_id = $1 AND store_id = $2";
  if (variantId) {
    params.push(variantId);
    where += ` AND variant_id = $${params.length}`;
  }
  const { rows } = await client.query(
    `SELECT * FROM p1_demand_forecasts WHERE ${where} ORDER BY created_at DESC LIMIT 50`,
    params,
  );
  return rows;
}

// Cash the forecast implies: forecast units x landed cost (primary
// offer cost). A variant with no primary offer has no landed cost —
// its cash is unknown and named, never zero.
export async function cashRequirementForForecast(client, orgId, forecastId) {
  const forecast = await getRow(client, "p1_demand_forecasts", orgId, forecastId);
  const { rows: [offer] } = await client.query(
    `SELECT cost_minor FROM supplier_offers WHERE variant_id = $1 AND is_primary = true ORDER BY created_at DESC LIMIT 1`,
    [forecast.variant_id],
  );
  if (!offer) {
    return { forecastId: forecast.id, cashMinor: null, unknown: "no primary supplier offer, so the landed cost is unknown" };
  }
  return { forecastId: forecast.id, cashMinor: Math.round(Number(forecast.forecast_units) * offer.cost_minor), unknown: null };
}

export async function checkStockouts(client, orgId, storeId, { now = new Date() } = {}) {
  await assertOrgStore(client, orgId, storeId);
  const { rows: variants } = await client.query(
    `SELECT DISTINCT v.id AS variant_id FROM product_variants v
      JOIN products p ON p.id = v.product_id
      JOIN stores s ON s.brand_id = p.brand_id
      WHERE s.id = $1 AND v.status = 'active'`,
    [storeId],
  );
  const warnings = [];
  const skipped = [];
  for (const { variant_id: variantId } of variants) {
    const { dailyRate } = await dailyDemand(client, storeId, variantId, P1_DEMAND_WINDOW_DAYS, now);
    if (dailyRate <= 0) continue;
    const { rows: [stock] } = await client.query(
      `SELECT COUNT(*)::int AS rows, COALESCE(SUM(available_quantity - reserved_quantity), 0)::int AS stock
         FROM inventory_records WHERE variant_id = $1`,
      [variantId],
    );
    // No inventory rows means untracked — and untracked is sellable
    // by the store's standing rule, so a warning would be wrong.
    if (stock.rows === 0) {
      skipped.push({ variantId, reason: "no inventory rows — untracked stock is sellable, so no cover can be computed" });
      continue;
    }
    const daysOfCover = stock.stock / dailyRate;
    const { rows: [offer] } = await client.query(
      `SELECT lead_time_days FROM supplier_offers WHERE variant_id = $1 AND is_primary = true ORDER BY created_at DESC LIMIT 1`,
      [variantId],
    );
    const { rows: [record] } = await client.query(
      "SELECT lead_time_days FROM inventory_records WHERE variant_id = $1 AND lead_time_days IS NOT NULL ORDER BY created_at DESC LIMIT 1",
      [variantId],
    );
    const leadTimeDays = offer?.lead_time_days ?? record?.lead_time_days ?? null;
    const threshold = (leadTimeDays ?? 0) + P1_SAFETY_DAYS;
    if (daysOfCover >= threshold) continue;
    const { rows: [existing] } = await client.query(
      "SELECT * FROM p1_stockout_warnings WHERE org_id = $1 AND store_id = $2 AND variant_id = $3 AND status = 'open' ORDER BY created_at DESC LIMIT 1",
      [orgId, storeId, variantId],
    );
    if (existing) {
      warnings.push(existing);
      continue;
    }
    const { rows: [warning] } = await client.query(
      `INSERT INTO p1_stockout_warnings (org_id, store_id, variant_id, days_of_cover, lead_time_days)
       VALUES ($1, $2, $3, $4, $5) RETURNING *`,
      [orgId, storeId, variantId, daysOfCover, leadTimeDays],
    );
    warnings.push(warning);
  }
  return { warnings, skipped };
}

export async function listStockoutWarnings(client, orgId, storeId, { status = null } = {}) {
  await assertOrgStore(client, orgId, storeId);
  const params = [orgId, storeId];
  let where = "org_id = $1 AND store_id = $2";
  if (status) {
    params.push(status);
    where += ` AND status = $${params.length}`;
  }
  const { rows } = await client.query(
    `SELECT * FROM p1_stockout_warnings WHERE ${where} ORDER BY created_at DESC LIMIT 50`,
    params,
  );
  return rows;
}

export async function acknowledgeStockoutWarning(client, orgId, warningId) {
  const warning = await getRow(client, "p1_stockout_warnings", orgId, warningId);
  await walkMachine(client, "p1_stockout_warnings", "p1_stockout_warnings", warning.id, "acknowledged");
  return getRow(client, "p1_stockout_warnings", orgId, warningId);
}

export async function resolveStockoutWarning(client, orgId, warningId) {
  const warning = await getRow(client, "p1_stockout_warnings", orgId, warningId);
  await walkMachine(client, "p1_stockout_warnings", "p1_stockout_warnings", warning.id, "resolved");
  return getRow(client, "p1_stockout_warnings", orgId, warningId);
}

// --- 7. Automated Supplier Negotiation ---

export async function createNegotiation(client, orgId, supplierId, { variantId = null, channel = "manual" }) {
  const supplier = await assertStoreSupplier(client, orgId, supplierId);
  if (variantId) {
    const { rows } = await client.query(
      "SELECT id FROM product_variants WHERE id = $1 AND status = 'active'",
      [variantId],
    );
    if (rows.length === 0) throw p1Error("p1_variant_not_found", "no such active variant");
  }
  if (!["adapter", "email", "manual"].includes(channel)) {
    throw p1Error("p1_negotiation_bad_channel", "channel must be adapter, email or manual");
  }
  if (channel === "adapter") {
    // The adapter channel is gated on the supplier adapter's verified
    // capabilities — the same rule as place_supplier_order.
    await requireCapability(client, orgId, { supplierId: supplier.id, capability: "create_order" });
  }
  const { rows: [row] } = await client.query(
    `INSERT INTO p1_negotiations (org_id, supplier_id, variant_id, channel)
     VALUES ($1, $2, $3, $4) RETURNING *`,
    [orgId, supplierId, variantId, channel],
  );
  return row;
}

async function recordNegotiationStep(client, orgId, negotiationId, actor, message, terms = null) {
  const { rows: [row] } = await client.query(
    `INSERT INTO p1_negotiation_steps (org_id, negotiation_id, actor, message, terms)
     VALUES ($1, $2, $3, $4, $5::jsonb) RETURNING *`,
    [orgId, negotiationId, actor, message, terms ? JSON.stringify(terms) : null],
  );
  return row;
}

export async function listNegotiations(client, orgId, { supplierId = null, status = null } = {}) {
  const params = [orgId];
  let where = "org_id = $1";
  if (supplierId) {
    params.push(supplierId);
    where += ` AND supplier_id = $${params.length}`;
  }
  if (status) {
    params.push(status);
    where += ` AND status = $${params.length}`;
  }
  const { rows } = await client.query(
    `SELECT * FROM p1_negotiations WHERE ${where} ORDER BY created_at DESC LIMIT 50`,
    params,
  );
  return rows;
}

export async function listNegotiationSteps(client, orgId, negotiationId) {
  const negotiation = await getRow(client, "p1_negotiations", orgId, negotiationId);
  const { rows } = await client.query(
    "SELECT * FROM p1_negotiation_steps WHERE negotiation_id = $1 ORDER BY created_at",
    [negotiation.id],
  );
  return rows;
}

function validateTerms(terms) {
  if (typeof terms !== "object" || terms === null || Array.isArray(terms)) {
    throw p1Error("p1_negotiation_bad_terms", "terms must be an object");
  }
  if (terms.target_price_minor !== undefined && (!Number.isInteger(terms.target_price_minor) || terms.target_price_minor < 0)) {
    throw p1Error("p1_negotiation_bad_terms", "target_price_minor must be a non-negative integer");
  }
  if (terms.discount_bps !== undefined && (!Number.isInteger(terms.discount_bps) || terms.discount_bps < 0 || terms.discount_bps > 10000)) {
    throw p1Error("p1_negotiation_bad_terms", "discount_bps must be 0-10000");
  }
  if (terms.volume !== undefined && (!Number.isInteger(terms.volume) || terms.volume < 1)) {
    throw p1Error("p1_negotiation_bad_terms", "volume must be a positive integer");
  }
  return terms;
}

export async function proposeTerms(client, orgId, negotiationId, { actor = "owner", message, terms }) {
  const negotiation = await getRow(client, "p1_negotiations", orgId, negotiationId);
  if (negotiation.status !== "draft") {
    throw p1Error("p1_negotiation_wrong_status", `only a draft negotiation can be proposed (this one is ${negotiation.status})`);
  }
  if (!["owner", "ai_ceo"].includes(actor)) {
    throw p1Error("p1_negotiation_bad_actor", "a proposal comes from the owner or the AI CEO");
  }
  if (typeof message !== "string" || message.trim().length === 0) {
    throw p1Error("p1_negotiation_bad_message", "a proposal needs a message");
  }
  const cleanTerms = validateTerms(terms);
  await recordNegotiationStep(client, orgId, negotiation.id, actor, message.trim(), cleanTerms);
  await client.query(
    "UPDATE p1_negotiations SET terms = $1::jsonb, updated_at = now() WHERE id = $2",
    [JSON.stringify(cleanTerms), negotiation.id],
  );
  await walkMachine(client, "p1_negotiations", "p1_negotiations", negotiation.id, "proposed");
  return getRow(client, "p1_negotiations", orgId, negotiationId);
}

export async function counterTerms(client, orgId, negotiationId, { actor, message, terms }) {
  const negotiation = await getRow(client, "p1_negotiations", orgId, negotiationId);
  if (negotiation.status !== "proposed") {
    throw p1Error("p1_negotiation_wrong_status", `only a proposed negotiation can be countered (this one is ${negotiation.status})`);
  }
  if (!["owner", "ai_ceo", "supplier"].includes(actor)) {
    throw p1Error("p1_negotiation_bad_actor", "a counter-offer comes from the owner, the AI CEO or the supplier");
  }
  if (typeof message !== "string" || message.trim().length === 0) {
    throw p1Error("p1_negotiation_bad_message", "a counter-offer needs a message");
  }
  const cleanTerms = validateTerms(terms);
  await recordNegotiationStep(client, orgId, negotiation.id, actor, message.trim(), cleanTerms);
  // A counter-offer is a step, not a status — the negotiation stays
  // 'proposed' while the terms move.
  await client.query(
    "UPDATE p1_negotiations SET terms = $1::jsonb, updated_at = now() WHERE id = $2",
    [JSON.stringify(cleanTerms), negotiation.id],
  );
  return getRow(client, "p1_negotiations", orgId, negotiationId);
}

export async function acceptNegotiation(client, orgId, negotiationId, { approvedByMemberId, message = "Terms accepted." }) {
  const negotiation = await getRow(client, "p1_negotiations", orgId, negotiationId);
  if (negotiation.status !== "proposed") {
    throw p1Error("p1_negotiation_wrong_status", `only a proposed negotiation can be accepted (this one is ${negotiation.status})`);
  }
  await assertOwnerMember(client, orgId, approvedByMemberId);
  const terms = negotiation.terms ?? {};
  if (negotiation.variant_id && Number.isInteger(terms.target_price_minor)) {
    const { floorPriceMinor } = await getVariantFloor(client, orgId, negotiation.variant_id);
    if (floorPriceMinor !== null && terms.target_price_minor < floorPriceMinor) {
      throw p1Error("p1_negotiation_below_floor", `the target price ${terms.target_price_minor} is below the variant margin floor ${floorPriceMinor}`);
    }
  }
  await recordNegotiationStep(client, orgId, negotiation.id, "owner", message, terms);
  await client.query(
    "UPDATE p1_negotiations SET approved_by = $1, updated_at = now() WHERE id = $2",
    [approvedByMemberId, negotiation.id],
  );
  await walkMachine(client, "p1_negotiations", "p1_negotiations", negotiation.id, "accepted");
  return getRow(client, "p1_negotiations", orgId, negotiationId);
}

export async function rejectNegotiation(client, orgId, negotiationId, { message = "Terms rejected." }) {
  const negotiation = await getRow(client, "p1_negotiations", orgId, negotiationId);
  if (negotiation.status !== "proposed") {
    throw p1Error("p1_negotiation_wrong_status", `only a proposed negotiation can be rejected (this one is ${negotiation.status})`);
  }
  await recordNegotiationStep(client, orgId, negotiation.id, "owner", message, negotiation.terms ?? {});
  await walkMachine(client, "p1_negotiations", "p1_negotiations", negotiation.id, "rejected");
  return getRow(client, "p1_negotiations", orgId, negotiationId);
}

export async function expireNegotiation(client, orgId, negotiationId) {
  const negotiation = await getRow(client, "p1_negotiations", orgId, negotiationId);
  await walkMachine(client, "p1_negotiations", "p1_negotiations", negotiation.id, "expired");
  return getRow(client, "p1_negotiations", orgId, negotiationId);
}

// --- 8. AI Creative Performance Lab ---

export async function createCreative(client, orgId, storeId, { kind, name }) {
  await assertOrgStore(client, orgId, storeId);
  if (!["ad", "landing"].includes(kind)) {
    throw p1Error("p1_creative_bad_kind", "kind must be ad or landing");
  }
  if (typeof name !== "string" || name.trim().length === 0 || name.trim().length > 200) {
    throw p1Error("p1_creative_bad_name", "a creative needs a name of 1-200 characters");
  }
  const { rows: [row] } = await client.query(
    `INSERT INTO p1_creatives (org_id, store_id, kind, name) VALUES ($1, $2, $3, $4) RETURNING *`,
    [orgId, storeId, kind, name.trim()],
  );
  return row;
}

export async function addCreativeVariant(client, orgId, creativeId, { name, content = {} }) {
  const creative = await getRow(client, "p1_creatives", orgId, creativeId);
  if (typeof name !== "string" || name.trim().length === 0 || name.trim().length > 200) {
    throw p1Error("p1_creative_bad_name", "a variant needs a name of 1-200 characters");
  }
  if (typeof content !== "object" || content === null || Array.isArray(content)) {
    throw p1Error("p1_creative_bad_content", "variant content must be an object");
  }
  const { rows: [row] } = await client.query(
    `INSERT INTO p1_creative_variants (org_id, creative_id, name, content)
     VALUES ($1, $2, $3, $4::jsonb) RETURNING *`,
    [orgId, creative.id, name.trim(), JSON.stringify(content)],
  );
  return row;
}

export async function recordCreativeResult(client, orgId, variantId, { impressions, clicks, conversions, spendMinor, periodStart, periodEnd }) {
  const variant = await getRow(client, "p1_creative_variants", orgId, variantId);
  for (const [key, value] of [["impressions", impressions], ["clicks", clicks], ["conversions", conversions], ["spendMinor", spendMinor]]) {
    if (!Number.isInteger(value) || value < 0) throw p1Error("p1_creative_bad_result", `${key} must be a non-negative integer`);
  }
  if (conversions > clicks || clicks > impressions) {
    throw p1Error("p1_creative_bad_result", "conversions cannot exceed clicks, and clicks cannot exceed impressions");
  }
  const { rows: [row] } = await client.query(
    `INSERT INTO p1_creative_results (org_id, variant_id, impressions, clicks, conversions, spend_minor, period_start, period_end)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
     ON CONFLICT (variant_id, period_start, period_end) DO UPDATE
       SET impressions = EXCLUDED.impressions, clicks = EXCLUDED.clicks,
           conversions = EXCLUDED.conversions, spend_minor = EXCLUDED.spend_minor
     RETURNING *`,
    [orgId, variant.id, impressions, clicks, conversions, spendMinor, periodStart, periodEnd],
  );
  return row;
}

export async function listCreatives(client, orgId, storeId, { kind = null } = {}) {
  await assertOrgStore(client, orgId, storeId);
  const params = [orgId, storeId];
  let where = "org_id = $1 AND store_id = $2";
  if (kind) {
    params.push(kind);
    where += ` AND kind = $${params.length}`;
  }
  const { rows } = await client.query(
    `SELECT * FROM p1_creatives WHERE ${where} ORDER BY created_at DESC LIMIT 50`,
    params,
  );
  return rows;
}

export async function listCreativeVariants(client, orgId, creativeId) {
  const creative = await getRow(client, "p1_creatives", orgId, creativeId);
  const { rows } = await client.query(
    `SELECT v.*,
            COALESCE(SUM(r.impressions), 0)::int AS impressions,
            COALESCE(SUM(r.clicks), 0)::int AS clicks,
            COALESCE(SUM(r.conversions), 0)::int AS conversions,
            COALESCE(SUM(r.spend_minor), 0)::int AS spend_minor
       FROM p1_creative_variants v
       LEFT JOIN p1_creative_results r ON r.variant_id = v.id
      WHERE v.creative_id = $1
      GROUP BY v.id ORDER BY v.created_at`,
    [creative.id],
  );
  return rows;
}

// A winner needs MIN_SAMPLES_PER_VARIANT (100) impressions on every
// variant it is compared against — the same rule as the
// Experimentation Lab. Fewer samples is "too few", never a winner.
export async function pickCreativeWinner(client, orgId, creativeId) {
  const creative = await getRow(client, "p1_creatives", orgId, creativeId);
  const variants = await listCreativeVariants(client, orgId, creative.id);
  const eligible = variants.filter((v) => v.impressions >= MIN_SAMPLES_PER_VARIANT);
  if (eligible.length < 2) {
    return {
      winner: null,
      reason: `only ${eligible.length} variant(s) have ${MIN_SAMPLES_PER_VARIANT}+ impressions — too few samples for a winner`,
      table: variants.map((v) => ({ id: v.id, name: v.name, impressions: v.impressions, conversions: v.conversions })),
    };
  }
  const ranked = eligible
    .map((v) => ({ ...v, rate: v.impressions > 0 ? v.conversions / v.impressions : 0 }))
    .sort((a, b) => b.rate - a.rate || b.conversions - a.conversions || (a.created_at < b.created_at ? -1 : 1));
  // Wave 0065 (BI Wave 2): the winner is a real prediction — the
  // winning variant's conversion rate, in percent, graded later by
  // gradeCreativeWinner against a LATER measurement period, never
  // the totals that picked it. One open prediction per creative +
  // rule: a re-pick returns the existing open prediction, never a
  // duplicate. The winner variant id rides in the note (the
  // prediction value shape has no field for it); gradeCreativeWinner
  // parses `winner_variant_id=<uuid>` back out.
  const winnerRatePercent = Math.round(ranked[0].rate * 10000) / 100;
  const runnerUpRatePercent = Math.round(ranked[1].rate * 10000) / 100;
  await recordPrediction(client, orgId, {
    storeId: creative.store_id,
    subjectType: "experiment",
    subjectId: creative.id,
    rule: "creative_winner",
    department: "creative_studio",
    predicted: { value: winnerRatePercent, unit: "percent" },
    horizonAt: new Date(Date.now() + 30 * 24 * 3600 * 1000).toISOString(),
    note: `winner_variant_id=${ranked[0].id} Winner ${ranked[0].name}: ${winnerRatePercent}% conversion (${ranked[0].conversions}/${ranked[0].impressions}) vs runner-up ${ranked[1].name} ${runnerUpRatePercent}% — ${eligible.length} variants with ${MIN_SAMPLES_PER_VARIANT}+ impressions. Grade against a later measurement period, never the totals above.`,
  });
  return {
    winner: ranked[0],
    reason: `highest conversion rate (${(ranked[0].rate * 100).toFixed(2)}%) among ${eligible.length} variants with ${MIN_SAMPLES_PER_VARIANT}+ impressions`,
    table: ranked.map((v) => ({ id: v.id, name: v.name, impressions: v.impressions, conversions: v.conversions, rate: v.rate })),
  };
}

// Grade a creative winner: the winning variant's conversion rate
// over the given LATER measurement period (period_start /
// period_end, DATEs). The period must end after the prediction was
// recorded, and the winner needs at least one impression in it —
// otherwise there is nothing to grade yet, and the function says
// so instead of grading against the totals that picked the winner.
export async function gradeCreativeWinner(client, orgId, creativeId, { periodStart, periodEnd } = {}) {
  const creative = await getRow(client, "p1_creatives", orgId, creativeId);
  if (!periodStart || !periodEnd) {
    return { graded: false, reason: "a later measurement period (period_start / period_end) is required — the winner is graded against new results, never the totals that picked it" };
  }
  const { rows: [prediction] } = await client.query(
    `SELECT * FROM ai_predictions WHERE org_id = $1 AND subject_type = 'experiment' AND subject_id = $2 AND rule = 'creative_winner' AND status = 'open' ORDER BY created_at DESC LIMIT 1`,
    [orgId, creative.id],
  );
  if (!prediction) return { graded: false, reason: "no open creative_winner prediction exists for this creative" };
  if (new Date(periodEnd) <= new Date(prediction.created_at)) {
    return { graded: false, reason: "the measurement period must end after the prediction was recorded" };
  }
  const match = /winner_variant_id=([0-9a-f-]{36})/.exec(prediction.note ?? "");
  if (!match) return { graded: false, reason: "the prediction does not name its winning variant" };
  const winnerVariantId = match[1];
  const { rows: [totals] } = await client.query(
    `SELECT COALESCE(SUM(impressions), 0)::int AS impressions, COALESCE(SUM(conversions), 0)::int AS conversions
       FROM p1_creative_results WHERE variant_id = $1 AND period_start >= $2::date AND period_end <= $3::date`,
    [winnerVariantId, periodStart, periodEnd],
  );
  if (totals.impressions <= 0) {
    return { graded: false, reason: "no impressions for the winning variant in the measurement period yet" };
  }
  const actualRatePercent = Math.round((totals.conversions / totals.impressions) * 10000) / 100;
  let resolved;
  try {
    resolved = await recordActual(client, orgId, prediction.id, {
      actual: { value: actualRatePercent, unit: "percent" },
      note: `winner ${winnerVariantId}: ${actualRatePercent}% conversion (${totals.conversions}/${totals.impressions}) in ${periodStart}..${periodEnd}`,
    });
  } catch (err) {
    if (err.code === "prediction_not_open") return { graded: false, reason: "the prediction was already resolved or expired" };
    throw err;
  }
  return { graded: true, prediction: resolved, actualRatePercent };
}

export async function approveCreative(client, orgId, creativeId) {
  const creative = await getRow(client, "p1_creatives", orgId, creativeId);
  const { rows: [row] } = await client.query(
    "UPDATE p1_creatives SET owner_approved = true, updated_at = now() WHERE id = $1 RETURNING *",
    [creative.id],
  );
  return row;
}

export async function activateCreative(client, orgId, creativeId) {
  const creative = await getRow(client, "p1_creatives", orgId, creativeId);
  if (!["draft", "paused"].includes(creative.status)) {
    throw p1Error("p1_creative_wrong_status", `only a draft or paused creative can be activated (this one is ${creative.status})`);
  }
  if (!creative.owner_approved) {
    throw p1Error("p1_creative_needs_owner_approval", "a creative spends only after the owner approves it");
  }
  // A creative never spends without the ad budget cap.
  const budgets = await listStoreBudgets(client, orgId, creative.store_id);
  const activeAdBudget = budgets.find((b) => b.channel === "ads" && b.status === "active");
  if (!activeAdBudget) {
    throw p1Error("p1_creative_no_ad_budget", "no active ads budget exists for this store — set one before activating a creative");
  }
  await assertStoreBudget(client, orgId, creative.store_id, "ads");
  await walkMachine(client, "p1_creatives", "p1_creatives", creative.id, "active");
  return getRow(client, "p1_creatives", orgId, creativeId);
}

export async function pauseCreative(client, orgId, creativeId) {
  const creative = await getRow(client, "p1_creatives", orgId, creativeId);
  await walkMachine(client, "p1_creatives", "p1_creatives", creative.id, "paused");
  return getRow(client, "p1_creatives", orgId, creativeId);
}

export async function archiveCreative(client, orgId, creativeId) {
  const creative = await getRow(client, "p1_creatives", orgId, creativeId);
  await walkMachine(client, "p1_creatives", "p1_creatives", creative.id, "archived");
  return getRow(client, "p1_creatives", orgId, creativeId);
}

// --- 9. Customer Lifetime Value Engine ---

export async function computeCohorts(client, orgId, storeId, { now = new Date() } = {}) {
  await assertOrgStore(client, orgId, storeId);
  const churnCutoff = new Date(now.getTime() - P1_CHURN_DAYS * 24 * 3600 * 1000);
  // merchant_orders has no org_id column — the org is reached through
  // the store, so the query is scoped by store only.
  const { rows: scoped } = await client.query(
    `SELECT customer_id, MIN(created_at) AS first_order_at, MAX(created_at) AS last_order_at,
            COUNT(*)::int AS orders, SUM(total_minor)::int AS revenue
       FROM merchant_orders
      WHERE store_id = $1 AND status = ANY($2) AND customer_id IS NOT NULL
      GROUP BY customer_id`,
    [storeId, PAID_ORDER_STATUSES],
  );
  const cohorts = new Map();
  for (const row of scoped) {
    const key = row.first_order_at.toISOString().slice(0, 7);
    const entry = cohorts.get(key) ?? { customers: 0, revenue: 0, churned: 0 };
    entry.customers += 1;
    entry.revenue += row.revenue;
    if (new Date(row.last_order_at) < churnCutoff) entry.churned += 1;
    cohorts.set(key, entry);
  }
  const saved = [];
  for (const [cohortKey, entry] of [...cohorts.entries()].sort()) {
    const avgClv = entry.customers > 0 ? Math.round(entry.revenue / entry.customers) : 0;
    const churnBps = entry.customers > 0 ? Math.round((entry.churned / entry.customers) * 10000) : 0;
    const { rows: [savedRow] } = await client.query(
      `INSERT INTO p1_clv_cohorts (org_id, store_id, cohort_key, customers_count, total_revenue_minor, avg_clv_minor, churn_rate_bps, computed_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
       ON CONFLICT (org_id, store_id, cohort_key) DO UPDATE
         SET customers_count = EXCLUDED.customers_count, total_revenue_minor = EXCLUDED.total_revenue_minor,
             avg_clv_minor = EXCLUDED.avg_clv_minor, churn_rate_bps = EXCLUDED.churn_rate_bps,
             computed_at = EXCLUDED.computed_at
       RETURNING *`,
      [orgId, storeId, cohortKey, entry.customers, entry.revenue, avgClv, churnBps, now.toISOString()],
    );
    // Wave 0065 (BI Wave 2): the cohort's average CLV is a real
    // prediction — one per cohort row, graded by gradeClvCohort
    // against the average recomputed later (new orders move it).
    // One open prediction per cohort + rule: a recompute returns
    // the existing open prediction, never a duplicate.
    await recordPrediction(client, orgId, {
      storeId,
      subjectType: "forecast",
      subjectId: savedRow.id,
      rule: "clv_forecast",
      department: "finance_manager",
      predicted: { value: avgClv, unit: "minor" },
      horizonAt: new Date(now.getTime() + 30 * 24 * 3600 * 1000).toISOString(),
      note: `Cohort ${cohortKey}: ${entry.customers} customer(s), avg CLV ${avgClv} minor, churn ${churnBps} bps.`,
    });
    saved.push(savedRow);
  }
  return saved;
}

// Grade a CLV cohort: recompute the cohorts (new orders move the
// average), then resolve the cohort's open prediction against the
// recomputed average. No open prediction — e.g. a cohort row
// seeded before Wave 0065 — grades nothing, and says so.
export async function gradeClvCohort(client, orgId, cohortId, { now = new Date() } = {}) {
  const cohort = await getRow(client, "p1_clv_cohorts", orgId, cohortId);
  const at = now instanceof Date ? now : new Date(now);
  const { rows: [prediction] } = await client.query(
    `SELECT * FROM ai_predictions WHERE org_id = $1 AND subject_type = 'forecast' AND subject_id = $2 AND rule = 'clv_forecast' AND status = 'open' ORDER BY created_at DESC LIMIT 1`,
    [orgId, cohort.id],
  );
  if (!prediction) return { graded: false, reason: "no open clv_forecast prediction exists for this cohort" };
  await computeCohorts(client, orgId, cohort.store_id, { now: at });
  const fresh = await getRow(client, "p1_clv_cohorts", orgId, cohortId);
  let resolved;
  try {
    resolved = await recordActual(client, orgId, prediction.id, {
      actual: { value: Number(fresh.avg_clv_minor), unit: "minor" },
      note: `recomputed avg CLV for cohort ${fresh.cohort_key} is ${fresh.avg_clv_minor} minor across ${fresh.customers_count} customer(s)`,
    });
  } catch (err) {
    if (err.code === "prediction_not_open") return { graded: false, reason: "the prediction was already resolved or expired" };
    throw err;
  }
  return { graded: true, prediction: resolved, realisedAvgClvMinor: Number(fresh.avg_clv_minor) };
}

export async function listCohorts(client, orgId, storeId) {
  await assertOrgStore(client, orgId, storeId);
  const { rows } = await client.query(
    "SELECT * FROM p1_clv_cohorts WHERE org_id = $1 AND store_id = $2 ORDER BY cohort_key",
    [orgId, storeId],
  );
  return rows;
}

export async function detectChurnSignals(client, orgId, storeId, { now = new Date() } = {}) {
  await assertOrgStore(client, orgId, storeId);
  const cutoff90 = new Date(now.getTime() - P1_CHURN_DAYS * 24 * 3600 * 1000);
  const cutoff30 = new Date(now.getTime() - 30 * 24 * 3600 * 1000);
  const cutoff60 = new Date(now.getTime() - 60 * 24 * 3600 * 1000);
  const { rows } = await client.query(
    `SELECT customer_id, MAX(created_at) AS last_order_at,
            COALESCE(SUM(CASE WHEN created_at >= $3 THEN total_minor ELSE 0 END), 0)::int AS revenue_30d,
            COALESCE(SUM(CASE WHEN created_at >= $4 AND created_at < $3 THEN total_minor ELSE 0 END), 0)::int AS revenue_prev_30d
       FROM merchant_orders
      WHERE store_id = $1 AND status = ANY($2) AND customer_id IS NOT NULL
      GROUP BY customer_id`,
    [storeId, PAID_ORDER_STATUSES, cutoff30.toISOString(), cutoff60.toISOString()],
  );
  const created = [];
  for (const row of rows) {
    const lastOrder = new Date(row.last_order_at);
    let signal = null;
    let detail = {};
    if (lastOrder < cutoff90) {
      signal = "inactive_90d";
      detail = { lastOrderAt: row.last_order_at, daysSinceLastOrder: Math.floor((now - lastOrder) / (24 * 3600 * 1000)) };
    } else if (row.revenue_prev_30d > 0 && row.revenue_30d < row.revenue_prev_30d / 2) {
      signal = "declining";
      detail = { revenue30d: row.revenue_30d, revenuePrev30d: row.revenue_prev_30d };
    }
    if (!signal) continue;
    const { rows: [saved] } = await client.query(
      `INSERT INTO p1_churn_signals (org_id, store_id, customer_id, signal, detail)
       VALUES ($1, $2, $3, $4, $5::jsonb)
       ON CONFLICT (org_id, store_id, customer_id, signal) DO NOTHING RETURNING *`,
      [orgId, storeId, row.customer_id, signal, JSON.stringify(detail)],
    );
    if (saved) {
      created.push(saved);
      // Wave 0065 (BI Wave 2): the signal is a real prediction —
      // this customer places no paid order in the next 30 days.
      // Graded by gradeChurnSignal against the customer's real
      // orders in that window; an early return order resolves it
      // at once, otherwise the horizon must end first. A
      // re-detection creates no new signal row, so it records no
      // duplicate prediction either.
      await recordPrediction(client, orgId, {
        storeId,
        subjectType: "forecast",
        subjectId: saved.id,
        rule: "churn_signal",
        department: "retention_manager",
        predicted: { outcome: "no_order_next_30d" },
        horizonAt: new Date(now.getTime() + 30 * 24 * 3600 * 1000).toISOString(),
        note: signal === "inactive_90d"
          ? `Churn signal inactive_90d: last order ${detail.daysSinceLastOrder} day(s) ago — predicted no paid order in the next 30 days.`
          : `Churn signal declining: revenue ${detail.revenue30d} minor in the last 30 days vs ${detail.revenuePrev30d} minor in the previous 30 — predicted no paid order in the next 30 days.`,
      });
    }
  }
  return created;
}

// Grade a churn signal: the customer's real paid orders in the
// 30 days after the signal. A return order resolves the prediction
// at once (hit: false — the customer did come back). With no return
// order the horizon must have ended before the prediction resolves
// as a hit — grading early would claim a still-open window is
// finished. No open prediction grades nothing, and says so.
export async function gradeChurnSignal(client, orgId, signalId, { now = new Date() } = {}) {
  const signal = await getRow(client, "p1_churn_signals", orgId, signalId);
  const at = now instanceof Date ? now : new Date(now);
  const { rows: [prediction] } = await client.query(
    `SELECT * FROM ai_predictions WHERE org_id = $1 AND subject_type = 'forecast' AND subject_id = $2 AND rule = 'churn_signal' AND status = 'open' ORDER BY created_at DESC LIMIT 1`,
    [orgId, signal.id],
  );
  if (!prediction) return { graded: false, reason: "no open churn_signal prediction exists for this signal" };
  const horizonEnd = new Date(new Date(signal.created_at).getTime() + 30 * 24 * 3600 * 1000);
  const windowEnd = at < horizonEnd ? at : horizonEnd;
  const { rows: [order] } = await client.query(
    `SELECT id FROM merchant_orders WHERE store_id = $1 AND customer_id = $2 AND status = ANY($3)
       AND created_at >= $4 AND created_at < $5 ORDER BY created_at LIMIT 1`,
    [signal.store_id, signal.customer_id, PAID_ORDER_STATUSES, new Date(signal.created_at).toISOString(), windowEnd.toISOString()],
  );
  const actual = order
    ? { outcome: "ordered", note: "the customer placed a paid order inside the 30-day window — the churn signal was wrong" }
    : at < horizonEnd
      ? null
      : { outcome: "no_order_next_30d", note: "no paid order from the customer in the 30 days after the signal" };
  if (!actual) {
    return { graded: false, reason: "the 30-day horizon has not ended yet and no return order exists so far — grade again after the horizon" };
  }
  let resolved;
  try {
    resolved = await recordActual(client, orgId, prediction.id, {
      actual: { outcome: actual.outcome },
      note: actual.note,
    });
  } catch (err) {
    if (err.code === "prediction_not_open") return { graded: false, reason: "the prediction was already resolved or expired" };
    throw err;
  }
  return { graded: true, prediction: resolved, returned: Boolean(order) };
}

export async function listChurnSignals(client, orgId, storeId, { status = null } = {}) {
  await assertOrgStore(client, orgId, storeId);
  const params = [orgId, storeId];
  let where = "org_id = $1 AND store_id = $2";
  if (status) {
    params.push(status);
    where += ` AND status = $${params.length}`;
  }
  const { rows } = await client.query(
    `SELECT * FROM p1_churn_signals WHERE ${where} ORDER BY created_at DESC LIMIT 50`,
    params,
  );
  return rows;
}

export async function actionChurnSignal(client, orgId, signalId, { retentionEventId = null, offer = null } = {}) {
  const signal = await getRow(client, "p1_churn_signals", orgId, signalId);
  await walkMachine(client, "p1_churn_signals", "p1_churn_signals", signal.id, "actioned");
  // Wave 0063: when a winback offer was sent for this signal, record
  // what was sent (the retention_events row + the offer) in the
  // signal's detail instead of only flipping the status.
  if (retentionEventId !== null || offer !== null) {
    const patch = {};
    if (retentionEventId !== null) patch.retentionEventId = retentionEventId;
    if (offer !== null) patch.offer = offer;
    await client.query(
      "UPDATE p1_churn_signals SET detail = detail || $1::jsonb, updated_at = now() WHERE id = $2",
      [JSON.stringify(patch), signal.id],
    );
  }
  return getRow(client, "p1_churn_signals", orgId, signalId);
}

export async function dismissChurnSignal(client, orgId, signalId) {
  const signal = await getRow(client, "p1_churn_signals", orgId, signalId);
  await walkMachine(client, "p1_churn_signals", "p1_churn_signals", signal.id, "dismissed");
  return getRow(client, "p1_churn_signals", orgId, signalId);
}

// --- 10. Cross-Store Optimization ---

async function storeContribution(client, storeId, windowDays, now = new Date()) {
  const since = new Date(now.getTime() - windowDays * 24 * 3600 * 1000);
  const { rows: [row] } = await client.query(
    `SELECT
       COALESCE(SUM(CASE WHEN so.id IS NOT NULL THEN mol.quantity ELSE 0 END), 0)::int AS "knownUnits",
       COALESCE(SUM(CASE WHEN so.id IS NOT NULL THEN mol.quantity * (mol.unit_price_minor - so.cost_minor) ELSE 0 END), 0)::int AS "knownContribution",
       COALESCE(SUM(CASE WHEN so.id IS NULL THEN mol.quantity ELSE 0 END), 0)::int AS "unknownUnits",
       COUNT(DISTINCT mo.id)::int AS "orders"
       FROM merchant_orders mo
       JOIN merchant_order_lines mol ON mol.order_id = mo.id
       LEFT JOIN supplier_offers so ON so.variant_id = mol.variant_id AND so.is_primary = true
      WHERE mo.store_id = $1 AND mo.status = ANY($2) AND mo.created_at >= $3`,
    [storeId, PAID_ORDER_STATUSES, since.toISOString()],
  );
  return row;
}

export async function scoreStores(client, orgId, { windowDays = P1_ALLOCATION_WINDOW_DAYS, now = new Date() } = {}) {
  const { rows: stores } = await client.query(
    "SELECT id FROM stores WHERE org_id = $1 ORDER BY created_at",
    [orgId],
  );
  const periodEnd = now.toISOString().slice(0, 10);
  const periodStart = new Date(now.getTime() - windowDays * 24 * 3600 * 1000).toISOString().slice(0, 10);
  const saved = [];
  for (const { id: storeId } of stores) {
    const { knownUnits, knownContribution, unknownUnits, orders } = await storeContribution(client, storeId, windowDays, now);
    if (knownUnits <= 0) {
      saved.push({ storeId, score: null, reason: "no paid sales with a known primary offer cost in the window — the score is unknown, never zero" });
      continue;
    }
    const perUnit = Math.round(knownContribution / knownUnits);
    const { rows: [savedRow] } = await client.query(
      `INSERT INTO p1_store_scores (org_id, store_id, period_start, period_end, contribution_per_unit_minor, orders_count)
       VALUES ($1, $2, $3, $4, $5, $6)
       ON CONFLICT (org_id, store_id, period_start, period_end) DO UPDATE
         SET contribution_per_unit_minor = EXCLUDED.contribution_per_unit_minor,
             orders_count = EXCLUDED.orders_count, computed_at = now()
       RETURNING *`,
      [orgId, storeId, periodStart, periodEnd, perUnit, orders],
    );
    saved.push({ ...savedRow, unknownUnits });
  }
  return saved;
}

export async function listStoreScores(client, orgId, storeId) {
  await assertOrgStore(client, orgId, storeId);
  const { rows } = await client.query(
    "SELECT * FROM p1_store_scores WHERE org_id = $1 AND store_id = $2 ORDER BY period_start DESC LIMIT 12",
    [orgId, storeId],
  );
  return rows;
}

async function latestStoreScore(client, orgId, storeId) {
  const { rows: [row] } = await client.query(
    "SELECT * FROM p1_store_scores WHERE org_id = $1 AND store_id = $2 ORDER BY period_start DESC LIMIT 1",
    [orgId, storeId],
  );
  return row ?? null;
}

export async function proposeAllocation(client, orgId, productId, { fromStoreId, toStoreId, units }) {
  if (fromStoreId === toStoreId) {
    throw p1Error("p1_allocation_same_store", "a reallocation needs two different stores");
  }
  await assertOrgStore(client, orgId, fromStoreId);
  await assertOrgStore(client, orgId, toStoreId);
  const { rows: [product] } = await client.query(
    "SELECT id, brand_id FROM products WHERE id = $1",
    [productId],
  );
  if (!product) throw p1Error("p1_product_not_found", "no such product");
  const { rows: [fromStore] } = await client.query("SELECT brand_id FROM stores WHERE id = $1", [fromStoreId]);
  const { rows: [toStore] } = await client.query("SELECT brand_id FROM stores WHERE id = $1", [toStoreId]);
  if (fromStore.brand_id !== product.brand_id || toStore.brand_id !== product.brand_id) {
    throw p1Error("p1_allocation_wrong_brand", "both stores must carry this product's brand");
  }
  if (!Number.isInteger(units) || units < 1) {
    throw p1Error("p1_allocation_bad_units", "units must be a positive integer");
  }
  const fromScore = await latestStoreScore(client, orgId, fromStoreId);
  const toScore = await latestStoreScore(client, orgId, toStoreId);
  if (!fromScore) throw p1Error("p1_allocation_score_unknown", "the source store has no measured contribution score yet — run scoreStores first");
  if (!toScore) throw p1Error("p1_allocation_score_unknown", "the target store has no measured contribution score yet — run scoreStores first");
  const gainPerUnit = toScore.contribution_per_unit_minor - fromScore.contribution_per_unit_minor;
  if (gainPerUnit <= 0) {
    throw p1Error("p1_allocation_not_better", `the target store earns ${toScore.contribution_per_unit_minor} per unit against the source store's ${fromScore.contribution_per_unit_minor} — moving stock there loses money`);
  }
  // The plan must not move units of a variant priced below its floor.
  const { rows: variants } = await client.query(
    "SELECT id, price_minor FROM product_variants WHERE product_id = $1 AND status = 'active'",
    [productId],
  );
  for (const variant of variants) {
    const { floorPriceMinor } = await getVariantFloor(client, orgId, variant.id);
    if (floorPriceMinor !== null && variant.price_minor < floorPriceMinor) {
      throw p1Error("p1_allocation_below_floor", `variant ${variant.id} is priced ${variant.price_minor} below its floor ${floorPriceMinor}`);
    }
  }
  const expected = gainPerUnit * units;
  const { rows: [row] } = await client.query(
    `INSERT INTO p1_allocations (org_id, product_id, from_store_id, to_store_id, units, expected_contribution_minor, plan)
     VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb) RETURNING *`,
    [orgId, productId, fromStoreId, toStoreId, units, expected, JSON.stringify({
      fromContributionPerUnit: fromScore.contribution_per_unit_minor,
      toContributionPerUnit: toScore.contribution_per_unit_minor,
      gainPerUnit,
      note: "a plan, not an action — the owner approves before money moves, and the physical transfer is the owner's action",
    })],
  );
  return row;
}

export async function listAllocations(client, orgId, { status = null } = {}) {
  const params = [orgId];
  let where = "org_id = $1";
  if (status) {
    params.push(status);
    where += ` AND status = $${params.length}`;
  }
  const { rows } = await client.query(
    `SELECT * FROM p1_allocations WHERE ${where} ORDER BY created_at DESC LIMIT 50`,
    params,
  );
  return rows;
}

export async function approveAllocation(client, orgId, allocationId, { approvedByMemberId }) {
  const allocation = await getRow(client, "p1_allocations", orgId, allocationId);
  if (allocation.status !== "proposed") {
    throw p1Error("p1_allocation_wrong_status", `only a proposed allocation can be approved (this one is ${allocation.status})`);
  }
  await assertOwnerMember(client, orgId, approvedByMemberId);
  await client.query(
    "UPDATE p1_allocations SET approved_by = $1, updated_at = now() WHERE id = $2",
    [approvedByMemberId, allocation.id],
  );
  await walkMachine(client, "p1_allocations", "p1_allocations", allocation.id, "approved");
  return getRow(client, "p1_allocations", orgId, allocationId);
}

export async function rejectAllocation(client, orgId, allocationId) {
  const allocation = await getRow(client, "p1_allocations", orgId, allocationId);
  await walkMachine(client, "p1_allocations", "p1_allocations", allocation.id, "rejected");
  return getRow(client, "p1_allocations", orgId, allocationId);
}

export async function executeAllocation(client, orgId, allocationId) {
  const allocation = await getRow(client, "p1_allocations", orgId, allocationId);
  if (allocation.status !== "approved") {
    throw p1Error("p1_allocation_wrong_status", `only an approved allocation can be executed (this one is ${allocation.status})`);
  }
  await walkMachine(client, "p1_allocations", "p1_allocations", allocation.id, "executed");
  return getRow(client, "p1_allocations", orgId, allocationId);
}
