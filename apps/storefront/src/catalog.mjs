// @botsteam-commerce/storefront — catalog reads.
//
// Every function here runs on a client that already has the
// store's org set (see withStoreTx below), so RLS confines every
// read. The storefront is PUBLIC: only status='active' products
// are ever visible, and only status='published' pages.
import { withTransaction } from "@botsteam-commerce/db";
import { setTraceId } from "@botsteam-commerce/commerce-core";
import { evaluateListing } from "../../../packages/commerce-core/src/merchandising.mjs";
import { searchProductsFts } from "../../../packages/commerce-core/src/reliability-search.mjs";

/** Run fn(client) in a transaction with the store's org (and trace) set. */
export async function withStoreTx(pool, orgId, fn, traceId) {
  return withTransaction(pool, async (client) => {
    await client.query("SELECT set_config('app.org_id', $1, true)", [orgId]);
    if (traceId) await setTraceId(client, traceId);
    return fn(client);
  });
}

/** Run fn(client) in a transaction with an org set — the admin UI's
 * org-wide reads (stores, products, orders across the org's stores).
 * Same RLS posture as withStoreTx, without naming a store. */
export async function withOrgTx(pool, orgId, fn, traceId) {
  return withTransaction(pool, async (client) => {
    await client.query("SELECT set_config('app.org_id', $1, true)", [orgId]);
    if (traceId) await setTraceId(client, traceId);
    return fn(client);
  });
}

/** A published page with its blocks, in position order — or null. */
export async function getPublishedPage(client, storeId, slug) {
  const { rows: [page] } = await client.query(
    "SELECT id, slug, title FROM pages WHERE store_id = $1 AND slug = $2 AND status = 'published'",
    [storeId, slug],
  );
  if (!page) return null;
  const { rows: blocks } = await client.query(
    "SELECT type, position, settings FROM page_blocks WHERE page_id = $1 ORDER BY position ASC",
    [page.id],
  );
  return { ...page, blocks };
}

/** Active products with their lowest active-variant price ("from" price). */
export async function getActiveProducts(client, storeId, { limit = 20 } = {}) {
  const { rows } = await client.query(
    `SELECT p.id, p.slug, p.name, p.description, MIN(v.price_minor) AS price_minor
     FROM products p JOIN product_variants v ON v.product_id = p.id
     WHERE p.store_id = $1 AND p.status = 'active' AND v.status = 'active'
     GROUP BY p.id ORDER BY p.created_at ASC LIMIT $2`,
    [storeId, limit],
  );
  return rows;
}

/** One active product with all its variants — or null. */
export async function getProductBySlug(client, storeId, slug) {
  const { rows: [product] } = await client.query(
    "SELECT id, slug, name, description FROM products WHERE store_id = $1 AND slug = $2 AND status = 'active'",
    [storeId, slug],
  );
  if (!product) return null;
  const { rows: variants } = await client.query(
    "SELECT id, sku, price_minor, currency, status FROM product_variants WHERE product_id = $1 ORDER BY sku ASC",
    [product.id],
  );
  return { ...product, variants };
}

/** Full-text search over active products (Wave 0066 — replaces the
 * old name/slug ILIKE, ordered by created_at, with no pagination).
 * Delegates to searchProductsFts: ranked by ts_rank over
 * products.search_vector (name A, slug B, description C, brand +
 * attributes D), prefix-matched, paginated via { limit, offset }.
 * The exported shape stays an array of product rows, exactly as
 * before, so existing callers are unaffected: a blank query matches
 * nothing (never the whole catalogue), and equal-rank matches keep
 * the pre-FTS base order (created_at ASC — the order the
 * merchandising tests pin) while the engine itself orders rank
 * DESC, created_at DESC. When active search-scope merchandising
 * rules exist, the results are reordered by evaluateListing
 * (boost/bury/pin); with no matching rules the FTS order stands. A
 * merchandising failure never breaks search — the base order is
 * served instead. */
export async function searchProducts(client, storeId, q, { limit = 20, offset = 0 } = {}) {
  if (typeof q !== "string" || q.trim().length === 0) return [];
  const { rows: [store] } = await client.query("SELECT org_id FROM stores WHERE id = $1", [storeId]);
  const { results } = await searchProductsFts(client, store?.org_id ?? null, {
    query: q,
    storeId,
    limit,
    offset,
  });
  if (results.length === 0) return results;
  // Equal-rank ties keep the historical oldest-first base order.
  const rows = [...results].sort((a, b) => {
    const rankDiff = Number(b.rank ?? 0) - Number(a.rank ?? 0);
    if (rankDiff !== 0) return rankDiff;
    return new Date(a.created_at) - new Date(b.created_at);
  });
  try {
    if (!store) return rows;
    const { orderedProductIds, matchedRules } = await evaluateListing(client, store.org_id, {
      storeId,
      scope: "search",
      productIds: rows.map((r) => r.id),
    });
    if (Object.keys(matchedRules).length === 0) return rows;
    const byId = new Map(rows.map((r) => [r.id, r]));
    return orderedProductIds.map((id) => byId.get(id)).filter(Boolean);
  } catch {
    return rows;
  }
}

/** Published pages for the store navigation, oldest first. */
export async function getNavPages(client, storeId) {
  const { rows } = await client.query(
    "SELECT slug, title FROM pages WHERE store_id = $1 AND status = 'published' AND slug <> 'home' ORDER BY created_at ASC",
    [storeId],
  );
  return rows;
}

const SORTS = {
  newest: "p.created_at DESC, p.slug ASC",
  price_asc: "MIN(v.price_minor) ASC, p.slug ASC",
  price_desc: "MIN(v.price_minor) DESC, p.slug ASC",
  name_asc: "p.name ASC, p.slug ASC",
};

// Shared listing filter builder (§36 facets). `exclude` names the
// facet dimension whose own filter is left out, so a facet's counts
// show what adding that value would give (standard faceted search:
// counts are computed with every OTHER filter applied).
function listingFilterSql(storeId, opts = {}, exclude = null) {
  const q = (opts.q ?? "").trim();
  const minPrice = Number.isInteger(opts.minPrice) && opts.minPrice >= 0 ? opts.minPrice : null;
  const maxPrice = Number.isInteger(opts.maxPrice) && opts.maxPrice >= 0 ? opts.maxPrice : null;
  const categories = Array.isArray(opts.categories) ? opts.categories.filter((s) => typeof s === "string" && s.length > 0) : [];
  const ratingMin = Number.isInteger(opts.ratingMin) && opts.ratingMin >= 1 && opts.ratingMin <= 5 ? opts.ratingMin : null;
  const availability = opts.availability === "in" || opts.availability === "out" ? opts.availability : null;
  const params = [storeId];
  const where = ["p.store_id = $1", "p.status = 'active'", "v.status = 'active'"];
  const joins = ["JOIN product_variants v ON v.product_id = p.id"];
  if (opts.collectionId) {
    params.push(opts.collectionId);
    joins.push(`JOIN collection_products cp ON cp.product_id = p.id AND cp.collection_id = $${params.length}`);
  }
  if (categories.length > 0 && exclude !== "category") {
    params.push(categories);
    joins.push(`JOIN collection_products cpc ON cpc.product_id = p.id JOIN collections cc ON cc.id = cpc.collection_id AND cc.kind = 'category' AND cc.slug = ANY($${params.length}::text[])`);
  }
  if (q) {
    params.push(`%${q.replace(/[%_\\]/g, (c) => `\\${c}`)}%`);
    where.push(`(p.name ILIKE $${params.length} OR p.slug ILIKE $${params.length})`);
  }
  if (ratingMin !== null && exclude !== "rating") {
    params.push(ratingMin);
    where.push(`(SELECT AVG(r.rating) FROM reviews r WHERE r.product_id = p.id AND r.status = 'approved') >= $${params.length}`);
  }
  if (availability !== null && exclude !== "availability") {
    if (availability === "in") {
      where.push(`EXISTS (SELECT 1 FROM product_variants v2 WHERE v2.product_id = p.id AND v2.status = 'active' AND (NOT EXISTS (SELECT 1 FROM inventory_records ir WHERE ir.variant_id = v2.id) OR EXISTS (SELECT 1 FROM inventory_records ir WHERE ir.variant_id = v2.id AND ir.available_quantity - ir.reserved_quantity > 0)))`);
    } else {
      where.push(`NOT EXISTS (SELECT 1 FROM product_variants v2 WHERE v2.product_id = p.id AND v2.status = 'active' AND (NOT EXISTS (SELECT 1 FROM inventory_records ir WHERE ir.variant_id = v2.id) OR EXISTS (SELECT 1 FROM inventory_records ir WHERE ir.variant_id = v2.id AND ir.available_quantity - ir.reserved_quantity > 0)))`);
    }
  }
  const having = [];
  if (minPrice !== null && exclude !== "price") {
    params.push(minPrice);
    having.push(`MIN(v.price_minor) >= $${params.length}`);
  }
  if (maxPrice !== null && exclude !== "price") {
    params.push(maxPrice);
    having.push(`MIN(v.price_minor) <= $${params.length}`);
  }
  return { params, joins, where, having };
}

function listingFrom({ joins, where, having }) {
  return `FROM products p ${joins.join(" ")} WHERE ${where.join(" AND ")} GROUP BY p.id${having.length ? ` HAVING ${having.join(" AND ")}` : ""}`;
}

/**
 * The paginated product listing, shared by /shop and /search.
 * Filters: q (name/slug), minPrice/maxPrice (minor units, on the
 * lowest active-variant price), collectionId (members of one
 * collection, in merchandising position order), categories (multi-
 * select category slugs), ratingMin (average verified rating),
 * availability ('in' | 'out'). Sort: newest (default), price_asc,
 * price_desc, name_asc. Page is clamped into [1, totalPages].
 *
 * Merchandising (Wave 0064): when the effective sort is the
 * default ("newest") and active merchandising rules exist for
 * this listing, rule evaluation REPLACES the default ordering —
 * scope 'collection' when a collectionId is present, else
 * 'listing'. An explicit price/name sort always wins over rules,
 * and with no matching rules the order is exactly as before.
 * When rules reorder the page, the result also carries
 * `matchedRules` (product id -> { ruleId, action, priority,
 * pinPosition } for the page's matched products). A
 * merchandising failure never breaks the listing — the base
 * order is served instead. Rule ordering is evaluated over the
 * whole filtered set before pagination, so a pinned product on
 * a later page still surfaces to page 1.
 */
export async function listProducts(client, storeId, opts = {}) {
  const sort = SORTS[opts.sort] ? opts.sort : "newest";
  const perPage = Math.min(50, Math.max(1, Number.isInteger(opts.perPage) ? opts.perPage : 12));
  const f = listingFilterSql(storeId, opts);
  const from = listingFrom(f);
  const { rows: [countRow] } = await client.query(`SELECT COUNT(*)::int AS n FROM (SELECT p.id ${from}) AS t`, f.params);
  const total = countRow.n;
  const totalPages = Math.max(1, Math.ceil(total / perPage));
  const page = Math.min(totalPages, Math.max(1, Number.isInteger(opts.page) ? opts.page : 1));
  const pageParams = [...f.params, perPage, (page - 1) * perPage];
  const orderBy = opts.collectionId ? "MIN(cp.position) ASC, p.name ASC" : SORTS[sort];
  if (sort === "newest" && total > 0) {
    const ruled = await listProductsWithRules(client, storeId, opts, { from, params: f.params, orderBy, total, page, perPage, totalPages });
    if (ruled) return ruled;
  }
  const { rows } = await client.query(
    `SELECT p.id, p.slug, p.name, p.description, MIN(v.price_minor) AS price_minor ${from} ORDER BY ${orderBy} LIMIT $${pageParams.length - 1} OFFSET $${pageParams.length}`,
    pageParams,
  );
  return { items: rows, total, page, perPage, totalPages };
}

/**
 * Rule-ordered listing page, or null when no merchandising rule
 * applies (the caller then serves the base order, unchanged).
 * Evaluates over the whole filtered set in base order, slices
 * the requested page, and fetches just those rows.
 */
export async function listProductsWithRules(client, storeId, opts, { from, params, orderBy, total, page, perPage, totalPages }) {
  try {
    const { rows: [store] } = await client.query("SELECT org_id FROM stores WHERE id = $1", [storeId]);
    if (!store) return null;
    const { rows: idRows } = await client.query(`SELECT p.id ${from} ORDER BY ${orderBy}`, params);
    const allIds = idRows.map((r) => r.id);
    if (allIds.length === 0) return null;
    const { orderedProductIds, matchedRules } = await evaluateListing(client, store.org_id, {
      storeId,
      scope: opts.collectionId ? "collection" : "listing",
      collectionId: opts.collectionId ?? null,
      productIds: allIds,
    });
    if (Object.keys(matchedRules).length === 0) return null;
    const pageIds = orderedProductIds.slice((page - 1) * perPage, page * perPage);
    const { rows } = await client.query(
      `SELECT p.id, p.slug, p.name, p.description, MIN(v.price_minor) AS price_minor
         FROM products p JOIN product_variants v ON v.product_id = p.id
        WHERE p.store_id = $1 AND p.status = 'active' AND v.status = 'active'
          AND p.id = ANY($2::uuid[])
        GROUP BY p.id`,
      [storeId, pageIds],
    );
    const byId = new Map(rows.map((r) => [r.id, r]));
    const items = pageIds.map((id) => byId.get(id)).filter(Boolean);
    const pageMatchedRules = {};
    for (const id of pageIds) {
      if (matchedRules[id]) pageMatchedRules[id] = matchedRules[id];
    }
    return { items, total, page, perPage, totalPages, matchedRules: pageMatchedRules };
  } catch {
    return null;
  }
}

/**
 * Facet counts for a listing (§36). Each dimension is counted with
 * every OTHER filter applied, so the numbers show what choosing
 * that value would give. Price bands are quartiles by product count
 * over the filtered set (excluding any price filter) — data-driven,
 * never fixed round numbers that fit one currency and not another.
 * A band is returned as { min, max, count }; the band link sets
 * min_price/max_price to those bounds.
 */
export async function getFacets(client, storeId, opts = {}) {
  // Categories: every published category with its count.
  const catQ = listingFilterSql(storeId, opts, "category");
  const catFromQ = listingFrom(catQ);
  const { rows: categories } = await client.query(
    `SELECT c.slug, c.title, COUNT(DISTINCT t.id)::int AS n
     FROM collections c
     JOIN collection_products cp2 ON cp2.collection_id = c.id
     JOIN (SELECT p.id ${catFromQ}) AS t ON t.id = cp2.product_id
     WHERE c.store_id = $1 AND c.kind = 'category' AND c.status = 'published'
     GROUP BY c.slug, c.title ORDER BY c.title ASC`,
    catQ.params,
  );
  // Price bands: quartile split of the filtered lowest prices.
  const priceFilter = listingFilterSql(storeId, opts, "price");
  const priceFrom = listingFrom(priceFilter);
  const { rows: priceRows } = await client.query(
    `SELECT MIN(v.price_minor) AS price_minor ${priceFrom} ORDER BY price_minor ASC`,
    priceFilter.params,
  );
  const prices = priceRows.map((r) => Number(r.price_minor)).sort((a, b) => a - b);
  const priceBands = [];
  if (prices.length > 0) {
    const groupCount = Math.min(4, prices.length);
    const perGroup = Math.ceil(prices.length / groupCount);
    for (let i = 0; i < groupCount; i++) {
      const group = prices.slice(i * perGroup, (i + 1) * perGroup);
      if (group.length === 0) break;
      priceBands.push({ min: group[0], max: group[group.length - 1], count: group.length });
    }
  }
  // Ratings: verified-review average at 4+ and 3+ stars.
  const ratingFilter = listingFilterSql(storeId, opts, "rating");
  const ratingFrom = listingFrom(ratingFilter);
  const { rows: ratingRows } = await client.query(
    `SELECT COUNT(*) FILTER (WHERE avg_rating >= 4)::int AS four, COUNT(*) FILTER (WHERE avg_rating >= 3)::int AS three
     FROM (SELECT p.id, (SELECT AVG(r.rating) FROM reviews r WHERE r.product_id = p.id AND r.status = 'approved') AS avg_rating ${ratingFrom}) AS t`,
    ratingFilter.params,
  );
  const ratings = [
    { minRating: 4, count: ratingRows[0]?.four ?? 0 },
    { minRating: 3, count: ratingRows[0]?.three ?? 0 },
  ];
  // Availability: in stock vs out of stock (untracked = sellable).
  const availFilter = listingFilterSql(storeId, opts, "availability");
  const availFrom = listingFrom(availFilter);
  const { rows: availRows } = await client.query(
    `SELECT COUNT(*) FILTER (WHERE in_stock)::int AS in_count, COUNT(*) FILTER (WHERE NOT in_stock)::int AS out_count
     FROM (SELECT p.id,
       EXISTS (SELECT 1 FROM product_variants v2 WHERE v2.product_id = p.id AND v2.status = 'active' AND (NOT EXISTS (SELECT 1 FROM inventory_records ir WHERE ir.variant_id = v2.id) OR EXISTS (SELECT 1 FROM inventory_records ir WHERE ir.variant_id = v2.id AND ir.available_quantity - ir.reserved_quantity > 0))) AS in_stock
       ${availFrom}) AS t`,
    availFilter.params,
  );
  const availability = [
    { key: "in", count: availRows[0]?.in_count ?? 0 },
    { key: "out", count: availRows[0]?.out_count ?? 0 },
  ];
  return { categories, priceBands, ratings, availability };
}
