// @botsteam-commerce/commerce-core — API keys, scopes and rate limits.
//
// Wave 0064 (Advanced modules). Tables api_keys + api_key_usage_daily
// (migration 0064). Same secret rule as agentic delegated tokens and
// gift cards: the raw key is shown ONCE at issuance and never stored —
// only its SHA-256 hash (key_hash) reaches the database. key_prefix is
// the first 8 chars of the raw key, for display only.
//
// Scopes are "<resource>.<action>" strings (e.g. products.read) or the
// wildcard "<resource>.*". Owners pass every scope check; an API key
// passes only when it holds the exact scope or the resource wildcard.
//
// Rate limits — two layers, and they are NOT the same guarantee:
//   * Per-minute: enforced in-process per API worker via a sliding
//     60s window keyed by keyId (module-level Map). This is a
//     worker-local guard only: it does NOT survive a restart and
//     does NOT coordinate across processes. The migration is frozen
//     for this wave, so there is no per-minute table to enforce
//     against durably, and no new table is invented here.
//   * Daily: DURABLE and cross-process. The plan cap
//     (p2_tenant_limits.max_api_calls_day) is checked against the
//     summed api_key_usage_daily rows for the org, for today (UTC).
//     An org with no p2_tenant_limits row is not a tenant and the
//     daily cap is skipped (returned as dailyCap null). Breach
//     throws api_key_daily_cap_exceeded with a Retry-After to the
//     next UTC midnight.
// Both limiters count COMPLETED calls only: recordApiKeyCall runs after
// a successful handler, and it is the call that records the
// per-minute bucket hit as well as the durable daily row. A burst of
// concurrent requests can therefore pass the per-minute check before
// any of them records — the per-minute limit is a guard, not an
// exact gate; the daily cap is the exact, durable one.
//
// Auth resolution (migration 0064 integration fix): api_keys RLS is
// ENABLED but deliberately NOT forced, and the migration adds a
// resolve_api_key() SECURITY DEFINER function — so a key hash CAN be
// looked up before the org is known (the resolve_owner_session
// pattern, which only works because owner_sessions is deliberately
// NOT forced). verifyApiKey works on any client that already
// carries the org context (every engine call inside an org
// transaction); resolveAuth calls the resolver first and then
// verifyApiKey under the discovered org, so live Bearer sk_...
// resolution works over the plain API pool (proven by
// apps/api/src/api-keys.test.mjs). A key that cannot resolve reads
// as null (401 downstream) — it never leaks whether a key exists,
// is revoked or is expired.
//
// Module functions never BEGIN/COMMIT — the caller owns the
// transaction. Partial isolation via SAVEPOINTs. Errors are Error
// objects with a `.code` property. Unknowns stay unknown (null +
// named reason), never zero, never guessed.

import { randomBytes, createHash } from "node:crypto";
import { walkMachine } from "./ai-manager.mjs";

export const API_KEY_PREFIX = "sk_";
export const DEFAULT_MAX_REQUESTS_PER_MINUTE = 60;
export const API_KEY_SCOPE_PATTERN = /^[a-z][a-z0-9_]*\.[a-z][a-z0-9_]*$/;
export const API_KEY_WILDCARD_SCOPE_PATTERN = /^[a-z][a-z0-9_]*\.\*$/;

function apiKeyError(code, message) {
  const err = new Error(message);
  err.code = code;
  return err;
}

export function hashApiKey(rawKey) {
  return createHash("sha256").update(rawKey, "utf8").digest("hex");
}

/** Today's UTC date as YYYY-MM-DD (the usage bucket day). */
export function utcToday() {
  return new Date().toISOString().slice(0, 10);
}

function secondsUntilNextUtcMidnight(now = new Date()) {
  const next = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1, 0, 0, 0, 0));
  return Math.max(1, Math.ceil((next - now) / 1000));
}

function isValidScope(scope) {
  return typeof scope === "string" && (API_KEY_SCOPE_PATTERN.test(scope) || API_KEY_WILDCARD_SCOPE_PATTERN.test(scope));
}

const PUBLIC_KEY_COLUMNS =
  "id, org_id, name, key_prefix, scopes, max_requests_per_minute, status, last_used_at, expires_at, created_by, created_at, updated_at";

function stripHash(row) {
  if (!row) return row;
  const { key_hash: _hash, ...rest } = row;
  return rest;
}

// --- Issuance / lookup ---

export async function issueApiKey(client, orgId, { name, scopes, maxRequestsPerMinute = null, expiresAt = null, createdBy = null } = {}) {
  if (typeof name !== "string" || name.trim().length < 1 || name.trim().length > 100) {
    throw apiKeyError("api_key_bad_name", "the key name must be 1–100 characters");
  }
  if (!Array.isArray(scopes)) {
    throw apiKeyError("api_key_bad_scope", "scopes must be an array of \"<resource>.<action>\" strings");
  }
  for (const scope of scopes) {
    if (!isValidScope(scope)) {
      throw apiKeyError("api_key_bad_scope", `invalid scope: ${scope}`);
    }
  }
  let perMinute = null;
  if (maxRequestsPerMinute !== null && maxRequestsPerMinute !== undefined) {
    if (!Number.isInteger(maxRequestsPerMinute) || maxRequestsPerMinute < 1) {
      throw apiKeyError("api_key_bad_limit", "maxRequestsPerMinute must be a positive integer or null (plan default)");
    }
    perMinute = maxRequestsPerMinute;
  }
  let expires = null;
  if (expiresAt !== null && expiresAt !== undefined) {
    expires = expiresAt instanceof Date ? expiresAt : new Date(expiresAt);
    if (Number.isNaN(expires.getTime())) {
      throw apiKeyError("api_key_bad_expiry", "expiresAt must be a valid date or null");
    }
  }
  const rawKey = `${API_KEY_PREFIX}${randomBytes(16).toString("hex")}`;
  const { rows: [row] } = await client.query(
    `INSERT INTO api_keys (org_id, name, key_hash, key_prefix, scopes, max_requests_per_minute, expires_at, created_by)
     VALUES ($1, $2, $3, $4, $5::jsonb, $6, $7, $8) RETURNING ${PUBLIC_KEY_COLUMNS}`,
    [orgId, name.trim(), hashApiKey(rawKey), rawKey.slice(0, 8), JSON.stringify(scopes), perMinute, expires, createdBy],
  );
  return { ...row, rawKey };
}

// Lookup by hash. The caller must already carry the org context
// (app.org_id) — see the module header: without it RLS FORCED
// returns no rows and the key reads as unknown.
export async function verifyApiKey(client, rawKey) {
  if (typeof rawKey !== "string" || !rawKey.startsWith(API_KEY_PREFIX)) {
    throw apiKeyError("api_key_unknown", "not an API key");
  }
  const { rows: [row] } = await client.query(
    "SELECT * FROM api_keys WHERE key_hash = $1",
    [hashApiKey(rawKey)],
  );
  if (!row) throw apiKeyError("api_key_unknown", "no such API key");
  if (row.status === "revoked") throw apiKeyError("api_key_revoked", "this API key was revoked");
  if (row.expires_at && new Date(row.expires_at) <= new Date()) {
    throw apiKeyError("api_key_expired", "this API key expired");
  }
  // Best-effort touch: a touch failure must never fail verification.
  // Inside a transaction the touch is guarded by a SAVEPOINT so a
  // failure cannot abort the caller's transaction; outside one (a
  // bare pool client) the SAVEPOINT itself fails and the plain
  // UPDATE runs instead.
  try {
    await client.query("SAVEPOINT api_key_touch");
    try {
      await client.query("UPDATE api_keys SET last_used_at = now() WHERE id = $1", [row.id]);
      await client.query("RELEASE SAVEPOINT api_key_touch");
    } catch {
      await client.query("ROLLBACK TO SAVEPOINT api_key_touch").catch(() => {});
      await client.query("RELEASE SAVEPOINT api_key_touch").catch(() => {});
    }
  } catch {
    try {
      await client.query("UPDATE api_keys SET last_used_at = now() WHERE id = $1", [row.id]);
    } catch {
      // Best-effort: the touch is not the verification.
    }
  }
  return {
    orgId: row.org_id,
    keyId: row.id,
    scopes: row.scopes ?? [],
    maxRequestsPerMinute: row.max_requests_per_minute,
  };
}

export async function getApiKey(client, orgId, keyId) {
  const { rows: [row] } = await client.query(
    `SELECT ${PUBLIC_KEY_COLUMNS} FROM api_keys WHERE id = $1 AND org_id = $2`,
    [keyId, orgId],
  );
  if (!row) throw apiKeyError("api_key_not_found", `no such API key: ${keyId}`);
  return row;
}

export async function listApiKeys(client, orgId) {
  const { rows } = await client.query(
    `SELECT ${PUBLIC_KEY_COLUMNS} FROM api_keys WHERE org_id = $1 ORDER BY created_at DESC`,
    [orgId],
  );
  return rows;
}

// Machine active -> revoked (state_transitions, migration 0064).
export async function revokeApiKey(client, orgId, keyId) {
  await getApiKey(client, orgId, keyId);
  await walkMachine(client, "api_keys", "api_keys", keyId, "revoked");
  return getApiKey(client, orgId, keyId);
}

// --- Scope enforcement ---

export function requireApiScope(auth, scope) {
  if (!auth || typeof auth !== "object") {
    throw apiKeyError("api_key_scope_missing", `this call needs scope ${scope}`);
  }
  if (auth.kind === "owner") return true;
  if (auth.kind === "api_key") {
    const scopes = Array.isArray(auth.scopes) ? auth.scopes : [];
    const resource = scope.split(".")[0];
    if (scopes.includes(scope) || scopes.includes(`${resource}.*`)) return true;
  }
  throw apiKeyError("api_key_scope_missing", `this call needs scope ${scope}`);
}

// --- Rate limits ---

// Worker-local per-minute buckets: keyId -> [epoch ms of completed
// calls in the current 60s window]. Single-process only — see the
// module header.
const minuteBuckets = new Map();

function pruneMinuteBucket(keyId, nowMs) {
  const hits = (minuteBuckets.get(keyId) ?? []).filter((t) => t > nowMs - 60000);
  if (hits.length === 0) minuteBuckets.delete(keyId);
  else minuteBuckets.set(keyId, hits);
  return hits;
}

/** Test/support only: clear the worker-local per-minute buckets. */
export function resetApiKeyRateLimitState() {
  minuteBuckets.clear();
}

// Durable daily cap (plan) + worker-local per-minute guard. Pure
// check — it records nothing; recordApiKeyCall records the hit.
// Throws api_key_rate_limited (per-minute) or
// api_key_daily_cap_exceeded (daily cap), each with
// .retryAfterSeconds. Returns the check detail when allowed.
export async function checkApiKeyRateLimit(client, orgId, { keyId, maxRequestsPerMinute = null, date = utcToday() } = {}) {
  if (typeof keyId !== "string" || keyId.length === 0) {
    throw apiKeyError("api_key_bad_key", "checkApiKeyRateLimit needs a keyId");
  }
  const nowMs = Date.now();
  const perMinuteLimit = maxRequestsPerMinute ?? DEFAULT_MAX_REQUESTS_PER_MINUTE;
  const perMinuteUsed = pruneMinuteBucket(keyId, nowMs).length;
  if (perMinuteUsed >= perMinuteLimit) {
    const oldest = minuteBuckets.get(keyId)[0];
    const err = apiKeyError("api_key_rate_limited", `per-minute limit of ${perMinuteLimit} calls reached for this API key`);
    err.retryAfterSeconds = Math.max(1, Math.ceil((oldest + 60000 - nowMs) / 1000));
    err.perMinuteLimit = perMinuteLimit;
    err.perMinuteUsed = perMinuteUsed;
    throw err;
  }
  // Durable daily cap: the org-wide sum for today against the plan.
  // No p2_tenant_limits row means the org is not a tenant — skip.
  const { rows: [limits] } = await client.query(
    "SELECT max_api_calls_day FROM p2_tenant_limits WHERE org_id = $1",
    [orgId],
  );
  if (!limits) {
    return { allowed: true, keyId, perMinuteLimit, perMinuteUsed, dailyCap: null, callsToday: null, retryAfterSeconds: null };
  }
  const { rows: [{ n: callsToday }] } = await client.query(
    "SELECT COALESCE(SUM(calls), 0)::int AS n FROM api_key_usage_daily WHERE org_id = $1 AND usage_date = $2",
    [orgId, date],
  );
  if (callsToday >= limits.max_api_calls_day) {
    const err = apiKeyError("api_key_daily_cap_exceeded", `daily API call cap of ${limits.max_api_calls_day} reached for this org`);
    err.retryAfterSeconds = secondsUntilNextUtcMidnight();
    err.dailyCap = limits.max_api_calls_day;
    err.callsToday = callsToday;
    throw err;
  }
  return { allowed: true, keyId, perMinuteLimit, perMinuteUsed, dailyCap: limits.max_api_calls_day, callsToday, retryAfterSeconds: null };
}

// Durable daily counter (one row per org + key + day) + the
// worker-local per-minute bucket hit. Does NOT write
// saas_usage_daily — the SaaS metering rollup aggregates api_calls
// from this table.
export async function recordApiKeyCall(client, orgId, { keyId, date = utcToday() } = {}) {
  if (typeof keyId !== "string" || keyId.length === 0) {
    throw apiKeyError("api_key_bad_key", "recordApiKeyCall needs a keyId");
  }
  const { rows: [row] } = await client.query(
    `INSERT INTO api_key_usage_daily (org_id, api_key_id, usage_date, calls)
     VALUES ($1, $2, $3, 1)
     ON CONFLICT (org_id, api_key_id, usage_date)
     DO UPDATE SET calls = api_key_usage_daily.calls + 1, updated_at = now()
     RETURNING id, org_id, api_key_id, usage_date::text AS usage_date, calls`,
    [orgId, keyId, date],
  );
  const nowMs = Date.now();
  const hits = pruneMinuteBucket(keyId, nowMs);
  hits.push(nowMs);
  minuteBuckets.set(keyId, hits);
  return row;
}
