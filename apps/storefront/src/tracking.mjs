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
//   GET /track?tracking_id=&order_ref= — public lookup by tracking
//     number + order number (Wave 0074). A wrong tracking number
//     and a wrong order number give the SAME "not found" answer.
//   GET /orders/:id/track — the same timeline as /order-status,
//     under the same cart-token gate (Wave 0074).
// The timeline is the real fulfillment + tracking_events rows.
// No carrier ETA is ever invented: a shipment with no tracking
// events shows "no tracking updates yet", not a made-up date.
// Delivery promises (Wave 0062) ride along from
// cx_delivery_promises: the promised range recorded at placement,
// with its recorded outcome once delivered.
// An open NDR case (Wave 0074) rides along per fulfilment as
// `ndrCase` — a delivery issue is never hidden from the customer
// who can prove the order is theirs.

import { listPromisesForOrder } from "../../../packages/commerce-core/src/cx-promises.mjs";
import { NDR_REASONS } from "../../../packages/commerce-core/src/ndr.mjs";

/** Plain-words labels for the Wave 0074 tracking event vocabulary (unknown/legacy types fall back to the raw value). */
export const TRACKING_EVENT_LABELS = {
  label_created: "Shipping label created",
  picked_up: "Picked up by the carrier",
  in_transit: "In transit",
  out_for_delivery: "Out for delivery",
  delivered: "Delivered",
  exception: "Delivery issue",
  returned_to_origin: "Returned to sender",
  lost: "Lost in transit",
};

/** Plain-words labels for fulfilment statuses. */
export const SHIPMENT_STATUS_LABELS = {
  pending: "waiting to be packed",
  packed: "packed",
  shipped: "shipped",
  delivered: "delivered",
  cancelled: "cancelled",
  failed: "delivery failed",
};

export function trackingEventLabel(eventType) {
  return TRACKING_EVENT_LABELS[eventType] ?? eventType;
}

export function shipmentStatusLabel(status) {
  return SHIPMENT_STATUS_LABELS[status] ?? status;
}

/** The canonical NDR reason label, or the raw reason when unknown. */
export function ndrReasonLabel(reason) {
  return NDR_REASONS.find((r) => r.reason === reason)?.label ?? reason;
}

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

/** Fulfillments + their tracking events for one order. Events carry a plain-words `label`; fulfilments a `statusLabel`. */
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
    f.events = events.map((e) => ({ ...e, label: trackingEventLabel(e.event_type) }));
    f.statusLabel = shipmentStatusLabel(f.status);
    f.ndrCase = null;
  }
  return fulfillments;
}

/**
 * Attach the open NDR case (if any) to each fulfilment as
 * `ndrCase` (null when none is open). Terminal cases (rma /
 * returned_to_origin) are closed, not open, and attach nothing.
 */
export async function attachNdrCases(client, orgId, fulfillments) {
  for (const f of fulfillments) {
    const { rows: [c] } = await client.query(
      `SELECT id, reason, status, attempt_count, max_attempts, sla_due_at, escalated_at, created_at
         FROM shipment_ndr_cases
        WHERE org_id = $1 AND fulfillment_id = $2 AND status NOT IN ('rma', 'returned_to_origin')
        ORDER BY created_at DESC LIMIT 1`,
      [orgId, f.id],
    );
    f.ndrCase = c
      ? {
          id: c.id,
          reason: c.reason,
          reasonLabel: ndrReasonLabel(c.reason),
          status: c.status,
          attemptCount: Number(c.attempt_count),
          maxAttempts: Number(c.max_attempts),
          slaDueAt: c.sla_due_at,
          escalatedAt: c.escalated_at,
          createdAt: c.created_at,
        }
      : null;
  }
  return fulfillments;
}

/** Attach open NDR cases to an order's fulfilments when the org is known. */
async function attachOrderNdrCases(client, storeId, order) {
  const orgId = await orgIdForStore(client, storeId);
  if (orgId) await attachNdrCases(client, orgId, order.fulfillments);
  return order;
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
  await attachOrderNdrCases(client, storeId, order);
  return attachPromises(client, storeId, order);
}

/**
 * Public lookup by tracking number + order number (GET /track,
 * GET /v1/track). Returns null for a missing tracking number OR
 * a wrong order number — deliberately indistinguishable, so the
 * lookup is not an enumeration oracle. The returned order
 * carries only the matching fulfilment, with its real events
 * and any open NDR case — never another customer's data.
 */
export async function lookupShipmentByTrackingAndOrderRef(client, { storeId, trackingNumber, orderNumber }) {
  const tracking = (trackingNumber ?? "").trim();
  const ref = (orderNumber ?? "").trim();
  const { rows: [order] } = await client.query(
    `SELECT o.id, o.order_number, o.status, o.total_minor, o.currency, o.created_at
     FROM merchant_orders o
     JOIN fulfillments f ON f.order_id = o.id
     WHERE o.store_id = $1 AND f.tracking_number = $2 AND o.order_number = $3`,
    [storeId, tracking, ref],
  );
  if (!order) return null;
  const fulfillments = await getOrderTracking(client, order.id);
  order.fulfillments = fulfillments.filter((f) => f.tracking_number === tracking);
  await attachOrderNdrCases(client, storeId, order);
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
  await attachOrderNdrCases(client, storeId, order);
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
