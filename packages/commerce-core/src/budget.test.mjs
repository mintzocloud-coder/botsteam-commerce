import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { budgetInsertSchema, budgetReservationInsertSchema, killSwitchInsertSchema } from "./index.mjs";
import { setupTestDb, teardownTestDb, asOrg, hasDb, skipReason } from "./db-setup.mjs";

// Real-Postgres tests for P1-09. SKIP loudly when no database is configured.
//   TEST_DATABASE_URL=postgresql://commerce_test:commerce_test@localhost:5432/commerce_test npm test
// Test files run serially (root test script: --test-concurrency=1) because
// every file resets the same disposable database.

const TABLES = ["budgets", "budget_reservations", "kill_switches"];
const EXPECTED_COLUMNS = {
  budgets: ["id", "org_id", "store_id", "scope", "amount_minor", "currency", "period", "is_active", "created_at", "updated_at"],
  budget_reservations: ["id", "budget_id", "org_id", "reference_type", "reference_id", "amount_minor", "currency", "status", "expires_at", "created_at", "updated_at"],
  kill_switches: ["id", "org_id", "scope", "reason", "engaged_by", "engaged_at", "released_at", "released_by"],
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

async function insertMember(client, orgId, role = "owner") {
  const { rows: [m] } = await client.query(
    "INSERT INTO organization_members (org_id, user_id, role) VALUES ($1, $2, $3) RETURNING id",
    [orgId, randomUUID(), role],
  );
  return m.id;
}

async function insertBudget(client, orgId, fields) {
  const { rows: [b] } = await client.query(
    `INSERT INTO budgets (org_id, scope, amount_minor, currency, period, is_active)
     VALUES ($1, $2, $3, $4, $5, $6) RETURNING id`,
    [orgId, fields.scope ?? "supplier.purchase", fields.amountMinor ?? 100000, fields.currency ?? "USD", fields.period ?? "all_time", fields.isActive ?? true],
  );
  return b.id;
}

async function reserve(client, budgetId, refType, refId, amount, expires = "2999-01-01T00:00:00.000Z") {
  const { rows } = await client.query("SELECT reserve_budget($1, $2, $3, $4, $5) AS id", [budgetId, refType, refId, amount, expires]);
  return rows[0].id;
}

async function available(client, budgetId) {
  const { rows } = await client.query("SELECT budget_available($1) AS n", [budgetId]);
  return Number(rows[0].n);
}

async function evaluate(client, orgId, action, context) {
  const { rows } = await client.query("SELECT * FROM evaluate_policy($1, $2, $3::jsonb)", [orgId, action, JSON.stringify(context ?? {})]);
  return rows[0];
}

test("p1-09: migration creates all tables with the expected columns (drift check)", { skip: !hasDb && skipReason }, async () => {
  const { rows } = await ctx.app.query(
    "SELECT table_name, string_agg(column_name, ',' ORDER BY ordinal_position) AS cols FROM information_schema.columns WHERE table_schema = 'public' AND table_name = ANY($1) GROUP BY table_name",
    [TABLES],
  );
  assert.equal(rows.length, 3, "all 3 tables must exist");
  for (const row of rows) {
    assert.equal(row.cols, EXPECTED_COLUMNS[row.table_name].join(","), `columns of ${row.table_name}`);
  }
});

test("p1-09: RLS is enabled AND forced on all 3 tables", { skip: !hasDb && skipReason }, async () => {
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

test("p1-09: one org_isolation policy per table + reservation machine seeded (841 transitions total)", { skip: !hasDb && skipReason }, async () => {
  const { rows } = await ctx.app.query(
    "SELECT tablename FROM pg_policies WHERE tablename = ANY($1) AND policyname = 'org_isolation'",
    [TABLES],
  );
  assert.equal(rows.length, 3, "org_isolation policy on every table");
  const fn = await ctx.app.query(
    "SELECT proname FROM pg_proc WHERE proname IN ('reserve_budget', 'budget_available', 'consume_reservation', 'release_reservation', 'expire_reservations', 'is_kill_switch_active', 'engage_kill_switch', 'release_kill_switch')",
  );
  assert.equal(fn.rows.length, 8, "budget functions exist");
  // The one-per-(org, store, scope, currency, period) rule is a
  // UNIQUE NULLS NOT DISTINCT index in SQL (Drizzle 0.45.4 cannot
  // express it): two org-wide budgets for the same scope must fail.
  // (Postgres auto-names the index from the columns, so match on
  // the definition, not a chosen name.)
  const uniq = await ctx.app.query(
    "SELECT indexdef FROM pg_indexes WHERE tablename = 'budgets' AND indexdef ILIKE '%UNIQUE%' AND indexdef ILIKE '%NULLS NOT DISTINCT%'",
  );
  assert.equal(uniq.rows.length, 1, "unique budget index exists");
  assert.match(uniq.rows[0].indexdef, /org_id.*store_id.*scope.*currency.*period/, "unique index covers org, store, scope, currency, period");
  const machine = await ctx.app.query(
    "SELECT from_status, to_status FROM state_transitions WHERE entity = 'budget_reservations' ORDER BY to_status",
  );
  assert.deepEqual(
    machine.rows.map((r) => [r.from_status, r.to_status]),
    [["held", "consumed"], ["held", "expired"], ["held", "released"]],
    "reservation machine: held -> consumed | released | expired",
  );
  const total = await ctx.app.query("SELECT COUNT(*)::int AS n FROM state_transitions");
  assert.equal(total.rows[0].n, 841, "58 (P1-04) + 14 (P1-05) + 3 (P1-09) + 2 (P1-10 provider_credentials) + 5 (P2-02 pages) + 4 (P2-11 site_revisions) + 4 (P3-01 payment_intents authorized/captured) + 5 (0021 collections) + 5 (0022 announcements) + 6 (0023 promotions) + 5 (0024 posts) + 4 (0025 reviews) + 6 (0026 ai_jobs) + 5 (0026 ai_contents) + 2 (0027 invoices) + 5 (0028 size_charts) + 5 (0030 translations) + 5 (0031 competitor_reports) + 5 (0032 voice_assets) + 5 (0033 ad_recommendations) + 4 (0034 chargebacks) + 3 (0035 settlement_batches) + 11 (0036 supplier_capabilities) + 32 (0038 ai manager: 4 agents + 9 opportunities + 7 plans + 6 executions + 3 approvals + 4 alerts) + 5 (0043 ai_simulations) + 16 (0044 excel import: 12 import_jobs + 4 import_job_rows) = 353 transitions total + 8 (0049 multi-store part 2: 4 store_psp_configs + 4 store_policies) + 4 (0050 multi-store part 3: 4 store_marketing_budgets) + 29 (0051 B2B core: 5 companies + 4 price lists + 7 RFQs + 6 quotations + 7 POs) + 18 (0052 D2C extensions: 4 recommendations + 6 bundles + 5 subscriptions + 3 price rules) + 29 (0053 multi-vendor: 5 vendors + 5 vendor offers + 2 vendor commissions + 5 resellers + 5 affiliates + 2 affiliate orders + 5 gift orders) + 3 (0054 strategy engine: 3 strategy_evaluations) + 5 (0055 ux delight: 5 ux_product_videos) + 30 (0056 p1 growth: 30 machine rows across 7 p1 entities) + 28 (0057 p2 growth: 6 brand_checks + 6 supplier_quality + 5 profit_allocations + 4 lab_scenarios + 7 tenants) + 22 (0058 agentic commerce: 7 agent_sessions + 6 checkout_sessions + 4 delegated_tokens + 5 order_webhooks) + 22 (0059 ads hub: 6 provider_configs + 5 feeds + 3 tracking + 4 optimizations + 4 alerts) + 10 (0060 notifications: 4 notifications + 6 notification_providers) + 4 (0061 bi_profit_leaks) + 18 (0062 cx reliability: 8 supplier_disputes + 5 fraud_reviews + 5 dunning_attempts) + 17 (0063 cx experience: 5 loyalty_programs + 4 gift_cards + 5 size_exchanges + 3 creator_content) + 47 (0064 advanced modules: 3 pim_attribute_sets + 4 pim_enrichments + 3 pim_bulk_edits + 5 merch_rules + 7 saas_subscriptions + 7 saas_invoices + 5 saas_kyc_cases + 2 api_keys + 5 merchant_signups + 3 partner_sessions + 3 app_listings) + 40 (0065 bi wave 2: 4 bi_kpi_breaches + 7 bi_lifecycle_stages + 5 bi_lifecycle_actions + 7 bi_incubator_ideas + 6 bi_price_experiments + 7 bi_portfolio_budgets + 4 bi_return_recommendations) + 44 (0066: 4 slo_breaches + 4 drills + 4 cdn_invalidations + 5 mfa + 3 rate_blocks + 5 dsar + 7 consent + 3 retention_runs + 5 a11y + 4 dlq) + 63 (0067: 4 b2b2c_channels + 5 b2b2c_orders + 6 preorder_reservations + 4 digital_deliveries + 4 curated_boxes + 5 live_events + 6 distributor_accounts + 3 b2b_proforma_invoices + 6 b2b_contracts + 6 b2b_collections + 8 b2b_edi_documents + 6 substitute_proposals) + 17 (0068 voice: 13 voice_sessions + 4 voice_suggestions) + 3 (0069 llm brain: 3 brain_cycles) + 3 (0071 owner_conversations) + 13 (0072 whatsapp) + 35 (0073 supplier fallbacks) + 19 (0074: 1 fulfillments + 5 shipment_carriers + 13 shipment_ndr_cases)  + 16 (0075: 5 telegram_bots + 3 telegram_chats + 5 telegram_monitored_channels + 3 telegram_listings) = 841");
});

test("p1-09: reserve holds money — available drops, over-reserve fails, duplicate reference fails", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  await asOrg(ctx.app, orgId, (c) => insertOrg(c, orgId, "hold"));
  const budgetId = await asOrg(ctx.app, orgId, (c) => insertBudget(c, orgId, { amountMinor: 100000 }));
  assert.equal(await asOrg(ctx.app, orgId, (c) => available(c, budgetId)), 100000, "fresh budget is fully available");
  await asOrg(ctx.app, orgId, (c) => reserve(c, budgetId, "merchant_orders", randomUUID(), 40000));
  assert.equal(await asOrg(ctx.app, orgId, (c) => available(c, budgetId)), 60000, "held money is no longer available");
  // Over-reserve fails inside its own transaction (a failed statement
  // aborts the transaction, so each attempt gets a fresh one).
  await asOrg(ctx.app, orgId, async (client) => {
    await assert.rejects(reserve(client, budgetId, "merchant_orders", randomUUID(), 70000), /insufficient budget/);
  });
  assert.equal(await asOrg(ctx.app, orgId, (c) => available(c, budgetId)), 60000, "a failed reserve changes nothing");
  const refId = randomUUID();
  await asOrg(ctx.app, orgId, (c) => reserve(c, budgetId, "merchant_orders", refId, 10000));
  await asOrg(ctx.app, orgId, async (client) => {
    await assert.rejects(reserve(client, budgetId, "merchant_orders", refId, 10000), /duplicate key/);
  });
  // Inactive budget cannot be reserved against.
  const deadId = await asOrg(ctx.app, orgId, (c) => insertBudget(c, orgId, { scope: "ads.spend", amountMinor: 50000, isActive: false }));
  await asOrg(ctx.app, orgId, async (client) => {
    await assert.rejects(reserve(client, deadId, "merchant_orders", randomUUID(), 1000), /not active/);
  });
  // No budget row at all = nothing to reserve against.
  await asOrg(ctx.app, orgId, async (client) => {
    await assert.rejects(reserve(client, randomUUID(), "merchant_orders", randomUUID(), 1000), /does not exist/);
  });
});

test("p1-09: consume keeps money spent, release frees it, expiry frees it", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  await asOrg(ctx.app, orgId, (c) => insertOrg(c, orgId, "flow"));
  const budgetId = await asOrg(ctx.app, orgId, (c) => insertBudget(c, orgId, { amountMinor: 100000 }));
  const heldId = await asOrg(ctx.app, orgId, (c) => reserve(c, budgetId, "merchant_orders", randomUUID(), 30000));
  const consumedId = await asOrg(ctx.app, orgId, (c) => reserve(c, budgetId, "merchant_orders", randomUUID(), 20000));
  await asOrg(ctx.app, orgId, async (client) => {
    await client.query("SELECT consume_reservation($1)", [consumedId]);
  });
  assert.equal(await asOrg(ctx.app, orgId, (c) => available(c, budgetId)), 50000, "consumed money stays spent");
  await asOrg(ctx.app, orgId, async (client) => {
    await client.query("SELECT release_reservation($1)", [heldId]);
  });
  assert.equal(await asOrg(ctx.app, orgId, (c) => available(c, budgetId)), 80000, "released money is free again");
  // Illegal transition: a consumed reservation cannot be released.
  await asOrg(ctx.app, orgId, async (client) => {
    await assert.rejects(client.query("SELECT release_reservation($1)", [consumedId]), /illegal status transition/);
  });
  // Expiry: a held reservation past its expiry is swept to 'expired'.
  const expiringId = await asOrg(ctx.app, orgId, (c) => reserve(c, budgetId, "merchant_orders", randomUUID(), 10000, "2999-01-01T00:00:00.000Z"));
  await asOrg(ctx.app, orgId, async (client) => {
    await client.query("UPDATE budget_reservations SET expires_at = now() - interval '1 minute' WHERE id = $1", [expiringId]);
  });
  const swept = await asOrg(ctx.app, orgId, async (client) => {
    const { rows } = await client.query("SELECT expire_reservations() AS n");
    return Number(rows[0].n);
  });
  assert.equal(swept, 1, "one expired reservation swept");
  assert.equal(await asOrg(ctx.app, orgId, (c) => available(c, budgetId)), 80000, "expired money is free again");
  const sweptAgain = await asOrg(ctx.app, orgId, async (client) => {
    const { rows } = await client.query("SELECT expire_reservations() AS n");
    return Number(rows[0].n);
  });
  assert.equal(sweptAgain, 0, "second sweep finds nothing");
});

test("p1-09: kill switch — reserve stops, policy denies, release restores", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  await asOrg(ctx.app, orgId, (c) => insertOrg(c, orgId, "brake"));
  const ownerId = await asOrg(ctx.app, orgId, (c) => insertMember(c, orgId));
  const budgetId = await asOrg(ctx.app, orgId, (c) => insertBudget(c, orgId, { amountMinor: 100000 }));
  await asOrg(ctx.app, orgId, (c) =>
    c.query("INSERT INTO policies (org_id, name, action, effect) VALUES ($1, 'allow-buys', 'supplier.purchase', 'allow')", [orgId]),
  );
  const before = await asOrg(ctx.app, orgId, (c) => evaluate(c, orgId, "supplier.purchase", {}));
  assert.equal(before.decision, "allow", "policy allows before the brake");
  const switchId = await asOrg(ctx.app, orgId, async (client) => {
    const { rows } = await client.query("SELECT engage_kill_switch($1, 'all', 'emergency pause', NULL) AS id", [orgId]);
    return rows[0].id;
  });
  // Reserve stops.
  await asOrg(ctx.app, orgId, async (client) => {
    await assert.rejects(reserve(client, budgetId, "merchant_orders", randomUUID(), 1000), /kill switch active/);
  });
  // The policy engine denies too — the brake beats the allow policy.
  const during = await asOrg(ctx.app, orgId, (c) => evaluate(c, orgId, "supplier.purchase", {}));
  assert.equal(during.decision, "deny");
  assert.equal(during.reason, "kill switch active: all");
  // A second active switch for the same scope fails.
  await asOrg(ctx.app, orgId, async (client) => {
    await assert.rejects(client.query("SELECT engage_kill_switch($1, 'all', 'again', NULL)", [orgId]), /duplicate key/);
  });
  // Release restores everything.
  await asOrg(ctx.app, orgId, async (client) => {
    await client.query("SELECT release_kill_switch($1, $2)", [switchId, ownerId]);
  });
  const after = await asOrg(ctx.app, orgId, (c) => evaluate(c, orgId, "supplier.purchase", {}));
  assert.equal(after.decision, "allow", "policy allows again after release");
  await asOrg(ctx.app, orgId, (c) => reserve(c, budgetId, "merchant_orders", randomUUID(), 1000));
  // Releasing an already-released switch raises.
  await asOrg(ctx.app, orgId, async (client) => {
    await assert.rejects(client.query("SELECT release_kill_switch($1, $2)", [switchId, ownerId]), /already released/);
  });
  // Releasing without naming a member raises (a restart always needs
  // a named human).
  const switch2 = await asOrg(ctx.app, orgId, async (client) => {
    const { rows } = await client.query("SELECT engage_kill_switch($1, 'all', 'second pause', NULL) AS id", [orgId]);
    return rows[0].id;
  });
  await asOrg(ctx.app, orgId, async (client) => {
    await assert.rejects(client.query("SELECT release_kill_switch($1, NULL)", [switch2]), /requires a member id/);
  });
  await asOrg(ctx.app, orgId, async (client) => {
    await client.query("SELECT release_kill_switch($1, $2)", [switch2, ownerId]);
  });
});

test("p1-09: kill switch is scoped — ads paused, supplier buys still flow", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  await asOrg(ctx.app, orgId, (c) => insertOrg(c, orgId, "scoped"));
  const buyBudget = await asOrg(ctx.app, orgId, (c) => insertBudget(c, orgId, { scope: "supplier.purchase", amountMinor: 100000 }));
  const adsBudget = await asOrg(ctx.app, orgId, (c) => insertBudget(c, orgId, { scope: "ads.spend", amountMinor: 50000 }));
  await asOrg(ctx.app, orgId, async (client) => {
    await client.query("SELECT engage_kill_switch($1, 'ads.spend', 'ads review', NULL)", [orgId]);
  });
  await asOrg(ctx.app, orgId, async (client) => {
    await assert.rejects(reserve(client, adsBudget, "merchant_orders", randomUUID(), 1000), /kill switch active/);
  });
  await asOrg(ctx.app, orgId, (c) => reserve(c, buyBudget, "merchant_orders", randomUUID(), 1000));
  const active = await asOrg(ctx.app, orgId, async (client) => {
    const { rows } = await client.query("SELECT is_kill_switch_active($1, 'supplier.purchase') AS a, is_kill_switch_active($1, 'ads.spend') AS b, is_kill_switch_active($1, 'checkout') AS c", [orgId]);
    return rows[0];
  });
  assert.equal(active.a, false);
  assert.equal(active.b, true);
  assert.equal(active.c, false);
});

test("p1-09: RLS isolation — each org sees only its own budgets, reservations, and switches", { skip: !hasDb && skipReason }, async () => {
  const orgA = randomUUID();
  const orgB = randomUUID();
  for (const [orgId, slug] of [[orgA, "bud-a"], [orgB, "bud-b"]]) {
    await asOrg(ctx.app, orgId, (c) => insertOrg(c, orgId, slug));
    const budgetId = await asOrg(ctx.app, orgId, (c) => insertBudget(c, orgId, { amountMinor: 100000 }));
    await asOrg(ctx.app, orgId, (c) => reserve(c, budgetId, "merchant_orders", randomUUID(), 1000));
    await asOrg(ctx.app, orgId, async (client) => {
      await client.query("SELECT engage_kill_switch($1, 'all', 'test', NULL)", [orgId]);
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

test("p1-09: Zod rejects bad periods, negative amounts, and zero reservations", { skip: !hasDb && skipReason }, () => {
  assert.equal(
    budgetInsertSchema.safeParse({ orgId: randomUUID(), scope: "supplier.purchase", amountMinor: 100, currency: "USD", period: "yearly" }).success,
    false,
  );
  assert.equal(
    budgetInsertSchema.safeParse({ orgId: randomUUID(), scope: "supplier.purchase", amountMinor: -1, currency: "USD", period: "daily" }).success,
    false,
  );
  assert.equal(
    budgetReservationInsertSchema.safeParse({
      budgetId: randomUUID(),
      orgId: randomUUID(),
      referenceType: "merchant_orders",
      referenceId: randomUUID(),
      amountMinor: 0,
      currency: "USD",
      expiresAt: "2999-01-01T00:00:00.000Z",
    }).success,
    false,
  );
  assert.equal(killSwitchInsertSchema.safeParse({ orgId: randomUUID(), scope: "all", reason: "" }).success, false);
  assert.equal(
    budgetInsertSchema.safeParse({ orgId: randomUUID(), scope: "supplier.purchase", amountMinor: 0, currency: "USD", period: "daily" }).success,
    true,
    "a zero cap is a meaningful explicitly-blocked budget",
  );
});
