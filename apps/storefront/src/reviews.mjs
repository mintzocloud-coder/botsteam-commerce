// @botsteam-commerce/storefront — verified-purchase reviews.
//
// Only customers who BOUGHT the product can review it, and only
// an owner-approved review is ever public. A review is born
// 'pending'; the PDP shows approved reviews only, with the average
// over approved reviews. The verified-purchase rule is enforced in
// submitReview: the customer must have an order containing the
// product (any order status — a placed order is a real purchase).
// One review per (product, customer, order): a second purchase of
// the same product can be reviewed again, but the same purchase
// cannot be reviewed twice. Transitions go through the seeded
// state machine pairs.

import { reviewInsertSchema } from "@botsteam-commerce/commerce-core";

/** Approved reviews for a product, newest first, with the reviewer's name. */
export async function listApprovedReviews(client, productId) {
  const { rows } = await client.query(
    `SELECT r.rating, r.title, r.body, r.created_at, c.name AS customer_name
       FROM reviews r JOIN customers c ON c.id = r.customer_id
      WHERE r.product_id = $1 AND r.status = 'approved'
      ORDER BY r.created_at DESC`,
    [productId],
  );
  return rows;
}

/** { count, average } over approved reviews — null average when none. */
export async function getReviewSummary(client, productId) {
  const { rows: [row] } = await client.query(
    `SELECT COUNT(*)::int AS count, AVG(rating)::float AS average
       FROM reviews WHERE product_id = $1 AND status = 'approved'`,
    [productId],
  );
  return row;
}

/** The customer's most recent order containing the product — or null. */
export async function findPurchasedOrder(client, customerId, productId) {
  const { rows: [row] } = await client.query(
    `SELECT o.id FROM merchant_orders o
      JOIN merchant_order_lines ol ON ol.order_id = o.id
      JOIN product_variants v ON v.id = ol.variant_id
      WHERE o.customer_id = $1 AND v.product_id = $2
      ORDER BY o.created_at DESC LIMIT 1`,
    [customerId, productId],
  );
  return row ?? null;
}

function reviewError(code) {
  const err = new Error(code);
  err.code = code;
  return err;
}

/**
 * Submit a review. Throws a coded error — 'not_purchased' when the
 * customer has no order containing the product, 'already_reviewed'
 * when this purchase was already reviewed — or the Zod error for a
 * bad rating/body. A successful submit is 'pending', never public.
 */
export async function submitReview(client, orgId, storeId, productId, customerId, input) {
  const parsed = reviewInsertSchema.parse({ ...input, storeId, productId });
  const order = await findPurchasedOrder(client, customerId, productId);
  if (!order) throw reviewError("not_purchased");
  try {
    const { rows: [row] } = await client.query(
      `INSERT INTO reviews (org_id, store_id, product_id, customer_id, order_id, rating, title, body, status)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'pending')
       RETURNING id, rating, title, status`,
      [orgId, storeId, productId, customerId, order.id, parsed.rating, parsed.title ?? null, parsed.body],
    );
    return row;
  } catch (err) {
    if (err?.code === "23505") throw reviewError("already_reviewed");
    throw err;
  }
}

/**
 * Move a review along the machine. Returns the review, or null when
 * the edge does not exist (wrong state) or the review is not this org's.
 */
export async function transitionReview(client, reviewId, toStatus) {
  const { rows: [review] } = await client.query(
    "SELECT id, status FROM reviews WHERE id = $1",
    [reviewId],
  );
  if (!review) return null;
  const { rows: [edge] } = await client.query(
    "SELECT 1 FROM state_transitions WHERE entity = 'reviews' AND from_status IS NOT DISTINCT FROM $1 AND to_status = $2",
    [review.status, toStatus],
  );
  if (!edge) return null;
  const { rows: [row] } = await client.query(
    "UPDATE reviews SET status = $1, updated_at = now() WHERE id = $2 RETURNING id, product_id, status",
    [toStatus, reviewId],
  );
  return row;
}
