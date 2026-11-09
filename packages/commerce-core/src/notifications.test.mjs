// @botsteam-commerce/commerce-core — Notification sender tests (Wave 0060).
// Real-Postgres tests. SKIP loudly when no database is configured.
//   TEST_DATABASE_URL=postgresql://commerce_test:commerce_test@localhost:5432/commerce_test_c node --test packages/commerce-core/src/notifications.test.mjs
// Test files run serially because every file resets the same disposable database.
// DO NOT run concurrently with other DB-backed suites: setupTestDb drops every table.
import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { setupTestDb, teardownTestDb, asOrg, hasDb, skipReason } from "./db-setup.mjs";
import {
  queueNotification, flushNotificationQueue, listNotifications,
  connectNotificationProvider, getNotificationProviderStatus,
} from "./notifications.mjs";

const TABLES = ["notifications", "notification_providers", "scheduler_runs", "scheduler_jobs"];
const EXPECTED_COLUMNS = {
  notifications: ["id", "org_id", "store_id", "channel", "provider", "template", "recipient", "payload", "status", "idempotency_key", "error", "sent_at", "created_at", "updated_at"],
  notification_providers: ["id", "org_id", "channel", "provider", "status", "auth_ref", "config", "connected_at", "created_at", "updated_at"],
  scheduler_runs: ["id", "org_id", "job", "status", "started_at", "finished_at", "outcome", "created_at"],
  scheduler_jobs: ["id", "org_id", "job", "enabled", "last_run_at", "created_at", "updated_at"],
};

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
    const { rows: [brand] } = await c.query("INSERT INTO brands (org_id, slug, name) VALUES ($1, $2, $3) RETURNING id", [orgId, `${slug}-brand`, `${slug} Brand`]);
    const { rows: [store] } = await c.query(
      "INSERT INTO stores (org_id, brand_id, slug, name, default_currency, default_country) VALUES ($1, $2, $3, $4, 'USD', 'US') RETURNING id",
      [orgId, brand.id, `${slug}-store`, `${slug} Store`],
    );
    return { store };
  });
}

test("notifications: migration 0060 creates all 4 tables with the expected columns, RLS forced, state total 841", { skip: !hasDb && skipReason }, async () => {
  const { rows } = await ctx.app.query(
    "SELECT table_name, string_agg(column_name, ',' ORDER BY ordinal_position) AS cols FROM information_schema.columns WHERE table_schema = 'public' AND table_name = ANY($1) GROUP BY table_name",
    [TABLES],
  );
  assert.equal(rows.length, 4, "all 4 wave-0060 tables must exist");
  for (const row of rows) {
    assert.equal(row.cols, EXPECTED_COLUMNS[row.table_name].join(","), `columns of ${row.table_name}`);
  }
  const rls = await ctx.app.query(
    "SELECT relname, relrowsecurity, relforcerowsecurity FROM pg_class WHERE relkind = 'r' AND relname = ANY($1)",
    [TABLES],
  );
  assert.equal(rls.rows.length, 4);
  for (const row of rls.rows) {
    assert.equal(row.relrowsecurity, true, `${row.relname} RLS enabled`);
    assert.equal(row.relforcerowsecurity, true, `${row.relname} RLS forced`);
  }
  const policies = await ctx.app.query(
    "SELECT tablename FROM pg_policies WHERE tablename = ANY($1) AND policyname = 'org_isolation'",
    [TABLES],
  );
  assert.equal(policies.rows.length, 4, "org_isolation policy on every table");
  const total = await ctx.app.query("SELECT COUNT(*)::int AS n FROM state_transitions");
  assert.equal(total.rows[0].n, 841, "492 + 10 (0060 notifications: 4 notifications + 6 notification_providers) + 4 (0061 bi_profit_leaks) + 18 (0062 cx reliability: 8 supplier_disputes + 5 fraud_reviews + 5 dunning_attempts) + 17 (0063 cx experience: 5 loyalty_programs + 4 gift_cards + 5 size_exchanges + 3 creator_content) + 47 (0064 advanced modules: 3 pim_attribute_sets + 4 pim_enrichments + 3 pim_bulk_edits + 5 merch_rules + 7 saas_subscriptions + 7 saas_invoices + 5 saas_kyc_cases + 2 api_keys + 5 merchant_signups + 3 partner_sessions + 3 app_listings) + 40 (0065 bi wave 2: 4 bi_kpi_breaches + 7 bi_lifecycle_stages + 5 bi_lifecycle_actions + 7 bi_incubator_ideas + 6 bi_price_experiments + 7 bi_portfolio_budgets + 4 bi_return_recommendations) + 44 (0066: 4 slo_breaches + 4 drills + 4 cdn_invalidations + 5 mfa + 3 rate_blocks + 5 dsar + 7 consent + 3 retention_runs + 5 a11y + 4 dlq) + 63 (0067: 4 b2b2c_channels + 5 b2b2c_orders + 6 preorder_reservations + 4 digital_deliveries + 4 curated_boxes + 5 live_events + 6 distributor_accounts + 3 b2b_proforma_invoices + 6 b2b_contracts + 6 b2b_collections + 8 b2b_edi_documents + 6 substitute_proposals) + 17 (0068 voice: 13 voice_sessions + 4 voice_suggestions) + 3 (0069 llm brain: 3 brain_cycles) + 3 (0071 owner_conversations) + 13 (0072 whatsapp) + 35 (0073 supplier fallbacks) + 19 (0074: 1 fulfillments + 5 shipment_carriers + 13 shipment_ndr_cases)  + 16 (0075: 5 telegram_bots + 3 telegram_chats + 5 telegram_monitored_channels + 3 telegram_listings) = 841");
});

test("notifications: queue is idempotent on (org_id, idempotency_key) — same key twice is one row", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  await seedOrg(orgId, "queue-idem");
  const first = await asOrg(ctx.app, orgId, (c) => queueNotification(c, orgId, {
    template: "order_confirmation", recipient: "buyer@example.test",
    payload: { orderNumber: "ORD-000001" }, idempotencyKey: "order-1-confirm",
  }));
  assert.equal(first.status, "queued");
  const second = await asOrg(ctx.app, orgId, (c) => queueNotification(c, orgId, {
    template: "order_confirmation", recipient: "buyer@example.test",
    payload: { orderNumber: "ORD-000001" }, idempotencyKey: "order-1-confirm",
  }));
  assert.equal(second.id, first.id, "same key returns the existing row");
  assert.equal(second.status, "queued");
  const count = await asOrg(ctx.app, orgId, async (c) => {
    const { rows } = await c.query("SELECT COUNT(*)::int AS n FROM notifications WHERE org_id = $1", [orgId]);
    return rows[0].n;
  });
  assert.equal(count, 1, "never a second row for the same key");
  // Defaults: channel email, provider test.
  const row = await asOrg(ctx.app, orgId, async (c) => {
    const { rows: [r] } = await c.query("SELECT channel, provider FROM notifications WHERE id = $1", [first.id]);
    return r;
  });
  assert.equal(row.channel, "email");
  assert.equal(row.provider, "test");
});

test("notifications: Zod rejects a bad channel, bad provider, empty recipient and a non-object payload", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  await seedOrg(orgId, "queue-zod");
  const base = {
    template: "order_confirmation", recipient: "buyer@example.test",
    payload: {}, idempotencyKey: "zod-1",
  };
  await asOrg(ctx.app, orgId, async (c) => {
    await assert.rejects(
      queueNotification(c, orgId, { ...base, channel: "pigeon", idempotencyKey: "zod-bad-channel" }),
      (err) => err.issues?.[0]?.path?.[0] === "channel",
    );
    await assert.rejects(
      queueNotification(c, orgId, { ...base, provider: "ses", idempotencyKey: "zod-bad-provider" }),
      (err) => err.issues?.[0]?.path?.[0] === "provider",
    );
    await assert.rejects(
      queueNotification(c, orgId, { ...base, recipient: "   ", idempotencyKey: "zod-bad-recipient" }),
      (err) => err.issues?.[0]?.path?.[0] === "recipient",
    );
    await assert.rejects(
      queueNotification(c, orgId, { ...base, template: "", idempotencyKey: "zod-bad-template" }),
      (err) => err.issues?.[0]?.path?.[0] === "template",
    );
    await assert.rejects(
      queueNotification(c, orgId, { ...base, payload: "not-an-object", idempotencyKey: "zod-bad-payload" }),
      (err) => err.issues?.[0]?.path?.[0] === "payload",
    );
  });
});

test("notifications: flush marks test-provider rows sent and leaves email rows queued as skippedNeedsCredential", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const { store } = await seedOrg(orgId, "flush");
  await asOrg(ctx.app, orgId, async (c) => {
    await queueNotification(c, orgId, { template: "order_confirmation", recipient: "a@example.test", payload: {}, idempotencyKey: "flush-test-1", storeId: store.id });
    await queueNotification(c, orgId, { template: "order_confirmation", recipient: "b@example.test", payload: {}, idempotencyKey: "flush-email-1", storeId: store.id, provider: "email" });
    await queueNotification(c, orgId, { template: "order_confirmation", recipient: "c@example.test", payload: {}, idempotencyKey: "flush-test-2", storeId: store.id });
  });
  const result = await asOrg(ctx.app, orgId, (c) => flushNotificationQueue(c, orgId, {}));
  assert.deepEqual(result, { attempted: 3, sent: 2, failed: 0, skippedNeedsCredential: 1 });
  const rows = await asOrg(ctx.app, orgId, async (c) => {
    const { rows: r } = await c.query("SELECT idempotency_key, status, sent_at FROM notifications WHERE org_id = $1 ORDER BY idempotency_key", [orgId]);
    return r;
  });
  const byKey = Object.fromEntries(rows.map((r) => [r.idempotency_key, r]));
  assert.equal(byKey["flush-test-1"].status, "sent");
  assert.ok(byKey["flush-test-1"].sent_at, "sent rows carry sent_at");
  assert.equal(byKey["flush-test-2"].status, "sent");
  assert.equal(byKey["flush-email-1"].status, "queued", "email without a connected provider stays queued");
  assert.equal(byKey["flush-email-1"].sent_at, null);
  // Second flush: nothing left to attempt for test rows; the email row is skipped again.
  const again = await asOrg(ctx.app, orgId, (c) => flushNotificationQueue(c, orgId, {}));
  assert.deepEqual(again, { attempted: 1, sent: 0, failed: 0, skippedNeedsCredential: 1 });
});

test("notifications: plaintext auth_ref is refused, vault:// connects, status reports needs_credential first", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  await seedOrg(orgId, "provider");
  const before = await asOrg(ctx.app, orgId, (c) => getNotificationProviderStatus(c, orgId, { channel: "email" }));
  assert.deepEqual(before, { status: "needs_credential" }, "no provider connected yet");
  await asOrg(ctx.app, orgId, async (c) => {
    await assert.rejects(
      connectNotificationProvider(c, orgId, { channel: "email", provider: "email", authRef: "sk-live-plaintext" }),
      (err) => err.code === "notification_plaintext_credential_refused",
    );
    await assert.rejects(
      connectNotificationProvider(c, orgId, { channel: "email", provider: "email", authRef: "https://example.test/key" }),
      (err) => err.code === "notification_plaintext_credential_refused",
    );
    const connected = await connectNotificationProvider(c, orgId, { channel: "email", provider: "email", authRef: "vault://notifications/email" });
    assert.equal(connected.status, "connected", "vault:// ref walks disconnected -> connected");
    assert.equal(connected.auth_ref, "vault://notifications/email");
    assert.ok(connected.connected_at, "connected_at is stamped");
  });
  const after = await asOrg(ctx.app, orgId, (c) => getNotificationProviderStatus(c, orgId, { channel: "email" }));
  assert.equal(after.status, "connected");
  assert.equal(after.auth_ref, "vault://notifications/email");
  // Re-connect with a new ref keeps one row and stays connected.
  await asOrg(ctx.app, orgId, async (c) => {
    await connectNotificationProvider(c, orgId, { channel: "email", provider: "email", authRef: "vault://notifications/email-v2" });
    const { rows } = await c.query("SELECT COUNT(*)::int AS n FROM notification_providers WHERE org_id = $1", [orgId]);
    assert.equal(rows[0].n, 1, "re-connect updates, never duplicates");
  });
});

test("notifications: RLS isolation — another org sees nothing, list filters by store and status", { skip: !hasDb && skipReason }, async () => {
  const orgA = randomUUID();
  const orgB = randomUUID();
  const { store: storeA } = await seedOrg(orgA, "rls-a");
  await seedOrg(orgB, "rls-b");
  await asOrg(ctx.app, orgA, async (c) => {
    await queueNotification(c, orgA, { template: "order_confirmation", recipient: "a@example.test", payload: {}, idempotencyKey: "rls-1", storeId: storeA.id });
    await queueNotification(c, orgA, { template: "shipping_update", recipient: "a@example.test", payload: {}, idempotencyKey: "rls-2", storeId: storeA.id, channel: "sms" });
  });
  const seenByB = await asOrg(ctx.app, orgB, (c) => listNotifications(c, orgB, {}));
  assert.deepEqual(seenByB, [], "org B sees none of org A's notifications");
  const allA = await asOrg(ctx.app, orgA, (c) => listNotifications(c, orgA, {}));
  assert.equal(allA.length, 2);
  const byStore = await asOrg(ctx.app, orgA, (c) => listNotifications(c, orgA, { storeId: storeA.id }));
  assert.equal(byStore.length, 2);
  const byStatus = await asOrg(ctx.app, orgA, (c) => listNotifications(c, orgA, { status: "sent" }));
  assert.deepEqual(byStatus, [], "no sent rows yet");
  const otherStore = await asOrg(ctx.app, orgA, (c) => listNotifications(c, orgA, { storeId: randomUUID() }));
  assert.deepEqual(otherStore, [], "unknown store matches nothing");
});
