// @botsteam-commerce/commerce-core — Retention engine (Wave 0063,
// Blueprint §45/§47/§50).
//
// Abandoned carts, cart recovery, winback offers and replenishment
// reminders, all recorded in retention_events (migration 0063).
//
// Honest limits, read off the schema before building:
//
// - Notifications go through the Wave 0060 sender (notifications.mjs)
//   with the `test` provider: rows are QUEUED / recorded as sent,
//   never actually emailed or texted. No function here claims a
//   delivery it did not make.
// - store_flags is BOOLEAN-only (key + enabled, migration 0017) —
//   it cannot hold a number. So the abandonment threshold is a
//   caller argument (default 24h), NOT a flag value: a numeric
//   `abandoned_cart_hours` flag cannot exist without a migration,
//   and this wave does not add one. What the flag DOES hold is the
//   per-store on/off switch `retention-abandoned-carts` (missing
//   row = enabled, the same default-on pattern strategy.mjs uses
//   for selling models).
// - The raw cart token is NEVER stored — only its sha256 hash
//   (carts.session_token_hash). The server cannot reconstruct the
//   token, so a recovery reminder cannot carry a working
//   token-bearing link. The reminder payload therefore carries the
//   cart_id and a recover URL `/cart/recover?cart_id=<id>`; the
//   storefront must add that route (resolve the cart by id, scoped
//   to the store, for an abandoned cart only — see the admin notes
//   in the test file). Nothing here invents a new token scheme.
// - A winback loyalty-points offer is an OFFER in the message
//   only: no loyalty points are granted here (the loyalty ledger
//   belongs to the loyalty module). A winback promotion offer is
//   floor-checked with checkMarginFloor before anything is queued,
//   and refused with a named code when the floor cannot be
//   checked or would break.
// - Replenishment NEVER charges: reminders only. Subscriptions
//   already charge through runSubscriptionCharges with their own
//   floor checks; this module only reminds ahead of the next
//   charge date or the computed reorder date.
// - Intervals are computed from real rows (subscription intervals
//   or the gaps between a customer's paid orders). When no
//   interval is computable the customer is skipped with a named
//   reason in the returned result, never guessed.
//
// Conventions: functions take (client, orgId, ...) first, never
// BEGIN/COMMIT (the caller owns the transaction); per-item work
// runs under a SAVEPOINT so one bad row does not fail a batch.
// Errors are Error objects with a `.code` property.

import { createHash } from "node:crypto";
import { z } from "zod";
import { queueNotification } from "./notifications.mjs";
import { checkMarginFloor } from "./ai-budgets.mjs";
import { actionChurnSignal, detectChurnSignals, listChurnSignals } from "./p1.mjs";

function retentionError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

export const DEFAULT_ABANDONED_CART_THRESHOLD_HOURS = 24;
export const DEFAULT_REPLENISHMENT_DAYS_AHEAD = 7;
export const DEFAULT_WINBACK_LOYALTY_POINTS = 100;
export const ABANDONED_CART_FLAG_KEY = "retention-abandoned-carts";

const PAID_ORDER_STATUSES = ["paid", "processing", "fulfilled", "delivered", "refunded", "partially_refunded"];
const SUBSCRIPTION_INTERVAL_DAYS = { weekly: 7, monthly: 30, quarterly: 90 };

const thresholdSchema = z.number().positive().max(24 * 30);
const daysAheadSchema = z.number().int().min(0).max(90);

const winbackOfferSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("loyalty_points"), points: z.number().int().min(1).max(100000) }),
  z.object({
    kind: z.literal("promotion"),
    promotionId: z.string().uuid(),
    variantId: z.string().uuid(),
    discountedPriceMinor: z.number().int().min(0),
    promotionCode: z.string().trim().min(1).max(50).optional(),
  }),
]);

const listEventsSchema = z.object({
  storeId: z.string().uuid().nullable().optional(),
  kind: z.enum(["cart_abandoned", "cart_recovered", "winback_sent", "replenishment_sent"]).nullable().optional(),
  customerId: z.string().uuid().nullable().optional(),
  cartId: z.string().uuid().nullable().optional(),
  limit: z.number().int().min(1).max(200).default(50),
});

async function getStore(client, orgId, storeId) {
  const { rows: [store] } = await client.query(
    "SELECT id, org_id, default_currency FROM stores WHERE id = $1 AND org_id = $2",
    [storeId, orgId],
  );
  if (!store) throw retentionError("retention_store_not_found", "no such store for this org");
  return store;
}

async function getStores(client, orgId, storeId = null) {
  if (storeId) return [await getStore(client, orgId, storeId)];
  const { rows } = await client.query("SELECT id, org_id, default_currency FROM stores WHERE org_id = $1 ORDER BY created_at", [orgId]);
  return rows;
}

async function insertRetentionEvent(client, orgId, { storeId, kind, customerId = null, cartId = null, orderId = null, channel = null, payload }) {
  const { rows: [event] } = await client.query(
    `INSERT INTO retention_events (org_id, store_id, kind, customer_id, cart_id, order_id, channel, payload)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb) RETURNING *`,
    [orgId, storeId ?? null, kind, customerId, cartId, orderId, channel, JSON.stringify(payload)],
  );
  return event;
}

/**
 * Is abandoned-cart marking switched on for this store? A missing
 * flag row means enabled (default-on, as in strategy.mjs).
 */
export async function isAbandonedCartRetentionEnabled(client, orgId, storeId) {
  await getStore(client, orgId, storeId);
  const { rows: [row] } = await client.query(
    "SELECT enabled FROM store_flags WHERE store_id = $1 AND key = $2 LIMIT 1",
    [storeId, ABANDONED_CART_FLAG_KEY],
  );
  return row ? row.enabled : true;
}

/** Owner toggle for abandoned-cart marking on one store. */
export async function setAbandonedCartRetentionEnabled(client, orgId, { storeId, enabled }) {
  await getStore(client, orgId, storeId);
  const parsedEnabled = z.boolean().parse(enabled);
  const { rows: [row] } = await client.query(
    `INSERT INTO store_flags (org_id, store_id, key, enabled) VALUES ($1, $2, $3, $4)
     ON CONFLICT (store_id, key) DO UPDATE SET enabled = EXCLUDED.enabled, updated_at = now()
     RETURNING *`,
    [orgId, storeId, ABANDONED_CART_FLAG_KEY, parsedEnabled],
  );
  return row;
}

// --- Abandoned carts ---

/**
 * Mark stale active carts as abandoned. A cart qualifies when it is
 * still `active`, has at least one item, its last activity (latest
 * cart-item write, else the cart's own creation) is older than
 * `thresholdHours` (default 24), and no non-cancelled order exists
 * for it. Each newly abandoned cart gets one retention_events row
 * (kind=cart_abandoned). Re-running marks nothing new: the status
 * filter already excludes abandoned carts, and `converted` /
 * `expired` carts are terminal and never re-marked. Stores with
 * the retention flag off are skipped and named in the result.
 */
export async function markAbandonedCarts(client, orgId, { thresholdHours = DEFAULT_ABANDONED_CART_THRESHOLD_HOURS, storeId = null } = {}) {
  const threshold = thresholdSchema.parse(thresholdHours);
  const stores = await getStores(client, orgId, storeId);
  const marked = [];
  const skippedDisabledStores = [];
  for (const store of stores) {
    if (!(await isAbandonedCartRetentionEnabled(client, orgId, store.id))) {
      skippedDisabledStores.push(store.id);
      continue;
    }
    const { rows: candidates } = await client.query(
      `SELECT c.id, c.customer_id,
              COALESCE(MAX(ci.created_at), c.created_at) AS last_activity_at,
              COUNT(ci.id)::int AS item_count,
              COALESCE(SUM(ci.unit_price_minor * ci.quantity), 0)::int AS total_minor
         FROM carts c
         LEFT JOIN cart_items ci ON ci.cart_id = c.id
        WHERE c.store_id = $1 AND c.status = 'active'
          AND NOT EXISTS (
            SELECT 1 FROM merchant_orders mo
            JOIN checkout_sessions cs ON cs.id = mo.checkout_id
            WHERE cs.cart_id = c.id AND mo.status <> 'cancelled'
          )
        GROUP BY c.id, c.customer_id
        HAVING COUNT(ci.id) > 0
          AND COALESCE(MAX(ci.created_at), c.created_at) < now() - ($2::float * interval '1 hour')
        ORDER BY last_activity_at`,
      [store.id, threshold],
    );
    for (const cart of candidates) {
      await client.query("SAVEPOINT retention_mark_cart");
      try {
        await client.query("UPDATE carts SET status = 'abandoned', updated_at = now() WHERE id = $1 AND status = 'active'", [cart.id]);
        const event = await insertRetentionEvent(client, orgId, {
          storeId: store.id,
          kind: "cart_abandoned",
          customerId: cart.customer_id,
          cartId: cart.id,
          payload: {
            thresholdHours: threshold,
            lastActivityAt: cart.last_activity_at,
            itemCount: cart.item_count,
            totalMinor: cart.total_minor,
          },
        });
        await client.query("RELEASE SAVEPOINT retention_mark_cart");
        marked.push({ cartId: cart.id, storeId: store.id, customerId: cart.customer_id, eventId: event.id, itemCount: cart.item_count, totalMinor: cart.total_minor });
      } catch (err) {
        await client.query("ROLLBACK TO SAVEPOINT retention_mark_cart");
        await client.query("RELEASE SAVEPOINT retention_mark_cart");
        throw err;
      }
    }
  }
  return { marked, skippedDisabledStores };
}

// --- Cart recovery ---

/**
 * Queue a recovery reminder for an abandoned cart (test provider:
 * QUEUED only, never actually sent). The payload carries the
 * cart_id and the recover URL — the raw cart token is never stored
 * (only its sha256 hash), so no token-bearing link can be built;
 * the storefront resolves the cart by id through the recover URL.
 * Guest carts (no customer/email) cannot be emailed: the call
 * returns { queued: false, reason: 'no_recipient_email' } instead
 * of inventing a recipient. No retention_events row is written —
 * the reminder has no kind in the 0063 enum; the notification row
 * is the record.
 */
export async function queueCartRecoveryReminder(client, orgId, storeId, cartId, { channel = "email", baseUrl = null } = {}) {
  const parsedChannel = z.enum(["email", "sms", "whatsapp"]).parse(channel);
  await getStore(client, orgId, storeId);
  const { rows: [cart] } = await client.query(
    `SELECT c.id, c.store_id, c.customer_id, c.currency, c.status,
            COALESCE(SUM(ci.unit_price_minor * ci.quantity), 0)::int AS total_minor,
            COUNT(ci.id)::int AS item_count
       FROM carts c LEFT JOIN cart_items ci ON ci.cart_id = c.id
      WHERE c.id = $1 AND c.store_id = $2 GROUP BY c.id`,
    [cartId, storeId],
  );
  if (!cart) throw retentionError("retention_cart_not_found", "no such cart for this store");
  if (cart.status !== "abandoned") throw retentionError("retention_cart_not_abandoned", `only an abandoned cart can get a recovery reminder (status is ${cart.status})`);
  const recoverUrl = `${baseUrl ? baseUrl.replace(/\/$/, "") : ""}/cart/recover?cart_id=${cart.id}`;
  let recipient = null;
  if (cart.customer_id) {
    const { rows: [customer] } = await client.query("SELECT email FROM customers WHERE id = $1", [cart.customer_id]);
    recipient = customer?.email ?? null;
  }
  if (!recipient) {
    return { cartId: cart.id, queued: false, reason: "no_recipient_email", notificationId: null, recoverUrl };
  }
  const payload = { cartId: cart.id, recoverUrl, itemCount: cart.item_count, totalMinor: cart.total_minor, currency: cart.currency };
  const notification = await queueNotification(client, orgId, {
    channel: parsedChannel,
    template: "cart_recovery_reminder",
    recipient,
    payload,
    idempotencyKey: `cart-recovery:${cart.id}`,
    storeId,
    provider: "test",
  });
  return { cartId: cart.id, queued: true, reason: null, notificationId: notification.id, recoverUrl };
}

/**
 * Record that an abandoned cart converted. Called from the
 * place-order path (storefront checkout.mjs, right after the cart
 * flips to `converted`). Writes kind=cart_recovered only when a
 * cart_abandoned event exists for the cart — a cart that was never
 * abandoned is not a recovery. Idempotent per (cart, order).
 */
export async function recordCartRecovered(client, orgId, storeId, cartId, orderId) {
  await getStore(client, orgId, storeId);
  const { rows: [cart] } = await client.query("SELECT id FROM carts WHERE id = $1 AND store_id = $2", [cartId, storeId]);
  if (!cart) throw retentionError("retention_cart_not_found", "no such cart for this store");
  const { rows: [order] } = await client.query(
    `SELECT mo.id FROM merchant_orders mo JOIN checkout_sessions cs ON cs.id = mo.checkout_id
      WHERE mo.id = $1 AND cs.cart_id = $2`,
    [orderId, cartId],
  );
  if (!order) throw retentionError("retention_order_not_for_cart", "that order was not placed from this cart");
  const { rows: [abandoned] } = await client.query(
    "SELECT id FROM retention_events WHERE org_id = $1 AND cart_id = $2 AND kind = 'cart_abandoned' ORDER BY created_at DESC LIMIT 1",
    [orgId, cartId],
  );
  if (!abandoned) return { recovered: false, reason: "cart_was_not_abandoned", event: null };
  const { rows: [existing] } = await client.query(
    "SELECT * FROM retention_events WHERE org_id = $1 AND cart_id = $2 AND order_id = $3 AND kind = 'cart_recovered' LIMIT 1",
    [orgId, cartId, orderId],
  );
  if (existing) return { recovered: false, reason: "already_recorded", event: existing };
  const { rows: [cartRow] } = await client.query("SELECT customer_id FROM carts WHERE id = $1", [cartId]);
  const event = await insertRetentionEvent(client, orgId, {
    storeId,
    kind: "cart_recovered",
    customerId: cartRow?.customer_id ?? null,
    cartId,
    orderId,
    payload: { abandonedEventId: abandoned.id },
  });
  return { recovered: true, reason: null, event };
}

// --- Winback ---

/**
 * Send a winback offer to a churn-flagged customer. The offer is
 * either loyalty points (offered in the message only — no points
 * are granted here) or a promotion: the promotion row must exist
 * and be active, and the post-promotion price for the named
 * variant is floor-checked with checkMarginFloor BEFORE anything
 * is queued. A floor break refuses with
 * `winback_margin_floor_violated`; an uncheckable floor (no
 * primary offer, or no active policy) refuses with
 * `winback_margin_floor_unknown`. When signalId is given, the
 * churn signal must be open; after sending, the signal is
 * actioned with the retention event + offer recorded in its
 * detail (actionChurnSignal no longer only flips status).
 */
export async function sendWinbackOffer(client, orgId, storeId, customerId, { offer, signalId = null, channel = "email" } = {}) {
  const parsedChannel = z.enum(["email", "sms", "whatsapp"]).parse(channel);
  const parsedOffer = winbackOfferSchema.parse(offer ?? {});
  await getStore(client, orgId, storeId);
  const { rows: [customer] } = await client.query("SELECT id, email FROM customers WHERE id = $1 AND org_id = $2", [customerId, orgId]);
  if (!customer) throw retentionError("retention_customer_not_found", "no such customer for this org");
  let signal = null;
  if (signalId) {
    const { rows: [row] } = await client.query(
      "SELECT * FROM p1_churn_signals WHERE id = $1 AND org_id = $2 AND store_id = $3 AND customer_id = $4",
      [signalId, orgId, storeId, customerId],
    );
    if (!row) throw retentionError("retention_churn_signal_not_found", "no such churn signal for this customer and store");
    if (row.status !== "open") throw retentionError("retention_churn_signal_not_open", `only an open churn signal can take a winback offer (status is ${row.status})`);
    signal = row;
  }
  let marginFloor = null;
  if (parsedOffer.kind === "promotion") {
    const { rows: [promotion] } = await client.query(
      "SELECT id, status FROM promotions WHERE id = $1 AND org_id = $2 AND store_id = $3",
      [parsedOffer.promotionId, orgId, storeId],
    );
    if (!promotion) throw retentionError("retention_promotion_not_found", "no such promotion for this store");
    if (promotion.status !== "active") throw retentionError("retention_promotion_not_active", `only an active promotion can be offered (status is ${promotion.status})`);
    let check;
    try {
      check = await checkMarginFloor(client, orgId, { variantId: parsedOffer.variantId, priceMinor: parsedOffer.discountedPriceMinor });
    } catch (err) {
      if (err.code === "no_policy") {
        throw retentionError("winback_margin_floor_unknown", "no active authority policy — the margin floor cannot be checked, so no discount is offered");
      }
      throw err;
    }
    marginFloor = check;
    if (check.passes === null) {
      throw retentionError("winback_margin_floor_unknown", check.reason);
    }
    if (!check.passes) {
      throw retentionError(
        "winback_margin_floor_violated",
        `the winback price ${parsedOffer.discountedPriceMinor} is below the margin floor ${check.floorPriceMinor} (cost ${check.costMinor} + ${check.marginFloorBps} bps)`,
      );
    }
  }
  const offerKey = createHash("sha256").update(JSON.stringify(parsedOffer)).digest("hex").slice(0, 12);
  const notification = await queueNotification(client, orgId, {
    channel: parsedChannel,
    template: "winback_offer",
    recipient: customer.email,
    payload: { customerId, signalId: signal?.id ?? null, offer: parsedOffer, marginFloor },
    idempotencyKey: `winback:${customerId}:${signal?.id ?? "direct"}:${offerKey}`,
    storeId,
    provider: "test",
  });
  const event = await insertRetentionEvent(client, orgId, {
    storeId,
    kind: "winback_sent",
    customerId,
    channel: parsedChannel,
    payload: { offer: parsedOffer, signalId: signal?.id ?? null, notificationId: notification.id, marginFloor },
  });
  if (signal) {
    await actionChurnSignal(client, orgId, signal.id, { retentionEventId: event.id, offer: parsedOffer });
  }
  return { event, notificationId: notification.id, offer: parsedOffer, marginFloor, signalId: signal?.id ?? null };
}

/**
 * Batch winback: detect fresh churn signals per store, then offer
 * each open signal once. Customers already sent a winback for a
 * signal are skipped (named in the result). The default offer is
 * loyalty points — a promotion offer needs a caller-supplied
 * variant + floor-checked price, so the scheduler never invents
 * a discount.
 */
export async function sendWinbackBatch(client, orgId, { storeId = null, offer = { kind: "loyalty_points", points: DEFAULT_WINBACK_LOYALTY_POINTS } } = {}) {
  const stores = await getStores(client, orgId, storeId);
  const sent = [];
  const skipped = [];
  for (const store of stores) {
    await detectChurnSignals(client, orgId, store.id);
    const signals = await listChurnSignals(client, orgId, store.id, { status: "open" });
    for (const signal of signals) {
      await client.query("SAVEPOINT retention_winback");
      try {
        const { rows: [already] } = await client.query(
          "SELECT id FROM retention_events WHERE org_id = $1 AND kind = 'winback_sent' AND payload ->> 'signalId' = $2 LIMIT 1",
          [orgId, signal.id],
        );
        if (already) {
          skipped.push({ signalId: signal.id, customerId: signal.customer_id, storeId: store.id, reason: "winback_already_sent" });
          await client.query("RELEASE SAVEPOINT retention_winback");
          continue;
        }
        const result = await sendWinbackOffer(client, orgId, store.id, signal.customer_id, { offer, signalId: signal.id });
        await client.query("RELEASE SAVEPOINT retention_winback");
        sent.push({ signalId: signal.id, customerId: signal.customer_id, storeId: store.id, eventId: result.event.id, notificationId: result.notificationId });
      } catch (err) {
        await client.query("ROLLBACK TO SAVEPOINT retention_winback");
        await client.query("RELEASE SAVEPOINT retention_winback");
        skipped.push({ signalId: signal.id, customerId: signal.customer_id, storeId: store.id, reason: err.code ?? "winback_error", message: err.message });
      }
    }
  }
  return { stores: stores.length, sent, skipped };
}

// --- Replenishment ---

function median(values) {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid] : Math.round((sorted[mid - 1] + sorted[mid]) / 2);
}

async function queueReplenishment(client, orgId, { storeId, customerId, variantId, intervalDays, source, sourceRef, dueDate, lastOrderAt, extraPayload }) {
  const { rows: [customer] } = await client.query("SELECT email FROM customers WHERE id = $1", [customerId]);
  if (!customer) return { sent: false, reason: "customer_not_found" };
  const payload = {
    source,
    variantId,
    intervalDays,
    dueDate: dueDate instanceof Date ? dueDate.toISOString() : dueDate,
    lastOrderAt: lastOrderAt instanceof Date ? lastOrderAt.toISOString() : lastOrderAt,
    ...extraPayload,
  };
  const notification = await queueNotification(client, orgId, {
    channel: "email",
    template: "replenishment_reminder",
    recipient: customer.email,
    payload,
    idempotencyKey: `replenishment:${source}:${sourceRef}`,
    storeId,
    provider: "test",
  });
  const event = await insertRetentionEvent(client, orgId, {
    storeId,
    kind: "replenishment_sent",
    customerId,
    channel: "email",
    payload: { ...payload, notificationId: notification.id },
  });
  return { sent: true, eventId: event.id, notificationId: notification.id };
}

/**
 * Queue replenishment reminders. Two sources, both from real rows:
 *
 * - Active subscriptions whose next_charge_date falls within
 *   `daysAhead` (default 7): the interval comes from the
 *   subscription record itself. No charge is made here.
 * - Repeat buyers: per (store, customer, variant) with at least
 *   two paid orders, the reorder interval is the median gap
 *   between consecutive paid orders; a reminder is due when the
 *   next reorder date falls within `daysAhead` either side of
 *   today. Customers with fewer than two paid orders for a
 *   variant have no computable interval and are skipped with
 *   reason `no_reorder_interval`. A customer already covered by
 *   an active subscription for the same variant gets the
 *   subscription reminder only.
 *
 * Already-reminded cycles are skipped (same subscription +
 * next_charge_date, or same customer + variant + last order).
 * The returned `skipped` list names every reason — unknowns stay
 * unknown, never guessed.
 */
export async function queueReplenishmentReminders(client, orgId, { daysAhead = DEFAULT_REPLENISHMENT_DAYS_AHEAD, storeId = null } = {}) {
  const ahead = daysAheadSchema.parse(daysAhead);
  const stores = await getStores(client, orgId, storeId);
  const sent = [];
  const skipped = [];
  const today = new Date();
  today.setUTCHours(0, 0, 0, 0);
  const horizon = new Date(today.getTime() + ahead * 86400e3);

  for (const store of stores) {
    // Source 1: active subscriptions due within the window.
    const { rows: subs } = await client.query(
      `SELECT s.* FROM d2c_subscriptions s
        WHERE s.org_id = $1 AND s.store_id = $2 AND s.status = 'active' AND s.next_charge_date <= $3
        ORDER BY s.next_charge_date`,
      [orgId, store.id, horizon.toISOString().slice(0, 10)],
    );
    for (const sub of subs) {
      await client.query("SAVEPOINT retention_replenish_sub");
      try {
        const nextChargeDate = sub.next_charge_date instanceof Date
          ? sub.next_charge_date.toISOString().slice(0, 10)
          : String(sub.next_charge_date).slice(0, 10);
        const { rows: [already] } = await client.query(
          "SELECT id FROM retention_events WHERE org_id = $1 AND kind = 'replenishment_sent' AND payload ->> 'subscriptionId' = $2 AND payload ->> 'nextChargeDate' = $3 LIMIT 1",
          [orgId, sub.id, nextChargeDate],
        );
        if (already) {
          skipped.push({ customerId: sub.customer_id, variantId: sub.variant_id, source: "subscription", reason: "already_reminded" });
          await client.query("RELEASE SAVEPOINT retention_replenish_sub");
          continue;
        }
        const intervalDays = SUBSCRIPTION_INTERVAL_DAYS[sub.interval];
        const result = await queueReplenishment(client, orgId, {
          storeId: store.id,
          customerId: sub.customer_id,
          variantId: sub.variant_id,
          intervalDays,
          source: "subscription",
          sourceRef: `${sub.id}:${nextChargeDate}`,
          dueDate: sub.next_charge_date,
          lastOrderAt: null,
          extraPayload: { subscriptionId: sub.id, interval: sub.interval, nextChargeDate, quantity: Number(sub.quantity) },
        });
        await client.query("RELEASE SAVEPOINT retention_replenish_sub");
        if (result.sent) sent.push({ customerId: sub.customer_id, variantId: sub.variant_id, source: "subscription", eventId: result.eventId, notificationId: result.notificationId });
        else skipped.push({ customerId: sub.customer_id, variantId: sub.variant_id, source: "subscription", reason: result.reason });
      } catch (err) {
        await client.query("ROLLBACK TO SAVEPOINT retention_replenish_sub");
        await client.query("RELEASE SAVEPOINT retention_replenish_sub");
        skipped.push({ customerId: sub.customer_id, variantId: sub.variant_id, source: "subscription", reason: err.code ?? "replenishment_error", message: err.message });
      }
    }

    // Source 2: repeat-purchase intervals from paid order history.
    const { rows: orderRows } = await client.query(
      `SELECT mo.customer_id, mol.variant_id, mo.created_at
         FROM merchant_orders mo JOIN merchant_order_lines mol ON mol.order_id = mo.id
        WHERE mo.store_id = $1 AND mo.status = ANY($2) AND mo.customer_id IS NOT NULL
        ORDER BY mo.customer_id, mol.variant_id, mo.created_at`,
      [store.id, PAID_ORDER_STATUSES],
    );
    const groups = new Map();
    for (const row of orderRows) {
      const key = `${row.customer_id}|${row.variant_id}`;
      if (!groups.has(key)) groups.set(key, { customerId: row.customer_id, variantId: row.variant_id, dates: [] });
      groups.get(key).dates.push(new Date(row.created_at));
    }
    for (const group of groups.values()) {
      await client.query("SAVEPOINT retention_replenish_repeat");
      try {
        const uniqueDates = [...new Map(group.dates.map((d) => [d.toISOString(), d])).values()].sort((a, b) => a - b);
        if (uniqueDates.length < 2) {
          skipped.push({ customerId: group.customerId, variantId: group.variantId, source: "repeat_purchase", reason: "no_reorder_interval", detail: "only one paid order for this variant — no gap to measure" });
          await client.query("RELEASE SAVEPOINT retention_replenish_repeat");
          continue;
        }
        const gapsDays = [];
        for (let i = 1; i < uniqueDates.length; i += 1) {
          gapsDays.push(Math.round((uniqueDates[i] - uniqueDates[i - 1]) / 86400e3));
        }
        const intervalDays = median(gapsDays);
        if (!intervalDays || intervalDays <= 0) {
          skipped.push({ customerId: group.customerId, variantId: group.variantId, source: "repeat_purchase", reason: "no_reorder_interval", detail: "order gaps do not yield a positive interval" });
          await client.query("RELEASE SAVEPOINT retention_replenish_repeat");
          continue;
        }
        const lastOrderAt = uniqueDates[uniqueDates.length - 1];
        const dueDate = new Date(lastOrderAt.getTime() + intervalDays * 86400e3);
        const windowStart = new Date(dueDate.getTime() - ahead * 86400e3);
        const windowEnd = new Date(dueDate.getTime() + ahead * 86400e3);
        if (today < windowStart || today > windowEnd) {
          await client.query("RELEASE SAVEPOINT retention_replenish_repeat");
          continue;
        }
        const { rows: [hasSub] } = await client.query(
          "SELECT id FROM d2c_subscriptions WHERE org_id = $1 AND store_id = $2 AND customer_id = $3 AND variant_id = $4 AND status = 'active' LIMIT 1",
          [orgId, store.id, group.customerId, group.variantId],
        );
        if (hasSub) {
          skipped.push({ customerId: group.customerId, variantId: group.variantId, source: "repeat_purchase", reason: "covered_by_subscription" });
          await client.query("RELEASE SAVEPOINT retention_replenish_repeat");
          continue;
        }
        const { rows: [already] } = await client.query(
          "SELECT id FROM retention_events WHERE org_id = $1 AND kind = 'replenishment_sent' AND payload ->> 'source' = 'repeat_purchase' AND customer_id = $2 AND payload ->> 'variantId' = $3 AND payload ->> 'lastOrderAt' = $4 LIMIT 1",
          [orgId, group.customerId, group.variantId, lastOrderAt.toISOString()],
        );
        if (already) {
          skipped.push({ customerId: group.customerId, variantId: group.variantId, source: "repeat_purchase", reason: "already_reminded" });
          await client.query("RELEASE SAVEPOINT retention_replenish_repeat");
          continue;
        }
        const result = await queueReplenishment(client, orgId, {
          storeId: store.id,
          customerId: group.customerId,
          variantId: group.variantId,
          intervalDays,
          source: "repeat_purchase",
          sourceRef: `${group.customerId}:${group.variantId}:${lastOrderAt.toISOString().slice(0, 10)}`,
          dueDate,
          lastOrderAt,
          extraPayload: { orderCount: uniqueDates.length, gapsDays },
        });
        await client.query("RELEASE SAVEPOINT retention_replenish_repeat");
        if (result.sent) sent.push({ customerId: group.customerId, variantId: group.variantId, source: "repeat_purchase", eventId: result.eventId, notificationId: result.notificationId });
        else skipped.push({ customerId: group.customerId, variantId: group.variantId, source: "repeat_purchase", reason: result.reason });
      } catch (err) {
        await client.query("ROLLBACK TO SAVEPOINT retention_replenish_repeat");
        await client.query("RELEASE SAVEPOINT retention_replenish_repeat");
        skipped.push({ customerId: group.customerId, variantId: group.variantId, source: "repeat_purchase", reason: err.code ?? "replenishment_error", message: err.message });
      }
    }
  }
  return { sent, skipped };
}

// --- Read helper (for the admin pages; a later agent builds them) ---

export async function listRetentionEvents(client, orgId, input = {}) {
  const { storeId, kind, customerId, cartId, limit } = listEventsSchema.parse(input ?? {});
  const conditions = ["org_id = $1"];
  const params = [orgId];
  if (storeId) { params.push(storeId); conditions.push(`store_id = $${params.length}`); }
  if (kind) { params.push(kind); conditions.push(`kind = $${params.length}`); }
  if (customerId) { params.push(customerId); conditions.push(`customer_id = $${params.length}`); }
  if (cartId) { params.push(cartId); conditions.push(`cart_id = $${params.length}`); }
  params.push(limit);
  const { rows } = await client.query(
    `SELECT id, org_id, store_id, kind, customer_id, cart_id, order_id, channel, payload, created_at
     FROM retention_events WHERE ${conditions.join(" AND ")}
     ORDER BY created_at DESC LIMIT $${params.length}`,
    params,
  );
  return rows;
}
