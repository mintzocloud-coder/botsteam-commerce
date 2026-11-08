// @botsteam-commerce/commerce-core — RBAC engine tests (Wave 0060).
// Real-Postgres tests. SKIP loudly when no database is configured.
//   TEST_DATABASE_URL=postgresql://commerce_test:commerce_test@localhost:5432/commerce_test_c node --test packages/commerce-core/src/rbac.test.mjs
// Test files run serially because every file resets the same disposable database.
// DO NOT run concurrently with other DB-backed suites: setupTestDb drops every table.
import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { setupTestDb, teardownTestDb, asOrg, hasDb, skipReason } from "./db-setup.mjs";
import {
  RBAC_PERMISSIONS, hasPermission, requirePermission,
  createRole, listRoles, grantPermission, revokePermission,
  assignRole, unassignRole, listMemberRoles,
} from "./rbac.mjs";

let ctx;
test.before(async () => {
  if (!hasDb) return;
  ctx = await setupTestDb();
});
test.after(async () => {
  if (ctx) await teardownTestDb(ctx);
});

async function seedOrg(orgId, slug) {
  return asOrg(ctx.app, orgId, async (c) => {
    await c.query("INSERT INTO organizations (id, slug, name) VALUES ($1, $2, $3)", [orgId, slug, `${slug} Org`]);
    const { rows: [owner] } = await c.query(
      "INSERT INTO organization_members (org_id, user_id, role) VALUES ($1, $2, 'owner') RETURNING id",
      [orgId, randomUUID()],
    );
    const { rows: [member] } = await c.query(
      "INSERT INTO organization_members (org_id, user_id, role) VALUES ($1, $2, 'member') RETURNING id",
      [orgId, randomUUID()],
    );
    const { rows: [viewer] } = await c.query(
      "INSERT INTO organization_members (org_id, user_id, role) VALUES ($1, $2, 'viewer') RETURNING id",
      [orgId, randomUUID()],
    );
    return { owner, member, viewer };
  });
}

test("rbac: owner members always have every permission", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const { owner } = await seedOrg(orgId, "owner-always");
  await asOrg(ctx.app, orgId, async (c) => {
    for (const permission of RBAC_PERMISSIONS) {
      assert.equal(await hasPermission(c, orgId, owner.id, permission), true, `owner has ${permission}`);
      assert.equal(await requirePermission(c, orgId, owner.id, permission), true, `owner passes requirePermission ${permission}`);
    }
  });
});

test("rbac: a member without a role is denied, grant allows, revoke denies again, unassign denies", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const { member } = await seedOrg(orgId, "grant-cycle");
  const role = await asOrg(ctx.app, orgId, (c) => createRole(c, orgId, { name: "Ads operator", description: "runs ads" }));
  await asOrg(ctx.app, orgId, async (c) => {
    assert.equal(await hasPermission(c, orgId, member.id, "ads.manage"), false, "no role, no permission");
    await assert.rejects(
      requirePermission(c, orgId, member.id, "ads.manage"),
      (err) => err.code === "permission_denied",
    );
    // Granting before assignment changes nothing for the member.
    await grantPermission(c, orgId, role.id, "ads.manage");
    assert.equal(await hasPermission(c, orgId, member.id, "ads.manage"), false, "unassigned role grants nothing");
    await assignRole(c, orgId, member.id, role.id);
    assert.equal(await hasPermission(c, orgId, member.id, "ads.manage"), true, "assigned role grants");
    assert.equal(await hasPermission(c, orgId, member.id, "refunds.manage"), false, "other permissions stay denied");
    assert.equal(await requirePermission(c, orgId, member.id, "ads.manage"), true);
    await revokePermission(c, orgId, role.id, "ads.manage");
    assert.equal(await hasPermission(c, orgId, member.id, "ads.manage"), false, "revoke denies again");
    // Grant again, then unassign: denied again.
    await grantPermission(c, orgId, role.id, "ads.manage");
    assert.equal(await hasPermission(c, orgId, member.id, "ads.manage"), true);
    const removed = await unassignRole(c, orgId, member.id, role.id);
    assert.deepEqual(removed, { removed: true });
    assert.equal(await hasPermission(c, orgId, member.id, "ads.manage"), false, "unassign denies again");
    const removedAgain = await unassignRole(c, orgId, member.id, role.id);
    assert.deepEqual(removedAgain, { removed: false }, "second unassign removes nothing");
  });
});

test("rbac: roles list, member roles list, duplicate names fail, unknown permissions fail Zod", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const { member, viewer } = await seedOrg(orgId, "roles-list");
  const role = await asOrg(ctx.app, orgId, (c) => createRole(c, orgId, { name: "Support", description: null }));
  await asOrg(ctx.app, orgId, async (c) => {
    await assert.rejects(
      createRole(c, orgId, { name: "Support" }),
      (err) => err.code === "role_already_exists",
    );
    await assert.rejects(
      grantPermission(c, orgId, role.id, "billing.refund_everything"),
      (err) => err.issues?.[0]?.path?.[0] === 0 || Array.isArray(err.issues),
    );
    await assert.rejects(
      hasPermission(c, orgId, member.id, "billing.refund_everything"),
      (err) => Array.isArray(err.issues),
    );
    await grantPermission(c, orgId, role.id, "refunds.manage");
    await assignRole(c, orgId, member.id, role.id);
    const roles = await listRoles(c, orgId);
    assert.deepEqual(roles.map((r) => r.name), ["Support"]);
    const memberRoles = await listMemberRoles(c, orgId, member.id);
    assert.deepEqual(memberRoles.map((r) => r.name), ["Support"]);
    assert.deepEqual(await listMemberRoles(c, orgId, viewer.id), [], "viewer has no roles");
    assert.equal(await hasPermission(c, orgId, member.id, "refunds.manage"), true);
    assert.equal(await hasPermission(c, orgId, viewer.id, "refunds.manage"), false, "viewer gets no implicit permissions");
  });
});

test("rbac: a member of another org never passes, and roles do not leak across orgs", { skip: !hasDb && skipReason }, async () => {
  const orgA = randomUUID();
  const orgB = randomUUID();
  const { member: memberA } = await seedOrg(orgA, "rbac-a");
  const { member: memberB } = await seedOrg(orgB, "rbac-b");
  const roleA = await asOrg(ctx.app, orgA, (c) => createRole(c, orgA, { name: "Ads operator" }));
  await asOrg(ctx.app, orgA, async (c) => {
    await grantPermission(c, orgA, roleA.id, "ads.manage");
    await assignRole(c, orgA, memberA.id, roleA.id);
    assert.equal(await hasPermission(c, orgA, memberA.id, "ads.manage"), true);
  });
  // Same member id, wrong org: denied. Same role id, wrong org: not found.
  await asOrg(ctx.app, orgB, async (c) => {
    assert.equal(await hasPermission(c, orgB, memberA.id, "ads.manage"), false, "member A is not a member of org B");
    assert.equal(await hasPermission(c, orgB, memberB.id, "ads.manage"), false, "member B has no grant in org B");
    await assert.rejects(
      grantPermission(c, orgB, roleA.id, "ads.manage"),
      (err) => err.code === "role_not_found",
    );
    await assert.rejects(
      assignRole(c, orgB, memberB.id, roleA.id),
      (err) => err.code === "role_not_found",
    );
    assert.deepEqual(await listRoles(c, orgB), [], "org B sees none of org A's roles");
  });
});
