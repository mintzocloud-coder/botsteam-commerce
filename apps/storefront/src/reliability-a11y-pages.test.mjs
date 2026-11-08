// Real-Postgres tests for the Wave 0066 accessibility-findings
// admin pages (reliability-a11y-pages.mjs).
//
//   TEST_DATABASE_URL=postgres://commerce_test:commerce_test@localhost:5432/commerce_test_66e node --test apps/storefront/src/reliability-a11y-pages.test.mjs
//
// Test files run serially because every file resets the same
// disposable database. DO NOT run concurrently with other
// DB-backed suites: setupTestDb drops every table.
//
// NOTE on scope: the admin dispatch (handleAdmin in admin.mjs)
// is wired by the integrator — this file does not edit it. So
// these tests drive the exported page + route functions directly
// with a real org-scoped client, exactly as handleAdmin would
// after its session + CSRF checks. The no-session case is covered
// at the route layer (memberId null -> 403, write never runs);
// the CSRF gate itself lives in handleAdmin and is already
// covered by the BI pages tests for the routes wired through it.
import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { setupTestDb, teardownTestDb, asOrg, hasDb, skipReason } from "../../../packages/commerce-core/src/db-setup.mjs";
import { sha256Hex } from "../../api/src/auth.mjs";
import { a11yPage, a11yDecideRoute } from "./reliability-a11y-pages.mjs";
import {
  recordA11yFinding,
  listA11yFindings,
} from "../../../packages/commerce-core/src/reliability-a11y.mjs";

let ctx;
let orgId;
let storeId;
let ownerId;
let memberId;
let findingId;

const url = (path) => new URL(`http://a11y-pages.example.test${path}`);

test.before(async () => {
  if (!hasDb) return;
  ctx = await setupTestDb();
  orgId = randomUUID();
  await asOrg(ctx.app, orgId, async (c) => {
    await c.query("INSERT INTO organizations (id, slug, name) VALUES ($1, $2, $3)", [orgId, "a11y-pages-org", "A11y Pages Org"]);
    const { rows: [brand] } = await c.query("INSERT INTO brands (org_id, slug, name) VALUES ($1, 'a11y-pages-brand', 'A11y Pages Brand') RETURNING id", [orgId]);
    const { rows: [store] } = await c.query(
      "INSERT INTO stores (org_id, brand_id, slug, name, default_currency, default_country, status) VALUES ($1, $2, $3, $4, 'USD', 'US', 'active') RETURNING id",
      [orgId, brand.id, "a11y-pages-store", "A11y Pages Store"],
    );
    storeId = store.id;
    const { rows: [finding] } = await c.query(
      `INSERT INTO reliability_a11y_findings (org_id, store_id, page, rule, severity, detail)
       VALUES ($1, $2, '/', 'wcag2aa:color-contrast', 'serious', $3::jsonb) RETURNING id`,
      [orgId, store.id, JSON.stringify({ axe_rule: "color-contrast", nodes: 2 })],
    );
    findingId = finding.id;
    const { rows: [owner] } = await c.query(
      "INSERT INTO organization_members (org_id, user_id, role) VALUES ($1, $2, 'owner') RETURNING id",
      [orgId, randomUUID()],
    );
    ownerId = owner.id;
    await c.query(
      "INSERT INTO owner_sessions (org_id, member_id, session_token_hash, expires_at) VALUES ($1, $2, $3, now() + interval '1 day')",
      [orgId, owner.id, sha256Hex(randomUUID())],
    );
    const { rows: [member] } = await c.query(
      "INSERT INTO organization_members (org_id, user_id, role) VALUES ($1, $2, 'member') RETURNING id",
      [orgId, randomUUID()],
    );
    memberId = member.id;
    await c.query(
      "INSERT INTO owner_sessions (org_id, member_id, session_token_hash, expires_at) VALUES ($1, $2, $3, now() + interval '1 day')",
      [orgId, member.id, sha256Hex(randomUUID())],
    );
  });
});

test.after(async () => {
  if (ctx) await teardownTestDb(ctx);
});

const asOrgClient = (fn) => asOrg(ctx.app, orgId, fn);

test("a11y page renders the seeded finding, counts and decision controls for the owner", { skip: !hasDb && skipReason }, async () => {
  const page = await asOrgClient((c) => a11yPage(c, orgId, url("/admin/reliability/a11y"), { memberId: ownerId }));
  assert.equal(page.status, 200);
  assert.match(page.html, /Accessibility Findings/);
  assert.match(page.html, /wcag2aa:color-contrast/);
  assert.match(page.html, /Open: <strong>1<\/strong>/);
  assert.match(page.html, /Acknowledge/);
  assert.match(page.html, /Mark fixed/);
  assert.match(page.html, /Won&apos;t fix/);
  // The BI GET pattern: no memberId renders too (owner session gate already ran).
  const anon = await asOrgClient((c) => a11yPage(c, orgId, url("/admin/reliability/a11y")));
  assert.equal(anon.status, 200);
  // A plain member without reliability.a11y.manage is denied on the view.
  const denied = await asOrgClient((c) => a11yPage(c, orgId, url("/admin/reliability/a11y"), { memberId }));
  assert.equal(denied.status, 403);
});

test("a11y page filters by status", { skip: !hasDb && skipReason }, async () => {
  await asOrgClient((c) => recordA11yFinding(c, orgId, { storeId, page: "/cart", rule: "wcag2a:button-name", severity: "critical" }));
  const open = await asOrgClient((c) => a11yPage(c, orgId, url("/admin/reliability/a11y?status=open"), { memberId: ownerId }));
  assert.match(open.html, /wcag2a:button-name/);
  const fixed = await asOrgClient((c) => a11yPage(c, orgId, url("/admin/reliability/a11y?status=fixed"), { memberId: ownerId }));
  assert.doesNotMatch(fixed.html, /wcag2a:button-name/);
  assert.match(fixed.html, /Nothing here yet/);
});

test("a11y decide route acknowledges then fixes; members and null memberId are denied", { skip: !hasDb && skipReason }, async () => {
  const deniedMember = await asOrgClient((c) => a11yDecideRoute(c, orgId, { findingId, action: "acknowledge", memberId, traceId: null }));
  assert.equal(deniedMember.status, 403);
  const deniedNull = await asOrgClient((c) => a11yDecideRoute(c, orgId, { findingId, action: "acknowledge", memberId: null, traceId: null }));
  assert.equal(deniedNull.status, 403);
  const stillOpen = await asOrgClient((c) => listA11yFindings(c, orgId, { status: "open" }));
  assert.equal(stillOpen.length, 2, "denied attempts changed nothing");
  const acked = await asOrgClient((c) => a11yDecideRoute(c, orgId, { findingId, action: "acknowledge", memberId: ownerId, traceId: null }));
  assert.equal(acked.status, 303);
  assert.equal(acked.redirect, "/admin/reliability/a11y");
  const acknowledged = await asOrgClient((c) => listA11yFindings(c, orgId, { status: "acknowledged" }));
  assert.equal(acknowledged.length, 1);
  const fixed = await asOrgClient((c) => a11yDecideRoute(c, orgId, { findingId, action: "fix", memberId: ownerId, traceId: null }));
  assert.equal(fixed.status, 303);
  const done = await asOrgClient((c) => listA11yFindings(c, orgId, { status: "fixed" }));
  assert.equal(done.length, 1);
  // The decisions wrote audit rows.
  const trail = await asOrgClient((c) => c.query(
    "SELECT action FROM audit_events WHERE org_id = $1 AND entity_id = $2 ORDER BY created_at",
    [orgId, findingId],
  ));
  assert.deepEqual(trail.rows.map((r) => r.action), ["a11y_finding_acknowledged", "a11y_finding_fixed"]);
});

test("a11y decide route rejects an unknown action and an unknown finding without redirecting", { skip: !hasDb && skipReason }, async () => {
  const bad = await asOrgClient((c) => a11yDecideRoute(c, orgId, { findingId, action: "reopen", memberId: ownerId, traceId: null }));
  assert.equal(bad.status, 200, "bad input re-renders the page with the error, it does not redirect");
  assert.match(bad.html, /Unknown a11y action/);
  const missing = await asOrgClient((c) => a11yDecideRoute(c, orgId, { findingId: randomUUID(), action: "fix", memberId: ownerId, traceId: null }));
  assert.equal(missing.status, 200);
  assert.match(missing.html, /no such a11y finding/);
});
