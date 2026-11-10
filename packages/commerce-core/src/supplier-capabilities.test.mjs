import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { setupTestDb, teardownTestDb, asOrg, hasDb, skipReason } from "./db-setup.mjs";
import {
  registerSupplier,
  listSuppliers,
  listSupplierCapabilities,
  walkCapability,
  requireCapability,
  createGatedSupplierAdapter,
} from "./supplier-capabilities.mjs";
import { createSupplierAdapter } from "../../supplier/src/index.mjs";

// Real-Postgres tests for the supplier adapter framework's capability
// matrix (Phase 3 remainder, master plan §7.2/7.3/38). The adapter
// itself runs on the test adapter in packages/supplier — no live
// supplier, no supplier account, no money. The definition of done
// is the gate: no method may be invoked unless its capability is
// verified (sandbox or live) for the account, country and currency.
// Test files run serially (--test-concurrency=1) because every file
// resets the same disposable database.

let ctx;

test.before(async () => {
  if (!hasDb) return;
  ctx = await setupTestDb();
});
test.after(async () => {
  if (ctx) await teardownTestDb(ctx);
});

async function seedSupplier(orgId, name = "Test Supplier", adapter = "test") {
  let supplier;
  await asOrg(ctx.app, orgId, async (c) => {
    await c.query("INSERT INTO organizations (id, slug, name) VALUES ($1, $2, $3)", [orgId, `supplier-${orgId.slice(0, 8)}`, `${name} Org`]);
    supplier = await registerSupplier(c, orgId, { name, adapter });
  });
  return supplier;
}

test("supplier framework: migration 0036 creates supplier_capabilities with RLS forced + 11 new machine rows (state total 841)", { skip: !hasDb && skipReason }, async () => {
  const { rows } = await ctx.app.query(
    "SELECT column_name FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'supplier_capabilities' ORDER BY ordinal_position",
  );
  assert.deepEqual(
    rows.map((r) => r.column_name),
    ["id", "org_id", "supplier_id", "capability", "status", "scope", "proof", "verified_at", "verified_by", "created_at", "updated_at"],
  );
  const { rows: rls } = await ctx.app.query(
    "SELECT relrowsecurity, relforcerowsecurity FROM pg_class WHERE relkind = 'r' AND relname = 'supplier_capabilities'",
  );
  assert.equal(rls[0].relrowsecurity, true, "RLS enabled");
  assert.equal(rls[0].relforcerowsecurity, true, "RLS forced");
  const { rows: [total] } = await ctx.app.query("SELECT COUNT(*)::int AS n FROM state_transitions");
  assert.equal(total.n, 841, "160 + 11 (0036 supplier_capabilities) + 32 (0038 ai manager: 4 agents + 9 opportunities + 7 plans + 6 executions + 3 approvals + 4 alerts) + 5 (0040 ai_experiments) + 6 (0041 ai_workflows) + 7 (0042 ai_launch_flows) + 5 (0043 ai_simulations) + 16 (0044 excel import: 12 import_jobs + 4 import_job_rows) + 10 (0045 self-evaluation: 3 ai_predictions + 7 ai_rule_weights) + 18 (0046 qa: 13 ai_incidents + 5 ai_recoveries) + 5 (0047 truth: 5 ai_reconciliation_runs) = 353 + 8 (0049 multi-store part 2: 4 store_psp_configs + 4 store_policies) + 4 (0050 multi-store part 3: 4 store_marketing_budgets) + 29 (0051 B2B core: 5 companies + 4 price lists + 7 RFQs + 6 quotations + 7 POs) + 18 (0052 D2C extensions: 4 recommendations + 6 bundles + 5 subscriptions + 3 price rules) + 29 (0053 multi-vendor: 5 vendors + 5 vendor offers + 2 vendor commissions + 5 resellers + 5 affiliates + 2 affiliate orders + 5 gift orders) + 3 (0054 strategy engine: 3 strategy_evaluations) + 5 (0055 ux delight: 5 ux_product_videos) + 30 (0056 p1 growth: 30 machine rows across 7 p1 entities) + 28 (0057 p2 growth: 6 brand_checks + 6 supplier_quality + 5 profit_allocations + 4 lab_scenarios + 7 tenants) + 22 (0058 agentic commerce: 7 agent_sessions + 6 checkout_sessions + 4 delegated_tokens + 5 order_webhooks) + 22 (0059 ads hub: 6 provider_configs + 5 feeds + 3 tracking + 4 optimizations + 4 alerts) + 10 (0060 notifications: 4 notifications + 6 notification_providers) + 4 (0061 bi_profit_leaks) + 18 (0062 cx reliability: 8 supplier_disputes + 5 fraud_reviews + 5 dunning_attempts) + 17 (0063 cx experience: 5 loyalty_programs + 4 gift_cards + 5 size_exchanges + 3 creator_content) + 47 (0064 advanced modules: 3 pim_attribute_sets + 4 pim_enrichments + 3 pim_bulk_edits + 5 merch_rules + 7 saas_subscriptions + 7 saas_invoices + 5 saas_kyc_cases + 2 api_keys + 5 merchant_signups + 3 partner_sessions + 3 app_listings) + 40 (0065 bi wave 2: 4 bi_kpi_breaches + 7 bi_lifecycle_stages + 5 bi_lifecycle_actions + 7 bi_incubator_ideas + 6 bi_price_experiments + 7 bi_portfolio_budgets + 4 bi_return_recommendations) + 44 (0066: 4 slo_breaches + 4 drills + 4 cdn_invalidations + 5 mfa + 3 rate_blocks + 5 dsar + 7 consent + 3 retention_runs + 5 a11y + 4 dlq) + 63 (0067: 4 b2b2c_channels + 5 b2b2c_orders + 6 preorder_reservations + 4 digital_deliveries + 4 curated_boxes + 5 live_events + 6 distributor_accounts + 3 b2b_proforma_invoices + 6 b2b_contracts + 6 b2b_collections + 8 b2b_edi_documents + 6 substitute_proposals) + 17 (0068 voice: 13 voice_sessions + 4 voice_suggestions) + 3 (0069 llm brain: 3 brain_cycles) + 3 (0071 owner_conversations) + 13 (0072 whatsapp) + 35 (0073 supplier fallbacks) + 19 (0074: 1 fulfillments + 5 shipment_carriers + 13 shipment_ndr_cases)  + 16 (0075: 5 telegram_bots + 3 telegram_chats + 5 telegram_monitored_channels + 3 telegram_listings) = 841");
  const { rows: edges } = await ctx.app.query(
    "SELECT from_status, to_status FROM state_transitions WHERE entity = 'supplier_capabilities' ORDER BY from_status NULLS FIRST, to_status",
  );
  assert.deepEqual(edges, [
    { from_status: null, to_status: "unverified" },
    { from_status: "failed", to_status: "verified_sandbox" },
    { from_status: "unsupported", to_status: "verified_sandbox" },
    { from_status: "unverified", to_status: "failed" },
    { from_status: "unverified", to_status: "unsupported" },
    { from_status: "unverified", to_status: "verified_sandbox" },
    { from_status: "verified_live", to_status: "failed" },
    { from_status: "verified_live", to_status: "unsupported" },
    { from_status: "verified_sandbox", to_status: "failed" },
    { from_status: "verified_sandbox", to_status: "unsupported" },
    { from_status: "verified_sandbox", to_status: "verified_live" },
  ]);
});

test("supplier framework: registering a supplier seeds all thirteen capabilities as unverified", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const supplier = await seedSupplier(orgId);
  let matrix;
  await asOrg(ctx.app, orgId, async (c) => {
    matrix = await listSupplierCapabilities(c, orgId, supplier.id);
  });
  assert.equal(matrix.length, 13);
  assert.ok(matrix.every((row) => row.status === "unverified"), "every capability starts unverified");
  assert.deepEqual(matrix.map((row) => row.capability).sort(), [
    "availability", "balance", "cancel_order", "create_order", "freight_quote",
    "health", "open_dispute", "order_status", "pay_order", "product",
    "search", "tracking", "variants",
  ]);
  await assert.rejects(
    asOrg(ctx.app, orgId, async (c) => {
      await registerSupplier(c, orgId, { name: "Nope", adapter: "shopify" });
    }),
    (err) => err.code === "unknown_supplier_provider",
  );
});

test("supplier framework: migration 0076 lets a banggood supplier register with 13 unverified capabilities", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const supplier = await seedSupplier(orgId, "Banggood Supplier", "banggood");
  assert.equal(supplier.adapter, "banggood");
  let matrix;
  await asOrg(ctx.app, orgId, async (c) => {
    matrix = await listSupplierCapabilities(c, orgId, supplier.id);
  });
  assert.equal(matrix.length, 13);
  assert.ok(matrix.every((row) => row.status === "unverified"), "every capability starts unverified");
});

test("supplier framework: migration 0077 lets an aliexpress supplier register with 13 unverified capabilities", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const supplier = await seedSupplier(orgId, "AliExpress Supplier", "aliexpress");
  assert.equal(supplier.adapter, "aliexpress");
  let matrix;
  await asOrg(ctx.app, orgId, async (c) => {
    matrix = await listSupplierCapabilities(c, orgId, supplier.id);
  });
  assert.equal(matrix.length, 13);
  assert.ok(matrix.every((row) => row.status === "unverified"), "every capability starts unverified");
});

test("supplier framework: a printify supplier registers with 13 unverified capabilities (no migration needed — 'printify' is already in the 0036 CHECK)", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const supplier = await seedSupplier(orgId, "Printify Supplier", "printify");
  assert.equal(supplier.adapter, "printify");
  let matrix;
  await asOrg(ctx.app, orgId, async (c) => {
    matrix = await listSupplierCapabilities(c, orgId, supplier.id);
  });
  assert.equal(matrix.length, 13);
  assert.ok(matrix.every((row) => row.status === "unverified"), "every capability starts unverified");
});

test("supplier framework: migration 0077 lets a spocket supplier register with 13 unverified capabilities", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const supplier = await seedSupplier(orgId, "Spocket Supplier", "spocket");
  assert.equal(supplier.adapter, "spocket");
  let matrix;
  await asOrg(ctx.app, orgId, async (c) => {
    matrix = await listSupplierCapabilities(c, orgId, supplier.id);
  });
  assert.equal(matrix.length, 13);
  assert.ok(matrix.every((row) => row.status === "unverified"), "every capability starts unverified");
});

test("supplier framework: a doba supplier registers with 13 unverified capabilities (no new migration — 'doba' is already in the 0036 CHECK)", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const supplier = await seedSupplier(orgId, "Doba Supplier", "doba");
  assert.equal(supplier.adapter, "doba");
  let matrix;
  await asOrg(ctx.app, orgId, async (c) => {
    matrix = await listSupplierCapabilities(c, orgId, supplier.id);
  });
  assert.equal(matrix.length, 13);
  assert.ok(matrix.every((row) => row.status === "unverified"), "every capability starts unverified");
});

test("supplier framework: migration 0077 lets a wholesale2b supplier register with 13 unverified capabilities", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const supplier = await seedSupplier(orgId, "Wholesale2B Supplier", "wholesale2b");
  assert.equal(supplier.adapter, "wholesale2b");
  let matrix;
  await asOrg(ctx.app, orgId, async (c) => {
    matrix = await listSupplierCapabilities(c, orgId, supplier.id);
  });
  assert.equal(matrix.length, 13);
  assert.ok(matrix.every((row) => row.status === "unverified"), "every capability starts unverified");
});

test("supplier framework: migration 0077 lets a buy2bee supplier register with 13 unverified capabilities", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const supplier = await seedSupplier(orgId, "Buy2Bee Supplier", "buy2bee");
  assert.equal(supplier.adapter, "buy2bee");
  let matrix;
  await asOrg(ctx.app, orgId, async (c) => {
    matrix = await listSupplierCapabilities(c, orgId, supplier.id);
  });
  assert.equal(matrix.length, 13);
  assert.ok(matrix.every((row) => row.status === "unverified"), "every capability starts unverified");
});

test("supplier framework: migration 0077 lets a topdawg supplier register with 13 unverified capabilities", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const supplier = await seedSupplier(orgId, "TopDawg Supplier", "topdawg");
  assert.equal(supplier.adapter, "topdawg");
  let matrix;
  await asOrg(ctx.app, orgId, async (c) => {
    matrix = await listSupplierCapabilities(c, orgId, supplier.id);
  });
  assert.equal(matrix.length, 13);
  assert.ok(matrix.every((row) => row.status === "unverified"), "every capability starts unverified");
});

test("supplier framework: the machine walks unverified -> sandbox -> live, and refuses a jump to live", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const supplier = await seedSupplier(orgId);
  await assert.rejects(
    asOrg(ctx.app, orgId, async (c) => {
      await walkCapability(c, orgId, { supplierId: supplier.id, capability: "search", to: "verified_live" });
    }),
    (err) => err.code === "invalid_capability_transition",
  );
  let walked;
  await asOrg(ctx.app, orgId, async (c) => {
    walked = await walkCapability(c, orgId, { supplierId: supplier.id, capability: "search", to: "verified_sandbox", proof: "conformance run 1", actorRef: "owner" });
  });
  assert.equal(walked.status, "verified_sandbox");
  assert.equal(walked.unchanged, false);
  let matrix;
  await asOrg(ctx.app, orgId, async (c) => {
    matrix = await listSupplierCapabilities(c, orgId, supplier.id);
  });
  const search = matrix.find((row) => row.capability === "search");
  assert.equal(search.status, "verified_sandbox");
  assert.equal(search.proof, "conformance run 1");
  assert.equal(search.verified_by, "owner");
  assert.ok(search.verified_at !== null);
  await asOrg(ctx.app, orgId, async (c) => {
    walked = await walkCapability(c, orgId, { supplierId: supplier.id, capability: "search", to: "verified_live", scope: { countries: ["US"], currencies: ["USD"] } });
  });
  assert.equal(walked.status, "verified_live");
});

test("supplier framework: the gate refuses unverified, honours scope, and lets a gated adapter through", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const supplier = await seedSupplier(orgId);
  // Nothing verified: the gate refuses.
  await assert.rejects(
    asOrg(ctx.app, orgId, async (c) => {
      await requireCapability(c, orgId, { supplierId: supplier.id, capability: "create_order", country: "US", currency: "USD" });
    }),
    (err) => err.code === "capability_not_verified",
  );
  // Verify create_order for US/USD only.
  await asOrg(ctx.app, orgId, async (c) => {
    await walkCapability(c, orgId, { supplierId: supplier.id, capability: "create_order", to: "verified_sandbox", scope: { countries: ["US"], currencies: ["USD"] } });
    await walkCapability(c, orgId, { supplierId: supplier.id, capability: "health", to: "verified_sandbox" });
  });
  await asOrg(ctx.app, orgId, async (c) => {
    const allowed = await requireCapability(c, orgId, { supplierId: supplier.id, capability: "create_order", country: "US", currency: "USD" });
    assert.equal(allowed.status, "verified_sandbox");
  });
  // Same capability, wrong country: refused.
  await assert.rejects(
    asOrg(ctx.app, orgId, async (c) => {
      await requireCapability(c, orgId, { supplierId: supplier.id, capability: "create_order", country: "GB", currency: "USD" });
    }),
    (err) => err.code === "capability_not_verified",
  );
  // The gated adapter: health passes (verified, no scope), createOrder
  // passes for US, and refuses for GB. All three calls run in the
  // same org transaction the gated adapter was built in.
  const adapter = await createSupplierAdapter("test");
  await asOrg(ctx.app, orgId, async (c) => {
    const gated = createGatedSupplierAdapter(c, orgId, { supplierId: supplier.id, adapter });
    const health = await gated.health({});
    assert.equal(health.ok, true);
    const order = await gated.createOrder({ idempotencyKey: "gate-001", lines: [{ providerVariantId: "TEST-TEE-001-S", quantity: 1 }], destinationCountry: "US", currency: "USD" });
    assert.equal(order.effect, "created");
    await assert.rejects(
      gated.createOrder({ idempotencyKey: "gate-002", lines: [{ providerVariantId: "TEST-TEE-001-S", quantity: 1 }], destinationCountry: "GB", currency: "GBP" }),
      (err) => err.code === "capability_not_verified",
    );
  });
});
