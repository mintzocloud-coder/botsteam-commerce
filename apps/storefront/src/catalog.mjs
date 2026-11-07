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
