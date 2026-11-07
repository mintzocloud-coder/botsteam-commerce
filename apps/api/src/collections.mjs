// @botsteam-commerce/api — collections + categories (Master Spec Phase 1 slice 1).
//
// Pure DB functions: the caller supplies a pg client inside a
// transaction (the API handlers run them in withOrgTx; tests run
// them in asOrg). One table serves both routes: kind 'collection'
// renders at /collections/[slug], kind 'category' at
// /categories/[slug]. Merchandising is manual in v1 —
// collection_products carries an explicit position (pin = low
// position); rule-based collections arrive with the promotions work.
//
// Errors: not-found returns null; wrong-state throws an Error with
// a machine-readable `code` the router translates to HTTP; a
// duplicate (store, kind, slug) surfaces as the Postgres 23505 the
// router maps to 409.

import {
  collectionInsertSchema,
  collectionProductInsertSchema,
} from "@botsteam-commerce/commerce-core";

const COLLECTION_COLUMNS =
  "id, org_id, store_id, kind, slug, title, description, status, sort_order, created_at, updated_at";

function toCollection(row) {
  if (!row) return null;
  return {
    id: row.id,
    org_id: row.org_id,
    store_id: row.store_id,
    kind: row.kind,
    slug: row.slug,
    title: row.title,
    description: row.description,
    status: row.status,
    sort_order: row.sort_order,
    product_count: row.product_count === undefined ? 0 : Number(row.product_count),
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

function coded(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

/** Create a collection or category (draft). */
export async function createCollection(client, input) {
  const parsed = collectionInsertSchema.parse(input);
  const { rows: [row] } = await client.query(
    `INSERT INTO collections (org_id, store_id, kind, slug, title, description, status, sort_order)
     VALUES ((SELECT org_id FROM stores WHERE id = $1), $1, $2, $3, $4, $5, $6, $7)
     RETURNING ${COLLECTION_COLUMNS}`,
    [
      parsed.storeId,
      parsed.kind,
      parsed.slug,
      parsed.title,
      parsed.description ?? null,
      parsed.status,
      parsed.sortOrder,
    ],
  );
  return toCollection(row);
}

/** List a store's collections (optionally one kind), with product counts. */
export async function listCollections(client, { orgId, storeId, kind }) {
  const { rows } = await client.query(
    `SELECT c.${COLLECTION_COLUMNS.replaceAll(", ", ", c.")}, COUNT(cp.id)::int AS product_count
     FROM collections c LEFT JOIN collection_products cp ON cp.collection_id = c.id
     WHERE c.org_id = $1 AND c.store_id = $2 AND ($3::text IS NULL OR c.kind = $3)
     GROUP BY c.id ORDER BY c.sort_order ASC, c.slug ASC`,
    [orgId, storeId, kind ?? null],
  );
  return rows.map(toCollection);
}

/** One collection by id (store-scoped), with its product count. */
export async function getCollection(client, { orgId, storeId, collectionId }) {
  const { rows: [row] } = await client.query(
    `SELECT c.${COLLECTION_COLUMNS.replaceAll(", ", ", c.")}, COUNT(cp.id)::int AS product_count
     FROM collections c LEFT JOIN collection_products cp ON cp.collection_id = c.id
     WHERE c.org_id = $1 AND c.store_id = $2 AND c.id = $3 GROUP BY c.id`,
    [orgId, storeId, collectionId],
  );
  return toCollection(row);
}

/** The collection's products, in merchandising order (position, then name). */
export async function listCollectionProducts(client, { orgId, storeId, collectionId }) {
  const { rows } = await client.query(
    `SELECT p.id, p.slug, p.name, p.status
     FROM collection_products cp
     JOIN collections c ON c.id = cp.collection_id
     JOIN products p ON p.id = cp.product_id
     WHERE c.org_id = $1 AND c.store_id = $2 AND c.id = $3
     ORDER BY cp.position ASC, p.name ASC`,
    [orgId, storeId, collectionId],
  );
  return rows.map((r) => ({ id: r.id, slug: r.slug, name: r.name, status: r.status }));
}

/** Add a product to a collection. Returns { added: true } or { added: false } when already a member. */
export async function addCollectionProduct(client, input) {
  const parsed = collectionProductInsertSchema.parse(input);
  const collection = await getCollection(client, {
    orgId: input.orgId,
    storeId: input.storeId,
    collectionId: input.collectionId,
  });
  if (!collection) return null;
  const { rows: [product] } = await client.query(
    "SELECT id FROM products WHERE store_id = $1 AND id = $2",
    [input.storeId, parsed.productId],
  );
  if (!product) throw coded("product_not_found", "product not found in this store");
  const { rows: [row] } = await client.query(
    `INSERT INTO collection_products (collection_id, product_id, position) VALUES ($1, $2, $3)
     ON CONFLICT (collection_id, product_id) DO NOTHING
     RETURNING id`,
    [input.collectionId, parsed.productId, parsed.position],
  );
  return { added: Boolean(row) };
}

/** Remove a product from a collection. Returns the number removed (0 or 1). */
export async function removeCollectionProduct(client, { orgId, storeId, collectionId, productId }) {
  const collection = await getCollection(client, { orgId, storeId, collectionId });
  if (!collection) return null;
  const { rowCount } = await client.query(
    "DELETE FROM collection_products WHERE collection_id = $1 AND product_id = $2",
    [collectionId, productId],
  );
  return rowCount;
}

/** Walk a collection through the machine (draft -> published). */
export async function publishCollection(client, { orgId, storeId, collectionId }) {
  const collection = await getCollection(client, { orgId, storeId, collectionId });
  if (!collection) return null;
  if (collection.status !== "draft") {
    throw coded("collection_not_draft", "only a draft collection can be published");
  }
  const { rows: [row] } = await client.query(
    `UPDATE collections SET status = 'published', updated_at = now() WHERE id = $1 RETURNING ${COLLECTION_COLUMNS}`,
    [collectionId],
  );
  return toCollection(row);
}

/** Walk a collection back (published -> draft). */
export async function unpublishCollection(client, { orgId, storeId, collectionId }) {
  const collection = await getCollection(client, { orgId, storeId, collectionId });
  if (!collection) return null;
  if (collection.status !== "published") {
    throw coded("collection_not_published", "only a published collection can be unpublished");
  }
  const { rows: [row] } = await client.query(
    `UPDATE collections SET status = 'draft', updated_at = now() WHERE id = $1 RETURNING ${COLLECTION_COLUMNS}`,
    [collectionId],
  );
  return toCollection(row);
}
