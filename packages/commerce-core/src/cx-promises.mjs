// @botsteam-commerce/commerce-core — Wave 0062, CX reliability:
// Delivery-promise engine (Blueprint §45/§47).
//
// One promised date range per order line, computed at placement
// from the line's supplier offer lead_time_days + the per-country
// transit estimate. The range is an honest estimate, never a
// carrier guarantee: the basis string names the inputs, and an
// unknown lead time or unknown country returns nulls with a named
// reason (`promise_unknown: <reason>`) instead of a guessed range.
//
// The outcome is a recorded fact, never a guess: recordDelivery
// stamps actual_delivered_at + on_time/late from the promised_to
// date, and recomputePromiseOutcomes only ever fires for lines
// whose order now has a delivered fulfilment. There is no machine
// on cx_delivery_promises (outcome is a fact, not a flow).
//
// Conventions: functions take (client, orgId, ...) first, never
// BEGIN/COMMIT, errors are Error objects with a `.code` property.
// Dates are YYYY-MM-DD calendar dates (UTC date parts).

function cxError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

function asDate(value) {
  if (value instanceof Date) return value.toISOString().slice(0, 10);
  return String(value).slice(0, 10);
}

function addDays(date, n) {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

function parsePlacedDate(placedAt) {
  const d = placedAt instanceof Date ? placedAt : new Date(placedAt);
  if (Number.isNaN(d.getTime())) throw cxError("invalid_placed_at", "placedAt must be a Date or an ISO date string");
  return d.toISOString().slice(0, 10);
}

// Transit-day ranges, labelled estimates in the code as well as in
// the rows (every seeded row carries source='seed_estimate').
// These are rough defaults for planning, not carrier guarantees
// and not a delivery promise by themselves.
export const TRANSIT_SEEDS = {
  US: [5, 9],
  GB: [4, 8],
  IN: [3, 7],
  DE: [4, 8],
  AE: [5, 9],
  AU: [7, 12],
  CA: [6, 10],
  SG: [5, 8],
};

function normalizeTransit(row) {
  if (!row) return row;
  return {
    countryCode: row.country_code,
    transitDaysMin: Number(row.transit_days_min),
    transitDaysMax: Number(row.transit_days_max),
    source: row.source,
  };
}

function normalizePromise(row) {
  if (!row) return row;
  return {
    id: row.id,
    orgId: row.org_id,
    storeId: row.store_id,
    orderId: row.order_id,
    merchantOrderLineId: row.merchant_order_line_id,
    supplierId: row.supplier_id,
    promisedFrom: asDate(row.promised_from),
    promisedTo: asDate(row.promised_to),
    basis: row.basis,
    actualDeliveredAt: row.actual_delivered_at,
    outcome: row.outcome,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

/**
 * Seed the honest per-country transit defaults for the org, then
 * return every row. Idempotent: re-running inserts nothing twice
 * (UNIQUE org + country) and returns the same rows.
 */
export async function getOrSeedTransitEstimates(client, orgId) {
  for (const [countryCode, [minDays, maxDays]] of Object.entries(TRANSIT_SEEDS)) {
    await client.query(
      `INSERT INTO cx_transit_estimates (org_id, country_code, transit_days_min, transit_days_max, source)
       VALUES ($1, $2, $3, $4, 'seed_estimate')
       ON CONFLICT (org_id, country_code) DO NOTHING`,
      [orgId, countryCode, minDays, maxDays],
    );
  }
  const { rows } = await client.query(
    "SELECT * FROM cx_transit_estimates WHERE org_id = $1 ORDER BY country_code",
    [orgId],
  );
  return rows.map(normalizeTransit);
}

/** Set (or replace) one country's transit range. An explicit set is labelled source='manual'. */
export async function setTransitEstimate(client, orgId, countryCode, minDays, maxDays) {
  if (typeof countryCode !== "string" || !/^[A-Z]{2}$/.test(countryCode)) {
    throw cxError("invalid_country_code", "countryCode must be a 2-letter uppercase code");
  }
  if (!Number.isInteger(minDays) || minDays < 0 || !Number.isInteger(maxDays) || maxDays < minDays) {
    throw cxError("invalid_transit_days", "transit days must be integers with 0 <= min <= max");
  }
  const { rows: [row] } = await client.query(
    `INSERT INTO cx_transit_estimates (org_id, country_code, transit_days_min, transit_days_max, source)
     VALUES ($1, $2, $3, $4, 'manual')
     ON CONFLICT (org_id, country_code) DO UPDATE
       SET transit_days_min = EXCLUDED.transit_days_min, transit_days_max = EXCLUDED.transit_days_max,
           source = 'manual', updated_at = now()
     RETURNING *`,
    [orgId, countryCode, minDays, maxDays],
  );
  return normalizeTransit(row);
}

/**
 * The promised range for one supplier offer + destination country.
 * promised_from = placed date + lead_time_days + transit min;
 * promised_to = placed date + lead_time_days + transit max.
 * Unknown lead time or unknown country returns nulls with a named
 * reason — never a guessed range.
 */
export async function computePromise(client, orgId, { storeId, supplierOfferId, countryCode, placedAt }) {
  void storeId;
  if (typeof countryCode !== "string" || !/^[A-Z]{2}$/.test(countryCode)) {
    return { promisedFrom: null, promisedTo: null, basis: null, reason: "promise_unknown: invalid_country_code" };
  }
  const placedDate = parsePlacedDate(placedAt);
  const { rows: [offer] } = await client.query(
    "SELECT id, lead_time_days FROM supplier_offers WHERE id = $1",
    [supplierOfferId],
  );
  if (!offer) {
    return { promisedFrom: null, promisedTo: null, basis: null, reason: "promise_unknown: supplier_offer_not_found" };
  }
  if (offer.lead_time_days === null || offer.lead_time_days === undefined) {
    return { promisedFrom: null, promisedTo: null, basis: null, reason: "promise_unknown: no_lead_time_for_offer" };
  }
  const leadTimeDays = Number(offer.lead_time_days);
  const { rows: [transit] } = await client.query(
    "SELECT * FROM cx_transit_estimates WHERE org_id = $1 AND country_code = $2",
    [orgId, countryCode],
  );
  if (!transit) {
    return { promisedFrom: null, promisedTo: null, basis: null, reason: `promise_unknown: no_transit_estimate_for_${countryCode}` };
  }
  const minDays = Number(transit.transit_days_min);
  const maxDays = Number(transit.transit_days_max);
  return {
    promisedFrom: addDays(placedDate, leadTimeDays + minDays),
    promisedTo: addDays(placedDate, leadTimeDays + maxDays),
    basis: `lead_time_days=${leadTimeDays} + transit ${countryCode} ${minDays}-${maxDays}d (${transit.source})`,
    reason: null,
    leadTimeDays,
    transitDaysMin: minDays,
    transitDaysMax: maxDays,
    countryCode,
  };
}

/** The order's shipping country: the priced quote's country first, else the customer's latest shipping address. */
async function shippingCountryForOrder(client, order) {
  if (order.price_quote_id) {
    const { rows: [quote] } = await client.query(
      "SELECT country FROM checkout_price_quotes WHERE id = $1",
      [order.price_quote_id],
    );
    if (quote?.country) return quote.country;
  }
  if (order.customer_id) {
    const { rows: [address] } = await client.query(
      "SELECT country FROM customer_addresses WHERE customer_id = $1 ORDER BY created_at DESC LIMIT 1",
      [order.customer_id],
    );
    if (address?.country) return address.country;
  }
  return null;
}

/** The primary offer for a variant, else any offer with a known lead time (primary first). */
async function offerForVariant(client, variantId) {
  const { rows: [offer] } = await client.query(
    `SELECT o.id, o.lead_time_days, sp.supplier_id
       FROM supplier_offers o JOIN supplier_products sp ON sp.id = o.supplier_product_id
      WHERE o.variant_id = $1
      ORDER BY o.is_primary DESC, (o.lead_time_days IS NULL), o.created_at ASC
      LIMIT 1`,
    [variantId],
  );
  return offer ?? null;
}

/**
 * Create one cx_delivery_promises row per order line, from the
 * line's supplier offer + the order's shipping country.
 * Idempotent: re-running returns the existing rows and creates
 * nothing twice. Lines with no computable promise are reported in
 * `skipped` with their named reason — never guessed.
 */
export async function recordPromisesForOrder(client, orgId, orderId) {
  const { rows: [order] } = await client.query(
    "SELECT id, store_id, customer_id, price_quote_id, created_at FROM merchant_orders WHERE id = $1",
    [orderId],
  );
  if (!order) throw cxError("order_not_found", "no such order in this org");
  await getOrSeedTransitEstimates(client, orgId);
  const countryCode = await shippingCountryForOrder(client, order);
  const { rows: lines } = await client.query(
    "SELECT id, variant_id FROM merchant_order_lines WHERE order_id = $1 ORDER BY created_at ASC",
    [orderId],
  );
  const created = [];
  const existing = [];
  const skipped = [];
  for (const line of lines) {
    const { rows: [already] } = await client.query(
      "SELECT * FROM cx_delivery_promises WHERE org_id = $1 AND order_id = $2 AND merchant_order_line_id = $3",
      [orgId, orderId, line.id],
    );
    if (already) {
      existing.push(normalizePromise(already));
      continue;
    }
    if (!countryCode) {
      skipped.push({ merchantOrderLineId: line.id, reason: "promise_unknown: no_shipping_country" });
      continue;
    }
    const offer = await offerForVariant(client, line.variant_id);
    if (!offer) {
      skipped.push({ merchantOrderLineId: line.id, reason: "promise_unknown: no_supplier_offer_for_variant" });
      continue;
    }
    const computed = await computePromise(client, orgId, {
      storeId: order.store_id,
      supplierOfferId: offer.id,
      countryCode,
      placedAt: order.created_at,
    });
    if (!computed.promisedFrom) {
      skipped.push({ merchantOrderLineId: line.id, reason: computed.reason });
      continue;
    }
    const { rows: [row] } = await client.query(
      `INSERT INTO cx_delivery_promises (org_id, store_id, order_id, merchant_order_line_id, supplier_id, promised_from, promised_to, basis)
       VALUES ($1, $2, $3, $4, $5, $6::date, $7::date, $8) RETURNING *`,
      [orgId, order.store_id, orderId, line.id, offer.supplier_id, computed.promisedFrom, computed.promisedTo, computed.basis],
    );
    created.push(normalizePromise(row));
  }
  return { created, existing, skipped };
}

/**
 * Record an actual delivery for an order (or one of its lines):
 * stamps actual_delivered_at + outcome — 'on_time' iff the
 * delivered date is on or before promised_to, else 'late'.
 * Called from the fulfilment-delivered path where one exists;
 * otherwise exposed for the admin / recompute path. Throws
 * `promise_not_found` when the order has no promise row.
 */
export async function recordDelivery(client, orgId, { orderId, merchantOrderLineId = null, deliveredAt }) {
  const deliveredDate = parsePlacedDate(deliveredAt);
  const params = [orgId, orderId];
  let lineFilter = "";
  if (merchantOrderLineId) {
    params.push(merchantOrderLineId);
    lineFilter = ` AND merchant_order_line_id = $${params.length}`;
  }
  const { rows: promises } = await client.query(
    `SELECT * FROM cx_delivery_promises WHERE org_id = $1 AND order_id = $2${lineFilter} ORDER BY created_at ASC`,
    params,
  );
  if (promises.length === 0) throw cxError("promise_not_found", "no delivery promise recorded for this order");
  const updated = [];
  for (const promise of promises) {
    const outcome = deliveredDate <= asDate(promise.promised_to) ? "on_time" : "late";
    const { rows: [row] } = await client.query(
      `UPDATE cx_delivery_promises
          SET actual_delivered_at = $1, outcome = $2, updated_at = now()
        WHERE id = $3 RETURNING *`,
      [deliveredAt, outcome, promise.id],
    );
    updated.push(normalizePromise(row));
  }
  return updated;
}

/**
 * Recompute outcomes for promises still 'pending' whose order now
 * has a delivered fulfilment: the earliest delivered_at on the
 * order's delivered fulfilments is the delivery fact. Returns
 * counts — never invents a delivery for an order with none.
 */
export async function recomputePromiseOutcomes(client, orgId) {
  const { rows: pending } = await client.query(
    `SELECT p.id, p.order_id, MIN(f.delivered_at) AS delivered_at
       FROM cx_delivery_promises p
       JOIN fulfillments f ON f.order_id = p.order_id
      WHERE p.org_id = $1 AND p.outcome = 'pending'
        AND f.status = 'delivered' AND f.delivered_at IS NOT NULL
      GROUP BY p.id, p.order_id
      ORDER BY p.created_at ASC`,
    [orgId],
  );
  let updated = 0;
  let onTime = 0;
  let late = 0;
  for (const row of pending) {
    const done = await recordDelivery(client, orgId, { orderId: row.order_id, deliveredAt: row.delivered_at });
    // recordDelivery updates every promise of the order, so a
    // second pending row for the same order is already resolved —
    // count it once per row actually flipped by this call.
    for (const d of done) {
      if (d.id === row.id) {
        updated += 1;
        if (d.outcome === "on_time") onTime += 1;
        else if (d.outcome === "late") late += 1;
      }
    }
  }
  return { checked: pending.length, updated, onTime, late };
}

/**
 * Per-supplier accuracy from REAL promise rows: promises, on_time,
 * late, pending counts and the on-time rate over delivered
 * promises. The rate is null when nothing has been delivered —
 * never 0-by-default.
 */
export async function getPromiseAccuracy(client, orgId, { storeId = null, supplierId = null, from = null, to = null } = {}) {
  for (const [name, value] of [["from", from], ["to", to]]) {
    if (value !== null && (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value) || Number.isNaN(Date.parse(`${value}T00:00:00Z`)))) {
      throw cxError("invalid_date", `${name} must be a YYYY-MM-DD calendar date`);
    }
  }
  const conditions = ["org_id = $1"];
  const params = [orgId];
  if (storeId !== null) { params.push(storeId); conditions.push(`store_id = $${params.length}`); }
  if (supplierId !== null) { params.push(supplierId); conditions.push(`supplier_id = $${params.length}`); }
  if (from !== null) { params.push(from); conditions.push(`promised_from >= $${params.length}::date`); }
  if (to !== null) { params.push(to); conditions.push(`promised_to <= $${params.length}::date`); }
  const { rows } = await client.query(
    `SELECT supplier_id,
            COUNT(*)::int AS promises,
            COUNT(*) FILTER (WHERE outcome = 'on_time')::int AS on_time,
            COUNT(*) FILTER (WHERE outcome = 'late')::int AS late,
            COUNT(*) FILTER (WHERE outcome = 'pending')::int AS pending,
            COUNT(*) FILTER (WHERE outcome IN ('on_time', 'late'))::int AS delivered
       FROM cx_delivery_promises
      WHERE ${conditions.join(" AND ")}
      GROUP BY supplier_id
      ORDER BY supplier_id NULLS LAST`,
    params,
  );
  return rows.map((r) => ({
    supplierId: r.supplier_id,
    promises: Number(r.promises),
    onTime: Number(r.on_time),
    late: Number(r.late),
    pending: Number(r.pending),
    delivered: Number(r.delivered),
    onTimeRate: Number(r.delivered) > 0 ? Number(r.on_time) / Number(r.delivered) : null,
  }));
}

/** Every promise for one order, oldest first (tracking + admin). */
export async function listPromisesForOrder(client, orgId, orderId) {
  const { rows } = await client.query(
    "SELECT * FROM cx_delivery_promises WHERE org_id = $1 AND order_id = $2 ORDER BY created_at ASC",
    [orgId, orderId],
  );
  return rows.map(normalizePromise);
}

/** Promises for the admin list, with filters. */
export async function listPromises(client, orgId, { storeId = null, supplierId = null, outcome = null, from = null, to = null, limit = 100 } = {}) {
  const outcomes = ["pending", "on_time", "late", "unknown"];
  if (outcome !== null && !outcomes.includes(outcome)) throw cxError("invalid_outcome", `unknown promise outcome: ${outcome}`);
  if (!Number.isInteger(limit) || limit < 1 || limit > 500) throw cxError("invalid_limit", "limit must be an integer between 1 and 500");
  const conditions = ["org_id = $1"];
  const params = [orgId];
  if (storeId !== null) { params.push(storeId); conditions.push(`store_id = $${params.length}`); }
  if (supplierId !== null) { params.push(supplierId); conditions.push(`supplier_id = $${params.length}`); }
  if (outcome !== null) { params.push(outcome); conditions.push(`outcome = $${params.length}`); }
  if (from !== null) { params.push(from); conditions.push(`promised_from >= $${params.length}::date`); }
  if (to !== null) { params.push(to); conditions.push(`promised_to <= $${params.length}::date`); }
  params.push(limit);
  const { rows } = await client.query(
    `SELECT * FROM cx_delivery_promises WHERE ${conditions.join(" AND ")}
     ORDER BY created_at DESC LIMIT $${params.length}`,
    params,
  );
  return rows.map(normalizePromise);
}
