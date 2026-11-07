// @botsteam-commerce/storefront — multi-domain routing.
//
// A storefront request arrives with only a Host header — no session,
// no org context. The hostname IS what discovers the store. The
// database function resolve_store_by_domain() (migration 0013) does
// the lookup: exact match on a verified domain wins, else a
// single-level wildcard (*.example.com). Unverified domains never
// route. The function is SECURITY DEFINER and reads the domains
// table, which is RLS-enabled but deliberately NOT forced (the
// owner bypasses RLS only on a non-forced table) — see the
// migration header for the full rationale.
import { randomUUID } from "node:crypto";

/** Normalize a Host header value the same way the database does. */
export function normalizeHost(host) {
  if (typeof host !== "string") return "";
  let h = host.trim().toLowerCase();
  h = h.split(":")[0]; // strip a port (hostnames here are DNS names)
  h = h.replace(/\.$/, ""); // strip one trailing dot
  return h;
}

/**
 * Resolve a Host header to its store, or null when no store serves
 * this host. The store's org comes back with it — that is the org
 * the request runs under.
 */
export async function resolveStore(pool, host) {
  const normalized = normalizeHost(host);
  if (!normalized) return null;
  const { rows } = await pool.query("SELECT * FROM resolve_store_by_domain($1)", [normalized]);
  if (rows.length === 0) return null;
  const row = rows[0];
  return {
    storeId: row.store_id,
    orgId: row.org_id,
    domainId: row.domain_id,
    hostname: row.hostname,
    isPrimary: row.is_primary,
  };
}

/** Mint a request-scoped id (used by the server for its trace header). */
export function newRequestId() {
  return randomUUID();
}
