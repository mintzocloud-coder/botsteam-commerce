import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import {
  createDrizzle,
  auditEvents,
  auditEventInsertSchema,
  inboxMessageInsertSchema,
  outboxMessageInsertSchema,
} from "./index.mjs";
import { setupTestDb, teardownTestDb, asOrg, hasDb, skipReason } from "./db-setup.mjs";

// Real-Postgres tests for P1-05. SKIP loudly when no database is configured.
//   TEST_DATABASE_URL=postgresql://commerce_test:commerce_test@localhost:5432/commerce_test npm test
// Test files run serially (root test script: --test-concurrency=1) because
// every file resets the same disposable database.

const TABLES = ["audit_events", "inbox_messages", "outbox_messages"];
const EXPECTED_COLUMNS = {
  audit_events: ["id", "org_id", "actor_type", "actor_ref", "entity_type", "entity_id", "action", "details", "created_at", "trace_id"],
  inbox_messages: ["id", "org_id", "provider", "message_id", "event_type", "payload", "status", "attempts", "last_error", "received_at", "processed_at", "created_at", "updated_at"],
  outbox_messages: ["id", "org_id", "destination", "event_type", "payload", "idempotency_key", "status", "attempts", "next_attempt_at", "last_error", "created_at", "updated_at"],
};

let ctx;
test.before(async () => {
  if (!hasDb) return;
  ctx = await setupTestDb();
});
test.after(async () => {
  if (ctx) await teardownTestDb(ctx);
});

async function insertOrg(client, orgId, slug) {
  await client.query("INSERT INTO organizations (id, slug, name) VALUES ($1, $2, $3)", [orgId, slug, `${slug} Org`]);
}

test("p1-05: migration creates all tables with the expected columns (drift check)", { skip: !hasDb && skipReason }, async () => {
  const { rows } = await ctx.app.query(
    "SELECT table_name, string_agg(column_name, ',' ORDER BY ordinal_position) AS cols FROM information_schema.columns WHERE table_schema = 'public' AND table_name = ANY($1) GROUP BY table_name",
    [TABLES],
  );
  assert.equal(rows.length, 3, "all 3 tables must exist");
  for (const row of rows) {
    assert.equal(row.cols, EXPECTED_COLUMNS[row.table_name].join(","), `columns of ${row.table_name}`);
  }
});

test("p1-05: RLS is enabled AND forced on all 3 tables", { skip: !hasDb && skipReason }, async () => {
  const { rows } = await ctx.app.query(
    "SELECT relname, relrowsecurity, relforcerowsecurity FROM pg_class WHERE relkind = 'r' AND relname = ANY($1)",
    [TABLES],
  );
  assert.equal(rows.length, 3);
  for (const row of rows) {
    assert.equal(row.relrowsecurity, true, `${row.relname} RLS enabled`);
    assert.equal(row.relforcerowsecurity, true, `${row.relname} RLS forced`);
  }
});

test("p1-05: one org_isolation policy per table + inbox/outbox machines seeded (841 transitions total)", { skip: !hasDb && skipReason }, async () => {
  const { rows } = await ctx.app.query(
    "SELECT tablename FROM pg_policies WHERE tablename = ANY($1) AND policyname = 'org_isolation'",
    [TABLES],
  );
  assert.equal(rows.length, 3, "org_isolation policy on every table");
  const counts = await ctx.app.query("SELECT entity, COUNT(*)::int AS n FROM state_transitions WHERE entity IN ('inbox_messages', 'outbox_messages') GROUP BY entity");
  const expected = { inbox_messages: 7, outbox_messages: 7 };
  assert.equal(counts.rows.length, 2);
  for (const row of counts.rows) {
    assert.equal(row.n, expected[row.entity], `${row.entity} transitions`);
  }
  const total = await ctx.app.query("SELECT COUNT(*)::int AS n FROM state_transitions");
  assert.equal(total.rows[0].n, 841, "58 (P1-04) + 14 (P1-05) + 3 (P1-09) + 2 (P1-10 provider_credentials) + 5 (P2-02 pages) + 4 (P2-11 site_revisions) + 4 (P3-01 payment_intents authorized/captured) + 5 (0021 collections) + 5 (0022 announcements) + 6 (0023 promotions) + 5 (0024 posts) + 4 (0025 reviews) + 6 (0026 ai_jobs) + 5 (0026 ai_contents) + 2 (0027 invoices) + 5 (0028 size_charts) + 5 (0030 translations) + 5 (0031 competitor_reports) + 5 (0032 voice_assets) + 5 (0033 ad_recommendations) + 4 (0034 chargebacks) + 3 (0035 settlement_batches) + 11 (0036 supplier_capabilities) + 32 (0038 ai manager: 4 agents + 9 opportunities + 7 plans + 6 executions + 3 approvals + 4 alerts) + 5 (0043 ai_simulations) + 16 (0044 excel import: 12 import_jobs + 4 import_job_rows) = 353 transitions total + 8 (0049 multi-store part 2: 4 store_psp_configs + 4 store_policies) + 4 (0050 multi-store part 3: 4 store_marketing_budgets) + 29 (0051 B2B core: 5 companies + 4 price lists + 7 RFQs + 6 quotations + 7 POs) + 18 (0052 D2C extensions: 4 recommendations + 6 bundles + 5 subscriptions + 3 price rules) + 29 (0053 multi-vendor: 5 vendors + 5 vendor offers + 2 vendor commissions + 5 resellers + 5 affiliates + 2 affiliate orders + 5 gift orders) + 3 (0054 strategy engine: 3 strategy_evaluations) + 5 (0055 ux delight: 5 ux_product_videos) + 30 (0056 p1 growth: 30 machine rows across 7 p1 entities) + 28 (0057 p2 growth: 6 brand_checks + 6 supplier_quality + 5 profit_allocations + 4 lab_scenarios + 7 tenants) + 22 (0058 agentic commerce: 7 agent_sessions + 6 checkout_sessions + 4 delegated_tokens + 5 order_webhooks) + 22 (0059 ads hub: 6 provider_configs + 5 feeds + 3 tracking + 4 optimizations + 4 alerts) + 10 (0060 notifications: 4 notifications + 6 notification_providers) + 4 (0061 bi_profit_leaks) + 18 (0062 cx reliability: 8 supplier_disputes + 5 fraud_reviews + 5 dunning_attempts) + 17 (0063 cx experience: 5 loyalty_programs + 4 gift_cards + 5 size_exchanges + 3 creator_content) + 47 (0064 advanced modules: 3 pim_attribute_sets + 4 pim_enrichments + 3 pim_bulk_edits + 5 merch_rules + 7 saas_subscriptions + 7 saas_invoices + 5 saas_kyc_cases + 2 api_keys + 5 merchant_signups + 3 partner_sessions + 3 app_listings) + 40 (0065 bi wave 2: 4 bi_kpi_breaches + 7 bi_lifecycle_stages + 5 bi_lifecycle_actions + 7 bi_incubator_ideas + 6 bi_price_experiments + 7 bi_portfolio_budgets + 4 bi_return_recommendations) + 44 (0066: 4 slo_breaches + 4 drills + 4 cdn_invalidations + 5 mfa + 3 rate_blocks + 5 dsar + 7 consent + 3 retention_runs + 5 a11y + 4 dlq) + 63 (0067: 4 b2b2c_channels + 5 b2b2c_orders + 6 preorder_reservations + 4 digital_deliveries + 4 curated_boxes + 5 live_events + 6 distributor_accounts + 3 b2b_proforma_invoices + 6 b2b_contracts + 6 b2b_collections + 8 b2b_edi_documents + 6 substitute_proposals) + 17 (0068 voice: 13 voice_sessions + 4 voice_suggestions) + 3 (0069 llm brain: 3 brain_cycles) + 3 (0071 owner_conversations) + 13 (0072 whatsapp) + 35 (0073 supplier fallbacks) + 19 (0074: 1 fulfillments + 5 shipment_carriers + 13 shipment_ndr_cases)  + 16 (0075: 5 telegram_bots + 3 telegram_chats + 5 telegram_monitored_channels + 3 telegram_listings) = 841");
});

test("p1-05: audit events are append-only and readable via Drizzle", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  await asOrg(ctx.app, orgId, (c) => insertOrg(c, orgId, "audit"));
  const eventId = randomUUID();
  await asOrg(ctx.app, orgId, async (client) => {
    await client.query(
      "INSERT INTO audit_events (id, org_id, actor_type, actor_ref, entity_type, entity_id, action, details) VALUES ($1, $2, 'ai_ceo', 'ceo-1', 'merchant_orders', $3, 'order.placed', '{\"order_number\": \"ORD-1\"}')",
      [eventId, orgId, randomUUID()],
    );
  });
  const db = createDrizzle(ctx.app);
  const read = await db.transaction(async (tx) => {
    await tx.execute(sql`SELECT set_config('app.org_id', ${orgId}, true)`);
    return tx.select().from(auditEvents).where(sql`id = ${eventId}`);
  });
  assert.equal(read.length, 1);
  assert.equal(read[0].action, "order.placed");
  assert.equal(read[0].actorType, "ai_ceo");
  await asOrg(ctx.app, orgId, async (client) => {
    await assert.rejects(client.query("UPDATE audit_events SET action = 'order.edited' WHERE id = $1", [eventId]), /append-only/);
  });
  await asOrg(ctx.app, orgId, async (client) => {
    await assert.rejects(client.query("DELETE FROM audit_events WHERE id = $1", [eventId]), /append-only/);
  });
});

test("p1-05: inbox idempotency — same provider event recorded once per org", { skip: !hasDb && skipReason }, async () => {
  const orgA = randomUUID();
  const orgB = randomUUID();
  await asOrg(ctx.app, orgA, (c) => insertOrg(c, orgA, "inbox-a"));
  await asOrg(ctx.app, orgB, (c) => insertOrg(c, orgB, "inbox-b"));
  const insert = (orgId, provider, messageId) =>
    asOrg(ctx.app, orgId, (client) =>
      client.query("INSERT INTO inbox_messages (org_id, provider, message_id, event_type) VALUES ($1, $2, $3, 'payment.captured')", [orgId, provider, messageId]),
    );
  await insert(orgA, "razorpay", "evt-1");
  await assert.rejects(insert(orgA, "razorpay", "evt-1"), /duplicate key/, "same provider event twice must fail");
  // Same message id from a different provider is a different event.
  await insert(orgA, "stripe", "evt-1");
  // Same provider event for a different org is a different event.
  await insert(orgB, "razorpay", "evt-1");
  const count = await asOrg(ctx.app, orgA, async (client) => {
    const { rows } = await client.query("SELECT COUNT(*)::int AS n FROM inbox_messages");
    return rows[0].n;
  });
  assert.equal(count, 2, "orgA holds razorpay evt-1 + stripe evt-1");
});

test("p1-05: inbox machine — received -> processing -> processed; failed retries", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  await asOrg(ctx.app, orgId, (c) => insertOrg(c, orgId, "inbox-machine"));
  const msgId = randomUUID();
  await asOrg(ctx.app, orgId, async (client) => {
    await client.query("INSERT INTO inbox_messages (id, org_id, provider, message_id, event_type) VALUES ($1, $2, 'cj', 'msg-1', 'order.shipped')", [
      msgId, orgId,
    ]);
  });
  await asOrg(ctx.app, orgId, async (client) => {
    await assert.rejects(
      client.query("UPDATE inbox_messages SET status = 'processed' WHERE id = $1", [msgId]),
      /illegal status transition received -> processed/,
      "received -> processed must fail",
    );
  });
  await asOrg(ctx.app, orgId, async (client) => {
    await client.query("UPDATE inbox_messages SET status = 'processing' WHERE id = $1", [msgId]);
    await client.query("UPDATE inbox_messages SET status = 'failed', last_error = 'timeout' WHERE id = $1", [msgId]);
    await client.query("UPDATE inbox_messages SET status = 'processing' WHERE id = $1", [msgId]);
    await client.query("UPDATE inbox_messages SET status = 'processed', processed_at = now() WHERE id = $1", [msgId]);
    const { rows } = await client.query("SELECT status FROM inbox_messages WHERE id = $1", [msgId]);
    assert.equal(rows[0].status, "processed");
  });
});

test("p1-05: outbox claim — only due pending rows, atomically, with attempts counted", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  await asOrg(ctx.app, orgId, (c) => insertOrg(c, orgId, "outbox-claim"));
  const ids = {};
  await asOrg(ctx.app, orgId, async (client) => {
    const { rows } = await client.query(
      `INSERT INTO outbox_messages (org_id, destination, event_type, idempotency_key) VALUES
        ($1, 'supplier:cj', 'order.placed', 'k-a'),
        ($1, 'supplier:cj', 'order.placed', 'k-b'),
        ($1, 'supplier:cj', 'order.placed', 'k-c')
       RETURNING id, idempotency_key`,
      [orgId],
    );
    for (const r of rows) ids[r.idempotency_key] = r.id;
    // k-c is not due yet (next attempt in the future).
    await client.query("UPDATE outbox_messages SET next_attempt_at = now() + interval '1 hour' WHERE id = $1", [ids["k-c"]]);
    // k-b is due (next attempt in the past).
    await client.query("UPDATE outbox_messages SET next_attempt_at = now() - interval '1 minute' WHERE id = $1", [ids["k-b"]]);
  });
  const claimed = await asOrg(ctx.app, orgId, async (client) => {
    const { rows } = await client.query("SELECT id, idempotency_key, status, attempts FROM claim_outbox_messages(10)");
    return rows;
  });
  assert.equal(claimed.length, 2, "only the two due rows are claimed");
  assert.deepEqual(claimed.map((r) => r.idempotency_key).sort(), ["k-a", "k-b"]);
  for (const row of claimed) {
    assert.equal(row.status, "sending");
    assert.equal(row.attempts, 1, "claim counts the attempt");
  }
  // Nothing left due.
  const claimedAgain = await asOrg(ctx.app, orgId, async (client) => {
    const { rows } = await client.query("SELECT id FROM claim_outbox_messages(10)");
    return rows;
  });
  assert.equal(claimedAgain.length, 0, "second claim finds nothing due");
  // A failed row is NOT claimed until the app resets it to pending.
  await asOrg(ctx.app, orgId, async (client) => {
    await client.query("UPDATE outbox_messages SET status = 'failed', last_error = 'supplier 500' WHERE id = $1", [ids["k-a"]]);
  });
  const claimedFailed = await asOrg(ctx.app, orgId, async (client) => {
    const { rows } = await client.query("SELECT id FROM claim_outbox_messages(10)");
    return rows;
  });
  assert.equal(claimedFailed.length, 0, "failed rows are not claimed");
  await asOrg(ctx.app, orgId, async (client) => {
    await client.query("UPDATE outbox_messages SET status = 'pending' WHERE id = $1", [ids["k-a"]]);
  });
  const claimedRetry = await asOrg(ctx.app, orgId, async (client) => {
    const { rows } = await client.query("SELECT id, attempts FROM claim_outbox_messages(10)");
    return rows;
  });
  assert.equal(claimedRetry.length, 1, "after reset to pending, the row is claimed again");
  assert.equal(claimedRetry[0].attempts, 2, "attempts keep counting across retries");
});

test("p1-05: outbox machine — pending -> sending -> sent; direct pending -> sent fails", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  await asOrg(ctx.app, orgId, (c) => insertOrg(c, orgId, "outbox-machine"));
  const msgId = randomUUID();
  await asOrg(ctx.app, orgId, async (client) => {
    await client.query("INSERT INTO outbox_messages (id, org_id, destination, event_type, idempotency_key) VALUES ($1, $2, 'psp:razorpay', 'payment.capture', 'k-1')", [
      msgId, orgId,
    ]);
  });
  await asOrg(ctx.app, orgId, async (client) => {
    await assert.rejects(
      client.query("UPDATE outbox_messages SET status = 'sent' WHERE id = $1", [msgId]),
      /illegal status transition pending -> sent/,
      "pending -> sent must fail",
    );
  });
  await asOrg(ctx.app, orgId, async (client) => {
    await client.query("UPDATE outbox_messages SET status = 'sending' WHERE id = $1", [msgId]);
    await client.query("UPDATE outbox_messages SET status = 'sent' WHERE id = $1", [msgId]);
    const { rows } = await client.query("SELECT status FROM outbox_messages WHERE id = $1", [msgId]);
    assert.equal(rows[0].status, "sent");
  });
  // Duplicate idempotency key for the same org fails.
  await asOrg(ctx.app, orgId, async (client) => {
    await assert.rejects(
      client.query("INSERT INTO outbox_messages (org_id, destination, event_type, idempotency_key) VALUES ($1, 'psp:razorpay', 'payment.capture', 'k-1')", [orgId]),
      /duplicate key/,
      "same idempotency key twice must fail",
    );
  });
});

test("p1-05: RLS isolation — each org sees only its own journal rows, unset sees nothing", { skip: !hasDb && skipReason }, async () => {
  const orgA = randomUUID();
  const orgB = randomUUID();
  for (const [orgId, slug] of [[orgA, "jorga"], [orgB, "jorgb"]]) {
    await asOrg(ctx.app, orgId, async (client) => {
      await insertOrg(client, orgId, slug);
      await client.query("INSERT INTO audit_events (org_id, actor_type, entity_type, action) VALUES ($1, 'system', 'merchant_orders', 'order.placed')", [orgId]);
      await client.query("INSERT INTO inbox_messages (org_id, provider, message_id, event_type) VALUES ($1, 'razorpay', 'evt-1', 'payment.captured')", [orgId]);
      await client.query("INSERT INTO outbox_messages (org_id, destination, event_type, idempotency_key) VALUES ($1, 'supplier:cj', 'order.placed', 'k-1')", [orgId]);
    });
  }
  for (const orgId of [orgA, orgB]) {
    const counts = await asOrg(ctx.app, orgId, async (client) => {
      const out = {};
      for (const t of TABLES) {
        const { rows } = await client.query(`SELECT COUNT(*)::int AS n FROM ${t}`);
        out[t] = rows[0].n;
      }
      return out;
    });
    for (const t of TABLES) assert.equal(counts[t], 1, `org sees 1 row in ${t}`);
  }
  const none = await asOrg(ctx.app, null, async (client) => {
    const out = {};
    for (const t of TABLES) {
      const { rows } = await client.query(`SELECT COUNT(*)::int AS n FROM ${t}`);
      out[t] = rows[0].n;
    }
    return out;
  });
  for (const t of TABLES) assert.equal(none[t], 0, `unset session must see 0 rows in ${t}`);
});

test("p1-05: Zod rejects bad actor type, missing idempotency key, bad inbox status", { skip: !hasDb && skipReason }, () => {
  assert.equal(
    auditEventInsertSchema.safeParse({ orgId: randomUUID(), actorType: "hacker", entityType: "merchant_orders", action: "order.placed" }).success,
    false,
  );
  assert.equal(outboxMessageInsertSchema.safeParse({ orgId: randomUUID(), destination: "supplier:cj", eventType: "order.placed" }).success, false);
  assert.equal(
    inboxMessageInsertSchema.safeParse({ orgId: randomUUID(), provider: "razorpay", messageId: "evt-1", eventType: "payment.captured", status: "done" }).success,
    false,
  );
  assert.equal(
    auditEventInsertSchema.safeParse({ orgId: randomUUID(), actorType: "system", entityType: "merchant_orders", action: "order.placed" }).success,
    true,
  );
});
