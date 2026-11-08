// @botsteam-commerce/storefront — public order tracking (Master Spec Phase 1 slice 3).
//
// Two routes, one rule: an order's status is shown only to someone
// who can prove they placed it.
//   POST /track-order {order_number, email} — the public lookup.
//     A wrong order number and a wrong email give the SAME "not
//     found" answer, so the lookup is not an enumeration oracle.
//     On a match the timeline renders in the POST response itself.
//   GET /order-status/:orderId — the same timeline for a visitor
//     who already holds the cart token that placed the order or a
//     customer session for the order's customer (the same gate as
//     /orders/:id). An order id alone opens nothing: order numbers
//     are sequential and guessable.
// The timeline is the real fulfillment + tracking_events rows.
// No carrier ETA is ever invented: a shipment with no tracking
// events shows "no tracking updates yet", not a made-up date.
// Delivery promises (Wave 0062) ride along from
// cx_delivery_promises: the promised range recorded at placement,
// with its recorded outcome once delivered.

import { listPromisesForOrder } from "../../../packages/commerce-core/src/cx-promises.mjs";

/** The store's org, for the org-scoped promise lookup. */
async function orgIdForStore(client, storeId) {
  const { rows: [store] } = await client.query("SELECT org_id FROM stores WHERE id = $1", [storeId]);
  return store?.org_id ?? null;
}

/** Attach the order's delivery promises (empty when none were recorded). */
async function attachPromises(client, storeId, order) {
  const orgId = await orgIdForStore(client, storeId);
  order.promises = orgId ? await listPromisesForOrder(client, orgId, order.id) : [];
  return order;
}

/** Fulfillments + their tracking events for one order. */
export async function getOrderTracking(client, orderId) {
  const { rows: fulfillments } = await client.query(
    "SELECT id, status, tracking_number, carrier, shipped_at, delivered_at FROM fulfillments WHERE order_id = $1 ORDER BY created_at ASC",
    [orderId],
  );
  for (const f of fulfillments) {
    const { rows: events } = await client.query(
      "SELECT event_type, location, occurred_at FROM tracking_events WHERE fulfillment_id = $1 ORDER BY occurred_at ASC",
      [f.id],
    );
    f.events = events;
  }
  return fulfillments;
}

/**
 * Public lookup: an order by its number, only when the email
 * matches the order's customer. Returns null for a missing order
 * OR a wrong email — deliberately indistinguishable.
 */
export async function lookupOrderByNumberAndEmail(client, { storeId, orderNumber, email }) {
  const { rows: [order] } = await client.query(
    `SELECT o.id, o.order_number, o.status, o.total_minor, o.currency, o.created_at
     FROM merchant_orders o JOIN customers c ON c.id = o.customer_id
     WHERE o.store_id = $1 AND o.order_number = $2 AND lower(c.email) = lower($3)`,
    [storeId, orderNumber, email.trim()],
  );
  if (!order) return null;
  order.fulfillments = await getOrderTracking(client, order.id);
  return attachPromises(client, storeId, order);
}

/**
 * One order for the gated /order-status route. The gate is the
 * SAME one as /orders/:id: the cart token that placed the order.
 * (A signed-in customer uses /account/orders/:id instead.)
 */
export async function getOrderByIdForTracking(client, { storeId, orderId, cartTokenHash }) {
  const { rows: [order] } = await client.query(
    `SELECT o.id, o.order_number, o.status, o.total_minor, o.currency, o.created_at
     FROM merchant_orders o
     JOIN checkout_sessions cs ON cs.id = o.checkout_id
     JOIN carts c ON c.id = cs.cart_id
     WHERE o.store_id = $1 AND o.id = $2 AND c.session_token_hash = $3`,
    [storeId, orderId, cartTokenHash],
  );
  if (!order) return null;
  order.fulfillments = await getOrderTracking(client, order.id);
  return attachPromises(client, storeId, order);
}

/** The store's shipping rules (for the PDP delivery list + the cart's free-shipping progress). */
export async function listShippingRules(client, storeId) {
  const { rows } = await client.query(
    "SELECT country, rate_minor, free_above_minor, currency FROM shipping_rules WHERE store_id = $1 ORDER BY country ASC",
    [storeId],
  );
  return rows;
}
