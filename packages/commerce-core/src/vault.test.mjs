import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { providerCredentialInsertSchema, providerErrorMapInsertSchema } from "./index.mjs";
import { setupTestDb, teardownTestDb, asOrg, hasDb, skipReason } from "./db-setup.mjs";

// Real-Postgres tests for P1-10. SKIP loudly when no database is configured.
//   TEST_DATABASE_URL=postgresql://commerce_test:commerce_test@localhost:5432/commerce_test npm test
// Test files run serially (root test script: --test-concurrency=1) because
// every file resets the same disposable database.

const TABLES = ["provider_credentials", "provider_error_map"];
const EXPECTED_COLUMNS = {
  provider_credentials: ["id", "org_id", "supplier_id", "provider", "provider_type", "vault_ref", "label", "environment", "status", "last_rotated_at", "expires_at", "revoked_at", "revoked_by", "created_by", "created_at", "updated_at"],
  provider_error_map: ["id", "provider", "provider_code", "category", "retry_after_seconds", "message_template", "is_active", "created_at", "updated_at"],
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

async function insertSupplier(client, orgId, name = "CJ") {
  const { rows: [s] } = await client.query(
    "INSERT INTO suppliers (org_id, name, adapter) VALUES ($1, $2, 'cj') RETURNING id",
    [orgId, name],
  );
  return s.id;
}

async function insertCredential(client, orgId, fields) {
  const { rows: [c] } = await client.query(
    `INSERT INTO provider_credentials (org_id, supplier_id, provider, provider_type, vault_ref, environment, expires_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id`,
    [
      orgId,
      fields.supplierId ?? null,
      fields.provider ?? "cj",
      fields.providerType ?? "supplier",
      fields.vaultRef ?? "vault://providers/cj-prod",
      fields.environment ?? "production",
      fields.expiresAt ?? null,
    ],
  );
  return c.id;
}

async function mapError(client, provider, code) {
  const { rows } = await client.query("SELECT * FROM map_provider_error($1, $2)", [provider, code]);
  return rows[0];
}

test("p1-10: migration creates all tables with the expected columns (drift check)", { skip: !hasDb && skipReason }, async () => {
  const { rows } = await ctx.app.query(
    "SELECT table_name, string_agg(column_name, ',' ORDER BY ordinal_position) AS cols FROM information_schema.columns WHERE table_schema = 'public' AND table_name = ANY($1) GROUP BY table_name",
    [TABLES],
  );
  assert.equal(rows.length, 2, "both tables must exist");
  for (const row of rows) {
    assert.equal(row.cols, EXPECTED_COLUMNS[row.table_name].join(","), `columns of ${row.table_name}`);
  }
});

test("p1-10: RLS is enabled AND forced on credentials; the error map has no RLS by design", { skip: !hasDb && skipReason }, async () => {
  const { rows } = await ctx.app.query(
    "SELECT relname, relrowsecurity, relforcerowsecurity FROM pg_class WHERE relkind = 'r' AND relname = ANY($1)",
    [TABLES],
  );
  assert.equal(rows.length, 2);
  for (const row of rows) {
    if (row.relname === "provider_error_map") {
      assert.equal(row.relrowsecurity, false, "error map is global config — no RLS by design");
      continue;
    }
    assert.equal(row.relrowsecurity, true, `${row.relname} RLS enabled`);
    assert.equal(row.relforcerowsecurity, true, `${row.relname} RLS forced`);
  }
});

test("p1-10: org_isolation on credentials + credential machine seeded (841 transitions total) + 14 seed mappings", { skip: !hasDb && skipReason }, async () => {
  const { rows } = await ctx.app.query(
    "SELECT tablename FROM pg_policies WHERE tablename = 'provider_credentials' AND policyname = 'org_isolation'",
  );
  assert.equal(rows.length, 1, "org_isolation policy on provider_credentials");
  const fn = await ctx.app.query(
    "SELECT proname FROM pg_proc WHERE proname IN ('revoke_provider_credential', 'expire_provider_credentials', 'map_provider_error')",
  );
  assert.equal(fn.rows.length, 3, "vault functions exist");
  const machine = await ctx.app.query(
    "SELECT from_status, to_status FROM state_transitions WHERE entity = 'provider_credentials' ORDER BY to_status",
  );
  assert.deepEqual(
    machine.rows.map((r) => [r.from_status, r.to_status]),
    [["active", "expired"], ["active", "revoked"]],
    "credential machine: active -> revoked | expired",
  );
  const total = await ctx.app.query("SELECT COUNT(*)::int AS n FROM state_transitions");
  assert.equal(total.rows[0].n, 841, "58 (P1-04) + 14 (P1-05) + 3 (P1-09) + 2 (P1-10 provider_credentials) + 5 (P2-02 pages) + 4 (P2-11 site_revisions) + 4 (P3-01 payment_intents authorized/captured) + 5 (0021 collections) + 5 (0022 announcements) + 6 (0023 promotions) + 5 (0024 posts) + 4 (0025 reviews) + 6 (0026 ai_jobs) + 5 (0026 ai_contents) + 2 (0027 invoices) + 5 (0028 size_charts) + 5 (0030 translations) + 5 (0031 competitor_reports) + 5 (0032 voice_assets) + 5 (0033 ad_recommendations) + 4 (0034 chargebacks) + 3 (0035 settlement_batches) + 11 (0036 supplier_capabilities) + 32 (0038 ai manager: 4 agents + 9 opportunities + 7 plans + 6 executions + 3 approvals + 4 alerts) + 5 (0043 ai_simulations) + 16 (0044 excel import: 12 import_jobs + 4 import_job_rows) = 353 transitions total + 8 (0049 multi-store part 2: 4 store_psp_configs + 4 store_policies) + 4 (0050 multi-store part 3: 4 store_marketing_budgets) + 29 (0051 B2B core: 5 companies + 4 price lists + 7 RFQs + 6 quotations + 7 POs) + 18 (0052 D2C extensions: 4 recommendations + 6 bundles + 5 subscriptions + 3 price rules) + 29 (0053 multi-vendor: 5 vendors + 5 vendor offers + 2 vendor commissions + 5 resellers + 5 affiliates + 2 affiliate orders + 5 gift orders) + 3 (0054 strategy engine: 3 strategy_evaluations) + 5 (0055 ux delight: 5 ux_product_videos) + 30 (0056 p1 growth: 30 machine rows across 7 p1 entities) + 28 (0057 p2 growth: 6 brand_checks + 6 supplier_quality + 5 profit_allocations + 4 lab_scenarios + 7 tenants) + 22 (0058 agentic commerce: 7 agent_sessions + 6 checkout_sessions + 4 delegated_tokens + 5 order_webhooks) + 22 (0059 ads hub: 6 provider_configs + 5 feeds + 3 tracking + 4 optimizations + 4 alerts) + 10 (0060 notifications: 4 notifications + 6 notification_providers) + 4 (0061 bi_profit_leaks) + 18 (0062 cx reliability: 8 supplier_disputes + 5 fraud_reviews + 5 dunning_attempts) + 17 (0063 cx experience: 5 loyalty_programs + 4 gift_cards + 5 size_exchanges + 3 creator_content) + 47 (0064 advanced modules: 3 pim_attribute_sets + 4 pim_enrichments + 3 pim_bulk_edits + 5 merch_rules + 7 saas_subscriptions + 7 saas_invoices + 5 saas_kyc_cases + 2 api_keys + 5 merchant_signups + 3 partner_sessions + 3 app_listings) + 40 (0065 bi wave 2: 4 bi_kpi_breaches + 7 bi_lifecycle_stages + 5 bi_lifecycle_actions + 7 bi_incubator_ideas + 6 bi_price_experiments + 7 bi_portfolio_budgets + 4 bi_return_recommendations) + 44 (0066: 4 slo_breaches + 4 drills + 4 cdn_invalidations + 5 mfa + 3 rate_blocks + 5 dsar + 7 consent + 3 retention_runs + 5 a11y + 4 dlq) + 63 (0067: 4 b2b2c_channels + 5 b2b2c_orders + 6 preorder_reservations + 4 digital_deliveries + 4 curated_boxes + 5 live_events + 6 distributor_accounts + 3 b2b_proforma_invoices + 6 b2b_contracts + 6 b2b_collections + 8 b2b_edi_documents + 6 substitute_proposals) + 17 (0068 voice: 13 voice_sessions + 4 voice_suggestions) + 3 (0069 llm brain: 3 brain_cycles) + 3 (0071 owner_conversations) + 13 (0072 whatsapp) + 35 (0073 supplier fallbacks) + 19 (0074: 1 fulfillments + 5 shipment_carriers + 13 shipment_ndr_cases)  + 16 (0075: 5 telegram_bots + 3 telegram_chats + 5 telegram_monitored_channels + 3 telegram_listings) = 841");
  const seed = await ctx.app.query("SELECT COUNT(*)::int AS n FROM provider_error_map");
  assert.equal(seed.rows[0].n, 14, "14 starter error mappings seeded (UNVERIFIED — see migration header)");
});

test("p1-10: vault-ref fence — a raw secret cannot be inserted; supplier linkage is enforced", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  await asOrg(ctx.app, orgId, (c) => insertOrg(c, orgId, "fence"));
  const supplierId = await asOrg(ctx.app, orgId, (c) => insertSupplier(c, orgId));
  // A raw key is not a vault reference — the CHECK refuses it.
  await asOrg(ctx.app, orgId, async (client) => {
    await assert.rejects(
      client.query(
        "INSERT INTO provider_credentials (org_id, supplier_id, provider, provider_type, vault_ref, environment) VALUES ($1, $2, 'cj', 'supplier', 'sk-live-abc123', 'production')",
        [orgId, supplierId],
      ),
      /violates check constraint/,
      "a raw secret must fail the vault_ref CHECK",
    );
  });
  // A supplier credential without its supplier fails.
  await asOrg(ctx.app, orgId, async (client) => {
    await assert.rejects(
      client.query(
        "INSERT INTO provider_credentials (org_id, provider, provider_type, vault_ref, environment) VALUES ($1, 'cj', 'supplier', 'vault://providers/cj-prod', 'production')",
        [orgId],
      ),
      /violates check constraint/,
      "supplier credential without supplier_id must fail",
    );
  });
  // A PSP credential WITH a supplier fails.
  await asOrg(ctx.app, orgId, async (client) => {
    await assert.rejects(
      client.query(
        "INSERT INTO provider_credentials (org_id, supplier_id, provider, provider_type, vault_ref, environment) VALUES ($1, $2, 'razorpay', 'psp', 'vault://providers/rzp-prod', 'production')",
        [orgId, supplierId],
      ),
      /violates check constraint/,
      "PSP credential with a supplier must fail",
    );
  });
  // The correct shapes pass.
  const cjId = await asOrg(ctx.app, orgId, (c) => insertCredential(c, orgId, { supplierId }));
  const rzpId = await asOrg(ctx.app, orgId, (c) =>
    insertCredential(c, orgId, { supplierId: null, provider: "razorpay", providerType: "psp", vaultRef: "vault://providers/rzp-prod" }),
  );
  assert.notEqual(cjId, rzpId);
  // One credential per (org, provider, type, environment).
  await asOrg(ctx.app, orgId, async (client) => {
    await assert.rejects(insertCredential(client, orgId, { supplierId }), /duplicate key/);
  });
});

test("p1-10: revoke — status flips, revoker recorded, second revoke raises, reactivation is illegal", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  await asOrg(ctx.app, orgId, (c) => insertOrg(c, orgId, "revoke"));
  const ownerId = await asOrg(ctx.app, orgId, (c) => insertMember(c, orgId));
  const supplierId = await asOrg(ctx.app, orgId, (c) => insertSupplier(c, orgId));
  const credId = await asOrg(ctx.app, orgId, (c) => insertCredential(c, orgId, { supplierId }));
  await asOrg(ctx.app, orgId, async (client) => {
    await assert.rejects(client.query("SELECT revoke_provider_credential($1, NULL)", [credId]), /requires a member id/);
  });
  await asOrg(ctx.app, orgId, async (client) => {
    await client.query("SELECT revoke_provider_credential($1, $2)", [credId, ownerId]);
    const { rows } = await client.query("SELECT status, revoked_by FROM provider_credentials WHERE id = $1", [credId]);
    assert.equal(rows[0].status, "revoked");
    assert.equal(rows[0].revoked_by, ownerId);
  });
  await asOrg(ctx.app, orgId, async (client) => {
    await assert.rejects(client.query("SELECT revoke_provider_credential($1, $2)", [credId, ownerId]), /not active/);
  });
  await asOrg(ctx.app, orgId, async (client) => {
    await assert.rejects(client.query("UPDATE provider_credentials SET status = 'active' WHERE id = $1", [credId]), /illegal status transition/);
  });
});

test("p1-10: expiry sweep — past-expiry credentials expire, live ones stay", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  await asOrg(ctx.app, orgId, (c) => insertOrg(c, orgId, "expiry"));
  const supplierId = await asOrg(ctx.app, orgId, (c) => insertSupplier(c, orgId));
  await asOrg(ctx.app, orgId, (c) => insertCredential(c, orgId, { supplierId, expiresAt: "2000-01-01T00:00:00.000Z" }));
  const liveId = await asOrg(ctx.app, orgId, (c) =>
    insertCredential(c, orgId, { supplierId, provider: "doba", vaultRef: "vault://providers/doba-prod", expiresAt: "2999-01-01T00:00:00.000Z" }),
  );
  const swept = await asOrg(ctx.app, orgId, async (client) => {
    const { rows } = await client.query("SELECT expire_provider_credentials() AS n");
    return Number(rows[0].n);
  });
  assert.equal(swept, 1, "one past-expiry credential swept");
  const statuses = await asOrg(ctx.app, orgId, async (client) => {
    const { rows } = await client.query("SELECT provider, status FROM provider_credentials ORDER BY provider");
    return rows;
  });
  assert.deepEqual(
    statuses.map((r) => [r.provider, r.status]),
    [["cj", "expired"], ["doba", "active"]],
  );
  assert.equal(await asOrg(ctx.app, orgId, async (client) => {
    const { rows } = await client.query("SELECT expire_provider_credentials() AS n");
    return Number(rows[0].n);
  }), 0, "second sweep finds nothing");
});

test("p1-10: error mapping — seeded rows map, unknown codes fail closed to blocked", { skip: !hasDb && skipReason }, async () => {
  const stripe = await ctx.app.query("SELECT * FROM map_provider_error('stripe', 'rate_limit')");
  assert.equal(stripe.rows[0].category, "retryable");
  assert.equal(stripe.rows[0].retry_after_seconds, 60);
  const cjTimeout = await ctx.app.query("SELECT * FROM map_provider_error('cj', 'TIMEOUT')");
  assert.equal(cjTimeout.rows[0].category, "uncertain_write");
  assert.equal(cjTimeout.rows[0].retry_after_seconds, null);
  const rzp = await ctx.app.query("SELECT * FROM map_provider_error('razorpay', 'BAD_REQUEST_ERROR')");
  assert.equal(rzp.rows[0].category, "rejected");
  const unknown = await ctx.app.query("SELECT * FROM map_provider_error('printful', 'SOMETHING_NEW')");
  assert.equal(unknown.rows[0].category, "blocked", "unmapped errors fail closed to blocked");
  assert.equal(unknown.rows[0].retry_after_seconds, null);
  // An inactive mapping falls through to the default. (The app role
  // has SELECT only on the map — curate it via the owner pool.)
  await ctx.owner.query("UPDATE provider_error_map SET is_active = false WHERE provider = 'stripe' AND provider_code = 'rate_limit'");
  const inactive = await ctx.app.query("SELECT * FROM map_provider_error('stripe', 'rate_limit')");
  assert.equal(inactive.rows[0].category, "blocked", "inactive mapping does not match");
  await ctx.owner.query("UPDATE provider_error_map SET is_active = true WHERE provider = 'stripe' AND provider_code = 'rate_limit'");
});

test("p1-10: RLS isolation — credentials are per-org; the error map is readable globally", { skip: !hasDb && skipReason }, async () => {
  const orgA = randomUUID();
  const orgB = randomUUID();
  for (const [orgId, slug] of [[orgA, "vault-a"], [orgB, "vault-b"]]) {
    await asOrg(ctx.app, orgId, (c) => insertOrg(c, orgId, slug));
    const supplierId = await asOrg(ctx.app, orgId, (c) => insertSupplier(c, orgId));
    await asOrg(ctx.app, orgId, (c) => insertCredential(c, orgId, { supplierId }));
  }
  for (const orgId of [orgA, orgB]) {
    const n = await asOrg(ctx.app, orgId, async (client) => {
      const { rows } = await client.query("SELECT COUNT(*)::int AS n FROM provider_credentials");
      return rows[0].n;
    });
    assert.equal(n, 1, "org sees only its own credential");
  }
  const none = await asOrg(ctx.app, null, async (client) => {
    const { rows } = await client.query("SELECT COUNT(*)::int AS n FROM provider_credentials");
    return rows[0].n;
  });
  assert.equal(none, 0, "unset session sees no credentials");
  // The error map has no RLS: readable even without an org set.
  const mapCount = await asOrg(ctx.app, null, async (client) => {
    const { rows } = await client.query("SELECT COUNT(*)::int AS n FROM provider_error_map");
    return rows[0].n;
  });
  assert.equal(mapCount, 14, "the error map is visible globally");
});

test("p1-10: Zod rejects raw secrets, bad types, and bad categories", { skip: !hasDb && skipReason }, () => {
  assert.equal(
    providerCredentialInsertSchema.safeParse({ orgId: randomUUID(), provider: "cj", providerType: "supplier", vaultRef: "sk-live-abc", environment: "production" }).success,
    false,
    "vault_ref must start with vault://",
  );
  assert.equal(
    providerCredentialInsertSchema.safeParse({ orgId: randomUUID(), provider: "cj", providerType: "wallet", vaultRef: "vault://providers/cj", environment: "production" }).success,
    false,
  );
  assert.equal(
    providerErrorMapInsertSchema.safeParse({ provider: "cj", providerCode: "X", category: "maybe", messageTemplate: "m" }).success,
    false,
  );
  assert.equal(
    providerErrorMapInsertSchema.safeParse({ provider: "cj", providerCode: "X", category: "retryable", retryAfterSeconds: -5, messageTemplate: "m" }).success,
    false,
  );
  assert.equal(
    providerCredentialInsertSchema.safeParse({ orgId: randomUUID(), provider: "cj", providerType: "supplier", vaultRef: "vault://providers/cj-prod", environment: "production" }).success,
    true,
  );
});
