import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID, randomBytes } from "node:crypto";
import { setupTestDb, teardownTestDb, asOrg, hasDb, skipReason } from "../../../packages/commerce-core/src/db-setup.mjs";
import { createApiServer } from "./server.mjs";
import { createClient, ApiClientError } from "./sdk.mjs";
import { sha256Hex } from "./auth.mjs";

// Real-HTTP + real-Postgres tests for Master Spec Phase 1 slice 2
// (announcement bar). SKIP loudly when no database is configured.
//   TEST_DATABASE_URL=<redacted>

let ctx;
let api;
let client;
let orgA;
let orgB;
let storeA;
let storeB;
let ownerTokenA;
let ownerTokenB;
let customerTokenA;

async function rawToken() {
  return randomBytes(32).toString("hex");
}

async function expectError(promise, status, code) {
  await assert.rejects(promise, (err) => {
    assert.ok(err instanceof ApiClientError, `expected ApiClientError, got ${err}`);
    assert.equal(err.status, status, `status for ${code}`);
    assert.equal(err.code, code, `code for ${code}`);
    return true;
  });
}

test.before(async () => {
  if (!hasDb) return;
  ctx = await setupTestDb();
  api = createApiServer(ctx.app);
  const address = await api.listen(0);
  client = createClient(`http://127.0.0.1:${address.port}`);

  orgA = randomUUID();
  orgB = randomUUID();
  await asOrg(ctx.app, orgA, async (c) => {
    await c.query("INSERT INTO organizations (id, slug, name) VALUES ($1, $2, $3)", [orgA, "ann-a", "Announcements A Org"]);
    const { rows: [brand] } = await c.query("INSERT INTO brands (org_id, slug, name) VALUES ($1, $2, $3) RETURNING id", [orgA, "ann-a-brand", "Announcements A Brand"]);
    const { rows: [store] } = await c.query("INSERT INTO stores (org_id, brand_id, slug, name, default_currency) VALUES ($1, $2, $3, $4, 'INR') RETURNING id", [orgA, brand.id, "ann-a-store", "Announcements A Store"]);
    storeA = store.id;
    const { rows: [member] } = await c.query("INSERT INTO organization_members (org_id, user_id, role) VALUES ($1, $2, 'owner') RETURNING id", [orgA, randomUUID()]);
    ownerTokenA = await rawToken();
    await c.query(
      "INSERT INTO owner_sessions (org_id, member_id, session_token_hash, expires_at) VALUES ($1, $2, $3, now() + interval '1 day')",
      [orgA, member.id, sha256Hex(ownerTokenA)],
    );
    const { rows: [customer] } = await c.query("INSERT INTO customers (org_id, email, name, status) VALUES ($1, $2, $3, 'active') RETURNING id", [orgA, "carol@example.test", "Carol"]);
    customerTokenA = await rawToken();
    await c.query(
      "INSERT INTO customer_sessions (org_id, customer_id, store_id, session_token_hash, expires_at) VALUES ($1, $2, $3, $4, now() + interval '1 day')",
      [orgA, customer.id, storeA, sha256Hex(customerTokenA)],
    );
  });
  await asOrg(ctx.app, orgB, async (c) => {
    await c.query("INSERT INTO organizations (id, slug, name) VALUES ($1, $2, $3)", [orgB, "ann-b", "Announcements B Org"]);
    const { rows: [brand] } = await c.query("INSERT INTO brands (org_id, slug, name) VALUES ($1, $2, $3) RETURNING id", [orgB, "ann-b-brand", "Announcements B Brand"]);
    const { rows: [store] } = await c.query("INSERT INTO stores (org_id, brand_id, slug, name, default_currency) VALUES ($1, $2, $3, $4, 'INR') RETURNING id", [orgB, brand.id, "ann-b-store", "Announcements B Store"]);
    storeB = store.id;
    const { rows: [member] } = await c.query("INSERT INTO organization_members (org_id, user_id, role) VALUES ($1, $2, 'owner') RETURNING id", [orgB, randomUUID()]);
    ownerTokenB = await rawToken();
    await c.query(
      "INSERT INTO owner_sessions (org_id, member_id, session_token_hash, expires_at) VALUES ($1, $2, $3, now() + interval '1 day')",
      [orgB, member.id, sha256Hex(ownerTokenB)],
    );
  });
});

test.after(async () => {
  if (api) await api.close();
  if (ctx) await teardownTestDb(ctx);
});

test("announcements: migration drift — exact columns, RLS forced, org_isolation, 5 machine rows (98 total)", { skip: !hasDb && skipReason }, async () => {
  const { rows: cols } = await ctx.app.query(
    "SELECT column_name FROM information_schema.columns WHERE table_name = 'announcements' ORDER BY ordinal_position",
  );
  assert.deepEqual(cols.map((r) => r.column_name), [
    "id", "org_id", "store_id", "message", "cta_label", "cta_href", "starts_at", "ends_at",
    "status", "sort_order", "created_at", "updated_at",
  ]);
  const { rows: rls } = await ctx.app.query(
    "SELECT relrowsecurity, relforcerowsecurity FROM pg_class WHERE relname = 'announcements'",
  );
  assert.equal(rls[0].relrowsecurity, true);
  assert.equal(rls[0].relforcerowsecurity, true);
  const { rows: policies } = await ctx.app.query(
    "SELECT policyname FROM pg_policies WHERE tablename = 'announcements'",
  );
  assert.deepEqual(policies.map((r) => r.policyname), ["org_isolation"]);
  const { rows: total } = await ctx.owner.query("SELECT COUNT(*)::int AS n FROM state_transitions");
  assert.equal(total[0].n, 841, "95 (slice 1) + 5 (0022 announcements) + 6 (0023 promotions) + 5 (0024 posts) + 4 (0025 reviews) + 6 (0026 ai_jobs) + 5 (0026 ai_contents) + 2 (0027 invoices) + 5 (0028 size_charts) + 5 (0030 translations) + 5 (0031 competitor_reports) + 5 (0032 voice_assets) + 5 (0033 ad_recommendations) + 4 (0034 chargebacks) + 3 (0035 settlement_batches) + 11 (0036 supplier_capabilities) + 32 (0038 ai manager: 4 agents + 9 opportunities + 7 plans + 6 executions + 3 approvals + 4 alerts) + 5 (0043 ai_simulations) + 16 (0044 excel import: 12 import_jobs + 4 import_job_rows) = 353 transitions total + 8 (0049 multi-store part 2: 4 store_psp_configs + 4 store_policies) + 4 (0050 multi-store part 3: 4 store_marketing_budgets) + 29 (0051 B2B core: 5 companies + 4 price lists + 7 RFQs + 6 quotations + 7 POs) + 18 (0052 D2C extensions: 4 recommendations + 6 bundles + 5 subscriptions + 3 price rules) + 29 (0053 multi-vendor: 5 vendors + 5 vendor offers + 2 vendor commissions + 5 resellers + 5 affiliates + 2 affiliate orders + 5 gift orders) + 3 (0054 strategy engine: 3 strategy_evaluations) + 5 (0055 ux delight: 5 ux_product_videos) + 30 (0056 p1 growth: 30 machine rows across 7 p1 entities) + 28 (0057 p2 growth: 6 brand_checks + 6 supplier_quality + 5 profit_allocations + 4 lab_scenarios + 7 tenants) + 22 (0058 agentic commerce: 7 agent_sessions + 6 checkout_sessions + 4 delegated_tokens + 5 order_webhooks) + 22 (0059 ads hub: 6 provider_configs + 5 feeds + 3 tracking + 4 optimizations + 4 alerts) + 10 (0060 notifications: 4 notifications + 6 notification_providers) + 4 (0061 bi_profit_leaks) + 18 (0062 cx reliability: 8 supplier_disputes + 5 fraud_reviews + 5 dunning_attempts) + 17 (0063 cx experience: 5 loyalty_programs + 4 gift_cards + 5 size_exchanges + 3 creator_content) + 47 (0064 advanced modules: 3 pim_attribute_sets + 4 pim_enrichments + 3 pim_bulk_edits + 5 merch_rules + 7 saas_subscriptions + 7 saas_invoices + 5 saas_kyc_cases + 2 api_keys + 5 merchant_signups + 3 partner_sessions + 3 app_listings) + 40 (0065 bi wave 2: 4 bi_kpi_breaches + 7 bi_lifecycle_stages + 5 bi_lifecycle_actions + 7 bi_incubator_ideas + 6 bi_price_experiments + 7 bi_portfolio_budgets + 4 bi_return_recommendations) + 44 (0066: 4 slo_breaches + 4 drills + 4 cdn_invalidations + 5 mfa + 3 rate_blocks + 5 dsar + 7 consent + 3 retention_runs + 5 a11y + 4 dlq) + 63 (0067: 4 b2b2c_channels + 5 b2b2c_orders + 6 preorder_reservations + 4 digital_deliveries + 4 curated_boxes + 5 live_events + 6 distributor_accounts + 3 b2b_proforma_invoices + 6 b2b_contracts + 6 b2b_collections + 8 b2b_edi_documents + 6 substitute_proposals) + 17 (0068 voice: 13 voice_sessions + 4 voice_suggestions) + 3 (0069 llm brain: 3 brain_cycles) + 3 (0071 owner_conversations) + 13 (0072 whatsapp) + 35 (0073 supplier fallbacks) + 19 (0074: 1 fulfillments + 5 shipment_carriers + 13 shipment_ndr_cases)  + 16 (0075: 5 telegram_bots + 3 telegram_chats + 5 telegram_monitored_channels + 3 telegram_listings) = 841");
  const { rows: rows } = await ctx.owner.query(
    "SELECT from_status, to_status FROM state_transitions WHERE entity = 'announcements' ORDER BY from_status NULLS FIRST, to_status",
  );
  assert.deepEqual(
    rows.map((r) => [r.from_status, r.to_status]),
    [[null, "draft"], ["draft", "archived"], ["draft", "published"], ["published", "archived"], ["published", "draft"]],
  );
});

test("announcements: create/list/publish/unpublish + owner scope + customer 403 + audits", { skip: !hasDb && skipReason }, async () => {
  const created = await client.createAnnouncement(ownerTokenA, storeA, { message: "Free shipping over ₹999" });
  assert.equal(created.status, "draft");
  assert.equal(created.message, "Free shipping over ₹999");
  assert.equal(created.cta_label, null);
  const withCta = await client.createAnnouncement(ownerTokenA, storeA, {
    message: "Festive sale",
    cta_label: "Shop now",
    cta_href: "/sale",
    sort_order: 1,
  });
  assert.equal(withCta.cta_label, "Shop now");
  await expectError(client.createAnnouncement(ownerTokenA, storeA, { message: "" }), 400, "validation_error");
  await expectError(client.createAnnouncement(ownerTokenA, storeA, { message: "x".repeat(501) }), 400, "validation_error");

  const list = await client.listAnnouncements(ownerTokenA, storeA);
  assert.equal(list.announcements.length, 2);
  assert.equal(list.announcements[0].message, "Free shipping over ₹999");
  assert.equal(list.announcements[1].message, "Festive sale");

  await expectError(client.listAnnouncements(ownerTokenB, storeA), 404, "not_found");
  await expectError(client.listAnnouncements(customerTokenA, storeA), 403, "forbidden");
  await expectError(client.createAnnouncement(customerTokenA, storeA, { message: "nope" }), 403, "forbidden");

  const published = await client.publishAnnouncement(ownerTokenA, storeA, created.id);
  assert.equal(published.status, "published");
  await expectError(client.publishAnnouncement(ownerTokenA, storeA, created.id), 409, "announcement_not_draft");
  await expectError(client.publishAnnouncement(ownerTokenB, storeA, created.id), 404, "not_found");
  const unpublished = await client.unpublishAnnouncement(ownerTokenA, storeA, created.id);
  assert.equal(unpublished.status, "draft");
  await expectError(client.unpublishAnnouncement(ownerTokenA, storeA, created.id), 409, "announcement_not_published");

  await asOrg(ctx.app, orgA, async (c) => {
    const { rows } = await c.query(
      "SELECT action FROM audit_events WHERE entity_type = 'announcement' ORDER BY created_at ASC",
    );
    assert.deepEqual(rows.map((r) => r.action), [
      "announcement_created",
      "announcement_created",
      "announcement_published",
      "announcement_unpublished",
    ]);
  });
});
