// @botsteam-commerce/commerce-core — Wave 0067 (FINAL), Builder D:
// Substitute-proposal engine (Blueprint §63#4).
//
// An out-of-stock order line gets a validated substitute: the
// substitute variant must have a VERIFIED supplier offer (a
// supplier_capabilities row in verified_sandbox / verified_live
// for the offer's supplier), a real variant price, and an ETA
// from the delivery-promise engine (cx-promises). The proposal
// records that price, the fit note and the ETA — nothing is
// guessed. Machine (state_transitions, entity
// 'substitute_proposals', enforced by walkMachine here AND by the
// DB trigger enforce_state_transition):
//   NULL -> proposed; proposed -> accepted / rejected / expired;
//   accepted -> fulfilled / cancelled.
// applySubstitute creates a REPLACEMENT order for the substitute
// variant at the agreed price inside the order's transaction —
// never an edit of the original order line, because merchant_order
// lines are immutable by design (migration 0004,
// prevent_order_line_change). If the order was already paid and
// the substitute is cheaper, the difference is refunded through
// the existing refund path (issueRefund) — never double-charged,
// and a dearer substitute on a paid order leaves the replacement
// placed with the extra amount due, never charged in full.
// expireSubstituteProposals is the scheduler entry the
// coordinator wires to the substitute_expiry_sweep job.
//
// Conventions: functions take (client, orgId, ...) first, never
// BEGIN/COMMIT (the caller's transaction); Zod-validated inputs;
// errors are Error objects with a `.code` property; money is
// integer minor units; unknowns stay null with a named reason,
// never zero or guessed.

import { z } from "zod";
import { randomUUID, createHash } from "node:crypto";
import { walkMachine } from "./ai-manager.mjs";
import { hashQuoteInput } from "./pricing.mjs";
import { computePromise, getOrSeedTransitEstimates } from "./cx-promises.mjs";
import { issueRefund } from "./refunds.mjs";

function subError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

export const SUBSTITUTE_STATUSES = ["proposed", "accepted", "rejected", "expired", "fulfilled", "cancelled"];
export const SUBSTITUTE_EXPIRY_DAYS_DEFAULT = 7;

const proposeSchema = z.object({
  orderId: z.string().uuid(),
  originalVariantId: z.string().uuid(),
  substituteVariantId: z.string().uuid(),
  fitNote: z.string().trim().max(1000).optional().default(""),
});

const idSchema = z.string().uuid();

function normalizeProposal(row) {
  if (!row) return row;
  return {
    id: row.id,
    orgId: row.org_id,
    storeId: row.store_id,
    orderId: row.order_id,
    originalVariantId: row.original_variant_id,
    substituteVariantId: row.substitute_variant_id,
    priceMinor: Number(row.price_minor),
    etaDays: row.eta_days === null ? null : Number(row.eta_days),
    fitNote: row.fit_note ?? "",
    status: row.status,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

async function writeSubAudit(client, orgId, proposalId, action, details = {}) {
  await client.query(
    `INSERT INTO audit_events (org_id, actor_type, actor_ref, entity_type, entity_id, action, details)
     VALUES ($1, 'system', 'substitutes', 'substitute_proposals', $2, $3, $4::jsonb)`,
    [orgId, proposalId, action, JSON.stringify(details)],
  );
}

/** The order, org-checked through its store (RLS alone is not the check here — the join is). */
async function getOrder(client, orgId, orderId) {
  const { rows: [order] } = await client.query(
    `SELECT o.id, o.store_id, o.status, o.currency, o.total_minor, o.price_quote_id, o.created_at, s.default_country
       FROM merchant_orders o JOIN stores s ON s.id = o.store_id
      WHERE o.id = $1 AND s.org_id = $2`,
    [orderId, orgId],
  );
  return order ?? null;
}

async function shippingCountryForOrder(client, order) {
  if (order.price_quote_id) {
    const { rows: [quote] } = await client.query(
      "SELECT country FROM checkout_price_quotes WHERE id = $1",
      [order.price_quote_id],
    );
    if (quote?.country) return quote.country;
  }
  return order.default_country ?? null;
}

/** Net on-hand for a variant: no inventory row at all is 0 on hand, never "unknown". */
async function stockOnHand(client, variantId) {
  const { rows: [row] } = await client.query(
    "SELECT COALESCE(SUM(available_quantity - reserved_quantity), 0)::int AS n FROM inventory_records WHERE variant_id = $1",
    [variantId],
  );
  return Number(row.n);
}

/**
 * The verified supplier offer for a variant: a supplier_offers
 * row whose supplier holds a verified capability (verified_sandbox
 * or verified_live). Primary first, then earliest. An unverified
 * supplier — or no offer at all — is not a substitute source.
 */
async function verifiedOfferForVariant(client, orgId, variantId) {
  const { rows: [offer] } = await client.query(
    `SELECT o.id, o.lead_time_days, o.cost_minor, sp.supplier_id
       FROM supplier_offers o
       JOIN supplier_products sp ON sp.id = o.supplier_product_id
       JOIN supplier_capabilities sc ON sc.supplier_id = sp.supplier_id AND sc.org_id = $1
      WHERE o.variant_id = $2 AND sc.status IN ('verified_sandbox', 'verified_live')
      ORDER BY o.is_primary DESC, (o.lead_time_days IS NULL), o.created_at ASC
      LIMIT 1`,
    [orgId, variantId],
  );
  return offer ?? null;
}

/**
 * Propose a substitute for an out-of-stock order line. Every
 * validation reads a real row: the order, the original line on
 * it, the original's stock, the substitute's verified offer,
 * price and promise-engine ETA.
 */
export async function proposeSubstitute(client, orgId, input) {
  const parsed = proposeSchema.parse(input ?? {});
  if (parsed.originalVariantId === parsed.substituteVariantId) {
    throw subError("substitute_same_variant", "the substitute cannot be the original variant");
  }
  const order = await getOrder(client, orgId, parsed.orderId);
  if (!order) throw subError("substitute_order_not_found", "no such order in this org");
  const { rows: [line] } = await client.query(
    "SELECT id, quantity FROM merchant_order_lines WHERE order_id = $1 AND variant_id = $2",
    [parsed.orderId, parsed.originalVariantId],
  );
  if (!line) throw subError("substitute_original_not_on_order", "the original variant is not on this order");
  const onHand = await stockOnHand(client, parsed.originalVariantId);
  if (onHand > 0) {
    throw subError("substitute_original_in_stock", `the original variant still has ${onHand} unit(s) on hand — no substitute is needed`);
  }
  const offer = await verifiedOfferForVariant(client, orgId, parsed.substituteVariantId);
  if (!offer) {
    throw subError("substitute_no_verified_offer", "the substitute variant has no verified supplier offer");
  }
  const { rows: [variant] } = await client.query(
    "SELECT id, price_minor, currency, status FROM product_variants WHERE id = $1",
    [parsed.substituteVariantId],
  );
  if (!variant) throw subError("substitute_variant_not_found", "no such substitute variant");
  if (variant.status !== "active") throw subError("substitute_variant_not_active", `the substitute variant is ${variant.status}, not active`);
  if (!Number.isInteger(variant.price_minor) || variant.price_minor <= 0) {
    throw subError("substitute_no_price", "the substitute variant has no positive price");
  }
  await getOrSeedTransitEstimates(client, orgId);
  const countryCode = await shippingCountryForOrder(client, order);
  if (!countryCode) {
    throw subError("substitute_no_eta", "promise_unknown: no_shipping_country");
  }
  const computed = await computePromise(client, orgId, {
    storeId: order.store_id,
    supplierOfferId: offer.id,
    countryCode,
    placedAt: order.created_at,
  });
  if (!computed.promisedFrom) {
    throw subError("substitute_no_eta", computed.reason ?? "promise_unknown: no_eta");
  }
  const etaDays = Number(computed.leadTimeDays) + Number(computed.transitDaysMax);
  const { rows: [row] } = await client.query(
    `INSERT INTO substitute_proposals (org_id, store_id, order_id, original_variant_id, substitute_variant_id, price_minor, eta_days, fit_note, status)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'proposed') RETURNING *`,
    [orgId, order.store_id, parsed.orderId, parsed.originalVariantId, parsed.substituteVariantId,
     variant.price_minor, etaDays, parsed.fitNote],
  );
  const proposal = normalizeProposal(row);
  await writeSubAudit(client, orgId, proposal.id, "substitute_proposed", {
    order_id: parsed.orderId, original_variant_id: parsed.originalVariantId,
    substitute_variant_id: parsed.substituteVariantId, price_minor: variant.price_minor,
    eta_days: etaDays, basis: computed.basis, line_quantity: Number(line.quantity),
  });
  return proposal;
}

/** Fetch one proposal in this org, or null (RLS + the org predicate: another org sees nothing). */
export async function getSubstitute(client, orgId, id) {
  const parsed = idSchema.parse(id);
  const { rows: [row] } = await client.query(
    "SELECT * FROM substitute_proposals WHERE id = $1 AND org_id = $2",
    [parsed, orgId],
  );
  return normalizeProposal(row) ?? null;
}

/** List proposals for the org, newest first. Filters: storeId, orderId, status. */
export async function listSubstitutes(client, orgId, { storeId, orderId, status, limit = 100 } = {}) {
  if (status !== undefined && !SUBSTITUTE_STATUSES.includes(status)) {
    throw subError("invalid_substitute_status", `unknown substitute status: ${status}`);
  }
  if (!Number.isInteger(limit) || limit < 1 || limit > 500) {
    throw subError("invalid_limit", "limit must be an integer between 1 and 500");
  }
  const where = ["org_id = $1"];
  const params = [orgId];
  if (storeId !== undefined) { params.push(storeId); where.push(`store_id = $${params.length}`); }
  if (orderId !== undefined) { params.push(orderId); where.push(`order_id = $${params.length}`); }
  if (status !== undefined) { params.push(status); where.push(`status = $${params.length}`); }
  params.push(limit);
  const { rows } = await client.query(
    `SELECT * FROM substitute_proposals WHERE ${where.join(" AND ")} ORDER BY created_at DESC, id DESC LIMIT $${params.length}`,
    params,
  );
  return rows.map(normalizeProposal);
}

async function loadProposalOrThrow(client, orgId, id) {
  const proposal = await getSubstitute(client, orgId, id);
  if (!proposal) throw subError("substitute_not_found", `no such substitute proposal: ${id}`);
  return proposal;
}

/** Customer accepts: proposed -> accepted. */
export async function acceptSubstitute(client, orgId, id) {
  const proposal = await loadProposalOrThrow(client, orgId, id);
  await walkMachine(client, "substitute_proposals", "substitute_proposals", proposal.id, "accepted");
  await writeSubAudit(client, orgId, proposal.id, "substitute_accepted", { order_id: proposal.orderId });
  return getSubstitute(client, orgId, proposal.id);
}

/** Customer rejects: proposed -> rejected. The order then proceeds down the refund path (the caller refunds). */
export async function rejectSubstitute(client, orgId, id) {
  const proposal = await loadProposalOrThrow(client, orgId, id);
  await walkMachine(client, "substitute_proposals", "substitute_proposals", proposal.id, "rejected");
  await writeSubAudit(client, orgId, proposal.id, "substitute_rejected", { order_id: proposal.orderId });
  return getSubstitute(client, orgId, proposal.id);
}

/** Owner cancels an accepted proposal before it is fulfilled: accepted -> cancelled. */
export async function cancelSubstitute(client, orgId, id) {
  const proposal = await loadProposalOrThrow(client, orgId, id);
  await walkMachine(client, "substitute_proposals", "substitute_proposals", proposal.id, "cancelled");
  await writeSubAudit(client, orgId, proposal.id, "substitute_cancelled", { order_id: proposal.orderId });
  return getSubstitute(client, orgId, proposal.id);
}

/**
 * Expire stale proposed rows (default: proposed more than 7 days
 * ago). Returns { expired, ids }. A proposed row the customer
 * never answered is not left open forever.
 */
export async function expireProposals(client, orgId, { olderThanDays = SUBSTITUTE_EXPIRY_DAYS_DEFAULT } = {}) {
  if (!Number.isInteger(olderThanDays) || olderThanDays < 0) {
    throw subError("invalid_expiry_days", "olderThanDays must be a non-negative integer");
  }
  const { rows } = await client.query(
    "SELECT id FROM substitute_proposals WHERE org_id = $1 AND status = 'proposed' AND created_at < now() - ($2 || ' days')::interval ORDER BY created_at ASC",
    [orgId, String(olderThanDays)],
  );
  const ids = [];
  for (const { id } of rows) {
    await walkMachine(client, "substitute_proposals", "substitute_proposals", id, "expired");
    await writeSubAudit(client, orgId, id, "substitute_expired", { older_than_days: olderThanDays });
    ids.push(id);
  }
  return { expired: ids.length, ids };
}

/** Scheduler entry for the substitute_expiry_sweep job (wired by the coordinator). */
export async function expireSubstituteProposals(client, orgId) {
  return expireProposals(client, orgId, { olderThanDays: SUBSTITUTE_EXPIRY_DAYS_DEFAULT });
}

/**
 * Apply an accepted substitute — by creating a REPLACEMENT order
 * for the substitute variant at the agreed price, inside the
 * caller's transaction. It never edits the original order line:
 * merchant_order lines are immutable by design (migration 0004,
 * prevent_order_line_change — "refunds are separate rows, never
 * line edits"). This is the same shape the size-exchange engine
 * uses (cx-sizing.mjs fulfillSizeExchange): a fresh placed order
 * carrying the substitute line at the agreed price, the original
 * order kept as the audit record. On a paid order a cheaper
 * substitute refunds the difference on the ORIGINAL order through
 * issueRefund (the existing refund path — journal, outbox,
 * audit); a dearer substitute on a paid order leaves the
 * replacement placed and unpaid with extraChargeDueMinor + a
 * chargeGap note, because the extra amount must be collected
 * before it is paid and charging the replacement in full would
 * double-charge what was already paid on the original. An unpaid
 * original order is cancelled once its replacement exists, so
 * only one live order proceeds. Returns { proposal,
 * replacementOrder, originalOrder, refundedMinor,
 * extraChargeDueMinor, chargeGap } — refundedMinor is 0 when the
 * order was unpaid or the price is identical.
 */
export async function applySubstitute(client, orgId, id, provider) {
  const proposal = await loadProposalOrThrow(client, orgId, id);
  if (proposal.status !== "accepted") {
    throw subError("substitute_not_accepted", `only an accepted proposal can be applied (this one is ${proposal.status})`);
  }
  if (!provider || typeof provider.refundPayment !== "function") {
    throw subError("substitute_provider_required", "applySubstitute needs the PSP provider (for the paid-order refund path)");
  }
  const order = await getOrder(client, orgId, proposal.orderId);
  if (!order) throw subError("substitute_order_not_found", "no such order in this org");
  if (!["placed", "paid"].includes(order.status)) {
    throw subError("substitute_order_not_appliable", `a ${order.status} order cannot take a substitute`);
  }
  const { rows: [line] } = await client.query(
    "SELECT id, variant_id, quantity, unit_price_minor FROM merchant_order_lines WHERE order_id = $1 AND variant_id = $2 FOR UPDATE",
    [proposal.orderId, proposal.originalVariantId],
  );
  if (!line) throw subError("substitute_original_not_on_order", "the original variant is no longer on this order");
  const quantity = Number(line.quantity);
  const deltaPerUnit = proposal.priceMinor - Number(line.unit_price_minor);
  const totalDelta = deltaPerUnit * quantity;

  // Replacement order for the substitute variant at the AGREED
  // proposal price (not the variant's current price — the price
  // the customer accepted). Goods-only, like a size-exchange
  // replacement: the original order already carried freight/tax.
  const countryCode = (await shippingCountryForOrder(client, order)) ?? order.default_country ?? "US";
  const { rows: [orderRow] } = await client.query(
    "SELECT customer_id FROM merchant_orders WHERE id = $1",
    [proposal.orderId],
  );
  const totalMinor = proposal.priceMinor * quantity;
  const cartTokenHash = createHash("sha256").update(`substitute-${randomUUID()}`).digest("hex");
  const { rows: [cart] } = await client.query(
    `INSERT INTO carts (store_id, session_token_hash, customer_id, currency, expires_at)
     VALUES ($1, $2, $3, $4, now() + interval '1 day') RETURNING id`,
    [order.store_id, cartTokenHash, orderRow.customer_id, order.currency],
  );
  await client.query(
    "INSERT INTO cart_items (cart_id, variant_id, quantity, unit_price_minor, currency) VALUES ($1, $2, $3, $4, $5)",
    [cart.id, proposal.substituteVariantId, quantity, proposal.priceMinor, order.currency],
  );
  const { rows: [quote] } = await client.query(
    `INSERT INTO price_quotes (variant_id, unit_price_minor, currency, valid_until, issued_by)
     VALUES ($1, $2, $3, now() + interval '7 days', 'substitute') RETURNING id`,
    [proposal.substituteVariantId, proposal.priceMinor, order.currency],
  );
  const { rows: [checkout] } = await client.query(
    `INSERT INTO checkout_sessions (cart_id, status, total_minor, currency, expires_at)
     VALUES ($1, 'created', $2, $3, now() + interval '1 day') RETURNING id`,
    [cart.id, totalMinor, order.currency],
  );
  await client.query(
    "INSERT INTO checkout_lines (checkout_id, variant_id, quote_id, quantity, unit_price_minor, currency) VALUES ($1, $2, $3, $4, $5, $6)",
    [checkout.id, proposal.substituteVariantId, quote.id, quantity, proposal.priceMinor, order.currency],
  );
  const quoteExpiresAt = new Date(Date.now() + 3600e3);
  const quoteHash = hashQuoteInput({
    checkoutId: checkout.id,
    storeId: order.store_id,
    currency: order.currency,
    country: countryCode,
    subtotalMinor: totalMinor,
    freightMinor: 0,
    taxMinor: 0,
    discountMinor: 0,
    totalMinor,
    shippingRuleId: null,
    taxRuleId: null,
    expiresAt: quoteExpiresAt.toISOString(),
    lines: [{ variant_id: proposal.substituteVariantId, quantity, unit_price_minor: proposal.priceMinor, quote_id: quote.id }],
  });
  const { rows: [pricedQuote] } = await client.query(
    `INSERT INTO checkout_price_quotes (org_id, checkout_id, store_id, currency, country, subtotal_minor, freight_minor, tax_minor, discount_minor, total_minor, shipping_rule_id, tax_rule_id, expires_at, hash)
     VALUES ($1, $2, $3, $4, $5, $6, 0, 0, 0, $6, NULL, NULL, $7, $8) RETURNING id`,
    [orgId, checkout.id, order.store_id, order.currency, countryCode, totalMinor, quoteExpiresAt.toISOString(), quoteHash],
  );
  const { rows: [{ n }] } = await client.query("SELECT nextval('order_number_seq') AS n");
  const orderNumber = `ORD-${String(n).padStart(6, "0")}`;
  const { rows: [replacement] } = await client.query(
    `INSERT INTO merchant_orders (store_id, checkout_id, order_number, status, currency, customer_id, freight_minor, tax_minor, discount_minor, price_quote_id)
     VALUES ($1, $2, $3, 'placed', $4, $5, 0, 0, 0, $6) RETURNING id, order_number, total_minor, currency, status`,
    [order.store_id, checkout.id, orderNumber, order.currency, orderRow.customer_id, pricedQuote.id],
  );
  await client.query(
    "INSERT INTO merchant_order_lines (order_id, variant_id, quote_id, quantity, unit_price_minor, currency) VALUES ($1, $2, $3, $4, $5, $6)",
    [replacement.id, proposal.substituteVariantId, quote.id, quantity, proposal.priceMinor, order.currency],
  );
  await client.query("UPDATE carts SET status = 'converted' WHERE id = $1", [cart.id]);
  // The order total is maintained by the sync_order_total trigger
  // from the lines, so re-read it after the line insert — the
  // RETURNING row above predates it.
  const { rows: [replacementFresh] } = await client.query(
    "SELECT id, order_number, total_minor, currency, status FROM merchant_orders WHERE id = $1",
    [replacement.id],
  );
  const replacementTotal = Number(replacementFresh.total_minor);

  let refundedMinor = 0;
  let extraChargeDueMinor = 0;
  let chargeGap = null;
  if (order.status === "paid" && totalDelta < 0) {
    const { rows: [intent] } = await client.query(
      `SELECT provider_intent_id FROM payment_intents WHERE order_id = $1 AND status IN ('captured', 'succeeded')
        ORDER BY created_at DESC LIMIT 1`,
      [proposal.orderId],
    );
    if (!intent) throw subError("substitute_no_payment_intent", "the paid order has no captured payment intent to refund from");
    await issueRefund(client, orgId, provider, {
      providerIntentId: intent.provider_intent_id,
      amountMinor: -totalDelta,
      reason: `substitute cheaper than original (proposal ${proposal.id})`,
    });
    refundedMinor = -totalDelta;
  } else if (order.status === "paid" && totalDelta > 0) {
    extraChargeDueMinor = totalDelta;
    chargeGap = "No existing flow charges only the price difference: the replacement order is 'placed' and unpaid, and the extra amount must be collected before it is paid — charging the replacement order in full would double-charge what was already paid on the original order.";
  }
  if (order.status === "placed") {
    await walkMachine(client, "merchant_orders", "merchant_orders", proposal.orderId, "cancelled");
  }
  await writeSubAudit(client, orgId, proposal.id, "substitute_applied", {
    order_id: proposal.orderId, new_order_id: replacement.id, line_id: line.id,
    old_price_minor: Number(line.unit_price_minor), new_price_minor: proposal.priceMinor,
    quantity, total_delta_minor: totalDelta, refunded_minor: refundedMinor,
    extra_charge_due_minor: extraChargeDueMinor,
  });
  const updatedOriginal = await getOrder(client, orgId, proposal.orderId);
  return {
    proposal,
    replacementOrder: { id: replacement.id, orderNumber: replacement.order_number, status: replacementFresh.status, totalMinor: replacementTotal, currency: replacement.currency },
    originalOrder: { id: updatedOriginal.id, status: updatedOriginal.status, totalMinor: Number(updatedOriginal.total_minor), currency: updatedOriginal.currency },
    refundedMinor,
    extraChargeDueMinor,
    chargeGap,
  };
}

/** The replacement order id recorded on the proposal's substitute_applied audit row, or null. */
async function appliedReplacementOrderId(client, orgId, proposalId) {
  const { rows: [row] } = await client.query(
    `SELECT details FROM audit_events WHERE org_id = $1 AND entity_type = 'substitute_proposals' AND entity_id = $2 AND action = 'substitute_applied'
      ORDER BY created_at DESC LIMIT 1`,
    [orgId, proposalId],
  );
  return row?.details?.new_order_id ?? null;
}

/**
 * Mark an accepted proposal fulfilled — only once its replacement
 * order exists (i.e. after applySubstitute recorded the
 * replacement order id on the decision trail). accepted -> fulfilled.
 */
export async function fulfillSubstitute(client, orgId, id) {
  const proposal = await loadProposalOrThrow(client, orgId, id);
  if (proposal.status !== "accepted") {
    throw subError("substitute_not_accepted", `only an accepted proposal can be fulfilled (this one is ${proposal.status})`);
  }
  const replacementOrderId = await appliedReplacementOrderId(client, orgId, proposal.id);
  if (!replacementOrderId) throw subError("substitute_not_applied", "no replacement order on the decision trail — apply the substitute first");
  const { rows: [line] } = await client.query(
    "SELECT id FROM merchant_order_lines WHERE order_id = $1 AND variant_id = $2",
    [replacementOrderId, proposal.substituteVariantId],
  );
  if (!line) throw subError("substitute_not_applied", "the replacement order carries no line for the substitute variant — apply the substitute first");
  await walkMachine(client, "substitute_proposals", "substitute_proposals", proposal.id, "fulfilled");
  await writeSubAudit(client, orgId, proposal.id, "substitute_fulfilled", { order_id: proposal.orderId, new_order_id: replacementOrderId });
  return getSubstitute(client, orgId, proposal.id);
}
