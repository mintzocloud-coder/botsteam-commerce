// @botsteam-commerce/storefront — collections, categories and merchandised listings.
//
// The storefront is PUBLIC: only status='published' collections are
// ever visible, and only status='active' products inside them. A
// collection and a category are the same table with different kinds
// — /collections/[slug] serves kind 'collection' only and
// /categories/[slug] serves kind 'category' only, so one entity
// never has two indexable URLs (SEO_RULES.md).
//
// Best sellers / trending are computed from REAL order lines —
// never from a fake badge or a made-up count. A product with no
// sales simply does not appear. Deals / sale have no compare-at
// price field to derive from, so they honestly render empty until
// the promotions engine (P4) gives a product a real discount.

/** One published collection/category by slug — or null. */
export async function getPublishedCollection(client, storeId, kind, slug) {
  const { rows: [row] } = await client.query(
    `SELECT id, kind, slug, title, description FROM collections
     WHERE store_id = $1 AND kind = $2 AND slug = $3 AND status = 'published'`,
    [storeId, kind, slug],
  );
  return row ?? null;
}

/** Published collections of one kind, with active-product counts, in merchandising order. */
export async function listPublishedCollections(client, storeId, kind) {
  const { rows } = await client.query(
    `SELECT c.id, c.kind, c.slug, c.title, c.description,
            COUNT(DISTINCT p.id) FILTER (WHERE p.status = 'active')::int AS product_count
     FROM collections c
     LEFT JOIN collection_products cp ON cp.collection_id = c.id
     LEFT JOIN products p ON p.id = cp.product_id
     WHERE c.store_id = $1 AND c.kind = $2 AND c.status = 'published'
     GROUP BY c.id ORDER BY c.sort_order ASC, c.slug ASC`,
    [storeId, kind],
  );
  return rows;
}

/**
 * Best sellers: active products ranked by units actually ordered
 * from this store (merchant_order_lines), most units first. `since`
 * bounds the window (trending = last 30 days); without it the
 * window is all time. Products with no sales in the window are
 * excluded — the ranking never invents demand.
 */
export async function listBestSellers(client, storeId, { since = null, perPage = 12, page = 1 } = {}) {
  const params = [storeId];
  const sinceClause = since ? ` AND o.created_at >= $${params.push(since)}` : "";
  const from = `FROM products p
    JOIN product_variants v ON v.product_id = p.id
    JOIN merchant_order_lines ol ON ol.variant_id = v.id
    JOIN merchant_orders o ON o.id = ol.order_id
    WHERE p.store_id = $1 AND p.status = 'active' AND v.status = 'active'${sinceClause}
    GROUP BY p.id`;
  const { rows: [countRow] } = await client.query(`SELECT COUNT(*)::int AS n FROM (SELECT p.id ${from}) AS t`, params);
  const total = countRow.n;
  const totalPages = Math.max(1, Math.ceil(total / perPage));
  const safePage = Math.min(totalPages, Math.max(1, page));
  const pageParams = [...params, perPage, (safePage - 1) * perPage];
  const { rows } = await client.query(
    `SELECT p.id, p.slug, p.name, p.description, MIN(v.price_minor) AS price_minor, SUM(ol.quantity)::int AS units_sold
     ${from} ORDER BY units_sold DESC, p.name ASC LIMIT $${pageParams.length - 1} OFFSET $${pageParams.length}`,
    pageParams,
  );
  return { items: rows, total, page: safePage, perPage, totalPages };
}
