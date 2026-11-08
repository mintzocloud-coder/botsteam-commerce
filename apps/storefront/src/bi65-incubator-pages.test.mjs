// Direct-call tests for the Wave 0065 incubator admin pages
// (bi65-incubator-pages.mjs): board rendering, every POST action
// (create / validate / launch / graduate / kill), the owner
// approval behind graduate/kill, and RBAC enforcement (bi.manage).
//
// NOTE: these tests call the page/action functions directly with
// a database client, not over HTTP. The routes do not exist in
// admin.mjs yet — the integrator wires dispatch, nav and routes
// into handleAdmin later. The owner-session and CSRF gates live
// in server.mjs / handleAdmin around those functions (the same
// layer that gates the BI pages), so they are exercised once the
// wiring lands; what is verified here is everything this module
// owns: rendering, the POST actions, and the permission checks.
//
//   TEST_DATABASE_URL=postgres://commerce_test:commerce_test@localhost:5432/commerce_test_b65d node --test apps/storefront/src/bi65-incubator-pages.test.mjs
//
// Test files run serially; each scenario seeds its own org so
// scenarios cannot leak into each other.
import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { setupTestDb, teardownTestDb, asOrg, hasDb, skipReason } from "../../../packages/commerce-core/src/db-setup.mjs";
import { requirePermission } from "../../../packages/commerce-core/src/rbac.mjs";
import { listIdeas, getIdea } from "../../../packages/commerce-core/src/bi-incubator.mjs";
import { walkCapability } from "../../../packages/commerce-core/src/supplier-capabilities.mjs";
import {
  incubatorBoardPage,
  incubatorCreateRoute,
  incubatorValidateRoute,
  incubatorLaunchRoute,
  incubatorGraduateRoute,
  incubatorKillRoute,
} from "./bi65-incubator-pages.mjs";

let ctx;

test.before(async () => {
  if (!hasDb) return;
  ctx = await setupTestDb();
});
test.after(async () => {
  if (ctx) await teardownTestDb(ctx);
});

function runAsOrg(orgId, fn) {
  return asOrg(ctx.app, orgId, fn);
}

function urlWith(params = {}) {
  return { searchParams: new URLSearchParams(params) };
}

const NICHE_FORM = {
  competitor_count: "5",
  demand_index: "80",
  avg_margin_bps: "2000",
  saturation_index: "30",
  cap: "3",
};

async function seedBase(slug) {
  const orgId = randomUUID();
  let ids;
  await runAsOrg(orgId, async (c) => {
    await c.query("INSERT INTO organizations (id, slug, name) VALUES ($1, $2, $3)", [orgId, slug, `${slug} Org`]);
    const { rows: [brand] } = await c.query(
      "INSERT INTO brands (org_id, slug, name) VALUES ($1, $2, $3) RETURNING id",
      [orgId, `${slug}-brand`, `${slug} Brand`],
    );
    const { rows: [store] } = await c.query(
      "INSERT INTO stores (org_id, brand_id, slug, name, default_currency, default_country) VALUES ($1, $2, $3, $4, 'USD', 'US') RETURNING id",
      [orgId, brand.id, `${slug}-store`, `${slug} Store`],
    );
    const { rows: [supplier] } = await c.query(
      "INSERT INTO suppliers (org_id, name, adapter) VALUES ($1, $2, 'test') RETURNING id",
      [orgId, `${slug} Supplier`],
    );
    const { rows: [owner] } = await c.query(
      "INSERT INTO organization_members (org_id, user_id, role) VALUES ($1, $2, 'owner') RETURNING id",
      [orgId, randomUUID()],
    );
    const { rows: [member] } = await c.query(
      "INSERT INTO organization_members (org_id, user_id, role) VALUES ($1, $2, 'member') RETURNING id",
      [orgId, randomUUID()],
    );
    ids = { orgId, storeId: store.id, supplierId: supplier.id, ownerId: owner.id, memberId: member.id };
  });
  return ids;
}

async function verifyCreateOrder(ids) {
  await runAsOrg(ids.orgId, async (c) => {
    await walkCapability(c, ids.orgId, { supplierId: ids.supplierId, capability: "create_order", to: "unverified" });
    await walkCapability(c, ids.orgId, {
      supplierId: ids.supplierId, capability: "create_order", to: "verified_sandbox",
      scope: { countries: [], currencies: [] }, actorRef: "test",
    });
  });
}

async function createIdeaViaRoute(ids, name, niche = "wool scarves") {
  const created = await runAsOrg(ids.orgId, async (c) =>
    incubatorCreateRoute(c, ids.orgId, {
      form: new URLSearchParams({ name, niche, cap: "3" }),
      memberId: ids.ownerId, traceId: "bi65-inc-create",
    }));
  assert.equal(created.status, 303, "create redirects to the board");
  const ideas = await runAsOrg(ids.orgId, async (c) => listIdeas(c, ids.orgId, {}));
  return ideas.find((i) => i.name === name);
}

test("incubator pages: board renders, create route works, member is denied", { skip: !hasDb && skipReason }, async () => {
  const ids = await seedBase("bi65p-board");
  const board = await runAsOrg(ids.orgId, async (c) => incubatorBoardPage(c, ids.orgId, urlWith()));
  assert.equal(board.status, 200);
  assert.match(board.html, /Incubator/);
  assert.match(board.html, /New idea/);
  assert.match(board.html, /Parallel incubations are capped/);
  assert.match(board.html, /\/admin\/bi\/trends/);
  const idea = await createIdeaViaRoute(ids, "Board idea");
  assert.ok(idea, "the created idea is listed");
  assert.equal(idea.status, "idea");
  const denied = await runAsOrg(ids.orgId, async (c) =>
    incubatorCreateRoute(c, ids.orgId, {
      form: new URLSearchParams({ name: "Denied", niche: "x", cap: "3" }),
      memberId: ids.memberId, traceId: "bi65-inc-denied",
    }));
  assert.equal(denied.status, 403, "a non-owner member without bi.manage gets 403 and nothing is written");
  await assert.rejects(
    runAsOrg(ids.orgId, async (c) => requirePermission(c, ids.orgId, ids.memberId, "bi.manage")),
    (err) => err.code === "permission_denied",
  );
  const detail = await runAsOrg(ids.orgId, async (c) =>
    incubatorBoardPage(c, ids.orgId, urlWith({ idea: idea.id })));
  assert.equal(detail.status, 200);
  assert.match(detail.html, /Board idea/);
  assert.match(detail.html, /Gate history/);
  assert.match(detail.html, /Validate/);
});

test("incubator pages: validate rejects without a verified supplier, approves with one", { skip: !hasDb && skipReason }, async () => {
  const ids = await seedBase("bi65p-validate");
  const idea = await createIdeaViaRoute(ids, "Validate me");
  const rejected = await runAsOrg(ids.orgId, async (c) =>
    incubatorValidateRoute(c, ids.orgId, {
      ideaId: idea.id,
      form: new URLSearchParams(NICHE_FORM),
      memberId: ids.ownerId, traceId: "bi65-inc-val-1",
    }));
  assert.equal(rejected.status, 200, "a rejected validation re-renders the board with the reason");
  assert.match(rejected.html, /Validation rejected/);
  assert.match(rejected.html, /verified create_order/);
  const stillIdea = await runAsOrg(ids.orgId, async (c) => getIdea(c, ids.orgId, idea.id));
  assert.equal(stillIdea.idea.status, "idea");
  await verifyCreateOrder(ids);
  const approved = await runAsOrg(ids.orgId, async (c) =>
    incubatorValidateRoute(c, ids.orgId, {
      ideaId: idea.id,
      form: new URLSearchParams(NICHE_FORM),
      memberId: ids.ownerId, traceId: "bi65-inc-val-2",
    }));
  assert.equal(approved.status, 303);
  const validated = await runAsOrg(ids.orgId, async (c) => getIdea(c, ids.orgId, idea.id));
  assert.equal(validated.idea.status, "validating");
  assert.equal(validated.idea.nicheScore, 78.5);
  assert.equal(validated.gates.length, 2, "rejected + approved gate rows");
});

test("incubator pages: launch binds the flow; graduate needs the owner's yes; kill honours a rejection", { skip: !hasDb && skipReason }, async () => {
  const ids = await seedBase("bi65p-launch");
  await verifyCreateOrder(ids);
  const idea = await createIdeaViaRoute(ids, "Launch me");
  await runAsOrg(ids.orgId, async (c) =>
    incubatorValidateRoute(c, ids.orgId, {
      ideaId: idea.id,
      form: new URLSearchParams(NICHE_FORM),
      memberId: ids.ownerId, traceId: "bi65-inc-val-3",
    }));
  const launched = await runAsOrg(ids.orgId, async (c) =>
    incubatorLaunchRoute(c, ids.orgId, {
      ideaId: idea.id,
      form: new URLSearchParams({ store_id: ids.storeId }),
      memberId: ids.ownerId, traceId: "bi65-inc-launch-1",
    }));
  assert.equal(launched.status, 303);
  const launching = await runAsOrg(ids.orgId, async (c) => getIdea(c, ids.orgId, idea.id));
  assert.equal(launching.idea.status, "launching");
  assert.ok(launching.idea.launchFlowId);
  // A member cannot graduate it.
  const denied = await runAsOrg(ids.orgId, async (c) =>
    incubatorGraduateRoute(c, ids.orgId, {
      ideaId: idea.id,
      form: new URLSearchParams({ decision: "approved" }),
      memberId: ids.memberId, traceId: "bi65-inc-grad-denied",
    }));
  assert.equal(denied.status, 403);
  // The owner rejects the kill first: the idea stays launching.
  const killRejected = await runAsOrg(ids.orgId, async (c) =>
    incubatorKillRoute(c, ids.orgId, {
      ideaId: idea.id,
      form: new URLSearchParams({ decision: "rejected" }),
      memberId: ids.ownerId, traceId: "bi65-inc-kill-rej",
    }));
  assert.equal(killRejected.status, 200);
  assert.match(killRejected.html, /Owner rejected the kill/);
  const stillLaunching = await runAsOrg(ids.orgId, async (c) => getIdea(c, ids.orgId, idea.id));
  assert.equal(stillLaunching.idea.status, "launching");
  // The owner approves the graduation: graduated, with the approval recorded.
  const graduated = await runAsOrg(ids.orgId, async (c) =>
    incubatorGraduateRoute(c, ids.orgId, {
      ideaId: idea.id,
      form: new URLSearchParams({ decision: "approved" }),
      memberId: ids.ownerId, traceId: "bi65-inc-grad-1",
    }));
  assert.equal(graduated.status, 303);
  const done = await runAsOrg(ids.orgId, async (c) => getIdea(c, ids.orgId, idea.id));
  assert.equal(done.idea.status, "graduated");
  assert.equal(done.idea.decision.action, "graduate");
  assert.ok(done.idea.decision.approvalId, "the approval is the evidence record");
  const board = await runAsOrg(ids.orgId, async (c) =>
    incubatorBoardPage(c, ids.orgId, urlWith({ idea: idea.id })));
  assert.match(board.html, /graduated/);
  assert.match(board.html, /graduate/);
});
