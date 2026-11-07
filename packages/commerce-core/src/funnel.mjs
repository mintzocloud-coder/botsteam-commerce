// @botsteam-commerce/commerce-core — P5-03 funnel instrumentation
// and reconciliation.
//
// The funnel is built ONLY from recorded facts (analytics_facts)
// and source records (carts, checkout_sessions, merchant_orders):
//   product_view  — consent-gated buyer behaviour, NOT recorded
//                   (P5-01). The step is shown as unknown, never
//                   as zero, with the reason stated.
//   cart_add      — cart_item_added events (one per add; the funnel
//                   counts DISTINCT carts, not items).
//   checkout      — checkout_started events (one per session).
//   placed        — order_placed events (one per order).
//   paid          — order_paid events (one per order).
//
// Recording is best-effort: recordEventSafe runs the insert behind
// a SAVEPOINT inside the caller's transaction, so a recording
// failure never aborts the cart, checkout or order it describes.
// The gap it leaves is exactly what reconcileFunnel reports —
// events vs source records, per step, with sample ids.
//
// Conversion rates use the registry rule (zero denominator -> 0);
// the funnel never invents a product_view count.

import { recordAnalyticsEvent, ANALYTICS_EVENT_TYPES } from "./analytics.mjs";

export const FUNNEL_STEPS = [
  { key: "product_view", label: "Product views", eventType: "product_view" },
  { key: "cart_add", label: "Carts with an item added", eventType: "cart_item_added" },
  { key: "checkout", label: "Checkouts started", eventType: "checkout_started" },
  { key: "placed", label: "Orders placed", eventType: "order_placed" },
  { key: "paid", label: "Orders paid", eventType: "order_paid" },
];

/** Best-effort recording inside the caller's transaction. */
export async function recordEventSafe(client, orgId, event) {
  if (!orgId) return { recorded: false, reason: "no org" };
  try {
    await client.query("SAVEPOINT funnel_event");
    const result = await recordAnalyticsEvent(client, orgId, event);
    await client.query("RELEASE SAVEPOINT funnel_event");
    return { recorded: !result.duplicate, duplicate: result.duplicate };
  } catch (err) {
    try {
      await client.query("ROLLBACK TO SAVEPOINT funnel_event");
      await client.query("RELEASE SAVEPOINT funnel_event");
    } catch {
      // The outer transaction is already gone; nothing to save.
    }
    console.error(`funnel event not recorded (${event.type}): ${err.code ?? err.message}`);
    return { recorded: false, reason: err.code ?? err.message };
  }
}

/** The funnel for a window: counts per step + conversion rates. */
export async function getFunnel(client, orgId, { from, to }) {
  const steps = [];
  for (const step of FUNNEL_STEPS) {
    const definition = ANALYTICS_EVENT_TYPES[step.eventType];
    if (!definition.implemented) {
      steps.push({ ...step, count: null, status: "unknown", note: `${step.eventType} is consent-gated buyer behaviour and is not recorded yet` });
      continue;
    }
    const distinctKey = step.eventType === "cart_item_added" ? "payload->>'cartId'" : step.eventType === "checkout_started" ? "payload->>'checkoutId'" : "payload->>'orderId'";
    const { rows: [row] } = await client.query(
      `SELECT count(DISTINCT ${distinctKey})::int AS n FROM analytics_facts
        WHERE org_id = $1 AND event_type = $2 AND occurred_at >= $3 AND occurred_at < $4`,
      [orgId, step.eventType, from, to],
    );
    steps.push({ ...step, count: row.n, status: "measured", note: null });
  }
  for (let i = 1; i < steps.length; i++) {
    const prev = steps[i - 1];
    const cur = steps[i];
    if (prev.count === null || cur.count === null) {
      cur.conversionFromPrevious = null;
    } else if (prev.count === 0) {
      cur.conversionFromPrevious = 0;
    } else {
      cur.conversionFromPrevious = cur.count / prev.count;
    }
  }
  steps[0].conversionFromPrevious = null;
  return { from, to, steps };
}

/** Reconciliation: event counts vs the source records, per step. */
export async function reconcileFunnel(client, orgId, { from, to }) {
  const checks = [];
  const compare = async (key, label, eventType, recordSql, recordParams, idSql) => {
    const { rows: [events] } = await client.query(
      `SELECT count(*)::int AS n FROM analytics_facts WHERE org_id = $1 AND event_type = $2 AND occurred_at >= $3 AND occurred_at < $4`,
      [orgId, eventType, from, to],
    );
    const { rows: [records] } = await client.query(recordSql, recordParams);
    const missing = [];
    const orphaned = [];
    if (events.n !== records.n) {
      const { rows: m } = await client.query(
        `SELECT id::text AS id FROM (${idSql}) missing LIMIT 5`,
        [orgId, from, to],
      );
      missing.push(...m.map((r) => r.id));
    }
    checks.push({
      key,
      label,
      events: events.n,
      records: records.n,
      status: events.n === records.n ? "match" : "mismatch",
      missingEventIds: missing,
      orphanedEventIds: orphaned,
    });
  };
  await compare(
    "cart_add", "Cart items added",
    "cart_item_added",
    `SELECT count(*)::int AS n FROM cart_items ci JOIN carts c ON c.id = ci.cart_id JOIN stores s ON s.id = c.store_id WHERE s.org_id = $1 AND ci.created_at >= $2 AND ci.created_at < $3`,
    [orgId, from, to],
    `SELECT ci.id FROM cart_items ci JOIN carts c ON c.id = ci.cart_id JOIN stores s ON s.id = c.store_id WHERE s.org_id = $1 AND ci.created_at >= $2 AND ci.created_at < $3 AND NOT EXISTS (SELECT 1 FROM analytics_facts f WHERE f.org_id = $1 AND f.event_type = 'cart_item_added' AND f.source_event_id = 'cart_item:' || ci.id)`,
  );
  await compare(
    "checkout", "Checkouts started",
    "checkout_started",
    `SELECT count(*)::int AS n FROM checkout_sessions cs JOIN carts c ON c.id = cs.cart_id JOIN stores s ON s.id = c.store_id WHERE s.org_id = $1 AND cs.created_at >= $2 AND cs.created_at < $3`,
    [orgId, from, to],
    `SELECT cs.id FROM checkout_sessions cs JOIN carts c ON c.id = cs.cart_id JOIN stores s ON s.id = c.store_id WHERE s.org_id = $1 AND cs.created_at >= $2 AND cs.created_at < $3 AND NOT EXISTS (SELECT 1 FROM analytics_facts f WHERE f.org_id = $1 AND f.event_type = 'checkout_started' AND f.source_event_id = 'checkout:' || cs.id)`,
  );
  await compare(
    "placed", "Orders placed",
    "order_placed",
    `SELECT count(*)::int AS n FROM merchant_orders o JOIN stores st ON st.id = o.store_id WHERE st.org_id = $1 AND o.created_at >= $2 AND o.created_at < $3 AND o.status <> 'cancelled'`,
    [orgId, from, to],
    `SELECT o.id FROM merchant_orders o JOIN stores st ON st.id = o.store_id WHERE st.org_id = $1 AND o.created_at >= $2 AND o.created_at < $3 AND o.status <> 'cancelled' AND NOT EXISTS (SELECT 1 FROM analytics_facts f WHERE f.org_id = $1 AND f.event_type = 'order_placed' AND f.source_event_id = 'order:' || o.id)`,
  );
  await compare(
    "paid", "Orders paid",
    "order_paid",
    `SELECT count(*)::int AS n FROM merchant_orders o JOIN stores st ON st.id = o.store_id WHERE st.org_id = $1 AND o.created_at >= $2 AND o.created_at < $3 AND o.status IN ('paid', 'processing', 'fulfilled', 'delivered', 'refunded', 'partially_refunded')`,
    [orgId, from, to],
    `SELECT o.id FROM merchant_orders o JOIN stores st ON st.id = o.store_id WHERE st.org_id = $1 AND o.created_at >= $2 AND o.created_at < $3 AND o.status IN ('paid', 'processing', 'fulfilled', 'delivered', 'refunded', 'partially_refunded') AND NOT EXISTS (SELECT 1 FROM analytics_facts f WHERE f.org_id = $1 AND f.event_type = 'order_paid' AND f.source_event_id = 'order_paid:' || o.id)`,
  );
  return { from, to, checks, mismatches: checks.filter((c) => c.status === "mismatch").length };
}
