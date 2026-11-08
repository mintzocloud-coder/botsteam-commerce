// bi-returns-prevention.mjs — Wave 0065 BI Wave 2: returns
// prevention recommendations.
//
// Reuses, never reinvents:
//   * the wave-0062 reason taxonomy (cx-returns.mjs RETURN_REASONS —
//     the 8 canonical reasons; no new reason strings are invented
//     here, and an unknown reason is a coded error);
//   * the wave-0063 per-size return rates (cx-sizing.mjs
//     getSizeReturnRates) as an input for size_fit recommendations;
//   * sentiment (bi-sentiment.mjs aggregates) as a named input where
//     relevant (a negative average score is quoted in the
//     recommendation text for not_as_described / defective, never
//     a silent factor).
//
// Rates are per-product / per-reason, in bps, from REAL rows:
//   orders_count  = SUM(merchant_order_lines.quantity) on
//                   non-cancelled orders in the window
//   returns_count = returned quantities attributed to the product:
//                   per-line returns (return_request_lines, reason
//                   = line reason_key else the request's reason_key)
//                   plus whole-order returns on single-product
//                   orders (attributed to that product's lines).
//                   A whole-order return on a multi-product order
//                   is NOT attributed anywhere — attributing it to
//                   every line would double-count it.
//   rate_bps      = round(returns * 10000 / orders); null when
//                   orders = 0 (unknown, never 0).
//
// A recommendation fires only above the named threshold AND the
// named minimums (PREVENTION_RATE_THRESHOLD_BPS = 1000 i.e. 10%,
// MIN_ORDERS_FOR_RECOMMENDATION = 5, MIN_RETURNS_FOR_RECOMMENDATION
// = 2) — tiny samples never produce a recommendation. Each reason
// maps to ONE named action (REASON_RECOMMENDATIONS). Machine
// (bi_return_recommendations): open -> accepted / dismissed;
// accepted -> implemented. decideRecommendation walks it.
//
// Conventions: (client, orgId, ...) first, never BEGIN/COMMIT;
// errors carry a `.code`.

import { RETURN_REASONS } from "./cx-returns.mjs";
import { getSizeReturnRates } from "./cx-sizing.mjs";
import { walkMachine } from "./ai-manager.mjs";

export const PREVENTION_RATE_THRESHOLD_BPS = 1000; // 10% per-reason return rate
export const MIN_ORDERS_FOR_RECOMMENDATION = 5;
export const MIN_RETURNS_FOR_RECOMMENDATION = 2;
export const RETURNS_WINDOW_DAYS = 90;

// One named action per canonical reason. The recommendation text
// stored in bi_return_recommendations is exactly this action
// (plus named evidence: the worst size, or the sentiment note).
export const REASON_RECOMMENDATIONS = Object.freeze({
  defective: "Quarantine the affected batch and raise a supplier quality case; inspect incoming stock before listing it again.",
  wrong_item: "Add a pick/pack verification step (scan the SKU before dispatch) and review the listing's variant mapping.",
  size_fit: "Link the published size chart on the product page and review the size guidance for this product.",
  not_as_described: "Rewrite the description and photos to match the shipped item; fix any mismatched title, material, or dimensions.",
  late_delivery: "Review the delivery promise for this product and the supplier lead time; set a realistic dispatch window.",
  changed_mind: "Improve pre-purchase information (photos, sizing, compatibility) so buyers can decide with full detail.",
  damaged_in_transit: "Strengthen packaging for this product and review the carrier handover process.",
  other: "Review the free-text return reasons for this product and categorise the dominant cause before acting.",
});

const REASON_KEYS = new Set(RETURN_REASONS.map((r) => r.reasonKey));

function returnsError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

function requireId(value, name) {
  if (typeof value !== "string" || value.trim() === "") throw returnsError("invalid_id", `${name} is required`);
  return value;
}

function rateBps(ordered, returned) {
  if (ordered === 0) return null;
  return Math.round((returned * 10000) / ordered);
}

/**
 * Returned quantities attributed to one product, per reason, in
 * the window (by return_requests.created_at). Per-line returns
 * carry their own reason; whole-order returns on single-product
 * orders attribute the order's lines for that product.
 */
async function attributedReturns(client, storeId, productId, sinceIso) {
  const { rows: lineRows } = await client.query(
    `SELECT COALESCE(rrl.reason_key, rr.reason_key) AS reason_key,
            SUM(rrl.quantity)::int AS qty
       FROM return_request_lines rrl
       JOIN return_requests rr ON rr.id = rrl.return_request_id
       JOIN merchant_order_lines mol ON mol.id = rrl.merchant_order_line_id
       JOIN merchant_orders o ON o.id = rr.order_id
       JOIN product_variants v ON v.id = mol.variant_id
      WHERE o.store_id = $1 AND v.product_id = $2 AND rr.created_at >= $3
      GROUP BY COALESCE(rrl.reason_key, rr.reason_key)`,
    [storeId, productId, sinceIso],
  );
  const { rows: wholeRows } = await client.query(
    `SELECT rr.reason_key AS reason_key, SUM(mol.quantity)::int AS qty
       FROM return_requests rr
       JOIN merchant_orders o ON o.id = rr.order_id
       JOIN merchant_order_lines mol ON mol.order_id = o.id
       JOIN product_variants v ON v.id = mol.variant_id
      WHERE o.store_id = $1 AND v.product_id = $2 AND rr.created_at >= $3
        AND rr.reason_key IS NOT NULL
        AND NOT EXISTS (SELECT 1 FROM return_request_lines rrl WHERE rrl.return_request_id = rr.id)
        AND NOT EXISTS (
          SELECT 1 FROM merchant_order_lines mol2
          JOIN product_variants v2 ON v2.id = mol2.variant_id
          WHERE mol2.order_id = o.id AND v2.product_id <> $2)
      GROUP BY rr.reason_key`,
    [storeId, productId, sinceIso],
  );
  const byReason = new Map();
  for (const row of [...lineRows, ...wholeRows]) {
    if (row.reason_key === null) continue;
    byReason.set(row.reason_key, (byReason.get(row.reason_key) ?? 0) + Number(row.qty));
  }
  return byReason;
}

async function orderedQty(client, storeId, productId, sinceIso) {
  const { rows: [row] } = await client.query(
    `SELECT COALESCE(SUM(mol.quantity), 0)::int AS qty
       FROM merchant_order_lines mol
       JOIN merchant_orders o ON o.id = mol.order_id
       JOIN product_variants v ON v.id = mol.variant_id
      WHERE o.store_id = $1 AND v.product_id = $2 AND o.status <> 'cancelled'
        AND o.created_at >= $3`,
    [storeId, productId, sinceIso],
  );
  return Number(row.qty);
}

/** Overall (all-reason) return rate for one product in the window. */
export async function computeProductReturnRate(client, orgId, storeId, productId, { windowDays = RETURNS_WINDOW_DAYS, now = new Date() } = {}) {
  requireId(orgId, "orgId");
  requireId(storeId, "storeId");
  requireId(productId, "productId");
  const since = new Date(now.getTime() - windowDays * 24 * 3600 * 1000);
  const ordersCount = await orderedQty(client, storeId, productId, since.toISOString());
  const byReason = await attributedReturns(client, storeId, productId, since.toISOString());
  let returnsCount = 0;
  for (const qty of byReason.values()) returnsCount += qty;
  if (ordersCount === 0) {
    return { productId, ordersCount, returnsCount, rateBps: null, reason: "no_orders_in_window" };
  }
  return { productId, ordersCount, returnsCount, rateBps: rateBps(ordersCount, returnsCount), reason: null };
}

/**
 * Per-product / per-reason rates for a store. Every product with
 * orders in the window appears, with one entry per canonical
 * reason (0 returns when none). Store-level totals are included
 * as a productId: null entry. Unknown reasons (a reason_key
 * outside the taxonomy) are reported under 'other' in the
 * store-level entry only, never hidden and never invented as a
 * new reason.
 */
export async function computeReturnRates(client, orgId, { storeId, windowDays = RETURNS_WINDOW_DAYS, now = new Date() } = {}) {
  requireId(orgId, "orgId");
  requireId(storeId, "storeId");
  const since = new Date(now.getTime() - windowDays * 24 * 3600 * 1000);
  const { rows: products } = await client.query(
    `SELECT p.id AS product_id, p.name AS product_name
       FROM products p WHERE p.store_id = $1 ORDER BY p.name`,
    [storeId],
  );
  const out = [];
  const storeTotals = { ordersCount: 0, returnsByReason: new Map() };
  for (const product of products) {
    const ordersCount = await orderedQty(client, storeId, product.product_id, since.toISOString());
    if (ordersCount === 0) continue;
    const byReason = await attributedReturns(client, storeId, product.product_id, since.toISOString());
    const reasons = RETURN_REASONS.map((r) => {
      const returnsCount = byReason.get(r.reasonKey) ?? 0;
      return { reason: r.reasonKey, label: r.label, ordersCount, returnsCount, rateBps: rateBps(ordersCount, returnsCount) };
    });
    // Unknown reason keys fold into 'other' for this product.
    let unknown = 0;
    for (const [key, qty] of byReason) if (!REASON_KEYS.has(key)) unknown += qty;
    if (unknown > 0) {
      const other = reasons.find((r) => r.reason === "other");
      other.returnsCount += unknown;
      other.rateBps = rateBps(ordersCount, other.returnsCount);
    }
    storeTotals.ordersCount += ordersCount;
    for (const r of reasons) storeTotals.returnsByReason.set(r.reason, (storeTotals.returnsByReason.get(r.reason) ?? 0) + r.returnsCount);
    out.push({ productId: product.product_id, productName: product.product_name, ordersCount, reasons });
  }
  const storeReasons = RETURN_REASONS.map((r) => {
    const returnsCount = storeTotals.returnsByReason.get(r.reasonKey) ?? 0;
    return { reason: r.reasonKey, label: r.label, ordersCount: storeTotals.ordersCount, returnsCount, rateBps: rateBps(storeTotals.ordersCount, returnsCount) };
  });
  out.push({ productId: null, productName: null, ordersCount: storeTotals.ordersCount, reasons: storeReasons });
  return { storeId, windowDays, from: since.toISOString().slice(0, 10), products: out };
}

async function latestSentimentAvg(client, orgId, productId) {
  const { rows: [row] } = await client.query(
    `SELECT avg_score FROM bi_sentiment_scores WHERE org_id = $1 AND product_id = $2 ORDER BY score_date DESC LIMIT 1`,
    [orgId, productId],
  );
  return row ? Number(row.avg_score) : null;
}

function normalizeRecommendationRow(row) {
  if (!row) return null;
  return {
    id: row.id, orgId: row.org_id, storeId: row.store_id, productId: row.product_id ?? null,
    reason: row.reason, rateBps: Number(row.rate_bps), ordersCount: Number(row.orders_count),
    returnsCount: Number(row.returns_count), recommendation: row.recommendation,
    status: row.status, createdAt: row.created_at, updatedAt: row.updated_at,
  };
}

/**
 * Generate (upsert) one bi_return_recommendations row per
 * product/reason — and per store-level reason — above the named
 * threshold and minimums. An existing row that is no longer
 * open (accepted / dismissed / implemented) is left untouched
 * and counted as skipped, never overwritten. Returns
 * { created, updated, skipped, recommendations }.
 */
export async function generatePreventionRecommendations(client, orgId, { storeId, windowDays = RETURNS_WINDOW_DAYS, now = new Date() } = {}) {
  requireId(orgId, "orgId");
  requireId(storeId, "storeId");
  const { products } = await computeReturnRates(client, orgId, { storeId, windowDays, now });
  let created = 0;
  let updated = 0;
  let skipped = 0;
  const recommendations = [];
  for (const product of products) {
    for (const r of product.reasons) {
      if (r.rateBps === null || r.rateBps < PREVENTION_RATE_THRESHOLD_BPS) continue;
      if (r.ordersCount < MIN_ORDERS_FOR_RECOMMENDATION) continue;
      if (r.returnsCount < MIN_RETURNS_FOR_RECOMMENDATION) continue;
      let text = REASON_RECOMMENDATIONS[r.reason] ?? REASON_RECOMMENDATIONS.other;
      if (r.reason === "size_fit" && product.productId) {
        try {
          const sizing = await getSizeReturnRates(client, orgId, storeId, { productId: product.productId });
          const worst = sizing.sizes
            .filter((s) => s.size !== null && s.rateBps !== null)
            .sort((a, b) => b.rateBps - a.rateBps)[0];
          if (worst) text += ` Worst size so far: ${worst.size} (${worst.returnedForSize} of ${worst.ordered} returned, ${worst.rateBps / 100}%).`;
        } catch { /* no sizing data — the base recommendation stands */ }
      }
      if ((r.reason === "not_as_described" || r.reason === "defective") && product.productId) {
        const avg = await latestSentimentAvg(client, orgId, product.productId);
        if (avg !== null && avg < -0.2) {
          text += ` Model-scored review sentiment for this product is negative (lexicon_v1 average ${avg.toFixed(2)}), which supports the description/quality cause.`;
        }
      }
      const { rows: [existing] } = await client.query(
        `SELECT * FROM bi_return_recommendations
          WHERE org_id = $1 AND store_id = $2 AND product_id IS NOT DISTINCT FROM $3 AND reason = $4`,
        [orgId, storeId, product.productId, r.reason],
      );
      if (existing && existing.status !== "open") { skipped += 1; continue; }
      if (existing) {
        const { rows: [row] } = await client.query(
          `UPDATE bi_return_recommendations
              SET rate_bps = $1, orders_count = $2, returns_count = $3, recommendation = $4, updated_at = now()
            WHERE id = $5 RETURNING *`,
          [r.rateBps, r.ordersCount, r.returnsCount, text, existing.id],
        );
        updated += 1;
        recommendations.push(normalizeRecommendationRow(row));
      } else {
        const { rows: [row] } = await client.query(
          `INSERT INTO bi_return_recommendations (org_id, store_id, product_id, reason, rate_bps, orders_count, returns_count, recommendation, status)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'open') RETURNING *`,
          [orgId, storeId, product.productId, r.reason, r.rateBps, r.ordersCount, r.returnsCount, text],
        );
        created += 1;
        recommendations.push(normalizeRecommendationRow(row));
      }
    }
  }
  return { created, updated, skipped, recommendations };
}

/**
 * Decide a recommendation: open -> accepted / dismissed,
 * accepted -> implemented. Any other edge throws
 * returns_recommendation_illegal_transition.
 */
export async function decideRecommendation(client, orgId, recommendationId, decision) {
  requireId(orgId, "orgId");
  requireId(recommendationId, "recommendationId");
  if (!["accepted", "dismissed", "implemented"].includes(decision)) {
    throw returnsError("invalid_recommendation_decision", "decision is 'accepted', 'dismissed', or 'implemented'");
  }
  const { rows: [row] } = await client.query(
    `SELECT * FROM bi_return_recommendations WHERE id = $1 AND org_id = $2`,
    [recommendationId, orgId],
  );
  if (!row) throw returnsError("recommendation_not_found", `no return recommendation ${recommendationId} in this org`);
  try {
    await walkMachine(client, "bi_return_recommendations", "bi_return_recommendations", recommendationId, decision);
  } catch (err) {
    if (err.code === "invalid_transition") {
      throw returnsError("returns_recommendation_illegal_transition", `bi_return_recommendations cannot move from ${row.status} to ${decision}`);
    }
    throw err;
  }
  const { rows: [updated] } = await client.query(
    `SELECT * FROM bi_return_recommendations WHERE id = $1`,
    [recommendationId],
  );
  return normalizeRecommendationRow(updated);
}

export async function listRecommendations(client, orgId, { storeId = null, productId = null, status = null, limit = 100 } = {}) {
  requireId(orgId, "orgId");
  const safeLimit = Math.min(Math.max(Number(limit) || 100, 1), 500);
  const conditions = ["org_id = $1"];
  const params = [orgId];
  if (storeId) { params.push(storeId); conditions.push(`store_id = $${params.length}`); }
  if (productId) { params.push(productId); conditions.push(`product_id = $${params.length}`); }
  if (status) { params.push(status); conditions.push(`status = $${params.length}`); }
  params.push(safeLimit);
  const { rows } = await client.query(
    `SELECT * FROM bi_return_recommendations WHERE ${conditions.join(" AND ")} ORDER BY rate_bps DESC LIMIT $${params.length}`,
    params,
  );
  return rows.map(normalizeRecommendationRow);
}

// Scheduler job function (coordinator registers as
// `returns_prevention_recompute`): recompute rates and regenerate
// recommendations for one store.
export async function recomputeReturnsPrevention(client, orgId, { storeId, windowDays = RETURNS_WINDOW_DAYS, now = new Date() } = {}) {
  requireId(orgId, "orgId");
  requireId(storeId, "storeId");
  const { rows: [store] } = await client.query(
    `SELECT id FROM stores WHERE id = $1 AND org_id = $2`,
    [storeId, orgId],
  );
  if (!store) throw returnsError("store_not_found", `no store ${storeId} in this org`);
  const rates = await computeReturnRates(client, orgId, { storeId, windowDays, now });
  const generated = await generatePreventionRecommendations(client, orgId, { storeId, windowDays, now });
  return { storeId, windowDays, productsRated: rates.products.length, ...generated };
}
