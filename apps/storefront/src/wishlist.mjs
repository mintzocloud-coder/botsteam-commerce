// @botsteam-commerce/storefront — wishlist + active announcements + search suggestions.
//
// Wishlist owner: the SHA-256 hash of the customer session token
// when signed in, else of the guest cart token — the same hash-only
// discipline as carts (no raw token ever stored). One row per
// (store, owner, product); adding twice is a no-op, not an error.
// On sign-in the guest rows merge into the customer hash.
//
// Announcements: published AND inside their window, in sort order.
// A dismissed bar (cookie dismiss_ann_<id>=1) never renders for
// that browser again. The copy is the owner's words; an expired
// window never renders.
//
// Suggestions: the header search box asks /search/suggest — the
// top 5 active products + top 5 published collections matching the
// query. No fake "popular searches": without query analytics (P5)
// there is nothing honest to suggest beyond real matches.

import { hashCartToken } from "./cart.mjs";
import { buildSearchTsQuery } from "../../../packages/commerce-core/src/reliability-search.mjs";

/** The wishlist owner hash for this request's cookies. */
export function wishlistOwnerHash(cookies) {
  const token = cookies.customer_token || cookies.cart_token;
  return token ? hashCartToken(token) : null;
}

/** Add a product to the wishlist. Returns { added: true } or { added: false } when already there. */
export async function addToWishlist(client, { orgId, storeId, ownerHash, productId, variantId = null }) {
  const { rows: [product] } = await client.query(
    "SELECT id FROM products WHERE store_id = $1 AND id = $2 AND status = 'active'",
    [storeId, productId],
  );
  if (!product) return null;
  if (variantId) {
    const { rows: [variant] } = await client.query(
      "SELECT id FROM product_variants WHERE product_id = $1 AND id = $2 AND status = 'active'",
      [productId, variantId],
    );
    if (!variant) return null;
  }
  const { rows: [row] } = await client.query(
    `INSERT INTO wishlist_items (org_id, store_id, owner_hash, product_id, variant_id)
     VALUES ($1, $2, $3, $4, $5) ON CONFLICT (store_id, owner_hash, product_id) DO NOTHING RETURNING id`,
    [orgId, storeId, ownerHash, productId, variantId],
  );
  return { added: Boolean(row) };
}

/** Remove a product from the wishlist. Returns the number removed (0 or 1). */
export async function removeFromWishlist(client, { storeId, ownerHash, productId }) {
  const { rowCount } = await client.query(
    "DELETE FROM wishlist_items WHERE store_id = $1 AND owner_hash = $2 AND product_id = $3",
    [storeId, ownerHash, productId],
  );
  return rowCount;
}

/** The wishlist's products (active only), newest first. */
export async function listWishlist(client, { storeId, ownerHash }) {
  const { rows } = await client.query(
    `SELECT p.id, p.slug, p.name, p.description, MIN(v.price_minor) AS price_minor, w.variant_id, w.created_at
     FROM wishlist_items w
     JOIN products p ON p.id = w.product_id
     JOIN product_variants v ON v.product_id = p.id
     WHERE w.store_id = $1 AND w.owner_hash = $2 AND p.status = 'active' AND v.status = 'active'
     GROUP BY p.id, w.variant_id, w.created_at ORDER BY w.created_at DESC`,
    [storeId, ownerHash],
  );
  return rows;
}

/** How many items the owner has wishlisted (header count). */
export async function countWishlist(client, { storeId, ownerHash }) {
  if (!ownerHash) return 0;
  const { rows: [row] } = await client.query(
    "SELECT COUNT(*)::int AS n FROM wishlist_items WHERE store_id = $1 AND owner_hash = $2",
    [storeId, ownerHash],
  );
  return row.n;
}

/** Move guest wishlist rows onto the customer hash (sign-in merge). */
export async function mergeGuestWishlist(client, { storeId, guestHash, customerHash }) {
  if (!guestHash || guestHash === customerHash) return 0;
  const { rowCount } = await client.query(
    `UPDATE wishlist_items SET owner_hash = $3 WHERE store_id = $1 AND owner_hash = $2
     AND NOT EXISTS (SELECT 1 FROM wishlist_items w2 WHERE w2.store_id = $1 AND w2.owner_hash = $3 AND w2.product_id = wishlist_items.product_id)`,
    [storeId, guestHash, customerHash],
  );
  // Rows that conflicted with an existing customer row are dropped (the product is already wishlisted).
  await client.query(
    "DELETE FROM wishlist_items WHERE store_id = $1 AND owner_hash = $2",
    [storeId, guestHash],
  );
  return rowCount;
}

/** Announcements live right now for this store (published + in window), minus dismissed ids. */
export async function listActiveAnnouncements(client, { storeId, dismissedIds = [] }) {
  const { rows } = await client.query(
    `SELECT id, message, cta_label, cta_href FROM announcements
     WHERE store_id = $1 AND status = 'published'
       AND (starts_at IS NULL OR starts_at <= now())
       AND (ends_at IS NULL OR ends_at > now())
     ORDER BY sort_order ASC, created_at DESC`,
    [storeId],
  );
  return rows.filter((r) => !dismissedIds.includes(r.id));
}

/** Top matches for the header suggest box: 5 products + 5 collections.
 * Products match by prefix on the NAME via the full-text vector
 * (Wave 0066) — "alp" finds "Alpine" — ranked by ts_rank, then
 * name; a description-only match does not suggest. Collections
 * still match title/slug by ILIKE (they have no search vector). */
export async function suggestSearch(client, storeId, q) {
  const query = (q ?? "").trim();
  if (query.length < 2) return { products: [], collections: [] };
  const tsquery = buildSearchTsQuery(query);
  const { rows: products } = tsquery
    ? await client.query(
      `SELECT p.slug, p.name, MIN(v.price_minor) AS price_minor
         FROM products p JOIN product_variants v ON v.product_id = p.id
        WHERE p.store_id = $1 AND p.status = 'active' AND v.status = 'active'
          AND p.search_vector @@ to_tsquery('english', $2)
          AND to_tsvector('english', p.name) @@ to_tsquery('english', $2)
        GROUP BY p.id ORDER BY ts_rank(p.search_vector, to_tsquery('english', $2)) DESC, p.name ASC LIMIT 5`,
      [storeId, tsquery],
    )
    : { rows: [] };
  const like = `%${query.replace(/[%_\\]/g, (c) => `\\${c}`)}%`;
  const { rows: collections } = await client.query(
    `SELECT kind, slug, title FROM collections
     WHERE store_id = $1 AND status = 'published' AND (title ILIKE $2 OR slug ILIKE $2)
     ORDER BY sort_order ASC, title ASC LIMIT 5`,
    [storeId, like],
  );
  return { products, collections };
}
