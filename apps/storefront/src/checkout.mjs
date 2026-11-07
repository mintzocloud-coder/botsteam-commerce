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
import { getCartDetail } from "./cart.mjs";
import { priceCheckout } from "../../../packages/commerce-core/src/pricing.mjs";
import { recordPromotionUsages } from "../../../packages/commerce-core/src/promotions.mjs";
import { recordEventSafe } from "@botsteam-commerce/commerce-core";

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
 * Place the order for a checkout. Returns { order, customerId }.
 * Idempotent: a checkout that already has an order returns it
 * (with its customer).
 */
export async function placeOrder(client, orgId, checkout, values) {
  const { rows: [existing] } = await client.query("SELECT id, order_number, customer_id FROM merchant_orders WHERE checkout_id = $1", [checkout.session.id]);
  if (existing) return { order: existing, customerId: existing.customer_id };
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
  await client.query("UPDATE carts SET status = 'converted', customer_id = $1 WHERE id = $2", [customer.id, checkout.session.cart_id]);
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
      JSON.stringify({ order_number: orderNumber, total_minor: priced.total_minor, price_quote_id: quote.id, address_id: address.id }),
      traceId.rows[0].t || null,
    ],
  );
  return { order, customerId: customer.id };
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
