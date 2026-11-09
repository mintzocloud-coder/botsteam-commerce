// @botsteam-commerce/commerce-core — SaaS subscription billing tests
// (Wave 0064, Blueprint §44/§53).
//
// Quota enforcement on all three creation paths (stores via
// acceptNiche, products via commitImportJob, orders via
// placeOrder), suspension enforcement, usage metering,
// subscriptions + trial expiry, invoices, KYC, and the two new
// scheduler jobs. Real-Postgres tests. SKIP loudly when no
// database is configured.
//   TEST_DATABASE_URL=postgres://commerce_test:commerce_test@localhost:5432/commerce_test_0064_saas npm test -- saas-billing.test.mjs
// Test files run serially because every file resets the same
// disposable database. DO NOT run concurrently with other
// DB-backed suites: setupTestDb drops every table.
import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID, createHash } from "node:crypto";
import { setupTestDb, teardownTestDb, asOrg, hasDb, skipReason } from "./db-setup.mjs";
import { renderXlsxWorkbook } from "./exports.mjs";
import { createImportJob, validateImportJob, commitImportJob } from "./imports.mjs";
import { proposeNiche, acceptNiche } from "./multi-store.mjs";
import { provisionTenant, checkTenantLimit, changeTenantPlan, suspendTenant, cancelTenant, listBillingEvents } from "./p2.mjs";
import { getCheckoutDetail, placeOrder } from "../../../apps/storefront/src/checkout.mjs";
import { SCHEDULER_JOBS, runScheduler, listSchedulerJobs } from "./scheduler.mjs";
import {
  enforceTenantLimit, assertTenantActive,
  recordUsageRollup, listUsageDaily,
  createSaasSubscription, activateSubscription, markPastDue, cancelSaasSubscription, getSaasSubscription, listSubscriptions,
  createInvoice, issueInvoice, recordInvoicePaid, getInvoice, listInvoices,
  createKycCase, requestMoreInfo, approveKyc, rejectKyc, getKycCase,
  runUsageMeteringRollup, runSaasTrialExpiry,
} from "./saas-billing.mjs";

let ctx;
test.before(async () => {
  if (!hasDb) return;
  ctx = await setupTestDb();
});
test.after(async () => {
  if (ctx) await teardownTestDb(ctx);
});

const runAsOrg = (orgId, fn) => asOrg(ctx.app, orgId, fn);
const today = () => new Date().toISOString().slice(0, 10);
const tokenHash = (value) => createHash("sha256").update(value).digest("hex");

async function seedOrg(orgId, slug) {
  return runAsOrg(orgId, async (c) => {
    await c.query("INSERT INTO organizations (id, slug, name) VALUES ($1, $2, $3)", [orgId, slug, `${slug} Org`]);
  });
}

async function seedProvisioner(slug) {
  const orgId = randomUUID();
  await seedOrg(orgId, slug);
  return orgId;
}

async function provisionStarter(slug, provisionerOrgId) {
  return runAsOrg(provisionerOrgId, (c) => provisionTenant(c, {
    slug, name: `${slug} Tenant`, plan: "starter", provisionedByOrgId: provisionerOrgId,
  }));
}

async function seedStore(orgId, slug, currency = "USD", country = "US") {
  return runAsOrg(orgId, async (c) => {
    await c.query("INSERT INTO organizations (id, slug, name) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING", [orgId, slug, `${slug} Org`]);
    const { rows: [brand] } = await c.query("INSERT INTO brands (org_id, slug, name) VALUES ($1, $2, $3) RETURNING id", [orgId, `${slug}-brand`, `${slug} Brand`]);
    const { rows: [store] } = await c.query(
      "INSERT INTO stores (org_id, brand_id, slug, name, default_currency, default_country) VALUES ($1, $2, $3, $4, $5, $6) RETURNING id",
      [orgId, brand.id, `${slug}-store`, `${slug} Store`, currency, country],
    );
    return { store, brand };
  });
}

async function seedProduct(c, storeId, brandId, slug, price = 1999) {
  const { rows: [product] } = await c.query(
    "INSERT INTO products (store_id, brand_id, slug, name, status) VALUES ($1, $2, $3, $4, 'active') RETURNING id",
    [storeId, brandId, slug, slug],
  );
  const { rows: [variant] } = await c.query(
    "INSERT INTO product_variants (product_id, sku, price_minor, currency, status) VALUES ($1, $2, $3, 'USD', 'active') RETURNING id",
    [product.id, slug.toUpperCase(), price],
  );
  return { product, variant };
}

async function seedCheckoutRules(c, orgId, storeId) {
  await c.query("INSERT INTO shipping_rules (org_id, store_id, country, rate_minor, currency) VALUES ($1, $2, 'US', 499, 'USD') ON CONFLICT DO NOTHING", [orgId, storeId]);
  await c.query("INSERT INTO tax_rules (org_id, store_id, country, name, rate_bps, inclusive) VALUES ($1, $2, 'US', 'US Sales Tax', 1000, false) ON CONFLICT DO NOTHING", [orgId, storeId]);
}

async function seedCheckout(c, storeId, variantId, price = 1999) {
  const { rows: [cart] } = await c.query("INSERT INTO carts (store_id, session_token_hash, currency, expires_at) VALUES ($1, $2, 'USD', now() + interval '1 day') RETURNING id", [storeId, tokenHash(`saas-${randomUUID()}`)]);
  const { rows: [quote] } = await c.query("INSERT INTO price_quotes (variant_id, unit_price_minor, currency, valid_until) VALUES ($1, $2, 'USD', now() + interval '1 hour') RETURNING id", [variantId, price]);
  await c.query("INSERT INTO cart_items (cart_id, variant_id, quantity, unit_price_minor, currency) VALUES ($1, $2, 1, $3, 'USD')", [cart.id, variantId, price]);
  const { rows: [session] } = await c.query("INSERT INTO checkout_sessions (cart_id, currency, expires_at) VALUES ($1, 'USD', now() + interval '1 hour') RETURNING id", [cart.id]);
  await c.query("INSERT INTO checkout_lines (checkout_id, variant_id, quote_id, quantity, unit_price_minor, currency) VALUES ($1, $2, $3, 1, $4, 'USD')", [session.id, variantId, quote.id, price]);
  return session.id;
}

const ORDER_VALUES = {
  name: "Asha Patel", email: "asha@example.test", phone: "9876543210",
  line1: "12 MG Road", line2: "", city: "Surat", state: "Gujarat",
  postalCode: "395001", country: "US",
};

const EVIDENCE = { competitorCount: 3, demandIndex: 70, avgMarginBps: 2500, saturationIndex: 40 };

const SAAS_TABLES = ["saas_subscriptions", "saas_invoices", "saas_usage_daily", "saas_kyc_cases"];
const SAAS_COLUMNS = {
  saas_subscriptions: "id,org_id,tenant_id,plan,status,price_minor,currency,trial_ends_at,current_period_start,current_period_end,provider,provider_ref,cancelled_at,created_at,updated_at",
  saas_invoices: "id,org_id,tenant_id,subscription_id,number,amount_minor,currency,status,period_start,period_end,due_at,paid_at,created_at,updated_at",
  saas_usage_daily: "id,org_id,tenant_id,usage_date,stores_count,products_count,orders_count,api_calls,created_at,updated_at",
  saas_kyc_cases: "id,org_id,tenant_id,business_name,country,tax_id_ref,document_refs,status,reviewed_by,review_note,created_at,updated_at",
};

test("saas: migration 0064 creates the 4 billing tables with RLS forced + org_isolation + state total 841", { skip: !hasDb && skipReason }, async () => {
  const { rows } = await ctx.app.query(
    "SELECT table_name, string_agg(column_name, ',' ORDER BY ordinal_position) AS cols FROM information_schema.columns WHERE table_schema = 'public' AND table_name = ANY($1) GROUP BY table_name",
    [SAAS_TABLES],
  );
  assert.equal(rows.length, 4, "all 4 SaaS tables must exist");
  for (const row of rows) assert.equal(row.cols, SAAS_COLUMNS[row.table_name], `columns of ${row.table_name}`);
  const rls = await ctx.app.query(
    "SELECT relname, relrowsecurity, relforcerowsecurity FROM pg_class WHERE relkind = 'r' AND relname = ANY($1)",
    [SAAS_TABLES],
  );
  assert.equal(rls.rows.length, 4);
  for (const row of rls.rows) {
    assert.equal(row.relrowsecurity, true, `${row.relname} RLS enabled`);
    assert.equal(row.relforcerowsecurity, true, `${row.relname} RLS forced`);
  }
  const policies = await ctx.app.query(
    "SELECT tablename FROM pg_policies WHERE tablename = ANY($1) AND policyname = 'org_isolation'",
    [SAAS_TABLES],
  );
  assert.equal(policies.rows.length, 4, "org_isolation policy on every table");
  const counts = await ctx.app.query(
    "SELECT entity, COUNT(*)::int AS n FROM state_transitions WHERE entity = ANY($1) GROUP BY entity",
    [SAAS_TABLES],
  );
  const byEntity = Object.fromEntries(SAAS_TABLES.map((t) => [t, 0]));
  for (const r of counts.rows) byEntity[r.entity] = r.n;
  assert.deepEqual(byEntity, { saas_subscriptions: 7, saas_invoices: 7, saas_usage_daily: 0, saas_kyc_cases: 5 }, "7 subscription + 7 invoice + 5 KYC machine rows (usage rows are facts, not a machine)");
  const total = await ctx.app.query("SELECT COUNT(*)::int AS n FROM state_transitions");
  assert.equal(total.rows[0].n, 841, "541 + 47 (0064 advanced modules: 3 pim_attribute_sets + 4 pim_enrichments + 3 pim_bulk_edits + 5 merch_rules + 7 saas_subscriptions + 7 saas_invoices + 5 saas_kyc_cases + 2 api_keys + 5 merchant_signups + 3 partner_sessions + 3 app_listings) + 40 (0065 bi wave 2: 4 bi_kpi_breaches + 7 bi_lifecycle_stages + 5 bi_lifecycle_actions + 7 bi_incubator_ideas + 6 bi_price_experiments + 7 bi_portfolio_budgets + 4 bi_return_recommendations) + 44 (0066: 4 slo_breaches + 4 drills + 4 cdn_invalidations + 5 mfa + 3 rate_blocks + 5 dsar + 7 consent + 3 retention_runs + 5 a11y + 4 dlq) + 63 (0067: 4 b2b2c_channels + 5 b2b2c_orders + 6 preorder_reservations + 4 digital_deliveries + 4 curated_boxes + 5 live_events + 6 distributor_accounts + 3 b2b_proforma_invoices + 6 b2b_contracts + 6 b2b_collections + 8 b2b_edi_documents + 6 substitute_proposals) + 17 (0068 voice: 13 voice_sessions + 4 voice_suggestions) + 3 (0069 llm brain: 3 brain_cycles) + 3 (0071 owner_conversations) + 13 (0072 whatsapp) + 35 (0073 supplier fallbacks) + 19 (0074: 1 fulfillments + 5 shipment_carriers + 13 shipment_ndr_cases)  + 16 (0075: 5 telegram_bots + 3 telegram_chats + 5 telegram_monitored_channels + 3 telegram_listings) = 841");
  const limitsCols = await ctx.app.query(
    "SELECT column_name FROM information_schema.columns WHERE table_name = 'p2_tenant_limits' AND column_name IN ('max_api_keys', 'max_api_calls_day')",
  );
  assert.equal(limitsCols.rows.length, 2, "p2_tenant_limits carries the API entitlement columns");
});

test("saas: plan entitlements land in p2_tenant_limits at provision and follow plan changes", { skip: !hasDb && skipReason }, async () => {
  const provisioner = await seedProvisioner("saas-plan");
  const { tenant, orgId } = await provisionStarter("saas-plan-tenant", provisioner);
  const limits = await runAsOrg(orgId, async (c) => (await c.query("SELECT max_api_keys, max_api_calls_day, max_stores FROM p2_tenant_limits WHERE tenant_id = $1", [tenant.id])).rows[0]);
  assert.deepEqual(limits, { max_api_keys: 5, max_api_calls_day: 10000, max_stores: 1 }, "starter entitlements");
  await runAsOrg(orgId, async (c) => {
    await changeTenantPlan(c, orgId, { tenantId: tenant.id, plan: "growth" });
    const growth = (await c.query("SELECT max_api_keys, max_api_calls_day, max_stores FROM p2_tenant_limits WHERE tenant_id = $1", [tenant.id])).rows[0];
    assert.deepEqual(growth, { max_api_keys: 20, max_api_calls_day: 100000, max_stores: 5 }, "growth entitlements");
    await changeTenantPlan(c, orgId, { tenantId: tenant.id, plan: "scale" });
    const scale = (await c.query("SELECT max_api_keys, max_api_calls_day, max_stores FROM p2_tenant_limits WHERE tenant_id = $1", [tenant.id])).rows[0];
    assert.deepEqual(scale, { max_api_keys: 100, max_api_calls_day: 1000000, max_stores: 25 }, "scale entitlements");
  });
});

test("saas: enforceTenantLimit passes non-tenants, allows under-quota, refuses over-quota by name", { skip: !hasDb && skipReason }, async () => {
  const plainOrg = randomUUID();
  await seedOrg(plainOrg, "saas-nontenant");
  const plain = await runAsOrg(plainOrg, (c) => enforceTenantLimit(c, plainOrg, "stores"));
  assert.deepEqual(plain, { enforced: false, reason: "not_a_tenant" }, "a non-tenant org is never enforced");
  const provisioner = await seedProvisioner("saas-enforce");
  const { tenant, orgId } = await provisionStarter("saas-enforce-tenant", provisioner);
  const under = await runAsOrg(orgId, (c) => enforceTenantLimit(c, orgId, "products"));
  assert.equal(under.enforced, true, "under quota");
  assert.equal(under.current, 0, "no products yet");
  assert.equal(under.limit, 100, "starter product limit");
  // Bulk check: 1 product now, 100 more would breach.
  await assert.rejects(
    runAsOrg(orgId, (c) => enforceTenantLimit(c, orgId, "products", { additional: 101 })),
    (err) => err.code === "tenant_limit_exceeded" && /current 0/.test(err.message) && /limit 100/.test(err.message),
    "current + limit are in the refusal message",
  );
  // The limit_hit hook is recorded when the refusal is caught
  // inside the transaction (an uncaught throw rolls it back).
  await runAsOrg(orgId, async (c) => {
    try {
      await enforceTenantLimit(c, orgId, "products", { additional: 101 });
      assert.fail("should have thrown");
    } catch (err) {
      assert.equal(err.code, "tenant_limit_exceeded");
    }
    const events = await listBillingEvents(c, orgId, {});
    assert.ok(events.some((e) => e.event === "limit_hit" && e.payload.kind === "products"), "the refusal is a billing hook");
  });
  void tenant;
});

test("saas: store quota refuses a second store via acceptNiche; a non-tenant org is unaffected", { skip: !hasDb && skipReason }, async () => {
  const provisioner = await seedProvisioner("saas-stores");
  const { tenant, orgId } = await provisionStarter("saas-stores-tenant", provisioner);
  const nicheId = await runAsOrg(orgId, async (c) => (await proposeNiche(c, orgId, { name: "Saas Second Store", category: "home", evidence: EVIDENCE })).id);
  await assert.rejects(
    runAsOrg(orgId, (c) => acceptNiche(c, orgId, nicheId, {})),
    (err) => err.code === "tenant_limit_exceeded",
    "starter allows 1 store and already has it",
  );
  // The refused niche is still proposed: growing the plan unblocks it.
  await runAsOrg(orgId, async (c) => {
    await changeTenantPlan(c, orgId, { tenantId: tenant.id, plan: "growth" });
    const { store } = await acceptNiche(c, orgId, nicheId, {});
    assert.ok(store.id, "growth allows the second store");
    const check = await checkTenantLimit(c, orgId, { kind: "stores" });
    assert.deepEqual(check, { kind: "stores", current: 2, limit: 5, allowed: true, remaining: 3 });
  });
  const plainOrg = randomUUID();
  const { store } = await seedStore(plainOrg, "saas-stores-plain");
  void store;
  const plainNiche = await runAsOrg(plainOrg, async (c) => (await proposeNiche(c, plainOrg, { name: "Plain Second Store", category: "home", evidence: EVIDENCE })).id);
  const accepted = await runAsOrg(plainOrg, (c) => acceptNiche(c, plainOrg, plainNiche, {}));
  assert.ok(accepted.store.id, "a non-tenant org accepts a second store freely");
});

test("saas: product quota refuses an over-quota import commit; a non-tenant import commits", { skip: !hasDb && skipReason }, async () => {
  const provisioner = await seedProvisioner("saas-products");
  const { orgId, storeId } = await provisionStarter("saas-products-tenant", provisioner);
  await runAsOrg(orgId, async (c) => {
    await c.query("UPDATE p2_tenant_limits SET max_products = 1 WHERE org_id = $1", [orgId]);
  });
  const workbook = renderXlsxWorkbook([
    { name: "Products", columns: ["handle", "title", "brand", "status"], rows: [
      { handle: "quota-tee", title: "Quota Tee", brand: "Acme", status: "active" },
      { handle: "quota-hoodie", title: "Quota Hoodie", brand: "Acme", status: "active" },
    ] },
  ]);
  const { job } = await runAsOrg(orgId, async (c) => {
    const created = await createImportJob(c, orgId, { storeId, kind: "upsert", filename: "catalog.xlsx", contentType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", fileBytes: workbook });
    return validateImportJob(c, orgId, created.id);
  });
  assert.equal(job.status, "awaiting_approval");
  await assert.rejects(
    runAsOrg(orgId, (c) => commitImportJob(c, orgId, job.id)),
    (err) => err.code === "tenant_limit_exceeded",
    "two new products over a limit of 1 refuse the commit",
  );
  const after = await runAsOrg(orgId, async (c) => {
    const { rows: [j] } = await c.query("SELECT status FROM import_jobs WHERE id = $1", [job.id]);
    const { rows: [{ n }] } = await c.query("SELECT COUNT(*)::int AS n FROM products");
    return { status: j.status, products: n };
  });
  assert.equal(after.status, "awaiting_approval", "the refused commit is rolled back whole — the job stays reviewable, not left committing");
  assert.equal(after.products, 0, "a refused commit writes no products");
  // Non-tenant: the same file commits.
  const plainOrg = randomUUID();
  const { store } = await seedStore(plainOrg, "saas-products-plain");
  const plainJob = await runAsOrg(plainOrg, async (c) => {
    const created = await createImportJob(c, plainOrg, { storeId: store.id, kind: "upsert", filename: "catalog.xlsx", contentType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", fileBytes: workbook });
    return validateImportJob(c, plainOrg, created.id);
  });
  const committed = await runAsOrg(plainOrg, (c) => commitImportJob(c, plainOrg, plainJob.job.id));
  assert.equal(committed.job.status, "done", "a non-tenant import commits");
});

test("saas: order quota refuses a second monthly order via placeOrder; a non-tenant order places", { skip: !hasDb && skipReason }, async () => {
  const provisioner = await seedProvisioner("saas-orders");
  const { orgId, storeId } = await provisionStarter("saas-orders-tenant", provisioner);
  const { brandId, variantId } = await runAsOrg(orgId, async (c) => {
    const { rows: [brand] } = await c.query("SELECT id FROM brands WHERE org_id = $1", [orgId]);
    const { variant } = await seedProduct(c, storeId, brand.id, "saas-widget", 1999);
    await seedCheckoutRules(c, orgId, storeId);
    return { brandId: brand.id, variantId: variant.id };
  });
  void brandId;
  await runAsOrg(orgId, async (c) => {
    await c.query("UPDATE p2_tenant_limits SET max_orders_month = 1 WHERE org_id = $1", [orgId]);
  });
  const place = async () => runAsOrg(orgId, async (c) => {
    const checkoutId = await seedCheckout(c, storeId, variantId);
    const detail = await getCheckoutDetail(c, storeId, checkoutId);
    return placeOrder(c, orgId, detail, ORDER_VALUES);
  });
  const first = await place();
  assert.ok(first.order.id, "the first order of the month places");
  await assert.rejects(place(), (err) => err.code === "tenant_limit_exceeded", "the second order of the month refuses");
  // Non-tenant: places freely.
  const plainOrg = randomUUID();
  const { store } = await seedStore(plainOrg, "saas-orders-plain");
  const plainVariant = await runAsOrg(plainOrg, async (c) => {
    const { rows: [brand] } = await c.query("SELECT id FROM brands WHERE org_id = $1", [plainOrg]);
    const { variant } = await seedProduct(c, store.id, brand.id, "plain-widget", 1999);
    await seedCheckoutRules(c, plainOrg, store.id);
    return variant;
  });
  const placed = await runAsOrg(plainOrg, async (c) => {
    const checkoutId = await seedCheckout(c, store.id, plainVariant.id);
    const detail = await getCheckoutDetail(c, store.id, checkoutId);
    return placeOrder(c, plainOrg, detail, ORDER_VALUES);
  });
  assert.ok(placed.order.id, "a non-tenant order places");
});

test("saas: assertTenantActive throws for suspended/cancelled tenants and passes everyone else", { skip: !hasDb && skipReason }, async () => {
  const plainOrg = randomUUID();
  await seedOrg(plainOrg, "saas-active-plain");
  assert.deepEqual(await runAsOrg(plainOrg, (c) => assertTenantActive(c, plainOrg)), { enforced: false }, "a non-tenant passes");
  const provisioner = await seedProvisioner("saas-active");
  const { tenant, orgId } = await provisionStarter("saas-active-tenant", provisioner);
  const active = await runAsOrg(orgId, (c) => assertTenantActive(c, orgId));
  assert.equal(active.enforced, true, "an active tenant is enforced");
  assert.equal(active.status, "active");
  assert.equal(active.tenantId, tenant.id);
  await runAsOrg(orgId, async (c) => {
    await suspendTenant(c, orgId, { tenantId: tenant.id });
    await assert.rejects(assertTenantActive(c, orgId), (err) => err.code === "tenant_suspended", "suspended throws");
    await cancelTenant(c, orgId, { tenantId: tenant.id });
    await assert.rejects(assertTenantActive(c, orgId), (err) => err.code === "tenant_cancelled", "cancelled throws");
  });
});

test("saas: metering rollup counts live rows and reads api_calls from api_key_usage_daily", { skip: !hasDb && skipReason }, async () => {
  const plainOrg = randomUUID();
  await seedOrg(plainOrg, "saas-meter-plain");
  assert.deepEqual(await runAsOrg(plainOrg, (c) => recordUsageRollup(c, plainOrg, { date: today() })), { enforced: false, reason: "not_a_tenant" }, "a non-tenant is skipped");
  const provisioner = await seedProvisioner("saas-meter");
  const { orgId, storeId } = await provisionStarter("saas-meter-tenant", provisioner);
  const { variantId } = await runAsOrg(orgId, async (c) => {
    const { rows: [brand] } = await c.query("SELECT id FROM brands WHERE org_id = $1", [orgId]);
    await seedProduct(c, storeId, brand.id, "meter-one", 1999);
    await seedProduct(c, storeId, brand.id, "meter-two", 2999);
    const { variant } = await seedProduct(c, storeId, brand.id, "meter-three", 999);
    await seedCheckoutRules(c, orgId, storeId);
    // Two API keys with usage today: 7 + 5 calls.
    for (const [prefix, calls] of [["aaaabbbb", 7], ["ccccdddd", 5]]) {
      const { rows: [key] } = await c.query(
        "INSERT INTO api_keys (org_id, name, key_hash, key_prefix, scopes) VALUES ($1, $2, $3, $4, '[]'::jsonb) RETURNING id",
        [orgId, `key-${prefix}`, tokenHash(`key-${prefix}`), prefix],
      );
      await c.query("INSERT INTO api_key_usage_daily (org_id, api_key_id, usage_date, calls) VALUES ($1, $2, $3, $4)", [orgId, key.id, today(), calls]);
    }
    return { variantId: variant.id };
  });
  await runAsOrg(orgId, async (c) => {
    const checkoutId = await seedCheckout(c, storeId, variantId);
    const detail = await getCheckoutDetail(c, storeId, checkoutId);
    await placeOrder(c, orgId, detail, ORDER_VALUES);
  });
  const row = await runAsOrg(orgId, (c) => recordUsageRollup(c, orgId, { date: today() }));
  assert.equal(row.stores_count, 1, "one store");
  assert.equal(row.products_count, 3, "three products");
  assert.equal(row.orders_count, 1, "one non-cancelled order this month");
  assert.equal(row.api_calls, 12, "7 + 5 API calls read from api_key_usage_daily");
  const again = await runAsOrg(orgId, (c) => recordUsageRollup(c, orgId, { date: today() }));
  assert.equal(again.id, row.id, "the same date upserts one row");
  const listed = await runAsOrg(orgId, (c) => listUsageDaily(c, orgId, { from: today(), to: today() }));
  assert.equal(listed.length, 1, "listed in range");
  assert.equal(listed[0].api_calls, 12);
  const empty = await runAsOrg(orgId, (c) => listUsageDaily(c, orgId, { from: "2000-01-01", to: "2000-01-02" }));
  assert.equal(empty.length, 0, "no rows outside the range");
});

test("saas: subscription lifecycle — trial, no-trial needs a payment method, past_due, cancel", { skip: !hasDb && skipReason }, async () => {
  const provisioner = await seedProvisioner("saas-subs");
  const { tenant, orgId } = await provisionStarter("saas-subs-tenant", provisioner);
  const trialing = await runAsOrg(orgId, (c) => createSaasSubscription(c, orgId, { tenantId: tenant.id, plan: "starter", trialDays: 14, priceMinor: 99900 }));
  assert.equal(trialing.status, "trialing", "a trial starts trialing");
  assert.equal(trialing.provider, "test", "provider is always test");
  assert.ok(trialing.trial_ends_at, "trial end set");
  const trialDays = Math.round((new Date(trialing.trial_ends_at).getTime() - new Date(trialing.created_at).getTime()) / 86400000);
  assert.equal(trialDays, 14, "14-day trial");
  await assert.rejects(
    runAsOrg(orgId, (c) => createSaasSubscription(c, orgId, { tenantId: tenant.id, plan: "starter", trialDays: 0, priceMinor: 99900 })),
    (err) => err.code === "subscription_needs_payment_method",
    "no trial and no payment method refuses",
  );
  await assert.rejects(
    runAsOrg(orgId, (c) => createSaasSubscription(c, orgId, { tenantId: tenant.id, plan: "starter", trialDays: 0, priceMinor: 99900, providerRef: "https://example.test/card" })),
    (err) => err.code === "subscription_bad_provider_ref",
    "a provider ref must be vault://",
  );
  const active = await runAsOrg(orgId, (c) => createSaasSubscription(c, orgId, { tenantId: tenant.id, plan: "growth", trialDays: 0, priceMinor: 499900, providerRef: "vault://saas/card-1" }));
  assert.equal(active.status, "active", "no trial + a vault ref activates at once");
  const pastDue = await runAsOrg(orgId, (c) => markPastDue(c, orgId, { subscriptionId: active.id }));
  assert.equal(pastDue.status, "past_due");
  const reactivated = await runAsOrg(orgId, (c) => activateSubscription(c, orgId, { subscriptionId: active.id }));
  assert.equal(reactivated.status, "active", "past_due -> active");
  const cancelled = await runAsOrg(orgId, (c) => cancelSaasSubscription(c, orgId, { subscriptionId: active.id, reason: "owner request" }));
  assert.equal(cancelled.status, "cancelled");
  assert.ok(cancelled.cancelled_at, "cancelled_at stamped");
  await assert.rejects(
    runAsOrg(orgId, (c) => markPastDue(c, orgId, { subscriptionId: trialing.id })),
    (err) => err.code === "invalid_transition",
    "a trialing subscription cannot go past_due directly",
  );
  const listed = await runAsOrg(orgId, (c) => listSubscriptions(c, orgId, { tenantId: tenant.id }));
  assert.equal(listed.length, 2, "both subscriptions listed");
  const fetched = await runAsOrg(orgId, (c) => getSaasSubscription(c, orgId, trialing.id));
  assert.equal(fetched.plan, "starter");
});

test("saas: invoices — draft, issue, paid only by explicit confirmation with a test ref", { skip: !hasDb && skipReason }, async () => {
  const provisioner = await seedProvisioner("saas-inv");
  const { tenant, orgId } = await provisionStarter("saas-inv-tenant", provisioner);
  const sub = await runAsOrg(orgId, (c) => createSaasSubscription(c, orgId, { tenantId: tenant.id, plan: "starter", trialDays: 0, priceMinor: 99900, providerRef: "vault://saas/card-1" }));
  const invoice = await runAsOrg(orgId, (c) => createInvoice(c, orgId, { tenantId: tenant.id, subscriptionId: sub.id, amountMinor: 99900, currency: "USD", periodStart: today(), periodEnd: today(), dueAt: new Date().toISOString() }));
  assert.equal(invoice.status, "draft", "born draft");
  assert.match(invoice.number, /^INV-\d{6}$/, "sequence number");
  await assert.rejects(
    runAsOrg(orgId, (c) => recordInvoicePaid(c, orgId, { invoiceId: invoice.id, providerRef: "vault://saas/card-1" })),
    (err) => err.code === "invalid_transition",
    "a draft invoice cannot be paid before it is issued",
  );
  const issued = await runAsOrg(orgId, (c) => issueInvoice(c, orgId, { invoiceId: invoice.id }));
  assert.equal(issued.status, "issued");
  await assert.rejects(
    runAsOrg(orgId, (c) => recordInvoicePaid(c, orgId, { invoiceId: invoice.id })),
    (err) => err.code === "invoice_paid_needs_provider_ref",
    "paid needs an explicit test-provider reference — no silent payment",
  );
  await assert.rejects(
    runAsOrg(orgId, (c) => recordInvoicePaid(c, orgId, { invoiceId: invoice.id, providerRef: "card_1234" })),
    (err) => err.code === "invoice_paid_needs_provider_ref",
    "a bare card id is not a test-provider reference",
  );
  const paid = await runAsOrg(orgId, (c) => recordInvoicePaid(c, orgId, { invoiceId: invoice.id, providerRef: "test_pi_abc123", confirmedBy: "owner-1" }));
  assert.equal(paid.status, "paid");
  assert.ok(paid.paid_at, "paid_at stamped");
  const audit = await runAsOrg(orgId, async (c) => (await c.query("SELECT action, details FROM audit_events WHERE entity_type = 'saas_invoices' AND entity_id = $1", [invoice.id])).rows);
  assert.equal(audit.length, 1, "the confirmation is audited");
  assert.equal(audit[0].action, "saas_invoice_paid");
  assert.equal(audit[0].details.providerRef, "test_pi_abc123", "the reference is kept in the audit row");
  const listed = await runAsOrg(orgId, (c) => listInvoices(c, orgId, { tenantId: tenant.id, status: "paid" }));
  assert.equal(listed.length, 1);
  assert.equal((await runAsOrg(orgId, (c) => getInvoice(c, orgId, invoice.id))).number, invoice.number);
});

test("saas: KYC — vault-only refs, more_info loop, approve and reject", { skip: !hasDb && skipReason }, async () => {
  const provisioner = await seedProvisioner("saas-kyc");
  const { tenant, orgId } = await provisionStarter("saas-kyc-tenant", provisioner);
  await assert.rejects(
    runAsOrg(orgId, (c) => createKycCase(c, orgId, { tenantId: tenant.id, businessName: "Acme LLC", country: "US", taxIdRef: "12-3456789", documentRefs: [] })),
    (err) => err.code === "kyc_ref_must_be_vault",
    "a plaintext tax id is refused",
  );
  await assert.rejects(
    runAsOrg(orgId, (c) => createKycCase(c, orgId, { tenantId: tenant.id, businessName: "Acme LLC", country: "US", taxIdRef: "vault://kyc/tax-1", documentRefs: ["https://example.test/passport.pdf"] })),
    (err) => err.code === "kyc_ref_must_be_vault",
    "a plaintext document ref is refused",
  );
  const kyc = await runAsOrg(orgId, (c) => createKycCase(c, orgId, { tenantId: tenant.id, businessName: "Acme LLC", country: "US", taxIdRef: "vault://kyc/tax-1", documentRefs: ["vault://kyc/passport-1", "vault://kyc/utility-1"] }));
  assert.equal(kyc.status, "pending");
  const moreInfo = await runAsOrg(orgId, (c) => requestMoreInfo(c, orgId, { kycCaseId: kyc.id, reviewedBy: "reviewer-1", reviewNote: "utility bill is older than 3 months" }));
  assert.equal(moreInfo.status, "more_info");
  assert.equal(moreInfo.reviewed_by, "reviewer-1");
  assert.equal(moreInfo.review_note, "utility bill is older than 3 months");
  const approved = await runAsOrg(orgId, (c) => approveKyc(c, orgId, { kycCaseId: kyc.id, reviewedBy: "reviewer-1", reviewNote: "documents verified" }));
  assert.equal(approved.status, "approved", "more_info returns through pending to approved");
  assert.equal(approved.review_note, "documents verified");
  await assert.rejects(
    runAsOrg(orgId, (c) => approveKyc(c, orgId, { kycCaseId: kyc.id })),
    (err) => err.code === "invalid_transition",
    "an approved case cannot be approved again",
  );
  const second = await runAsOrg(orgId, (c) => createKycCase(c, orgId, { businessName: "Beta Inc", country: "IN" }));
  assert.equal(second.tenant_id, null, "a signup-time case has no tenant yet");
  const rejected = await runAsOrg(orgId, (c) => rejectKyc(c, orgId, { kycCaseId: second.id, reviewedBy: "reviewer-2", reviewNote: "business name mismatch" }));
  assert.equal(rejected.status, "rejected");
  assert.equal((await runAsOrg(orgId, (c) => getKycCase(c, orgId, second.id))).review_note, "business name mismatch");
});

test("saas: trial expiry job activates with a provider ref and cancels without one", { skip: !hasDb && skipReason }, async () => {
  const provisioner = await seedProvisioner("saas-expiry");
  const { tenant, orgId } = await provisionStarter("saas-expiry-tenant", provisioner);
  const withRef = await runAsOrg(orgId, (c) => createSaasSubscription(c, orgId, { tenantId: tenant.id, plan: "growth", trialDays: 7, priceMinor: 499900, providerRef: "vault://saas/card-1" }));
  const withoutRef = await runAsOrg(orgId, (c) => createSaasSubscription(c, orgId, { tenantId: tenant.id, plan: "starter", trialDays: 7, priceMinor: 99900 }));
  const future = await runAsOrg(orgId, (c) => createSaasSubscription(c, orgId, { tenantId: tenant.id, plan: "starter", trialDays: 30, priceMinor: 99900 }));
  await runAsOrg(orgId, async (c) => {
    await c.query("UPDATE saas_subscriptions SET trial_ends_at = now() - interval '1 hour' WHERE id = ANY($1)", [[withRef.id, withoutRef.id]]);
  });
  const outcome = await runAsOrg(orgId, (c) => runSaasTrialExpiry(c, orgId, {}));
  assert.equal(outcome.processed, 2, "only the two lapsed trials");
  assert.equal(outcome.activated.length, 1, "the one with a payment method activates");
  assert.equal(outcome.activated[0].subscriptionId, withRef.id);
  assert.ok(outcome.activated[0].invoiceId, "the first invoice is created");
  assert.match(outcome.activated[0].invoiceNumber, /^INV-\d{6}$/);
  assert.equal(outcome.cancelled.length, 1, "the one without a payment method cancels");
  assert.equal(outcome.cancelled[0].reason, "trial_lapsed_no_payment_method");
  assert.deepEqual(outcome.failed, [], "no row fails the job");
  const states = await runAsOrg(orgId, async (c) => {
    const { rows } = await c.query("SELECT id, status FROM saas_subscriptions WHERE id = ANY($1)", [[withRef.id, withoutRef.id, future.id]]);
    return Object.fromEntries(rows.map((r) => [r.id, r.status]));
  });
  assert.equal(states[withRef.id], "active");
  assert.equal(states[withoutRef.id], "cancelled");
  assert.equal(states[future.id], "trialing", "the unexpired trial is untouched");
  const invoice = await runAsOrg(orgId, (c) => getInvoice(c, orgId, outcome.activated[0].invoiceId));
  assert.equal(invoice.status, "draft", "the first invoice is a draft — no charge attempted");
  assert.equal(Number(invoice.amount_minor), 499900, "amount is the plan price");
  assert.equal(invoice.subscription_id, withRef.id);
});

test("saas: both jobs are registered in SCHEDULER_JOBS and run green through runScheduler", { skip: !hasDb && skipReason }, async () => {
  assert.ok(SCHEDULER_JOBS.includes("usage_metering_rollup"), "metering job registered");
  assert.ok(SCHEDULER_JOBS.includes("saas_trial_expiry"), "trial expiry job registered");
  assert.equal(SCHEDULER_JOBS.length, 35, "twenty-eight jobs through Wave 0067 plus one Wave 0068 job plus one Wave 0069 job plus one Wave 0072 job plus one Wave 0073 job plus two Wave 0074 jobs plus one Wave 0075 job");
  const provisioner = await seedProvisioner("saas-sched");
  const { orgId } = await provisionStarter("saas-sched-tenant", provisioner);
  const jobs = await runAsOrg(orgId, (c) => listSchedulerJobs(c, orgId));
  assert.equal(jobs.length, 35, "all thirty-five jobs are ensured for the org");
  assert.ok(jobs.some((j) => j.job === "usage_metering_rollup" && j.enabled === true));
  assert.ok(jobs.some((j) => j.job === "saas_trial_expiry" && j.enabled === true));
  const metered = await runAsOrg(orgId, (c) => runScheduler(c, orgId, { job: "usage_metering_rollup" }));
  assert.equal(metered.status, "succeeded");
  assert.equal(metered.outcome.tenants, 1, "the tenant is metered");
  assert.equal(metered.outcome.results[0].ok, true);
  assert.equal(metered.outcome.results[0].stores, 1);
  const expired = await runAsOrg(orgId, (c) => runScheduler(c, orgId, { job: "saas_trial_expiry" }));
  assert.equal(expired.status, "succeeded");
  assert.deepEqual(expired.outcome, { processed: 0, activated: [], cancelled: [], failed: [] }, "no lapsed trials");
});
