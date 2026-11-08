// Direct-call tests for the Wave 0065 trends admin page
// (bi65-trend-pages.mjs): rendering with the internal-demand
// label, the recompute POST, and RBAC enforcement (bi.manage).
//
// NOTE: these tests call the page/action functions directly with
// a database client, not over HTTP. The route does not exist in
// admin.mjs yet — the integrator wires dispatch, nav and routes
// into handleAdmin later. The owner-session and CSRF gates live
// in server.mjs / handleAdmin around those functions (the same
// layer that gates the BI pages), so they are exercised once the
// wiring lands; what is verified here is everything this module
// owns: rendering, the POST action, and the permission checks.
//
//   TEST_DATABASE_URL=postgres://commerce_test:commerce_test@localhost:5432/commerce_test_b65d node --test apps/storefront/src/bi65-trend-pages.test.mjs
//
// Test files run serially; each scenario seeds its own org so
// scenarios cannot leak into each other.
import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { setupTestDb, teardownTestDb, asOrg, hasDb, skipReason } from "../../../packages/commerce-core/src/db-setup.mjs";
import { recordAnalyticsEvent } from "../../../packages/commerce-core/src/analytics.mjs";
import {
  trendsPage,
  trendsRecomputeRoute,
} from "./bi65-trend-pages.mjs";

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

const DAY = "2026-11-07";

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
    const { rows: [owner] } = await c.query(
      "INSERT INTO organization_members (org_id, user_id, role) VALUES ($1, $2, 'owner') RETURNING id",
      [orgId, randomUUID()],
    );
    const { rows: [member] } = await c.query(
      "INSERT INTO organization_members (org_id, user_id, role) VALUES ($1, $2, 'member') RETURNING id",
      [orgId, randomUUID()],
    );
    ids = { orgId, storeId: store.id, ownerId: owner.id, memberId: member.id };
  });
  return ids;
}

async function seedSearches(orgId, term, count, day = DAY) {
  for (let i = 0; i < count; i += 1) {
    await runAsOrg(orgId, async (c) => {
      await recordAnalyticsEvent(c, orgId, {
        type: "search_submitted",
        sourceEventId: `bi65p-${term}-${day}-${i}`,
        occurredAt: `${day}T12:00:00Z`,
        payload: { q: term },
      });
    });
  }
}

test("trends pages: recompute route + page render with the internal-demand label", { skip: !hasDb && skipReason }, async () => {
  const ids = await seedBase("bi65p-trends");
  await seedSearches(ids.orgId, "wool scarf", 6);
  const empty = await runAsOrg(ids.orgId, async (c) => trendsPage(c, ids.orgId, urlWith()));
  assert.equal(empty.status, 200);
  assert.match(empty.html, /Trends/);
  assert.match(empty.html, /internal-demand signal/);
  assert.match(empty.html, /not market truth/);
  const recomputed = await runAsOrg(ids.orgId, async (c) =>
    trendsRecomputeRoute(c, ids.orgId, {
      form: new URLSearchParams({ store_id: ids.storeId, date: DAY }),
      memberId: ids.ownerId, traceId: "bi65-trend-recompute",
    }));
  assert.equal(recomputed.status, 303);
  assert.equal(recomputed.redirect, `/admin/bi/trends?store=${ids.storeId}&date=${DAY}`);
  const page = await runAsOrg(ids.orgId, async (c) =>
    trendsPage(c, ids.orgId, urlWith({ store: ids.storeId, date: DAY })));
  assert.equal(page.status, 200);
  assert.match(page.html, /wool scarf/);
  assert.match(page.html, /search_term/);
  assert.match(page.html, /org-wide/, "search signals are labelled org-wide");
  assert.match(page.html, /up/);
  const filtered = await runAsOrg(ids.orgId, async (c) =>
    trendsPage(c, ids.orgId, urlWith({ store: ids.storeId, kind: "category", date: DAY })));
  assert.equal(filtered.status, 200);
  assert.doesNotMatch(filtered.html, /wool scarf/, "kind filter hides search-term rows");
});

test("trends pages: recompute route denies a member without bi.manage", { skip: !hasDb && skipReason }, async () => {
  const ids = await seedBase("bi65p-trends-deny");
  const denied = await runAsOrg(ids.orgId, async (c) =>
    trendsRecomputeRoute(c, ids.orgId, {
      form: new URLSearchParams({ store_id: ids.storeId, date: DAY }),
      memberId: ids.memberId, traceId: "bi65-trend-denied",
    }));
  assert.equal(denied.status, 403);
  const badDate = await runAsOrg(ids.orgId, async (c) =>
    trendsRecomputeRoute(c, ids.orgId, {
      form: new URLSearchParams({ store_id: ids.storeId, date: "not-a-date" }),
      memberId: ids.ownerId, traceId: "bi65-trend-baddate",
    }));
  assert.equal(badDate.status, 200, "an invalid date re-renders the page with the error");
  assert.match(badDate.html, /YYYY-MM-DD/);
});
