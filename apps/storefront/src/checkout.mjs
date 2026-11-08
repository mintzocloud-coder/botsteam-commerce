// @botsteam-commerce/storefront — guest checkout.
//
// GET /checkout/:id shows the order summary + the guest's
// contact/shipping form. POST /checkout/:id/place validates the
// form and, in ONE transaction, upserts the customer, stores the
// shipping address, creates the order + lines from the checkout
// lines, converts the cart and writes an audit row. The order
// sits at 'placed' with NO payment intent — payment is P3's
// job (PSP), and no fake intent is ever created here.
//
// Fences, all enforced before any row is written:
//   - the checkout must belong to this store and be unexpired;
//   - its price quotes must still be valid (15 min) — an
//     expired quote means "start checkout again", never a
//     silently re-priced order;
//   - the checkout is priced server-side (P3-02): freight + tax
//     from the store's rules for the destination country. A
//     country with no shipping rule is not shippable and the
//     order is never placed; the priced quote is attached to
//     the order, so the order total IS the quote total;
//   - placing twice returns the first order (idempotent);
//   - the confirmation page is keyed to the cart cookie, so a
//     guessed order UUID opens nothing.
//
// Payment (Wave 0060, Blueprint §10.2): the order is placed
// FIRST (payment_intents.order_id is NOT NULL, so no intent
// can exist before the order), then the buyer pays on the
// order page with the TEST provider only — createPaymentSession
// (gated: placed orders only) -> the test provider's confirm
// flow (authorize) -> capture -> confirmPaidOrder (which
// verifies amount + quote before walking placed -> paid and
// enqueueing order.paid). A failed payment leaves the order
// placed and the intent failed (terminal); the retry path is
// verified through P3-06 recoverPayment ('retry') before a new
// session is created, so a retry can never double-charge. An
// authorized-only intent is captured-or-released through the
// same recovery module, never by hand. No live PSP is ever
// wired here: the provider comes from getTestProvider(), which
// refuses to run without PSP_TEST_WEBHOOK_SECRET, and the UI
// always says "test payment — no real money".
import { getCartDetail } from "./cart.mjs";
import { priceCheckout } from "../../../packages/commerce-core/src/pricing.mjs";
import { recordPromisesForOrder } from "../../../packages/commerce-core/src/cx-promises.mjs";
import { recordPromotionUsages } from "../../../packages/commerce-core/src/promotions.mjs";
import { applyCheckoutRedemption } from "../../../packages/commerce-core/src/cx-loyalty.mjs";
import { createPaymentSession, confirmPaidOrder, confirmZeroDueOrderPaid } from "../../../packages/commerce-core/src/order-capture.mjs";
import { recordCartRecovered } from "../../../packages/commerce-core/src/cx-retention.mjs";
import { recoverPayment } from "../../../packages/commerce-core/src/payment-recovery.mjs";
import { createTestProvider } from "@botsteam-commerce/psp";
import { recordEventSafe } from "@botsteam-commerce/commerce-core";
import { enforceTenantLimit } from "../../../packages/commerce-core/src/saas-billing.mjs";

/** Load a checkout session for this store with its lines — or null. */
export async function getCheckoutDetail(client, storeId, checkoutId) {
  const { rows: [session] } = await client.query(
    `SELECT cs.id, cs.cart_id, cs.status, cs.total_minor, cs.currency, cs.expires_at, c.store_id
     FROM checkout_sessions cs JOIN carts c ON c.id = cs.cart_id
     WHERE cs.id = $1 AND c.store_id = $2`,
    [checkoutId, storeId],
  );
  if (!session) return null;
  const { rows: lines } = await client.query(
    `SELECT cl.variant_id, cl.quantity, cl.unit_price_minor, cl.currency,
            cl.unit_price_minor * cl.quantity AS line_total_minor,
            v.sku, p.slug AS product_slug, p.name AS product_name
     FROM checkout_lines cl
     JOIN product_variants v ON v.id = cl.variant_id
     JOIN products p ON p.id = v.product_id
     WHERE cl.checkout_id = $1 ORDER BY cl.created_at ASC`,
    [checkoutId],
  );
  return { session, lines };
}

/** Validate the guest's contact/shipping form. Returns { ok, values, errors }. */
export function validateCheckoutForm(form) {
  const values = {
    name: (form.get("name") ?? "").trim(),
    email: (form.get("email") ?? "").trim().toLowerCase(),
    phone: (form.get("phone") ?? "").trim(),
    line1: (form.get("line1") ?? "").trim(),
    line2: (form.get("line2") ?? "").trim(),
    city: (form.get("city") ?? "").trim(),
    state: (form.get("state") ?? "").trim(),
    postalCode: (form.get("postal_code") ?? "").trim(),
    country: (form.get("country") ?? "").trim().toUpperCase(),
  };
  const errors = [];
  if (values.name.length < 1 || values.name.length > 200) errors.push("Name is required (up to 200 characters).");
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(values.email) || values.email.length > 320) errors.push("A valid email address is required.");
  if (values.line1.length < 1 || values.line1.length > 500) errors.push("Address line 1 is required.");
  if (values.city.length < 1 || values.city.length > 200) errors.push("City is required.");
  if (!/^[A-Z]{2}$/.test(values.country)) errors.push("Country must be a 2-letter code (e.g. IN).");
  if (values.postalCode.length > 20) errors.push("Postal code is too long.");
  return { ok: errors.length === 0, values, errors };
}

/**
 * Place the order for a checkout. Returns { order, customerId, redemption }.
 * Idempotent: a checkout that already has an order returns it
 * (with its customer).
 *
 * options (all optional): { giftCardCode, storeCreditMinor,
 * loyaltyPoints } — loyalty redemption at checkout (Wave 0063).
 * When given, applyCheckoutRedemption runs in this same
 * transaction, after the lines are written and before the audit
 * row: the gift card / store credit / points discount is applied
 * against the order total (partial allowed; the remainder stays
 * due through the existing test-PSP flow), the ledger rows carry
 * the order_id, and a retried placement returns the first order
 * without spending anything twice. The redemption breakdown is
 * recorded in the order_placed audit details.
 */
export async function placeOrder(client, orgId, checkout, values, options = {}) {
  const { rows: [existing] } = await client.query("SELECT id, order_number, customer_id FROM merchant_orders WHERE checkout_id = $1", [checkout.session.id]);
  if (existing) return { order: existing, customerId: existing.customer_id, redemption: null };
  // Wave 0064 quota gate: a tenant at its monthly order limit
  // refuses here, before any row is written. A non-tenant org
  // passes untouched, and an idempotent re-placement above is
  // never blocked (the order already exists).
  await enforceTenantLimit(client, orgId, "orders_month");
  if (checkout.session.expires_at <= new Date()) throw new Error("This checkout has expired — please start checkout again from your cart.");
  const { rows: [stale] } = await client.query(
    `SELECT COUNT(*)::int AS n FROM checkout_lines cl JOIN price_quotes pq ON pq.id = cl.quote_id
     WHERE cl.checkout_id = $1 AND pq.valid_until <= now()`,
    [checkout.session.id],
  );
  if (stale.n > 0) throw new Error("The prices for this checkout have expired — please start checkout again from your cart.");
  // Authoritative pricing, from server data only: the destination
  // country is the only input, and it comes from the validated form.
  // Refuses (market_not_shippable / stale / mismatch) before any row
  // is written — a refused placement leaves no customer, no address,
  // no order behind.
  const quote = await priceCheckout(client, { checkoutId: checkout.session.id, country: values.country });
  const { rows: [customer] } = await client.query(
    `INSERT INTO customers (org_id, email, name, phone) VALUES ($1, $2, $3, $4)
     ON CONFLICT (org_id, email) DO UPDATE SET name = EXCLUDED.name, phone = EXCLUDED.phone
     RETURNING id`,
    [orgId, values.email, values.name, values.phone || null],
  );
  const { rows: [address] } = await client.query(
    `INSERT INTO customer_addresses (customer_id, label, line1, line2, city, state, postal_code, country)
     VALUES ($1, 'shipping', $2, $3, $4, $5, $6, $7) RETURNING id`,
    [customer.id, values.line1, values.line2 || null, values.city, values.state || null, values.postalCode || null, values.country],
  );
  const { rows: [seq] } = await client.query("SELECT nextval('order_number_seq') AS n");
  const orderNumber = `ORD-${String(seq.n).padStart(6, "0")}`;
  const { rows: [order] } = await client.query(
    `INSERT INTO merchant_orders (store_id, checkout_id, order_number, status, currency, customer_id, freight_minor, tax_minor, discount_minor, price_quote_id)
     VALUES ($1, $2, $3, 'placed', $4, $5, $6, $7, $8, $9) RETURNING id, order_number`,
    [checkout.session.store_id, checkout.session.id, orderNumber, checkout.session.currency, customer.id, quote.freightMinor, quote.taxMinor, quote.discountMinor, quote.id],
  );
  await client.query(
    `INSERT INTO merchant_order_lines (order_id, variant_id, quote_id, quantity, unit_price_minor, currency)
     SELECT $1, variant_id, quote_id, quantity, unit_price_minor, currency FROM checkout_lines WHERE checkout_id = $2`,
    [order.id, checkout.session.id],
  );
  // The promotion usages are the cap's ledger: one row per applied
  // promotion, in the same transaction as the order, so the cap can
  // never be spent twice by a double placement.
  if (quote.appliedPromotions?.length > 0) {
    await recordPromotionUsages(client, {
      promotionIds: quote.appliedPromotions.map((a) => a.promotionId),
      orderId: order.id,
      customerId: customer.id,
    });
  }
  // Delivery promises (Wave 0062): one promised range per order
  // line, from the line's supplier offer lead time + the transit
  // estimate for the shipping country — in the same transaction
  // as the order, so every placed order gets its promises.
  // Lines with no computable promise are skipped with a named
  // reason inside recordPromisesForOrder, never guessed, and a
  // skipped line never fails placement.
  await recordPromisesForOrder(client, orgId, order.id);
  await client.query("UPDATE carts SET status = 'converted', customer_id = $1 WHERE id = $2", [customer.id, checkout.session.cart_id]);
  // Retention (Wave 0063): record a cart recovery when this cart
  // was previously marked abandoned. A cart that was never
  // abandoned records nothing — recordCartRecovered is a no-op
  // there, so this hook is safe for every placement.
  await recordCartRecovered(client, orgId, checkout.session.store_id, checkout.session.cart_id, order.id);
  // Loyalty redemption (Wave 0063): gift card + store credit +
  // loyalty-points discount, in the same transaction as the
  // order. A failed redemption (unknown card, short balance,
  // margin floor) refuses the placement before any row is
  // committed — the caller re-renders with the error, never a
  // half-placed order.
  let redemption = null;
  const wantsRedemption =
    (typeof options.giftCardCode === "string" && options.giftCardCode.length > 0) ||
    (Number.isInteger(options.storeCreditMinor) && options.storeCreditMinor > 0) ||
    (Number.isInteger(options.loyaltyPoints) && options.loyaltyPoints > 0);
  if (wantsRedemption) {
    redemption = await applyCheckoutRedemption(client, orgId, {
      orderId: order.id,
      storeId: checkout.session.store_id,
      customerId: customer.id,
      giftCardCode: options.giftCardCode ?? null,
      storeCreditMinor: options.storeCreditMinor ?? 0,
      loyaltyPoints: options.loyaltyPoints ?? 0,
    });
  }
  const { rows: [priced] } = await client.query("SELECT total_minor FROM merchant_orders WHERE id = $1", [order.id]);
  await recordEventSafe(client, orgId, { type: "order_placed", sourceEventId: `order:${order.id}`, occurredAt: new Date(), payload: { orderId: order.id, totalMinor: priced.total_minor } });
  const traceId = await client.query("SELECT current_setting('app.trace_id', true) AS t");
  await client.query(
    `INSERT INTO audit_events (org_id, actor_type, actor_ref, entity_type, entity_id, action, details, trace_id)
     VALUES ($1, 'customer', $2, 'merchant_orders', $3, 'order_placed', $4::jsonb, $5)`,
    [
      orgId,
      customer.id,
      order.id,
      JSON.stringify({
        order_number: orderNumber,
        total_minor: priced.total_minor,
        price_quote_id: quote.id,
        address_id: address.id,
        ...(redemption
          ? {
              loyalty_redemption: {
                gross_total_minor: redemption.grossTotalMinor,
                loyalty_discount_minor: redemption.loyaltyDiscountMinor,
                points_redeemed: redemption.pointsRedeemed,
                gift_card_applied_minor: redemption.giftCardAppliedMinor,
                store_credit_applied_minor: redemption.storeCreditAppliedMinor,
                remaining_due_minor: redemption.remainingDueMinor,
              },
            }
          : {}),
      }),
      traceId.rows[0].t || null,
    ],
  );
  // Wave 0063 Gap #1 — zero-due: redemption covered the whole
  // total, so nothing is due and no PSP session may be created.
  // The order is marked paid here, through the shared
  // confirmZeroDueOrderPaid (same paid-marking a capture uses:
  // status walk + order_paid event + outbox + audit), after the
  // placement audit above. A failed zero-due confirmation refuses
  // the placement — the order is never left half-placed.
  if (redemption && redemption.remainingDueMinor === 0) {
    await confirmZeroDueOrderPaid(client, orgId, { orderId: order.id });
  }
  return { order, customerId: customer.id, redemption };
}

/** The confirmation for an order — only through the cart that placed it. */
export async function getOrderConfirmation(client, storeId, cartTokenHash, orderId) {
  const { rows: [order] } = await client.query(
    `SELECT mo.id, mo.order_number, mo.status, mo.total_minor, mo.currency, mo.created_at, cs.cart_id
     FROM merchant_orders mo
     JOIN checkout_sessions cs ON cs.id = mo.checkout_id
     JOIN carts c ON c.id = cs.cart_id
     WHERE mo.id = $1 AND c.store_id = $2`,
    [orderId, storeId],
  );
  if (!order) return null;
  // The cart behind the order must be the guest's cart (by cookie hash).
  const { rows: [cart] } = await client.query("SELECT id FROM carts WHERE id = $1 AND session_token_hash = $2", [
    order.cart_id,
    cartTokenHash,
  ]);
  if (!cart) return null;
  const { rows: lines } = await client.query(
    `SELECT mol.quantity, mol.unit_price_minor, mol.currency,
            mol.unit_price_minor * mol.quantity AS line_total_minor,
            v.sku, p.name AS product_name
     FROM merchant_order_lines mol
     JOIN product_variants v ON v.id = mol.variant_id
     JOIN products p ON p.id = v.product_id
     WHERE mol.order_id = $1 ORDER BY mol.created_at ASC`,
    [orderId],
  );
  const { rows: [address] } = await client.query(
    `SELECT line1, line2, city, state, postal_code, country FROM customer_addresses
     WHERE customer_id = (SELECT customer_id FROM merchant_orders WHERE id = $1) ORDER BY created_at DESC LIMIT 1`,
    [orderId],
  );
  return { order, lines, address: address ?? null };
}

export { getCartDetail };

// --- Test-PSP payment (Wave 0060) ---

function payError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

/**
 * The test payment provider. The webhook secret is the same one
 * the API's test webhook uses (PSP_TEST_WEBHOOK_SECRET); the
 * storefront only needs the provider object to drive the
 * authorize/capture calls — it never verifies a webhook. When the
 * secret is absent, test payments are honestly unavailable
 * instead of silently falling back to a hard-coded secret.
 */
export function getTestProvider() {
  const secret = process.env.PSP_TEST_WEBHOOK_SECRET;
  if (typeof secret !== "string" || secret.length === 0) {
    throw payError("test_payments_not_configured", "Test payments are not configured for this store yet — no live payment is available either.");
  }
  return createTestProvider({ webhookSecret: secret });
}

/** The latest payment intent for an order — or null when none exists. */
export async function getLatestIntent(client, orderId) {
  const { rows: [intent] } = await client.query(
    `SELECT id, provider, provider_intent_id, amount_minor, currency, status
       FROM payment_intents WHERE order_id = $1 ORDER BY created_at DESC LIMIT 1`,
    [orderId],
  );
  return intent ?? null;
}

/**
 * The order's payment state for the UI: 'unpaid' (no intent yet),
 * 'pending' (an intent is in flight), 'failed' (last intent
 * failed — retry is open), 'paid' (captured + confirmed), or
 * 'authorized' (funds held, not captured — recovery decides).
 */
export async function getPaymentState(client, orderId) {
  const { rows: [order] } = await client.query("SELECT id, status, total_minor, currency FROM merchant_orders WHERE id = $1", [orderId]);
  if (!order) return null;
  if (order.status === "paid") return { orderStatus: order.status, paymentStatus: "paid", providerIntentId: null };
  const intent = await getLatestIntent(client, orderId);
  if (!intent) return { orderStatus: order.status, paymentStatus: "unpaid", providerIntentId: null };
  const paymentStatus =
    intent.status === "failed"
      ? "failed"
      : intent.status === "authorized"
        ? "authorized"
        : intent.status === "captured" || intent.status === "succeeded"
          ? "paid"
          : "pending";
  return { orderStatus: order.status, paymentStatus, providerIntentId: intent.provider_intent_id, intentStatus: intent.status };
}

const ACTIVE_INTENT_STATUSES = ["created", "requires_action", "processing"];

/**
 * Drive one test payment for a placed order.
 *
 * outcome 'pay': authorize (the test provider's stand-in for its
 * hosted confirm page) -> capture -> confirmPaidOrder. A paid
 * order returns { alreadyPaid: true } and charges nothing twice.
 * outcome 'fail': drive the intent to failed, then verify through
 * P3-06 recovery that a retry is open — the caller re-renders the
 * pay page with a retry, never a second charge.
 *
 * A failed intent from an earlier attempt never blocks a retry:
 * it is terminal, so createPaymentSession may open a new one. An
 * authorized-only intent is captured through recovery (capture
 * + confirm in one path) instead of being left to block retries.
 */
export async function payForOrder(client, orgId, provider, { orderId, buyer, outcome }) {
  if (outcome !== "pay" && outcome !== "fail") {
    throw payError("invalid_payment_outcome", "a test payment is either 'pay' or 'fail'");
  }
  const { rows: [order] } = await client.query(
    "SELECT id, status, total_minor, currency, order_number FROM merchant_orders WHERE id = $1 FOR UPDATE",
    [orderId],
  );
  if (!order) throw payError("order_not_found", "no such order");
  if (order.status === "paid") {
    return { order: { id: order.id, orderNumber: order.order_number, status: "paid", totalMinor: order.total_minor, currency: order.currency }, paymentStatus: "paid", alreadyPaid: true };
  }
  if (order.status !== "placed") {
    throw payError("order_not_payable", `a ${order.status} order cannot be paid`);
  }
  // Wave 0063 Gap #1 backstop: a placed order whose total is
  // already 0 (fully covered by redemption, or a 0-priced order)
  // is marked paid here without creating any PSP session — the
  // same shared confirmZeroDueOrderPaid placeOrder uses.
  if (Number(order.total_minor) === 0) {
    const confirmed = await confirmZeroDueOrderPaid(client, orgId, { orderId });
    return { order: confirmed.order, paymentStatus: "paid", alreadyPaid: confirmed.alreadyPaid };
  }
  let intent = await getLatestIntent(client, orderId);
  if (intent?.status === "authorized") {
    // Held funds: capture-or-release goes through recovery.
    const recovered = await recoverPayment(client, orgId, provider, { providerIntentId: intent.provider_intent_id, action: "capture", orderId });
    return { order: recovered.order, paymentStatus: "paid", alreadyPaid: recovered.alreadyPaid };
  }
  if (!intent || intent.status === "failed") {
    if (intent?.status === "failed") {
      // Verify the retry path is genuinely open before charging again.
      await recoverPayment(client, orgId, provider, { providerIntentId: intent.provider_intent_id, action: "retry", orderId });
    }
    const session = await createPaymentSession(client, orgId, provider, { orderId, buyer });
    intent = { provider_intent_id: session.providerIntentId, status: session.status };
  }
  if (!ACTIVE_INTENT_STATUSES.includes(intent.status)) {
    throw payError("payment_not_payable", `the payment is ${intent.status} — it cannot be driven from here`);
  }
  if (outcome === "fail") {
    await provider.simulateCustomerPayment(client, { providerIntentId: intent.provider_intent_id, outcome: "failed" });
    const retry = await recoverPayment(client, orgId, provider, { providerIntentId: intent.provider_intent_id, action: "retry", orderId });
    return {
      order: { id: order.id, orderNumber: order.order_number, status: order.status, totalMinor: order.total_minor, currency: order.currency },
      paymentStatus: "failed",
      canRetry: retry.canRetry === true,
    };
  }
  await provider.simulateCustomerPayment(client, { providerIntentId: intent.provider_intent_id, outcome: "authorized" });
  await provider.capturePayment(client, { providerIntentId: intent.provider_intent_id });
  const confirmed = await confirmPaidOrder(client, orgId, { providerIntentId: intent.provider_intent_id });
  return { order: confirmed.order, paymentStatus: "paid", alreadyPaid: confirmed.alreadyPaid };
}

/**
 * Queue the order-confirmation notification (Wave 0060 contract).
 * Never throws: when the notifications module has not landed yet
 * (Builder C, parallel) the call is a no-op returning
 * { queued: false, reason: 'notifications_unavailable' }, and the
 * order still succeeds. Duplicate keys are the module's own
 * idempotency — this caller only ever queues once per order.
 */
export async function queueOrderConfirmationNotification(client, orgId, { order, email, storeId }) {
  try {
    const core = await import("@botsteam-commerce/commerce-core");
    if (typeof core.queueNotification !== "function") {
      return { queued: false, reason: "notifications_unavailable" };
    }
    await core.queueNotification(client, orgId, {
      channel: "email",
      template: "order_confirmation",
      recipient: email,
      payload: { orderId: order.id, orderNumber: order.order_number, totalMinor: order.total_minor, currency: order.currency },
      idempotencyKey: `order_confirmation:${order.id}`,
      storeId,
    });
    return { queued: true };
  } catch {
    return { queued: false, reason: "queue_failed" };
  }
}
