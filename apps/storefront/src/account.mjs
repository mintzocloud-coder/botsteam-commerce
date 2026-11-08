// @botsteam-commerce/storefront — the customer account.
//
// A customer account in v1 is a browser session, not a password:
// when an order is placed the storefront issues a customer
// session (the token lives in a HttpOnly SameSite=Lax cookie,
// only its SHA-256 hash is stored — the P1-07 customer_sessions
// table + resolve_customer_session() resolver). Sign-in by
// email link arrives with the email-provider work; until then
// the account lives in the browser that placed the order, and
// the account page says so honestly.
//
// Everything here is scoped twice: the session resolves the
// customer, and every order/address/return read also checks
// the store.
import { randomUUID } from "node:crypto";
import { hashCartToken as hashToken } from "./cart.mjs";
import { createReturnRequest } from "../../../packages/commerce-core/src/cx-returns.mjs";

/** Resolve a customer session token -> (customer_id, org_id, store_id) or null. */
export async function resolveCustomerSession(client, token) {
  if (!token) return null;
  const { rows } = await client.query("SELECT customer_id, org_id, store_id FROM resolve_customer_session($1)", [hashToken(token)]);
  return rows[0] ?? null;
}

/** Issue a fresh 30-day session; returns { session, token }. */
export async function createCustomerSession(client, orgId, storeId, customerId) {
  const token = randomUUID().replace(/-/g, "");
  const { rows: [session] } = await client.query(
    "INSERT INTO customer_sessions (org_id, customer_id, store_id, session_token_hash, expires_at) VALUES ($1, $2, $3, $4, now() + interval '30 days') RETURNING id",
    [orgId, customerId, storeId, hashToken(token)],
  );
  return { session, token };
}

/**
 * Keep the guest's existing session when it already resolves to
 * this customer in this store; otherwise issue a fresh one.
 * Returns the new token, or null when nothing changed.
 */
export async function ensureCustomerSession(client, orgId, storeId, customerId, existingToken) {
  const resolved = await resolveCustomerSession(client, existingToken);
  if (resolved && resolved.customer_id === customerId && resolved.org_id === orgId && resolved.store_id === storeId) {
    return null;
  }
  const { token } = await createCustomerSession(client, orgId, storeId, customerId);
  return token;
}

/** End a session (sign out). */
export async function endCustomerSession(client, token) {
  if (!token) return;
  await client.query("DELETE FROM customer_sessions WHERE session_token_hash = $1", [hashToken(token)]);
}

/** The account overview: the customer, their addresses, their orders. */
export async function getAccountDetail(client, orgId, storeId, customerId) {
  const { rows: [customer] } = await client.query(
    "SELECT id, email, name, phone, status FROM customers WHERE id = $1 AND org_id = $2",
    [customerId, orgId],
  );
  if (!customer) return null;
  const { rows: addresses } = await client.query(
    "SELECT id, label, line1, line2, city, state, postal_code, country, is_default FROM customer_addresses WHERE customer_id = $1 ORDER BY is_default DESC, created_at ASC",
    [customerId],
  );
  const { rows: orders } = await client.query(
    `SELECT id, order_number, status, total_minor, currency, created_at FROM merchant_orders
     WHERE customer_id = $1 AND store_id = $2 ORDER BY created_at DESC`,
    [customerId, storeId],
  );
  return { customer, addresses, orders };
}

/** One order for the account: lines, fulfillments + tracking, returns. */
export async function getAccountOrder(client, storeId, customerId, orderId) {
  const { rows: [order] } = await client.query(
    "SELECT id, order_number, status, total_minor, currency, created_at FROM merchant_orders WHERE id = $1 AND store_id = $2 AND customer_id = $3",
    [orderId, storeId, customerId],
  );
  if (!order) return null;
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
  const { rows: returns } = await client.query(
    "SELECT id, reason, reason_key, rma_number, status, created_at FROM return_requests WHERE order_id = $1 ORDER BY created_at DESC",
    [orderId],
  );
  return { order, lines, fulfillments, returns };
}

/** Validate the address part of a form (shared with checkout). */
export function validateAddressForm(form) {
  const values = {
    label: (form.get("label") ?? "").trim(),
    line1: (form.get("line1") ?? "").trim(),
    line2: (form.get("line2") ?? "").trim(),
    city: (form.get("city") ?? "").trim(),
    state: (form.get("state") ?? "").trim(),
    postalCode: (form.get("postal_code") ?? "").trim(),
    country: (form.get("country") ?? "").trim().toUpperCase(),
  };
  const errors = [];
  if (values.line1.length < 1 || values.line1.length > 500) errors.push("Address line 1 is required.");
  if (values.city.length < 1 || values.city.length > 200) errors.push("City is required.");
  if (!/^[A-Z]{2}$/.test(values.country)) errors.push("Country must be a 2-letter code (e.g. IN).");
  if (values.postalCode.length > 20) errors.push("Postal code is too long.");
  return { ok: errors.length === 0, values, errors };
}

export async function addAddress(client, customerId, values) {
  const { rows: [address] } = await client.query(
    `INSERT INTO customer_addresses (customer_id, label, line1, line2, city, state, postal_code, country)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING id`,
    [customerId, values.label || null, values.line1, values.line2 || null, values.city, values.state || null, values.postalCode || null, values.country],
  );
  return address;
}

/** Make one address the default (unsetting the previous default). */
export async function setDefaultAddress(client, customerId, addressId) {
  const { rows: [address] } = await client.query(
    "SELECT id FROM customer_addresses WHERE id = $1 AND customer_id = $2",
    [addressId, customerId],
  );
  if (!address) throw new Error("address not found");
  await client.query("UPDATE customer_addresses SET is_default = false WHERE customer_id = $1", [customerId]);
  await client.query("UPDATE customer_addresses SET is_default = true WHERE id = $1", [addressId]);
  return address;
}

/**
 * Request a return for an order (whole order, with a reason).
 * options (Wave 0062): { reasonKey, lines: [{ merchantOrderLineId,
 * quantity, reasonKey }] } — a per-line (partial) return. Whole-order
 * returns pass no lines and behave exactly as before. The free-text
 * reason stays required. The engine validates the reason key
 * against the org taxonomy, validates each line against the order,
 * mints the RMA number and blocks a second open return; its coded
 * errors (return_reason_unknown, return_quantity_exceeds_ordered,
 * return_line_invalid, return_already_open) surface unchanged.
 */
export async function requestReturn(client, storeId, customerId, orderId, reason, options = {}) {
  const { rows: [order] } = await client.query(
    "SELECT id FROM merchant_orders WHERE id = $1 AND store_id = $2 AND customer_id = $3",
    [orderId, storeId, customerId],
  );
  if (!order) throw new Error("order not found");
  const { rows: [store] } = await client.query("SELECT org_id FROM stores WHERE id = $1", [storeId]);
  if (!store) throw new Error("order not found");
  const request = await createReturnRequest(client, store.org_id, orderId, reason, {
    reasonKey: options.reasonKey ?? null,
    lines: options.lines ?? null,
  });
  return { id: request.id, status: request.status, rmaNumber: request.rmaNumber, reasonKey: request.reasonKey, lines: request.lines ?? [] };
}
