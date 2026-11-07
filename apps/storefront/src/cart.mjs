// @botsteam-commerce/storefront — the guest cart.
//
// The storefront has no login in v1 (customer accounts are
// P2-07), so a guest's cart is keyed by a cookie: the raw token
// lives in the cookie, only its SHA-256 hash is stored (the same
// shape as the API's carts.session_token_hash). A token from one
// store never opens another store's cart — every lookup is
// scoped by store_id. Adding the same variant twice merges the
// quantities instead of failing (the API's 409 is the strict
// API contract; the storefront is the forgiving UI).
//
// Prices always come from the database, never from the request.
// Checkout initiation (quotes + checkout session + lines)
// mirrors the API's POST /v1/carts/:cartId/checkout, except it
// is idempotent: a cart that already has a checkout redirects
// to it instead of failing.
import { createHash, randomUUID } from "node:crypto";
import { recordEventSafe } from "@botsteam-commerce/commerce-core";

export function hashCartToken(token) {
  return createHash("sha256").update(token).digest("hex");
}

function newCartToken() {
  return randomUUID().replace(/-/g, "");
}

/** Load the guest's cart for this store (null when none / expired / other store). */
export async function getGuestCart(client, storeId, token) {
  if (!token) return null;
  const { rows: [cart] } = await client.query(
    "SELECT id, store_id, currency, status, expires_at, coupon_code, customer_id FROM carts WHERE store_id = $1 AND session_token_hash = $2 AND status = 'active' AND expires_at > now()",
    [storeId, hashCartToken(token)],
  );
  return cart ?? null;
}

/** Create a fresh cart (24h expiry) and return { cart, token }. */
export async function createGuestCart(client, storeId, currency, orgId = null) {
  const token = newCartToken();
  const { rows: [cart] } = await client.query(
    "INSERT INTO carts (store_id, session_token_hash, currency, expires_at) VALUES ($1, $2, $3, now() + interval '24 hours') RETURNING id, store_id, currency, status, expires_at",
    [storeId, hashCartToken(token), currency],
  );
  // P5-03: the funnel's first step. Best-effort (a recording failure
  // never aborts the cart); reconcileFunnel reports the gap.
  await recordEventSafe(client, orgId, { type: "cart_created", sourceEventId: `cart:${cart.id}`, occurredAt: new Date(), payload: { cartId: cart.id } });
  return { cart, token };
}

/**
 * Add a variant to the cart. The price is read from the DB; the
 * variant's product must belong to the cart's store. Merges with
 * an existing line instead of failing on the unique key.
 */
export async function addToCart(client, cart, variantId, quantity, orgId = null) {
  if (!Number.isInteger(quantity) || quantity < 1) throw new Error("quantity must be a positive integer");
  const { rows: [variant] } = await client.query(
    `SELECT v.id, v.price_minor, v.currency, v.status, p.store_id
     FROM product_variants v JOIN products p ON p.id = v.product_id
     WHERE v.id = $1`,
    [variantId],
  );
  if (!variant) throw new Error("variant not found");
  if (variant.store_id !== cart.store_id) throw new Error("variant belongs to another store");
  if (variant.status !== "active") throw new Error("variant is not active");
  const { rows: [line] } = await client.query(
    `INSERT INTO cart_items (cart_id, variant_id, quantity, unit_price_minor, currency)
     VALUES ($1, $2, $3, $4, $5)
     ON CONFLICT (cart_id, variant_id) DO UPDATE SET quantity = cart_items.quantity + EXCLUDED.quantity
     RETURNING id, cart_id, variant_id, quantity, unit_price_minor, currency`,
    [cart.id, variantId, quantity, variant.price_minor, variant.currency],
  );
  await recordEventSafe(client, orgId, { type: "cart_item_added", sourceEventId: `cart_item:${line.id}`, occurredAt: new Date(), payload: { cartId: cart.id, variantId, quantity } });
  return line;
}

/** The cart's lines with product names, plus the total (minor units). */
export async function getCartDetail(client, cartId) {
  const { rows: lines } = await client.query(
    `SELECT ci.id, ci.variant_id, ci.quantity, ci.unit_price_minor, ci.currency,
            ci.unit_price_minor * ci.quantity AS line_total_minor,
            v.sku, p.id AS product_id, p.slug AS product_slug, p.name AS product_name
     FROM cart_items ci
     JOIN product_variants v ON v.id = ci.variant_id
     JOIN products p ON p.id = v.product_id
     WHERE ci.cart_id = $1 ORDER BY ci.created_at ASC`,
    [cartId],
  );
  const total = lines.reduce((sum, l) => sum + l.line_total_minor, 0);
  return { lines, total_minor: total };
}

// Apply a coupon code to a cart. The code is stored only when the
// engine says it applies to THESE lines right now — a code that
// does not exist, is expired, is used up, or needs a higher
// subtotal is never stored, and the caller learns why.
export async function applyCouponToCart(client, cart, code) {
  const { evaluatePromotions } = await import("../../../packages/commerce-core/src/promotions.mjs");
  const { lines, total_minor } = await getCartDetail(client, cart.id);
  if (lines.length === 0) return { ok: false, couponError: "coupon_empty_cart" };
  const clean = (code ?? "").trim().toUpperCase();
  if (!clean) return { ok: false, couponError: "coupon_not_found" };
  const result = await evaluatePromotions(client, {
    storeId: cart.store_id,
    currency: cart.currency,
    lines: lines.map((l) => ({
      productId: l.product_id,
      variantId: l.variant_id,
      quantity: l.quantity,
      unitPriceMinor: l.unit_price_minor,
    })),
    subtotalMinor: total_minor,
    couponCode: clean,
    customerId: cart.customer_id ?? null,
  });
  if (result.couponError) return { ok: false, couponError: result.couponError };
  await client.query("UPDATE carts SET coupon_code = $1 WHERE id = $2", [clean, cart.id]);
  return { ok: true, couponError: null };
}

/** Remove the coupon from a cart (the discount goes with it). */
export async function removeCouponFromCart(client, cart) {
  await client.query("UPDATE carts SET coupon_code = NULL WHERE id = $1", [cart.id]);
}

export async function updateLineQuantity(client, cartId, itemId, quantity) {
  if (!Number.isInteger(quantity) || quantity < 1) throw new Error("quantity must be a positive integer");
  const { rows: [line] } = await client.query(
    "UPDATE cart_items SET quantity = $1 WHERE id = $2 AND cart_id = $3 RETURNING id",
    [quantity, itemId, cartId],
  );
  if (!line) throw new Error("cart line not found");
  return line;
}

export async function removeLine(client, cartId, itemId) {
  const { rows: [line] } = await client.query(
    "DELETE FROM cart_items WHERE id = $1 AND cart_id = $2 RETURNING id",
    [itemId, cartId],
  );
  if (!line) throw new Error("cart line not found");
  return line;
}

/**
 * Create the checkout session for a cart (quotes + session +
 * lines), or return the existing one. The total is maintained
 * by the sync_checkout_total trigger; the app never writes it.
 * An expired checkout is pruned first (its lines cascade; the
 * quotes it issued stay as records) so a fresh checkout can be
 * created — checkout_sessions.cart_id is UNIQUE, so the dead
 * row would otherwise block the guest forever.
 */
export async function createCheckoutForCart(client, cart, orgId = null) {
  const { rows: [existing] } = await client.query(
    "SELECT id, expires_at FROM checkout_sessions WHERE cart_id = $1",
    [cart.id],
  );
  if (existing) {
    if (existing.expires_at > new Date()) return existing;
    await client.query("DELETE FROM checkout_sessions WHERE id = $1", [existing.id]);
  }
  const { lines } = await getCartDetail(client, cart.id);
  if (lines.length === 0) throw new Error("cart is empty");
  const { rows: [checkout] } = await client.query(
    "INSERT INTO checkout_sessions (cart_id, currency, expires_at) VALUES ($1, $2, now() + interval '1 hour') RETURNING id",
    [cart.id, cart.currency],
  );
  await recordEventSafe(client, orgId, { type: "checkout_started", sourceEventId: `checkout:${checkout.id}`, occurredAt: new Date(), payload: { checkoutId: checkout.id, cartId: cart.id } });
  for (const line of lines) {
    const { rows: [quote] } = await client.query(
      "INSERT INTO price_quotes (variant_id, unit_price_minor, currency, valid_until) VALUES ($1, $2, $3, now() + interval '15 minutes') RETURNING id",
      [line.variant_id, line.unit_price_minor, line.currency],
    );
    await client.query(
      "INSERT INTO checkout_lines (checkout_id, variant_id, quote_id, quantity, unit_price_minor, currency) VALUES ($1, $2, $3, $4, $5, $6)",
      [checkout.id, line.variant_id, quote.id, line.quantity, line.unit_price_minor, line.currency],
    );
  }
  return checkout;
}
