// @botsteam-commerce/commerce-core — Partner / creator portal
// (Wave 0064, Blueprint §44/§53).
//
// Vendors (mv_vendors) and creators (creators) sign in with a
// single-use token the OWNER issues and delivers: the raw token
// is shown ONCE at issuance (admin page) and only its sha256
// reaches partner_sessions; the login notice is QUEUED via the
// 0060 notification sender, never sent. Tokens expire 7 days
// after issuance. NO payout execution anywhere — dashboards are
// READ-ONLY views of rows that already exist.
//
// Org discovery (read this first): partner_sessions is FORCE RLS
// on org_id, so a token hash alone cannot discover its org —
// there is no resolve_partner_session() DB function in this
// wave. verifyPartnerToken therefore takes an optional orgId and
// otherwise relies on the caller's app.org_id context (the
// store-scoped partner routes set it from the store's host; tests
// set it with asOrg). Without either, the lookup sees nothing
// and the token is reported unknown.
//
// Cross-partner access is refused by name: a vendor dashboard
// reads ONLY that vendor's offers / orders / commissions, a
// creator dashboard ONLY that creator's content / payout
// statements / referrals (as referrer). Every dashboard read
// re-checks that the subject belongs to the org.
//
// Conventions: functions take (client, orgId, ...) first, never
// BEGIN/COMMIT, errors are Error objects with a `.code` property.
// Money is integer minor units. Unknowns stay unknown (null +
// named reason), never zero, never guessed.

import { randomBytes, createHash } from "node:crypto";
import { walkMachine } from "./ai-manager.mjs";
import { queueNotification } from "./notifications.mjs";
import { getDistributor, DISTRIBUTOR_SESSION_PERMISSIONS } from "./distributor.mjs";

export const PARTNER_TOKEN_TTL_DAYS = 7;

function partnerError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

function sha256Hex(token) {
  return createHash("sha256").update(token).digest("hex");
}

async function getOrgContext(client) {
  return (await client.query("SELECT current_setting('app.org_id', true) AS v")).rows[0].v;
}

async function assertVendorInOrg(client, orgId, vendorId) {
  const { rows: [row] } = await client.query(
    "SELECT * FROM mv_vendors WHERE id = $1 AND org_id = $2",
    [vendorId, orgId],
  );
  if (!row) throw partnerError("partner_vendor_not_found", "no such vendor in this org");
  return row;
}

async function assertCreatorInOrg(client, orgId, creatorId) {
  const { rows: [row] } = await client.query(
    "SELECT * FROM creators WHERE id = $1 AND org_id = $2",
    [creatorId, orgId],
  );
  if (!row) throw partnerError("partner_creator_not_found", "no such creator in this org");
  return row;
}

// --- Token issuance / verification ----------------------------------------

export async function issuePartnerToken(client, orgId, input) {
  const { partnerKind, vendorId = null, creatorId = null } = input ?? {};
  if (partnerKind !== "vendor" && partnerKind !== "creator") {
    throw partnerError("partner_token_bad_kind", "partnerKind must be vendor or creator");
  }
  // Exactly one subject: the DB CHECK enforces it too, but the
  // engine refuses first with a named code.
  if ((vendorId === null) === (creatorId === null)) {
    throw partnerError("partner_token_bad_subject", "exactly one of vendorId / creatorId must be set");
  }
  if (partnerKind === "vendor" && creatorId !== null) {
    throw partnerError("partner_token_bad_subject", "a vendor token needs vendorId, not creatorId");
  }
  if (partnerKind === "creator" && vendorId !== null) {
    throw partnerError("partner_token_bad_subject", "a creator token needs creatorId, not vendorId");
  }
  let recipient = null;
  if (partnerKind === "vendor") {
    const vendor = await assertVendorInOrg(client, orgId, vendorId);
    recipient = vendor.email;
  } else {
    const creator = await assertCreatorInOrg(client, orgId, creatorId);
    if (creator.customer_id) {
      const { rows: [customer] } = await client.query(
        "SELECT email FROM customers WHERE id = $1 AND org_id = $2",
        [creator.customer_id, orgId],
      );
      recipient = customer?.email ?? null;
    }
  }
  const token = randomBytes(16).toString("hex");
  const { rows: [session] } = await client.query(
    `INSERT INTO partner_sessions (org_id, partner_kind, vendor_id, creator_id, token_hash, status, expires_at)
     VALUES ($1, $2, $3, $4, $5, 'active', now() + interval '7 days') RETURNING *`,
    [orgId, partnerKind, vendorId, creatorId, sha256Hex(token)],
  );
  // QUEUED only — never sent. A creator with no linked customer
  // (hence no email) has no recipient: the token is still issued
  // for the owner to deliver, and that is reported honestly.
  let notification = "no_recipient";
  if (recipient) {
    await queueNotification(client, orgId, {
      channel: "email",
      template: "partner_login_token",
      recipient,
      payload: { partnerKind, expiresDays: PARTNER_TOKEN_TTL_DAYS },
      idempotencyKey: `partner-token:${session.id}`,
    });
    notification = "queued";
  }
  return { session, token, notification };
}

export async function verifyPartnerToken(client, input) {
  const { token, orgId = null } = input ?? {};
  if (typeof token !== "string" || token.length === 0) {
    throw partnerError("partner_token_unknown", "no such partner token");
  }
  const previousOrg = await getOrgContext(client);
  try {
    if (orgId) await client.query("SELECT set_config('app.org_id', $1, true)", [orgId]);
    const params = [sha256Hex(token)];
    let sql = "SELECT * FROM partner_sessions WHERE token_hash = $1";
    if (orgId) {
      sql += " AND org_id = $2";
      params.push(orgId);
    }
    const { rows: [row] } = await client.query(sql, params);
    if (!row) throw partnerError("partner_token_unknown", "no such partner token");
    if (row.status === "revoked") throw partnerError("partner_token_revoked", "this partner token was revoked");
    if (row.status === "expired" || new Date(row.expires_at).getTime() <= Date.now()) {
      // Refused, WITHOUT walking the row to expired here: this
      // function throws, and the caller's transaction rolls back
      // on a throw — the walk would be undone (the same reason
      // verifySignup never walks a stale signup to expired).
      // The row keeps status 'active' with a past expires_at
      // until a later pass walks it; every verify still refuses
      // it as expired on the timestamp, never on the status.
      throw partnerError("partner_token_expired", "this partner token has expired");
    }
    await client.query("UPDATE partner_sessions SET last_used_at = now(), updated_at = now() WHERE id = $1", [row.id]);
    return {
      orgId: row.org_id,
      partnerKind: row.partner_kind,
      vendorId: row.vendor_id,
      creatorId: row.creator_id,
      distributorId: row.distributor_id,
      sessionId: row.id,
    };
  } finally {
    await client.query("SELECT set_config('app.org_id', $1, true)", [previousOrg || ""]);
  }
}

export async function revokePartnerSession(client, orgId, sessionId) {
  const { rows: [row] } = await client.query(
    "SELECT * FROM partner_sessions WHERE id = $1 AND org_id = $2",
    [sessionId, orgId],
  );
  if (!row) throw partnerError("partner_session_not_found", "no such partner session in this org");
  if (row.status !== "active") return row;
  await walkMachine(client, "partner_sessions", "partner_sessions", row.id, "revoked");
  const { rows: [revoked] } = await client.query("SELECT * FROM partner_sessions WHERE id = $1", [row.id]);
  return revoked;
}

export async function listPartnerSessions(client, orgId, { partnerKind = null } = {}) {
  const params = [orgId];
  let sql = "SELECT id, org_id, partner_kind, vendor_id, creator_id, distributor_id, status, last_used_at, expires_at, created_at FROM partner_sessions WHERE org_id = $1";
  if (partnerKind) {
    if (!["vendor", "creator", "distributor", "dealer"].includes(partnerKind)) {
      throw partnerError("partner_token_bad_kind", "partnerKind must be vendor, creator, distributor or dealer");
    }
    sql += " AND partner_kind = $2";
    params.push(partnerKind);
  }
  sql += " ORDER BY created_at DESC";
  const { rows } = await client.query(sql, params);
  return rows;
}

// --- Read-only dashboards --------------------------------------------------

export async function getVendorDashboard(client, orgId, vendorId) {
  const vendor = await assertVendorInOrg(client, orgId, vendorId);
  const { rows: offers } = await client.query(
    "SELECT * FROM mv_vendor_offers WHERE org_id = $1 AND vendor_id = $2 ORDER BY created_at DESC",
    [orgId, vendorId],
  );
  // Orders touching this vendor's offers (through the variant),
  // distinct — an order with two of this vendor's lines is one order.
  const { rows: orders } = await client.query(
    `SELECT DISTINCT o.id, o.order_number, o.status, o.currency, o.total_minor, o.created_at
     FROM merchant_orders o
     JOIN merchant_order_lines l ON l.order_id = o.id
     JOIN mv_vendor_offers off ON off.variant_id = l.variant_id AND off.vendor_id = $1 AND off.org_id = $2
     ORDER BY o.created_at DESC`,
    [vendorId, orgId],
  );
  // Commissions come from realised margin rows only (never invented).
  const { rows: commissions } = await client.query(
    "SELECT * FROM mv_vendor_commissions WHERE org_id = $1 AND vendor_id = $2 ORDER BY created_at DESC",
    [orgId, vendorId],
  );
  const totals = {
    offers: offers.length,
    orders: orders.length,
    commissions: commissions.length,
    revenueMinor: commissions.reduce((n, c) => n + Number(c.revenue_minor), 0),
    commissionMinor: commissions.reduce((n, c) => n + (c.commission_minor === null ? 0 : Number(c.commission_minor)), 0),
    commissionUnknown: commissions.some((c) => c.commission_minor === null),
  };
  return { vendor, offers, orders, commissions, totals };
}

export async function getCreatorDashboard(client, orgId, creatorId) {
  const creator = await assertCreatorInOrg(client, orgId, creatorId);
  const { rows: content } = await client.query(
    "SELECT * FROM creator_content WHERE org_id = $1 AND creator_id = $2 ORDER BY created_at DESC",
    [orgId, creatorId],
  );
  // Payout statements are read-only views — no payout executes here.
  const { rows: payoutStatements } = await client.query(
    "SELECT * FROM creator_payout_statements WHERE org_id = $1 AND creator_id = $2 ORDER BY period_start DESC",
    [orgId, creatorId],
  );
  // Referrals where this creator is the referrer (via their linked
  // customer); a creator with no linked customer has none.
  let referrals = [];
  if (creator.customer_id) {
    ({ rows: referrals } = await client.query(
      "SELECT * FROM referrals WHERE org_id = $1 AND referrer_customer_id = $2 ORDER BY created_at DESC",
      [orgId, creator.customer_id],
    ));
  }
  const referralStats = {
    total: referrals.length,
    rewarded: referrals.filter((r) => r.status === "rewarded").length,
    pending: referrals.filter((r) => r.status === "pending").length,
    referrerRewardPoints: referrals.reduce((n, r) => n + Number(r.referrer_reward_points), 0),
  };
  return { creator, content, payoutStatements, referrals, referralStats };
}

// --- Distributor / dealer partner sessions (Wave 0067, Builder B) --------
//
// A distributor/dealer session is SCOPED, and distinct from a
// vendor/creator session: it carries ONLY its own distributor
// account id, its kind (distributor | dealer), its tier id/name
// and the tier's commission — never another partner's rows —
// plus the fixed distributor permission set (orders + commissions
// read-only views of that account). Tier perks are descriptive
// only; they never grant extra permissions.
//
// TOKEN PERSISTENCE (Wave 0067, coordinator): migration 0067
// widened the partner_sessions CHECKs (partner_kind now
// vendor|creator|distributor|dealer; exactly one of vendor_id /
// creator_id / distributor_id set) and added distributor_id, so
// issueDistributorToken mints and stores a real bearer token
// (sha256 digest only, 7-day expiry). Sessions are ALSO verified
// descriptors: createDistributorSession /
// verifyDistributorSession re-check the account row on every
// call (a suspended / closed / rejected account verifies as
// nothing), and revocation is the account transition itself
// (suspendAccount / closeAccount in distributor.mjs) — and no
// vendor/creator token is ever accepted as a distributor session.

export const DISTRIBUTOR_PARTNER_KINDS = ["distributor", "dealer"];

/** Pure scope descriptor for a distributor account (normalised distributor.mjs row). */
export function distributorSessionScope(account) {
  if (!account || !DISTRIBUTOR_PARTNER_KINDS.includes(account.kind)) {
    throw partnerError("distributor_session_bad_kind", "a distributor session needs a distributor or dealer account");
  }
  return {
    partnerKind: account.kind,
    distributorId: account.id,
    tierId: account.tierId ?? null,
    tierName: account.tierName ?? null,
    commissionBps: account.commissionBps ?? null,
    commissionUnknownReason: account.commissionBps === null ? (account.commissionUnknownReason ?? "no tier assigned") : null,
    permissions: [...DISTRIBUTOR_SESSION_PERMISSIONS],
  };
}

/**
 * Verify a distributor account and return its scoped session
 * descriptor. The account must be active — pending / rejected /
 * suspended / closed accounts get no session. Every call
 * re-reads the account row, so a suspension takes effect
 * immediately without any token revocation list.
 */
export async function createDistributorSession(client, orgId, distributorAccountId) {
  const account = await getDistributor(client, orgId, distributorAccountId);
  if (account.status !== "active") {
    throw partnerError("distributor_session_not_active", `a distributor session needs an active account (this account is ${account.status})`);
  }
  return {
    ...distributorSessionScope(account),
    sessionRef: `distributor:${account.id}`,
    issuedAt: new Date().toISOString(),
  };
}

/** Re-verify a distributor session: same check as creation, fresh from the account row. */
export async function verifyDistributorSession(client, orgId, distributorAccountId) {
  return createDistributorSession(client, orgId, distributorAccountId);
}

/**
 * Mint a bearer token for an active distributor/dealer account and
 * persist it in partner_sessions (migration 0067 widened the
 * partner_kind CHECK to vendor|creator|distributor|dealer and
 * added distributor_id). The token is returned once; only its
 * sha256 digest is stored. A suspended / closed / rejected /
 * pending account gets no token. The login notice is QUEUED via
 * the sender, never sent (email stays needs_credential).
 */
export async function issueDistributorToken(client, orgId, distributorAccountId) {
  const account = await getDistributor(client, orgId, distributorAccountId);
  if (account.status !== "active") {
    throw partnerError("distributor_session_not_active", `a distributor token needs an active account (this account is ${account.status})`);
  }
  const token = randomBytes(16).toString("hex");
  const { rows: [session] } = await client.query(
    `INSERT INTO partner_sessions (org_id, partner_kind, distributor_id, token_hash, status, expires_at)
     VALUES ($1, $2, $3, $4, 'active', now() + interval '7 days') RETURNING *`,
    [orgId, account.kind, distributorAccountId, sha256Hex(token)],
  );
  let notification = "no_recipient";
  if (account.contactEmail) {
    await queueNotification(client, orgId, {
      channel: "email",
      template: "partner_login_token",
      recipient: account.contactEmail,
      payload: { partnerKind: account.kind, expiresDays: PARTNER_TOKEN_TTL_DAYS },
      idempotencyKey: `partner-token:${session.id}`,
    });
    notification = "queued";
  }
  return { session, token, notification };
}
