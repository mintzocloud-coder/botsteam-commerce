// @botsteam-commerce/api — authentication.
//
// Bearer tokens only. Three kinds exist in v1:
//   * owner sessions  (owner_sessions, resolved by resolve_owner_session)
//   * customer sessions (customer_sessions, resolved by resolve_customer_session)
//   * API keys (api_keys, resolved by resolve_api_key — a Bearer sk_...
//     token; only the key's SHA-256 hash is stored, the raw key is
//     shown once at issuance)
// The owner/customer resolvers are SECURITY DEFINER functions: the
// API calls them BEFORE it knows the org, and the token hash itself
// is the credential that discovers the org. Raw tokens are never
// stored or logged — only their SHA-256 hashes reach the database.
//
// API keys resolve the same way: resolve_api_key() (migration 0064)
// is a SECURITY DEFINER function that returns the single matching
// active, unexpired key row. It works because api_keys RLS is
// ENABLED but deliberately NOT forced (same design as
// owner_sessions): the function owner bypasses non-forced RLS. The
// API connects as commerce_app, never the table owner, so isolation
// still holds for all app traffic. An sk_... token that cannot
// resolve reads as unauthenticated (null) — resolveAuth never
// distinguishes unknown / revoked / expired, so it leaks nothing
// about the key.
//
// Boundary (P1-11): the anonymous cart token (carts.session_token_hash)
// is NOT accepted by the API in v1. Carts are created and managed under
// a customer or owner session. Cart-token auth arrives with the
// storefront service (P2).
import { createHash } from "node:crypto";
// The core package index is wired by the wave coordinator; until
// api-keys.mjs is exported from it, import the module directly by
// relative path (the same precedent the storefront uses for core
// modules, e.g. cx-returns.mjs).
import { verifyApiKey } from "../../../packages/commerce-core/src/api-keys.mjs";

export function sha256Hex(token) {
  return createHash("sha256").update(token).digest("hex");
}

/** Error with an HTTP status and a stable machine-readable code. */
export class ApiError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

export const unauthenticated = (message = "a valid Bearer token is required") => new ApiError(401, "unauthenticated", message);
export const forbidden = (message = "this token cannot perform this action") => new ApiError(403, "forbidden", message);
export const notFound = (message = "not found") => new ApiError(404, "not_found", message);
export const conflict = (code, message) => new ApiError(409, code, message);
export const badRequest = (code, message) => new ApiError(400, code, message);
/** 429 with a Retry-After (seconds). Carried on the error so the router can set the header. */
export const rateLimited = (code, message, retryAfterSeconds) => {
  const err = new ApiError(429, code, message);
  err.retryAfterSeconds = retryAfterSeconds;
  return err;
};

/**
 * Resolve the Authorization header to an auth object, or null when
 * there is no usable Bearer token. Resolution order is fixed
 * (api_key for sk_... tokens, then owner, then customer) so a token
 * can never resolve two ways. A revoked, expired or unknown sk_...
 * token resolves to null, exactly like an unknown session token.
 * @returns {Promise<{kind: 'owner', memberId: string, orgId: string} | {kind: 'customer', customerId: string, orgId: string, storeId: string} | {kind: 'api_key', keyId: string, orgId: string, scopes: string[], maxRequestsPerMinute: number | null} | null>}
 */
export async function resolveAuth(pool, req) {
  const header = req.headers.authorization ?? "";
  const match = /^Bearer\s+(\S+)$/.exec(header);
  if (!match) return null;
  if (match[1].startsWith("sk_")) {
    // Resolve via the SECURITY DEFINER function first: it needs no
    // org context (the hash itself discovers the org). Then verify
    // + touch last_used_at under that org's context, in a short
    // transaction so the set_config stays local to this call.
    const client = await pool.connect();
    try {
      const { rows: [row] } = await client.query("SELECT * FROM resolve_api_key($1)", [sha256Hex(match[1])]);
      if (!row) return null;
      await client.query("BEGIN");
      try {
        await client.query("SELECT set_config('app.org_id', $1, true)", [row.org_id]);
        const verified = await verifyApiKey(client, match[1]);
        await client.query("COMMIT");
        return { kind: "api_key", keyId: verified.keyId, orgId: verified.orgId, scopes: verified.scopes, maxRequestsPerMinute: verified.maxRequestsPerMinute };
      } catch (err) {
        await client.query("ROLLBACK").catch(() => {});
        throw err;
      }
    } catch {
      return null;
    } finally {
      client.release();
    }
  }
  const hash = sha256Hex(match[1]);
  const owner = await pool.query("SELECT * FROM resolve_owner_session($1)", [hash]);
  if (owner.rows.length > 0) {
    return { kind: "owner", memberId: owner.rows[0].member_id, orgId: owner.rows[0].org_id };
  }
  const customer = await pool.query("SELECT * FROM resolve_customer_session($1)", [hash]);
  if (customer.rows.length > 0) {
    return { kind: "customer", customerId: customer.rows[0].customer_id, orgId: customer.rows[0].org_id, storeId: customer.rows[0].store_id };
  }
  return null;
}

/** Require any authenticated caller. Throws 401 when there is none. */
export function requireAuth(auth) {
  if (!auth) throw unauthenticated();
  return auth;
}

/** Require one of the given kinds. Throws 401 without auth, 403 with the wrong kind. */
export function requireKind(auth, kinds) {
  requireAuth(auth);
  if (!kinds.includes(auth.kind)) throw forbidden(`this endpoint requires ${kinds.join(" or ")} auth`);
  return auth;
}

/** Set the RLS org context inside a transaction client. */
export async function setOrg(client, orgId) {
  await client.query("SELECT set_config('app.org_id', $1, true)", [orgId]);
}
