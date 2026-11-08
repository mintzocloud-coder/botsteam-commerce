// @botsteam-commerce/commerce-core — Wave 0063, CX experience:
// Size-fit engine (Blueprint §45/§47).
//
// Engine only — no admin/storefront pages. A later integration
// agent wires recommendSize into the PDP and the rates/exchange
// queues into the admin UI.
//
// What "size" means here: a product variant's size is the value of
// its product option named "Size" (case-insensitive), read through
// variant_option_values -> product_option_values -> product_options.
// There is NO size column on product_variants. A variant with no
// Size option has size NULL: it contributes to order totals but
// never to a per-size count, a kept size, or a recommendation —
// its size is unknown, never guessed from its title or SKU.
//
// Reason taxonomy: this engine reuses the wave-0062 taxonomy
// (cx-returns.mjs, reason_key 'size_fit') — no second taxonomy.
// getSizeReturnRates / getSizeReturnReport below are THE size
// return rates for the store: the wave-0065 returns-prevention
// work reuses these functions (and this taxonomy) instead of
// building its own — build once, say so.
//
// Kept vs returned (rebuildFitProfile): kept_count counts
// quantities on fulfilled/delivered order lines; returned_count
// counts quantities returned with reason size_fit. They are
// separate counters, not netted: a line can appear in both when
// part of an order was kept and part returned for size.
// Limitation, stated not hidden: an order that walks to
// refunded / partially_refunded (e.g. after a refund) no longer
// carries the fulfilled/delivered status, so its lines stop
// counting as kept even though the goods were delivered.
//
// Money: integer minor units only. No new money movement beyond
// the existing paths: a cheaper exchange refunds through
// issueRefund (refunds.mjs); a pricier exchange is NOT charged
// here — see the GAP note on fulfillSizeExchange.
//
// Conventions (same as cx-returns.mjs): functions take
// (client, orgId, ...) first, never BEGIN/COMMIT (the caller's
// transaction); errors are Error objects with a `.code` property.
// Every function here is a single atomic unit inside the caller's
// transaction, so a failure anywhere aborts the whole call —
// that is why no SAVEPOINT is needed inside these functions.

import { createHash, randomUUID } from "node:crypto";
import { hashQuoteInput } from "./pricing.mjs";
import { issueRefund } from "./refunds.mjs";

export const SIZE_FIT_REASON = "size_fit";
export const EXCHANGE_STATUSES = ["requested", "approved", "fulfilled", "cancelled"];
export const KEPT_ORDER_STATUSES = ["fulfilled", "delivered"];
// Return states in which a size exchange may be opened: the return
// has been approved (the item is coming back) or received (it is
// back). A merely requested return has no owner decision yet, and
// a rejected / completed / cancelled return is closed.
export const EXCHANGEABLE_RETURN_STATUSES = ["approved", "received"];

function sizingError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

async function assertOrgStore(client, orgId, storeId) {
  const { rows: [store] } = await client.query(
    "SELECT id, default_country, default_currency FROM stores WHERE id = $1 AND org_id = $2",
    [storeId, orgId],
  );
  if (!store) throw sizingError("store_not_found", "no such store in this org");
  return store;
}

async function assertCustomer(client, orgId, customerId) {
  const { rows: [customer] } = await client.query(
    "SELECT id FROM customers WHERE id = $1 AND org_id = $2",
    [customerId, orgId],
  );
  if (!customer) throw sizingError("customer_not_found", "no such customer in this org");
  return customer;
}

async function audit(client, orgId, entityType, entityId, action, details, actorRef) {
  const traceId = await client.query("SELECT current_setting('app.trace_id', true) AS t");
  await client.query(
    `INSERT INTO audit_events (org_id, actor_type, actor_ref, entity_type, entity_id, action, details, trace_id)
     VALUES ($1, 'system', $2, $3, $4, $5, $6::jsonb, $7)`,
    [orgId, actorRef ?? null, entityType, entityId, action, JSON.stringify(details), traceId.rows[0].t || null],
  );
}

// The Size option value for one variant, or null when the variant
// has no Size option. One variant carries at most one Size value;
// MAX is the deterministic tiebreak if data ever says otherwise.
const SIZE_SUBQUERY = `(
  SELECT vov.variant_id, MAX(pov.value) AS size
    FROM variant_option_values vov
    JOIN product_option_values pov ON pov.id = vov.option_value_id
    JOIN product_options po ON po.id = pov.option_id AND lower(po.name) = 'size'
   GROUP BY vov.variant_id
)`;

/** The size label of one variant, or null when it has no Size option. */
export async function getVariantSize(client, variantId) {
  const { rows: [row] } = await client.query(
    `SELECT vs.size FROM product_variants v LEFT JOIN ${SIZE_SUBQUERY} vs ON vs.variant_id = v.id WHERE v.id = $1`,
    [variantId],
  );
  if (!row) throw sizingError("variant_not_found", "no such variant");
  return row.size ?? null;
}

/** Map of variantId -> size label (null when the variant has no Size option). */
export async function getVariantSizes(client, variantIds) {
  const ids = [...new Set((variantIds ?? []).filter(Boolean))];
  const sizes = new Map(ids.map((id) => [id, null]));
  if (ids.length === 0) return sizes;
  const { rows } = await client.query(
    `SELECT v.id, vs.size FROM product_variants v LEFT JOIN ${SIZE_SUBQUERY} vs ON vs.variant_id = v.id WHERE v.id = ANY($1::uuid[])`,
    [ids],
  );
  for (const row of rows) sizes.set(row.id, row.size ?? null);
  return sizes;
}

/** Every variant of a product with its size label and price. */
export async function getProductVariantSizes(client, productId) {
  const { rows } = await client.query(
    `SELECT v.id AS variant_id, v.sku, v.price_minor, v.currency, vs.size
       FROM product_variants v LEFT JOIN ${SIZE_SUBQUERY} vs ON vs.variant_id = v.id
      WHERE v.product_id = $1 ORDER BY v.created_at ASC, v.id ASC`,
    [productId],
  );
  return rows.map((r) => ({
    variantId: r.variant_id,
    sku: r.sku,
    priceMinor: Number(r.price_minor),
    currency: r.currency,
    size: r.size ?? null,
  }));
}

function normalizeProfile(row) {
  if (!row) return row;
  return {
    id: row.id,
    orgId: row.org_id,
    storeId: row.store_id,
    customerId: row.customer_id,
    brandId: row.brand_id ?? null,
    keptSize: row.kept_size ?? null,
    keptCount: Number(row.kept_count),
    returnedCount: Number(row.returned_count),
    lastKeptAt: row.last_kept_at ?? null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function normalizeExchange(row) {
  if (!row) return row;
  return {
    id: row.id,
    orgId: row.org_id,
    storeId: row.store_id,
    originalOrderId: row.original_order_id,
    originalReturnRequestId: row.original_return_request_id,
    productId: row.product_id,
    fromVariantId: row.from_variant_id,
    toVariantId: row.to_variant_id ?? null,
    status: row.status,
    priceDifferenceMinor: Number(row.price_difference_minor),
    refundId: row.refund_id ?? null,
    newOrderId: row.new_order_id ?? null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

// --- Source rows for aggregation ---

// Kept lines: quantities on fulfilled/delivered orders for the
// customer, with each line's brand and size. Lines whose variant
// has no Size option carry size NULL and never become a kept size.
async function fetchKeptLines(client, storeId, customerId) {
  const { rows } = await client.query(
    `SELECT p.brand_id AS brand_id, vs.size AS size, mol.quantity::int AS qty, mol.created_at AS kept_at
       FROM merchant_order_lines mol
       JOIN merchant_orders o ON o.id = mol.order_id
       JOIN product_variants v ON v.id = mol.variant_id
       JOIN products p ON p.id = v.product_id
       LEFT JOIN ${SIZE_SUBQUERY} vs ON vs.variant_id = v.id
      WHERE o.store_id = $1 AND o.customer_id = $2 AND o.status = ANY($3::text[])`,
    [storeId, customerId, KEPT_ORDER_STATUSES],
  );
  return rows;
}

// Size-fit returns, per order line: return_request_lines whose
// effective reason is size_fit — the line's own reason_key when
// set, else the request's reason_key (a whole-order return
// carries the reason on the request, not on lines).
async function fetchSizeFitReturnLines(client, { storeId, customerId = null, productId = null }) {
  const conditions = ["o.store_id = $1"];
  const params = [storeId];
  if (customerId !== null) { params.push(customerId); conditions.push(`o.customer_id = $${params.length}`); }
  if (productId !== null) { params.push(productId); conditions.push(`p.id = $${params.length}`); }
  const { rows } = await client.query(
    `SELECT p.brand_id AS brand_id, v.id AS variant_id, vs.size AS size, rrl.quantity::int AS qty
       FROM return_request_lines rrl
       JOIN return_requests rr ON rr.id = rrl.return_request_id
       JOIN merchant_order_lines mol ON mol.id = rrl.merchant_order_line_id
       JOIN merchant_orders o ON o.id = rr.order_id
       JOIN product_variants v ON v.id = mol.variant_id
       JOIN products p ON p.id = v.product_id
       LEFT JOIN ${SIZE_SUBQUERY} vs ON vs.variant_id = v.id
      WHERE ${conditions.join(" AND ")} AND COALESCE(rrl.reason_key, rr.reason_key) = $` + (params.length + 1),
    [...params, SIZE_FIT_REASON],
  );
  return rows;
}

// Whole-order size_fit returns have no return_request_lines, so
// their quantities cannot be attributed per size in general. The
// one honest case: the order has exactly one line — then the
// whole return belongs to that line's variant. Multi-line
// whole-order returns are NOT attributed anywhere (they would
// over-count every size if spread across lines, and under-count
// if dropped silently — the report counts only attributable
// quantities, and this rule is the stated boundary).
async function fetchWholeOrderSizeFitReturns(client, { storeId, customerId = null, productId = null }) {
  const conditions = ["o.store_id = $1", "rr.reason_key = $2"];
  const params = [storeId, SIZE_FIT_REASON];
  if (customerId !== null) { params.push(customerId); conditions.push(`o.customer_id = $${params.length}`); }
  if (productId !== null) { params.push(productId); conditions.push(`p.id = $${params.length}`); }
  const { rows: requests } = await client.query(
    `SELECT DISTINCT rr.id AS return_request_id, o.id AS order_id
       FROM return_requests rr
       JOIN merchant_orders o ON o.id = rr.order_id
       JOIN merchant_order_lines mol ON mol.order_id = o.id
       JOIN product_variants v ON v.id = mol.variant_id
       JOIN products p ON p.id = v.product_id
      WHERE ${conditions.join(" AND ")}
        AND NOT EXISTS (SELECT 1 FROM return_request_lines rrl WHERE rrl.return_request_id = rr.id)`,
    params,
  );
  const attributed = [];
  for (const req of requests) {
    const { rows: lines } = await client.query(
      `SELECT p.brand_id AS brand_id, v.id AS variant_id, vs.size AS size, mol.quantity::int AS qty
         FROM merchant_order_lines mol
         JOIN product_variants v ON v.id = mol.variant_id
         JOIN products p ON p.id = v.product_id
         LEFT JOIN ${SIZE_SUBQUERY} vs ON vs.variant_id = v.id
        WHERE mol.order_id = $1`,
      [req.order_id],
    );
    // A product filter applies to the line, not the request: a
    // whole-order return for a multi-product order attributes
    // only the line of the requested product.
    if (lines.length !== 1) continue;
    if (productId !== null) {
      const { rows: [belongs] } = await client.query(
        "SELECT 1 AS ok FROM product_variants WHERE id = $1 AND product_id = $2",
        [lines[0].variant_id, productId],
      );
      if (!belongs) continue;
    }
    attributed.push(lines[0]);
  }
  return attributed;
}

/**
 * Rebuild a customer's fit profiles from REAL history — kept
 * order lines vs size_fit returns — and upsert the rows (one per
 * brand with any activity, plus one NULL-brand "all brands" row).
 * Idempotent: the rows are deleted and rebuilt from source rows
 * each time, so a second rebuild counts nothing twice. kept_size
 * is the most-kept size (ties -> most recently kept, via
 * last_kept_at); with no kept size it stays NULL — never guessed.
 * Returns the rebuilt profile rows (all-brands row first).
 */
export async function rebuildFitProfile(client, orgId, storeId, customerId) {
  await assertOrgStore(client, orgId, storeId);
  await assertCustomer(client, orgId, customerId);
  const kept = await fetchKeptLines(client, storeId, customerId);
  const returnedLines = await fetchSizeFitReturnLines(client, { storeId, customerId });
  const returnedWhole = await fetchWholeOrderSizeFitReturns(client, { storeId, customerId });
  const returned = [...returnedLines, ...returnedWhole];

  // scope key: brand uuid, or null for the all-brands scope.
  // Each scope tracks per size: kept qty, returned qty, last kept.
  // The all-brands scope always exists, so a customer with no
  // history at all still gets one empty row (counts 0, no kept
  // size) instead of no rows.
  const scopes = new Map([[null, new Map()]]);
  const scopeFor = (brandId) => {
    const key = brandId ?? null;
    if (!scopes.has(key)) scopes.set(key, new Map());
    return scopes.get(key);
  };
  const touch = (brandId, size, { keptQty = 0, returnedQty = 0, keptAt = null }) => {
    if (size === null || size === undefined) return;
    // A null-brand line belongs to the all-brands scope only —
    // dedupe so it is not counted twice there.
    for (const scopeBrand of new Set([brandId, null])) {
      const sizes = scopeFor(scopeBrand);
      if (!sizes.has(size)) sizes.set(size, { kept: 0, returned: 0, lastKeptAt: null });
      const entry = sizes.get(size);
      entry.kept += keptQty;
      entry.returned += returnedQty;
      if (keptAt !== null && (entry.lastKeptAt === null || keptAt > entry.lastKeptAt)) entry.lastKeptAt = keptAt;
    }
  };
  for (const line of kept) touch(line.brand_id, line.size, { keptQty: line.qty, keptAt: line.kept_at });
  for (const line of returned) touch(line.brand_id, line.size, { returnedQty: line.qty });

  await client.query(
    "DELETE FROM size_fit_profiles WHERE org_id = $1 AND store_id = $2 AND customer_id = $3",
    [orgId, storeId, customerId],
  );
  const inserted = [];
  // All-brands row first, then one row per brand with activity.
  const brandKeys = [...scopes.keys()].sort((a, b) => (a === null ? -1 : b === null ? 1 : String(a).localeCompare(String(b))));
  for (const brandId of brandKeys) {
    const sizes = scopes.get(brandId);
    let keptCount = 0;
    let returnedCount = 0;
    let keptSize = null;
    let bestKept = 0;
    let bestLastKeptAt = null;
    let lastKeptAt = null;
    for (const [size, entry] of sizes) {
      keptCount += entry.kept;
      returnedCount += entry.returned;
      if (entry.lastKeptAt !== null && (lastKeptAt === null || entry.lastKeptAt > lastKeptAt)) lastKeptAt = entry.lastKeptAt;
      if (
        entry.kept > bestKept ||
        (entry.kept === bestKept && entry.kept > 0 && entry.lastKeptAt !== null && (bestLastKeptAt === null || entry.lastKeptAt > bestLastKeptAt))
      ) {
        keptSize = size;
        bestKept = entry.kept;
        bestLastKeptAt = entry.lastKeptAt;
      }
    }
    if (brandId !== null && keptCount === 0 && returnedCount === 0) continue;
    const { rows: [row] } = await client.query(
      `INSERT INTO size_fit_profiles (org_id, store_id, customer_id, brand_id, kept_size, kept_count, returned_count, last_kept_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING *`,
      [orgId, storeId, customerId, brandId, keptSize, keptCount, returnedCount, lastKeptAt],
    );
    inserted.push(normalizeProfile(row));
  }
  return inserted;
}

/** All fit-profile rows for a customer (all-brands row first). */
export async function getFitProfile(client, orgId, storeId, customerId) {
  await assertOrgStore(client, orgId, storeId);
  const { rows } = await client.query(
    `SELECT * FROM size_fit_profiles WHERE org_id = $1 AND store_id = $2 AND customer_id = $3
      ORDER BY CASE WHEN brand_id IS NULL THEN 0 ELSE 1 END, brand_id`,
    [orgId, storeId, customerId],
  );
  return rows.map(normalizeProfile);
}

// --- Size chart resolution (published only) ---
//
// Same resolution as the storefront's getSizeChartForProduct
// (apps/storefront/src/size-charts.mjs): the product's own chart
// wins, otherwise its category's published chart, otherwise
// nothing. Drafts never resolve.

export async function getPublishedSizeChartForProduct(client, productId) {
  const { rows: [override] } = await client.query(
    `SELECT sc.id, sc.name FROM product_size_charts psc
       JOIN size_charts sc ON sc.id = psc.chart_id
      WHERE psc.product_id = $1 AND sc.status = 'published'`,
    [productId],
  );
  const { rows: [byCategory] } = await client.query(
    `SELECT sc.id, sc.name FROM collection_products cp
       JOIN size_charts sc ON sc.category_id = cp.collection_id
      WHERE cp.product_id = $1 AND sc.status = 'published'
      ORDER BY sc.created_at ASC LIMIT 1`,
    [productId],
  );
  const chosen = override ?? byCategory ?? null;
  if (!chosen) return null;
  const { rows } = await client.query(
    "SELECT size_label, measurements FROM size_chart_rows WHERE chart_id = $1 ORDER BY sort_order ASC, created_at ASC",
    [chosen.id],
  );
  return { chart: chosen, rows };
}

/**
 * Recommend a size for a customer on a product.
 *
 * Basis order: the product brand's profile wins over the
 * all-brands row; the size chart is the fallback only when no
 * profile basis exists for THIS product. A profile size that the
 * product does not sell is not a basis for this product — the
 * recommendation falls through to the chart instead of naming a
 * size the customer cannot buy.
 *
 * The chart can only name a size when it leaves exactly one
 * candidate among the product's variants (e.g. a one-size chart
 * or a single variant): a chart is a measurement table, not a
 * measurement of this customer, so with several candidates there
 * is nothing honest to pick. When no basis exists at all the
 * result is { size: null, basis: null, reason: "no_basis" } and
 * the caller shows the chart instead. Never a guessed size.
 *
 * customerId may be null (guest PDP): the profile step is
 * skipped and only the chart fallback applies. The caller should
 * run rebuildFitProfile after an order is fulfilled or a size
 * return is filed; recommendSize itself only reads stored
 * profiles, it never rebuilds.
 */
export async function recommendSize(client, orgId, storeId, { customerId = null, productId, variantIds = null }) {
  const store = await assertOrgStore(client, orgId, storeId);
  void store;
  const { rows: [product] } = await client.query(
    "SELECT id, brand_id FROM products WHERE id = $1 AND store_id = $2",
    [productId, storeId],
  );
  if (!product) throw sizingError("product_not_found", "no such product in this store");
  let variants;
  if (variantIds !== null && variantIds !== undefined) {
    if (!Array.isArray(variantIds) || variantIds.length === 0) {
      throw sizingError("invalid_variant_ids", "variantIds must be a non-empty array when given");
    }
    const sizes = await getVariantSizes(client, variantIds);
    variants = [];
    for (const variantId of variantIds) {
      const { rows: [v] } = await client.query(
        "SELECT id, product_id FROM product_variants WHERE id = $1",
        [variantId],
      );
      if (!v || v.product_id !== productId) {
        throw sizingError("variant_not_for_product", "a listed variant does not belong to this product");
      }
      variants.push({ variantId, size: sizes.get(variantId) ?? null });
    }
  } else {
    variants = (await getProductVariantSizes(client, productId)).map((v) => ({ variantId: v.variantId, size: v.size }));
  }
  const offeredSizes = new Set(variants.map((v) => v.size).filter((s) => s !== null));

  if (customerId !== null) {
    await assertCustomer(client, orgId, customerId);
    // Brand-scoped profile first, then the all-brands row.
    const scopes = [];
    if (product.brand_id !== null) {
      const { rows: [brandRow] } = await client.query(
        "SELECT kept_size FROM size_fit_profiles WHERE org_id = $1 AND store_id = $2 AND customer_id = $3 AND brand_id = $4",
        [orgId, storeId, customerId, product.brand_id],
      );
      if (brandRow?.kept_size) scopes.push({ size: brandRow.kept_size, brand: true });
    }
    const { rows: [allRow] } = await client.query(
      "SELECT kept_size FROM size_fit_profiles WHERE org_id = $1 AND store_id = $2 AND customer_id = $3 AND brand_id IS NULL",
      [orgId, storeId, customerId],
    );
    if (allRow?.kept_size) scopes.push({ size: allRow.kept_size, brand: false });
    for (const scope of scopes) {
      if (!offeredSizes.has(scope.size)) continue;
      return {
        size: scope.size,
        basis: scope.brand
          ? `based on your kept size ${scope.size} in this brand`
          : `based on your kept size ${scope.size} across all brands`,
        reason: null,
      };
    }
  }

  const chart = await getPublishedSizeChartForProduct(client, productId);
  if (chart) {
    const chartSizes = chart.rows.map((r) => r.size_label);
    const candidates = [...new Set(chartSizes.filter((s) => offeredSizes.has(s)))];
    if (candidates.length === 1) {
      return { size: candidates[0], basis: `based on the size chart "${chart.chart.name}"`, reason: null };
    }
  }
  return { size: null, basis: null, reason: "no_basis" };
}

// --- Size-returns analysis ---
//
// Same taxonomy (reason_key 'size_fit') and same rates as the
// wave-0065 returns-prevention work will use — these functions
// ARE that shared computation, not a second copy of it.

function rateBps(ordered, returnedForSize) {
  if (ordered === 0) return null;
  return Math.round((returnedForSize * 10000) / ordered);
}

/**
 * Per-size return rates for one product, from real order lines +
 * size_fit returns: [{ variantId, size, ordered, returnedForSize,
 * rateBps }]. Every variant of the product appears, even with
 * ordered 0 — and then rateBps is null, not 0: unknowns stay
 * unknown. Ordered counts lines on non-cancelled orders only (a
 * cancelled order was never really ordered). Variants with no
 * Size option appear with size null so their quantities are never
 * silently dropped.
 */
export async function getSizeReturnRates(client, orgId, storeId, { productId }) {
  await assertOrgStore(client, orgId, storeId);
  const { rows: [product] } = await client.query(
    "SELECT id, name FROM products WHERE id = $1 AND store_id = $2",
    [productId, storeId],
  );
  if (!product) throw sizingError("product_not_found", "no such product in this store");
  const variants = await getProductVariantSizes(client, productId);
  const { rows: orderedRows } = await client.query(
    `SELECT mol.variant_id AS variant_id, SUM(mol.quantity)::int AS ordered
       FROM merchant_order_lines mol
       JOIN merchant_orders o ON o.id = mol.order_id
      WHERE o.store_id = $1 AND o.status <> 'cancelled' AND mol.variant_id = ANY($2::uuid[])
      GROUP BY mol.variant_id`,
    [storeId, variants.map((v) => v.variantId)],
  );
  const orderedByVariant = new Map(orderedRows.map((r) => [r.variant_id, Number(r.ordered)]));
  const returnedLines = await fetchSizeFitReturnLines(client, { storeId, productId });
  const returnedWhole = await fetchWholeOrderSizeFitReturns(client, { storeId, productId });
  const returnedByVariant = new Map();
  for (const row of [...returnedLines, ...returnedWhole]) {
    returnedByVariant.set(row.variant_id, (returnedByVariant.get(row.variant_id) ?? 0) + row.qty);
  }
  const sizes = variants.map((v) => {
    const ordered = orderedByVariant.get(v.variantId) ?? 0;
    const returnedForSize = returnedByVariant.get(v.variantId) ?? 0;
    return { variantId: v.variantId, size: v.size, ordered, returnedForSize, rateBps: rateBps(ordered, returnedForSize) };
  });
  sizes.sort((a, b) => {
    if (a.size === null && b.size === null) return 0;
    if (a.size === null) return 1;
    if (b.size === null) return -1;
    return String(a.size).localeCompare(String(b.size));
  });
  return { productId: product.id, productName: product.name, sizes };
}

/**
 * The sizing report: the same per-product aggregation as
 * getSizeReturnRates, for every product in the store with
 * ordered > 0, ranked by return rate (highest first). Each
 * product carries its top sizes by return rate (up to 5, only
 * sizes with ordered > 0 — a rate of null cannot rank).
 */
export async function getSizeReturnReport(client, orgId, storeId, { limit = 100 } = {}) {
  await assertOrgStore(client, orgId, storeId);
  const safeLimit = Number.isInteger(limit) && limit > 0 ? Math.min(limit, 500) : 100;
  const { rows: products } = await client.query(
    `SELECT p.id AS product_id, p.name AS product_name, p.brand_id AS brand_id,
            SUM(mol.quantity)::int AS ordered
       FROM merchant_order_lines mol
       JOIN merchant_orders o ON o.id = mol.order_id
       JOIN product_variants v ON v.id = mol.variant_id
       JOIN products p ON p.id = v.product_id
      WHERE o.store_id = $1 AND o.status <> 'cancelled'
      GROUP BY p.id, p.name, p.brand_id
      HAVING SUM(mol.quantity) > 0
      ORDER BY p.name ASC`,
    [storeId],
  );
  const report = [];
  for (const product of products) {
    const rates = await getSizeReturnRates(client, orgId, storeId, { productId: product.product_id });
    const ordered = Number(product.ordered);
    const returnedForSize = rates.sizes.reduce((sum, s) => sum + s.returnedForSize, 0);
    const topSizes = rates.sizes
      .filter((s) => s.size !== null && s.ordered > 0)
      .sort((a, b) => (b.rateBps ?? -1) - (a.rateBps ?? -1) || b.ordered - a.ordered)
      .slice(0, 5)
      .map((s) => ({ size: s.size, ordered: s.ordered, returnedForSize: s.returnedForSize, rateBps: s.rateBps }));
    report.push({
      productId: product.product_id,
      productName: product.product_name,
      brandId: product.brand_id ?? null,
      ordered,
      returnedForSize,
      rateBps: rateBps(ordered, returnedForSize),
      topSizes,
    });
  }
  report.sort((a, b) => (b.rateBps ?? -1) - (a.rateBps ?? -1) || b.ordered - a.ordered);
  return { products: report.slice(0, safeLimit) };
}

// --- Size exchanges ---

async function loadExchange(client, orgId, storeId, exchangeId, { forUpdate = false } = {}) {
  const { rows: [row] } = await client.query(
    `SELECT * FROM size_exchanges WHERE id = $1 AND org_id = $2 AND store_id = $3${forUpdate ? " FOR UPDATE" : ""}`,
    [exchangeId, orgId, storeId],
  );
  if (!row) throw sizingError("exchange_not_found", "no such size exchange in this org");
  return row;
}

async function loadVariantOfProduct(client, productId, variantId) {
  const { rows: [variant] } = await client.query(
    "SELECT id, product_id, sku, price_minor, currency FROM product_variants WHERE id = $1 AND product_id = $2",
    [variantId, productId],
  );
  if (!variant) throw sizingError("variant_not_for_product", "no such variant for this product");
  return variant;
}

// Machine enforcement via the state_transitions table (entity
// 'size_exchanges') — the same lookup 0062's transitionReturn
// performs, not a hard-coded graph. `extra` sets extra columns in
// the same UPDATE as the status walk. Audits the transition.
async function transitionExchange(client, orgId, exchange, toStatus, extra = {}, { memberId = null } = {}) {
  if (!EXCHANGE_STATUSES.includes(toStatus)) {
    throw sizingError("invalid_exchange_status", `unknown size exchange status: ${toStatus}`);
  }
  const { rows: [edge] } = await client.query(
    "SELECT 1 AS ok FROM state_transitions WHERE entity = 'size_exchanges' AND from_status IS NOT DISTINCT FROM $1 AND to_status = $2",
    [exchange.status, toStatus],
  );
  if (!edge) {
    throw sizingError("invalid_transition", `size exchange cannot move from ${exchange.status} to ${toStatus}`);
  }
  const sets = ["status = $1", "updated_at = now()"];
  const params = [toStatus];
  for (const [column, value] of Object.entries(extra)) {
    params.push(value);
    sets.push(`${column} = $${params.length}`);
  }
  params.push(exchange.id);
  const { rows: [updated] } = await client.query(
    `UPDATE size_exchanges SET ${sets.join(", ")} WHERE id = $${params.length} RETURNING *`,
    params,
  );
  await audit(client, orgId, "size_exchanges", exchange.id, `size_exchange_${toStatus}`, {
    from_status: exchange.status,
    to_status: toStatus,
    original_order_id: exchange.original_order_id,
    original_return_request_id: exchange.original_return_request_id,
    product_id: exchange.product_id,
    from_variant_id: exchange.from_variant_id,
    to_variant_id: updated.to_variant_id ?? null,
    price_difference_minor: Number(updated.price_difference_minor),
    new_order_id: updated.new_order_id ?? null,
    refund_id: updated.refund_id ?? null,
    ...Object.fromEntries(Object.entries(extra).map(([k, v]) => [k, v ?? null])),
  }, memberId);
  return normalizeExchange(updated);
}

/**
 * Open a size exchange against an approved (or received)
 * size_fit return. The replacement variant may be chosen now
 * (toVariantId) or left for approval. The return's reason must
 * be size_fit — at the request level, or on one of its lines —
 * and the from-variant must be a line on the original order.
 * One open exchange per return request: a second open one is
 * refused with `exchange_already_open`.
 */
export async function requestSizeExchange(client, orgId, storeId, { returnRequestId, productId, fromVariantId, toVariantId = null }) {
  await assertOrgStore(client, orgId, storeId);
  const { rows: [ret] } = await client.query(
    `SELECT rr.*, o.id AS order_id, o.store_id AS order_store_id, o.customer_id AS customer_id
       FROM return_requests rr
       JOIN merchant_orders o ON o.id = rr.order_id
       JOIN stores s ON s.id = o.store_id
      WHERE rr.id = $1 AND s.org_id = $2`,
    [returnRequestId, orgId],
  );
  if (!ret || ret.order_store_id !== storeId) {
    throw sizingError("return_not_found", "no such return request in this store");
  }
  const isSizeFit =
    ret.reason_key === SIZE_FIT_REASON ||
    (await client.query(
      "SELECT 1 AS ok FROM return_request_lines WHERE return_request_id = $1 AND reason_key = $2 LIMIT 1",
      [returnRequestId, SIZE_FIT_REASON],
    )).rows.length > 0;
  if (!isSizeFit) {
    throw sizingError("exchange_reason_not_size_fit", "a size exchange needs a return whose reason is size_fit");
  }
  if (!EXCHANGEABLE_RETURN_STATUSES.includes(ret.status)) {
    throw sizingError(
      "exchange_return_not_approved",
      `a size exchange needs an approved return (this one is ${ret.status})`,
    );
  }
  const { rows: [product] } = await client.query(
    "SELECT id FROM products WHERE id = $1 AND store_id = $2",
    [productId, storeId],
  );
  if (!product) throw sizingError("product_not_found", "no such product in this store");
  const fromVariant = await loadVariantOfProduct(client, productId, fromVariantId);
  let toVariant = null;
  let priceDifferenceMinor = 0;
  if (toVariantId !== null && toVariantId !== undefined) {
    toVariant = await loadVariantOfProduct(client, productId, toVariantId);
    if (toVariant.id === fromVariant.id) {
      throw sizingError("exchange_same_variant", "the replacement variant must differ from the original variant");
    }
    if (toVariant.currency !== fromVariant.currency) {
      throw sizingError("exchange_currency_mismatch", "the replacement variant must be priced in the same currency");
    }
    priceDifferenceMinor = Number(toVariant.price_minor) - Number(fromVariant.price_minor);
  }
  const { rows: [line] } = await client.query(
    "SELECT id, quantity FROM merchant_order_lines WHERE order_id = $1 AND variant_id = $2",
    [ret.order_id, fromVariantId],
  );
  if (!line) {
    throw sizingError("exchange_variant_not_on_order", "the original variant is not a line on the original order");
  }
  const { rows: [open] } = await client.query(
    "SELECT id FROM size_exchanges WHERE original_return_request_id = $1 AND status IN ('requested', 'approved')",
    [returnRequestId],
  );
  if (open) throw sizingError("exchange_already_open", "a size exchange is already open for this return request");
  const { rows: [row] } = await client.query(
    `INSERT INTO size_exchanges (org_id, store_id, original_order_id, original_return_request_id, product_id, from_variant_id, to_variant_id, status, price_difference_minor)
     VALUES ($1, $2, $3, $4, $5, $6, $7, 'requested', $8) RETURNING *`,
    [orgId, storeId, ret.order_id, returnRequestId, productId, fromVariantId, toVariant?.id ?? null, priceDifferenceMinor],
  );
  await audit(client, orgId, "size_exchanges", row.id, "size_exchange_requested", {
    original_order_id: ret.order_id,
    original_return_request_id: returnRequestId,
    product_id: productId,
    from_variant_id: fromVariantId,
    to_variant_id: toVariant?.id ?? null,
    price_difference_minor: priceDifferenceMinor,
    customer_id: ret.customer_id ?? null,
  }, null);
  return normalizeExchange(row);
}

/**
 * Approve an exchange and fix the replacement variant + price
 * difference (to-variant price minus from-variant price, per
 * unit; 0 = even exchange). The variant may be supplied here if
 * it was not chosen at request time.
 */
export async function approveSizeExchange(client, orgId, storeId, exchangeId, { toVariantId = null, memberId = null } = {}) {
  await assertOrgStore(client, orgId, storeId);
  const exchange = await loadExchange(client, orgId, storeId, exchangeId, { forUpdate: true });
  const fromVariant = await loadVariantOfProduct(client, exchange.product_id, exchange.from_variant_id);
  const toId = toVariantId ?? exchange.to_variant_id;
  if (!toId) throw sizingError("exchange_to_variant_required", "approve needs a replacement variant");
  const toVariant = await loadVariantOfProduct(client, exchange.product_id, toId);
  if (toVariant.id === fromVariant.id) {
    throw sizingError("exchange_same_variant", "the replacement variant must differ from the original variant");
  }
  if (toVariant.currency !== fromVariant.currency) {
    throw sizingError("exchange_currency_mismatch", "the replacement variant must be priced in the same currency");
  }
  const priceDifferenceMinor = Number(toVariant.price_minor) - Number(fromVariant.price_minor);
  return transitionExchange(client, orgId, exchange, "approved", {
    to_variant_id: toVariant.id,
    price_difference_minor: priceDifferenceMinor,
  }, { memberId });
}

/**
 * The replacement order for a fulfilled exchange. This reuses
 * the EXISTING system-order pattern (d2c subscriptions / mv
 * vendor orders): a fresh cart + checkout session + per-variant
 * price quote + hashed checkout price quote, then merchant_orders
 * + one merchant_order_line — NOT placeOrder, which is the
 * guest-checkout path (validated form + shopper's cart) and
 * cannot mint an order on its own. The replacement order is born
 * 'placed' with the same customer, currency, store, quantity and
 * the replacement variant's price; freight/tax/discount are 0 —
 * the exchange ships on the original order's terms, it does not
 * re-price shipping or tax.
 */
async function createReplacementOrder(client, orgId, { storeId, customerId, toVariant, quantity, country }) {
  const tokenHash = createHash("sha256").update(`size-exchange-${randomUUID()}`).digest("hex");
  const totalMinor = Number(toVariant.price_minor) * quantity;
  const { rows: [cart] } = await client.query(
    `INSERT INTO carts (store_id, session_token_hash, customer_id, currency, expires_at)
     VALUES ($1, $2, $3, $4, now() + interval '1 day') RETURNING id`,
    [storeId, tokenHash, customerId, toVariant.currency],
  );
  await client.query(
    "INSERT INTO cart_items (cart_id, variant_id, quantity, unit_price_minor, currency) VALUES ($1, $2, $3, $4, $5)",
    [cart.id, toVariant.id, quantity, toVariant.price_minor, toVariant.currency],
  );
  const { rows: [quote] } = await client.query(
    `INSERT INTO price_quotes (variant_id, unit_price_minor, currency, valid_until, issued_by)
     VALUES ($1, $2, $3, now() + interval '7 days', 'size-exchange') RETURNING id`,
    [toVariant.id, toVariant.price_minor, toVariant.currency],
  );
  const { rows: [checkout] } = await client.query(
    `INSERT INTO checkout_sessions (cart_id, status, total_minor, currency, expires_at)
     VALUES ($1, 'created', $2, $3, now() + interval '1 day') RETURNING id`,
    [cart.id, totalMinor, toVariant.currency],
  );
  await client.query(
    "INSERT INTO checkout_lines (checkout_id, variant_id, quote_id, quantity, unit_price_minor, currency) VALUES ($1, $2, $3, $4, $5, $6)",
    [checkout.id, toVariant.id, quote.id, quantity, toVariant.price_minor, toVariant.currency],
  );
  const quoteExpiresAt = new Date(Date.now() + 3600e3);
  const quoteHash = hashQuoteInput({
    checkoutId: checkout.id,
    storeId,
    currency: toVariant.currency,
    country,
    subtotalMinor: totalMinor,
    freightMinor: 0,
    taxMinor: 0,
    discountMinor: 0,
    totalMinor,
    shippingRuleId: null,
    taxRuleId: null,
    expiresAt: quoteExpiresAt.toISOString(),
    lines: [{ variant_id: toVariant.id, quantity, unit_price_minor: Number(toVariant.price_minor), quote_id: quote.id }],
  });
  const { rows: [pricedQuote] } = await client.query(
    `INSERT INTO checkout_price_quotes (org_id, checkout_id, store_id, currency, country, subtotal_minor, freight_minor, tax_minor, discount_minor, total_minor, shipping_rule_id, tax_rule_id, expires_at, hash)
     VALUES ($1, $2, $3, $4, $5, $6, 0, 0, 0, $6, NULL, NULL, $7, $8) RETURNING id`,
    [orgId, checkout.id, storeId, toVariant.currency, country, totalMinor, quoteExpiresAt.toISOString(), quoteHash],
  );
  const { rows: [{ n }] } = await client.query("SELECT nextval('order_number_seq') AS n");
  const orderNumber = `ORD-${String(n).padStart(6, "0")}`;
  const { rows: [order] } = await client.query(
    `INSERT INTO merchant_orders (store_id, checkout_id, order_number, status, currency, customer_id, freight_minor, tax_minor, discount_minor, price_quote_id)
     VALUES ($1, $2, $3, 'placed', $4, $5, 0, 0, 0, $6) RETURNING id, order_number, total_minor, currency`,
    [storeId, checkout.id, orderNumber, toVariant.currency, customerId, pricedQuote.id],
  );
  await client.query(
    "INSERT INTO merchant_order_lines (order_id, variant_id, quote_id, quantity, unit_price_minor, currency) VALUES ($1, $2, $3, $4, $5, $6)",
    [order.id, toVariant.id, quote.id, quantity, toVariant.price_minor, toVariant.currency],
  );
  await client.query("UPDATE carts SET status = 'converted' WHERE id = $1", [cart.id]);
  // The order total is maintained by the sync_order_total trigger
  // from the lines, so re-read it after the line insert — the
  // INSERT ... RETURNING above ran before any line existed.
  const { rows: [priced] } = await client.query("SELECT total_minor FROM merchant_orders WHERE id = $1", [order.id]);
  return { id: order.id, orderNumber: order.order_number, totalMinor: Number(priced.total_minor), currency: order.currency };
}

/**
 * Fulfil an approved exchange: mint the replacement order, settle
 * the price difference, walk to fulfilled.
 *
 * - price difference < 0 (cheaper replacement): the difference
 *   for the exchanged quantity is refunded through the existing
 *   issueRefund (refunds.mjs) against the ORIGINAL order's
 *   captured payment, and refund_id is set. The provider object
 *   must be supplied; providerIntentId defaults to the original
 *   order's latest captured/succeeded intent. Note the side
 *   effect, inherited from issueRefund: the original order walks
 *   to partially_refunded (or refunded on a full refund).
 * - price difference > 0 (pricier replacement): GAP, stated not
 *   hidden — no existing flow charges ONLY the difference. The
 *   existing charge flows (createPaymentSession + capture +
 *   confirmPaidOrder) charge a whole order's total, and charging
 *   the replacement order in full would double-charge the amount
 *   already paid on the original order. So fulfil mints the
 *   replacement order 'placed', charges nothing, and reports the
 *   outstanding amount as extraChargeDueMinor: the integration
 *   agent must collect it (e.g. a top-up payment link) before
 *   the replacement order is paid. No charge is invented here.
 * - price difference = 0: even exchange, no money moves.
 */
export async function fulfillSizeExchange(client, orgId, storeId, exchangeId, { provider = null, providerIntentId = null, memberId = null } = {}) {
  const store = await assertOrgStore(client, orgId, storeId);
  const exchange = await loadExchange(client, orgId, storeId, exchangeId, { forUpdate: true });
  if (exchange.status !== "approved") {
    throw sizingError("invalid_transition", `size exchange cannot move from ${exchange.status} to fulfilled`);
  }
  if (!exchange.to_variant_id) {
    throw sizingError("exchange_to_variant_required", "fulfil needs an approved replacement variant");
  }
  const { rows: [original] } = await client.query(
    "SELECT id, customer_id, currency, status FROM merchant_orders WHERE id = $1",
    [exchange.original_order_id],
  );
  if (!original) throw sizingError("order_not_found", "the original order no longer exists");
  const { rows: [line] } = await client.query(
    "SELECT quantity FROM merchant_order_lines WHERE order_id = $1 AND variant_id = $2",
    [exchange.original_order_id, exchange.from_variant_id],
  );
  if (!line) throw sizingError("exchange_variant_not_on_order", "the original variant is not a line on the original order");
  const quantity = Number(line.quantity);
  const fromVariant = await loadVariantOfProduct(client, exchange.product_id, exchange.from_variant_id);
  const toVariant = await loadVariantOfProduct(client, exchange.product_id, exchange.to_variant_id);
  const priceDifferenceMinor = Number(exchange.price_difference_minor);
  const totalDifferenceMinor = priceDifferenceMinor * quantity;

  let intentId = providerIntentId;
  if (totalDifferenceMinor < 0) {
    if (!provider || typeof provider.refundPayment !== "function") {
      throw sizingError(
        "exchange_refund_unavailable",
        "a cheaper exchange needs a PSP provider to refund the price difference through issueRefund",
      );
    }
    if (!intentId) {
      const { rows: [intent] } = await client.query(
        `SELECT provider_intent_id FROM payment_intents WHERE order_id = $1 AND status IN ('captured', 'succeeded')
          ORDER BY created_at DESC LIMIT 1`,
        [exchange.original_order_id],
      );
      intentId = intent?.provider_intent_id ?? null;
    }
    if (!intentId) {
      throw sizingError(
        "exchange_refund_unavailable",
        "a cheaper exchange needs a captured payment on the original order to refund through issueRefund",
      );
    }
  }

  const newOrder = await createReplacementOrder(client, orgId, {
    storeId,
    customerId: original.customer_id,
    toVariant,
    quantity,
    country: store.default_country,
  });

  let refund = null;
  if (totalDifferenceMinor < 0) {
    const fromSize = await getVariantSize(client, fromVariant.id);
    const toSize = await getVariantSize(client, toVariant.id);
    const issued = await issueRefund(client, orgId, provider, {
      providerIntentId: intentId,
      amountMinor: -totalDifferenceMinor,
      reason: `Size exchange price difference refund (${fromSize ?? fromVariant.sku} -> ${toSize ?? toVariant.sku})`,
      returnRequestId: exchange.original_return_request_id,
    });
    refund = { id: issued.refund.refundId, amountMinor: -totalDifferenceMinor };
  }

  const fulfilled = await transitionExchange(client, orgId, exchange, "fulfilled", {
    new_order_id: newOrder.id,
    refund_id: refund?.id ?? null,
  }, { memberId });
  return {
    exchange: fulfilled,
    newOrder,
    refund,
    extraChargeDueMinor: totalDifferenceMinor > 0 ? totalDifferenceMinor : 0,
    chargeGap:
      totalDifferenceMinor > 0
        ? "No existing flow charges only the price difference: the replacement order is 'placed' and unpaid, and the extra amount must be collected before it is paid — charging the replacement order in full would double-charge what was already paid on the original order."
        : null,
  };
}

/** Cancel a requested or approved exchange. Fulfilled exchanges cannot be cancelled. */
export async function cancelSizeExchange(client, orgId, storeId, exchangeId, { memberId = null } = {}) {
  await assertOrgStore(client, orgId, storeId);
  const exchange = await loadExchange(client, orgId, storeId, exchangeId, { forUpdate: true });
  return transitionExchange(client, orgId, exchange, "cancelled", {}, { memberId });
}

/** One exchange with its order + return context, or null. */
export async function getSizeExchange(client, orgId, storeId, exchangeId) {
  await assertOrgStore(client, orgId, storeId);
  const { rows: [row] } = await client.query(
    `SELECT se.*, o.order_number AS original_order_number, rr.rma_number AS rma_number
       FROM size_exchanges se
       JOIN merchant_orders o ON o.id = se.original_order_id
       JOIN return_requests rr ON rr.id = se.original_return_request_id
      WHERE se.id = $1 AND se.org_id = $2 AND se.store_id = $3`,
    [exchangeId, orgId, storeId],
  );
  if (!row) return null;
  return { ...normalizeExchange(row), originalOrderNumber: row.original_order_number, rmaNumber: row.rma_number };
}

/** Owner queue: newest first. */
export async function listSizeExchanges(client, orgId, storeId, { status = null, limit = 100 } = {}) {
  await assertOrgStore(client, orgId, storeId);
  if (status !== null && !EXCHANGE_STATUSES.includes(status)) {
    throw sizingError("invalid_exchange_status", `unknown size exchange status: ${status}`);
  }
  const conditions = ["se.org_id = $1", "se.store_id = $2"];
  const params = [orgId, storeId];
  if (status !== null) { params.push(status); conditions.push(`se.status = $${params.length}`); }
  params.push(Number.isInteger(limit) && limit > 0 ? Math.min(limit, 500) : 100);
  const { rows } = await client.query(
    `SELECT se.*, o.order_number AS original_order_number
       FROM size_exchanges se JOIN merchant_orders o ON o.id = se.original_order_id
      WHERE ${conditions.join(" AND ")}
      ORDER BY se.created_at DESC, se.id DESC LIMIT $${params.length}`,
    params,
  );
  return rows.map((r) => ({ ...normalizeExchange(r), originalOrderNumber: r.original_order_number }));
}
