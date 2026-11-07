// @botsteam-commerce/commerce-core — multi-vendor, reseller, affiliate,
// wholesale dropshipping, corporate gifting, omnichannel (COMMERCE_MODELS.md §4).
//
// A vendor sells ON the store; a supplier sells TO the platform —
// different accounts, different tables. A vendor lists products
// through their own offers (cost + the price they sell at); an
// order's lines split per vendor, and the vendor's commission comes
// from the realised margin on their lines only. A reseller buys
// stock to resell at reseller prices within MOQ. An affiliate brings
// a customer: first-touch attribution by link, recorded at order
// time, commission from the realised margin on the whole order.
// Wholesale dropshipping fulfils an approved B2B purchase order
// direct from the supplier (verified create_order capability + the
// B2B approval chain); the tracking flows back to the company. A
// corporate gift order is one bulk order for a company with a
// recipient list, one fulfilment per recipient, and one invoice for
// the company. Omnichannel is one inventory + one order book: every
// order carries a channel (web / agent / pos / manual) and a source;
// stock is shared and reservations are counted in inventory_records,
// never double-counted.
//
// Honesty rules, same as the rest of Commerce Models: a commission
// is only ever computed from a realised margin — revenue from
// captured intents, refunds and chargebacks allocated pro-rata, PSP
// fees from settlement lines. Any missing input leaves the
// commission unknown (null), never guessed. A vendor's offer price
// below their own cost is refused at activation. A reseller price
// below the margin floor is refused. A gift line below the floor is
// refused. Stock is reserved at order time and released at
// fulfilment; a second channel cannot sell the same stock.

import { createHash } from "node:crypto";
import { walkMachine } from "./ai-manager.mjs";
import { getVariantFloor, getCompanyPrice } from "./b2b.mjs";
import { hashQuoteInput } from "./pricing.mjs";
import { computeOrderMargin } from "./analytics.mjs";
import { requireCapability, createGatedSupplierAdapter } from "./supplier-capabilities.mjs";
import { createSupplierAdapter } from "../../supplier/src/index.mjs";

export const MV_CHANNELS = ["web", "agent", "pos", "manual"];

function mvError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

function floorMinor(amountMinor, rateBps) {
  return Math.floor((amountMinor * rateBps) / 10000);
}

/** The D2C order chain (cart → quotes → checkout → priced quote → order → lines), shared by the reseller, gift and POS paths. Follows the B2B conversion exactly: one price_quotes row per line (reused for the cart and the order), and the priced quote hashed with expiresAt + the per-line quote ids, so confirmPaidOrder's verifyQuote trusts it. */
async function buildPlacedOrder(client, orgId, { storeId, lines, customerId = null, currency, country }) {
  // One cart row per variant: lines for the same variant (a gift order
  // has one per recipient) merge into a single quantity.
  const byVariant = new Map();
  for (const line of lines) {
    const existing = byVariant.get(line.variantId);
    if (existing) existing.quantity += line.quantity;
    else byVariant.set(line.variantId, { ...line });
  }
  lines = [...byVariant.values()];
  const totalMinor = lines.reduce((sum, line) => sum + line.unitPriceMinor * line.quantity, 0);
  const sessionTokenHash = createHash("sha256").update(`mv-${crypto.randomUUID()}`).digest("hex");
  const { rows: [cart] } = await client.query(
    `INSERT INTO carts (store_id, session_token_hash, currency, expires_at)
     VALUES ($1, $2, $3, now() + interval '1 day') RETURNING id`,
    [storeId, sessionTokenHash, currency],
  );
  if (customerId) {
    await client.query("UPDATE carts SET customer_id = $1 WHERE id = $2", [customerId, cart.id]);
  }
  const { rows: [store] } = await client.query("SELECT default_country FROM stores WHERE id = $1", [storeId]);
  const quoteCountry = country ?? store?.default_country ?? "US";
  const quoteIds = {};
  for (const line of lines) {
    const { rows: [quote] } = await client.query(
      `INSERT INTO price_quotes (variant_id, unit_price_minor, currency, valid_until)
       VALUES ($1, $2, $3, now() + interval '7 days') RETURNING id`,
      [line.variantId, line.unitPriceMinor, currency],
    );
    quoteIds[line.variantId] = quote.id;
    await client.query(
      `INSERT INTO cart_items (cart_id, variant_id, quantity, unit_price_minor, currency)
       VALUES ($1, $2, $3, $4, $5)`,
      [cart.id, line.variantId, line.quantity, line.unitPriceMinor, currency],
    );
  }
  const { rows: [checkout] } = await client.query(
    `INSERT INTO checkout_sessions (cart_id, currency, total_minor, expires_at)
     VALUES ($1, $2, $3, now() + interval '1 hour') RETURNING id`,
    [cart.id, currency, totalMinor],
  );
  for (const line of lines) {
    await client.query(
      `INSERT INTO checkout_lines (checkout_id, variant_id, quote_id, quantity, unit_price_minor, currency)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [checkout.id, line.variantId, quoteIds[line.variantId], line.quantity, line.unitPriceMinor, currency],
    );
  }
  const quoteExpiresAt = new Date(Date.now() + 60 * 60 * 1000);
  const quoteHash = hashQuoteInput({
    checkoutId: checkout.id,
    storeId,
    currency,
    country: quoteCountry,
    subtotalMinor: totalMinor,
    freightMinor: 0,
    taxMinor: 0,
    discountMinor: 0,
    totalMinor,
    shippingRuleId: null,
    taxRuleId: null,
    expiresAt: quoteExpiresAt.toISOString(),
    lines: lines.map((line) => ({ variant_id: line.variantId, quantity: line.quantity, unit_price_minor: line.unitPriceMinor, quote_id: quoteIds[line.variantId] })),
  });
  const { rows: [priced] } = await client.query(
    `INSERT INTO checkout_price_quotes (org_id, checkout_id, store_id, currency, country,
       subtotal_minor, freight_minor, tax_minor, discount_minor, total_minor,
       shipping_rule_id, tax_rule_id, expires_at, hash)
     VALUES ($1, $2, $3, $4, $5, $6, 0, 0, 0, $6, NULL, NULL, $7, $8)
     RETURNING id`,
    [orgId, checkout.id, storeId, currency, quoteCountry, totalMinor, quoteExpiresAt.toISOString(), quoteHash],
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
  for (const line of lines) {
    await client.query(
      `INSERT INTO merchant_order_lines (order_id, variant_id, quote_id, quantity, unit_price_minor, currency)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [order.id, line.variantId, quoteIds[line.variantId], line.quantity, line.unitPriceMinor, currency],
    );
  }
  return { orderId: order.id, orderNumber: order.order_number, totalMinor };
}

// ---------------------------------------------------------------- vendors

export async function createVendor(client, orgId, { storeId, name, email, commissionBps, payoutRef = null }) {
  if (payoutRef !== null && !payoutRef.startsWith("vault://")) {
    throw mvError("mv_payout_ref_not_vault", "a vendor payout reference must be a vault:// reference");
  }
  const { rows: [row] } = await client.query(
    `INSERT INTO mv_vendors (org_id, store_id, name, email, commission_bps, payout_ref, status)
     VALUES ($1, $2, $3, $4, $5, $6, 'pending') RETURNING *`,
    [orgId, storeId, name, email, commissionBps, payoutRef],
  );
  return row;
}

async function walkVendor(client, orgId, vendorId, to) {
  const { rows: [vendor] } = await client.query("SELECT status FROM mv_vendors WHERE id = $1 AND org_id = $2", [vendorId, orgId]);
  if (!vendor) throw mvError("mv_vendor_not_found", "no such vendor");
  if (vendor.status === to) return vendor;
  await walkMachine(client, "mv_vendors", "mv_vendors", vendorId, to);
  const { rows: [updated] } = await client.query("SELECT * FROM mv_vendors WHERE id = $1", [vendorId]);
  return updated;
}

export const approveVendor = (client, orgId, vendorId) => walkVendor(client, orgId, vendorId, "active");
export const rejectVendor = (client, orgId, vendorId) => walkVendor(client, orgId, vendorId, "rejected");
export const suspendVendor = (client, orgId, vendorId) => walkVendor(client, orgId, vendorId, "suspended");
export const reactivateVendor = (client, orgId, vendorId) => walkVendor(client, orgId, vendorId, "active");

export async function getVendor(client, orgId, vendorId) {
  const { rows: [row] } = await client.query("SELECT * FROM mv_vendors WHERE id = $1 AND org_id = $2", [vendorId, orgId]);
  return row ?? null;
}

export async function listVendors(client, orgId, { storeId = null } = {}) {
  const { rows } = await client.query(
    `SELECT * FROM mv_vendors WHERE org_id = $1 AND ($2::uuid IS NULL OR store_id = $2) ORDER BY created_at`,
    [orgId, storeId],
  );
  return rows;
}

export async function createVendorOffer(client, orgId, { vendorId, variantId, costMinor, priceMinor, currency }) {
  const { rows: [vendor] } = await client.query("SELECT * FROM mv_vendors WHERE id = $1 AND org_id = $2", [vendorId, orgId]);
  if (!vendor) throw mvError("mv_vendor_not_found", "no such vendor");
  if (vendor.status !== "active") throw mvError("mv_vendor_not_active", "only an active vendor can list a product");
  const { rows: [variant] } = await client.query(
    `SELECT v.id FROM product_variants v JOIN products p ON p.id = v.product_id
      WHERE v.id = $1 AND p.store_id = $2`,
    [variantId, vendor.store_id],
  );
  if (!variant) throw mvError("mv_offer_variant_not_in_store", "the variant does not belong to the vendor's store");
  const { rows: [row] } = await client.query(
    `INSERT INTO mv_vendor_offers (org_id, vendor_id, variant_id, cost_minor, price_minor, currency, status)
     VALUES ($1, $2, $3, $4, $5, $6, 'draft') RETURNING *`,
    [orgId, vendorId, variantId, costMinor, priceMinor, currency],
  );
  return row;
}

async function walkVendorOffer(client, orgId, offerId, to) {
  const { rows: [offer] } = await client.query("SELECT * FROM mv_vendor_offers WHERE id = $1 AND org_id = $2", [offerId, orgId]);
  if (!offer) throw mvError("mv_offer_not_found", "no such vendor offer");
  if (offer.status === to) return offer;
  await walkMachine(client, "mv_vendor_offers", "mv_vendor_offers", offerId, to);
  const { rows: [updated] } = await client.query("SELECT * FROM mv_vendor_offers WHERE id = $1", [offerId]);
  return updated;
}

/** Activating an offer makes it the listing: its price becomes the variant's storefront price. A price below the vendor's own cost is refused. */
export async function activateVendorOffer(client, orgId, offerId) {
  const { rows: [offer] } = await client.query("SELECT * FROM mv_vendor_offers WHERE id = $1 AND org_id = $2", [offerId, orgId]);
  if (!offer) throw mvError("mv_offer_not_found", "no such vendor offer");
  if (offer.status === "active") return offer;
  if (offer.price_minor < offer.cost_minor) {
    throw mvError("mv_offer_below_cost", `the offer price ${offer.price_minor} is below the vendor's cost ${offer.cost_minor}`);
  }
  const activated = await walkVendorOffer(client, orgId, offerId, "active");
  await client.query("UPDATE product_variants SET price_minor = $1 WHERE id = $2", [offer.price_minor, offer.variant_id]);
  return activated;
}

export const pauseVendorOffer = (client, orgId, offerId) => walkVendorOffer(client, orgId, offerId, "paused");
export const archiveVendorOffer = (client, orgId, offerId) => walkVendorOffer(client, orgId, offerId, "archived");

export async function getVendorOffer(client, orgId, offerId) {
  const { rows: [row] } = await client.query("SELECT * FROM mv_vendor_offers WHERE id = $1 AND org_id = $2", [offerId, orgId]);
  return row ?? null;
}

export async function listVendorOffers(client, orgId, { vendorId = null } = {}) {
  const { rows } = await client.query(
    `SELECT * FROM mv_vendor_offers WHERE org_id = $1 AND ($2::uuid IS NULL OR vendor_id = $2) ORDER BY created_at`,
    [orgId, vendorId],
  );
  return rows;
}

/** Split an order's lines per vendor: each line with an active vendor offer is attributed to that vendor (revenue + cost); lines with no active offer are the platform's own. Idempotent. */
export async function splitOrderByVendor(client, orgId, orderId) {
  const { rows: lines } = await client.query(
    `SELECT id, variant_id, quantity, unit_price_minor FROM merchant_order_lines WHERE order_id = $1`,
    [orderId],
  );
  const splits = [];
  for (const line of lines) {
    const { rows: [offer] } = await client.query(
      `SELECT o.id AS offer_id, o.vendor_id, o.cost_minor, v.commission_bps
         FROM mv_vendor_offers o JOIN mv_vendors v ON v.id = o.vendor_id
        WHERE o.org_id = $1 AND o.variant_id = $2 AND o.status = 'active' LIMIT 1`,
      [orgId, line.variant_id],
    );
    if (!offer) continue;
    const revenueMinor = line.unit_price_minor * line.quantity;
    const { rows: [row] } = await client.query(
      `INSERT INTO mv_vendor_commissions (org_id, vendor_id, order_id, order_line_id,
         revenue_minor, cost_minor, rate_bps, status)
       VALUES ($1, $2, $3, $4, $5, $6, $7, 'pending')
       ON CONFLICT (org_id, vendor_id, order_line_id) DO NOTHING RETURNING *`,
      [orgId, offer.vendor_id, orderId, line.id, revenueMinor, offer.cost_minor * line.quantity, offer.commission_bps],
    );
    if (row) splits.push(row);
  }
  return splits;
}

/** The realised margin for one vendor's lines on an order: their share of captured revenue, minus their cost, minus their pro-rata share of refunds, chargebacks and PSP fees. Unknown when the order has no captured intent or the PSP has not reported a fee — never guessed. */
async function computeVendorRealisedMargin(client, orgId, orderId, vendorId) {
  // merchant_orders has no org_id — the org comes through the store.
  const { rows: [order] } = await client.query(
    `SELECT o.id, o.total_minor, o.freight_minor, o.tax_minor
       FROM merchant_orders o JOIN stores s ON s.id = o.store_id
      WHERE o.id = $1 AND s.org_id = $2`,
    [orderId, orgId],
  );
  if (!order) throw mvError("mv_order_not_found", "no such order");
  const { rows: lines } = await client.query(
    `SELECT l.id, l.unit_price_minor * l.quantity AS revenue, c.cost_minor
       FROM merchant_order_lines l JOIN mv_vendor_commissions c ON c.order_line_id = l.id
      WHERE c.org_id = $1 AND c.order_id = $2 AND c.vendor_id = $3`,
    [orgId, orderId, vendorId],
  );
  if (lines.length === 0) return { unknown: true, reason: "no vendor lines on this order" };
  const vendorRevenue = lines.reduce((sum, line) => sum + Number(line.revenue), 0);
  const vendorCost = lines.reduce((sum, line) => sum + Number(line.cost_minor), 0);
  const { rows: [orderRevenue] } = await client.query(
    "SELECT COALESCE(SUM(unit_price_minor * quantity), 0)::int AS total FROM merchant_order_lines WHERE order_id = $1",
    [orderId],
  );
  const share = orderRevenue.total === 0 ? 0 : vendorRevenue / orderRevenue.total;
  const { rows: intents } = await client.query(
    "SELECT id, amount_minor FROM payment_intents WHERE order_id = $1 AND status IN ('captured', 'succeeded')",
    [orderId],
  );
  if (intents.length === 0) return { unknown: true, reason: "no captured intent for this order" };
  const captured = intents.reduce((sum, intent) => sum + intent.amount_minor, 0);
  const { rows: [fees] } = await client.query(
    `SELECT COALESCE(SUM(sl.fee_minor), 0)::int AS total, COUNT(sl.id)::int AS n
       FROM settlement_lines sl
       JOIN payment_events pe ON pe.provider_event_id = sl.ref AND pe.event_type = 'captured'
      WHERE pe.payment_intent_id = ANY($1)`,
    [intents.map((intent) => intent.id)],
  );
  if (fees.n === 0) return { unknown: true, reason: "no settlement line for the capture — PSP fees unknown" };
  const { rows: [refunds] } = await client.query(
    "SELECT COALESCE(SUM(amount_minor), 0)::int AS total FROM refunds WHERE order_id = $1 AND status = 'succeeded'",
    [orderId],
  );
  const { rows: [chargebacks] } = await client.query(
    "SELECT COALESCE(SUM(amount_minor + fee_minor), 0)::int AS total FROM chargebacks WHERE order_id = $1 AND status IN ('lost', 'accepted')",
    [orderId],
  );
  // The vendor's share of freight and tax is a cost to them too —
  // the captured amount includes both, so both come off, exactly as
  // the platform's own margin does.
  const realised = Math.round(captured * share) - vendorCost - Math.round((order.freight_minor + order.tax_minor) * share) - Math.round(refunds.total * share) - Math.round(chargebacks.total * share) - Math.round(fees.total * share);
  return { unknown: false, realisedMinor: realised, vendorRevenue, vendorCost };
}

/** Fill in the realised margin + commission for every pending commission row on an order. Returns the computed rows and the vendors whose margin is still unknown. */
export async function computeVendorCommissions(client, orgId, orderId) {
  const { rows: commissions } = await client.query(
    "SELECT DISTINCT vendor_id FROM mv_vendor_commissions WHERE org_id = $1 AND order_id = $2 AND status = 'pending'",
    [orgId, orderId],
  );
  const computed = [];
  const unknown = [];
  for (const { vendor_id: vendorId } of commissions) {
    const result = await computeVendorRealisedMargin(client, orgId, orderId, vendorId);
    if (result.unknown) {
      unknown.push({ vendorId, reason: result.reason });
      continue;
    }
    const { rows: [vendor] } = await client.query("SELECT commission_bps FROM mv_vendors WHERE id = $1", [vendorId]);
    const commissionMinor = Math.max(0, floorMinor(result.realisedMinor, vendor.commission_bps));
    const { rows } = await client.query(
      `UPDATE mv_vendor_commissions SET margin_minor = $1, commission_minor = $2
        WHERE org_id = $3 AND order_id = $4 AND vendor_id = $5 AND status = 'pending' RETURNING *`,
      [result.realisedMinor, commissionMinor, orgId, orderId, vendorId],
    );
    computed.push(...rows);
  }
  return { computed, unknown };
}

export async function recordVendorCommissionPaid(client, orgId, commissionId) {
  const { rows: [row] } = await client.query("SELECT * FROM mv_vendor_commissions WHERE id = $1 AND org_id = $2", [commissionId, orgId]);
  if (!row) throw mvError("mv_commission_not_found", "no such vendor commission");
  if (row.status === "paid") return row;
  if (row.commission_minor === null) throw mvError("mv_commission_unknown", "the commission is not computed yet — the realised margin is unknown");
  await walkMachine(client, "mv_vendor_commissions", "mv_vendor_commissions", commissionId, "paid");
  const { rows: [updated] } = await client.query("SELECT * FROM mv_vendor_commissions WHERE id = $1", [commissionId]);
  return updated;
}

/** Reconcile a vendor commission against a settlement batch: the batch must contain a capture line for this order's payment (the same join the margin uses). Sets the batch on the row; the status stays pending until paid. */
export async function reconcileVendorCommission(client, orgId, { commissionId, settlementBatchId }) {
  const { rows: [commission] } = await client.query("SELECT * FROM mv_vendor_commissions WHERE id = $1 AND org_id = $2", [commissionId, orgId]);
  if (!commission) throw mvError("mv_commission_not_found", "no such vendor commission");
  const { rows: [batch] } = await client.query("SELECT * FROM settlement_batches WHERE id = $1 AND org_id = $2", [settlementBatchId, orgId]);
  if (!batch) throw mvError("mv_settlement_batch_not_found", "no such settlement batch");
  const { rows: [match] } = await client.query(
    `SELECT sl.id FROM settlement_lines sl
       JOIN payment_events pe ON pe.provider_event_id = sl.ref AND pe.event_type = 'captured'
       JOIN payment_intents pi ON pi.id = pe.payment_intent_id
      WHERE sl.batch_id = $1 AND pi.order_id = $2 AND sl.ref_type = 'capture' LIMIT 1`,
    [settlementBatchId, commission.order_id],
  );
  if (!match) throw mvError("mv_commission_not_settled", "this settlement batch has no capture line for the order");
  const { rows: [updated] } = await client.query(
    "UPDATE mv_vendor_commissions SET settlement_batch_id = $1 WHERE id = $2 RETURNING *",
    [settlementBatchId, commissionId],
  );
  return updated;
}

export async function listVendorCommissions(client, orgId, { vendorId = null, orderId = null } = {}) {
  const { rows } = await client.query(
    `SELECT * FROM mv_vendor_commissions WHERE org_id = $1
      AND ($2::uuid IS NULL OR vendor_id = $2) AND ($3::uuid IS NULL OR order_id = $3) ORDER BY created_at`,
    [orgId, vendorId, orderId],
  );
  return rows;
}

// ---------------------------------------------------------------- resellers

export async function createReseller(client, orgId, { storeId, name, email }) {
  const { rows: [customer] } = await client.query(
    `INSERT INTO customers (org_id, email, name, status) VALUES ($1, $2, $3, 'active')
     ON CONFLICT (org_id, email) DO UPDATE SET name = EXCLUDED.name RETURNING id`,
    [orgId, email, name],
  );
  const { rows: [row] } = await client.query(
    `INSERT INTO mv_resellers (org_id, store_id, name, email, customer_id, status)
     VALUES ($1, $2, $3, $4, $5, 'pending') RETURNING *`,
    [orgId, storeId, name, email, customer.id],
  );
  return row;
}

async function walkReseller(client, orgId, resellerId, to) {
  const { rows: [reseller] } = await client.query("SELECT status FROM mv_resellers WHERE id = $1 AND org_id = $2", [resellerId, orgId]);
  if (!reseller) throw mvError("mv_reseller_not_found", "no such reseller");
  if (reseller.status === to) return reseller;
  await walkMachine(client, "mv_resellers", "mv_resellers", resellerId, to);
  const { rows: [updated] } = await client.query("SELECT * FROM mv_resellers WHERE id = $1", [resellerId]);
  return updated;
}

export const approveReseller = (client, orgId, resellerId) => walkReseller(client, orgId, resellerId, "active");
export const rejectReseller = (client, orgId, resellerId) => walkReseller(client, orgId, resellerId, "rejected");
export const suspendReseller = (client, orgId, resellerId) => walkReseller(client, orgId, resellerId, "suspended");
export const reactivateReseller = (client, orgId, resellerId) => walkReseller(client, orgId, resellerId, "active");

export async function getReseller(client, orgId, resellerId) {
  const { rows: [row] } = await client.query("SELECT * FROM mv_resellers WHERE id = $1 AND org_id = $2", [resellerId, orgId]);
  return row ?? null;
}

export async function listResellers(client, orgId, { storeId = null } = {}) {
  const { rows } = await client.query(
    `SELECT * FROM mv_resellers WHERE org_id = $1 AND ($2::uuid IS NULL OR store_id = $2) ORDER BY created_at`,
    [orgId, storeId],
  );
  return rows;
}

export async function setResellerPrice(client, orgId, { resellerId, variantId, priceMinor, moq = 1 }) {
  const { rows: [reseller] } = await client.query("SELECT * FROM mv_resellers WHERE id = $1 AND org_id = $2", [resellerId, orgId]);
  if (!reseller) throw mvError("mv_reseller_not_found", "no such reseller");
  if (reseller.status !== "active") throw mvError("mv_reseller_not_active", "only an active reseller can have a price list");
  const floor = await getVariantFloor(client, orgId, variantId);
  if (floor.floorPriceMinor !== null && priceMinor < floor.floorPriceMinor) {
    throw mvError("mv_reseller_price_below_floor", `the reseller price ${priceMinor} is below the margin floor ${floor.floorPriceMinor}`);
  }
  const { rows: [row] } = await client.query(
    `INSERT INTO mv_reseller_price_lists (org_id, reseller_id, variant_id, price_minor, moq)
     VALUES ($1, $2, $3, $4, $5)
     ON CONFLICT (org_id, reseller_id, variant_id) DO UPDATE SET price_minor = EXCLUDED.price_minor, moq = EXCLUDED.moq, updated_at = now()
     RETURNING *`,
    [orgId, resellerId, variantId, priceMinor, moq],
  );
  return row;
}

export async function listResellerPrices(client, orgId, resellerId) {
  const { rows } = await client.query(
    "SELECT * FROM mv_reseller_price_lists WHERE org_id = $1 AND reseller_id = $2 ORDER BY created_at",
    [orgId, resellerId],
  );
  return rows;
}

/** A reseller order: reseller prices, MOQ per line, the floor re-checked, stock reserved, one order book. */
export async function createResellerOrder(client, orgId, { resellerId, storeId, lines }) {
  const { rows: [reseller] } = await client.query("SELECT * FROM mv_resellers WHERE id = $1 AND org_id = $2", [resellerId, orgId]);
  if (!reseller) throw mvError("mv_reseller_not_found", "no such reseller");
  if (reseller.status !== "active") throw mvError("mv_reseller_not_active", "only an active reseller can order");
  const { rows: [store] } = await client.query("SELECT default_currency, default_country FROM stores WHERE id = $1", [storeId]);
  if (!store) throw mvError("mv_store_not_found", "no such store");
  const priced = [];
  for (const line of lines) {
    const { rows: [list] } = await client.query(
      "SELECT price_minor, moq FROM mv_reseller_price_lists WHERE org_id = $1 AND reseller_id = $2 AND variant_id = $3",
      [orgId, resellerId, line.variantId],
    );
    if (!list) throw mvError("mv_reseller_price_missing", `no reseller price for variant ${line.variantId}`);
    if (line.quantity < list.moq) throw mvError("mv_reseller_below_moq", `quantity ${line.quantity} is below the reseller MOQ ${list.moq}`);
    const floor = await getVariantFloor(client, orgId, line.variantId);
    if (floor.floorPriceMinor !== null && list.price_minor < floor.floorPriceMinor) {
      throw mvError("mv_reseller_price_below_floor", `the reseller price ${list.price_minor} is below the margin floor ${floor.floorPriceMinor}`);
    }
    priced.push({ variantId: line.variantId, quantity: line.quantity, unitPriceMinor: list.price_minor });
  }
  await checkAndReserveStock(client, orgId, priced);
  const built = await buildPlacedOrder(client, orgId, {
    storeId,
    lines: priced,
    customerId: reseller.customer_id,
    currency: store.default_currency,
    country: store.default_country,
  });
  await client.query(
    "INSERT INTO mv_reseller_orders (org_id, reseller_id, order_id) VALUES ($1, $2, $3)",
    [orgId, resellerId, built.orderId],
  );
  await recordOrderChannel(client, orgId, { orderId: built.orderId, channel: "web", source: `reseller:${reseller.email}` });
  return { ...built, resellerId };
}

export async function listResellerOrders(client, orgId, resellerId) {
  const { rows } = await client.query(
    `SELECT ro.*, o.order_number, o.status AS order_status, o.total_minor
       FROM mv_reseller_orders ro JOIN merchant_orders o ON o.id = ro.order_id
      WHERE ro.org_id = $1 AND ro.reseller_id = $2 ORDER BY ro.created_at`,
    [orgId, resellerId],
  );
  return rows;
}

// ---------------------------------------------------------------- affiliates

export async function createAffiliate(client, orgId, { storeId, name, email, code, commissionBps }) {
  const { rows: [row] } = await client.query(
    `INSERT INTO mv_affiliates (org_id, store_id, name, email, code, commission_bps, status)
     VALUES ($1, $2, $3, $4, $5, $6, 'pending') RETURNING *`,
    [orgId, storeId, name, email, code, commissionBps],
  );
  return row;
}

async function walkAffiliate(client, orgId, affiliateId, to) {
  const { rows: [affiliate] } = await client.query("SELECT status FROM mv_affiliates WHERE id = $1 AND org_id = $2", [affiliateId, orgId]);
  if (!affiliate) throw mvError("mv_affiliate_not_found", "no such affiliate");
  if (affiliate.status === to) return affiliate;
  await walkMachine(client, "mv_affiliates", "mv_affiliates", affiliateId, to);
  const { rows: [updated] } = await client.query("SELECT * FROM mv_affiliates WHERE id = $1", [affiliateId]);
  return updated;
}

export const approveAffiliate = (client, orgId, affiliateId) => walkAffiliate(client, orgId, affiliateId, "active");
export const rejectAffiliate = (client, orgId, affiliateId) => walkAffiliate(client, orgId, affiliateId, "rejected");
export const suspendAffiliate = (client, orgId, affiliateId) => walkAffiliate(client, orgId, affiliateId, "suspended");
export const reactivateAffiliate = (client, orgId, affiliateId) => walkAffiliate(client, orgId, affiliateId, "active");

export async function getAffiliate(client, orgId, affiliateId) {
  const { rows: [row] } = await client.query("SELECT * FROM mv_affiliates WHERE id = $1 AND org_id = $2", [affiliateId, orgId]);
  return row ?? null;
}

export async function listAffiliates(client, orgId, { storeId = null } = {}) {
  const { rows } = await client.query(
    `SELECT * FROM mv_affiliates WHERE org_id = $1 AND ($2::uuid IS NULL OR store_id = $2) ORDER BY created_at`,
    [orgId, storeId],
  );
  return rows;
}

/** First-touch: the first click for a session wins; later clicks for the same session are ignored. */
export async function recordAffiliateClick(client, orgId, { code, sessionTokenHash }) {
  const { rows: [affiliate] } = await client.query(
    "SELECT * FROM mv_affiliates WHERE org_id = $1 AND code = $2 AND status = 'active'",
    [orgId, code],
  );
  if (!affiliate) return { recorded: false, reason: "no active affiliate for this code" };
  const { rows } = await client.query(
    `INSERT INTO mv_affiliate_clicks (org_id, affiliate_id, session_token_hash)
     VALUES ($1, $2, $3) ON CONFLICT (org_id, session_token_hash) DO NOTHING RETURNING *`,
    [orgId, affiliate.id, sessionTokenHash],
  );
  return { recorded: rows.length === 1, affiliateId: affiliate.id };
}

/** Attribute an order to the affiliate of its session's first click, at order time. Idempotent. */
export async function attributeOrderToAffiliate(client, orgId, { orderId, sessionTokenHash }) {
  const { rows: [click] } = await client.query(
    "SELECT affiliate_id FROM mv_affiliate_clicks WHERE org_id = $1 AND session_token_hash = $2",
    [orgId, sessionTokenHash],
  );
  if (!click) return null;
  const { rows: [affiliate] } = await client.query("SELECT commission_bps FROM mv_affiliates WHERE id = $1", [click.affiliate_id]);
  const { rows: [row] } = await client.query(
    `INSERT INTO mv_affiliate_orders (org_id, affiliate_id, order_id, rate_bps, status)
     VALUES ($1, $2, $3, $4, 'pending')
     ON CONFLICT (org_id, order_id) DO NOTHING RETURNING *`,
    [orgId, click.affiliate_id, orderId, affiliate.commission_bps],
  );
  return row ?? null;
}

/** The affiliate's commission is the realised margin on the whole order (computeOrderMargin) times their rate. Unknown until the margin is complete. */
export async function computeAffiliateCommission(client, orgId, orderId) {
  const { rows: [row] } = await client.query(
    "SELECT * FROM mv_affiliate_orders WHERE org_id = $1 AND order_id = $2 AND status = 'pending'",
    [orgId, orderId],
  );
  if (!row) return null;
  if (row.commission_minor !== null) return row;
  const margin = await computeOrderMargin(client, orgId, orderId);
  if (margin.marginStatus !== "complete") return { ...row, unknown: true, reason: margin.missing?.join("; ") ?? "margin incomplete" };
  const commissionMinor = Math.max(0, floorMinor(margin.realizedMarginMinor, row.rate_bps));
  const { rows: [updated] } = await client.query(
    "UPDATE mv_affiliate_orders SET commission_minor = $1 WHERE id = $2 RETURNING *",
    [commissionMinor, row.id],
  );
  return updated;
}

export async function recordAffiliateCommissionPaid(client, orgId, affiliateOrderId) {
  const { rows: [row] } = await client.query("SELECT * FROM mv_affiliate_orders WHERE id = $1 AND org_id = $2", [affiliateOrderId, orgId]);
  if (!row) throw mvError("mv_affiliate_order_not_found", "no such affiliate order");
  if (row.status === "paid") return row;
  if (row.commission_minor === null) throw mvError("mv_affiliate_commission_unknown", "the commission is not computed yet — the realised margin is unknown");
  await walkMachine(client, "mv_affiliate_orders", "mv_affiliate_orders", affiliateOrderId, "paid");
  const { rows: [updated] } = await client.query("SELECT * FROM mv_affiliate_orders WHERE id = $1", [affiliateOrderId]);
  return updated;
}

// ---------------------------------------------------------------- wholesale dropshipping

/** Fulfil an approved B2B purchase order direct from the supplier: verified create_order capability + the gated adapter, tracking flows back to the company. */
export async function fulfillB2bOrderFromSupplier(client, orgId, { poId, supplierId }) {
  const { rows: [po] } = await client.query(
    `SELECT id, po_number, order_id, status, lines FROM b2b_purchase_orders WHERE id = $1 AND org_id = $2`,
    [poId, orgId],
  );
  if (!po) throw mvError("mv_po_not_found", "no such purchase order");
  if (po.status !== "approved" && po.status !== "fulfilled") throw mvError("mv_po_not_approved", "only an approved purchase order can be fulfilled from a supplier");
  if (!po.order_id) throw mvError("mv_po_not_converted", "the purchase order has not been converted to a merchant order yet");
  await requireCapability(client, orgId, { supplierId, capability: "create_order" });
  const { rows: [supplier] } = await client.query("SELECT id, adapter FROM suppliers WHERE id = $1 AND org_id = $2", [supplierId, orgId]);
  if (!supplier) throw mvError("mv_supplier_not_found", "no such supplier");
  const adapter = createGatedSupplierAdapter(client, orgId, { supplierId, adapter: await createSupplierAdapter(supplier.adapter) });
  const lines = po.lines ?? [];
  const supplierLines = [];
  let costMinor = 0;
  for (const line of lines) {
    const { rows: [offer] } = await client.query(
      `SELECT sp.supplier_sku, so.cost_minor FROM supplier_offers so
        JOIN supplier_products sp ON sp.id = so.supplier_product_id
       WHERE so.variant_id = $1 AND sp.supplier_id = $2 AND so.is_primary = true LIMIT 1`,
      [line.variantId, supplierId],
    );
    if (!offer) throw mvError("mv_supplier_offer_missing", `the supplier has no primary offer for variant ${line.variantId}`);
    supplierLines.push({ providerVariantId: offer.supplier_sku, quantity: line.quantity });
    costMinor += offer.cost_minor * line.quantity;
  }
  const { rows: [company] } = await client.query(
    `SELECT billing_address FROM b2b_companies c JOIN b2b_purchase_orders p ON p.company_id = c.id WHERE p.id = $1`,
    [poId],
  );
  const destinationCountry = company?.billing_address?.country ?? "US";
  const result = await adapter.createOrder({
    idempotencyKey: `mv-po-${po.po_number}`,
    lines: supplierLines,
    destinationCountry,
    currency: "USD",
  });
  if (result.effect !== "created") throw mvError("mv_supplier_order_unknown", `the supplier order came back ${result.effect} — not created`);
  const { rows: [purchase] } = await client.query(
    `INSERT INTO supplier_purchases (order_id, supplier_id, supplier_order_ref, status, cost_minor, currency)
     VALUES ($1, $2, $3, 'draft', $4, 'USD') RETURNING id`,
    [po.order_id, supplierId, result.providerOrderId, costMinor],
  );
  await walkMachine(client, "supplier_purchases", "supplier_purchases", purchase.id, "placed");
  const { rows: [fulfilment] } = await client.query(
    `INSERT INTO fulfillments (order_id, supplier_purchase_id, status, tracking_number)
     VALUES ($1, $2, 'pending', $3) RETURNING id`,
    [po.order_id, purchase.id, result.providerOrderId],
  );
  const { rows: [row] } = await client.query(
    `INSERT INTO mv_po_fulfilments (org_id, po_id, supplier_purchase_id, tracking_ref, status)
     VALUES ($1, $2, $3, $4, 'pending') RETURNING *`,
    [orgId, poId, purchase.id, result.providerOrderId],
  );
  return { fulfilment: row, supplierPurchaseId: purchase.id, fulfilmentId: fulfilment.id, trackingRef: result.providerOrderId };
}

// ---------------------------------------------------------------- corporate gifting

export async function createGiftOrder(client, orgId, { storeId, companyId, message = null, recipients }) {
  const { rows: [company] } = await client.query("SELECT status FROM b2b_companies WHERE id = $1 AND org_id = $2", [companyId, orgId]);
  if (!company) throw mvError("mv_company_not_found", "no such company");
  if (company.status !== "active") throw mvError("b2b_company_not_active", `the company is ${company.status}, not active`);
  if (!Array.isArray(recipients) || recipients.length === 0) {
    throw mvError("mv_gift_no_recipients", "a gift order needs at least one recipient");
  }
  const { rows: [row] } = await client.query(
    `INSERT INTO mv_gift_orders (org_id, store_id, company_id, message, status)
     VALUES ($1, $2, $3, $4, 'draft') RETURNING *`,
    [orgId, storeId, companyId, message],
  );
  for (const recipient of recipients) {
    for (const line of recipient.lines) {
      const priced = await getCompanyPrice(client, orgId, storeId, companyId, line.variantId);
      const floor = await getVariantFloor(client, orgId, line.variantId);
      if (floor.floorPriceMinor !== null && priced.priceMinor < floor.floorPriceMinor) {
        throw mvError("mv_gift_price_below_floor", `the gift price ${priced.priceMinor} is below the margin floor ${floor.floorPriceMinor}`);
      }
      await client.query(
        `INSERT INTO mv_gift_recipients (org_id, gift_order_id, name, email, address, variant_id, quantity)
         VALUES ($1, $2, $3, $4, $5, $6, $7)`,
        [orgId, row.id, recipient.name, recipient.email, JSON.stringify(recipient.address ?? {}), line.variantId, line.quantity],
      );
    }
  }
  return row;
}

export async function submitGiftOrder(client, orgId, giftOrderId) {
  const { rows: [gift] } = await client.query("SELECT status FROM mv_gift_orders WHERE id = $1 AND org_id = $2", [giftOrderId, orgId]);
  if (!gift) throw mvError("mv_gift_order_not_found", "no such gift order");
  if (gift.status === "submitted") return gift;
  await walkMachine(client, "mv_gift_orders", "mv_gift_orders", giftOrderId, "submitted");
  const { rows: [updated] } = await client.query("SELECT * FROM mv_gift_orders WHERE id = $1", [giftOrderId]);
  return updated;
}

/** Fulfil a submitted gift order: one bulk order for the company, one fulfilment per recipient, one invoice for the company. */
export async function fulfillGiftOrder(client, orgId, giftOrderId) {
  const { rows: [gift] } = await client.query("SELECT * FROM mv_gift_orders WHERE id = $1 AND org_id = $2", [giftOrderId, orgId]);
  if (!gift) throw mvError("mv_gift_order_not_found", "no such gift order");
  if (gift.status !== "submitted") throw mvError("mv_gift_order_not_submitted", "only a submitted gift order can be fulfilled");
  const { rows: recipients } = await client.query(
    "SELECT * FROM mv_gift_recipients WHERE org_id = $1 AND gift_order_id = $2 ORDER BY created_at",
    [orgId, giftOrderId],
  );
  const { rows: [store] } = await client.query("SELECT default_currency, default_country FROM stores WHERE id = $1", [gift.store_id]);
  const priced = [];
  for (const recipient of recipients) {
    const price = await getCompanyPrice(client, orgId, gift.store_id, gift.company_id, recipient.variant_id);
    priced.push({ variantId: recipient.variant_id, quantity: recipient.quantity, unitPriceMinor: price.priceMinor });
  }
  await checkAndReserveStock(client, orgId, priced);
  const built = await buildPlacedOrder(client, orgId, {
    storeId: gift.store_id,
    lines: priced,
    customerId: null,
    currency: store.default_currency,
    country: store.default_country,
  });
  // One fulfilment per recipient, grouped by supplier: one supplier purchase per (order, supplier).
  const purchasesBySupplier = new Map();
  for (const recipient of recipients) {
    const { rows: [offer] } = await client.query(
      `SELECT sp.supplier_id, so.cost_minor FROM supplier_offers so
        JOIN supplier_products sp ON sp.id = so.supplier_product_id
       WHERE so.variant_id = $1 AND so.is_primary = true LIMIT 1`,
      [recipient.variant_id],
    );
    if (!offer) throw mvError("mv_gift_no_supplier_offer", `no primary offer for variant ${recipient.variant_id}`);
    let purchase = purchasesBySupplier.get(offer.supplier_id);
    if (!purchase) {
      const { rows: [created] } = await client.query(
        `INSERT INTO supplier_purchases (order_id, supplier_id, status, cost_minor, currency)
         VALUES ($1, $2, 'draft', 0, $3) RETURNING id`,
        [built.orderId, offer.supplier_id, store.default_currency],
      );
      await walkMachine(client, "supplier_purchases", "supplier_purchases", created.id, "placed");
      purchase = created;
      purchasesBySupplier.set(offer.supplier_id, purchase);
    }
    await client.query("UPDATE supplier_purchases SET cost_minor = cost_minor + $1 WHERE id = $2", [offer.cost_minor * recipient.quantity, purchase.id]);
    const { rows: [fulfilment] } = await client.query(
      `INSERT INTO fulfillments (order_id, supplier_purchase_id, status)
       VALUES ($1, $2, 'pending') RETURNING id`,
      [built.orderId, purchase.id],
    );
    await client.query(
      "UPDATE mv_gift_recipients SET fulfilment_id = $1 WHERE id = $2",
      [fulfilment.id, recipient.id],
    );
  }
  // One invoice for the company, from the bulk order (one invoice per order, from the order row).
  const { rows: [order] } = await client.query(
    "SELECT total_minor, freight_minor, tax_minor, discount_minor, currency, price_quote_id FROM merchant_orders WHERE id = $1",
    [built.orderId],
  );
  const { rows: [quote] } = await client.query(
    `SELECT q.country AS tax_country, tr.name AS tax_name, tr.rate_bps AS tax_rate_bps
       FROM checkout_price_quotes q LEFT JOIN tax_rules tr ON tr.id = q.tax_rule_id WHERE q.id = $1`,
    [order.price_quote_id],
  );
  const subtotal = order.total_minor - order.freight_minor - order.tax_minor + order.discount_minor;
  const { rows: [invoice] } = await client.query(
    `INSERT INTO invoices (org_id, store_id, order_id, invoice_number, status, subtotal_minor, freight_minor, tax_minor, discount_minor, total_minor, currency, tax_rule_name, tax_rate_bps, tax_country, issued_at)
     VALUES ($1, $2, $3, 'INV-' || LPAD(nextval('invoice_number_seq')::text, 6, '0'), 'issued', $4, $5, $6, $7, $8, $9, $10, $11, $12, now())
     RETURNING id`,
    [orgId, gift.store_id, built.orderId, subtotal, order.freight_minor, order.tax_minor, order.discount_minor, order.total_minor, order.currency, quote?.tax_name ?? null, quote?.tax_rate_bps ?? null, quote?.tax_country ?? null],
  );
  await client.query(
    "UPDATE mv_gift_orders SET order_id = $1, invoice_id = $2 WHERE id = $3",
    [built.orderId, invoice.id, giftOrderId],
  );
  await walkMachine(client, "mv_gift_orders", "mv_gift_orders", giftOrderId, "fulfilled");
  const { rows: [updated] } = await client.query("SELECT * FROM mv_gift_orders WHERE id = $1", [giftOrderId]);
  return { ...updated, orderId: built.orderId, orderNumber: built.orderNumber, invoiceId: invoice.id };
}

export async function getGiftOrder(client, orgId, giftOrderId) {
  const { rows: [row] } = await client.query("SELECT * FROM mv_gift_orders WHERE id = $1 AND org_id = $2", [giftOrderId, orgId]);
  return row ?? null;
}

export async function listGiftRecipients(client, orgId, giftOrderId) {
  const { rows } = await client.query(
    "SELECT * FROM mv_gift_recipients WHERE org_id = $1 AND gift_order_id = $2 ORDER BY created_at",
    [orgId, giftOrderId],
  );
  return rows;
}

// ---------------------------------------------------------------- omnichannel

/** The channel of an order is set once and never changes — the first record wins. */
export async function recordOrderChannel(client, orgId, { orderId, channel, source = null }) {
  if (!MV_CHANNELS.includes(channel)) throw mvError("mv_channel_unknown", `unknown channel ${channel}`);
  const { rows: [row] } = await client.query(
    `INSERT INTO mv_order_channels (org_id, order_id, channel, source)
     VALUES ($1, $2, $3, $4) ON CONFLICT (org_id, order_id) DO NOTHING RETURNING *`,
    [orgId, orderId, channel, source],
  );
  return row ?? null;
}

export async function getOrderChannel(client, orgId, orderId) {
  const { rows: [row] } = await client.query("SELECT * FROM mv_order_channels WHERE org_id = $1 AND order_id = $2", [orgId, orderId]);
  return row ?? null;
}

export async function listOrdersByChannel(client, orgId, { channel, limit = 50 } = {}) {
  const { rows } = await client.query(
    `SELECT c.*, o.order_number, o.status AS order_status, o.total_minor
       FROM mv_order_channels c JOIN merchant_orders o ON o.id = c.order_id
      WHERE c.org_id = $1 AND ($2::text IS NULL OR c.channel = $2)
      ORDER BY c.created_at DESC LIMIT $3`,
    [orgId, channel ?? null, limit],
  );
  return rows;
}

/** Reserve stock for a set of lines against the shared inventory: available minus reserved, per variant, across all locations. The reservation sits on the location with the most available stock. */
export async function checkAndReserveStock(client, orgId, lines) {
  for (const line of lines) {
    const { rows: [stock] } = await client.query(
      `SELECT id, available_quantity, reserved_quantity FROM inventory_records
        WHERE org_id = $1 AND variant_id = $2 ORDER BY available_quantity DESC LIMIT 1`,
      [orgId, line.variantId],
    );
    if (!stock) throw mvError("mv_stock_unknown", `no inventory record for variant ${line.variantId}`);
    const available = stock.available_quantity - stock.reserved_quantity;
    if (available < line.quantity) {
      throw mvError("mv_stock_unavailable", `variant ${line.variantId} has ${available} available, ${line.quantity} requested`);
    }
    await client.query("UPDATE inventory_records SET reserved_quantity = reserved_quantity + $1 WHERE id = $2", [line.quantity, stock.id]);
  }
}

/** Release the reservations an order holds, largest reserved first. */
export async function releaseStockReservation(client, orgId, orderId) {
  const { rows: lines } = await client.query(
    "SELECT variant_id, quantity FROM merchant_order_lines WHERE order_id = $1",
    [orderId],
  );
  for (const line of lines) {
    let remaining = line.quantity;
    const { rows } = await client.query(
      `SELECT id, reserved_quantity FROM inventory_records
        WHERE org_id = $1 AND variant_id = $2 AND reserved_quantity > 0 ORDER BY reserved_quantity DESC`,
      [orgId, line.variant_id],
    );
    for (const row of rows) {
      if (remaining <= 0) break;
      const release = Math.min(remaining, row.reserved_quantity);
      await client.query("UPDATE inventory_records SET reserved_quantity = reserved_quantity - $1 WHERE id = $2", [release, row.id]);
      remaining -= release;
    }
  }
}

/** A manual / POS order, entered by the owner: priced from the variant, stock reserved, channel 'pos'. The owner collects payment outside the PSP (cash / card terminal) and attests it at fulfilment. */
export async function createPosOrder(client, orgId, { storeId, lines, customerId = null, source = "owner" }) {
  const { rows: [store] } = await client.query("SELECT default_currency, default_country FROM stores WHERE id = $1", [storeId]);
  if (!store) throw mvError("mv_store_not_found", "no such store");
  const priced = [];
  for (const line of lines) {
    const { rows: [variant] } = await client.query(
      `SELECT v.price_minor, v.currency FROM product_variants v JOIN products p ON p.id = v.product_id
        WHERE v.id = $1 AND p.store_id = $2`,
      [line.variantId, storeId],
    );
    if (!variant) throw mvError("mv_pos_variant_not_in_store", "the variant does not belong to the store");
    priced.push({ variantId: line.variantId, quantity: line.quantity, unitPriceMinor: variant.price_minor });
  }
  await checkAndReserveStock(client, orgId, priced);
  const built = await buildPlacedOrder(client, orgId, {
    storeId,
    lines: priced,
    customerId,
    currency: store.default_currency,
    country: store.default_country,
  });
  await recordOrderChannel(client, orgId, { orderId: built.orderId, channel: "pos", source });
  return built;
}

/** Fulfil a POS order: the owner attests the payment (note recorded by the caller in the audit), the order walks placed → paid → processing → fulfilled, and the reservation is released. */
export async function fulfillPosOrder(client, orgId, orderId) {
  const { rows: [order] } = await client.query("SELECT status FROM merchant_orders WHERE id = $1", [orderId]);
  if (!order) throw mvError("mv_order_not_found", "no such order");
  if (order.status === "fulfilled") return order;
  if (order.status !== "placed") throw mvError("mv_pos_order_not_placed", `a POS order can only be fulfilled from placed, not ${order.status}`);
  await walkMachine(client, "merchant_orders", "merchant_orders", orderId, "paid");
  await walkMachine(client, "merchant_orders", "merchant_orders", orderId, "processing");
  await walkMachine(client, "merchant_orders", "merchant_orders", orderId, "fulfilled");
  await releaseStockReservation(client, orgId, orderId);
  const { rows: [updated] } = await client.query("SELECT * FROM merchant_orders WHERE id = $1", [orderId]);
  return updated;
}
