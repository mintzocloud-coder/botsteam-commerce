// Real-Postgres tests for the Wave 0066 privacy admin pages
// (reliability-privacy-pages.mjs): DSAR queue + export download,
// consent/CMP, retention.
//
//   TEST_DATABASE_URL=postgres://commerce_test:commerce_test@localhost:5432/commerce_test_66d node --test apps/storefront/src/reliability-privacy-pages.test.mjs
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
import { randomUUID, createHash } from "node:crypto";
import { setupTestDb, teardownTestDb, asOrg, hasDb, skipReason } from "../../../packages/commerce-core/src/db-setup.mjs";
import {
  dsarPage,
  dsarCreateRoute,
  dsarStartRoute,
  dsarFulfillRoute,
  dsarRejectRoute,
  dsarEraseRoute,
  dsarExportRoute,
  consentPage,
  cmpSaveRoute,
  retentionPage,
  retentionPolicyRoute,
  retentionDryRunRoute,
  retentionExecuteRoute,
  retentionCancelRoute,
} from "./reliability-privacy-pages.mjs";
import { getDsarRequest } from "../../../packages/commerce-core/src/reliability-dsar.mjs";
import { dryRunRetention } from "../../../packages/commerce-core/src/reliability-retention.mjs";

let ctx;
let orgId;
let storeId;
let ownerId;
let memberId;
let customerId;
let customerEmail;
let dsarId;

const url = (path) => new URL(`http://reliability-privacy-pages.example.test${path}`);

test.before(async () => {
  if (!hasDb) return;
  ctx = await setupTestDb();
  orgId = randomUUID();
  customerEmail = `privacy-${randomUUID().slice(0, 8)}@example.test`;
  await asOrg(ctx.app, orgId, async (c) => {
    await c.query("INSERT INTO organizations (id, slug, name) VALUES ($1, $2, $3)", [orgId, "reliability-privacy-pages-org", "Reliability Privacy Pages Org"]);
    const { rows: [brand] } = await c.query("INSERT INTO brands (org_id, slug, name) VALUES ($1, 'privacy-brand', 'Privacy Brand') RETURNING id", [orgId]);
    const { rows: [store] } = await c.query(
      "INSERT INTO stores (org_id, brand_id, slug, name, default_currency, default_country, status) VALUES ($1, $2, $3, $4, 'USD', 'US', 'active') RETURNING id",
      [orgId, brand.id, "privacy-store", "Privacy Store"],
    );
    storeId = store.id;
    const { rows: [customer] } = await c.query(
      "INSERT INTO customers (org_id, email, name, phone) VALUES ($1, $2, 'Pia Rivacy', '+1-555-0111') RETURNING id",
      [orgId, customerEmail],
    );
    customerId = customer.id;
    const { rows: [owner] } = await c.query(
      "INSERT INTO organization_members (org_id, user_id, role) VALUES ($1, $2, 'owner') RETURNING id",
      [orgId, randomUUID()],
    );
    ownerId = owner.id;
    const { rows: [member] } = await c.query(
      "INSERT INTO organization_members (org_id, user_id, role) VALUES ($1, $2, 'member') RETURNING id",
      [orgId, randomUUID()],
    );
    memberId = member.id;
  });
});

test.after(async () => {
  if (ctx) await teardownTestDb(ctx);
});

const asOrgClient = (fn) => asOrg(ctx.app, orgId, fn);

test("privacy dsar page renders for the owner and denies a plain member", { skip: !hasDb && skipReason }, async () => {
  const page = await asOrgClient((c) => dsarPage(c, orgId, url("/admin/reliability/dsar"), { memberId: ownerId }));
  assert.equal(page.status, 200);
  assert.match(page.html, /Data-Subject Requests/);
  assert.match(page.html, /never emailed, never stored/);
  assert.match(page.html, new RegExp(customerEmail.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")), "the customer is offered in the create form");
  const denied = await asOrgClient((c) => dsarPage(c, orgId, url("/admin/reliability/dsar"), { memberId }));
  assert.equal(denied.status, 403);
  const anon = await asOrgClient((c) => dsarPage(c, orgId, url("/admin/reliability/dsar")));
  assert.equal(anon.status, 200, "the BI GET pattern: no memberId renders too");
});

test("privacy dsar routes: create -> start -> fulfill -> export download; reject needs a reason; null member denied", { skip: !hasDb && skipReason }, async () => {
  const deniedNull = await asOrgClient((c) => dsarCreateRoute(c, orgId, {
    form: new URLSearchParams({ customer_id: customerId, requester_email: customerEmail, type: "access" }),
    memberId: null, traceId: null,
  }));
  assert.equal(deniedNull.status, 403);
  const deniedMember = await asOrgClient((c) => dsarCreateRoute(c, orgId, {
    form: new URLSearchParams({ customer_id: customerId, requester_email: customerEmail, type: "access" }),
    memberId, traceId: null,
  }));
  assert.equal(deniedMember.status, 403);
  const created = await asOrgClient((c) => dsarCreateRoute(c, orgId, {
    form: new URLSearchParams({ customer_id: customerId, requester_email: customerEmail, type: "access" }),
    memberId: ownerId, traceId: null,
  }));
  assert.equal(created.status, 303);
  assert.equal(created.redirect, "/admin/reliability/dsar");
  const { rows: [{ id }] } = await asOrgClient((c) =>
    c.query("SELECT id FROM reliability_dsar_requests WHERE org_id = $1 ORDER BY created_at DESC LIMIT 1", [orgId]),
  );
  dsarId = id;
  // Export before start is refused with an honest page.
  const early = await asOrgClient((c) => dsarExportRoute(c, orgId, { dsarId, memberId: ownerId }));
  assert.equal(early.status, 200);
  assert.match(early.html, /Start the request before downloading/);
  const started = await asOrgClient((c) => dsarStartRoute(c, orgId, { dsarId, memberId: ownerId, traceId: null }));
  assert.equal(started.status, 303);
  // Export download: the JSON body as an attachment, never emailed.
  const download = await asOrgClient((c) => dsarExportRoute(c, orgId, { dsarId, memberId: ownerId }));
  assert.equal(download.status, 200);
  assert.equal(download.contentType, "application/json");
  assert.equal(download.filename, `dsar-${dsarId}.json`);
  const exported = JSON.parse(download.bytes.toString("utf8"));
  assert.equal(exported.customer.email, customerEmail);
  assert.equal(exported.reviews.length, 0);
  assert.ok(Array.isArray(exported.notes) && exported.notes.length >= 2);
  const fulfilled = await asOrgClient((c) => dsarFulfillRoute(c, orgId, { dsarId, memberId: ownerId, traceId: null }));
  assert.equal(fulfilled.status, 303);
  const after = await asOrgClient((c) => getDsarRequest(c, orgId, dsarId));
  assert.equal(after.status, "fulfilled");
  assert.equal(after.summary.counts.reviews, 0);
  // Reject without a reason re-renders the page with the error.
  const second = await asOrgClient((c) => dsarCreateRoute(c, orgId, {
    form: new URLSearchParams({ customer_id: customerId, requester_email: customerEmail, type: "access" }),
    memberId: ownerId, traceId: null,
  }));
  assert.equal(second.status, 303);
  const { rows: [{ id: secondId }] } = await asOrgClient((c) =>
    c.query("SELECT id FROM reliability_dsar_requests WHERE org_id = $1 ORDER BY created_at DESC LIMIT 1", [orgId]),
  );
  const badReject = await asOrgClient((c) => dsarRejectRoute(c, orgId, {
    form: new URLSearchParams({ reason: "" }),
    dsarId: secondId, memberId: ownerId, traceId: null,
  }));
  assert.equal(badReject.status, 200);
  assert.match(badReject.html, /rejection reason is required/);
  const rejected = await asOrgClient((c) => dsarRejectRoute(c, orgId, {
    form: new URLSearchParams({ reason: "not a real customer" }),
    dsarId: secondId, memberId: ownerId, traceId: null,
  }));
  assert.equal(rejected.status, 303);
  assert.equal((await asOrgClient((c) => getDsarRequest(c, orgId, secondId))).status, "rejected");
});

test("privacy dsar erase route anonymizes through the page", { skip: !hasDb && skipReason }, async () => {
  await asOrgClient((c) => dsarCreateRoute(c, orgId, {
    form: new URLSearchParams({ customer_id: customerId, requester_email: customerEmail, type: "erasure" }),
    memberId: ownerId, traceId: null,
  }));
  const { rows: [{ id }] } = await asOrgClient((c) =>
    c.query("SELECT id FROM reliability_dsar_requests WHERE org_id = $1 AND type = 'erasure' ORDER BY created_at DESC LIMIT 1", [orgId]),
  );
  await asOrgClient((c) => dsarStartRoute(c, orgId, { dsarId: id, memberId: ownerId, traceId: null }));
  const erased = await asOrgClient((c) => dsarEraseRoute(c, orgId, { dsarId: id, memberId: ownerId, traceId: null }));
  assert.equal(erased.status, 303);
  const customer = await asOrgClient((c) => c.query("SELECT email, name, phone FROM customers WHERE id = $1", [customerId]));
  assert.equal(customer.rows[0].email, `erased-${customerId}@invalid`);
  assert.equal(customer.rows[0].name, null);
});

test("privacy consent page renders stats; CMP save route upserts the banner", { skip: !hasDb && skipReason }, async () => {
  const page = await asOrgClient((c) => consentPage(c, orgId, url(`/admin/reliability/consent?store=${storeId}`), { memberId: ownerId }));
  assert.equal(page.status, 200);
  assert.match(page.html, /Consent &amp; CMP/);
  assert.match(page.html, /Consent counts/);
  const denied = await asOrgClient((c) => cmpSaveRoute(c, orgId, {
    form: new URLSearchParams({ store_id: storeId, banner_title: "X", banner_message: "Y", enabled: "1" }),
    memberId: null, traceId: null,
  }));
  assert.equal(denied.status, 403);
  const saved = await asOrgClient((c) => cmpSaveRoute(c, orgId, {
    form: new URLSearchParams({ store_id: storeId, banner_title: "We use cookies", banner_message: "Accept to continue.", enabled: "1" }),
    memberId: ownerId, traceId: null,
  }));
  assert.equal(saved.status, 303);
  assert.match(saved.redirect, /\/admin\/reliability\/consent\?store=/);
  const after = await asOrgClient((c) => consentPage(c, orgId, url(`/admin/reliability/consent?store=${storeId}`), { memberId: ownerId }));
  assert.match(after.html, /We use cookies/);
});

test("privacy retention page renders; policy/dry-run/execute/cancel routes work; null member denied", { skip: !hasDb && skipReason }, async () => {
  const page = await asOrgClient((c) => retentionPage(c, orgId, url("/admin/reliability/retention"), { memberId: ownerId }));
  assert.equal(page.status, 200);
  assert.match(page.html, /Retention/);
  assert.match(page.html, /Orders are never deleted/);
  const denied = await asOrgClient((c) => retentionPolicyRoute(c, orgId, {
    form: new URLSearchParams({ data_class: "notifications", retain_days: "30", enabled: "1" }),
    memberId: null, traceId: null,
  }));
  assert.equal(denied.status, 403);
  const policy = await asOrgClient((c) => retentionPolicyRoute(c, orgId, {
    form: new URLSearchParams({ data_class: "notifications", retain_days: "30", enabled: "1" }),
    memberId: ownerId, traceId: null,
  }));
  assert.equal(policy.status, 303);
  const dryRun = await asOrgClient((c) => retentionDryRunRoute(c, orgId, { memberId: ownerId, traceId: null }));
  assert.equal(dryRun.status, 303);
  const afterDry = await asOrgClient((c) => retentionPage(c, orgId, url("/admin/reliability/retention"), { memberId: ownerId }));
  assert.match(afterDry.html, /dry_run/);
  // Execute the recorded dry run through the route.
  const run = await asOrgClient((c) => dryRunRetention(c, orgId));
  const executed = await asOrgClient((c) => retentionExecuteRoute(c, orgId, { runId: run.id, memberId: ownerId, traceId: null }));
  assert.equal(executed.status, 303);
  // Cancel a fresh dry run through the route.
  const run2 = await asOrgClient((c) => dryRunRetention(c, orgId));
  const cancelled = await asOrgClient((c) => retentionCancelRoute(c, orgId, { runId: run2.id, memberId: ownerId, traceId: null }));
  assert.equal(cancelled.status, 303);
  const after = await asOrgClient((c) => retentionPage(c, orgId, url("/admin/reliability/retention"), { memberId: ownerId }));
  assert.match(after.html, /executed/);
  assert.match(after.html, /cancelled/);
});
