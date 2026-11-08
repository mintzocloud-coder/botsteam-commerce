// @botsteam-commerce/commerce-core — Wave 0067 (Builder A): digital products.
//
// A digital product is delivered, not shipped: on a PAID order
// the buyer gets a license key and a secure download link. The
// raw key and token are shown ONCE (in the return value of
// issueDelivery) and NEVER stored — only their sha256 digests
// live in digital_deliveries. verifyDownload hashes the
// presented token and compares digests; it never returns a hash.
//
// Machines (0067 state_transitions):
//   digital_deliveries: NULL -> pending; pending -> delivered/failed;
//     delivered -> revoked.
//
// A digital-only checkout is freight-exempt: digitalFreightExempt
// answers whether every line of a checkout is digital, and
// priceCheckout wires it in (freight 0, no shipping rule needed).
// A mixed cart still ships — and still pays freight — for its
// physical lines. Marking a product digital is refused while it
// still has physical fulfilment outstanding.

import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { walkMachine } from "./ai-manager.mjs";

function digitalError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

function sha256(value) {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

async function getProductInOrg(client, orgId, productId) {
  const { rows: [product] } = await client.query(
    `SELECT p.id, p.store_id, p.product_kind FROM products p
       JOIN stores s ON s.id = p.store_id
      WHERE p.id = $1 AND s.org_id = $2`,
    [productId, orgId],
  );
  if (!product) throw digitalError("product_not_found", "no such product in this org");
  return product;
}

async function getDeliveryRow(client, orgId, deliveryId) {
  const { rows: [row] } = await client.query(
    "SELECT * FROM digital_deliveries WHERE id = $1 AND org_id = $2",
    [deliveryId, orgId],
  );
  if (!row) throw digitalError("digital_delivery_not_found", "no such digital delivery");
  return row;
}

// --- Marking a product digital ---

export async function markProductDigital(client, orgId, productId) {
  const product = await getProductInOrg(client, orgId, productId);
  if (product.product_kind === "digital") return product;
  // Physical fulfilment outstanding: any fulfilment still in
  // flight for this product's variants, or any supplier purchase
  // still open behind such an order. Either blocks the switch —
  // a product mid-shipment cannot become "nothing to ship".
  const { rows: [open] } = await client.query(
    `SELECT COUNT(*)::int AS n FROM fulfillments f
       JOIN merchant_order_lines l ON l.order_id = f.order_id
       JOIN product_variants v ON v.id = l.variant_id
      WHERE v.product_id = $1 AND f.status IN ('pending', 'processing', 'shipped')`,
    [productId],
  );
  if (open.n > 0) {
    throw digitalError("digital_physical_fulfilment_exists", `${open.n} fulfilment(s) are still outstanding for this product — it cannot be marked digital while physical stock is in flight`);
  }
  const { rows: [purchase] } = await client.query(
    `SELECT COUNT(*)::int AS n FROM supplier_purchases sp
       JOIN merchant_order_lines l ON l.order_id = sp.order_id
       JOIN product_variants v ON v.id = l.variant_id
      WHERE v.product_id = $1 AND sp.status IN ('placed', 'confirmed', 'shipped')`,
    [productId],
  );
  if (purchase.n > 0) {
    throw digitalError("digital_physical_fulfilment_exists", `${purchase.n} supplier purchase(s) are still open for this product — it cannot be marked digital while physical stock is in flight`);
  }
  const { rows: [row] } = await client.query(
    "UPDATE products SET product_kind = 'digital' WHERE id = $1 RETURNING *",
    [productId],
  );
  return row;
}

export async function markProductPhysical(client, orgId, productId) {
  const product = await getProductInOrg(client, orgId, productId);
  if (product.product_kind === "physical") return product;
  const { rows: [row] } = await client.query(
    "UPDATE products SET product_kind = 'physical' WHERE id = $1 RETURNING *",
    [productId],
  );
  return row;
}

// --- Freight exemption ---

/** Is this checkout freight-exempt? True only when it has at
 * least one line and EVERY line is a digital product. A mixed
 * cart is not exempt — the physical lines still ship. Unknown
 * (no lines, or a line whose product kind cannot be read) is
 * never exempt. */
export async function digitalFreightExempt(client, checkoutId) {
  const { rows: lines } = await client.query(
    `SELECT p.product_kind AS product_kind
       FROM checkout_lines cl
       JOIN product_variants v ON v.id = cl.variant_id
       JOIN products p ON p.id = v.product_id
      WHERE cl.checkout_id = $1`,
    [checkoutId],
  );
  if (lines.length === 0) return { exempt: false, reason: "checkout_empty: no lines to exempt" };
  const digitalCount = lines.filter((line) => line.product_kind === "digital").length;
  if (digitalCount === lines.length) {
    return { exempt: true, reason: null, digitalLineCount: digitalCount, totalLineCount: lines.length };
  }
  return {
    exempt: false,
    reason: `mixed_cart: ${lines.length - digitalCount} of ${lines.length} line(s) are physical and still ship`,
    digitalLineCount: digitalCount,
    totalLineCount: lines.length,
  };
}

// --- Deliveries ---

export async function issueDelivery(client, orgId, { orderId, variantId }) {
  const { rows: [order] } = await client.query(
    "SELECT id, store_id, status FROM merchant_orders WHERE id = $1",
    [orderId],
  );
  if (!order) throw digitalError("order_not_found", "no such order");
  if (order.status !== "paid") {
    throw digitalError("digital_order_not_paid", `digital delivery needs a paid order (this one is ${order.status}) — a license key is never issued on an unpaid order`);
  }
  const { rows: [variant] } = await client.query(
    `SELECT v.id, v.product_id, p.product_kind, p.store_id
       FROM product_variants v JOIN products p ON p.id = v.product_id
      WHERE v.id = $1`,
    [variantId],
  );
  if (!variant) throw digitalError("variant_not_found", "no such variant");
  if (variant.store_id !== order.store_id) {
    throw digitalError("digital_order_store_mismatch", "the variant belongs to a different store than the order");
  }
  if (variant.product_kind !== "digital") {
    throw digitalError("digital_product_not_digital", "this product is not marked digital — digital delivery applies to digital products only");
  }
  const { rows: [line] } = await client.query(
    "SELECT id FROM merchant_order_lines WHERE order_id = $1 AND variant_id = $2 LIMIT 1",
    [orderId, variantId],
  );
  if (!line) throw digitalError("digital_variant_not_on_order", "this order has no line for the variant");
  const { rows: [existing] } = await client.query(
    `SELECT id, status FROM digital_deliveries
      WHERE org_id = $1 AND order_id = $2 AND variant_id = $3 AND status IN ('pending', 'delivered') LIMIT 1`,
    [orgId, orderId, variantId],
  );
  if (existing) {
    throw digitalError("digital_delivery_exists", `a ${existing.status} digital delivery already exists for this order and variant — the raw key was shown once at issue and cannot be re-issued`);
  }
  // Raw values, shown once in the return value and never stored.
  const licenseKey = `LIC-${randomBytes(8).toString("hex").toUpperCase()}-${randomBytes(4).toString("hex").toUpperCase()}`;
  const downloadToken = `${randomUUID()}-${randomBytes(16).toString("hex")}`;
  const { rows: [delivery] } = await client.query(
    `INSERT INTO digital_deliveries (org_id, store_id, order_id, variant_id, product_id,
       license_key_hash, download_token_hash, status)
     VALUES ($1, $2, $3, $4, $5, $6, $7, 'pending') RETURNING *`,
    [orgId, order.store_id, orderId, variantId, variant.product_id, sha256(licenseKey), sha256(downloadToken)],
  );
  await client.query("UPDATE digital_deliveries SET delivered_at = now() WHERE id = $1", [delivery.id]);
  await walkMachine(client, "digital_deliveries", "digital_deliveries", delivery.id, "delivered");
  const { rows: [delivered] } = await client.query("SELECT * FROM digital_deliveries WHERE id = $1", [delivery.id]);
  return { delivery: delivered, licenseKey, downloadToken };
}

export async function getDigitalDelivery(client, orgId, deliveryId) {
  return getDeliveryRow(client, orgId, deliveryId);
}

export async function listDigitalDeliveries(client, orgId, { storeId = null, orderId = null, status = null, limit = 20 } = {}) {
  const { rows } = await client.query(
    `SELECT * FROM digital_deliveries WHERE org_id = $1
      AND ($2::uuid IS NULL OR store_id = $2)
      AND ($3::uuid IS NULL OR order_id = $3)
      AND ($4::text IS NULL OR status = $4)
     ORDER BY created_at DESC LIMIT $5`,
    [orgId, storeId, orderId, status, limit],
  );
  return rows;
}

/** Validate a presented download token against the stored
 * digest. Returns { valid, reason } — the stored hash is never
 * returned, and a revoked or failed delivery never validates. */
export async function verifyDownload(client, orgId, deliveryId, token) {
  const delivery = await getDeliveryRow(client, orgId, deliveryId);
  if (delivery.status === "revoked") return { valid: false, reason: "delivery_revoked" };
  if (delivery.status === "failed") return { valid: false, reason: "delivery_failed" };
  if (delivery.status !== "delivered") return { valid: false, reason: `delivery_${delivery.status}: the delivery has not completed` };
  if (typeof token !== "string" || token.length === 0) return { valid: false, reason: "download_token_missing" };
  if (!delivery.download_token_hash) return { valid: false, reason: "download_token_unknown" };
  const presented = sha256(token);
  const stored = Buffer.from(delivery.download_token_hash, "utf8");
  const candidate = Buffer.from(presented, "utf8");
  if (stored.length !== candidate.length) return { valid: false, reason: "download_token_mismatch" };
  return timingSafeEqual(stored, candidate)
    ? { valid: true, reason: null }
    : { valid: false, reason: "download_token_mismatch" };
}

export async function failDelivery(client, orgId, deliveryId) {
  const delivery = await getDeliveryRow(client, orgId, deliveryId);
  if (delivery.status === "failed") return delivery;
  await walkMachine(client, "digital_deliveries", "digital_deliveries", deliveryId, "failed");
  return getDeliveryRow(client, orgId, deliveryId);
}

export async function revokeDelivery(client, orgId, deliveryId) {
  const delivery = await getDeliveryRow(client, orgId, deliveryId);
  if (delivery.status === "revoked") return delivery;
  await walkMachine(client, "digital_deliveries", "digital_deliveries", deliveryId, "revoked");
  return getDeliveryRow(client, orgId, deliveryId);
}
