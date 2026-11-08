// @botsteam-commerce/commerce-core — Wave 0066: visitor consent
// records + consent-management-platform config (Blueprint §55).
//
// reliability_consent_records machine: NULL -> granted / rejected
// / granular; granted -> withdrawn; rejected -> granted;
// granular -> granted / withdrawn. The machine is enforced here
// with an explicit transition map — granted -> rejected is NOT an
// edge (withdrawal is the way back from granted); anything not an
// edge throws consent_transition_invalid. visitor_token_hash is
// the sha256 of the consent cookie token — never the token itself.
//
// reliability_cmp_configs is plain config (banner copy + enabled
// flag per org+store), no machine.
//
// Conventions: functions take (client, orgId, ...) first, never
// BEGIN/COMMIT, errors are Error objects with a `.code` property.

function consentError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

export const CONSENT_STATUSES = ["granted", "rejected", "granular", "withdrawn"];

// from-status -> allowed to-statuses. NULL means "no record yet".
const CONSENT_TRANSITIONS = {
  null: ["granted", "rejected", "granular"],
  granted: ["withdrawn"],
  rejected: ["granted"],
  granular: ["granted", "withdrawn"],
  withdrawn: [],
};

const HASH_RE = /^[0-9a-f]{64}$/;

function mapConsent(row) {
  if (!row) return null;
  return {
    id: row.id,
    orgId: row.org_id,
    storeId: row.store_id,
    visitorTokenHash: row.visitor_token_hash,
    status: row.status,
    scopes: row.scopes ?? {},
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function mapCmpConfig(row) {
  if (!row) return null;
  return {
    id: row.id,
    orgId: row.org_id,
    storeId: row.store_id,
    bannerCopy: row.banner_copy ?? {},
    enabled: row.enabled,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

/**
 * Record (or transition) a visitor's consent. Upsert by
 * (org, store, visitor_token_hash); the machine is enforced on
 * the previous status — a first record may only be granted /
 * rejected / granular, never withdrawn.
 */
export async function recordConsent(client, orgId, { storeId, visitorTokenHash, status, scopes = {} }) {
  if (typeof visitorTokenHash !== "string" || !HASH_RE.test(visitorTokenHash)) {
    throw consentError("consent_bad_token_hash", "visitor_token_hash must be a 64-character lowercase hex sha256");
  }
  if (!CONSENT_STATUSES.includes(status)) {
    throw consentError("consent_bad_status", `status must be one of ${CONSENT_STATUSES.join(", ")}`);
  }
  if (scopes === null || typeof scopes !== "object" || Array.isArray(scopes)) {
    throw consentError("consent_bad_scopes", "scopes must be an object");
  }
  const { rows: [existing] } = await client.query(
    "SELECT * FROM reliability_consent_records WHERE org_id = $1 AND store_id = $2 AND visitor_token_hash = $3",
    [orgId, storeId, visitorTokenHash],
  );
  const from = existing ? existing.status : null;
  if (!CONSENT_TRANSITIONS[from].includes(status)) {
    throw consentError(
      "consent_transition_invalid",
      `consent cannot move from ${from ?? "NULL"} to ${status}`,
    );
  }
  const { rows: [row] } = await client.query(
    `INSERT INTO reliability_consent_records (org_id, store_id, visitor_token_hash, status, scopes)
     VALUES ($1, $2, $3, $4, $5::jsonb)
     ON CONFLICT (org_id, store_id, visitor_token_hash) DO UPDATE
       SET status = EXCLUDED.status, scopes = EXCLUDED.scopes, updated_at = now()
     RETURNING *`,
    [orgId, storeId, visitorTokenHash, status, JSON.stringify(scopes)],
  );
  return mapConsent(row);
}

export async function getConsent(client, orgId, { storeId, visitorTokenHash }) {
  const { rows: [row] } = await client.query(
    "SELECT * FROM reliability_consent_records WHERE org_id = $1 AND store_id = $2 AND visitor_token_hash = $3",
    [orgId, storeId, visitorTokenHash],
  );
  return mapConsent(row);
}

export async function listConsentRecords(client, orgId, { storeId, status } = {}) {
  const where = ["org_id = $1"];
  const params = [orgId];
  if (storeId) { params.push(storeId); where.push(`store_id = $${params.length}`); }
  if (status) { params.push(status); where.push(`status = $${params.length}`); }
  const { rows } = await client.query(
    `SELECT * FROM reliability_consent_records WHERE ${where.join(" AND ")} ORDER BY updated_at DESC`,
    params,
  );
  return rows.map(mapConsent);
}

/** Counts per status per store: [{storeId, status, count}]. */
export async function consentStats(client, orgId, { storeId } = {}) {
  const where = ["org_id = $1"];
  const params = [orgId];
  if (storeId) { params.push(storeId); where.push(`store_id = $${params.length}`); }
  const { rows } = await client.query(
    `SELECT store_id, status, COUNT(*)::int AS count
       FROM reliability_consent_records WHERE ${where.join(" AND ")}
      GROUP BY store_id, status ORDER BY store_id, status`,
    params,
  );
  return rows.map((r) => ({ storeId: r.store_id, status: r.status, count: r.count }));
}

/** Upsert the banner config for one store (storeId null = org-wide). */
export async function saveCmpConfig(client, orgId, { storeId = null, bannerCopy = {}, enabled = true } = {}) {
  if (bannerCopy === null || typeof bannerCopy !== "object" || Array.isArray(bannerCopy)) {
    throw consentError("cmp_bad_banner_copy", "banner_copy must be an object");
  }
  const { rows: [row] } = await client.query(
    `INSERT INTO reliability_cmp_configs (org_id, store_id, banner_copy, enabled)
     VALUES ($1, $2, $3::jsonb, $4)
     ON CONFLICT (org_id, store_id) DO UPDATE
       SET banner_copy = EXCLUDED.banner_copy, enabled = EXCLUDED.enabled, updated_at = now()
     RETURNING *`,
    [orgId, storeId, JSON.stringify(bannerCopy), enabled === true],
  );
  return mapCmpConfig(row);
}

export async function getCmpConfig(client, orgId, { storeId = null } = {}) {
  const { rows: [row] } = await client.query(
    "SELECT * FROM reliability_cmp_configs WHERE org_id = $1 AND store_id IS NOT DISTINCT FROM $2",
    [orgId, storeId],
  );
  return mapCmpConfig(row);
}

export async function listCmpConfigs(client, orgId) {
  const { rows } = await client.query(
    "SELECT * FROM reliability_cmp_configs WHERE org_id = $1 ORDER BY created_at",
    [orgId],
  );
  return rows.map(mapCmpConfig);
}
