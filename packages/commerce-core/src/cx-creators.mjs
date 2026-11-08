// @botsteam-commerce/commerce-core — Wave 0063, creators engine:
// Creator profiles + UGC approval workflow + payout statements
// (Blueprint §45/§47/§50).
//
// A creator IS an affiliate with a profile + content — NOT a
// parallel system. The link is logical, not a foreign key:
// creators.affiliate_ref holds the mv_affiliates.code value for
// the same org (code is UNIQUE(org_id, code) in 0053 but is not a
// PK, so no FK is possible). Join on org_id AND code.
//
// Commissions are NEVER recomputed here: a payout statement sums
// the commission_minor values that the existing affiliate engine
// already computed (computeAffiliateCommission in mv.mjs, which
// itself reuses computeOrderMargin from analytics.mjs — realised
// margin only, refunds/chargebacks/PSP fees allocated, unknown
// margins stay NULL, never guessed). This engine only calls that
// function for pending rows in the period, then sums what is
// computed and still unpaid. The affiliate's own rate (rate_bps,
// snapshotted on mv_affiliate_orders at attribution time) is the
// only rate ever used — no invented commission rates, no fake
// follower counts, no fake content.
//
// UGC display rule: approved creator content is labelled CREATOR
// CONTENT, never a verified review. listApprovedContentForProduct
// returns the creator's display name with the row so the PDP can
// label it honestly; it never joins the reviews flow and never
// claims a verified purchase.
//
// Payout statements are READ-ONLY records of what is owed. NO
// MONEY MOVEMENT happens in this module: issuePayoutStatement
// and markPayoutStatementPaid change status ONLY. Paying a
// creator is a separate, owner-approved step outside this engine.
//
// Status machines:
//   - creator_content: draft -> approved / rejected, enforced by
//     walkMachine (ai-manager.mjs) against state_transitions —
//     the 0063 migration seeded those three edges.
//   - creators (active <-> paused) and creator_payout_statements
//     (draft -> issued -> paid): the 0063 migration seeded NO
//     state_transitions rows for these entities, so walkMachine
//     would refuse every move. Their transitions are enforced
//     explicitly in code here (allowed sets below), with the same
//     invalid_transition code, until/unless the migration seeds
//     them. Do NOT "fix" this by inserting transition rows from
//     the engine — migrations own state_transitions.
//
// Conventions: functions take (client, orgId, ...) first, never
// BEGIN/COMMIT (the caller's transaction); partial isolation via
// SAVEPOINTs; errors are Error objects with a `.code` property,
// except Zod input validation, which throws the ZodError itself
// (assert on err.issues[0].path).

import { z } from "zod";
import { walkMachine } from "./ai-manager.mjs";
import { computeAffiliateCommission } from "./mv.mjs";

export const CREATOR_STATUSES = ["active", "paused"];
export const CREATOR_CONTENT_KINDS = ["text", "photo"];
export const CREATOR_RIGHTS_STATUSES = ["pending", "cleared", "rejected"];
export const CREATOR_CONTENT_STATUSES = ["draft", "approved", "rejected"];
export const PAYOUT_STATEMENT_STATUSES = ["draft", "issued", "paid"];

function creatorError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function validateDate(date) {
  if (typeof date !== "string" || !DATE_RE.test(date) || Number.isNaN(Date.parse(`${date}T00:00:00Z`))) {
    throw creatorError("invalid_period", "period dates must be YYYY-MM-DD calendar dates");
  }
  return date;
}

const channelSchema = z.object({
  platform: z.string().trim().min(1).max(50),
  handle: z.string().trim().min(1).max(100),
});

export const creatorInputSchema = z.object({
  customerId: z.string().uuid().nullish(),
  displayName: z.string().trim().min(1).max(200),
  channels: z.array(channelSchema).default([]),
  affiliateRef: z.string().trim().min(1).max(32).nullish(),
  payoutMethodRef: z.string().trim().min(1).nullish(),
});

export const creatorUpdateSchema = z.object({
  customerId: z.string().uuid().nullish(),
  displayName: z.string().trim().min(1).max(200).optional(),
  channels: z.array(channelSchema).optional(),
  affiliateRef: z.string().trim().min(1).max(32).nullish(),
  payoutMethodRef: z.string().trim().min(1).nullish(),
});

export const creatorContentInputSchema = z.object({
  creatorId: z.string().uuid(),
  productId: z.string().uuid(),
  kind: z.enum(CREATOR_CONTENT_KINDS),
  body: z.string().max(5000).nullish(),
  mediaUrl: z.string().url().max(2000).nullish(),
});

function normalizeCreator(row) {
  if (!row) return row;
  return {
    id: row.id,
    orgId: row.org_id,
    customerId: row.customer_id ?? null,
    displayName: row.display_name,
    channels: row.channels ?? [],
    affiliateRef: row.affiliate_ref ?? null,
    payoutMethodRef: row.payout_method_ref ?? null,
    status: row.status,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function normalizeContent(row) {
  if (!row) return row;
  return {
    id: row.id,
    orgId: row.org_id,
    storeId: row.store_id ?? null,
    creatorId: row.creator_id,
    productId: row.product_id,
    kind: row.kind,
    body: row.body ?? null,
    mediaUrl: row.media_url ?? null,
    rightsStatus: row.rights_status ?? null,
    status: row.status,
    reviewedBy: row.reviewed_by ?? null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function normalizeStatement(row) {
  if (!row) return row;
  return {
    id: row.id,
    orgId: row.org_id,
    creatorId: row.creator_id,
    periodStart: row.period_start instanceof Date ? row.period_start.toISOString().slice(0, 10) : row.period_start,
    periodEnd: row.period_end instanceof Date ? row.period_end.toISOString().slice(0, 10) : row.period_end,
    amountMinor: Number(row.amount_minor),
    status: row.status,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

async function assertAffiliateExists(client, orgId, code) {
  const { rows: [affiliate] } = await client.query(
    "SELECT id, code, commission_bps, status FROM mv_affiliates WHERE org_id = $1 AND code = $2",
    [orgId, code],
  );
  if (!affiliate) throw creatorError("creator_affiliate_not_found", `no affiliate with code '${code}' in this org`);
  return affiliate;
}

async function assertCustomerExists(client, orgId, customerId) {
  const { rows: [customer] } = await client.query(
    "SELECT id FROM customers WHERE id = $1 AND org_id = $2",
    [customerId, orgId],
  );
  if (!customer) throw creatorError("creator_customer_not_found", "no such customer in this org");
  return customer;
}

// ---------------------------------------------------------------- creators

/**
 * Create a creator. affiliateRef, when given, must be the code of
 * an mv_affiliates row in this org (creator_affiliate_not_found
 * otherwise). payoutMethodRef must be a vault:// reference or
 * null — plaintext payout details are refused with
 * creator_payout_ref_not_vault, the same rule as provider
 * credentials (mv.mjs createVendor). A second creator for the
 * same affiliate code is refused (creator_affiliate_ref_taken);
 * creators without an affiliate link may repeat (UNIQUE allows
 * multiple NULLs).
 */
export async function createCreator(client, orgId, input) {
  const parsed = creatorInputSchema.parse(input ?? {});
  const { customerId = null, displayName, channels = [], affiliateRef = null, payoutMethodRef = null } = parsed;
  if (payoutMethodRef !== null && !payoutMethodRef.startsWith("vault://")) {
    throw creatorError("creator_payout_ref_not_vault", "a creator payout reference must be a vault:// reference");
  }
  if (customerId !== null) await assertCustomerExists(client, orgId, customerId);
  if (affiliateRef !== null) await assertAffiliateExists(client, orgId, affiliateRef);
  await client.query("SAVEPOINT cx_create_creator");
  try {
    const { rows: [row] } = await client.query(
      `INSERT INTO creators (org_id, customer_id, display_name, channels, affiliate_ref, payout_method_ref, status)
       VALUES ($1, $2, $3, $4::jsonb, $5, $6, 'active') RETURNING *`,
      [orgId, customerId, displayName, JSON.stringify(channels), affiliateRef, payoutMethodRef],
    );
    await client.query("RELEASE SAVEPOINT cx_create_creator");
    return normalizeCreator(row);
  } catch (err) {
    await client.query("ROLLBACK TO SAVEPOINT cx_create_creator");
    await client.query("RELEASE SAVEPOINT cx_create_creator");
    if (err.code === "23505") throw creatorError("creator_affiliate_ref_taken", `affiliate code '${affiliateRef}' is already linked to a creator in this org`);
    throw err;
  }
}

/** Partial update: only the fields given are changed. A new affiliateRef is re-validated; a new payoutMethodRef must still be vault://. */
export async function updateCreator(client, orgId, creatorId, patch) {
  const parsed = creatorUpdateSchema.parse(patch ?? {});
  const { rows: [existing] } = await client.query("SELECT * FROM creators WHERE id = $1 AND org_id = $2", [creatorId, orgId]);
  if (!existing) throw creatorError("creator_not_found", "no such creator in this org");
  if (parsed.payoutMethodRef !== undefined && parsed.payoutMethodRef !== null && !parsed.payoutMethodRef.startsWith("vault://")) {
    throw creatorError("creator_payout_ref_not_vault", "a creator payout reference must be a vault:// reference");
  }
  if (parsed.customerId !== undefined && parsed.customerId !== null) await assertCustomerExists(client, orgId, parsed.customerId);
  if (parsed.affiliateRef !== undefined && parsed.affiliateRef !== null) await assertAffiliateExists(client, orgId, parsed.affiliateRef);
  const sets = [];
  const params = [creatorId];
  const push = (column, value) => { params.push(value); sets.push(`${column} = $${params.length}`); };
  if (parsed.customerId !== undefined) push("customer_id", parsed.customerId);
  if (parsed.displayName !== undefined) push("display_name", parsed.displayName);
  if (parsed.channels !== undefined) push("channels", JSON.stringify(parsed.channels));
  if (parsed.affiliateRef !== undefined) push("affiliate_ref", parsed.affiliateRef);
  if (parsed.payoutMethodRef !== undefined) push("payout_method_ref", parsed.payoutMethodRef);
  if (sets.length === 0) return normalizeCreator(existing);
  await client.query("SAVEPOINT cx_update_creator");
  try {
    const { rows: [row] } = await client.query(
      `UPDATE creators SET ${sets.join(", ")}, updated_at = now() WHERE id = $1 RETURNING *`,
      params,
    );
    await client.query("RELEASE SAVEPOINT cx_update_creator");
    return normalizeCreator(row);
  } catch (err) {
    await client.query("ROLLBACK TO SAVEPOINT cx_update_creator");
    await client.query("RELEASE SAVEPOINT cx_update_creator");
    if (err.code === "23505") throw creatorError("creator_affiliate_ref_taken", `affiliate code '${parsed.affiliateRef}' is already linked to a creator in this org`);
    throw err;
  }
}

// Creators have no state_transitions rows in 0063: the allowed
// moves are enforced here, explicitly, with the same code
// walkMachine uses for a refused edge.
const CREATOR_MOVES = { active: ["paused"], paused: ["active"] };

async function moveCreator(client, orgId, creatorId, to) {
  const { rows: [creator] } = await client.query("SELECT * FROM creators WHERE id = $1 AND org_id = $2", [creatorId, orgId]);
  if (!creator) throw creatorError("creator_not_found", "no such creator in this org");
  if (creator.status === to) return normalizeCreator(creator);
  if (!CREATOR_MOVES[creator.status]?.includes(to)) {
    throw creatorError("invalid_transition", `creator cannot move from ${creator.status} to ${to}`);
  }
  const { rows: [row] } = await client.query(
    "UPDATE creators SET status = $1, updated_at = now() WHERE id = $2 RETURNING *",
    [to, creatorId],
  );
  return normalizeCreator(row);
}

export const pauseCreator = (client, orgId, creatorId) => moveCreator(client, orgId, creatorId, "paused");
export const activateCreator = (client, orgId, creatorId) => moveCreator(client, orgId, creatorId, "active");

export async function getCreator(client, orgId, creatorId) {
  const { rows: [row] } = await client.query("SELECT * FROM creators WHERE id = $1 AND org_id = $2", [creatorId, orgId]);
  return row ? normalizeCreator(row) : null;
}

/** The join point for the affiliate engine: the creator linked to an affiliate code, or null. */
export async function getCreatorByAffiliateRef(client, orgId, code) {
  const { rows: [row] } = await client.query(
    "SELECT * FROM creators WHERE org_id = $1 AND affiliate_ref = $2",
    [orgId, code],
  );
  return row ? normalizeCreator(row) : null;
}

export async function listCreators(client, orgId, { status = null } = {}) {
  if (status !== null && !CREATOR_STATUSES.includes(status)) {
    throw creatorError("invalid_creator_status", `unknown creator status: ${status}`);
  }
  const { rows } = await client.query(
    `SELECT * FROM creators WHERE org_id = $1 AND ($2::text IS NULL OR status = $2)
     ORDER BY created_at DESC, id DESC`,
    [orgId, status],
  );
  return rows.map(normalizeCreator);
}

// ---------------------------------------------------------------- UGC

/**
 * Submit creator content: always a draft with rights_status
 * 'pending'. Text content needs a body; photo content needs a
 * media_url (URL only — no binary upload, same as product_media).
 * The product must belong to the given store in this org; the
 * creator must belong to this org.
 */
export async function submitCreatorContent(client, orgId, storeId, input) {
  const parsed = creatorContentInputSchema.parse(input ?? {});
  const { creatorId, productId, kind, body = null, mediaUrl = null } = parsed;
  if (kind === "text" && (body === null || body.trim().length === 0)) {
    throw creatorError("creator_content_body_required", "text creator content needs a body");
  }
  if (kind === "photo" && mediaUrl === null) {
    throw creatorError("creator_content_media_required", "photo creator content needs a media_url");
  }
  const { rows: [creator] } = await client.query("SELECT id FROM creators WHERE id = $1 AND org_id = $2", [creatorId, orgId]);
  if (!creator) throw creatorError("creator_not_found", "no such creator in this org");
  const { rows: [product] } = await client.query(
    `SELECT p.id FROM products p JOIN stores s ON s.id = p.store_id
      WHERE p.id = $1 AND p.store_id = $2 AND s.org_id = $3`,
    [productId, storeId, orgId],
  );
  if (!product) throw creatorError("creator_content_product_not_found", "no such product in this store");
  const { rows: [row] } = await client.query(
    `INSERT INTO creator_content (org_id, store_id, creator_id, product_id, kind, body, media_url, rights_status, status)
     VALUES ($1, $2, $3, $4, $5, $6, $7, 'pending', 'draft') RETURNING *`,
    [orgId, storeId, creatorId, productId, kind, body, mediaUrl],
  );
  return normalizeContent(row);
}

export async function getCreatorContent(client, orgId, contentId) {
  const { rows: [row] } = await client.query("SELECT * FROM creator_content WHERE id = $1 AND org_id = $2", [contentId, orgId]);
  return row ? normalizeContent(row) : null;
}

/** Owner queue for one creator / product / status, newest first. */
export async function listCreatorContent(client, orgId, { creatorId = null, productId = null, status = null } = {}) {
  if (status !== null && !CREATOR_CONTENT_STATUSES.includes(status)) {
    throw creatorError("invalid_creator_content_status", `unknown creator content status: ${status}`);
  }
  const { rows } = await client.query(
    `SELECT * FROM creator_content WHERE org_id = $1
       AND ($2::uuid IS NULL OR creator_id = $2)
       AND ($3::uuid IS NULL OR product_id = $3)
       AND ($4::text IS NULL OR status = $4)
     ORDER BY created_at DESC, id DESC`,
    [orgId, creatorId, productId, status],
  );
  return rows.map(normalizeContent);
}

/**
 * Approve creator content (admin path — the caller is the owner
 * review flow; this engine does not do creator login/sessions).
 * Rights gate: rightsStatus must be 'cleared' — approving with
 * rights 'pending' or 'rejected' is refused with
 * creator_content_rights_not_cleared. The recorded rights_status
 * and reviewed_by are written first, then the machine moves
 * draft -> approved (walkMachine; an already-decided row fails
 * with invalid_transition).
 */
export async function approveCreatorContent(client, orgId, contentId, { reviewedBy, rightsStatus }) {
  if (typeof reviewedBy !== "string" || reviewedBy.trim().length === 0) {
    throw creatorError("creator_content_reviewer_required", "approving creator content needs a reviewed_by reviewer");
  }
  if (!CREATOR_RIGHTS_STATUSES.includes(rightsStatus)) {
    throw creatorError("invalid_rights_status", `unknown rights status: ${rightsStatus}`);
  }
  if (rightsStatus !== "cleared") {
    throw creatorError("creator_content_rights_not_cleared", `creator content cannot be approved while rights are '${rightsStatus}' — rights must be cleared first`);
  }
  const { rows: [content] } = await client.query("SELECT * FROM creator_content WHERE id = $1 AND org_id = $2", [contentId, orgId]);
  if (!content) throw creatorError("creator_content_not_found", "no such creator content in this org");
  await client.query(
    "UPDATE creator_content SET rights_status = $1, reviewed_by = $2, updated_at = now() WHERE id = $3",
    [rightsStatus, reviewedBy.trim(), contentId],
  );
  await walkMachine(client, "creator_content", "creator_content", contentId, "approved");
  return getCreatorContent(client, orgId, contentId);
}

/**
 * Reject creator content: draft -> rejected, with the rights
 * status recorded (default 'rejected'; 'pending' or 'cleared'
 * may be recorded when the rejection is for another reason).
 * reviewed_by is required and recorded.
 */
export async function rejectCreatorContent(client, orgId, contentId, { reviewedBy, rightsStatus = "rejected" }) {
  if (typeof reviewedBy !== "string" || reviewedBy.trim().length === 0) {
    throw creatorError("creator_content_reviewer_required", "rejecting creator content needs a reviewed_by reviewer");
  }
  if (!CREATOR_RIGHTS_STATUSES.includes(rightsStatus)) {
    throw creatorError("invalid_rights_status", `unknown rights status: ${rightsStatus}`);
  }
  const { rows: [content] } = await client.query("SELECT * FROM creator_content WHERE id = $1 AND org_id = $2", [contentId, orgId]);
  if (!content) throw creatorError("creator_content_not_found", "no such creator content in this org");
  await client.query(
    "UPDATE creator_content SET rights_status = $1, reviewed_by = $2, updated_at = now() WHERE id = $3",
    [rightsStatus, reviewedBy.trim(), contentId],
  );
  await walkMachine(client, "creator_content", "creator_content", contentId, "rejected");
  return getCreatorContent(client, orgId, contentId);
}

/**
 * Approved creator content for a product, for PDP display.
 * Approved rows ONLY, with the creator's display name joined, so
 * the UI can label each row honestly as creator content — never
 * as a verified review. A row whose rights were cleared after
 * approval keeps rights_status 'cleared'; the UI must still show
 * the creator label, not a review badge.
 */
export async function listApprovedContentForProduct(client, orgId, storeId, productId) {
  const { rows } = await client.query(
    `SELECT cc.*, c.display_name AS creator_display_name
       FROM creator_content cc JOIN creators c ON c.id = cc.creator_id
      WHERE cc.org_id = $1 AND cc.store_id = $2 AND cc.product_id = $3 AND cc.status = 'approved'
      ORDER BY cc.created_at ASC, cc.id ASC`,
    [orgId, storeId, productId],
  );
  return rows.map((row) => ({
    ...normalizeContent(row),
    creatorDisplayName: row.creator_display_name,
  }));
}

// ---------------------------------------------------------------- payout statements

/**
 * Generate (or regenerate) the payout statement for a creator
 * for [periodStart, periodEnd] (inclusive, by the ORDER's
 * created_at date — the date the attributed sale happened).
 *
 * Amount: the sum, over the creator's linked affiliate's
 * mv_affiliate_orders in the period, of commission_minor where
 * the row is still unpaid (status 'pending') and the commission
 * has been computed. Before summing, every pending row in the
 * period is passed through computeAffiliateCommission (mv.mjs),
 * which computes the commission from the realised margin via
 * computeOrderMargin (analytics.mjs) — the affiliate's own
 * rate_bps, snapshotted at attribution. Rows whose margin is
 * still unknown keep commission_minor NULL and contribute
 * nothing (counted in unknownOrderCount, never guessed).
 * Already-paid rows (status 'paid', set by
 * recordAffiliateCommissionPaid) are EXCLUDED — a statement
 * never double-counts money already paid.
 *
 * Idempotency: UNIQUE(org_id, creator_id, period_start,
 * period_end). Regenerating a DRAFT statement updates its amount
 * in place and returns the same row. Regenerating an ISSUED or
 * PAID statement returns it unchanged — an issued/paid amount
 * is locked and is never rewritten by a regeneration.
 *
 * The returned row carries two computed (not stored) extras:
 * includedOrderCount (paid-excluded, computed commissions
 * summed) and unknownOrderCount (margin still unknown).
 * NO MONEY MOVEMENT: this only writes the statement row.
 */
export async function generatePayoutStatement(client, orgId, creatorId, { periodStart, periodEnd }) {
  validateDate(periodStart);
  validateDate(periodEnd);
  if (periodEnd < periodStart) {
    throw creatorError("invalid_period", "period_end must be on or after period_start");
  }
  const { rows: [creator] } = await client.query("SELECT * FROM creators WHERE id = $1 AND org_id = $2", [creatorId, orgId]);
  if (!creator) throw creatorError("creator_not_found", "no such creator in this org");
  if (!creator.affiliate_ref) {
    throw creatorError("creator_affiliate_not_linked", "this creator has no affiliate link, so there are no affiliate commissions to pay out");
  }
  const affiliate = await assertAffiliateExists(client, orgId, creator.affiliate_ref);
  const { rows: orders } = await client.query(
    `SELECT ao.id AS affiliate_order_id, ao.order_id, ao.status, ao.commission_minor
       FROM mv_affiliate_orders ao JOIN merchant_orders o ON o.id = ao.order_id
      WHERE ao.org_id = $1 AND ao.affiliate_id = $2
        AND (o.created_at::text)::date >= $3::date AND (o.created_at::text)::date <= $4::date
      ORDER BY o.created_at ASC, ao.id ASC`,
    [orgId, affiliate.id, periodStart, periodEnd],
  );
  let amountMinor = 0;
  let includedOrderCount = 0;
  let unknownOrderCount = 0;
  for (const order of orders) {
    if (order.status === "paid") continue; // already paid — never double-counted
    // Reuse the affiliate engine: computes from realised margin
    // when it is complete, leaves commission_minor NULL (and
    // returns { unknown: true }) when it is not.
    const computed = await computeAffiliateCommission(client, orgId, order.order_id);
    if (!computed) continue;
    if (computed.unknown || computed.commission_minor === null || computed.commission_minor === undefined) {
      unknownOrderCount += 1;
      continue;
    }
    amountMinor += Number(computed.commission_minor);
    includedOrderCount += 1;
  }
  const { rows: [existing] } = await client.query(
    "SELECT * FROM creator_payout_statements WHERE org_id = $1 AND creator_id = $2 AND period_start = $3 AND period_end = $4",
    [orgId, creatorId, periodStart, periodEnd],
  );
  if (existing) {
    if (existing.status !== "draft") {
      // Issued/paid amounts are locked: regeneration never rewrites them.
      return { ...normalizeStatement(existing), includedOrderCount, unknownOrderCount };
    }
    const { rows: [updated] } = await client.query(
      "UPDATE creator_payout_statements SET amount_minor = $1, updated_at = now() WHERE id = $2 RETURNING *",
      [amountMinor, existing.id],
    );
    return { ...normalizeStatement(updated), includedOrderCount, unknownOrderCount };
  }
  const { rows: [row] } = await client.query(
    `INSERT INTO creator_payout_statements (org_id, creator_id, period_start, period_end, amount_minor, status)
     VALUES ($1, $2, $3, $4, $5, 'draft') RETURNING *`,
    [orgId, creatorId, periodStart, periodEnd, amountMinor],
  );
  return { ...normalizeStatement(row), includedOrderCount, unknownOrderCount };
}

// Payout statements have no state_transitions rows in 0063: the
// allowed moves are enforced here, explicitly, with the same code
// walkMachine uses for a refused edge.
const STATEMENT_MOVES = { draft: ["issued"], issued: ["paid"], paid: [] };

async function moveStatement(client, orgId, statementId, to) {
  const { rows: [statement] } = await client.query(
    "SELECT * FROM creator_payout_statements WHERE id = $1 AND org_id = $2",
    [statementId, orgId],
  );
  if (!statement) throw creatorError("creator_statement_not_found", "no such payout statement in this org");
  if (statement.status === to) return normalizeStatement(statement);
  if (!STATEMENT_MOVES[statement.status]?.includes(to)) {
    throw creatorError("invalid_transition", `payout statement cannot move from ${statement.status} to ${to}`);
  }
  const { rows: [row] } = await client.query(
    "UPDATE creator_payout_statements SET status = $1, updated_at = now() WHERE id = $2 RETURNING *",
    [to, statementId],
  );
  return normalizeStatement(row);
}

/**
 * Issue a draft statement. Status change ONLY — no money moves,
 * no payout is executed, no provider is called.
 */
export const issuePayoutStatement = (client, orgId, statementId) => moveStatement(client, orgId, statementId, "issued");

/**
 * Mark an issued statement paid. Status change ONLY — this
 * records that the owner paid the creator out-of-band; it does
 * NOT execute a payout, move money, or call any payout provider.
 */
export const markPayoutStatementPaid = (client, orgId, statementId) => moveStatement(client, orgId, statementId, "paid");

export async function getPayoutStatement(client, orgId, statementId) {
  const { rows: [row] } = await client.query(
    "SELECT * FROM creator_payout_statements WHERE id = $1 AND org_id = $2",
    [statementId, orgId],
  );
  return row ? normalizeStatement(row) : null;
}

export async function listPayoutStatements(client, orgId, creatorId, { status = null } = {}) {
  if (status !== null && !PAYOUT_STATEMENT_STATUSES.includes(status)) {
    throw creatorError("invalid_statement_status", `unknown payout statement status: ${status}`);
  }
  const { rows } = await client.query(
    `SELECT * FROM creator_payout_statements WHERE org_id = $1 AND creator_id = $2
       AND ($3::text IS NULL OR status = $3)
     ORDER BY period_start DESC, period_end DESC, id DESC`,
    [orgId, creatorId, status],
  );
  return rows.map(normalizeStatement);
}

/**
 * Totals by statement status, from real statement rows only.
 * outstandingMinor = draft + issued (owed, not yet recorded as
 * paid); paidMinor = recorded as paid; totalMinor = all three.
 * All money is integer minor units.
 */
export async function getCreatorPayoutSummary(client, orgId, creatorId) {
  const { rows: [creator] } = await client.query("SELECT id FROM creators WHERE id = $1 AND org_id = $2", [creatorId, orgId]);
  if (!creator) throw creatorError("creator_not_found", "no such creator in this org");
  const { rows } = await client.query(
    `SELECT status, COUNT(*)::int AS n, COALESCE(SUM(amount_minor), 0)::int AS total
       FROM creator_payout_statements WHERE org_id = $1 AND creator_id = $2 GROUP BY status`,
    [orgId, creatorId],
  );
  const byStatus = { draft: { count: 0, amountMinor: 0 }, issued: { count: 0, amountMinor: 0 }, paid: { count: 0, amountMinor: 0 } };
  for (const row of rows) {
    if (byStatus[row.status]) byStatus[row.status] = { count: row.n, amountMinor: row.total };
  }
  return {
    creatorId,
    byStatus,
    draftMinor: byStatus.draft.amountMinor,
    issuedMinor: byStatus.issued.amountMinor,
    paidMinor: byStatus.paid.amountMinor,
    outstandingMinor: byStatus.draft.amountMinor + byStatus.issued.amountMinor,
    totalMinor: byStatus.draft.amountMinor + byStatus.issued.amountMinor + byStatus.paid.amountMinor,
  };
}
