// @botsteam-commerce/commerce-core — Wave 0066: durable fixed-window
// rate limits + bot blocks (Blueprint §26/§55).
//
// The durable counterpart to the worker-local per-minute guards in
// api-keys.mjs / the API router: counters live in
// reliability_rate_limit_buckets, so they survive restarts and
// coordinate across processes. org_id NULL = a global (pre-auth)
// bucket, e.g. 'ip:1.2.3.4:/login'; the RLS policy admits NULL-org
// rows explicitly, so a global bucket is readable without an org
// context set.
//
// Bot mitigation is rate-based + header-based ONLY — no CAPTCHA
// vendor is integrated, and the admin page says so. A small
// allowlist of known-good bot user-agents (monitoring / health-check
// crawlers) is never blocked: isBlocked is consulted with the UA,
// and an allowlisted UA bypasses both the block and the consume
// gate in the enforcement helpers. Every block is a row in
// reliability_rate_limit_blocks (blocked -> expired / lifted) and is
// visible on the admin page — never a silent drop.
//
// Conventions: functions take (client, orgId, ...) first, never
// BEGIN/COMMIT, errors are Error objects with a `.code` property.
// consumeRateLimit returns (never throws) on denial: allowed=false
// with code 'rate_limit_exceeded', remaining 0 and resetAt.

import { walkMachine } from "./ai-manager.mjs";

function rateLimitError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

/** Known-good bot user-agents (monitoring / health-check crawlers) — never blocked. Substring match, case-insensitive. */
export const KNOWN_GOOD_BOT_UAS = [
  "googlebot",
  "bingbot",
  "uptimerobot",
  "pingdom",
  "statuscake",
  "datadog",
  "newrelic",
  "healthcheck",
  "kube-probe",
  "googlehc",
  "uptimemonitor",
];

/** True when the UA belongs to a known-good monitoring/health-check bot. */
export function isAllowlistedBot(userAgent) {
  if (typeof userAgent !== "string" || userAgent.length === 0) return false;
  const ua = userAgent.toLowerCase();
  return KNOWN_GOOD_BOT_UAS.some((known) => ua.includes(known));
}

function validateKey(key) {
  if (typeof key !== "string" || key.trim().length < 1 || key.trim().length > 500) {
    throw rateLimitError("rate_limit_bad_key", "key must be 1–500 characters");
  }
  return key.trim();
}

function validatePositiveInt(value, code, label) {
  if (!Number.isInteger(value) || value < 1) {
    throw rateLimitError(code, `${label} must be a positive integer`);
  }
  return value;
}

/**
 * Consume one hit of a fixed window. window_start is
 * floor(now / windowSeconds) * windowSeconds (UTC epoch). The
 * counter upserts, so concurrent callers share one row per window.
 * Returns { allowed, remaining, resetAt, count, limit } — when over
 * the limit, allowed=false, remaining=0, code='rate_limit_exceeded'
 * and retryAfterSeconds to the window reset. `now` is injectable
 * for tests (defaults to the current time).
 */
export async function consumeRateLimit(client, { key, orgId = null, limit, windowSeconds, now = new Date() } = {}) {
  const cleanKey = validateKey(key);
  const cleanLimit = validatePositiveInt(limit, "rate_limit_bad_limit", "limit");
  const cleanWindow = validatePositiveInt(windowSeconds, "rate_limit_bad_window", "windowSeconds");
  if (cleanWindow > 86400) throw rateLimitError("rate_limit_bad_window", "windowSeconds must be at most 86400");
  const nowMs = now instanceof Date ? now.getTime() : new Date(now).getTime();
  if (Number.isNaN(nowMs)) throw rateLimitError("rate_limit_bad_now", "now must be a valid date");
  const windowStart = new Date(Math.floor(nowMs / (cleanWindow * 1000)) * cleanWindow * 1000);
  const resetAt = new Date(windowStart.getTime() + cleanWindow * 1000);
  const { rows: [row] } = await client.query(
    `INSERT INTO reliability_rate_limit_buckets (org_id, key, window_start, count)
     VALUES ($1, $2, $3, 1)
     ON CONFLICT (org_id, key, window_start)
     DO UPDATE SET count = reliability_rate_limit_buckets.count + 1, updated_at = now()
     RETURNING count, window_start`,
    [orgId, cleanKey, windowStart.toISOString()],
  );
  const count = row.count;
  if (count > cleanLimit) {
    return {
      allowed: false,
      remaining: 0,
      resetAt,
      count,
      limit: cleanLimit,
      code: "rate_limit_exceeded",
      retryAfterSeconds: Math.max(1, Math.ceil((resetAt.getTime() - nowMs) / 1000)),
    };
  }
  return { allowed: true, remaining: cleanLimit - count, resetAt, count, limit: cleanLimit, code: null, retryAfterSeconds: null };
}

/** Bucket summary for the admin page: the most recent windows, newest first. */
export async function listBuckets(client, orgId, { limit = 20 } = {}) {
  const perPage = Math.min(200, Math.max(1, Number.isInteger(limit) ? limit : 20));
  const { rows } = await client.query(
    `SELECT key, window_start::text AS window_start, count, updated_at::text AS updated_at
       FROM reliability_rate_limit_buckets
      WHERE org_id IS NOT DISTINCT FROM $1 OR org_id IS NULL
      ORDER BY window_start DESC, updated_at DESC LIMIT $2`,
    [orgId, perPage],
  );
  return rows;
}

function toBlock(row) {
  if (!row) return null;
  return {
    id: row.id,
    orgId: row.org_id,
    key: row.key,
    reason: row.reason,
    expiresAt: row.expires_at,
    status: row.status,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

/** Create a temporary block for a key (logged; visible on the admin page). */
export async function blockKey(client, { key, orgId = null, reason, ttlSeconds = 3600, now = new Date() } = {}) {
  const cleanKey = validateKey(key);
  if (typeof reason !== "string" || reason.trim().length < 1 || reason.trim().length > 500) {
    throw rateLimitError("rate_limit_bad_reason", "reason must be 1–500 characters");
  }
  const ttl = validatePositiveInt(ttlSeconds, "rate_limit_bad_ttl", "ttlSeconds");
  const nowMs = now instanceof Date ? now.getTime() : new Date(now).getTime();
  const expiresAt = new Date(nowMs + ttl * 1000);
  const { rows: [row] } = await client.query(
    `INSERT INTO reliability_rate_limit_blocks (org_id, key, reason, expires_at, status)
     VALUES ($1, $2, $3, $4, 'blocked') RETURNING *`,
    [orgId, cleanKey, reason.trim(), expiresAt.toISOString()],
  );
  return toBlock(row);
}

/** Flip stale 'blocked' rows (past expires_at) to 'expired'. Returns how many flipped. */
export async function expireBlocks(client, orgId = null) {
  const { rowCount } = await client.query(
    `UPDATE reliability_rate_limit_blocks SET status = 'expired', updated_at = now()
      WHERE (org_id IS NOT DISTINCT FROM $1 OR org_id IS NULL) AND status = 'blocked' AND expires_at <= now()`,
    [orgId],
  );
  return { expired: rowCount };
}

/**
 * The live block for a key, or null. Stale blocks are flipped to
 * 'expired' first, so a caller never sees a dead block as live.
 * An allowlisted bot UA is never blocked — pass userAgent and it
 * returns null without consulting the table.
 */
export async function isBlocked(client, { key, orgId = null, userAgent = null } = {}) {
  if (userAgent !== null && isAllowlistedBot(userAgent)) return null;
  const cleanKey = validateKey(key);
  await expireBlocks(client, orgId);
  const { rows: [row] } = await client.query(
    `SELECT * FROM reliability_rate_limit_blocks
      WHERE org_id IS NOT DISTINCT FROM $1 AND key = $2 AND status = 'blocked' AND expires_at > now()
      ORDER BY created_at DESC LIMIT 1`,
    [orgId, cleanKey],
  );
  return toBlock(row);
}

/** Lift a block (blocked -> lifted). By blockId, else the live block for the key. */
export async function liftBlock(client, { key = null, orgId = null, blockId = null } = {}) {
  let id = blockId;
  if (!id) {
    if (!key) throw rateLimitError("rate_limit_bad_key", "liftBlock needs a blockId or a key");
    const live = await isBlocked(client, { key, orgId });
    if (!live) throw rateLimitError("rate_limit_block_not_found", `no live block for key: ${key}`);
    id = live.id;
  }
  const { rows: [row] } = await client.query(
    "SELECT org_id, key, status FROM reliability_rate_limit_blocks WHERE id = $1",
    [id],
  );
  if (!row) throw rateLimitError("rate_limit_block_not_found", `no such block: ${id}`);
  if (row.status !== "blocked") throw rateLimitError("rate_limit_block_not_found", `no live block: ${id} is ${row.status}`);
  if (row.org_id !== null && row.org_id !== orgId) {
    throw rateLimitError("rate_limit_block_not_found", `no such block: ${id}`);
  }
  await walkMachine(client, "reliability_rate_limit_blocks", "reliability_rate_limit_blocks", id, "lifted");
  const { rows: [done] } = await client.query("SELECT * FROM reliability_rate_limit_blocks WHERE id = $1", [id]);
  return toBlock(done);
}

/** Blocks, newest first (all statuses unless filtered). */
export async function listBlocks(client, orgId, { status = null, limit = 20 } = {}) {
  const perPage = Math.min(200, Math.max(1, Number.isInteger(limit) ? limit : 20));
  const { rows } = await client.query(
    `SELECT * FROM reliability_rate_limit_blocks
      WHERE (org_id IS NOT DISTINCT FROM $1 OR org_id IS NULL) AND ($2::text IS NULL OR status = $2)
      ORDER BY created_at DESC LIMIT $3`,
    [orgId, status, perPage],
  );
  return rows.map(toBlock);
}
