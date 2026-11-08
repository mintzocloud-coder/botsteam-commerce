// @botsteam-commerce/commerce-core — Commerce Models, D2C
// extensions: real cross-sell/upsell recommendations (from order
// co-occurrence + contribution margin, measured), automated bundles
// (the owner approves; the bundle_price engine prices them),
// subscriptions (scheduler + PSP billing; a subscription never
// bills after cancellation), inventory-aware price rules (logged,
// freezeable), and D2C experiments through the Experimentation Lab.
//
// A recommendation with no order history behind it is never
// created — the PDP labels that case "no data", never presents it
// as proven.

import { createHash } from "node:crypto";
import { walkMachine } from "./ai-manager.mjs";
import { getVariantFloor } from "./b2b.mjs";
import { createPromotion, activatePromotion } from "./promotions.mjs";
import { createExperiment } from "./ai-experiments.mjs";
import { hashQuoteInput } from "./pricing.mjs";
import { createPaymentSession, confirmPaidOrder } from "./order-capture.mjs";

export const SUBSCRIPTION_INTERVALS = ["weekly", "monthly", "quarterly"];
const INTERVAL_DAYS = { weekly: 7, monthly: 30, quarterly: 90 };

function d2cError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

// --- Cross-sell / upsell ---

// Co-occurrence from the store's own orders: pairs of products
// bought in the same order. The score is ordersTogether /
// ordersWithSource (0-1); the contribution is the recommended
// product's unit price minus its primary offer's cost, or null
// when the cost is unknown — never guessed.
export async function computeRecommendations(client, orgId, storeId, { minOrdersTogether = 2 } = {}) {
  const { rows: pairs } = await client.query(
    `SELECT va.product_id AS source_product_id, vb.product_id AS recommended_product_id,
            COUNT(DISTINCT a.order_id)::int AS orders_together,
            (SELECT COUNT(DISTINCT o2.id) FROM merchant_orders o2
               JOIN merchant_order_lines l2 ON l2.order_id = o2.id
              WHERE o2.store_id = $1 AND l2.variant_id IN (SELECT id FROM product_variants WHERE product_id = va.product_id))::int AS orders_with_source
       FROM merchant_order_lines a
       JOIN merchant_orders o ON o.id = a.order_id
       JOIN product_variants va ON va.id = a.variant_id
       JOIN merchant_order_lines b ON b.order_id = a.order_id
       JOIN product_variants vb ON vb.id = b.variant_id
      WHERE o.store_id = $1 AND va.product_id <> vb.product_id
      GROUP BY va.product_id, vb.product_id
      HAVING COUNT(DISTINCT a.order_id) >= $2`,
    [storeId, minOrdersTogether],
  );
  void orgId;
  const created = [];
  for (const pair of pairs) {
    const score = pair.orders_with_source > 0 ? Number(pair.orders_together) / Number(pair.orders_with_source) : 0;
    const { rows: [variant] } = await client.query(
      `SELECT v.price_minor, o.cost_minor FROM product_variants v
         LEFT JOIN supplier_offers o ON o.variant_id = v.id AND o.is_primary = true
        WHERE v.product_id = $1 ORDER BY v.price_minor LIMIT 1`,
      [pair.recommended_product_id],
    );
    const contribution = variant && variant.cost_minor !== null ? Number(variant.price_minor) - Number(variant.cost_minor) : null;
    const kind = contribution !== null && contribution > 0 && Number(variant.price_minor) > 0 ? "upsell" : "cross_sell";
    const { rows: [row] } = await client.query(
      `INSERT INTO d2c_recommendations (org_id, store_id, source_product_id, recommended_product_id, kind, score, orders_together, orders_with_source, contribution_minor, basis)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'orders')
       ON CONFLICT (org_id, store_id, source_product_id, recommended_product_id, kind)
       DO UPDATE SET score = EXCLUDED.score, orders_together = EXCLUDED.orders_together, orders_with_source = EXCLUDED.orders_with_source, contribution_minor = EXCLUDED.contribution_minor, updated_at = now()
       RETURNING *`,
      [orgId, storeId, pair.source_product_id, pair.recommended_product_id, kind, score, pair.orders_together, pair.orders_with_source, contribution],
    );
    created.push(row);
  }
  return created;
}

export async function getRecommendations(client, orgId, storeId, sourceProductId, { limit = 4 } = {}) {
  const { rows } = await client.query(
    `SELECT r.*, p.name AS recommended_name, p.slug AS recommended_slug,
            (SELECT price_minor FROM product_variants WHERE product_id = r.recommended_product_id ORDER BY price_minor LIMIT 1) AS recommended_price_minor
       FROM d2c_recommendations r JOIN products p ON p.id = r.recommended_product_id
      WHERE r.store_id = $1 AND r.source_product_id = $2 AND r.status = 'active'
      ORDER BY r.score DESC LIMIT $3`,
    [storeId, sourceProductId, limit],
  );
  void orgId;
  return rows;
}

export async function getRecommendation(client, orgId, recommendationId) {
  const { rows: [row] } = await client.query("SELECT * FROM d2c_recommendations WHERE id = $1", [recommendationId]);
  if (!row) throw d2cError("recommendation_not_found", "no such recommendation");
  void orgId;
  return row;
}

export async function activateRecommendation(client, orgId, recommendationId) {
  const rec = await getRecommendation(client, orgId, recommendationId);
  if (rec.status === "active") return rec;
  await walkMachine(client, "d2c_recommendations", "d2c_recommendations", recommendationId, "active");
  return getRecommendation(client, orgId, recommendationId);
}

export async function pauseRecommendation(client, orgId, recommendationId) {
  const rec = await getRecommendation(client, orgId, recommendationId);
  if (rec.status === "paused") return rec;
  await walkMachine(client, "d2c_recommendations", "d2c_recommendations", recommendationId, "paused");
  return getRecommendation(client, orgId, recommendationId);
}

export async function recordRecommendationEvent(client, orgId, recommendationId, kind) {
  await getRecommendation(client, orgId, recommendationId);
  if (!["shown", "clicked", "added", "purchased"].includes(kind)) throw d2cError("invalid_recommendation_event", "an event is shown, clicked, added or purchased");
  const { rows: [row] } = await client.query(
    "INSERT INTO d2c_recommendation_events (org_id, recommendation_id, kind) VALUES ($1, $2, $3) RETURNING *",
    [orgId, recommendationId, kind],
  );
  return row;
}

export async function getRecommendationStats(client, orgId, recommendationId) {
  await getRecommendation(client, orgId, recommendationId);
  const { rows } = await client.query(
    "SELECT kind, COUNT(*)::int AS n FROM d2c_recommendation_events WHERE recommendation_id = $1 GROUP BY kind",
    [recommendationId],
  );
  void orgId;
  const counts = { shown: 0, clicked: 0, added: 0, purchased: 0 };
  for (const r of rows) counts[r.kind] = r.n;
  return { ...counts, acceptanceRate: counts.shown > 0 ? counts.purchased / counts.shown : null };
}

// --- Automated bundles ---

// Propose bundles from the strongest co-occurrence pairs: two
// products bought together, set at 90% of their summed unit
// prices. A member below its margin floor refuses the whole
// bundle — the set price is split by price share (the same split
// the bundle_price engine uses), so the floor check uses each
// member's allocated price.
export async function proposeBundles(client, orgId, storeId, { minOrdersTogether = 2, limit = 5 } = {}) {
  const recs = await computeRecommendations(client, orgId, storeId, { minOrdersTogether });
  const seen = new Set();
  const proposed = [];
  for (const rec of recs.sort((a, b) => Number(b.score) - Number(a.score)).slice(0, limit)) {
    const pairKey = [rec.source_product_id, rec.recommended_product_id].sort().join("|");
    if (seen.has(pairKey)) continue;
    seen.add(pairKey);
    const { rows: variants } = await client.query(
      `SELECT v.id, v.price_minor, p.name FROM product_variants v JOIN products p ON p.id = v.product_id
        WHERE v.product_id = ANY($1::uuid[]) ORDER BY v.price_minor LIMIT 2`,
      [[rec.source_product_id, rec.recommended_product_id]],
    );
    if (variants.length < 2) continue;
    const sum = variants.reduce((s, v) => s + Number(v.price_minor), 0);
    const setPrice = Math.floor((sum * 9) / 10);
    for (const variant of variants) {
      const allocated = Math.floor((Number(variant.price_minor) / sum) * setPrice);
      const floor = await getVariantFloor(client, orgId, variant.id);
      if (floor.floorPriceMinor !== null && allocated < floor.floorPriceMinor) {
        throw d2cError("d2c_bundle_below_floor", `bundle member ${variant.name} would sell at ${allocated}, below its margin floor ${floor.floorPriceMinor}`);
      }
    }
    const name = `${variants[0].name} + ${variants[1].name}`;
    const { rows: [bundle] } = await client.query(
      `INSERT INTO d2c_bundles (org_id, store_id, name, member_variant_ids, set_price_minor, source)
       VALUES ($1, $2, $3, $4::jsonb, $5, 'auto') RETURNING *`,
      [orgId, storeId, name, JSON.stringify(variants.map((v) => v.id)), setPrice],
    );
    proposed.push(bundle);
  }
  return proposed;
}

export async function getBundle(client, orgId, bundleId) {
  const { rows: [row] } = await client.query("SELECT * FROM d2c_bundles WHERE id = $1", [bundleId]);
  if (!row) throw d2cError("bundle_not_found", "no such bundle");
  void orgId;
  return row;
}

export async function submitBundleForApproval(client, orgId, bundleId) {
  const bundle = await getBundle(client, orgId, bundleId);
  if (bundle.status === "pending_approval") return bundle;
  await walkMachine(client, "d2c_bundles", "d2c_bundles", bundleId, "pending_approval");
  return getBundle(client, orgId, bundleId);
}

export async function rejectBundle(client, orgId, bundleId) {
  const bundle = await getBundle(client, orgId, bundleId);
  if (bundle.status === "rejected") return bundle;
  await walkMachine(client, "d2c_bundles", "d2c_bundles", bundleId, "rejected");
  return getBundle(client, orgId, bundleId);
}

// Approving a bundle creates the bundle_price promotion that
// prices it — the promotion's rules name one member product each
// and all carry the same set price.
export async function approveBundle(client, orgId, bundleId) {
  const bundle = await getBundle(client, orgId, bundleId);
  if (bundle.status === "approved") return bundle;
  const { rows: variants } = await client.query(
    `SELECT v.id, v.price_minor, p.id AS product_id FROM product_variants v JOIN products p ON p.id = v.product_id WHERE v.id = ANY($1::uuid[])`,
    [bundle.member_variant_ids],
  );
  if (variants.length < 2) throw d2cError("d2c_bundle_incomplete", "a bundle needs at least two member variants");
  const currency = (await client.query("SELECT default_currency FROM stores WHERE id = $1", [bundle.store_id])).rows[0].default_currency;
  const { promotion } = await createPromotion(client, orgId, {
    storeId: bundle.store_id,
    name: bundle.name,
    kind: "bundle_price",
    currency,
    rules: variants.map((v) => ({ scope: "product", targetId: v.product_id, bundlePriceMinor: bundle.set_price_minor })),
  });
  await activatePromotion(client, orgId, promotion.id);
  await client.query("UPDATE d2c_bundles SET promotion_id = $1 WHERE id = $2", [promotion.id, bundleId]);
  await walkMachine(client, "d2c_bundles", "d2c_bundles", bundleId, "approved");
  return getBundle(client, orgId, bundleId);
}

// --- Subscriptions ---

export async function createSubscription(client, orgId, storeId, customerId, variantId, { quantity = 1, interval = "monthly", discountBps = 0 } = {}) {
  if (!SUBSCRIPTION_INTERVALS.includes(interval)) throw d2cError("invalid_subscription_interval", `the interval is weekly, monthly or quarterly`);
  if (!Number.isInteger(discountBps) || discountBps < 0 || discountBps > 10000) throw d2cError("invalid_subscription_discount", "the subscription discount must be between 0 and 10000 basis points");
  const { rows: [customer] } = await client.query("SELECT id FROM customers WHERE id = $1", [customerId]);
  if (!customer) throw d2cError("customer_not_found", "no such customer");
  const { rows: [variant] } = await client.query(
    `SELECT v.price_minor, v.currency FROM product_variants v JOIN products p ON p.id = v.product_id WHERE v.id = $1 AND p.store_id = $2`,
    [variantId, storeId],
  );
  if (!variant) throw d2cError("variant_not_found", "no such variant in this store");
  const discountedPrice = Math.floor((Number(variant.price_minor) * (10000 - discountBps)) / 10000);
  const floor = await getVariantFloor(client, orgId, variantId);
  if (floor.floorPriceMinor !== null && discountedPrice < floor.floorPriceMinor) {
    throw d2cError("d2c_subscription_below_floor", `the discounted price ${discountedPrice} is below the margin floor ${floor.floorPriceMinor}`);
  }
  const nextCharge = new Date(Date.now() + INTERVAL_DAYS[interval] * 86400e3).toISOString().slice(0, 10);
  const { rows: [row] } = await client.query(
    `INSERT INTO d2c_subscriptions (org_id, store_id, customer_id, variant_id, quantity, interval, discount_bps, next_charge_date)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING *`,
    [orgId, storeId, customerId, variantId, quantity, interval, discountBps, nextCharge],
  );
  return row;
}

export async function getSubscription(client, orgId, subscriptionId) {
  const { rows: [row] } = await client.query("SELECT * FROM d2c_subscriptions WHERE id = $1", [subscriptionId]);
  if (!row) throw d2cError("subscription_not_found", "no such subscription");
  void orgId;
  return row;
}

export async function pauseSubscription(client, orgId, subscriptionId) {
  const sub = await getSubscription(client, orgId, subscriptionId);
  if (sub.status === "paused") return sub;
  await walkMachine(client, "d2c_subscriptions", "d2c_subscriptions", subscriptionId, "paused");
  return getSubscription(client, orgId, subscriptionId);
}

export async function cancelSubscription(client, orgId, subscriptionId) {
  const sub = await getSubscription(client, orgId, subscriptionId);
  if (sub.status === "cancelled") return sub;
  await walkMachine(client, "d2c_subscriptions", "d2c_subscriptions", subscriptionId, "cancelled");
  return getSubscription(client, orgId, subscriptionId);
}

// The scheduler: every active subscription due today or earlier
// gets one order. The order goes through the D2C checkout chain
// (cart → price quote → checkout → priced quote → order) and is
// charged through the PSP the caller passes. A cancelled
// subscription is never charged — the query only ever selects
// active ones. A charge that fails is recorded as failed with the
// reason, and the next charge date does not advance.
export async function runSubscriptionCharges(client, orgId, { provider, asOf = new Date() } = {}) {
  if (!provider) throw d2cError("provider_required", "a PSP provider is required to run subscription charges");
  const { rows: due } = await client.query(
    "SELECT * FROM d2c_subscriptions WHERE status = 'active' AND next_charge_date <= $1 ORDER BY next_charge_date",
    [asOf.toISOString().slice(0, 10)],
  );
  void orgId;
  const results = [];
  for (const sub of due) {
    const result = await chargeSubscription(client, orgId, sub, provider);
    results.push(result);
  }
  return results;
}

async function chargeSubscription(client, orgId, sub, provider) {
  // Resolve the chargeable subject. A variant subscription prices
  // its variant; a box subscription (variant_id NULL,
  // curated_box_id set — migration 0067 XOR) prices the box's
  // merchant-set box_price_minor on the box product's first
  // variant (the box SKU), which is also the order-line variant.
  // A subject that cannot be priced skips with a named reason
  // (recorded in d2c_subscription_orders) instead of throwing —
  // one unpriceable subscription must never stop the sweep.
  let variantId = sub.variant_id;
  let variant;
  if (variantId) {
    ({ rows: [variant] } = await client.query(
      `SELECT v.price_minor, v.currency FROM product_variants v WHERE v.id = $1`,
      [variantId],
    ));
    if (!variant) {
      const { rows: [row] } = await client.query(
        "INSERT INTO d2c_subscription_orders (org_id, subscription_id, status, reason) VALUES ($1, $2, 'skipped', $3) RETURNING *",
        [orgId, sub.id, "the subscribed variant no longer exists"],
      );
      return { subscriptionId: sub.id, status: "skipped", reason: row.reason };
    }
  } else if (sub.curated_box_id) {
    const { rows: [box] } = await client.query(
      "SELECT box_price_minor, product_id FROM curated_boxes WHERE id = $1 AND org_id = $2",
      [sub.curated_box_id, orgId],
    );
    if (!box) {
      const { rows: [row] } = await client.query(
        "INSERT INTO d2c_subscription_orders (org_id, subscription_id, status, reason) VALUES ($1, $2, 'skipped', $3) RETURNING *",
        [orgId, sub.id, "the subscribed box no longer exists"],
      );
      return { subscriptionId: sub.id, status: "skipped", reason: row.reason };
    }
    const { rows: [boxVariant] } = await client.query(
      "SELECT id, currency FROM product_variants WHERE product_id = $1 ORDER BY created_at ASC, id ASC LIMIT 1",
      [box.product_id],
    );
    if (!boxVariant) {
      const { rows: [row] } = await client.query(
        "INSERT INTO d2c_subscription_orders (org_id, subscription_id, status, reason) VALUES ($1, $2, 'skipped', $3) RETURNING *",
        [orgId, sub.id, "the box product has no variant to charge"],
      );
      return { subscriptionId: sub.id, status: "skipped", reason: row.reason };
    }
    variantId = boxVariant.id;
    variant = { price_minor: box.box_price_minor, currency: boxVariant.currency };
  } else {
    const { rows: [row] } = await client.query(
      "INSERT INTO d2c_subscription_orders (org_id, subscription_id, status, reason) VALUES ($1, $2, 'skipped', $3) RETURNING *",
      [orgId, sub.id, "the subscription has neither a variant nor a box to charge"],
    );
    return { subscriptionId: sub.id, status: "skipped", reason: row.reason };
  }
  const discountedPrice = Math.floor((Number(variant.price_minor) * (10000 - Number(sub.discount_bps))) / 10000);
  const floor = await getVariantFloor(client, orgId, variantId);
  if (floor.floorPriceMinor !== null && discountedPrice < floor.floorPriceMinor) {
    const { rows: [row] } = await client.query(
      "INSERT INTO d2c_subscription_orders (org_id, subscription_id, status, reason) VALUES ($1, $2, 'skipped', $3) RETURNING *",
      [orgId, sub.id, `the discounted price ${discountedPrice} is below the margin floor ${floor.floorPriceMinor}`],
    );
    return { subscriptionId: sub.id, status: "skipped", reason: row.reason };
  }
  const totalMinor = discountedPrice * Number(sub.quantity);
  const { rows: [customer] } = await client.query("SELECT email, name FROM customers WHERE id = $1", [sub.customer_id]);
  const tokenHash = createHash("sha256").update(`subscription-${sub.id}-${sub.next_charge_date}`).digest("hex");
  const { rows: [cart] } = await client.query(
    `INSERT INTO carts (store_id, session_token_hash, customer_id, currency, expires_at)
     VALUES ($1, $2, $3, $4, now() + interval '1 day') RETURNING id`,
    [sub.store_id, tokenHash, sub.customer_id, variant.currency],
  );
  await client.query("INSERT INTO cart_items (cart_id, variant_id, quantity, unit_price_minor, currency) VALUES ($1, $2, $3, $4, $5)", [cart.id, variantId, sub.quantity, discountedPrice, variant.currency]);
  const { rows: [quote] } = await client.query(
    `INSERT INTO price_quotes (variant_id, unit_price_minor, currency, valid_until, issued_by)
     VALUES ($1, $2, $3, now() + interval '7 days', 'd2c-subscription') RETURNING id`,
    [variantId, discountedPrice, variant.currency],
  );
  const { rows: [checkout] } = await client.query(
    `INSERT INTO checkout_sessions (cart_id, status, total_minor, currency, expires_at)
     VALUES ($1, 'created', $2, $3, now() + interval '1 day') RETURNING id`,
    [cart.id, totalMinor, variant.currency],
  );
  await client.query(
    "INSERT INTO checkout_lines (checkout_id, variant_id, quote_id, quantity, unit_price_minor, currency) VALUES ($1, $2, $3, $4, $5, $6)",
    [checkout.id, variantId, quote.id, sub.quantity, discountedPrice, variant.currency],
  );
  const { rows: [storeRow] } = await client.query("SELECT default_country FROM stores WHERE id = $1", [sub.store_id]);
  const quoteExpiresAt = new Date(Date.now() + 3600e3);
  const quoteHash = hashQuoteInput({
    checkoutId: checkout.id,
    storeId: sub.store_id,
    currency: variant.currency,
    country: storeRow.default_country,
    subtotalMinor: totalMinor,
    freightMinor: 0,
    taxMinor: 0,
    discountMinor: 0,
    totalMinor,
    shippingRuleId: null,
    taxRuleId: null,
    expiresAt: quoteExpiresAt.toISOString(),
    lines: [{ variant_id: variantId, quantity: Number(sub.quantity), unit_price_minor: discountedPrice, quote_id: quote.id }],
  });
  const { rows: [pricedQuote] } = await client.query(
    `INSERT INTO checkout_price_quotes (org_id, checkout_id, store_id, currency, country, subtotal_minor, freight_minor, tax_minor, discount_minor, total_minor, shipping_rule_id, tax_rule_id, expires_at, hash)
     VALUES ($1, $2, $3, $4, $5, $6, 0, 0, 0, $7, NULL, NULL, $8, $9) RETURNING id`,
    [orgId, checkout.id, sub.store_id, variant.currency, storeRow.default_country, totalMinor, totalMinor, quoteExpiresAt.toISOString(), quoteHash],
  );
  const { rows: [{ n }] } = await client.query("SELECT nextval('order_number_seq') AS n");
  const orderNumber = `ORD-${String(n).padStart(6, "0")}`;
  const { rows: [order] } = await client.query(
    `INSERT INTO merchant_orders (store_id, checkout_id, order_number, status, currency, customer_id, freight_minor, tax_minor, discount_minor, price_quote_id)
     VALUES ($1, $2, $3, 'placed', $4, $5, 0, 0, 0, $6) RETURNING id`,
    [sub.store_id, checkout.id, orderNumber, variant.currency, sub.customer_id, pricedQuote.id],
  );
  await client.query(
    "INSERT INTO merchant_order_lines (order_id, variant_id, quote_id, quantity, unit_price_minor, currency) VALUES ($1, $2, $3, $4, $5, $6)",
    [order.id, variantId, quote.id, sub.quantity, discountedPrice, variant.currency],
  );
  try {
    const session = await createPaymentSession(client, orgId, provider, { orderId: order.id, buyer: { email: customer.email, name: customer.name ?? "Subscriber" } });
    await provider.simulateCustomerPayment(client, { providerIntentId: session.providerIntentId, outcome: "authorized" });
    await provider.capturePayment(client, { providerIntentId: session.providerIntentId });
    await confirmPaidOrder(client, orgId, { providerIntentId: session.providerIntentId });
  } catch (err) {
    const { rows: [row] } = await client.query(
      "INSERT INTO d2c_subscription_orders (org_id, subscription_id, order_id, status, reason) VALUES ($1, $2, $3, 'failed', $4) RETURNING *",
      [orgId, sub.id, order.id, err.message],
    );
    return { subscriptionId: sub.id, orderId: order.id, status: "failed", reason: row.reason };
  }
  const nextDate = new Date(new Date(sub.next_charge_date).getTime() + INTERVAL_DAYS[sub.interval] * 86400e3).toISOString().slice(0, 10);
  await client.query("UPDATE d2c_subscriptions SET next_charge_date = $1, last_order_id = $2 WHERE id = $3", [nextDate, order.id, sub.id]);
  const { rows: [row] } = await client.query(
    "INSERT INTO d2c_subscription_orders (org_id, subscription_id, order_id, charged_minor, status) VALUES ($1, $2, $3, $4, 'charged') RETURNING *",
    [orgId, sub.id, order.id, totalMinor],
  );
  return { subscriptionId: sub.id, orderId: order.id, status: "charged", chargedMinor: row.charged_minor };
}

// --- Inventory-aware pricing ---

// A rule watches one variant's stock. Overstock (stock at or
// above the threshold) clears the price toward the clearance
// price — never below the margin floor. Low stock restores the
// base price, so a low-stock variant never carries a clearance
// discount. Every automatic change is logged in
// d2c_price_changes; a frozen rule changes nothing.
export async function createPriceRule(client, orgId, storeId, variantId, { kind, thresholdQuantity, discountBps = 0 }) {
  if (!["low_stock", "overstock"].includes(kind)) throw d2cError("invalid_price_rule_kind", "a price rule is low_stock or overstock");
  if (!Number.isInteger(thresholdQuantity) || thresholdQuantity < 0) throw d2cError("invalid_price_rule_threshold", "the threshold must be a non-negative integer");
  if (kind === "overstock" && (!Number.isInteger(discountBps) || discountBps <= 0 || discountBps > 10000)) throw d2cError("invalid_price_rule_discount", "an overstock rule needs a clearance discount of 1-10000 basis points");
  const { rows: [variant] } = await client.query(
    `SELECT v.price_minor FROM product_variants v JOIN products p ON p.id = v.product_id WHERE v.id = $1 AND p.store_id = $2`,
    [variantId, storeId],
  );
  if (!variant) throw d2cError("variant_not_found", "no such variant in this store");
  const { rows: [row] } = await client.query(
    `INSERT INTO d2c_price_rules (org_id, store_id, variant_id, kind, threshold_quantity, discount_bps, base_price_minor)
     VALUES ($1, $2, $3, $4, $5, $6, $7)
     ON CONFLICT (org_id, store_id, variant_id, kind) DO UPDATE SET threshold_quantity = EXCLUDED.threshold_quantity, discount_bps = EXCLUDED.discount_bps, updated_at = now()
     RETURNING *`,
    [orgId, storeId, variantId, kind, thresholdQuantity, discountBps, Number(variant.price_minor)],
  );
  return row;
}

export async function getPriceRule(client, orgId, ruleId) {
  const { rows: [row] } = await client.query("SELECT * FROM d2c_price_rules WHERE id = $1", [ruleId]);
  if (!row) throw d2cError("price_rule_not_found", "no such price rule");
  void orgId;
  return row;
}

export async function freezePriceRule(client, orgId, ruleId) {
  const rule = await getPriceRule(client, orgId, ruleId);
  if (rule.status === "frozen") return rule;
  await walkMachine(client, "d2c_price_rules", "d2c_price_rules", ruleId, "frozen");
  return getPriceRule(client, orgId, ruleId);
}

export async function unfreezePriceRule(client, orgId, ruleId) {
  const rule = await getPriceRule(client, orgId, ruleId);
  if (rule.status === "active") return rule;
  await walkMachine(client, "d2c_price_rules", "d2c_price_rules", ruleId, "active");
  return getPriceRule(client, orgId, ruleId);
}

export async function getVariantStock(client, orgId, variantId) {
  const { rows: [row] } = await client.query(
    "SELECT COALESCE(SUM(available_quantity), 0)::int AS stock FROM inventory_records WHERE variant_id = $1",
    [variantId],
  );
  void orgId;
  return row.stock;
}

export async function applyPriceRules(client, orgId, storeId) {
  const { rows: rules } = await client.query(
    "SELECT * FROM d2c_price_rules WHERE store_id = $1 AND status = 'active' ORDER BY created_at",
    [storeId],
  );
  void orgId;
  const changes = [];
  for (const rule of rules) {
    const stock = await getVariantStock(client, orgId, rule.variant_id);
    const { rows: [variant] } = await client.query("SELECT price_minor FROM product_variants WHERE id = $1", [rule.variant_id]);
    const currentPrice = Number(variant.price_minor);
    const basePrice = Number(rule.base_price_minor);
    if (rule.kind === "low_stock" && stock <= Number(rule.threshold_quantity)) {
      if (currentPrice < basePrice) {
        await client.query("UPDATE product_variants SET price_minor = $1 WHERE id = $2", [basePrice, rule.variant_id]);
        const { rows: [change] } = await client.query(
          "INSERT INTO d2c_price_changes (org_id, rule_id, variant_id, old_price_minor, new_price_minor, reason) VALUES ($1, $2, $3, $4, $5, $6) RETURNING *",
          [orgId, rule.id, rule.variant_id, currentPrice, basePrice, `low stock (${stock} <= ${rule.threshold_quantity}): clearance removed, price restored`],
        );
        changes.push(change);
      }
    } else if (rule.kind === "overstock" && stock >= Number(rule.threshold_quantity)) {
      const clearance = Math.floor((basePrice * (10000 - Number(rule.discount_bps))) / 10000);
      const floor = await getVariantFloor(client, orgId, rule.variant_id);
      const target = floor.floorPriceMinor !== null ? Math.max(clearance, floor.floorPriceMinor) : clearance;
      if (currentPrice !== target) {
        await client.query("UPDATE product_variants SET price_minor = $1 WHERE id = $2", [target, rule.variant_id]);
        const { rows: [change] } = await client.query(
          "INSERT INTO d2c_price_changes (org_id, rule_id, variant_id, old_price_minor, new_price_minor, reason) VALUES ($1, $2, $3, $4, $5, $6) RETURNING *",
          [orgId, rule.id, rule.variant_id, currentPrice, target, `overstock (${stock} >= ${rule.threshold_quantity}): clearance price${floor.floorPriceMinor !== null && clearance < floor.floorPriceMinor ? `, floored at the margin floor ${floor.floorPriceMinor}` : ""}`],
        );
        changes.push(change);
      }
    }
  }
  return changes;
}

// --- D2C experiments (the Experimentation Lab) ---

export async function createD2cExperiment(client, orgId, { storeId, name, hypothesis, kind, variantA, variantB, trafficSplitB = 50, metric = "conversion" }) {
  if (!["price", "bundle", "creative"].includes(kind)) throw d2cError("invalid_d2c_experiment_kind", "a D2C experiment is a price, bundle or creative test");
  return createExperiment(client, orgId, { storeId, name, hypothesis, variantA: { ...variantA, d2cKind: kind }, variantB: { ...variantB, d2cKind: kind }, trafficSplitB, metric });
}
