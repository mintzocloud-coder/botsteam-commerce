// @botsteam-commerce/commerce-core — Wave 0063, CX experience:
// Loyalty + gift cards + store credit + referrals (Blueprint §45/§47/§50).
//
// Money is integer minor units; loyalty points are INTEGERs, never
// money. Balances never go negative (DB CHECK + a code check here).
// Unknowns stay unknown (null + a named reason), never zero/guessed.
//
// - loyalty_programs: one row per (org, store). Machine (walked via
//   state_transitions, entity 'loyalty_programs'): NULL -> draft,
//   draft -> active, active -> paused, paused -> active,
//   active -> archived. Only an ACTIVE program earns/redeems.
// - loyalty_accounts: one row per (org, store, customer). Guests
//   cannot earn: customer_id is NOT NULL, and earn refuses an
//   order with no customer.
// - loyalty_ledger / gift_card_transactions / store_credit_ledger:
//   APPEND-ONLY (DB trigger blocks UPDATE/DELETE). Every points or
//   money move writes its ledger row in the same transaction.
// - gift_cards: ONLY the sha256 hex of the code is stored (same
//   rule as agentic_delegated_tokens.token_hash). The raw code is
//   returned once, by purchaseGiftCard, and never stored or
//   returned again — lookupGiftCardByCode returns balance/status
//   only. A gift card is bought through the test PSP only (the
//   caller charges; this module mints the card, it moves no money).
// - referrals: rewards are LOYALTY POINTS, not affiliate
//   commissions. Affiliate commissions stay margin-based in mv.mjs
//   and are never duplicated here.
//
// Conventions: functions take (client, orgId, ...) first, NEVER
// BEGIN/COMMIT (the caller's transaction); partial isolation via
// SAVEPOINTs; errors are Error objects with a `.code` property.
// assert.rejects tests use (err) => err.code === "..." predicates.

import { createHash, randomBytes } from "node:crypto";
import { z } from "zod";
import { checkMarginFloor } from "./ai-budgets.mjs";
import { getActivePolicy } from "./ai-manager.mjs";
import { walkMachine } from "./ai-manager.mjs";

function loyaltyError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const REFERRAL_CODE_RE = /^[a-z0-9][a-z0-9-]{2,31}$/;
const GIFT_CARD_CODE_RE = /^GC-[0-9a-f]{24}$/;

function requireUuid(value, code, label) {
  if (typeof value !== "string" || !UUID_RE.test(value)) {
    throw loyaltyError(code, `${label} must be a UUID`);
  }
  return value;
}

function requirePositiveInt(value, code, label) {
  if (!Number.isInteger(value) || value <= 0) {
    throw loyaltyError(code, `${label} must be a positive integer`);
  }
  return value;
}

function requireNonNegativeInt(value, code, label) {
  if (!Number.isInteger(value) || value < 0) {
    throw loyaltyError(code, `${label} must be a non-negative integer`);
  }
  return value;
}

// ---- Normalizers (snake_case rows -> camelCase objects) ----

function normalizeProgram(row) {
  if (!row) return row;
  return {
    id: row.id,
    orgId: row.org_id,
    storeId: row.store_id,
    pointsPer1000Minor: Number(row.points_per_1000_minor),
    pointsValueMinor: Number(row.points_value_minor),
    tier1Name: row.tier1_name ?? null,
    tier1MinLifetimePoints: row.tier1_min_lifetime_points ?? null,
    tier2Name: row.tier2_name ?? null,
    tier2MinLifetimePoints: row.tier2_min_lifetime_points ?? null,
    tier3Name: row.tier3_name ?? null,
    tier3MinLifetimePoints: row.tier3_min_lifetime_points ?? null,
    expiryDays: row.expiry_days ?? null,
    status: row.status,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function normalizeAccount(row) {
  if (!row) return row;
  return {
    id: row.id,
    orgId: row.org_id,
    storeId: row.store_id,
    customerId: row.customer_id,
    pointsBalance: Number(row.points_balance),
    lifetimePoints: Number(row.lifetime_points),
    tier: row.tier ?? null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function normalizeLedger(row) {
  if (!row) return row;
  return {
    id: row.id,
    orgId: row.org_id,
    storeId: row.store_id,
    loyaltyAccountId: row.loyalty_account_id,
    kind: row.kind,
    pointsDelta: Number(row.points_delta),
    balanceAfter: Number(row.balance_after),
    reason: row.reason ?? null,
    orderId: row.order_id ?? null,
    expiresAt: row.expires_at ?? null,
    createdAt: row.created_at,
  };
}

// The raw gift-card code is NEVER in a normalized row: only the
// balance, status and metadata. The hash itself is not returned
// either — there is no reason for a caller to see it.
function normalizeGiftCard(row) {
  if (!row) return row;
  return {
    id: row.id,
    orgId: row.org_id,
    storeId: row.store_id,
    initialMinor: Number(row.initial_minor),
    balanceMinor: Number(row.balance_minor),
    currency: row.currency,
    status: row.status,
    purchasedOrderId: row.purchased_order_id ?? null,
    expiresAt: row.expires_at ?? null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function normalizeGiftCardTransaction(row) {
  if (!row) return row;
  return {
    id: row.id,
    orgId: row.org_id,
    storeId: row.store_id,
    giftCardId: row.gift_card_id,
    kind: row.kind,
    amountMinor: Number(row.amount_minor),
    balanceAfter: Number(row.balance_after),
    orderId: row.order_id ?? null,
    createdAt: row.created_at,
  };
}

function normalizeStoreCredit(row) {
  if (!row) return row;
  return {
    id: row.id,
    orgId: row.org_id,
    storeId: row.store_id,
    customerId: row.customer_id,
    kind: row.kind,
    amountMinor: Number(row.amount_minor),
    balanceAfter: Number(row.balance_after),
    reason: row.reason ?? null,
    source: row.source,
    sourceRef: row.source_ref ?? null,
    createdAt: row.created_at,
  };
}

function normalizeReferral(row) {
  if (!row) return row;
  return {
    id: row.id,
    orgId: row.org_id,
    storeId: row.store_id,
    referrerCustomerId: row.referrer_customer_id,
    code: row.code,
    refereeCustomerId: row.referee_customer_id ?? null,
    status: row.status,
    referrerRewardPoints: Number(row.referrer_reward_points),
    refereeRewardPoints: Number(row.referee_reward_points),
    rewardedOrderId: row.rewarded_order_id ?? null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

// ---- Loyalty program ----

const programSchema = z.object({
  storeId: z.string().uuid(),
  pointsPer1000Minor: z.number().int().positive().default(100),
  pointsValueMinor: z.number().int().positive().default(1),
  tier1Name: z.string().min(1).max(100).nullable().optional(),
  tier1MinLifetimePoints: z.number().int().nonnegative().nullable().optional(),
  tier2Name: z.string().min(1).max(100).nullable().optional(),
  tier2MinLifetimePoints: z.number().int().nonnegative().nullable().optional(),
  tier3Name: z.string().min(1).max(100).nullable().optional(),
  tier3MinLifetimePoints: z.number().int().nonnegative().nullable().optional(),
  expiryDays: z.number().int().positive().nullable().optional(),
});

const programPatchSchema = z.object({
  pointsPer1000Minor: z.number().int().positive().optional(),
  pointsValueMinor: z.number().int().positive().optional(),
  tier1Name: z.string().min(1).max(100).nullable().optional(),
  tier1MinLifetimePoints: z.number().int().nonnegative().nullable().optional(),
  tier2Name: z.string().min(1).max(100).nullable().optional(),
  tier2MinLifetimePoints: z.number().int().nonnegative().nullable().optional(),
  tier3Name: z.string().min(1).max(100).nullable().optional(),
  tier3MinLifetimePoints: z.number().int().nonnegative().nullable().optional(),
  expiryDays: z.number().int().positive().nullable().optional(),
}).refine((patch) => Object.keys(patch).length > 0, { message: "at least one field must be updated" });

/** The program for a store, or null when none exists. */
export async function getLoyaltyProgram(client, orgId, storeId) {
  requireUuid(orgId, "invalid_org_id", "orgId");
  requireUuid(storeId, "invalid_store_id", "storeId");
  const { rows: [row] } = await client.query(
    "SELECT * FROM loyalty_programs WHERE org_id = $1 AND store_id = $2",
    [orgId, storeId],
  );
  return normalizeProgram(row ?? null);
}

/** Create the (draft) program for a store. One row per (org, store): a second create returns the existing row's conflict as a coded error. */
export async function createLoyaltyProgram(client, orgId, input) {
  requireUuid(orgId, "invalid_org_id", "orgId");
  const parsed = programSchema.parse(input);
  await client.query("SAVEPOINT cx_loyalty_create_program");
  try {
    const { rows: [row] } = await client.query(
      `INSERT INTO loyalty_programs
         (org_id, store_id, points_per_1000_minor, points_value_minor,
          tier1_name, tier1_min_lifetime_points, tier2_name, tier2_min_lifetime_points,
          tier3_name, tier3_min_lifetime_points, expiry_days, status)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, 'draft')
       RETURNING *`,
      [
        orgId, parsed.storeId, parsed.pointsPer1000Minor, parsed.pointsValueMinor,
        parsed.tier1Name ?? null, parsed.tier1MinLifetimePoints ?? null,
        parsed.tier2Name ?? null, parsed.tier2MinLifetimePoints ?? null,
        parsed.tier3Name ?? null, parsed.tier3MinLifetimePoints ?? null,
        parsed.expiryDays ?? null,
      ],
    );
    await client.query("RELEASE SAVEPOINT cx_loyalty_create_program");
    return normalizeProgram(row);
  } catch (err) {
    await client.query("ROLLBACK TO SAVEPOINT cx_loyalty_create_program");
    await client.query("RELEASE SAVEPOINT cx_loyalty_create_program");
    if (err.code === "23505") throw loyaltyError("loyalty_program_exists", "a loyalty program already exists for this store");
    throw err;
  }
}

/** Update a program's config (not its status — use the machine walkers). An archived program cannot be edited. */
export async function updateLoyaltyProgram(client, orgId, storeId, patch) {
  requireUuid(orgId, "invalid_org_id", "orgId");
  requireUuid(storeId, "invalid_store_id", "storeId");
  const parsed = programPatchSchema.parse(patch);
  const program = await getLoyaltyProgram(client, orgId, storeId);
  if (!program) throw loyaltyError("loyalty_program_not_found", "no loyalty program for this store");
  if (program.status === "archived") throw loyaltyError("loyalty_program_archived", "an archived loyalty program cannot be edited");
  const sets = [];
  const params = [orgId, storeId];
  const columns = {
    pointsPer1000Minor: "points_per_1000_minor",
    pointsValueMinor: "points_value_minor",
    tier1Name: "tier1_name",
    tier1MinLifetimePoints: "tier1_min_lifetime_points",
    tier2Name: "tier2_name",
    tier2MinLifetimePoints: "tier2_min_lifetime_points",
    tier3Name: "tier3_name",
    tier3MinLifetimePoints: "tier3_min_lifetime_points",
    expiryDays: "expiry_days",
  };
  for (const [key, column] of Object.entries(columns)) {
    if (parsed[key] !== undefined) {
      params.push(parsed[key] ?? null);
      sets.push(`${column} = $${params.length}`);
    }
  }
  const { rows: [row] } = await client.query(
    `UPDATE loyalty_programs SET ${sets.join(", ")}, updated_at = now()
      WHERE org_id = $1 AND store_id = $2 RETURNING *`,
    params,
  );
  return normalizeProgram(row);
}

/** Walk the program machine. Each walker throws `invalid_transition` (via walkMachine) for an illegal edge. */
export async function activateLoyaltyProgram(client, orgId, storeId) {
  const program = await getLoyaltyProgram(client, orgId, storeId);
  if (!program) throw loyaltyError("loyalty_program_not_found", "no loyalty program for this store");
  await walkMachine(client, "loyalty_programs", "loyalty_programs", program.id, "active");
  return getLoyaltyProgram(client, orgId, storeId);
}

export async function pauseLoyaltyProgram(client, orgId, storeId) {
  const program = await getLoyaltyProgram(client, orgId, storeId);
  if (!program) throw loyaltyError("loyalty_program_not_found", "no loyalty program for this store");
  await walkMachine(client, "loyalty_programs", "loyalty_programs", program.id, "paused");
  return getLoyaltyProgram(client, orgId, storeId);
}

export async function archiveLoyaltyProgram(client, orgId, storeId) {
  const program = await getLoyaltyProgram(client, orgId, storeId);
  if (!program) throw loyaltyError("loyalty_program_not_found", "no loyalty program for this store");
  await walkMachine(client, "loyalty_programs", "loyalty_programs", program.id, "archived");
  return getLoyaltyProgram(client, orgId, storeId);
}

// ---- Tiers (pure) ----

/**
 * The highest tier whose lifetime-points minimum is met, else null
 * (base — no tier). A tier with a NULL minimum or a NULL name is
 * unused and skipped. Pure: no I/O, safe to call anywhere.
 */
export function computeTier(program, lifetimePoints) {
  if (!program || !Number.isInteger(lifetimePoints) || lifetimePoints < 0) return null;
  const tiers = [
    { name: program.tier3Name ?? program.tier3_name ?? null, min: program.tier3MinLifetimePoints ?? program.tier3_min_lifetime_points ?? null },
    { name: program.tier2Name ?? program.tier2_name ?? null, min: program.tier2MinLifetimePoints ?? program.tier2_min_lifetime_points ?? null },
    { name: program.tier1Name ?? program.tier1_name ?? null, min: program.tier1MinLifetimePoints ?? program.tier1_min_lifetime_points ?? null },
  ];
  for (const tier of tiers) {
    if (tier.min !== null && tier.min !== undefined && tier.name !== null && tier.name !== undefined && lifetimePoints >= Number(tier.min)) {
      return tier.name;
    }
  }
  return null;
}

// ---- Loyalty accounts + ledger ----

/** One customer's loyalty account for a store, or null. */
export async function getLoyaltyAccount(client, orgId, storeId, customerId) {
  requireUuid(orgId, "invalid_org_id", "orgId");
  requireUuid(storeId, "invalid_store_id", "storeId");
  requireUuid(customerId, "invalid_customer_id", "customerId");
  const { rows: [row] } = await client.query(
    "SELECT * FROM loyalty_accounts WHERE org_id = $1 AND store_id = $2 AND customer_id = $3",
    [orgId, storeId, customerId],
  );
  return normalizeAccount(row ?? null);
}

async function getOrCreateLoyaltyAccount(client, orgId, storeId, customerId) {
  const { rows: [locked] } = await client.query(
    "SELECT * FROM loyalty_accounts WHERE org_id = $1 AND store_id = $2 AND customer_id = $3 FOR UPDATE",
    [orgId, storeId, customerId],
  );
  if (locked) return normalizeAccount(locked);
  const { rows: [row] } = await client.query(
    `INSERT INTO loyalty_accounts (org_id, store_id, customer_id, points_balance, lifetime_points, tier)
     VALUES ($1, $2, $3, 0, 0, NULL) RETURNING *`,
    [orgId, storeId, customerId],
  );
  return normalizeAccount(row);
}

/**
 * Credit points to an account (earn path): creates the account
 * row on first credit, appends the ledger row, recomputes the
 * tier from lifetime points. The caller owns the reason/kind and
 * any idempotency check — this helper always writes.
 */
async function creditLoyaltyPoints(client, program, customerId, points, { kind = "earn", reason, orderId = null }) {
  const account = await getOrCreateLoyaltyAccount(client, program.orgId, program.storeId, customerId);
  const newBalance = account.pointsBalance + points;
  const newLifetime = account.lifetimePoints + points;
  const tier = computeTier(program, newLifetime);
  const expiresAt = program.expiryDays
    ? new Date(Date.now() + program.expiryDays * 86400e3).toISOString()
    : null;
  const { rows: [updated] } = await client.query(
    `UPDATE loyalty_accounts SET points_balance = $1, lifetime_points = $2, tier = $3, updated_at = now()
      WHERE id = $4 RETURNING *`,
    [newBalance, newLifetime, tier, account.id],
  );
  const { rows: [ledger] } = await client.query(
    `INSERT INTO loyalty_ledger (org_id, store_id, loyalty_account_id, kind, points_delta, balance_after, reason, order_id, expires_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) RETURNING *`,
    [program.orgId, program.storeId, account.id, kind, points, newBalance, reason, orderId, expiresAt],
  );
  return { account: normalizeAccount(updated), ledger: normalizeLedger(ledger) };
}

/** The account's ledger rows, newest first. */
export async function listLoyaltyLedger(client, orgId, storeId, customerId, { limit = 100 } = {}) {
  const account = await getLoyaltyAccount(client, orgId, storeId, customerId);
  if (!account) return [];
  const { rows } = await client.query(
    "SELECT * FROM loyalty_ledger WHERE loyalty_account_id = $1 ORDER BY created_at DESC, id DESC LIMIT $2",
    [account.id, Number.isInteger(limit) && limit > 0 ? Math.min(limit, 500) : 100],
  );
  return rows.map(normalizeLedger);
}

async function loadOrderForLoyalty(client, orgId, orderId) {
  requireUuid(orderId, "invalid_order_id", "orderId");
  const { rows: [order] } = await client.query(
    `SELECT o.id, o.store_id, o.customer_id, o.status, o.total_minor, o.currency, o.created_at
       FROM merchant_orders o JOIN stores s ON s.id = o.store_id
      WHERE o.id = $1 AND s.org_id = $2`,
    [orderId, orgId],
  );
  return order ?? null;
}

function requireActiveProgram(program) {
  if (!program || program.status !== "active") {
    throw loyaltyError("loyalty_program_not_active", "no active loyalty program for this store — earning and redemption are paused");
  }
  return program;
}

/**
 * Earn points for a PAID order only (an unpaid order throws
 * `order_not_paid`). points = floor(order total minor *
 * points_per_1000_minor / 1000). IDEMPOTENT: an earn ledger row
 * already recorded for this order (reason 'order_purchase') is
 * returned without double-crediting.
 */
export async function earnPointsForOrder(client, orgId, storeId, orderId) {
  requireUuid(orgId, "invalid_org_id", "orgId");
  requireUuid(storeId, "invalid_store_id", "storeId");
  const order = await loadOrderForLoyalty(client, orgId, orderId);
  if (!order) throw loyaltyError("order_not_found", "no such order in this org");
  if (order.store_id !== storeId) throw loyaltyError("order_not_found", "no such order in this store");
  if (order.status !== "paid") throw loyaltyError("order_not_paid", `only a paid order earns points (this order is ${order.status})`);
  if (!order.customer_id) throw loyaltyError("order_has_no_customer", "a guest order with no customer cannot earn points");
  const program = requireActiveProgram(await getLoyaltyProgram(client, orgId, storeId));
  const { rows: [existing] } = await client.query(
    `SELECT * FROM loyalty_ledger
      WHERE org_id = $1 AND order_id = $2 AND kind = 'earn' AND reason = 'order_purchase'`,
    [orgId, orderId],
  );
  if (existing) {
    const account = await getLoyaltyAccount(client, orgId, storeId, order.customer_id);
    return {
      alreadyEarned: true,
      account,
      ledger: normalizeLedger(existing),
      pointsEarned: Number(existing.points_delta),
      tier: account?.tier ?? null,
    };
  }
  const pointsEarned = Math.floor((Number(order.total_minor) * program.pointsPer1000Minor) / 1000);
  if (pointsEarned <= 0) {
    const account = await getLoyaltyAccount(client, orgId, storeId, order.customer_id);
    return { alreadyEarned: false, account, ledger: null, pointsEarned: 0, tier: account?.tier ?? null, reason: "order total earns no points at this program rate" };
  }
  const { account, ledger } = await creditLoyaltyPoints(client, program, order.customer_id, pointsEarned, {
    kind: "earn",
    reason: "order_purchase",
    orderId,
  });
  return { alreadyEarned: false, account, ledger, pointsEarned, tier: account.tier };
}

// ---- Margin-floor check for a points redemption ----

// Returns { checked, passes, floorPriceMinor, costMinor, reason }.
// checked=false means the floor could not be determined (no cost
// data, or no authority policy defining a floor) — the caller
// decides: redeemPointsForDiscount proceeds and records the
// reason, never a guessed floor.
async function checkRedemptionFloor(client, orgId, { variantId = null, costMinor = null, discountedTotalMinor }) {
  if (variantId !== null) {
    const policy = await getActivePolicy(client, orgId);
    if (!policy) {
      return { checked: false, passes: null, floorPriceMinor: null, costMinor: null, reason: "no active authority policy — no margin floor is defined" };
    }
    const check = await checkMarginFloor(client, orgId, { variantId, priceMinor: discountedTotalMinor });
    if (check.passes === null) {
      return { checked: false, passes: null, floorPriceMinor: null, costMinor: null, reason: check.reason };
    }
    return { checked: true, passes: check.passes, floorPriceMinor: check.floorPriceMinor, costMinor: check.costMinor, reason: null };
  }
  if (costMinor !== null) {
    const policy = await getActivePolicy(client, orgId);
    if (!policy) {
      return { checked: false, passes: null, floorPriceMinor: null, costMinor, reason: "no active authority policy — no margin floor is defined" };
    }
    const floorPriceMinor = Math.ceil((costMinor * (10000 + policy.marginFloorBps)) / 10000);
    return { checked: true, passes: discountedTotalMinor >= floorPriceMinor, floorPriceMinor, costMinor, reason: null };
  }
  return { checked: false, passes: null, floorPriceMinor: null, costMinor: null, reason: "no cost data for this order — the margin floor cannot be checked" };
}

/**
 * Redeem points for a discount.
 *
 * options: { orderTotalMinor, costMinor, variantId, orderId, reason }.
 * - discountMinor = pointsRedeemed * points_value_minor. When an
 *   order total is given, redemption is capped so the discount
 *   never exceeds the total (only whole points are redeemed, so
 *   the discount can land just under the total, never over it).
 * - the margin floor is checked whenever it CAN be checked
 *   (variantId via checkMarginFloor, or costMinor against the
 *   active policy): a discount that would break the floor throws
 *   `margin_floor_violated`; an uncheckable floor throws
 *   `margin_floor_unknown` only when the caller supplied cost
 *   data but no floor could be derived from it — with no cost
 *   data at all the check is recorded as unchecked, never guessed.
 * - never allows a negative balance (DB CHECK + the check here).
 */
export async function redeemPointsForDiscount(client, orgId, storeId, customerId, points, options = {}) {
  requireUuid(orgId, "invalid_org_id", "orgId");
  requireUuid(storeId, "invalid_store_id", "storeId");
  requireUuid(customerId, "invalid_customer_id", "customerId");
  requirePositiveInt(points, "invalid_points", "points");
  const { orderTotalMinor = null, costMinor = null, variantId = null, orderId = null, reason = "checkout_discount" } = options;
  if (orderTotalMinor !== null) requireNonNegativeInt(orderTotalMinor, "invalid_order_total", "orderTotalMinor");
  if (costMinor !== null) requireNonNegativeInt(costMinor, "invalid_cost", "costMinor");
  const program = requireActiveProgram(await getLoyaltyProgram(client, orgId, storeId));
  const { rows: [locked] } = await client.query(
    "SELECT * FROM loyalty_accounts WHERE org_id = $1 AND store_id = $2 AND customer_id = $3 FOR UPDATE",
    [orgId, storeId, customerId],
  );
  if (!locked) throw loyaltyError("insufficient_points", "this customer has no loyalty points to redeem");
  const balance = Number(locked.points_balance);
  if (balance < points) {
    throw loyaltyError("insufficient_points", `cannot redeem ${points} points with a balance of ${balance}`);
  }
  let pointsRedeemed = points;
  if (orderTotalMinor !== null) {
    const maxPoints = Math.floor(orderTotalMinor / program.pointsValueMinor);
    if (maxPoints <= 0) {
      throw loyaltyError("discount_exceeds_order_total", "the order total is smaller than the value of one point — no points discount can apply");
    }
    pointsRedeemed = Math.min(points, maxPoints);
  }
  const discountMinor = pointsRedeemed * program.pointsValueMinor;
  let marginFloor = { checked: false, passes: null, floorPriceMinor: null, costMinor: costMinor ?? null, reason: "no order total given — the floor cannot be checked against a discounted total" };
  if (orderTotalMinor !== null) {
    marginFloor = await checkRedemptionFloor(client, orgId, {
      variantId,
      costMinor,
      discountedTotalMinor: orderTotalMinor - discountMinor,
    });
    if (marginFloor.checked && !marginFloor.passes) {
      throw loyaltyError(
        "margin_floor_violated",
        `redeeming ${pointsRedeemed} points (discount ${discountMinor}) would take the order to ${orderTotalMinor - discountMinor}, below the margin floor ${marginFloor.floorPriceMinor} (cost ${marginFloor.costMinor})`,
      );
    }
  }
  const newBalance = balance - pointsRedeemed;
  const { rows: [updated] } = await client.query(
    `UPDATE loyalty_accounts SET points_balance = $1, updated_at = now() WHERE id = $2 RETURNING *`,
    [newBalance, locked.id],
  );
  const { rows: [ledger] } = await client.query(
    `INSERT INTO loyalty_ledger (org_id, store_id, loyalty_account_id, kind, points_delta, balance_after, reason, order_id, expires_at)
     VALUES ($1, $2, $3, 'redeem', $4, $5, $6, $7, NULL) RETURNING *`,
    [orgId, storeId, locked.id, -pointsRedeemed, newBalance, reason, orderId],
  );
  return {
    discountMinor,
    pointsRedeemed,
    pointsRequested: points,
    pointsBalance: Number(updated.points_balance),
    pointsValueMinor: program.pointsValueMinor,
    account: normalizeAccount(updated),
    ledger: normalizeLedger(ledger),
    marginFloor,
  };
}

// ---- Gift cards ----

const purchaseGiftCardSchema = z.object({
  amountMinor: z.number().int().positive(),
  currency: z.string().length(3),
  buyerCustomerId: z.string().uuid().nullable().optional(),
  orderId: z.string().uuid().nullable().optional(),
  expiresAt: z.string().nullable().optional(),
});

function hashGiftCardCode(code) {
  return createHash("sha256").update(code).digest("hex");
}

function mintGiftCardCode() {
  return `GC-${randomBytes(12).toString("hex")}`;
}

async function findGiftCardByHash(client, orgId, codeHash, { forUpdate = false } = {}) {
  const { rows: [row] } = await client.query(
    `SELECT * FROM gift_cards WHERE org_id = $1 AND code_hash = $2${forUpdate ? " FOR UPDATE" : ""}`,
    [orgId, codeHash],
  );
  return row ?? null;
}

/**
 * Mint a gift card. The raw code is returned ONCE, in this call's
 * result — it is never stored (only its sha256 hex is) and no
 * later function returns it. Charging the buyer is the caller's
 * job, through the TEST PSP only; this function moves no money.
 */
export async function purchaseGiftCard(client, orgId, storeId, input) {
  requireUuid(orgId, "invalid_org_id", "orgId");
  requireUuid(storeId, "invalid_store_id", "storeId");
  const parsed = purchaseGiftCardSchema.parse(input);
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const code = mintGiftCardCode();
    const codeHash = hashGiftCardCode(code);
    await client.query("SAVEPOINT cx_loyalty_gift_card");
    try {
      const { rows: [card] } = await client.query(
        `INSERT INTO gift_cards (org_id, store_id, code_hash, initial_minor, balance_minor, currency, status, purchased_order_id, expires_at)
         VALUES ($1, $2, $3, $4, $4, $5, 'active', $6, $7) RETURNING *`,
        [orgId, storeId, codeHash, parsed.amountMinor, parsed.currency, parsed.orderId ?? null, parsed.expiresAt ?? null],
      );
      const { rows: [tx] } = await client.query(
        `INSERT INTO gift_card_transactions (org_id, store_id, gift_card_id, kind, amount_minor, balance_after, order_id)
         VALUES ($1, $2, $3, 'purchase', $4, $4, $5) RETURNING *`,
        [orgId, storeId, card.id, parsed.amountMinor, parsed.orderId ?? null],
      );
      await client.query("RELEASE SAVEPOINT cx_loyalty_gift_card");
      return { giftCard: normalizeGiftCard(card), transaction: normalizeGiftCardTransaction(tx), code };
    } catch (err) {
      await client.query("ROLLBACK TO SAVEPOINT cx_loyalty_gift_card");
      await client.query("RELEASE SAVEPOINT cx_loyalty_gift_card");
      if (err.code === "23505") continue; // code-hash collision: mint again
      throw err;
    }
  }
  throw loyaltyError("gift_card_code_collision", "could not mint a unique gift card code");
}

/**
 * Look a card up by its raw code. Returns balance/status only —
 * the raw code was never stored and is never returned. Unknown
 * codes throw `gift_card_not_found` (no existence leak beyond
 * that code).
 */
export async function lookupGiftCardByCode(client, orgId, code) {
  requireUuid(orgId, "invalid_org_id", "orgId");
  if (typeof code !== "string" || !GIFT_CARD_CODE_RE.test(code)) {
    throw loyaltyError("gift_card_not_found", "no gift card matches this code");
  }
  const row = await findGiftCardByHash(client, orgId, hashGiftCardCode(code));
  if (!row) throw loyaltyError("gift_card_not_found", "no gift card matches this code");
  const card = normalizeGiftCard(row);
  return {
    ...card,
    isExpired: card.expiresAt !== null && new Date(card.expiresAt) <= new Date(),
  };
}

/** The card's transaction history, newest first. */
export async function listGiftCardTransactions(client, orgId, giftCardId, { limit = 100 } = {}) {
  const { rows } = await client.query(
    "SELECT * FROM gift_card_transactions WHERE org_id = $1 AND gift_card_id = $2 ORDER BY created_at DESC, id DESC LIMIT $3",
    [orgId, giftCardId, Number.isInteger(limit) && limit > 0 ? Math.min(limit, 500) : 100],
  );
  return rows.map(normalizeGiftCardTransaction);
}

/**
 * Redeem part or all of a card against an order. Partial
 * redemption is allowed (amount <= balance); the status walks
 * active -> redeemed when the balance hits 0. IDEMPOTENT per
 * order for an exact retry (same amount): a redeem transaction
 * already recorded for this card + order with the same amount is
 * returned without spending twice.
 */
export async function redeemGiftCard(client, orgId, code, orderId, amountMinor) {
  requireUuid(orgId, "invalid_org_id", "orgId");
  requireUuid(orderId, "invalid_order_id", "orderId");
  requirePositiveInt(amountMinor, "invalid_amount", "amountMinor");
  if (typeof code !== "string" || !GIFT_CARD_CODE_RE.test(code)) {
    throw loyaltyError("gift_card_not_found", "no gift card matches this code");
  }
  const row = await findGiftCardByHash(client, orgId, hashGiftCardCode(code), { forUpdate: true });
  if (!row) throw loyaltyError("gift_card_not_found", "no gift card matches this code");
  // Idempotent per order, for an EXACT retry only (same amount):
  // a redeem transaction already recorded for this card + order
  // with the same amount is returned without spending twice. A
  // different amount falls through to the normal checks below,
  // which refuse honestly (e.g. a drained card is 'redeemed').
  const { rows: [existing] } = await client.query(
    "SELECT * FROM gift_card_transactions WHERE org_id = $1 AND gift_card_id = $2 AND order_id = $3 AND kind = 'redeem' AND amount_minor = $4",
    [orgId, row.id, orderId, -amountMinor],
  );
  if (existing) {
    return {
      alreadyRedeemed: true,
      giftCard: normalizeGiftCard(row),
      transaction: normalizeGiftCardTransaction(existing),
      amountRedeemedMinor: Number(existing.amount_minor) * -1,
      balanceMinor: Number(existing.balance_after),
    };
  }
  if (row.status !== "active") throw loyaltyError("gift_card_not_active", `this gift card is ${row.status} and cannot be redeemed`);
  if (row.expires_at !== null && new Date(row.expires_at) <= new Date()) {
    throw loyaltyError("gift_card_expired", "this gift card has expired");
  }
  const order = await loadOrderForLoyalty(client, orgId, orderId);
  if (!order) throw loyaltyError("order_not_found", "no such order in this org");
  if (row.currency !== order.currency) {
    throw loyaltyError("gift_card_currency_mismatch", `this gift card is ${row.currency} but the order is ${order.currency}`);
  }
  const balance = Number(row.balance_minor);
  if (amountMinor > balance) {
    throw loyaltyError("gift_card_insufficient_balance", `cannot redeem ${amountMinor} from a gift card balance of ${balance}`);
  }
  const newBalance = balance - amountMinor;
  const newStatus = newBalance === 0 ? "redeemed" : "active";
  const { rows: [updated] } = await client.query(
    "UPDATE gift_cards SET balance_minor = $1, status = $2, updated_at = now() WHERE id = $3 RETURNING *",
    [newBalance, newStatus, row.id],
  );
  const { rows: [tx] } = await client.query(
    `INSERT INTO gift_card_transactions (org_id, store_id, gift_card_id, kind, amount_minor, balance_after, order_id)
     VALUES ($1, $2, $3, 'redeem', $4, $5, $6) RETURNING *`,
    [orgId, row.store_id, row.id, -amountMinor, newBalance, orderId],
  );
  return {
    alreadyRedeemed: false,
    giftCard: normalizeGiftCard(updated),
    transaction: normalizeGiftCardTransaction(tx),
    amountRedeemedMinor: amountMinor,
    balanceMinor: newBalance,
  };
}

/**
 * Refund-to-card for a cancelled gift-card order: restores
 * amountMinor to the card's balance (never above its initial
 * value) with a kind='refund' transaction. Only for an ACTIVE
 * card — a fully-redeemed card cannot be refunded back to life
 * (its status machine has no redeemed -> active edge), and a
 * voided/expired card cannot be refunded either. No new money
 * movement: this is the bookkeeping half of the existing refund
 * flow (issueRefund), which moves the buyer's money.
 */
export async function refundGiftCard(client, orgId, code, { orderId = null, amountMinor }) {
  requireUuid(orgId, "invalid_org_id", "orgId");
  requirePositiveInt(amountMinor, "invalid_amount", "amountMinor");
  if (orderId !== null) requireUuid(orderId, "invalid_order_id", "orderId");
  if (typeof code !== "string" || !GIFT_CARD_CODE_RE.test(code)) {
    throw loyaltyError("gift_card_not_found", "no gift card matches this code");
  }
  const row = await findGiftCardByHash(client, orgId, hashGiftCardCode(code), { forUpdate: true });
  if (!row) throw loyaltyError("gift_card_not_found", "no gift card matches this code");
  if (row.status !== "active") throw loyaltyError("gift_card_not_refundable", `a ${row.status} gift card cannot be refunded to`);
  const newBalance = Number(row.balance_minor) + amountMinor;
  if (newBalance > Number(row.initial_minor)) {
    throw loyaltyError("gift_card_refund_exceeds_initial", `refunding ${amountMinor} would take the balance to ${newBalance}, above the card's initial ${row.initial_minor}`);
  }
  const { rows: [updated] } = await client.query(
    "UPDATE gift_cards SET balance_minor = $1, updated_at = now() WHERE id = $2 RETURNING *",
    [newBalance, row.id],
  );
  const { rows: [tx] } = await client.query(
    `INSERT INTO gift_card_transactions (org_id, store_id, gift_card_id, kind, amount_minor, balance_after, order_id)
     VALUES ($1, $2, $3, 'refund', $4, $5, $6) RETURNING *`,
    [orgId, row.store_id, row.id, amountMinor, newBalance, orderId],
  );
  return { giftCard: normalizeGiftCard(updated), transaction: normalizeGiftCardTransaction(tx), amountRefundedMinor: amountMinor, balanceMinor: newBalance };
}

/** Walk a card active -> expired (machine edge). */
export async function expireGiftCard(client, orgId, giftCardId) {
  requireUuid(giftCardId, "invalid_gift_card_id", "giftCardId");
  const { rows: [row] } = await client.query("SELECT id FROM gift_cards WHERE org_id = $1 AND id = $2", [orgId, giftCardId]);
  if (!row) throw loyaltyError("gift_card_not_found", "no such gift card in this org");
  await walkMachine(client, "gift_cards", "gift_cards", giftCardId, "expired");
  const { rows: [updated] } = await client.query("SELECT * FROM gift_cards WHERE id = $1", [giftCardId]);
  return normalizeGiftCard(updated);
}

/** Walk a card active -> voided (machine edge). */
export async function voidGiftCard(client, orgId, giftCardId) {
  requireUuid(giftCardId, "invalid_gift_card_id", "giftCardId");
  const { rows: [row] } = await client.query("SELECT id FROM gift_cards WHERE org_id = $1 AND id = $2", [orgId, giftCardId]);
  if (!row) throw loyaltyError("gift_card_not_found", "no such gift card in this org");
  await walkMachine(client, "gift_cards", "gift_cards", giftCardId, "voided");
  const { rows: [updated] } = await client.query("SELECT * FROM gift_cards WHERE id = $1", [giftCardId]);
  return normalizeGiftCard(updated);
}

// ---- Store credit ----

const STORE_CREDIT_SOURCES = ["return", "loyalty", "manual"];

/**
 * The customer's store-credit balance: the latest ledger row's
 * balance_after, or 0 when no credit row exists — never null,
 * never guessed from a sum.
 */
export async function getStoreCreditBalance(client, orgId, storeId, customerId) {
  requireUuid(orgId, "invalid_org_id", "orgId");
  requireUuid(storeId, "invalid_store_id", "storeId");
  requireUuid(customerId, "invalid_customer_id", "customerId");
  const { rows: [row] } = await client.query(
    `SELECT balance_after FROM store_credit_ledger
      WHERE org_id = $1 AND store_id = $2 AND customer_id = $3
      ORDER BY created_at DESC, id DESC LIMIT 1`,
    [orgId, storeId, customerId],
  );
  return row ? Number(row.balance_after) : 0;
}

/** The customer's store-credit ledger rows, newest first. */
export async function listStoreCreditLedger(client, orgId, storeId, customerId, { limit = 100 } = {}) {
  const { rows } = await client.query(
    `SELECT * FROM store_credit_ledger WHERE org_id = $1 AND store_id = $2 AND customer_id = $3
      ORDER BY created_at DESC, id DESC LIMIT $4`,
    [orgId, storeId, customerId, Number.isInteger(limit) && limit > 0 ? Math.min(limit, 500) : 100],
  );
  return rows.map(normalizeStoreCredit);
}

/** Grant store credit. source is 'return' | 'loyalty' | 'manual'; sourceRef is the originating row id (or a manual ref). */
export async function grantStoreCredit(client, orgId, storeId, customerId, amountMinor, source, sourceRef = null, { reason = null } = {}) {
  requireUuid(orgId, "invalid_org_id", "orgId");
  requireUuid(storeId, "invalid_store_id", "storeId");
  requireUuid(customerId, "invalid_customer_id", "customerId");
  requirePositiveInt(amountMinor, "invalid_amount", "amountMinor");
  if (!STORE_CREDIT_SOURCES.includes(source)) {
    throw loyaltyError("invalid_store_credit_source", `source must be one of ${STORE_CREDIT_SOURCES.join(", ")}`);
  }
  const previous = await getStoreCreditBalance(client, orgId, storeId, customerId);
  const balanceAfter = previous + amountMinor;
  const { rows: [row] } = await client.query(
    `INSERT INTO store_credit_ledger (org_id, store_id, customer_id, kind, amount_minor, balance_after, reason, source, source_ref)
     VALUES ($1, $2, $3, 'grant', $4, $5, $6, $7, $8) RETURNING *`,
    [orgId, storeId, customerId, amountMinor, balanceAfter, reason, source, sourceRef],
  );
  return { ledger: normalizeStoreCredit(row), amountMinor, balanceAfter, previousBalance: previous };
}

/**
 * Spend store credit. Refuses with `insufficient_store_credit`
 * when the balance is short. When orderId is given, the spend is
 * idempotent per order for an exact retry (a spend row with
 * reason `checkout:<orderId>` and the same amount already
 * recorded is returned, not spent twice) — the checkout hook
 * relies on this.
 */
export async function spendStoreCredit(client, orgId, storeId, customerId, amountMinor, orderId = null, { reason = null } = {}) {
  requireUuid(orgId, "invalid_org_id", "orgId");
  requireUuid(storeId, "invalid_store_id", "storeId");
  requireUuid(customerId, "invalid_customer_id", "customerId");
  requirePositiveInt(amountMinor, "invalid_amount", "amountMinor");
  if (orderId !== null) requireUuid(orderId, "invalid_order_id", "orderId");
  const checkoutReason = orderId !== null ? `checkout:${orderId}` : null;
  if (checkoutReason !== null) {
    // Idempotent per order, for an EXACT retry only (same amount).
    const { rows: [existing] } = await client.query(
      `SELECT * FROM store_credit_ledger
        WHERE org_id = $1 AND store_id = $2 AND customer_id = $3 AND kind = 'spend' AND reason = $4 AND amount_minor = $5`,
      [orgId, storeId, customerId, checkoutReason, -amountMinor],
    );
    if (existing) {
      return {
        alreadySpent: true,
        ledger: normalizeStoreCredit(existing),
        amountMinor: Number(existing.amount_minor) * -1,
        balanceAfter: Number(existing.balance_after),
      };
    }
  }
  const previous = await getStoreCreditBalance(client, orgId, storeId, customerId);
  if (amountMinor > previous) {
    throw loyaltyError("insufficient_store_credit", `cannot spend ${amountMinor} from a store-credit balance of ${previous}`);
  }
  const balanceAfter = previous - amountMinor;
  const { rows: [row] } = await client.query(
    `INSERT INTO store_credit_ledger (org_id, store_id, customer_id, kind, amount_minor, balance_after, reason, source, source_ref)
     VALUES ($1, $2, $3, 'spend', $4, $5, $6, 'manual', $7) RETURNING *`,
    [orgId, storeId, customerId, -amountMinor, balanceAfter, reason ?? checkoutReason, orderId],
  );
  return { alreadySpent: false, ledger: normalizeStoreCredit(row), amountMinor, balanceAfter, previousBalance: previous };
}

/**
 * Grant store credit for an owner-approved return (the "return
 * → store credit" option in the returns flow). Validates the
 * return is approved (approved / received / completed — approved
 * or further along); anything earlier throws
 * `return_not_approved`. IDEMPOTENT per return: a grant already
 * recorded with source 'return' + source_ref = the return id is
 * returned without granting twice.
 */
export async function grantStoreCreditForReturn(client, orgId, returnRequestId, amountMinor, { reason = null } = {}) {
  requireUuid(orgId, "invalid_org_id", "orgId");
  requireUuid(returnRequestId, "invalid_return_id", "returnRequestId");
  requirePositiveInt(amountMinor, "invalid_amount", "amountMinor");
  const { rows: [ret] } = await client.query(
    `SELECT rr.id, rr.status, o.store_id, o.customer_id
       FROM return_requests rr
       JOIN merchant_orders o ON o.id = rr.order_id
       JOIN stores s ON s.id = o.store_id
      WHERE rr.id = $1 AND s.org_id = $2`,
    [returnRequestId, orgId],
  );
  if (!ret) throw loyaltyError("return_not_found", "no such return request in this org");
  if (!["approved", "received", "completed"].includes(ret.status)) {
    throw loyaltyError("return_not_approved", `store credit can only be granted for an approved return (this return is ${ret.status})`);
  }
  if (!ret.customer_id) throw loyaltyError("return_has_no_customer", "this return's order has no customer to credit");
  const { rows: [existing] } = await client.query(
    `SELECT * FROM store_credit_ledger
      WHERE org_id = $1 AND store_id = $2 AND customer_id = $3 AND kind = 'grant' AND source = 'return' AND source_ref = $4`,
    [orgId, ret.store_id, ret.customer_id, returnRequestId],
  );
  if (existing) {
    return { alreadyGranted: true, ledger: normalizeStoreCredit(existing), amountMinor: Number(existing.amount_minor), balanceAfter: Number(existing.balance_after) };
  }
  const granted = await grantStoreCredit(client, orgId, ret.store_id, ret.customer_id, amountMinor, "return", returnRequestId, { reason });
  return { alreadyGranted: false, ...granted };
}

// ---- Referrals ----

function mintReferralCode() {
  return `ref-${randomBytes(8).toString("hex").slice(0, 10)}`;
}

/**
 * Create (or return the existing pending) referral code for a
 * referrer in a store. Codes are lowercase alnum + hyphens,
 * unique per org; a hash collision retries behind a SAVEPOINT.
 * Rewards are LOYALTY POINTS — not affiliate commissions.
 */
export async function createReferralCode(client, orgId, storeId, referrerCustomerId, { referrerRewardPoints = 0, refereeRewardPoints = 0 } = {}) {
  requireUuid(orgId, "invalid_org_id", "orgId");
  requireUuid(storeId, "invalid_store_id", "storeId");
  requireUuid(referrerCustomerId, "invalid_customer_id", "referrerCustomerId");
  requireNonNegativeInt(referrerRewardPoints, "invalid_reward_points", "referrerRewardPoints");
  requireNonNegativeInt(refereeRewardPoints, "invalid_reward_points", "refereeRewardPoints");
  const { rows: [existing] } = await client.query(
    `SELECT * FROM referrals WHERE org_id = $1 AND store_id = $2 AND referrer_customer_id = $3 AND status = 'pending'
      ORDER BY created_at ASC LIMIT 1`,
    [orgId, storeId, referrerCustomerId],
  );
  if (existing) return normalizeReferral(existing);
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const code = mintReferralCode();
    await client.query("SAVEPOINT cx_loyalty_referral");
    try {
      const { rows: [row] } = await client.query(
        `INSERT INTO referrals (org_id, store_id, referrer_customer_id, code, status, referrer_reward_points, referee_reward_points)
         VALUES ($1, $2, $3, $4, 'pending', $5, $6) RETURNING *`,
        [orgId, storeId, referrerCustomerId, code, referrerRewardPoints, refereeRewardPoints],
      );
      await client.query("RELEASE SAVEPOINT cx_loyalty_referral");
      return normalizeReferral(row);
    } catch (err) {
      await client.query("ROLLBACK TO SAVEPOINT cx_loyalty_referral");
      await client.query("RELEASE SAVEPOINT cx_loyalty_referral");
      if (err.code === "23505") continue;
      throw err;
    }
  }
  throw loyaltyError("referral_code_collision", "could not mint a unique referral code");
}

/** One referral by code, or null. */
export async function getReferralByCode(client, orgId, code) {
  requireUuid(orgId, "invalid_org_id", "orgId");
  if (typeof code !== "string" || !REFERRAL_CODE_RE.test(code)) return null;
  const { rows: [row] } = await client.query(
    "SELECT * FROM referrals WHERE org_id = $1 AND code = $2",
    [orgId, code],
  );
  return normalizeReferral(row ?? null);
}

/** The referrer's referrals for a store, newest first. */
export async function listReferralsForReferrer(client, orgId, storeId, referrerCustomerId, { limit = 100 } = {}) {
  const { rows } = await client.query(
    `SELECT * FROM referrals WHERE org_id = $1 AND store_id = $2 AND referrer_customer_id = $3
      ORDER BY created_at DESC LIMIT $4`,
    [orgId, storeId, referrerCustomerId, Number.isInteger(limit) && limit > 0 ? Math.min(limit, 500) : 100],
  );
  return rows.map(normalizeReferral);
}

/**
 * Link a referee to a pending referral code. Refuses an unknown
 * code (`referral_code_not_found`), a non-pending code
 * (`referral_not_pending`), a self-referral
 * (`referral_self_referral`), and a code already linked to a
 * different referee (`referral_already_applied`). Re-applying the
 * same referee is a no-op returning the existing row.
 */
export async function applyReferralCode(client, orgId, code, refereeCustomerId) {
  requireUuid(orgId, "invalid_org_id", "orgId");
  requireUuid(refereeCustomerId, "invalid_customer_id", "refereeCustomerId");
  if (typeof code !== "string" || !REFERRAL_CODE_RE.test(code)) {
    throw loyaltyError("referral_code_not_found", "no referral code matches this code");
  }
  const { rows: [row] } = await client.query(
    "SELECT * FROM referrals WHERE org_id = $1 AND code = $2 FOR UPDATE",
    [orgId, code],
  );
  if (!row) throw loyaltyError("referral_code_not_found", "no referral code matches this code");
  if (row.status !== "pending") throw loyaltyError("referral_not_pending", `this referral code is ${row.status}`);
  if (row.referrer_customer_id === refereeCustomerId) {
    throw loyaltyError("referral_self_referral", "a customer cannot refer themselves");
  }
  if (row.referee_customer_id !== null) {
    if (row.referee_customer_id === refereeCustomerId) return normalizeReferral(row);
    throw loyaltyError("referral_already_applied", "this referral code is already linked to another customer");
  }
  const { rows: [updated] } = await client.query(
    "UPDATE referrals SET referee_customer_id = $1, updated_at = now() WHERE id = $2 RETURNING *",
    [refereeCustomerId, row.id],
  );
  return normalizeReferral(updated);
}

/**
 * Reward a referral on the referee's FIRST paid order only.
 * - the order must be paid (`order_not_paid` otherwise);
 * - no pending referral for the referee -> { rewarded: false,
 *   reason: 'no_pending_referral' };
 * - an earlier paid order for the referee -> { rewarded: false,
 *   reason: 'not_first_paid_order' } (the referral stays pending);
 * - a second call for the same order is a no-op returning the
 *   existing rewarded state (`alreadyRewarded: true`);
 * - points go to both loyalty accounts via the ledger
 *   (kind='earn', reason 'referral_referrer' /
 *   'referral_referee') and the referral is marked rewarded with
 *   rewarded_order_id. Zero-point rewards still mark the referral
 *   rewarded, with no ledger row.
 */
export async function rewardReferralForOrder(client, orgId, storeId, orderId) {
  requireUuid(orgId, "invalid_org_id", "orgId");
  requireUuid(storeId, "invalid_store_id", "storeId");
  const order = await loadOrderForLoyalty(client, orgId, orderId);
  if (!order) throw loyaltyError("order_not_found", "no such order in this org");
  if (order.store_id !== storeId) throw loyaltyError("order_not_found", "no such order in this store");
  if (order.status !== "paid") throw loyaltyError("order_not_paid", `only a paid order can reward a referral (this order is ${order.status})`);
  if (!order.customer_id) throw loyaltyError("order_has_no_customer", "a guest order with no customer cannot reward a referral");
  const { rows: [already] } = await client.query(
    "SELECT * FROM referrals WHERE org_id = $1 AND rewarded_order_id = $2",
    [orgId, orderId],
  );
  if (already) {
    return { rewarded: true, alreadyRewarded: true, referral: normalizeReferral(already), referrerPoints: Number(already.referrer_reward_points), refereePoints: Number(already.referee_reward_points) };
  }
  const { rows: [referral] } = await client.query(
    `SELECT * FROM referrals WHERE org_id = $1 AND store_id = $2 AND referee_customer_id = $3 AND status = 'pending'
      ORDER BY created_at ASC LIMIT 1 FOR UPDATE`,
    [orgId, storeId, order.customer_id],
  );
  if (!referral) return { rewarded: false, reason: "no_pending_referral", referral: null };
  const { rows: [earlier] } = await client.query(
    `SELECT id FROM merchant_orders
      WHERE customer_id = $1 AND status = 'paid' AND id <> $2
        AND (created_at < $3 OR (created_at = $3 AND id < $2))
      ORDER BY created_at ASC, id ASC LIMIT 1`,
    [order.customer_id, orderId, order.created_at],
  );
  if (earlier) {
    return { rewarded: false, reason: "not_first_paid_order", referral: normalizeReferral(referral) };
  }
  const referrerPoints = Number(referral.referrer_reward_points);
  const refereePoints = Number(referral.referee_reward_points);
  if (referrerPoints > 0 || refereePoints > 0) {
    const program = requireActiveProgram(await getLoyaltyProgram(client, orgId, storeId));
    if (referrerPoints > 0) {
      await creditLoyaltyPoints(client, program, referral.referrer_customer_id, referrerPoints, {
        kind: "earn",
        reason: "referral_referrer",
        orderId,
      });
    }
    if (refereePoints > 0) {
      await creditLoyaltyPoints(client, program, order.customer_id, refereePoints, {
        kind: "earn",
        reason: "referral_referee",
        orderId,
      });
    }
  }
  const { rows: [updated] } = await client.query(
    "UPDATE referrals SET status = 'rewarded', rewarded_order_id = $1, updated_at = now() WHERE id = $2 RETURNING *",
    [orderId, referral.id],
  );
  return { rewarded: true, alreadyRewarded: false, referral: normalizeReferral(updated), referrerPoints, refereePoints };
}

// ---- Checkout hook ----

/**
 * The order's total known cost: the primary supplier offer's
 * cost_minor x quantity, summed over lines. Returns null when
 * ANY line has no primary offer — the cost is unknown, never a
 * partial sum presented as the whole.
 */
async function orderCostMinor(client, orderId) {
  const { rows: lines } = await client.query(
    "SELECT id, variant_id, quantity FROM merchant_order_lines WHERE order_id = $1",
    [orderId],
  );
  let total = 0;
  for (const line of lines) {
    const { rows: [offer] } = await client.query(
      "SELECT cost_minor FROM supplier_offers WHERE variant_id = $1 AND is_primary = true LIMIT 1",
      [line.variant_id],
    );
    if (!offer) return null;
    total += Number(offer.cost_minor) * Number(line.quantity);
  }
  return total;
}

/**
 * Apply gift-card + store-credit + loyalty-points redemption to a
 * PLACED order, in the same transaction as placement (called from
 * placeOrder). Order of application: loyalty-points discount,
 * then gift card, then store credit — each capped at the amount
 * still due, so the total never goes negative.
 *
 * How the reduction reaches the buyer: every component is added
 * to the order's discount_minor, and the order-total trigger
 * (0019: total = lines + freight + tax - discount_minor)
 * recomputes total_minor from it — so the test-PSP session
 * created afterwards charges exactly the remaining due. The
 * breakdown is NOT lost: the loyalty ledger, the gift-card
 * transaction, the store-credit ledger (all with order_id) and
 * the order_placed audit row carry each component. Gift cards
 * and store credit are payments, not discounts — discount_minor
 * is only the carrier that makes the trigger recompute the due.
 *
 * IDEMPOTENT: each component checks its own ledger before
 * spending (gift-card redeem rows per order, store-credit spend
 * rows per order, loyalty redeem rows per order, and placeOrder's
 * own checkout_id early-return for a retried placement), so a
 * second call spends nothing twice and reports the same applied
 * amounts with the same remaining due. (grossTotalMinor in the
 * result is the order total at entry — on a re-call that is the
 * already-reduced total.) A fully-covered order ends at total 0
 * remainingDueMinor 0 — it still sits 'placed'; paying a 0-due
 * order through the test PSP is the payment flow's call, not
 * this hook's.
 *
 * options: { giftCardCode, storeCreditMinor, loyaltyPoints } —
 * all optional; with none given this returns the untouched due.
 */
export async function applyCheckoutRedemption(client, orgId, { orderId, storeId, customerId, giftCardCode = null, storeCreditMinor = 0, loyaltyPoints = 0 }) {
  requireUuid(orgId, "invalid_org_id", "orgId");
  requireUuid(storeId, "invalid_store_id", "storeId");
  requireUuid(orderId, "invalid_order_id", "orderId");
  requireUuid(customerId, "invalid_customer_id", "customerId");
  const { rows: [order] } = await client.query(
    "SELECT id, store_id, status, total_minor, discount_minor, currency FROM merchant_orders WHERE id = $1 FOR UPDATE",
    [orderId],
  );
  if (!order) throw loyaltyError("order_not_found", "no such order");
  if (order.store_id !== storeId) throw loyaltyError("order_not_found", "no such order in this store");
  if (order.status !== "placed") {
    throw loyaltyError("order_not_payable", `loyalty redemption applies to a placed order (this order is ${order.status})`);
  }
  const grossTotalMinor = Number(order.total_minor);
  // `remaining` is the order's CURRENT total_minor: on a first
  // call it is the gross total; on a re-call it already reflects
  // the first call's applications. Already-applied components are
  // therefore REPORTED but never subtracted (or added to
  // discount_minor) a second time — only newly-applied amounts
  // move `remaining` and `newAppliedTotal`.
  let remaining = grossTotalMinor;
  let newAppliedTotal = 0;
  let loyaltyDiscountMinor = 0;
  let pointsRedeemed = 0;
  let marginFloor = null;
  let giftCardAppliedMinor = 0;
  let giftCardRemainingBalance = null;
  let storeCreditAppliedMinor = 0;

  if (Number.isInteger(loyaltyPoints) && loyaltyPoints > 0) {
    // Idempotent per order: a redeem ledger row already recorded
    // for this order means the points were spent on the first
    // call — reuse its discount, never redeem twice.
    const { rows: [existingRedeem] } = await client.query(
      `SELECT l.points_delta, l.balance_after FROM loyalty_ledger l
         JOIN loyalty_accounts a ON a.id = l.loyalty_account_id
        WHERE l.org_id = $1 AND l.order_id = $2 AND l.kind = 'redeem'
          AND a.store_id = $3 AND a.customer_id = $4
        ORDER BY l.created_at ASC LIMIT 1`,
      [orgId, orderId, storeId, customerId],
    );
    if (existingRedeem) {
      const program = await getLoyaltyProgram(client, orgId, storeId);
      pointsRedeemed = Number(existingRedeem.points_delta) * -1;
      loyaltyDiscountMinor = pointsRedeemed * (program?.pointsValueMinor ?? 0);
    } else {
      const cost = await orderCostMinor(client, orderId);
      const redeemed = await redeemPointsForDiscount(client, orgId, storeId, customerId, loyaltyPoints, {
        orderTotalMinor: remaining,
        costMinor: cost,
        orderId,
        reason: "checkout_discount",
      });
      loyaltyDiscountMinor = redeemed.discountMinor;
      pointsRedeemed = redeemed.pointsRedeemed;
      marginFloor = redeemed.marginFloor;
      remaining -= loyaltyDiscountMinor;
      newAppliedTotal += loyaltyDiscountMinor;
    }
  }

  if (typeof giftCardCode === "string" && giftCardCode.length > 0) {
    const card = await lookupGiftCardByCode(client, orgId, giftCardCode);
    giftCardRemainingBalance = card.balanceMinor;
    // Idempotent per order: a redeem transaction already recorded
    // for this card + order means the card was spent on the first
    // call — report it, never re-check status or spend twice. (A
    // fully-spent card reads 'redeemed' by now; that must not
    // throw on a retry.)
    const { rows: [existingRedeem] } = await client.query(
      `SELECT * FROM gift_card_transactions
        WHERE org_id = $1 AND gift_card_id = $2 AND order_id = $3 AND kind = 'redeem'`,
      [orgId, card.id, orderId],
    );
    if (existingRedeem) {
      giftCardAppliedMinor = Number(existingRedeem.amount_minor) * -1;
      giftCardRemainingBalance = Number(existingRedeem.balance_after);
    } else {
      if (card.status !== "active") throw loyaltyError("gift_card_not_active", `this gift card is ${card.status} and cannot be redeemed`);
      if (card.isExpired) throw loyaltyError("gift_card_expired", "this gift card has expired");
      const amount = Math.min(card.balanceMinor, remaining);
      if (amount > 0) {
        const redeemed = await redeemGiftCard(client, orgId, giftCardCode, orderId, amount);
        giftCardAppliedMinor = redeemed.amountRedeemedMinor;
        giftCardRemainingBalance = redeemed.balanceMinor;
        remaining -= giftCardAppliedMinor;
        newAppliedTotal += giftCardAppliedMinor;
      }
    }
  }

  if (Number.isInteger(storeCreditMinor) && storeCreditMinor > 0) {
    // Idempotent per order: a spend row already recorded for this
    // order (reason `checkout:<orderId>`) is reported, not spent
    // twice — the balance is already reduced from the first call.
    const { rows: [existingSpend] } = await client.query(
      `SELECT * FROM store_credit_ledger
        WHERE org_id = $1 AND store_id = $2 AND customer_id = $3 AND kind = 'spend' AND reason = $4`,
      [orgId, storeId, customerId, `checkout:${orderId}`],
    );
    if (existingSpend) {
      storeCreditAppliedMinor = Number(existingSpend.amount_minor) * -1;
    } else {
      const balance = await getStoreCreditBalance(client, orgId, storeId, customerId);
      const amount = Math.min(storeCreditMinor, balance, remaining);
      if (amount > 0) {
        const spent = await spendStoreCredit(client, orgId, storeId, customerId, amount, orderId);
        storeCreditAppliedMinor = spent.amountMinor;
        remaining -= storeCreditAppliedMinor;
        newAppliedTotal += storeCreditAppliedMinor;
      }
    }
  }

  if (newAppliedTotal > 0) {
    // One UPDATE of discount_minor: the 0019 trigger recomputes
    // total_minor = lines + freight + tax - discount_minor.
    await client.query(
      "UPDATE merchant_orders SET discount_minor = discount_minor + $1 WHERE id = $2",
      [newAppliedTotal, orderId],
    );
  }
  const { rows: [finalOrder] } = await client.query(
    "SELECT total_minor, discount_minor FROM merchant_orders WHERE id = $1",
    [orderId],
  );
  return {
    orderId,
    grossTotalMinor,
    loyaltyDiscountMinor,
    pointsRedeemed,
    marginFloor,
    giftCardAppliedMinor,
    giftCardRemainingBalance,
    storeCreditAppliedMinor,
    storeCreditRemainingBalance: await getStoreCreditBalance(client, orgId, storeId, customerId),
    appliedTotalMinor: loyaltyDiscountMinor + giftCardAppliedMinor + storeCreditAppliedMinor,
    remainingDueMinor: Number(finalOrder.total_minor),
    totalMinor: Number(finalOrder.total_minor),
    discountMinor: Number(finalOrder.discount_minor),
  };
}
