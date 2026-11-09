// Real-Postgres tests for the Wave 0066 accessibility-findings
// engine (reliability-a11y.mjs) + the 0066 state-total drift check.
//
//   TEST_DATABASE_URL=postgres://commerce_test:commerce_test@localhost:5432/commerce_test_66e node --test packages/commerce-core/src/reliability-a11y.test.mjs
//
// Test files run serially because every file resets the same
// disposable database. DO NOT run concurrently with other
// DB-backed suites: setupTestDb drops every table.
import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { setupTestDb, teardownTestDb, asOrg, hasDb, skipReason } from "./db-setup.mjs";
import {
  recordA11yFinding,
  listA11yFindings,
  getA11yFinding,
  decideA11yFinding,
  countA11yFindingsByStatus,
} from "./reliability-a11y.mjs";

let ctx;
let orgId;
let otherOrgId;

test.before(async () => {
  if (!hasDb) return;
  ctx = await setupTestDb();
  orgId = randomUUID();
  otherOrgId = randomUUID();
  await asOrg(ctx.app, orgId, async (c) => {
    await c.query("INSERT INTO organizations (id, slug, name) VALUES ($1, $2, $3)", [orgId, "a11y-org", "A11y Org"]);
  });
  await asOrg(ctx.app, otherOrgId, async (c) => {
    await c.query("INSERT INTO organizations (id, slug, name) VALUES ($1, $2, $3)", [otherOrgId, "a11y-other-org", "A11y Other Org"]);
  });
});

test.after(async () => {
  if (ctx) await teardownTestDb(ctx);
});

const asOrgClient = (fn, org = orgId) => asOrg(ctx.app, org, fn);

function findingInput(overrides = {}) {
  return {
    page: "/",
    rule: "wcag2aa:color-contrast",
    severity: "serious",
    detail: { axe_rule: "color-contrast", nodes: 2, evidence: "home hero button #767676 on #ffffff" },
    ...overrides,
  };
}

test("a11y: record creates an open finding and list/get return it, org-isolated", { skip: !hasDb && skipReason }, async () => {
  const created = await asOrgClient((c) => recordA11yFinding(c, orgId, findingInput()));
  assert.equal(created.status, "open");
  assert.equal(created.page, "/");
  assert.equal(created.rule, "wcag2aa:color-contrast");
  assert.equal(created.severity, "serious");
  assert.equal(created.detail.axe_rule, "color-contrast");
  assert.equal(created.storeId, null, "store is optional — an org-wide audit finding has no store");

  const found = await asOrgClient((c) => getA11yFinding(c, orgId, created.id));
  assert.equal(found.id, created.id);
  const listed = await asOrgClient((c) => listA11yFindings(c, orgId));
  assert.equal(listed.length, 1);
  assert.equal(listed[0].id, created.id);

  // RLS + the org_id predicate: the other org sees nothing.
  const foreign = await asOrgClient((c) => listA11yFindings(c, otherOrgId), otherOrgId);
  assert.equal(foreign.length, 0);
  const foreignGet = await asOrgClient((c) => getA11yFinding(c, otherOrgId, created.id), otherOrgId);
  assert.equal(foreignGet, null);
});

test("a11y: list filters by status, severity, rule and page", { skip: !hasDb && skipReason }, async () => {
  // Unique rule/page values per test: findings from earlier tests
  // share this DB (one setupTestDb per file), so the filters must
  // not match them.
  const tag = `filter-${randomUUID().slice(0, 8)}`;
  await asOrgClient((c) => recordA11yFinding(c, orgId, findingInput({ page: `/${tag}/home`, rule: `${tag}:contrast`, severity: "serious" })));
  await asOrgClient((c) => recordA11yFinding(c, orgId, findingInput({ page: `/${tag}/cart`, rule: `${tag}:button-name`, severity: "critical" })));
  await asOrgClient((c) => recordA11yFinding(c, orgId, findingInput({ page: `/${tag}/cart`, rule: `${tag}:contrast`, severity: "minor" })));
  assert.equal((await asOrgClient((c) => listA11yFindings(c, orgId, { severity: "critical", rule: `${tag}:button-name` }))).length, 1);
  assert.equal((await asOrgClient((c) => listA11yFindings(c, orgId, { rule: `${tag}:contrast` }))).length, 2);
  assert.equal((await asOrgClient((c) => listA11yFindings(c, orgId, { page: `/${tag}/cart` }))).length, 2);
  assert.equal((await asOrgClient((c) => listA11yFindings(c, orgId, { status: "fixed", rule: `${tag}:contrast` }))).length, 0);
});

test("a11y: decide walks open -> acknowledged -> fixed, open -> fixed, open -> wont_fix", { skip: !hasDb && skipReason }, async () => {
  const by = randomUUID();
  const before = await asOrgClient((client) => countA11yFindingsByStatus(client, orgId));
  const [a, b, c] = await Promise.all([
    asOrgClient((c) => recordA11yFinding(c, orgId, findingInput({ page: "/a" }))),
    asOrgClient((c) => recordA11yFinding(c, orgId, findingInput({ page: "/b" }))),
    asOrgClient((c) => recordA11yFinding(c, orgId, findingInput({ page: "/c" }))),
  ]);
  const acked = await asOrgClient((client) => decideA11yFinding(client, orgId, a.id, { to: "acknowledge", by }));
  assert.equal(acked.status, "acknowledged");
  assert.equal(acked.detail.decided_by, by);
  const fixed = await asOrgClient((client) => decideA11yFinding(client, orgId, a.id, { to: "fix", by }));
  assert.equal(fixed.status, "fixed");
  const directFixed = await asOrgClient((client) => decideA11yFinding(client, orgId, b.id, { to: "fix", by }));
  assert.equal(directFixed.status, "fixed");
  const wont = await asOrgClient((client) => decideA11yFinding(client, orgId, c.id, { to: "wont_fix", by }));
  assert.equal(wont.status, "wont_fix");
  const counts = await asOrgClient((client) => countA11yFindingsByStatus(client, orgId));
  assert.equal(counts.fixed - before.fixed, 2);
  assert.equal(counts.wont_fix - before.wont_fix, 1);
  assert.equal(counts.open - before.open, 0, "3 created (+3 open) then 3 decided (-3 open) nets 0");
});

test("a11y: invalid transitions, unknown decisions and unknown ids are rejected with codes", { skip: !hasDb && skipReason }, async () => {
  const before = await asOrgClient((c) => countA11yFindingsByStatus(c, orgId));
  const row = await asOrgClient((c) => recordA11yFinding(c, orgId, findingInput({ page: "/d" })));
  await asOrgClient((c) => decideA11yFinding(c, orgId, row.id, { to: "fix" }));
  // fixed -> acknowledged is not an edge.
  await assert.rejects(
    asOrgClient((c) => decideA11yFinding(c, orgId, row.id, { to: "acknowledge" })),
    (err) => err.code === "invalid_transition",
  );
  const row2 = await asOrgClient((c) => recordA11yFinding(c, orgId, findingInput({ page: "/e" })));
  await asOrgClient((c) => decideA11yFinding(c, orgId, row2.id, { to: "acknowledge" }));
  const afterDecides = await asOrgClient((c) => countA11yFindingsByStatus(c, orgId));
  // acknowledged -> wont_fix is not an edge.
  await assert.rejects(
    asOrgClient((c) => decideA11yFinding(c, orgId, row2.id, { to: "wont_fix" })),
    (err) => err.code === "invalid_transition",
  );
  await assert.rejects(
    asOrgClient((c) => decideA11yFinding(c, orgId, row2.id, { to: "reopen" })),
    (err) => err.code === "invalid_a11y_decision",
  );
  await assert.rejects(
    asOrgClient((c) => decideA11yFinding(c, orgId, randomUUID(), { to: "fix" })),
    (err) => err.code === "a11y_finding_not_found",
  );
  // The rejected moves changed nothing.
  const after = await asOrgClient((c) => countA11yFindingsByStatus(c, orgId));
  assert.deepEqual(after, afterDecides);
});

test("a11y: validation rejects a bad severity and a missing rule (Zod, path asserted)", { skip: !hasDb && skipReason }, async () => {
  await assert.rejects(
    asOrgClient((c) => recordA11yFinding(c, orgId, findingInput({ severity: "fatal" }))),
    (err) => err.issues?.[0]?.path?.[0] === "severity",
  );
  await assert.rejects(
    asOrgClient((c) => recordA11yFinding(c, orgId, findingInput({ rule: "" }))),
    (err) => err.issues?.[0]?.path?.[0] === "rule",
  );
});

test("a11y drift: migration 0067 state total is 841 with the 63-row 0067 breakdown", { skip: !hasDb && skipReason }, async () => {
  const { rows } = await ctx.app.query(
    "SELECT entity, COUNT(*)::int AS n FROM state_transitions WHERE entity LIKE 'reliability_%' GROUP BY entity ORDER BY entity",
  );
  const byEntity = Object.fromEntries(rows.map((r) => [r.entity, r.n]));
  assert.deepEqual(byEntity, {
    reliability_cdn_invalidations: 4,
    reliability_dlq_messages: 4,
    reliability_dsar_requests: 5,
    reliability_a11y_findings: 5,
    reliability_consent_records: 7,
    reliability_drills: 4,
    reliability_mfa_enrollments: 5,
    reliability_rate_limit_blocks: 3,
    reliability_retention_runs: 3,
    reliability_slo_breaches: 4,
  });
  const total = await ctx.app.query("SELECT COUNT(*)::int AS n FROM state_transitions");
  assert.equal(
    total.rows[0].n,
    841,
    "628 (through 0065) + 44 (0066: 4 slo_breaches + 4 drills + 4 cdn_invalidations + 5 mfa + 3 rate_blocks + 5 dsar + 7 consent + 3 retention_runs + 5 a11y + 4 dlq) + 63 (0067: 4 b2b2c_channels + 5 b2b2c_orders + 6 preorder_reservations + 4 digital_deliveries + 4 curated_boxes + 5 live_events + 6 distributor_accounts + 3 b2b_proforma_invoices + 6 b2b_contracts + 6 b2b_collections + 8 b2b_edi_documents + 6 substitute_proposals) + 17 (0068 voice: 13 voice_sessions + 4 voice_suggestions) + 3 (0069 llm brain: 3 brain_cycles) + 3 (0071 owner_conversations) + 13 (0072 whatsapp) + 35 (0073 supplier fallbacks) + 19 (0074: 1 fulfillments + 5 shipment_carriers + 13 shipment_ndr_cases)  + 16 (0075: 5 telegram_bots + 3 telegram_chats + 5 telegram_monitored_channels + 3 telegram_listings) = 841",
  );
});

// Wave 0067 (Builder D) — A11Y-2 regression: the admin blog
// editor's body field at /admin/posts/new had the same
// unassociated-label pattern as A11Y-1
// (`<label>Body</label><br><textarea name="body">`, no for/id).
// Source pin (no DB needed): the new-post form must associate
// the label with the textarea via for/id, and no bare
// `<label>Body</label>` may remain anywhere in admin.mjs. The
// live axe check runs in the audit script (tests/e2e/a11y-audit.mjs),
// which now also visits /admin/posts/new as an owner.
test("a11y-2: the admin blog editor body field has an associated label (for/id)", async () => {
  const { readFileSync } = await import("node:fs");
  const admin = readFileSync(new URL("../../../apps/storefront/src/admin.mjs", import.meta.url), "utf-8");
  assert.match(admin, /<label for="post-body">Body<\/label>/, "the Body label names its control");
  assert.match(admin, /<textarea id="post-body" name="body"/, "the body textarea carries the matching id");
  assert.doesNotMatch(admin, /<label>Body<\/label>/, "no unassociated Body label remains");
});
