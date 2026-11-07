// @botsteam-commerce/commerce-core — supplier capability matrix
// (Phase 3 remainder: supplier adapter framework, master plan
// §7.2/7.3/38).
//
// The matrix is the framework's enforcement point: one row per
// (org, supplier, capability) in supplier_capabilities (migration
// 0036), with a lifecycle in state_transitions (unverified ->
// verified_sandbox -> verified_live; failed / unsupported at any
// verified stage; re-verification from failed / unsupported).
// A missing row means unverified — the same as an explicit row.
//
// `requireCapability` is the gate: it throws
// `capability_not_verified` unless the capability is
// verified_sandbox or verified_live AND the scope the
// verification covered includes the requested country / currency
// (an empty scope list means "no restriction recorded" — the
// verification covered everything it was asked about, which for
// the test adapter is every country and currency).
// `createGatedSupplierAdapter` wires that gate into a
// @botsteam-commerce/supplier adapter, so callers can never invoke
// a method whose capability is not verified — including createOrder
// and payOrder, which must never run on an unverified capability.
// Live adapters are BLOCKED_EXTERNAL (they need supplier
// accounts); the test adapter's capabilities are verified by
// running its conformance suite (see the admin verify-test route).

import { createGatedAdapter, KNOWN_PROVIDERS, SUPPLIER_CAPABILITIES } from "../../supplier/src/index.mjs";
import { recordEventSafe } from "./funnel.mjs";
import {
  supplierCapabilitySchema,
  supplierCapabilityScopeSchema,
  supplierCapabilityStatusSchema,
} from "./validation.mjs";

function capabilityError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

async function audit(client, orgId, entityType, entityId, action, details, actorRef) {
  const traceId = await client.query("SELECT current_setting('app.trace_id', true) AS t");
  await client.query(
    `INSERT INTO audit_events (org_id, actor_type, actor_ref, entity_type, entity_id, action, details, trace_id)
     VALUES ($1, 'system', $2, $3, $4, $5, $6::jsonb, $7)`,
    [orgId, actorRef ?? null, entityType, entityId, action, JSON.stringify(details), traceId.rows[0].t || null],
  );
}

async function assertSupplierBelongsToOrg(client, orgId, supplierId) {
  const { rows: [row] } = await client.query("SELECT id FROM suppliers WHERE id = $1", [supplierId]);
  if (!row) throw capabilityError("supplier_not_found", "no such supplier");
}

// Register a supplier: the row in suppliers + one explicit
// 'unverified' row per capability, so the matrix is complete and
// auditable from the start. The adapter code must be known;
// building a real adapter needs a supplier account.
export async function registerSupplier(client, orgId, { name, adapter, homepageUrl = null }) {
  if (!KNOWN_PROVIDERS.includes(adapter)) {
    throw capabilityError("unknown_supplier_provider", `unknown supplier provider code: ${adapter}`);
  }
  if (typeof name !== "string" || name.trim().length === 0) {
    throw capabilityError("invalid_supplier_name", "a supplier needs a name");
  }
  const { rows: [supplier] } = await client.query(
    "INSERT INTO suppliers (org_id, name, adapter) VALUES ($1, $2, $3) RETURNING id, name, adapter",
    [orgId, name.trim(), adapter],
  );
  for (const capability of SUPPLIER_CAPABILITIES) {
    await client.query(
      "INSERT INTO supplier_capabilities (org_id, supplier_id, capability, status) VALUES ($1, $2, $3, 'unverified')",
      [orgId, supplier.id, capability],
    );
  }
  await audit(client, orgId, "suppliers", supplier.id, "supplier_registered", {
    name: supplier.name, adapter: supplier.adapter, homepage_url: homepageUrl,
  }, supplier.id);
  await recordEventSafe(client, orgId, { type: "supplier_registered", sourceEventId: `supplier:${supplier.id}`, occurredAt: new Date(), payload: { supplierId: supplier.id, adapter: supplier.adapter } });
  return supplier;
}

export async function listSuppliers(client, orgId) {
  const { rows } = await client.query(
    "SELECT id, name, adapter, status, created_at FROM suppliers ORDER BY created_at DESC LIMIT 100",
  );
  return rows;
}

// The full matrix for one supplier: all thirteen capabilities with
// their stored status (unverified when no row exists).
export async function listSupplierCapabilities(client, orgId, supplierId) {
  await assertSupplierBelongsToOrg(client, orgId, supplierId);
  const { rows } = await client.query(
    `SELECT capability, status, scope, proof, verified_at, verified_by
       FROM supplier_capabilities WHERE supplier_id = $1 ORDER BY capability`,
    [supplierId],
  );
  const byCapability = new Map(rows.map((r) => [r.capability, r]));
  return SUPPLIER_CAPABILITIES.map((capability) => {
    const row = byCapability.get(capability);
    return row ?? { capability, status: "unverified", scope: { countries: [], currencies: [] }, proof: null, verified_at: null, verified_by: null };
  });
}

// Walk one capability through the machine. `to` must be a legal
// edge from the current status (or from NULL for a missing row).
// Moving to a verified status records verified_at + verified_by;
// moving away from one clears them.
export async function walkCapability(client, orgId, { supplierId, capability, to, scope = null, proof = null, actorRef = null }) {
  const parsedCapability = supplierCapabilitySchema.safeParse(capability);
  if (!parsedCapability.success) throw capabilityError("invalid_capability", `unknown capability: ${capability}`);
  const parsedTo = supplierCapabilityStatusSchema.safeParse(to);
  if (!parsedTo.success) throw capabilityError("invalid_capability_status", `unknown capability status: ${to}`);
  const parsedScope = scope === null ? null : supplierCapabilityScopeSchema.safeParse(scope);
  if (parsedScope && !parsedScope.success) {
    throw capabilityError("invalid_capability_scope", parsedScope.error.issues[0].message);
  }
  await assertSupplierBelongsToOrg(client, orgId, supplierId);
  const { rows: [row] } = await client.query(
    "SELECT id, status, scope, proof FROM supplier_capabilities WHERE supplier_id = $1 AND capability = $2 FOR UPDATE",
    [supplierId, capability],
  );
  const from = row ? row.status : null;
  if (from === to) return { supplierId, capability, status: to, unchanged: true };
  const { rows: [edge] } = await client.query(
    `SELECT 1 AS ok FROM state_transitions WHERE entity = 'supplier_capabilities'
      AND ((from_status IS NULL AND $1::text IS NULL) OR from_status = $1) AND to_status = $2`,
    [from, to],
  );
  if (!edge) {
    throw capabilityError("invalid_capability_transition", `cannot move ${capability} from ${from ?? "nothing"} to ${to}`);
  }
  const verified = to === "verified_sandbox" || to === "verified_live";
  const scopeValue = parsedScope ? parsedScope.data : (row ? row.scope : { countries: [], currencies: [] });
  const proofValue = proof ?? (row ? row.proof : null);
  let id = row?.id;
  if (row) {
    await client.query(
      `UPDATE supplier_capabilities
          SET status = $1, scope = $2::jsonb, proof = $3,
              verified_at = CASE WHEN $4 THEN now() ELSE NULL END,
              verified_by = CASE WHEN $4 THEN $5 ELSE NULL END,
              updated_at = now()
        WHERE id = $6`,
      [to, JSON.stringify(scopeValue), proofValue, verified, actorRef, id],
    );
  } else {
    const { rows: [created] } = await client.query(
      `INSERT INTO supplier_capabilities (org_id, supplier_id, capability, status, scope, proof, verified_at, verified_by)
       VALUES ($1, $2, $3, $4, $5::jsonb, $6, CASE WHEN $7 THEN now() ELSE NULL END, CASE WHEN $7 THEN $8 ELSE NULL END)
       RETURNING id`,
      [orgId, supplierId, capability, to, JSON.stringify(scopeValue), proofValue, verified, actorRef],
    );
    id = created.id;
  }
  await audit(client, orgId, "supplier_capabilities", id, "supplier_capability_changed", {
    supplier_id: supplierId, capability, from, to, scope: scopeValue, proof: proofValue,
  }, actorRef ?? supplierId);
  if (verified) {
    await recordEventSafe(client, orgId, { type: "capability_verified", sourceEventId: `capability:${supplierId}:${capability}:${to}`, occurredAt: new Date(), payload: { supplierId, capability, status: to } });
  }
  return { supplierId, capability, status: to, unchanged: false };
}

// THE GATE. Throws unless the capability is verified (sandbox or
// live) AND the verification's scope covers the requested country /
// currency. An empty scope list means no restriction was recorded.
export async function requireCapability(client, orgId, { supplierId, capability, country = null, currency = null }) {
  const parsed = supplierCapabilitySchema.safeParse(capability);
  if (!parsed.success) throw capabilityError("invalid_capability", `unknown capability: ${capability}`);
  await assertSupplierBelongsToOrg(client, orgId, supplierId);
  const { rows: [row] } = await client.query(
    "SELECT status, scope FROM supplier_capabilities WHERE supplier_id = $1 AND capability = $2",
    [supplierId, capability],
  );
  const status = row?.status ?? "unverified";
  if (status !== "verified_sandbox" && status !== "verified_live") {
    throw capabilityError(
      "capability_not_verified",
      `${capability} is ${status} for this supplier — it cannot be used until it is verified (sandbox or live)`,
    );
  }
  const scope = row?.scope ?? { countries: [], currencies: [] };
  if (country && Array.isArray(scope.countries) && scope.countries.length > 0 && !scope.countries.includes(country)) {
    throw capabilityError("capability_not_verified", `${capability} was verified for ${scope.countries.join(", ")}, not ${country}`);
  }
  if (currency && Array.isArray(scope.currencies) && scope.currencies.length > 0 && !scope.currencies.includes(currency)) {
    throw capabilityError("capability_not_verified", `${capability} was verified for ${scope.currencies.join(", ")}, not ${currency}`);
  }
  return { supplierId, capability, status };
}

// The framework's enforcement point for callers: a gated adapter
// whose every method first passes requireCapability for the
// supplier's matrix. `adapter` is a raw adapter object
// (createSupplierAdapter); `supplierId` is the registered row.
export function createGatedSupplierAdapter(client, orgId, { supplierId, adapter }) {
  return createGatedAdapter(adapter, async (capability, scope) => {
    await requireCapability(client, orgId, { supplierId, capability, country: scope.country, currency: scope.currency });
  });
}
