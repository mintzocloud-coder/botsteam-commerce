// @botsteam-commerce/commerce-core — WhatsApp engine tests (Wave 0072).
// Real-Postgres tests. SKIP loudly when no database is configured.
//   TEST_DATABASE_URL=postgres://commerce_test:commerce_test@localhost:5432/commerce_test_wa_a npm test -- whatsapp.test.mjs
// Test files run serially because every file resets the same disposable database.
// DO NOT run concurrently with other DB-backed suites: setupTestDb drops every table.
import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createHash } from "node:crypto";
import { setupTestDb, teardownTestDb, asOrg, hasDb, skipReason } from "./db-setup.mjs";
import { requestApproval, decideApproval } from "./ai-manager.mjs";
import { connectNotificationProvider, flushNotificationQueue } from "./notifications.mjs";
import {
  WHATSAPP_TEMPLATES,
  recordOptIn,
  recordOptOut,
  hasWhatsappOptIn,
  sendWhatsApp,
  listWhatsAppMessages,
  runWhatsappCartRecoverySweep,
  createFunnel,
  matchFunnelComment,
  recordTestFunnelEvent,
  createFestivalCampaign,
  approveFestivalCampaign,
  runFestivalCampaign,
} from "./whatsapp.mjs";

const TABLES = ["wa_optins", "wa_messages", "wa_funnels", "wa_funnel_events", "wa_campaigns"];
const EXPECTED_COLUMNS = {
  wa_optins: ["id", "org_id", "store_id", "customer_id", "phone", "status", "source", "created_at", "updated_at"],
  wa_messages: ["id", "org_id", "store_id", "customer_id", "phone", "template", "class", "provider", "status", "reason", "cost_minor", "idempotency_key", "notification_id", "created_at", "updated_at"],
  wa_funnels: ["id", "org_id", "store_id", "keyword", "dm_template", "link", "active", "created_at", "updated_at"],
  wa_funnel_events: ["id", "org_id", "funnel_id", "comment_ref", "comment_text_snippet", "matched", "dm_status", "reason", "created_at"],
  wa_campaigns: ["id", "org_id", "store_id", "kind", "festival_name", "template", "params", "status", "approval_id", "created_at", "updated_at"],
};

const PHONE_A = "+919876543210";
const PHONE_B = "+14155550123";

let ctx;
test.before(async () => {
  if (!hasDb) return;
  ctx = await setupTestDb();
});
test.after(async () => {
  if (ctx) await teardownTestDb(ctx);
});

function tokenHash(seed) {
  return createHash("sha256").update(seed).digest("hex");
}

async function seedOrg(orgId, slug) {
  return asOrg(ctx.app, orgId, async (c) => {
    await c.query("INSERT INTO organizations (id, slug, name) VALUES ($1, $2, $3)", [orgId, slug, `${slug} Org`]);
    const { rows: [brand] } = await c.query("INSERT INTO brands (org_id, slug, name) VALUES ($1, $2, $3) RETURNING id", [orgId, `${slug}-brand`, `${slug} Brand`]);
    const { rows: [store] } = await c.query(
      "INSERT INTO stores (org_id, brand_id, slug, name, default_currency, default_country) VALUES ($1, $2, $3, $4, 'USD', 'US') RETURNING id",
      [orgId, brand.id, `${slug}-store`, `${slug} Store`],
    );
    const { rows: [product] } = await c.query(
      "INSERT INTO products (store_id, brand_id, slug, name, status) VALUES ($1, $2, $3, $4, 'active') RETURNING id",
      [store.id, brand.id, `${slug}-product`, `${slug} Product`],
    );
    const { rows: [variant] } = await c.query(
      "INSERT INTO product_variants (product_id, sku, price_minor, currency, status) VALUES ($1, $2, 1999, 'USD', 'active') RETURNING id",
      [product.id, `${slug}-SKU`],
    );
    const { rows: [customer] } = await c.query(
      "INSERT INTO customers (org_id, email, name, status) VALUES ($1, $2, $3, 'active') RETURNING id",
      [orgId, `${slug}-buyer@example.test`, `${slug} Buyer`],
    );
    return { store, variant, customer };
  });
}

async function seedAbandonedCart(orgId, store, variant, { customerId = null, hoursAgo = 30, slug }) {
  return asOrg(ctx.app, orgId, async (c) => {
    const { rows: [cart] } = await c.query(
      "INSERT INTO carts (store_id, session_token_hash, customer_id, currency, status, expires_at, created_at) VALUES ($1, $2, $3, 'USD', 'abandoned', now() + interval '1 day', now() - ($4 || ' hours')::interval) RETURNING id",
      [store.id, tokenHash(`${slug}-cart`), customerId, `${hoursAgo}`],
    );
    await c.query("INSERT INTO cart_items (cart_id, variant_id, quantity, unit_price_minor, currency) VALUES ($1, $2, 2, 1999, 'USD')", [cart.id, variant.id]);
    await c.query("UPDATE cart_items SET created_at = now() - ($1 || ' hours')::interval WHERE cart_id = $2", [`${hoursAgo}`, cart.id]);
    return cart;
  });
}

async function countRows(table, orgId) {
  return asOrg(ctx.app, orgId, async (c) => {
    const { rows: [row] } = await c.query(`SELECT COUNT(*)::int AS n FROM ${table} WHERE org_id = $1`, [orgId]);
    return row.n;
  });
}

test("whatsapp: migration 0072 creates all 5 tables with the expected columns, RLS forced, state total 841", { skip: !hasDb && skipReason }, async () => {
  for (const table of TABLES) {
    const { rows } = await ctx.app.query(
      "SELECT column_name FROM information_schema.columns WHERE table_schema = 'public' AND table_name = $1 ORDER BY ordinal_position",
      [table],
    );
    assert.deepEqual(rows.map((r) => r.column_name), EXPECTED_COLUMNS[table], `${table} columns`);
    const { rows: [rls] } = await ctx.app.query(
      "SELECT relforcerowsecurity AS forced FROM pg_class WHERE relname = $1",
      [table],
    );
    assert.equal(rls.forced, true, `${table} has RLS FORCED`);
    const { rows: policies } = await ctx.app.query(
      "SELECT policyname FROM pg_policies WHERE schemaname = 'public' AND tablename = $1",
      [table],
    );
    assert.deepEqual(policies.map((p) => p.policyname), ["org_isolation"], `${table} has the org_isolation policy`);
  }
  const total = await ctx.app.query("SELECT COUNT(*)::int AS n FROM state_transitions");
  assert.equal(total.rows[0].n, 841, "755 (through 0069) + 3 (0071 owner_conversations) + 13 (0072 whatsapp: 4 wa_optins + 4 wa_messages + 5 wa_campaigns) + 35 (0073 supplier fallbacks: 11 supplier_fallbacks + 3 supplier_csv_imports + 7 supplier_browser_tasks + 4 supplier_feeds + 3 supplier_webhook_events + 7 partner_api_requests) + 19 (0074: 1 fulfillments + 5 shipment_carriers + 13 shipment_ndr_cases)  + 16 (0075: 5 telegram_bots + 3 telegram_chats + 5 telegram_monitored_channels + 3 telegram_listings) = 841");
  const { rows } = await ctx.app.query(
    "SELECT entity, COUNT(*)::int AS n FROM state_transitions WHERE entity LIKE 'wa_%' GROUP BY entity ORDER BY entity",
  );
  assert.deepEqual(Object.fromEntries(rows.map((r) => [r.entity, r.n])), {
    wa_campaigns: 5,
    wa_messages: 4,
    wa_optins: 4,
  });
  // The provider CHECKs widened to include 'whatsapp'.
  const { rows: [providerCheck] } = await ctx.app.query(
    "SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint WHERE conname = 'notifications_provider_check'",
  );
  assert.match(providerCheck.def, /whatsapp/, "notifications.provider admits whatsapp");
  const { rows: [jobCheck] } = await ctx.app.query(
    "SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint WHERE conname = 'scheduler_jobs_job_check'",
  );
  assert.match(jobCheck.def, /whatsapp_cart_recovery_sweep/, "scheduler_jobs admits the new job");
  // The registry: this wave's five templates are present and
  // price_drop is NOT a template (NOT BUILT). The assertion is
  // contains-style, not exact-keys: later waves legitimately extend
  // the same registry.
  for (const name of ["cart_recovery", "festival_reengage", "funnel_dm", "order_confirm", "shipping_update"]) {
    assert.ok(WHATSAPP_TEMPLATES[name], `registry has ${name}`);
  }
  assert.equal(WHATSAPP_TEMPLATES.price_drop, undefined, "price_drop is NOT a template (NOT BUILT)");
  assert.deepEqual(WHATSAPP_TEMPLATES.funnel_dm.requiredParams, ["keyword", "commentRef"]);
  assert.equal(WHATSAPP_TEMPLATES.festival_reengage.class, "marketing");
  assert.equal(WHATSAPP_TEMPLATES.order_confirm.class, "utility");
});

test("whatsapp: opt-in machine — opt in, opt out, opt back in; bad phones refused", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const { store, customer } = await seedOrg(orgId, "optin");
  const optedIn = await asOrg(ctx.app, orgId, (c) => recordOptIn(c, orgId, { storeId: store.id, customerId: customer.id, phone: PHONE_A, source: "checkout" }));
  assert.equal(optedIn.status, "opted_in");
  assert.equal(optedIn.phone, PHONE_A);
  assert.equal(await asOrg(ctx.app, orgId, (c) => hasWhatsappOptIn(c, orgId, { storeId: store.id, phone: PHONE_A })), true);
  // Idempotent re-opt-in: one row, still opted_in.
  await asOrg(ctx.app, orgId, (c) => recordOptIn(c, orgId, { storeId: store.id, phone: PHONE_A }));
  assert.equal(await countRows("wa_optins", orgId), 1);
  const optedOut = await asOrg(ctx.app, orgId, (c) => recordOptOut(c, orgId, { storeId: store.id, phone: PHONE_A }));
  assert.equal(optedOut.status, "opted_out");
  assert.equal(await asOrg(ctx.app, orgId, (c) => hasWhatsappOptIn(c, orgId, { storeId: store.id, phone: PHONE_A })), false);
  const backIn = await asOrg(ctx.app, orgId, (c) => recordOptIn(c, orgId, { storeId: store.id, phone: PHONE_A }));
  assert.equal(backIn.status, "opted_in", "opted_out -> opted_in walks the machine");
  assert.equal(await countRows("wa_optins", orgId), 1, "one row across the whole machine walk");
  // Opt-out with no prior row still records an opted_out row.
  const freshOut = await asOrg(ctx.app, orgId, (c) => recordOptOut(c, orgId, { storeId: store.id, phone: PHONE_B }));
  assert.equal(freshOut.status, "opted_out");
  // Bad phones: missing '+' is refused, never guessed; too short is refused.
  await asOrg(ctx.app, orgId, async (c) => {
    await assert.rejects(
      recordOptIn(c, orgId, { storeId: store.id, phone: "919876543210" }),
      (err) => err.code === "whatsapp_bad_phone",
    );
    await assert.rejects(
      recordOptIn(c, orgId, { storeId: store.id, phone: "+123" }),
      (err) => err.code === "whatsapp_bad_phone",
    );
    await assert.rejects(
      recordOptOut(c, orgId, { storeId: store.id, phone: "not-a-phone" }),
      (err) => err.code === "whatsapp_bad_phone",
    );
  });
});

test("whatsapp: send without opt-in fails closed and writes no rows", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const { store } = await seedOrg(orgId, "failclosed");
  await asOrg(ctx.app, orgId, async (c) => {
    await assert.rejects(
      sendWhatsApp(c, orgId, { storeId: store.id, phone: PHONE_A, template: "order_confirm", params: { orderId: randomUUID() } }),
      (err) => err.code === "whatsapp_optin_missing",
    );
  });
  assert.equal(await countRows("wa_messages", orgId), 0, "no wa_messages row on a refused send");
  assert.equal(await countRows("notifications", orgId), 0, "no notification row on a refused send");
  // An opted-out phone also fails closed.
  await asOrg(ctx.app, orgId, (c) => recordOptOut(c, orgId, { storeId: store.id, phone: PHONE_A }));
  await asOrg(ctx.app, orgId, async (c) => {
    await assert.rejects(
      sendWhatsApp(c, orgId, { storeId: store.id, phone: PHONE_A, template: "order_confirm", params: { orderId: randomUUID() } }),
      (err) => err.code === "whatsapp_optin_missing",
    );
  });
  assert.equal(await countRows("wa_messages", orgId), 0);
});

test("whatsapp: template validation — unknown template and missing params refused", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const { store } = await seedOrg(orgId, "templates");
  await asOrg(ctx.app, orgId, (c) => recordOptIn(c, orgId, { storeId: store.id, phone: PHONE_A }));
  await asOrg(ctx.app, orgId, async (c) => {
    await assert.rejects(
      sendWhatsApp(c, orgId, { storeId: store.id, phone: PHONE_A, template: "price_drop", params: { variantId: randomUUID() } }),
      (err) => err.code === "whatsapp_unknown_template",
    );
    await assert.rejects(
      sendWhatsApp(c, orgId, { storeId: store.id, phone: PHONE_A, template: "order_confirm", params: {} }),
      (err) => err.code === "whatsapp_template_param_missing",
    );
    await assert.rejects(
      sendWhatsApp(c, orgId, { storeId: store.id, phone: "919876543210", template: "order_confirm", params: { orderId: randomUUID() } }),
      (err) => err.code === "whatsapp_bad_phone",
    );
  });
  assert.equal(await countRows("wa_messages", orgId), 0);
});

test("whatsapp: marketing needs an approved approval; approved approval queues", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const { store } = await seedOrg(orgId, "marketing");
  await asOrg(ctx.app, orgId, (c) => recordOptIn(c, orgId, { storeId: store.id, phone: PHONE_A }));
  // No approval at all.
  await asOrg(ctx.app, orgId, async (c) => {
    await assert.rejects(
      sendWhatsApp(c, orgId, { storeId: store.id, phone: PHONE_A, template: "festival_reengage", params: { festivalName: "Diwali" } }),
      (err) => err.code === "whatsapp_approval_required",
    );
  });
  // A pending approval is not enough.
  const pending = await asOrg(ctx.app, orgId, (c) => requestApproval(c, orgId, { action: "festival_reengage", risk: "low", summary: "Diwali re-engagement to opted-in customers." }));
  await asOrg(ctx.app, orgId, async (c) => {
    await assert.rejects(
      sendWhatsApp(c, orgId, { storeId: store.id, phone: PHONE_A, template: "festival_reengage", params: { festivalName: "Diwali" }, approvalId: pending.id }),
      (err) => err.code === "whatsapp_approval_not_approved",
    );
  });
  // Approved: queues on the test provider, cost NULL, nothing claimed sent.
  await asOrg(ctx.app, orgId, (c) => decideApproval(c, orgId, pending.id, "approved"));
  const sent = await asOrg(ctx.app, orgId, (c) => sendWhatsApp(c, orgId, {
    storeId: store.id, phone: PHONE_A, template: "festival_reengage",
    params: { festivalName: "Diwali" }, approvalId: pending.id, idempotencyKey: "wa-test-marketing-1",
  }));
  assert.equal(sent.status, "queued");
  assert.equal(sent.class, "marketing");
  assert.equal(sent.provider, "test");
  assert.equal(sent.reason, "test_provider_no_charge");
  assert.equal(sent.cost_minor, null, "cost stays NULL — never guessed, never zero");
  assert.ok(sent.notification_id, "a notification row backs the send");
  const listed = await asOrg(ctx.app, orgId, (c) => listWhatsAppMessages(c, orgId, { storeId: store.id }));
  assert.equal(listed.length, 1);
});

test("whatsapp: dedupe — the same idempotency key sends once", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const { store } = await seedOrg(orgId, "dedupe");
  await asOrg(ctx.app, orgId, (c) => recordOptIn(c, orgId, { storeId: store.id, phone: PHONE_A }));
  const first = await asOrg(ctx.app, orgId, (c) => sendWhatsApp(c, orgId, {
    storeId: store.id, phone: PHONE_A, template: "order_confirm",
    params: { orderId: randomUUID() }, idempotencyKey: "wa-test-dedupe-1",
  }));
  assert.equal(first.deduped, false);
  const second = await asOrg(ctx.app, orgId, (c) => sendWhatsApp(c, orgId, {
    storeId: store.id, phone: PHONE_A, template: "order_confirm",
    params: { orderId: randomUUID() }, idempotencyKey: "wa-test-dedupe-1",
  }));
  assert.equal(second.deduped, true, "the replay returns the existing row");
  assert.equal(second.id, first.id);
  assert.equal(second.notification_id, first.notification_id);
  assert.equal(await countRows("wa_messages", orgId), 1, "one wa_messages row for one key");
  assert.equal(await countRows("notifications", orgId), 1, "one notification row for one key");
});

test("whatsapp: cart-recovery sweep queues opted-in carts and names the skips", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const { store, variant, customer } = await seedOrg(orgId, "sweep");
  const [customerB] = await asOrg(ctx.app, orgId, async (c) => {
    const { rows } = await c.query("INSERT INTO customers (org_id, email, name, status) VALUES ($1, $2, $3, 'active') RETURNING id", [orgId, "second@example.test", "Second Buyer"]);
    return rows;
  });
  // Opted-in customer cart, non-opted-in customer cart, guest cart.
  const cartA = await seedAbandonedCart(orgId, store, variant, { customerId: customer.id, slug: "sweep-a" });
  const cartB = await seedAbandonedCart(orgId, store, variant, { customerId: customerB.id, slug: "sweep-b" });
  const cartGuest = await seedAbandonedCart(orgId, store, variant, { customerId: null, slug: "sweep-guest" });
  await asOrg(ctx.app, orgId, (c) => recordOptIn(c, orgId, { storeId: store.id, customerId: customer.id, phone: PHONE_A }));
  const result = await asOrg(ctx.app, orgId, (c) => runWhatsappCartRecoverySweep(c, orgId, { storeId: store.id }));
  assert.deepEqual(result.sent, [], "no transport in this wave — nothing is ever actually sent");
  assert.equal(result.queued.length, 1, "only the opted-in cart is queued");
  assert.equal(result.queued[0].cartId, cartA.id);
  assert.equal(result.queued[0].provider, "test");
  assert.equal(result.queued[0].reason, "test_provider_no_charge");
  const skippedByCart = Object.fromEntries(result.skipped.map((s) => [s.cartId, s.reason]));
  assert.equal(skippedByCart[cartB.id], "whatsapp_optin_missing", "non-opted-in cart is named");
  assert.equal(skippedByCart[cartGuest.id], "whatsapp_no_customer", "guest cart is named");
  const [message] = await asOrg(ctx.app, orgId, async (c) => {
    const { rows } = await c.query("SELECT * FROM wa_messages WHERE org_id = $1", [orgId]);
    return rows;
  });
  assert.equal(message.template, "cart_recovery");
  assert.equal(message.status, "queued");
  assert.equal(message.cost_minor, null);
  // Second sweep: the queued cart is already sent, the others still skip.
  const again = await asOrg(ctx.app, orgId, (c) => runWhatsappCartRecoverySweep(c, orgId, { storeId: store.id }));
  assert.deepEqual(again.queued, [], "nothing re-queued");
  assert.equal(Object.fromEntries(again.skipped.map((s) => [s.cartId, s.reason]))[cartA.id], "wa_cart_recovery_already_sent");
});

test("whatsapp: funnel keyword matching — whole-word, case-insensitive; DM needs opt-in", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const { store } = await seedOrg(orgId, "funnel");
  const funnel = await asOrg(ctx.app, orgId, (c) => createFunnel(c, orgId, { storeId: store.id, keyword: "STORE", dmTemplate: "funnel_dm", link: "https://example.test/store" }));
  assert.equal(funnel.keyword, "store", "keywords are stored lowercase");
  // Non-match: no event row.
  const noMatch = await asOrg(ctx.app, orgId, (c) => matchFunnelComment(c, orgId, { storeId: store.id, commentRef: "ig_user_1", commentText: "love this product!" }));
  assert.equal(noMatch.matched, false);
  assert.equal(noMatch.dmStatus, "not_matched");
  assert.equal(await countRows("wa_funnel_events", orgId), 0, "a non-match creates no event row");
  // "STOREX" must NOT match "STORE" (whole-word only).
  const storex = await asOrg(ctx.app, orgId, (c) => matchFunnelComment(c, orgId, { storeId: store.id, commentRef: "ig_user_2", commentText: "STOREX please" }));
  assert.equal(storex.matched, false, "STOREX is not a whole-word match for STORE");
  // Match, but the commenter has no opt-in: event recorded, DM waits.
  const matched = await asOrg(ctx.app, orgId, (c) => matchFunnelComment(c, orgId, { storeId: store.id, commentRef: "ig_user_3", commentText: "STORE please, I want the link" }));
  assert.equal(matched.matched, true);
  assert.equal(matched.funnelId, funnel.id);
  assert.equal(matched.dmStatus, "needs_optin");
  assert.equal(matched.reason, "whatsapp_optin_missing");
  assert.equal(await countRows("wa_funnel_events", orgId), 1);
  const [event] = await asOrg(ctx.app, orgId, async (c) => {
    const { rows } = await c.query("SELECT * FROM wa_funnel_events WHERE org_id = $1", [orgId]);
    return rows;
  });
  assert.equal(event.dm_status, "needs_optin");
  assert.equal(event.matched, true);
  // Case-insensitive match via the admin test helper with an opted-in phone: DM queues.
  const tested = await asOrg(ctx.app, orgId, (c) => recordTestFunnelEvent(c, orgId, { storeId: store.id, commentText: "please send me the store link", phone: PHONE_A }));
  assert.equal(tested.matched, true, "lowercase 'store' matches");
  assert.equal(tested.dmStatus, "queued", "funnel_dm is utility — the opted-in DM queues");
  assert.ok(tested.messageId, "a wa_messages row backs the test DM");
  // A festival funnel's marketing DM cannot be built from a comment: the comment
  // carries no festivalName, and none is invented — the named failure is recorded.
  const diwali = await asOrg(ctx.app, orgId, (c) => createFunnel(c, orgId, { storeId: store.id, keyword: "diwali", dmTemplate: "festival_reengage", link: null }));
  const noFestivalName = await asOrg(ctx.app, orgId, (c) => recordTestFunnelEvent(c, orgId, { storeId: store.id, funnelId: diwali.id, commentText: "diwali deals please", phone: PHONE_A }));
  assert.equal(noFestivalName.matched, true);
  assert.equal(noFestivalName.funnelId, diwali.id);
  assert.equal(noFestivalName.dmStatus, "failed", "a comment DM cannot satisfy a festival template's params");
  assert.equal(noFestivalName.reason, "whatsapp_template_param_missing");
  // An unresolvable dm_template defaults to 'funnel_dm' instead of throwing.
  const fallback = await asOrg(ctx.app, orgId, (c) => createFunnel(c, orgId, { storeId: store.id, keyword: "deal", dmTemplate: "not_a_template", link: null }));
  assert.equal(fallback.dm_template, "funnel_dm");
});

test("whatsapp: funnel DM queues for a utility template once the commenter opts in", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const { store, customer } = await seedOrg(orgId, "funnel-dm");
  await asOrg(ctx.app, orgId, (c) => createFunnel(c, orgId, { storeId: store.id, keyword: "help", dmTemplate: "funnel_dm", link: null }));
  await asOrg(ctx.app, orgId, (c) => recordOptIn(c, orgId, { storeId: store.id, customerId: customer.id, phone: PHONE_A }));
  // Commenter ref is the customer UUID: the opted-in phone resolves.
  const result = await asOrg(ctx.app, orgId, (c) => matchFunnelComment(c, orgId, { storeId: store.id, commentRef: customer.id, commentText: "HELP with my order" }));
  assert.equal(result.matched, true, "HELP matches case-insensitively");
  assert.equal(result.dmStatus, "queued");
  assert.ok(result.messageId, "a wa_messages row backs the DM");
  assert.equal(await countRows("wa_messages", orgId), 1);
  // Regression (Builder B): the matched DM goes out as the funnel_dm template —
  // not failed with whatsapp_template_param_missing.
  const [dm] = await asOrg(ctx.app, orgId, async (c) => {
    const { rows } = await c.query("SELECT template, status, class FROM wa_messages WHERE org_id = $1", [orgId]);
    return rows;
  });
  assert.equal(dm.template, "funnel_dm", "the matched DM uses the funnel_dm template");
  assert.equal(dm.status, "queued");
  assert.equal(dm.class, "utility");
  // listWhatsAppMessages pages with limit + offset.
  const page1 = await asOrg(ctx.app, orgId, (c) => listWhatsAppMessages(c, orgId, { limit: 1, offset: 0 }));
  assert.equal(page1.length, 1);
  const page2 = await asOrg(ctx.app, orgId, (c) => listWhatsAppMessages(c, orgId, { limit: 1, offset: 1 }));
  assert.deepEqual(page2, [], "offset past the only row returns an empty page");
});

test("whatsapp: festival campaign — draft, approval, run to opted-in phones only", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const { store } = await seedOrg(orgId, "campaign");
  await asOrg(ctx.app, orgId, (c) => recordOptIn(c, orgId, { storeId: store.id, phone: PHONE_A, source: "checkout" }));
  await asOrg(ctx.app, orgId, (c) => recordOptIn(c, orgId, { storeId: store.id, phone: PHONE_B, source: "checkout" }));
  await asOrg(ctx.app, orgId, (c) => recordOptOut(c, orgId, { storeId: store.id, phone: PHONE_B }));
  const campaign = await asOrg(ctx.app, orgId, (c) => createFestivalCampaign(c, orgId, { storeId: store.id, festivalName: "Diwali" }));
  assert.equal(campaign.status, "draft");
  assert.equal(campaign.kind, "festival_reengage");
  assert.equal(campaign.params.festivalName, "Diwali");
  // A draft cannot run.
  await asOrg(ctx.app, orgId, async (c) => {
    await assert.rejects(
      runFestivalCampaign(c, orgId, campaign.id),
      (err) => err.code === "whatsapp_campaign_not_approved",
    );
  });
  const approval = await asOrg(ctx.app, orgId, (c) => requestApproval(c, orgId, { action: "festival_reengage", risk: "low", summary: "Diwali campaign to opted-in customers." }));
  // A pending approval cannot approve the campaign.
  await asOrg(ctx.app, orgId, async (c) => {
    await assert.rejects(
      approveFestivalCampaign(c, orgId, campaign.id, approval.id),
      (err) => err.code === "whatsapp_approval_not_approved",
    );
  });
  await asOrg(ctx.app, orgId, (c) => decideApproval(c, orgId, approval.id, "approved"));
  const approved = await asOrg(ctx.app, orgId, (c) => approveFestivalCampaign(c, orgId, campaign.id, approval.id));
  assert.equal(approved.status, "approved");
  assert.equal(approved.approval_id, approval.id);
  const run = await asOrg(ctx.app, orgId, (c) => runFestivalCampaign(c, orgId, campaign.id));
  assert.equal(run.totalRecipients, 1, "only the still-opted-in phone is a recipient");
  assert.equal(run.sent.length, 1);
  assert.equal(run.sent[0].phone, PHONE_A);
  assert.deepEqual(run.skipped, []);
  const [done] = await asOrg(ctx.app, orgId, async (c) => {
    const { rows } = await c.query("SELECT status FROM wa_campaigns WHERE id = $1", [campaign.id]);
    return rows;
  });
  assert.equal(done.status, "sent", "approved -> sent walks the machine");
  // A sent campaign cannot run again (dedupe per campaign+phone is by key, re-run is refused).
  await asOrg(ctx.app, orgId, async (c) => {
    await assert.rejects(
      runFestivalCampaign(c, orgId, campaign.id),
      (err) => err.code === "whatsapp_campaign_not_approved",
    );
  });
  assert.equal(await countRows("wa_messages", orgId), 1, "exactly one marketing message for the campaign");
});

test("whatsapp: provider fail-closed — a connected whatsapp provider stays queued", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const { store } = await seedOrg(orgId, "provider");
  await asOrg(ctx.app, orgId, (c) => recordOptIn(c, orgId, { storeId: store.id, phone: PHONE_A }));
  const connected = await asOrg(ctx.app, orgId, (c) => connectNotificationProvider(c, orgId, { channel: "whatsapp", provider: "whatsapp", authRef: "vault://notifications/whatsapp" }));
  assert.equal(connected.status, "connected");
  assert.equal(connected.provider, "whatsapp");
  const sent = await asOrg(ctx.app, orgId, (c) => sendWhatsApp(c, orgId, {
    storeId: store.id, phone: PHONE_A, template: "order_confirm",
    params: { orderId: randomUUID() }, idempotencyKey: "wa-test-provider-1",
  }));
  assert.equal(sent.provider, "whatsapp", "the connected provider is used");
  assert.equal(sent.status, "queued");
  assert.equal(sent.reason, "whatsapp_provider_no_transport");
  assert.equal(sent.cost_minor, null, "no cost is claimed without a transport");
  // Flush: the whatsapp-provider row stays queued as skippedNeedsCredential.
  const flushed = await asOrg(ctx.app, orgId, (c) => flushNotificationQueue(c, orgId, {}));
  assert.deepEqual(flushed, { attempted: 1, sent: 0, failed: 0, skippedNeedsCredential: 1 });
  const [notification] = await asOrg(ctx.app, orgId, async (c) => {
    const { rows } = await c.query("SELECT status FROM notifications WHERE org_id = $1", [orgId]);
    return rows;
  });
  assert.equal(notification.status, "queued", "no transport — the row stays queued, never marked sent");
  const [message] = await asOrg(ctx.app, orgId, async (c) => {
    const { rows } = await c.query("SELECT status FROM wa_messages WHERE org_id = $1", [orgId]);
    return rows;
  });
  assert.equal(message.status, "queued");
});
