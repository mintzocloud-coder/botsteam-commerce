// distributor.mjs — Wave 0067 (Builder B): distributor / dealer
// tiers + accounts (Blueprint §42/§60).
//
// Distributors and dealers are tiered B2B partners: a tier sets
// the commission rate (basis points) and the minimum volume, a
// partner account sits on a tier (or on no tier — then its
// commission is unknown, never guessed) and moves through
// pending -> active / rejected, active -> suspended / closed,
// suspended -> active.
//
// Machine (migration 0067, entity 'distributor_accounts'):
// NULL -> pending, pending -> active / rejected,
// active -> suspended / closed, suspended -> active (walked via
// walkMachine). Tiers have no machine (config).
//
// Scoped partner sessions for distributors live in
// partner-portal.mjs (createDistributorSession /
// verifyDistributorSession / distributorSessionScope): a
// distributor session carries ONLY its own account id, its kind
// (distributor | dealer), its tier id and the tier's commission
// — never another partner's rows. Token persistence in
// partner_sessions is BLOCKED by the 0064 CHECK (kind is
// vendor | creator only, no distributor_id column); see
// issueDistributorToken in partner-portal.mjs and the wave
// report — that needs a coordinator-approved migration ALTER.
//
// Conventions: functions take (client, orgId, ...) first, NEVER
// BEGIN/COMMIT, use walkMachine for state transitions,
// Zod-validate inputs, errors are Error objects with a `.code`
// property, money is integer minor units, unknowns stay null
// with a named reason never zero/guessed.
// Permission (rbac.mjs): "partner.distributor.manage" —
// enforced by admin routes, not by this engine.

import { z } from "zod";
import { walkMachine } from "./ai-manager.mjs";

export const DISTRIBUTOR_PERMISSION = "partner.distributor.manage";
export const DISTRIBUTOR_KINDS = ["distributor", "dealer"];
export const DISTRIBUTOR_ACCOUNT_STATUSES = ["pending", "active", "rejected", "suspended", "closed"];
export const DISTRIBUTOR_SESSION_PERMISSIONS = Object.freeze([
  "distributor.orders.view",
  "distributor.commissions.view",
]);

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function distributorError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

const createTierSchema = z.object({
  storeId: z.string().uuid(),
  name: z.string().trim().min(1).max(200),
  commissionBps: z.number().int().min(0).max(10000).default(0),
  minVolumeMinor: z.number().int().min(0).default(0),
  perks: z.record(z.string(), z.unknown()).default({}),
});

const updateTierSchema = z.object({
  name: z.string().trim().min(1).max(200).optional(),
  commissionBps: z.number().int().min(0).max(10000).optional(),
  minVolumeMinor: z.number().int().min(0).optional(),
  perks: z.record(z.string(), z.unknown()).optional(),
});

const createAccountSchema = z.object({
  storeId: z.string().uuid(),
  tierId: z.string().uuid().nullish(),
  companyName: z.string().trim().min(1).max(200),
  contactEmail: z.string().trim().min(1).max(200),
  kind: z.enum(DISTRIBUTOR_KINDS),
});

function normalizeTier(row) {
  if (!row) return row;
  return {
    id: row.id,
    orgId: row.org_id,
    storeId: row.store_id,
    name: row.name,
    commissionBps: Number(row.commission_bps),
    minVolumeMinor: Number(row.min_volume_minor),
    perks: row.perks ?? {},
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function normalizeAccount(row, tier = null) {
  if (!row) return row;
  return {
    id: row.id,
    orgId: row.org_id,
    storeId: row.store_id,
    tierId: row.tier_id ?? null,
    tierName: tier ? tier.name : (row.tier_name ?? null),
    companyName: row.company_name,
    contactEmail: row.contact_email,
    kind: row.kind,
    status: row.status,
    // Commission comes from the tier only. No tier means the
    // commission is unknown — never 0, never guessed.
    commissionBps: tier ? Number(tier.commission_bps) : null,
    commissionUnknownReason: tier ? null : "no tier assigned",
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

async function loadStore(client, orgId, storeId) {
  const { rows: [store] } = await client.query(
    "SELECT id FROM stores WHERE id = $1 AND org_id = $2",
    [storeId, orgId],
  );
  if (!store) throw distributorError("store_not_found", "no such store in this org");
  return store;
}

async function loadTier(client, orgId, tierId) {
  const { rows: [row] } = await client.query(
    "SELECT * FROM distributor_tiers WHERE id = $1 AND org_id = $2",
    [tierId, orgId],
  );
  if (!row) throw distributorError("distributor_tier_not_found", "no such distributor tier in this org");
  return row;
}

async function loadAccount(client, orgId, accountId) {
  const { rows: [row] } = await client.query(
    `SELECT a.*, t.name AS tier_name, t.commission_bps AS tier_commission_bps
       FROM distributor_accounts a LEFT JOIN distributor_tiers t ON t.id = a.tier_id
      WHERE a.id = $1 AND a.org_id = $2`,
    [accountId, orgId],
  );
  if (!row) throw distributorError("distributor_not_found", "no such distributor account in this org");
  const tier = row.tier_id ? { name: row.tier_name, commission_bps: row.tier_commission_bps } : null;
  return { row, tier };
}

// ---- Tiers ----

export async function createTier(client, orgId, input) {
  const parsed = createTierSchema.parse(input ?? {});
  await loadStore(client, orgId, parsed.storeId);
  await client.query("SAVEPOINT distributor_tier_create");
  try {
    const { rows: [row] } = await client.query(
      `INSERT INTO distributor_tiers (org_id, store_id, name, commission_bps, min_volume_minor, perks)
       VALUES ($1, $2, $3, $4, $5, $6::jsonb) RETURNING *`,
      [orgId, parsed.storeId, parsed.name, parsed.commissionBps, parsed.minVolumeMinor, JSON.stringify(parsed.perks)],
    );
    await client.query("RELEASE SAVEPOINT distributor_tier_create");
    return normalizeTier(row);
  } catch (err) {
    await client.query("ROLLBACK TO SAVEPOINT distributor_tier_create");
    await client.query("RELEASE SAVEPOINT distributor_tier_create");
    if (err.code === "23505") throw distributorError("distributor_tier_exists", `a tier named '${parsed.name}' already exists in this store`);
    throw err;
  }
}

export async function getTier(client, orgId, tierId) {
  return normalizeTier(await loadTier(client, orgId, tierId));
}

export async function updateTier(client, orgId, tierId, patch) {
  const parsed = updateTierSchema.parse(patch ?? {});
  const existing = await loadTier(client, orgId, tierId);
  const sets = [];
  const params = [tierId];
  const push = (column, value) => { params.push(value); sets.push(`${column} = $${params.length}`); };
  if (parsed.name !== undefined) push("name", parsed.name);
  if (parsed.commissionBps !== undefined) push("commission_bps", parsed.commissionBps);
  if (parsed.minVolumeMinor !== undefined) push("min_volume_minor", parsed.minVolumeMinor);
  if (parsed.perks !== undefined) push("perks", JSON.stringify(parsed.perks));
  if (sets.length === 0) return normalizeTier(existing);
  await client.query("SAVEPOINT distributor_tier_update");
  try {
    const { rows: [row] } = await client.query(
      `UPDATE distributor_tiers SET ${sets.join(", ")}, updated_at = now() WHERE id = $1 RETURNING *`,
      params,
    );
    await client.query("RELEASE SAVEPOINT distributor_tier_update");
    return normalizeTier(row);
  } catch (err) {
    await client.query("ROLLBACK TO SAVEPOINT distributor_tier_update");
    await client.query("RELEASE SAVEPOINT distributor_tier_update");
    if (err.code === "23505") throw distributorError("distributor_tier_exists", `a tier named '${parsed.name}' already exists in this store`);
    throw err;
  }
}

export async function listTiers(client, orgId, storeId) {
  await loadStore(client, orgId, storeId);
  const { rows } = await client.query(
    "SELECT * FROM distributor_tiers WHERE org_id = $1 AND store_id = $2 ORDER BY min_volume_minor ASC, created_at ASC",
    [orgId, storeId],
  );
  return rows.map(normalizeTier);
}

// ---- Accounts ----

export async function createAccount(client, orgId, input) {
  const parsed = createAccountSchema.parse(input ?? {});
  await loadStore(client, orgId, parsed.storeId);
  if (!EMAIL_RE.test(parsed.contactEmail)) {
    throw distributorError("invalid_contact_email", "contact_email must be a valid email address");
  }
  let tier = null;
  if (parsed.tierId) {
    tier = await loadTier(client, orgId, parsed.tierId);
    if (tier.store_id !== parsed.storeId) {
      throw distributorError("distributor_tier_not_found", "no such distributor tier in this store");
    }
  }
  const { rows: [row] } = await client.query(
    `INSERT INTO distributor_accounts (org_id, store_id, tier_id, company_name, contact_email, kind)
     VALUES ($1, $2, $3, $4, $5, $6) RETURNING *`,
    [orgId, parsed.storeId, parsed.tierId ?? null, parsed.companyName, parsed.contactEmail, parsed.kind],
  );
  return normalizeAccount(row, tier ? { name: tier.name, commission_bps: tier.commission_bps } : null);
}

export async function getDistributor(client, orgId, accountId) {
  const { row, tier } = await loadAccount(client, orgId, accountId);
  return normalizeAccount(row, tier);
}

async function moveAccount(client, orgId, accountId, to) {
  const { row } = await loadAccount(client, orgId, accountId);
  if (row.status === to) {
    const { tier } = await loadAccount(client, orgId, accountId);
    return normalizeAccount(row, tier);
  }
  await walkMachine(client, "distributor_accounts", "distributor_accounts", accountId, to);
  return getDistributor(client, orgId, accountId);
}

export const approveAccount = (client, orgId, accountId) => moveAccount(client, orgId, accountId, "active");
export const rejectAccount = (client, orgId, accountId) => moveAccount(client, orgId, accountId, "rejected");
export const suspendAccount = (client, orgId, accountId) => moveAccount(client, orgId, accountId, "suspended");
export const reactivateAccount = (client, orgId, accountId) => moveAccount(client, orgId, accountId, "active");
export const closeAccount = (client, orgId, accountId) => moveAccount(client, orgId, accountId, "closed");

export async function listDistributors(client, orgId, { storeId = null, kind = null, status = null } = {}) {
  if (kind !== null && !DISTRIBUTOR_KINDS.includes(kind)) {
    throw distributorError("invalid_distributor_kind", `unknown distributor kind: ${kind}`);
  }
  if (status !== null && !DISTRIBUTOR_ACCOUNT_STATUSES.includes(status)) {
    throw distributorError("invalid_distributor_status", `unknown distributor status: ${status}`);
  }
  if (storeId) await loadStore(client, orgId, storeId);
  const { rows } = await client.query(
    `SELECT a.*, t.name AS tier_name, t.commission_bps AS tier_commission_bps
       FROM distributor_accounts a LEFT JOIN distributor_tiers t ON t.id = a.tier_id
      WHERE a.org_id = $1
        AND ($2::uuid IS NULL OR a.store_id = $2)
        AND ($3::text IS NULL OR a.kind = $3)
        AND ($4::text IS NULL OR a.status = $4)
      ORDER BY a.created_at DESC, a.id DESC`,
    [orgId, storeId, kind, status],
  );
  return rows.map((row) => normalizeAccount(
    row,
    row.tier_id ? { name: row.tier_name, commission_bps: row.tier_commission_bps } : null,
  ));
}

/**
 * Read-only dashboard for one distributor account: the account,
 * its tier, and the commission that tier grants (null + reason
 * when no tier is assigned). No money moves here, and nothing
 * from any other partner is included — the scope is this account
 * only. Intended to be served behind a verified distributor
 * session (partner-portal.mjs).
 */
export async function getDistributorDashboard(client, orgId, accountId) {
  const account = await getDistributor(client, orgId, accountId);
  const tier = account.tierId ? await getTier(client, orgId, account.tierId) : null;
  return {
    account,
    tier,
    commissionBps: tier ? tier.commissionBps : null,
    commissionUnknownReason: tier ? null : "no tier assigned",
    scope: {
      partnerKind: account.kind,
      distributorId: account.id,
      tierId: account.tierId,
      tierName: tier ? tier.name : null,
      permissions: [...DISTRIBUTOR_SESSION_PERMISSIONS],
    },
  };
}
