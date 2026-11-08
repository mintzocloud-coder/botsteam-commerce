// @botsteam-commerce/commerce-core — authoritative server-side pricing (P3-02).
//
// The price a customer pays is computed HERE, from server data only.
// There is no input anywhere in this path for a client-supplied price,
// freight, tax or total:
//
//   - Line prices come from the checkout's own lines, cross-checked
//     against their immutable variant quotes (price_quotes). A line
//     whose unit price differs from its quote, or whose quote expired,
//     refuses pricing — the guest restarts checkout and gets fresh prices.
//   - Freight comes from the store's shipping rule for the destination
//     country. No rule for that country = the market is not shippable
//     (fail-closed, F22); pricing refuses and no order is ever placed.
//   - Tax comes from the store's tax rule for that country. No rule =
//     0 tax for that market, recorded as tax_rule_id NULL on the quote
//     so the absence is auditable — never a silent global 0% (P3-09
//     adds legally-reviewed defaults per market).
//   - Discount is 0 in P3-02 (promotions arrive with P4).
//   - Discount (P4): the promotions engine evaluates the cart's
//     lines against the store's active promotions (automatic ones
//     always, a coupon only when its code is on the cart). The
//     discount is capped by the margin floor, and a coupon that
//     was valid when the customer typed it but is no longer valid
//     refuses pricing outright — silently charging full price
//     would be worse than asking the customer to remove the code.
//     The applied promotions ride back on the quote so placeOrder
//     can record the usage rows in the same transaction.
//
// Rounding: integer minor units throughout; rate math rounds half-up
// (Math.round on non-negative amounts).
//
// The quote is tamper-evident: hash = SHA-256 of the canonical inputs.
// verifyQuote recomputes it from the stored row + the checkout's
// CURRENT lines, so a changed line or a tampered stored total fails
// verification. The hash covers the amounts, the rule ids, the expiry
// and every line — never the row id or the creation timestamp.

import { createHash } from "node:crypto";
import { checkoutPriceQuoteSchema, priceCheckoutInputSchema } from "./validation.mjs";
import { evaluatePromotions } from "./promotions.mjs";
import { digitalFreightExempt } from "./digital.mjs";

// A quote lives as long as the variant quotes it was priced from (15 min,
// same window the storefront uses for price quotes).
export const QUOTE_TTL_MS = 15 * 60 * 1000;

function pricingError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

// Half-up rounding on non-negative minor-unit amounts.
export function applyRateBps(amountMinor, rateBps) {
  return Math.round((amountMinor * rateBps) / 10000);
}

// The tax embedded in an inclusive price: subtotal - net.
// subtotal 11800 at 1800 bps -> 11800 - round(11800 * 10000 / 11800) = 1800.
export function embeddedTaxMinor(subtotalMinor, rateBps) {
  return subtotalMinor - Math.round((subtotalMinor * 10000) / (10000 + rateBps));
}

function canonicalQuoteInput({ checkoutId, storeId, currency, country, subtotalMinor, freightMinor, taxMinor, discountMinor, totalMinor, shippingRuleId, taxRuleId, expiresAt, lines }) {
  return JSON.stringify({
    checkout_id: checkoutId,
    store_id: storeId,
    currency,
    country,
    subtotal_minor: subtotalMinor,
    freight_minor: freightMinor,
    tax_minor: taxMinor,
    discount_minor: discountMinor,
    total_minor: totalMinor,
    shipping_rule_id: shippingRuleId,
    tax_rule_id: taxRuleId,
    expires_at: expiresAt,
    lines: [...lines]
      .sort((a, b) => (a.variant_id < b.variant_id ? -1 : a.variant_id > b.variant_id ? 1 : 0))
      .map((l) => ({
        variant_id: l.variant_id,
        quantity: l.quantity,
        unit_price_minor: l.unit_price_minor,
        quote_id: l.quote_id,
      })),
  });
}

export function hashQuoteInput(input) {
  return createHash("sha256").update(canonicalQuoteInput(input), "utf8").digest("hex");
}

function parseQuoteRow(row) {
  return checkoutPriceQuoteSchema.parse({
    id: row.id,
    orgId: row.org_id,
    checkoutId: row.checkout_id,
    storeId: row.store_id,
    currency: row.currency,
    country: row.country,
    subtotalMinor: row.subtotal_minor,
    freightMinor: row.freight_minor,
    taxMinor: row.tax_minor,
    discountMinor: row.discount_minor,
    totalMinor: row.total_minor,
    shippingRuleId: row.shipping_rule_id,
    taxRuleId: row.tax_rule_id,
    expiresAt: row.expires_at instanceof Date ? row.expires_at.toISOString() : row.expires_at,
    hash: row.hash,
    createdAt: row.created_at instanceof Date ? row.created_at.toISOString() : row.created_at,
  });
}

async function loadCheckoutLines(client, checkoutId) {
  const { rows } = await client.query(
    `SELECT cl.variant_id, v.product_id, cl.quantity, cl.unit_price_minor, cl.quote_id, cl.currency AS line_currency,
            pq.unit_price_minor AS quote_unit_price_minor, pq.valid_until AS quote_valid_until,
            p.product_kind AS product_kind
     FROM checkout_lines cl
     JOIN product_variants v ON v.id = cl.variant_id
     JOIN products p ON p.id = v.product_id
     JOIN price_quotes pq ON pq.id = cl.quote_id
     WHERE cl.checkout_id = $1 ORDER BY cl.created_at ASC`,
    [checkoutId],
  );
  return rows;
}

// Price a checkout for a destination country. Returns the stored quote.
// Every amount is derived from the DB; the caller supplies only the
// checkout id and the destination country.
export async function priceCheckout(client, input) {
  const { checkoutId, country } = priceCheckoutInputSchema.parse(input);
  const { rows: [session] } = await client.query(
    `SELECT cs.id, cs.currency, cs.expires_at, c.store_id, c.coupon_code, c.customer_id, s.org_id
     FROM checkout_sessions cs
     JOIN carts c ON c.id = cs.cart_id
     JOIN stores s ON s.id = c.store_id
     WHERE cs.id = $1`,
    [checkoutId],
  );
  if (!session) throw pricingError("checkout_not_found", "no such checkout in this org");
  if (session.expires_at <= new Date()) {
    throw pricingError("checkout_expired", "This checkout has expired — please start checkout again from your cart.");
  }
  const lines = await loadCheckoutLines(client, checkoutId);
  if (lines.length === 0) throw pricingError("checkout_empty", "cannot price a checkout with no lines");
  const now = new Date();
  let subtotalMinor = 0;
  for (const line of lines) {
    if (line.quote_valid_until <= now) {
      throw pricingError("checkout_stale", "The prices for this checkout have expired — please start checkout again from your cart.");
    }
    if (line.unit_price_minor !== line.quote_unit_price_minor) {
      throw pricingError(
        "checkout_price_mismatch",
        "A checkout line price does not match its server quote — pricing refused.",
      );
    }
    if (line.line_currency !== session.currency) {
      throw pricingError("checkout_price_mismatch", "A checkout line currency does not match the checkout currency.");
    }
    subtotalMinor += line.quantity * line.unit_price_minor;
  }

  // Freight: a digital-only checkout is freight-exempt (Wave
  // 0067, Builder A) — nothing ships, so there is no shipping
  // rule to look up and no market to close. A mixed cart still
  // pays freight for its physical lines. Otherwise the store's
  // rule for this country, or the market is closed.
  const { exempt: digitalOnly } = await digitalFreightExempt(client, checkoutId);
  const { rows: [shippingRule] } = digitalOnly
    ? { rows: [null] }
    : await client.query(
        "SELECT id, rate_minor, free_above_minor FROM shipping_rules WHERE store_id = $1 AND country = $2",
        [session.store_id, country],
      );
  if (!shippingRule && !digitalOnly) {
    throw pricingError("market_not_shippable", `We do not ship to ${country} from this store yet.`);
  }
  const freightMinor = digitalOnly
    ? 0
    : shippingRule.free_above_minor !== null && subtotalMinor >= shippingRule.free_above_minor
      ? 0
      : shippingRule.rate_minor;

  // Tax: the store's rule for this country, or 0 with an auditable NULL.
  const { rows: [taxRule] } = await client.query(
    "SELECT id, rate_bps, inclusive FROM tax_rules WHERE store_id = $1 AND country = $2",
    [session.store_id, country],
  );
  let taxMinor = 0;
  if (taxRule) {
    taxMinor = taxRule.inclusive
      ? embeddedTaxMinor(subtotalMinor, taxRule.rate_bps)
      : applyRateBps(subtotalMinor + freightMinor, taxRule.rate_bps);
  }
  // Discount (P4): the store's active promotions on these lines.
  // A coupon that stopped being valid refuses pricing — the
  // customer removes the code and places again, instead of being
  // silently charged full price.
  const { discountMinor, applied, couponError } = await evaluatePromotions(client, {
    storeId: session.store_id,
    currency: session.currency,
    lines: lines.map((l) => ({
      productId: l.product_id,
      variantId: l.variant_id,
      quantity: l.quantity,
      unitPriceMinor: l.unit_price_minor,
    })),
    subtotalMinor,
    couponCode: session.coupon_code,
    customerId: session.customer_id,
  });
  if (session.coupon_code && couponError) {
    throw pricingError(
      "coupon_invalid",
      "This coupon is no longer valid — please remove it from your cart and place the order again.",
    );
  }
  const totalMinor = taxRule?.inclusive
    ? subtotalMinor + freightMinor
    : subtotalMinor + freightMinor + taxMinor - discountMinor;

  const expiresAt = new Date(Date.now() + QUOTE_TTL_MS);
  const hash = hashQuoteInput({
    checkoutId,
    storeId: session.store_id,
    currency: session.currency,
    country,
    subtotalMinor,
    freightMinor,
    taxMinor,
    discountMinor,
    totalMinor,
    shippingRuleId: shippingRule?.id ?? null,
    taxRuleId: taxRule?.id ?? null,
    expiresAt: expiresAt.toISOString(),
    lines,
  });
  const { rows: [quote] } = await client.query(
    `INSERT INTO checkout_price_quotes
       (org_id, checkout_id, store_id, currency, country, subtotal_minor, freight_minor, tax_minor,
        discount_minor, total_minor, shipping_rule_id, tax_rule_id, expires_at, hash)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14) RETURNING *`,
    [
      session.org_id, checkoutId, session.store_id, session.currency, country,
      subtotalMinor, freightMinor, taxMinor, discountMinor, totalMinor,
      shippingRule?.id ?? null, taxRule?.id ?? null, expiresAt, hash,
    ],
  );
  return { ...parseQuoteRow(quote), appliedPromotions: applied, couponError };
}

// Verify a stored quote against the checkout's CURRENT lines: valid only
// while unexpired and only while nothing it was priced from has changed.
// P3-05's capture verification calls this before trusting a quote.
export async function verifyQuote(client, { quoteId }) {
  const { rows: [quote] } = await client.query("SELECT * FROM checkout_price_quotes WHERE id = $1", [quoteId]);
  if (!quote) throw pricingError("quote_not_found", "no such price quote in this org");
  if (quote.expires_at <= new Date()) return { valid: false, reason: "expired" };
  const lines = await loadCheckoutLines(client, quote.checkout_id);
  if (lines.length === 0) return { valid: false, reason: "checkout_empty" };
  const expected = hashQuoteInput({
    checkoutId: quote.checkout_id,
    storeId: quote.store_id,
    currency: quote.currency,
    country: quote.country,
    subtotalMinor: quote.subtotal_minor,
    freightMinor: quote.freight_minor,
    taxMinor: quote.tax_minor,
    discountMinor: quote.discount_minor,
    totalMinor: quote.total_minor,
    shippingRuleId: quote.shipping_rule_id,
    taxRuleId: quote.tax_rule_id,
    expiresAt: quote.expires_at instanceof Date ? quote.expires_at.toISOString() : quote.expires_at,
    lines,
  });
  if (expected !== quote.hash) return { valid: false, reason: "tampered" };
  return { valid: true, reason: null };
}
