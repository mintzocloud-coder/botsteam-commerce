// @botsteam-commerce/commerce-core — Wave 0067 (Builder A): preorder / backorder.
//
// A reservation holds a variant that is not in stock yet. The
// money follows the PSP authorize-then-capture split (test
// provider): the card is authorized at reservation time and the
// hold is captured only when the goods ship — or, for
// charge_timing 'authorize_now', captured immediately.
//
//   authorize_now: create session -> authorize -> capture ->
//     confirm the backing order paid -> reservation 'charged'.
//   charge_on_ship: create session -> authorize only; the hold
//     sits until captureOnShipment (or the sweep) captures it.
//
// The reservation amount must equal variant price x quantity
// exactly — the caller never supplies a price. The backing
// merchant order is built through the same chain the B2B /
// multi-vendor paths use (cart -> quotes -> checkout -> priced
// quote -> order -> lines, freight/tax/discount 0), so
// confirmPaidOrder's quote verification trusts it, and the
// payment intent's order_id is how the reservation reaches its
// order (preorder_reservations carries no order_id column).
//
// Machines (0067 state_transitions):
//   preorder_reservations: NULL -> reserved;
//     reserved -> charged/cancelled/expired;
//     charged -> fulfilled/refunded.
//
// Expiry: a reservation whose availability date passed
// staleDays ago (default 30) without shipment is stale —
// expireReservations voids the hold and walks it to 'expired'.
// The capture sweep only ever captures reservations whose
// available_from has arrived; a capture that fails is reported
// per reservation, never thrown across the whole sweep.

import { createHash } from "node:crypto";
import { walkMachine } from "./ai-manager.mjs";
import { hashQuoteInput } from "./pricing.mjs";
import { createPaymentSession, confirmPaidOrder } from "./order-capture.mjs";

export const PREORDER_CHARGE_TIMINGS = ["authorize_now", "charge_on_ship"];
export const PREORDER_AVAILABILITY_KINDS = ["in_stock", "preorder", "backorder"];
export const PREORDER_STALE_DAYS = 30;

function preorderError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

async function getVariantInOrg(client, orgId, variantId) {
  const { rows: [variant] } = await client.query(
    `SELECT v.id, v.product_id, v.price_minor, v.currency, v.availability_kind, v.available_from,
            p.store_id, s.default_currency, s.default_country
       FROM product_variants v
       JOIN products p ON p.id = v.product_id
       JOIN stores s ON s.id = p.store_id
      WHERE v.id = $1 AND s.org_id = $2`,
    [variantId, orgId],
  );
  if (!variant) throw preorderError("variant_not_found", "no such variant in this org");
  return variant;
}

async function getReservationRow(client, orgId, reservationId) {
  const { rows: [row] } = await client.query(
    "SELECT * FROM preorder_reservations WHERE id = $1 AND org_id = $2",
    [reservationId, orgId],
  );
  if (!row) throw preorderError("preorder_reservation_not_found", "no such preorder reservation");
  return row;
}

async function getIntentRow(client, intentId) {
  const { rows: [intent] } = await client.query(
    "SELECT id, order_id, provider_intent_id, amount_minor, currency, status FROM payment_intents WHERE id = $1",
    [intentId],
  );
  if (!intent) throw preorderError("payment_not_found", "the reservation's payment intent is missing");
  return intent;
}

// --- Variant availability ---

export async function setVariantAvailability(client, orgId, variantId, { availabilityKind, availableFrom = null }) {
  if (!PREORDER_AVAILABILITY_KINDS.includes(availabilityKind)) {
    throw preorderError("invalid_availability_kind", `availability is in_stock, preorder or backorder (got ${availabilityKind})`);
  }
  let availableDate = null;
  if (availabilityKind === "preorder" || availabilityKind === "backorder") {
    if (!availableFrom) {
      throw preorderError("preorder_available_from_required", `a ${availabilityKind} variant needs an available_from date — the customer must be told when it ships`);
    }
    const parsed = new Date(availableFrom);
    if (Number.isNaN(parsed.getTime())) throw preorderError("invalid_available_from", "available_from is not a valid date");
    availableDate = parsed.toISOString().slice(0, 10);
  } else if (availableFrom) {
    const parsed = new Date(availableFrom);
    if (Number.isNaN(parsed.getTime())) throw preorderError("invalid_available_from", "available_from is not a valid date");
    availableDate = parsed.toISOString().slice(0, 10);
  }
  await getVariantInOrg(client, orgId, variantId);
  const { rows: [row] } = await client.query(
    "UPDATE product_variants SET availability_kind = $1, available_from = $2 WHERE id = $3 RETURNING *",
    [availabilityKind, availableDate, variantId],
  );
  return row;
}

export async function getVariantAvailability(client, orgId, variantId) {
  const variant = await getVariantInOrg(client, orgId, variantId);
  return {
    variantId: variant.id,
    availabilityKind: variant.availability_kind,
    availableFrom: variant.available_from instanceof Date
      ? variant.available_from.toISOString().slice(0, 10)
      : variant.available_from,
    priceMinor: Number(variant.price_minor),
    currency: variant.currency,
  };
}

// --- The backing order (same chain as mv buildPlacedOrder) ---

async function buildPreorderOrder(client, orgId, { storeId, variantId, quantity, unitPriceMinor, currency, country, customerId }) {
  const totalMinor = unitPriceMinor * quantity;
  const sessionTokenHash = createHash("sha256").update(`preorder-${crypto.randomUUID()}`).digest("hex");
  const { rows: [cart] } = await client.query(
    `INSERT INTO carts (store_id, session_token_hash, currency, expires_at)
     VALUES ($1, $2, $3, now() + interval '1 day') RETURNING id`,
    [storeId, sessionTokenHash, currency],
  );
  if (customerId) {
    await client.query("UPDATE carts SET customer_id = $1 WHERE id = $2", [customerId, cart.id]);
  }
  const { rows: [quote] } = await client.query(
    `INSERT INTO price_quotes (variant_id, unit_price_minor, currency, valid_until)
     VALUES ($1, $2, $3, now() + interval '7 days') RETURNING id`,
    [variantId, unitPriceMinor, currency],
  );
  await client.query(
    "INSERT INTO cart_items (cart_id, variant_id, quantity, unit_price_minor, currency) VALUES ($1, $2, $3, $4, $5)",
    [cart.id, variantId, quantity, unitPriceMinor, currency],
  );
  const { rows: [checkout] } = await client.query(
    `INSERT INTO checkout_sessions (cart_id, currency, total_minor, expires_at)
     VALUES ($1, $2, $3, now() + interval '1 hour') RETURNING id`,
    [cart.id, currency, totalMinor],
  );
  await client.query(
    "INSERT INTO checkout_lines (checkout_id, variant_id, quote_id, quantity, unit_price_minor, currency) VALUES ($1, $2, $3, $4, $5, $6)",
    [checkout.id, variantId, quote.id, quantity, unitPriceMinor, currency],
  );
  const quoteExpiresAt = new Date(Date.now() + 60 * 60 * 1000);
  const quoteHash = hashQuoteInput({
    checkoutId: checkout.id,
    storeId,
    currency,
    country,
    subtotalMinor: totalMinor,
    freightMinor: 0,
    taxMinor: 0,
    discountMinor: 0,
    totalMinor,
    shippingRuleId: null,
    taxRuleId: null,
    expiresAt: quoteExpiresAt.toISOString(),
    lines: [{ variant_id: variantId, quantity, unit_price_minor: unitPriceMinor, quote_id: quote.id }],
  });
  const { rows: [priced] } = await client.query(
    `INSERT INTO checkout_price_quotes (org_id, checkout_id, store_id, currency, country,
       subtotal_minor, freight_minor, tax_minor, discount_minor, total_minor,
       shipping_rule_id, tax_rule_id, expires_at, hash)
     VALUES ($1, $2, $3, $4, $5, $6, 0, 0, 0, $6, NULL, NULL, $7, $8)
     RETURNING id`,
    [orgId, checkout.id, storeId, currency, country, totalMinor, quoteExpiresAt.toISOString(), quoteHash],
  );
  const { rows: [seq] } = await client.query("SELECT nextval('order_number_seq') AS n");
  const orderNumber = `ORD-${String(seq.n).padStart(6, "0")}`;
  const { rows: [order] } = await client.query(
    `INSERT INTO merchant_orders (store_id, checkout_id, order_number, status, currency,
       freight_minor, tax_minor, discount_minor, price_quote_id${customerId ? ", customer_id" : ""})
     VALUES ($1, $2, $3, 'placed', $4, 0, 0, 0, $5${customerId ? ", $6" : ""})
     RETURNING id, order_number`,
    customerId
      ? [storeId, checkout.id, orderNumber, currency, priced.id, customerId]
      : [storeId, checkout.id, orderNumber, currency, priced.id],
  );
  await client.query(
    "INSERT INTO merchant_order_lines (order_id, variant_id, quote_id, quantity, unit_price_minor, currency) VALUES ($1, $2, $3, $4, $5, $6)",
    [order.id, variantId, quote.id, quantity, unitPriceMinor, currency],
  );
  return { orderId: order.id, orderNumber: order.order_number, totalMinor };
}

// --- Reservations ---

export async function createReservation(client, orgId, { provider, storeId, variantId, customerId = null, quantity = 1, chargeTiming = "authorize_now", buyer = null }) {
  if (!provider) throw preorderError("provider_required", "a PSP provider is required to authorize a reservation");
  if (!PREORDER_CHARGE_TIMINGS.includes(chargeTiming)) {
    throw preorderError("invalid_charge_timing", `charge timing is authorize_now or charge_on_ship (got ${chargeTiming})`);
  }
  if (!Number.isInteger(quantity) || quantity < 1) {
    throw preorderError("invalid_reservation_quantity", "a reservation needs a quantity of at least 1");
  }
  const variant = await getVariantInOrg(client, orgId, variantId);
  if (variant.store_id !== storeId) {
    throw preorderError("variant_store_mismatch", "the variant belongs to a different store");
  }
  if (variant.availability_kind !== "preorder" && variant.availability_kind !== "backorder") {
    throw preorderError("preorder_variant_not_preorder", `only a preorder or backorder variant can be reserved (this one is ${variant.availability_kind})`);
  }
  let customer = null;
  if (customerId) {
    const { rows: [found] } = await client.query("SELECT id, email, name FROM customers WHERE id = $1 AND org_id = $2", [customerId, orgId]);
    if (!found) throw preorderError("customer_not_found", "no such customer in this org");
    customer = found;
  }
  const effectiveBuyer = buyer ?? (customer ? { email: customer.email, name: customer.name ?? "Customer" } : null);
  if (!effectiveBuyer || !effectiveBuyer.email) {
    throw preorderError("preorder_buyer_required", "a reservation needs a buyer email to authorize the payment");
  }
  // The amount is derived, never supplied: variant price x quantity.
  const amountMinor = Number(variant.price_minor) * quantity;
  const built = await buildPreorderOrder(client, orgId, {
    storeId,
    variantId,
    quantity,
    unitPriceMinor: Number(variant.price_minor),
    currency: variant.currency,
    country: variant.default_country,
    customerId,
  });
  if (built.totalMinor !== amountMinor) {
    throw preorderError("preorder_amount_mismatch", `the backing order totals ${built.totalMinor} but the reservation amount is ${amountMinor}`);
  }
  const session = await createPaymentSession(client, orgId, provider, { orderId: built.orderId, buyer: effectiveBuyer });
  await provider.simulateCustomerPayment(client, { providerIntentId: session.providerIntentId, outcome: "authorized" });
  const { rows: [intent] } = await client.query(
    "SELECT id, status FROM payment_intents WHERE provider_intent_id = $1",
    [session.providerIntentId],
  );
  const availableFrom = variant.available_from instanceof Date
    ? variant.available_from.toISOString().slice(0, 10)
    : variant.available_from;
  const { rows: [reservation] } = await client.query(
    `INSERT INTO preorder_reservations (org_id, store_id, variant_id, customer_id, quantity,
       amount_minor, currency, charge_timing, payment_intent_id, available_from, status)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, 'reserved') RETURNING *`,
    [orgId, storeId, variantId, customerId, quantity, amountMinor, variant.currency, chargeTiming, intent.id, availableFrom],
  );
  if (chargeTiming === "authorize_now") {
    // Charge now: capture the hold immediately and confirm the
    // backing order paid, then walk the reservation to 'charged'.
    await provider.capturePayment(client, { providerIntentId: session.providerIntentId });
    await confirmPaidOrder(client, orgId, { providerIntentId: session.providerIntentId });
    await walkMachine(client, "preorder_reservations", "preorder_reservations", reservation.id, "charged");
    const { rows: [charged] } = await client.query("SELECT * FROM preorder_reservations WHERE id = $1", [reservation.id]);
    return { ...charged, orderId: built.orderId, orderNumber: built.orderNumber };
  }
  return { ...reservation, orderId: built.orderId, orderNumber: built.orderNumber };
}

export async function getReservation(client, orgId, reservationId) {
  return getReservationRow(client, orgId, reservationId);
}

export async function listReservations(client, orgId, { storeId = null, variantId = null, status = null, limit = 20 } = {}) {
  const { rows } = await client.query(
    `SELECT * FROM preorder_reservations WHERE org_id = $1
      AND ($2::uuid IS NULL OR store_id = $2)
      AND ($3::uuid IS NULL OR variant_id = $3)
      AND ($4::text IS NULL OR status = $4)
     ORDER BY created_at DESC LIMIT $5`,
    [orgId, storeId, variantId, status, limit],
  );
  return rows;
}

/** Capture the held authorization when fulfilment ships: the
 * PSP capture, then confirmPaidOrder on the backing order, then
 * reserved -> charged. Idempotent: an already-captured intent
 * and an already-paid order confirm cleanly. */
export async function captureOnShipment(client, orgId, provider, reservationId) {
  if (!provider) throw preorderError("provider_required", "a PSP provider is required to capture a reservation");
  const reservation = await getReservationRow(client, orgId, reservationId);
  if (reservation.status === "charged") return reservation;
  if (reservation.status !== "reserved") {
    throw preorderError("preorder_not_reserved", `only a reserved reservation can be captured on shipment (this one is ${reservation.status})`);
  }
  if (!reservation.payment_intent_id) {
    throw preorderError("preorder_no_intent", "this reservation has no payment intent to capture");
  }
  const intent = await getIntentRow(client, reservation.payment_intent_id);
  await provider.capturePayment(client, { providerIntentId: intent.provider_intent_id });
  await confirmPaidOrder(client, orgId, { providerIntentId: intent.provider_intent_id });
  await walkMachine(client, "preorder_reservations", "preorder_reservations", reservationId, "charged");
  return getReservationRow(client, orgId, reservationId);
}

/** Cancel a held reservation: void the authorization (the hold
 * is released, no money moves) and walk reserved -> cancelled.
 * A charged reservation cannot be cancelled — it is refunded. */
export async function cancelReservation(client, orgId, provider, reservationId) {
  if (!provider) throw preorderError("provider_required", "a PSP provider is required to void a reservation's authorization");
  const reservation = await getReservationRow(client, orgId, reservationId);
  if (reservation.status === "cancelled") return reservation;
  if (reservation.status !== "reserved") {
    throw preorderError("preorder_not_reserved", `only a reserved reservation can be cancelled (this one is ${reservation.status})`);
  }
  if (!reservation.payment_intent_id) {
    throw preorderError("preorder_no_intent", "this reservation has no payment intent to void");
  }
  const intent = await getIntentRow(client, reservation.payment_intent_id);
  if (intent.status === "authorized") {
    await provider.voidAuthorization(client, { providerIntentId: intent.provider_intent_id });
  } else if (intent.status !== "cancelled") {
    throw preorderError("preorder_authorization_not_voidable", `cannot void a ${intent.status} intent — only an authorized hold can be voided`);
  }
  await walkMachine(client, "preorder_reservations", "preorder_reservations", reservationId, "cancelled");
  return getReservationRow(client, orgId, reservationId);
}

export async function fulfillReservation(client, orgId, reservationId) {
  const reservation = await getReservationRow(client, orgId, reservationId);
  if (reservation.status === "fulfilled") return reservation;
  await walkMachine(client, "preorder_reservations", "preorder_reservations", reservationId, "fulfilled");
  return getReservationRow(client, orgId, reservationId);
}

/** Refund a charged reservation in full through the PSP, then
 * charged -> refunded. */
export async function refundReservation(client, orgId, provider, reservationId, { reason = "preorder refunded" } = {}) {
  if (!provider) throw preorderError("provider_required", "a PSP provider is required to refund a reservation");
  const reservation = await getReservationRow(client, orgId, reservationId);
  if (reservation.status === "refunded") return reservation;
  if (reservation.status !== "charged") {
    throw preorderError("preorder_not_charged", `only a charged reservation can be refunded (this one is ${reservation.status})`);
  }
  const intent = await getIntentRow(client, reservation.payment_intent_id);
  await provider.refundPayment(client, {
    providerIntentId: intent.provider_intent_id,
    amountMinor: Number(reservation.amount_minor),
    reason,
  });
  await walkMachine(client, "preorder_reservations", "preorder_reservations", reservationId, "refunded");
  return getReservationRow(client, orgId, reservationId);
}

/** Expire stale held reservations: reserved, and the
 * availability date passed staleDays ago without shipment.
 * The hold is voided when a provider is given; without one the
 * reservation still expires but the hold is left untouched and
 * named in the result, never silently assumed voided. */
export async function expireReservations(client, orgId, { provider = null, asOf = new Date(), staleDays = PREORDER_STALE_DAYS } = {}) {
  const cutoff = new Date(new Date(asOf).getTime() - staleDays * 86400e3).toISOString().slice(0, 10);
  const { rows: stale } = await client.query(
    `SELECT * FROM preorder_reservations
      WHERE org_id = $1 AND status = 'reserved' AND available_from IS NOT NULL AND available_from < $2
      ORDER BY available_from ASC`,
    [orgId, cutoff],
  );
  const expired = [];
  for (const reservation of stale) {
    let holdVoided = null;
    if (provider && reservation.payment_intent_id) {
      const intent = await getIntentRow(client, reservation.payment_intent_id);
      if (intent.status === "authorized") {
        await provider.voidAuthorization(client, { providerIntentId: intent.provider_intent_id });
        holdVoided = true;
      } else {
        holdVoided = false;
      }
    }
    await walkMachine(client, "preorder_reservations", "preorder_reservations", reservation.id, "expired");
    expired.push({ ...(await getReservationRow(client, orgId, reservation.id)), holdVoided });
  }
  return expired;
}

/** The scheduler entry (coordinator wires it as
 * preorder_capture_sweep): capture every due charge_on_ship
 * reservation — reserved, availability arrived — one by one. A
 * capture that fails is reported, never thrown across the sweep. */
export async function sweepPreorderCaptures(client, orgId, provider, { asOf = new Date() } = {}) {
  if (!provider) throw preorderError("provider_required", "a PSP provider is required to run the preorder capture sweep");
  const dueDate = new Date(asOf).toISOString().slice(0, 10);
  const { rows: due } = await client.query(
    `SELECT * FROM preorder_reservations
      WHERE org_id = $1 AND status = 'reserved' AND charge_timing = 'charge_on_ship'
        AND available_from IS NOT NULL AND available_from <= $2
      ORDER BY available_from ASC`,
    [orgId, dueDate],
  );
  const captured = [];
  const failed = [];
  for (const reservation of due) {
    try {
      const charged = await captureOnShipment(client, orgId, provider, reservation.id);
      captured.push(charged);
    } catch (err) {
      failed.push({ reservationId: reservation.id, reason: err.message, code: err.code ?? null });
    }
  }
  return { captured, failed };
}

/** PDP disclosure for a variant's availability: what the
 * shopper is told before they reserve — kind, date and charge
 * timing. Pure HTML, no DB. Used by the storefront PDP and
 * asserted in the preorder tests. */
export function renderAvailabilityDisclosure({ availabilityKind, availableFrom = null, chargeTiming = null, productKind = "physical" }) {
  const esc = (value) => String(value ?? "").replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");
  const parts = [];
  if (productKind === "digital") {
    parts.push("<p><strong>Digital delivery — no shipping.</strong> Your license key and download link are delivered after payment; nothing is shipped.</p>");
  }
  if (availabilityKind === "preorder" || availabilityKind === "backorder") {
    const label = availabilityKind === "preorder" ? "Pre-order" : "Back-order";
    const when = availableFrom ? ` Available from ${esc(availableFrom)}.` : " Availability date to be confirmed.";
    const charge = chargeTiming === "charge_on_ship"
      ? " Your card is authorized now and charged when your order ships."
      : chargeTiming === "authorize_now"
        ? " Your card is charged now."
        : "";
    parts.push(`<p><strong>${label}.</strong>${when}${charge}</p>`);
  }
  return parts.join("\n");
}
