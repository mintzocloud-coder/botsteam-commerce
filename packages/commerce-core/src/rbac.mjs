// @botsteam-commerce/commerce-core — RBAC engine (Wave 0060,
// Blueprint §61/§69 reorder).
//
// Activates the EXISTING owner_roles / role_permissions /
// role_assignments schema (migration 0007) — no second roles system.
// The DB function has_permission(p_member_id, p_permission) is the
// source of truth and already covers the owner bypass: it returns
// true when the member's organization_members.role is 'owner',
// otherwise true only when an assigned role grants the permission.
// 'admin'/'member'/'viewer' get NO implicit permissions. This
// module calls that function (plus an explicit org-membership
// check, fail closed) instead of re-implementing the rule in JS.
//
// Permission names are a small fixed set, validated by Zod.
// No staff signup in this wave (self-serve signup is wave 0064):
// members exist only via the existing organization_members rows,
// and roles are assigned to them by an owner.
//
// Conventions: functions take (client, orgId, ...) first, never
// BEGIN/COMMIT, errors are Error objects with a `.code` property.

import { z } from "zod";

function rbacError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

export const RBAC_PERMISSIONS = [
  "ads.manage",
  "refunds.manage",
  "approvals.decide",
  "roles.manage",
  "scheduler.run",
  "notifications.manage",
  "bi.manage",
  "reliability.slo.manage",
  "cx.returns.manage",
  "cx.disputes.manage",
  "cx.fraud.review",
  "cx.promises.view",
  "cx.duty.manage",
  "cx.dunning.manage",
  "cx.loyalty.manage",
  "cx.retention.manage",
  "cx.sizing.manage",
  "cx.creators.manage",
  "cx.protocols.manage",
  "cx.visualsearch.manage",
  "pim.manage",
  "merch.manage",
  "saas.billing.manage",
  "saas.tenants.manage",
  "api.keys.manage",
  "kyc.manage",
  "partner.manage",
  "reliability.mfa.manage",
  "reliability.privacy.manage",
  "reliability.cdn.manage",
  "reliability.ratelimit.manage",
  // Wave 0066 (Builder B): DR restore drills + outbox dead-letter queue.
  "reliability.dr.manage",
  "reliability.dlq.manage",
  // Wave 0066 (Builder E): accessibility findings.
  "reliability.a11y.manage",
  // Wave 0067: final wave §42/§60 + §63 closure.
  "b2b2c.manage",
  "preorder.manage",
  "digital.manage",
  "boxes.manage",
  "live.manage",
  "partner.distributor.manage",
  "b2b.depth.manage",
  "b2b.edi.manage",
  "acceptance.manage",
  // Wave 0068: Voice AI (owner voice assistant loop).
  "voice.manage",
  // Wave 0069: Self-hosted LLM brain (AI Brain admin + LLM API).
  "ai.brain.manage",
  // Wave 0071: Owner single-chat UI (chat window + approvals).
  "chat.use",
  // Wave 0072: WhatsApp admin page (page + config) and test sends.
  "whatsapp.manage",
  "whatsapp.send",
  // Wave 0075: Telegram bot + channel monitoring admin page.
  "telegram.manage",
  // Wave 0073: No-API supplier fallback kit (hub + detail pages, CSV/feed/webhook/browser tasks/internal endpoints/API requests).
  "suppliers.fallbacks.manage",
  // Wave 0074: Shipment tracking + NDR (admin shipments list, NDR queue).
  "shipments.track.manage",
  "shipments.ndr.manage",
];

const permissionSchema = z.enum(RBAC_PERMISSIONS);
const roleSchema = z.object({
  name: z.string().trim().min(1).max(100),
  description: z.string().trim().max(500).nullable().optional(),
});

async function requireMemberInOrg(client, orgId, memberId) {
  const { rows: [member] } = await client.query(
    "SELECT id FROM organization_members WHERE id = $1 AND org_id = $2",
    [memberId, orgId],
  );
  if (!member) throw rbacError("member_not_found", "no such member in this org");
  return member;
}

async function requireRoleInOrg(client, orgId, roleId) {
  const { rows: [role] } = await client.query(
    "SELECT * FROM owner_roles WHERE id = $1 AND org_id = $2",
    [roleId, orgId],
  );
  if (!role) throw rbacError("role_not_found", "no such role in this org");
  return role;
}

/**
 * True iff the member may use the permission. Owners ALWAYS pass
 * (via the DB has_permission function). A member outside this org
 * never passes. An unknown permission name fails Zod validation.
 */
export async function hasPermission(client, orgId, memberId, permission) {
  const parsed = permissionSchema.parse(permission);
  if (!memberId) return false;
  const { rows: [member] } = await client.query(
    "SELECT id FROM organization_members WHERE id = $1 AND org_id = $2",
    [memberId, orgId],
  );
  if (!member) return false;
  const { rows: [row] } = await client.query(
    "SELECT has_permission($1, $2) AS allowed",
    [memberId, parsed],
  );
  return row?.allowed === true;
}

/** Throws an error with code `permission_denied` when false. */
export async function requirePermission(client, orgId, memberId, permission) {
  const allowed = await hasPermission(client, orgId, memberId, permission);
  if (!allowed) {
    throw rbacError("permission_denied", `member lacks the ${permission} permission`);
  }
  return true;
}

/** Create a role in this org. Duplicate names fail with `role_already_exists`.
 * The insert runs behind a SAVEPOINT so the duplicate-key failure
 * never aborts the caller's transaction. */
export async function createRole(client, orgId, input) {
  const { name, description } = roleSchema.parse(input ?? {});
  await client.query("SAVEPOINT rbac_create_role");
  try {
    const { rows: [row] } = await client.query(
      "INSERT INTO owner_roles (org_id, name, description) VALUES ($1, $2, $3) RETURNING *",
      [orgId, name, description ?? null],
    );
    await client.query("RELEASE SAVEPOINT rbac_create_role");
    return row;
  } catch (err) {
    await client.query("ROLLBACK TO SAVEPOINT rbac_create_role");
    await client.query("RELEASE SAVEPOINT rbac_create_role");
    if (err.code === "23505") {
      throw rbacError("role_already_exists", `a role named '${name}' already exists in this org`);
    }
    throw err;
  }
}

/** All roles in this org, by name. */
export async function listRoles(client, orgId) {
  const { rows } = await client.query(
    "SELECT * FROM owner_roles WHERE org_id = $1 ORDER BY name",
    [orgId],
  );
  return rows;
}

/** Grant a permission to a role. Idempotent: granting twice is one row. */
export async function grantPermission(client, orgId, roleId, permission) {
  const parsed = permissionSchema.parse(permission);
  await requireRoleInOrg(client, orgId, roleId);
  const { rows: [row] } = await client.query(
    `INSERT INTO role_permissions (role_id, permission) VALUES ($1, $2)
     ON CONFLICT (role_id, permission) DO NOTHING RETURNING *`,
    [roleId, parsed],
  );
  if (row) return row;
  const { rows: [existing] } = await client.query(
    "SELECT * FROM role_permissions WHERE role_id = $1 AND permission = $2",
    [roleId, parsed],
  );
  return existing;
}

/** Revoke a permission from a role. Returns `{ revoked: boolean }`. */
export async function revokePermission(client, orgId, roleId, permission) {
  const parsed = permissionSchema.parse(permission);
  await requireRoleInOrg(client, orgId, roleId);
  const { rows } = await client.query(
    "DELETE FROM role_permissions WHERE role_id = $1 AND permission = $2 RETURNING id",
    [roleId, parsed],
  );
  return { revoked: rows.length > 0 };
}

/** Assign a role to a member of this org. Idempotent. */
export async function assignRole(client, orgId, memberId, roleId) {
  await requireRoleInOrg(client, orgId, roleId);
  await requireMemberInOrg(client, orgId, memberId);
  const { rows: [row] } = await client.query(
    `INSERT INTO role_assignments (role_id, member_id) VALUES ($1, $2)
     ON CONFLICT (role_id, member_id) DO NOTHING RETURNING *`,
    [roleId, memberId],
  );
  if (row) return row;
  const { rows: [existing] } = await client.query(
    "SELECT * FROM role_assignments WHERE role_id = $1 AND member_id = $2",
    [roleId, memberId],
  );
  return existing;
}

/** Remove a role from a member. Returns `{ removed: boolean }`. */
export async function unassignRole(client, orgId, memberId, roleId) {
  await requireRoleInOrg(client, orgId, roleId);
  await requireMemberInOrg(client, orgId, memberId);
  const { rows } = await client.query(
    "DELETE FROM role_assignments WHERE role_id = $1 AND member_id = $2 RETURNING id",
    [roleId, memberId],
  );
  return { removed: rows.length > 0 };
}

/** All roles assigned to a member of this org, by name. */
export async function listMemberRoles(client, orgId, memberId) {
  await requireMemberInOrg(client, orgId, memberId);
  const { rows } = await client.query(
    `SELECT r.* FROM owner_roles r
     JOIN role_assignments ra ON ra.role_id = r.id
     WHERE ra.member_id = $1 AND r.org_id = $2 ORDER BY r.name`,
    [memberId, orgId],
  );
  return rows;
}
