// @botsteam-commerce/storefront — catalog reads.
//
// Every function here runs on a client that already has the
// store's org set (see withStoreTx below), so RLS confines every
// read. The storefront is PUBLIC: only status='active' products
// are ever visible, and only status='published' pages.
import { withTransaction } from "@botsteam-commerce/db";
import { setTraceId } from "@botsteam-commerce/commerce-core";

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

/** Name/slug search over active products (no pagination yet — P2-04). */
export async function searchProducts(client, storeId, q, { limit = 20 } = {}) {
  const needle = `%${q.replace(/[%_\\]/g, (c) => `\\${c}`)}%`;
  const { rows } = await client.query(
    `SELECT p.id, p.slug, p.name, p.description, MIN(v.price_minor) AS price_minor
     FROM products p JOIN product_variants v ON v.product_id = p.id
     WHERE p.store_id = $1 AND p.status = 'active' AND v.status = 'active'
       AND (p.name ILIKE $2 OR p.slug ILIKE $2)
     GROUP BY p.id ORDER BY p.created_at ASC LIMIT $3`,
    [storeId, needle, limit],
  );
  return rows;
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

/**
 * The paginated product listing, shared by /shop and /search.
 * Filters: q (name/slug), minPrice/maxPrice (minor units, on the
 * lowest active-variant price), collectionId (members of one
 * collection, in merchandising position order). Sort: newest
 * (default), price_asc, price_desc, name_asc. Page is clamped into
 * [1, totalPages].
 */
export async function listProducts(client, storeId, opts = {}) {
  const q = (opts.q ?? "").trim();
  const minPrice = Number.isInteger(opts.minPrice) && opts.minPrice >= 0 ? opts.minPrice : null;
  const maxPrice = Number.isInteger(opts.maxPrice) && opts.maxPrice >= 0 ? opts.maxPrice : null;
  const sort = SORTS[opts.sort] ? opts.sort : "newest";
  const perPage = Math.min(50, Math.max(1, Number.isInteger(opts.perPage) ? opts.perPage : 12));
  const params = [storeId];
  const where = ["p.store_id = $1", "p.status = 'active'", "v.status = 'active'"];
  const joins = ["JOIN product_variants v ON v.product_id = p.id"];
  if (opts.collectionId) {
    params.push(opts.collectionId);
    joins.push(`JOIN collection_products cp ON cp.product_id = p.id AND cp.collection_id = $${params.length}`);
  }
  if (q) {
    params.push(`%${q.replace(/[%_\\]/g, (c) => `\\${c}`)}%`);
    where.push(`(p.name ILIKE $${params.length} OR p.slug ILIKE $${params.length})`);
  }
  const having = [];
  if (minPrice !== null) {
    params.push(minPrice);
    having.push(`MIN(v.price_minor) >= $${params.length}`);
  }
  if (maxPrice !== null) {
    params.push(maxPrice);
    having.push(`MIN(v.price_minor) <= $${params.length}`);
  }
  const orderBy = opts.collectionId ? "MIN(cp.position) ASC, p.name ASC" : SORTS[sort];
  const from = `FROM products p ${joins.join(" ")} WHERE ${where.join(" AND ")} GROUP BY p.id${having.length ? ` HAVING ${having.join(" AND ")}` : ""}`;
  const { rows: [countRow] } = await client.query(`SELECT COUNT(*)::int AS n FROM (SELECT p.id ${from}) AS t`, params);
  const total = countRow.n;
  const totalPages = Math.max(1, Math.ceil(total / perPage));
  const page = Math.min(totalPages, Math.max(1, Number.isInteger(opts.page) ? opts.page : 1));
  const pageParams = [...params, perPage, (page - 1) * perPage];
  const { rows } = await client.query(
    `SELECT p.id, p.slug, p.name, p.description, MIN(v.price_minor) AS price_minor ${from} ORDER BY ${orderBy} LIMIT $${pageParams.length - 1} OFFSET $${pageParams.length}`,
    pageParams,
  );
  return { items: rows, total, page, perPage, totalPages };
}
