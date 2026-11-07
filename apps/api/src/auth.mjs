// @botsteam-commerce/api — authentication.
//
// Bearer tokens only. Two kinds exist in v1:
//   * owner sessions  (owner_sessions, resolved by resolve_owner_session)
//   * customer sessions (customer_sessions, resolved by resolve_customer_session)
// Both resolvers are SECURITY DEFINER functions: the API calls them
// BEFORE it knows the org, and the token hash itself is the credential
// that discovers the org. Raw tokens are never stored or logged — only
// their SHA-256 hashes reach the database.
//
// Boundary (P1-11): the anonymous cart token (carts.session_token_hash)
// is NOT accepted by the API in v1. Carts are created and managed under
// a customer or owner session. Cart-token auth arrives with the
// storefront service (P2).
import { createHash } from "node:crypto";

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

/**
 * Resolve the Authorization header to an auth object, or null when
 * there is no usable Bearer token. Resolution order is fixed
 * (owner, then customer) so a token can never resolve two ways.
 * @returns {Promise<{kind: 'owner', memberId: string, orgId: string} | {kind: 'customer', customerId: string, orgId: string, storeId: string} | null>}
 */
export async function resolveAuth(pool, req) {
  const header = req.headers.authorization ?? "";
  const match = /^Bearer\s+(\S+)$/.exec(header);
  if (!match) return null;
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
