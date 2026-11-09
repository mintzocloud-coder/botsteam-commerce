// @botsteam-commerce/commerce-core — Ads Hub tests (Wave 0059).
// Real-Postgres tests. SKIP loudly when no database is configured.
//   TEST_DATABASE_URL=postgresql://commerce_test:commerce_test@localhost:5432/commerce_test npm test
// Test files run serially (root test script: --test-concurrency=1) because
// every file resets the same disposable database.
// DO NOT run concurrently with other DB-backed suites: setupTestDb
// drops every table. Pure registry tests below need no database.
import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID, createHash } from "node:crypto";
import { setupTestDb, teardownTestDb, asOrg, hasDb, skipReason } from "./db-setup.mjs";
import { setPolicy } from "./ai-manager.mjs";
import { priceCheckout } from "./pricing.mjs";
import { createStoreBudget, activateStoreBudget } from "./multi-store-part3.mjs";
import {
  ADS_PROVIDERS,
  listProviders, getProvider, providerAvailability,
  connectProvider, disconnectProvider, discoverPermissions,
  generateFeed, configureTracking, verifyTracking,
  createHubCampaign, importPerformance,
  recordAdClick, attributeOrder,
  recommendBudget, monitorCampaigns,
  checkRateLimit, recordApiCall,
  approveOptimization, rejectOptimization, applyOptimization,
  acknowledgeAlert, resolveAlert,
} from "./ads-hub.mjs";

const tokenHash = (value) => createHash("sha256").update(value).digest("hex");
const today = () => new Date().toISOString().slice(0, 10);

const TABLES = [
  "ads_hub_provider_configs", "ads_hub_permissions", "ads_hub_feeds", "ads_hub_feed_generations",
  "ads_hub_tracking", "ads_hub_clicks", "ads_hub_attributions", "ads_hub_optimizations",
  "ads_hub_alerts", "ads_hub_rate_limits",
];
const EXPECTED_COLUMNS = {
  ads_hub_provider_configs: ["id", "org_id", "store_id", "provider", "integration_type", "status", "auth_ref", "scopes_granted", "connected_at", "last_sync_at", "created_at", "updated_at"],
  ads_hub_permissions: ["id", "org_id", "config_id", "scope", "granted", "discovered_at", "created_at"],
  ads_hub_feeds: ["id", "org_id", "store_id", "provider", "format", "status", "row_count", "last_generated_at", "created_at", "updated_at"],
  ads_hub_feed_generations: ["id", "org_id", "feed_id", "row_count", "invalid_rows", "rows", "created_at"],
  ads_hub_tracking: ["id", "org_id", "store_id", "provider", "tracking_type", "config", "status", "verified_at", "created_at", "updated_at"],
  ads_hub_clicks: ["id", "org_id", "session_token_hash", "provider", "campaign_id", "clicked_at", "created_at"],
  ads_hub_attributions: ["id", "org_id", "order_id", "campaign_id", "provider", "model", "weight_bps", "attributed_revenue_minor", "created_at", "updated_at"],
  ads_hub_optimizations: ["id", "org_id", "store_id", "campaign_id", "provider", "action", "amount_minor", "reason", "status", "created_at", "updated_at"],
  ads_hub_alerts: ["id", "org_id", "store_id", "campaign_id", "provider", "kind", "severity", "message", "status", "created_at", "updated_at"],
  ads_hub_rate_limits: ["id", "org_id", "provider", "window_start", "calls", "limit_per_window", "created_at", "updated_at"],
};

// ---------------------------------------------------------------------------
// Pure registry tests — no database.
// ---------------------------------------------------------------------------

test("ads-hub: registry holds the 30 providers + test, each with the documented shape", () => {
  assert.equal(ADS_PROVIDERS.length, 31, "30 registry providers + test");
  const ids = ADS_PROVIDERS.map((p) => p.id);
  for (const id of ["google", "meta", "microsoft", "tiktok", "pinterest", "snapchat", "amazon_ads", "walmart", "ebay_ads", "etsy_ads", "mercado_ads", "flipkart_ads", "meesho_ads", "shopee_ads", "lazada_ads", "reddit", "linkedin", "criteo", "taboola", "outbrain", "baidu", "tencent", "naver", "kakao", "yandex", "line_ads", "x_ads", "amazon_dsp", "the_trade_desk", "dv360", "test"]) {
    assert.ok(ids.includes(id), `registry includes ${id}`);
  }
  for (const p of ADS_PROVIDERS) {
    assert.equal(typeof p.name, "string");
    assert.ok(["search", "social", "shopping", "marketplace", "native", "programmatic", "regional"].includes(p.category), `${p.id} category`);
    assert.ok(["oauth2", "api_key", "none"].includes(p.auth), `${p.id} auth`);
    assert.ok(Array.isArray(p.scopes), `${p.id} scopes`);
    for (const cap of ["feed", "tracking", "campaignCreate", "reporting", "attribution"]) {
      assert.equal(typeof p.capabilities[cap], "boolean", `${p.id} capabilities.${cap}`);
    }
    assert.ok(Number.isInteger(p.rateLimit.limit) && p.rateLimit.limit > 0, `${p.id} rate limit`);
    assert.ok(Number.isInteger(p.rateLimit.windowSeconds) && p.rateLimit.windowSeconds > 0, `${p.id} rate window`);
  }
  const testProvider = getProvider("test");
  assert.equal(testProvider.integration, "full_api", "only test is full_api");
  assert.equal(getProvider("meta").integration, "reporting_only", "meta is reporting_only — account unlinked");
  for (const p of ADS_PROVIDERS) {
    if (p.id !== "test" && p.id !== "meta") assert.equal(p.integration, "registry_only", `${p.id} is registry_only`);
  }
  assert.equal(getProvider("nope"), null, "unknown provider is null, not a throw");
});

test("ads-hub: registry filtering by country / category / integration", () => {
  const inProviders = listProviders({ country: "IN" }).map((p) => p.id);
  assert.ok(inProviders.includes("flipkart_ads"), "Flipkart Ads serves IN");
  assert.ok(inProviders.includes("meesho_ads"), "Meesho Ads serves IN");
  assert.ok(!inProviders.includes("naver"), "Naver does not serve IN");
  assert.ok(!inProviders.includes("baidu"), "Baidu does not serve IN");
  const krProviders = listProviders({ country: "KR" }).map((p) => p.id);
  assert.ok(krProviders.includes("naver"), "Naver serves KR");
  assert.ok(krProviders.includes("kakao"), "Kakao serves KR");
  assert.ok(!krProviders.includes("flipkart_ads"), "Flipkart Ads does not serve KR");
  const marketplaces = listProviders({ category: "marketplace" }).map((p) => p.id);
  assert.ok(marketplaces.includes("amazon_ads"), "marketplace includes Amazon Ads");
  assert.ok(!marketplaces.includes("google"), "marketplace excludes Google");
  assert.deepEqual(listProviders({ integration: "full_api" }).map((p) => p.id), ["test"], "only test is full_api");
  assert.deepEqual(listProviders({ integration: "reporting_only" }).map((p) => p.id), ["meta"], "only meta is reporting_only");
  assert.ok(listProviders({ country: "IN", category: "marketplace" }).every((p) => p.category === "marketplace"));
});

test("ads-hub: availability refuses unknown countries — never guessed", () => {
  assert.deepEqual(providerAvailability("google", "XX"), { allowed: false, reason: "unknown country code: XX — refused, never guessed" });
  assert.deepEqual(providerAvailability("naver", "ZZ"), { allowed: false, reason: "unknown country code: ZZ — refused, never guessed" });
  assert.equal(providerAvailability("google", "us").allowed, false, "lowercase country codes are not accepted");
  assert.equal(providerAvailability("flipkart_ads", "US").allowed, false, "Flipkart Ads is IN-only");
  assert.equal(providerAvailability("flipkart_ads", "IN").allowed, true);
  assert.equal(providerAvailability("google", "IN").allowed, true, "global providers allow every known code");
  assert.equal(providerAvailability("nope", "US").allowed, false, "unknown provider is refused");
  assert.deepEqual(listProviders({ country: "XX" }), [], "an unknown country matches no provider");
});

// ---------------------------------------------------------------------------
// Database tests.
// ---------------------------------------------------------------------------

let ctx;
test.before(async () => {
  if (!hasDb) return;
  ctx = await setupTestDb();
});
test.after(async () => {
  if (ctx) await teardownTestDb(ctx);
});

// Seed: one org, one brand, one US store, two products — one valid
// (price 1999, tracked stock 10, primary offer) and one invalid
// (a zero-price variant, which cannot be advertised).
async function seed(orgId, slug) {
  return asOrg(ctx.app, orgId, async (c) => {
    await c.query("INSERT INTO organizations (id, slug, name) VALUES ($1, $2, $3)", [orgId, slug, `${slug} Org`]);
    const { rows: [brand] } = await c.query("INSERT INTO brands (org_id, slug, name) VALUES ($1, $2, $3) RETURNING id", [orgId, `${slug}-brand`, `${slug} Brand`]);
    const { rows: [store] } = await c.query(
      "INSERT INTO stores (org_id, brand_id, slug, name, default_currency, default_country) VALUES ($1, $2, $3, $4, 'USD', 'US') RETURNING id",
      [orgId, brand.id, `${slug}-store`, `${slug} Store`],
    );
    const { rows: [supplier] } = await c.query("INSERT INTO suppliers (org_id, name, adapter) VALUES ($1, $2, 'test') RETURNING id", [orgId, `${slug} Supplier`]);
    const products = {};
    for (const [key, price, cost] of [["good", 1999, 1000], ["bad", 0, 400]]) {
      const { rows: [product] } = await c.query(
        "INSERT INTO products (store_id, brand_id, slug, name, status) VALUES ($1, $2, $3, $4, 'active') RETURNING id",
        [store.id, brand.id, `${slug}-${key}`, `${slug} ${key}`],
      );
      const { rows: [variant] } = await c.query(
        "INSERT INTO product_variants (product_id, sku, price_minor, currency, status) VALUES ($1, $2, $3, 'USD', 'active') RETURNING id",
        [product.id, `${slug}-${key.toUpperCase()}`, price],
      );
      const { rows: [sp] } = await c.query("INSERT INTO supplier_products (supplier_id, supplier_sku, title) VALUES ($1, $2, $3) RETURNING id", [supplier.id, `${slug}-${key.toUpperCase()}`, `${slug} Supply ${key}`]);
      await c.query("INSERT INTO supplier_offers (variant_id, supplier_product_id, cost_minor, currency, is_primary) VALUES ($1, $2, $3, 'USD', true)", [variant.id, sp.id, cost]);
      products[key] = { product, variant };
    }
    await c.query("INSERT INTO inventory_records (org_id, variant_id, location_id, supplier_id, available_quantity, reserved_quantity) VALUES ($1, $2, 'default', $3, 10, 0)", [orgId, products.good.variant.id, supplier.id]);
    return { store, brand, supplier, products };
  });
}

async function seedPlacedOrder(orgId, store, variantId, quantity, price) {
  return asOrg(ctx.app, orgId, async (c) => {
    const session = tokenHash(`ads-hub-order-${randomUUID()}`);
    const { rows: [cart] } = await c.query(
      "INSERT INTO carts (store_id, session_token_hash, currency, expires_at) VALUES ($1, $2, 'USD', now() + interval '1 day') RETURNING id",
      [store.id, session],
    );
    const { rows: [quote] } = await c.query("INSERT INTO price_quotes (variant_id, unit_price_minor, currency, valid_until) VALUES ($1, $2, 'USD', now() + interval '1 hour') RETURNING id", [variantId, price]);
    await c.query("INSERT INTO cart_items (cart_id, variant_id, quantity, unit_price_minor, currency) VALUES ($1, $2, $3, $4, 'USD')", [cart.id, variantId, quantity, price]);
    const { rows: [checkout] } = await c.query("INSERT INTO checkout_sessions (cart_id, currency, expires_at) VALUES ($1, 'USD', now() + interval '1 hour') RETURNING id", [cart.id]);
    await c.query("INSERT INTO checkout_lines (checkout_id, variant_id, quote_id, quantity, unit_price_minor, currency) VALUES ($1, $2, $3, $4, $5, 'USD')", [checkout.id, variantId, quote.id, quantity, price]);
    await c.query("INSERT INTO shipping_rules (org_id, store_id, country, rate_minor, currency) VALUES ($1, $2, 'US', 499, 'USD') ON CONFLICT DO NOTHING", [orgId, store.id]);
    await c.query("INSERT INTO tax_rules (org_id, store_id, country, name, rate_bps, inclusive) VALUES ($1, $2, 'US', 'US Sales Tax', 1000, false) ON CONFLICT DO NOTHING", [orgId, store.id]);
    const priced = await priceCheckout(c, { checkoutId: checkout.id, country: "US" });
    const { rows: [seq] } = await c.query("SELECT nextval('order_number_seq') AS n");
    const { rows: [order] } = await c.query(
      "INSERT INTO merchant_orders (store_id, checkout_id, order_number, status, currency, freight_minor, tax_minor, discount_minor, price_quote_id, total_minor) VALUES ($1, $2, $3, 'placed', 'USD', $4, $5, $6, $7, $8) RETURNING id, total_minor",
      [store.id, checkout.id, `ORD-${String(seq.n).padStart(6, "0")}`, priced.freightMinor, priced.taxMinor, priced.discountMinor, priced.id, price * quantity],
    );
    await c.query("INSERT INTO merchant_order_lines (order_id, variant_id, quote_id, quantity, unit_price_minor, currency) VALUES ($1, $2, $3, $4, $5, 'USD')", [order.id, variantId, quote.id, quantity, price]);
    return order;
  });
}

test("ads-hub: migration 0059 creates all 10 tables with the expected columns, RLS forced, 841 transitions", { skip: !hasDb && skipReason }, async () => {
  const { rows } = await ctx.app.query(
    "SELECT table_name, string_agg(column_name, ',' ORDER BY ordinal_position) AS cols FROM information_schema.columns WHERE table_schema = 'public' AND table_name = ANY($1) GROUP BY table_name",
    [TABLES],
  );
  assert.equal(rows.length, 10, "all 10 ads_hub tables must exist");
  for (const row of rows) {
    assert.equal(row.cols, EXPECTED_COLUMNS[row.table_name].join(","), `columns of ${row.table_name}`);
  }
  const rls = await ctx.app.query(
    "SELECT relname, relrowsecurity, relforcerowsecurity FROM pg_class WHERE relkind = 'r' AND relname = ANY($1)",
    [TABLES],
  );
  assert.equal(rls.rows.length, 10);
  for (const row of rls.rows) {
    assert.equal(row.relrowsecurity, true, `${row.relname} RLS enabled`);
    assert.equal(row.relforcerowsecurity, true, `${row.relname} RLS forced`);
  }
  const policies = await ctx.app.query(
    "SELECT tablename FROM pg_policies WHERE tablename = ANY($1) AND policyname = 'org_isolation'",
    [TABLES],
  );
  assert.equal(policies.rows.length, 10, "org_isolation policy on every table");
  const total = await ctx.app.query("SELECT COUNT(*)::int AS n FROM state_transitions");
  assert.equal(total.rows[0].n, 841, "470 + 22 (0059: 6 provider_configs + 5 feeds + 3 tracking + 4 optimizations + 4 alerts) + 10 (0060 notifications: 4 notifications + 6 notification_providers) + 4 (0061 bi_profit_leaks) + 18 (0062 cx reliability: 8 supplier_disputes + 5 fraud_reviews + 5 dunning_attempts) + 17 (0063 cx experience: 5 loyalty_programs + 4 gift_cards + 5 size_exchanges + 3 creator_content) + 47 (0064 advanced modules: 3 pim_attribute_sets + 4 pim_enrichments + 3 pim_bulk_edits + 5 merch_rules + 7 saas_subscriptions + 7 saas_invoices + 5 saas_kyc_cases + 2 api_keys + 5 merchant_signups + 3 partner_sessions + 3 app_listings) + 40 (0065 bi wave 2: 4 bi_kpi_breaches + 7 bi_lifecycle_stages + 5 bi_lifecycle_actions + 7 bi_incubator_ideas + 6 bi_price_experiments + 7 bi_portfolio_budgets + 4 bi_return_recommendations) + 44 (0066: 4 slo_breaches + 4 drills + 4 cdn_invalidations + 5 mfa + 3 rate_blocks + 5 dsar + 7 consent + 3 retention_runs + 5 a11y + 4 dlq) + 63 (0067: 4 b2b2c_channels + 5 b2b2c_orders + 6 preorder_reservations + 4 digital_deliveries + 4 curated_boxes + 5 live_events + 6 distributor_accounts + 3 b2b_proforma_invoices + 6 b2b_contracts + 6 b2b_collections + 8 b2b_edi_documents + 6 substitute_proposals) + 17 (0068 voice: 13 voice_sessions + 4 voice_suggestions) + 3 (0069 llm brain: 3 brain_cycles) + 3 (0071 owner_conversations) + 13 (0072 whatsapp) + 35 (0073 supplier fallbacks) + 19 (0074: 1 fulfillments + 5 shipment_carriers + 13 shipment_ndr_cases)  + 16 (0075: 5 telegram_bots + 3 telegram_chats + 5 telegram_monitored_channels + 3 telegram_listings) = 841");
});

test("ads-hub: connect refuses plaintext auth refs and unavailable providers", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const { store } = await seed(orgId, "connect");
  await asOrg(ctx.app, orgId, async (c) => {
    await assert.rejects(
      connectProvider(c, orgId, store.id, { provider: "test", authRef: "sk-live-plaintext" }),
      (err) => err.code === "ads_plaintext_auth_ref",
    );
    await assert.rejects(
      connectProvider(c, orgId, store.id, { provider: "nope", authRef: "vault://ads/nope" }),
      (err) => err.code === "ads_unknown_provider",
    );
    // The store is in the US — Flipkart Ads is IN-only.
    await assert.rejects(
      connectProvider(c, orgId, store.id, { provider: "flipkart_ads", authRef: "vault://ads/flipkart" }),
      (err) => err.code === "ads_provider_unavailable",
    );
    const config = await connectProvider(c, orgId, store.id, { provider: "test", authRef: "vault://ads/test" });
    assert.equal(config.status, "disconnected", "a new config is disconnected — connected only after permission discovery");
    assert.equal(config.integration_type, "full_api");
  });
});

test("ads-hub: permission discovery grants test, never guesses for unconnected providers", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const { store } = await seed(orgId, "perms");
  const { testConfig, metaConfig } = await asOrg(ctx.app, orgId, async (c) => {
    const t = await connectProvider(c, orgId, store.id, { provider: "test", authRef: "vault://ads/test" });
    const m = await connectProvider(c, orgId, store.id, { provider: "meta", authRef: "vault://ads/meta" });
    return { testConfig: t, metaConfig: m };
  });
  const testDiscovery = await asOrg(ctx.app, orgId, (c) => discoverPermissions(c, orgId, testConfig.id));
  assert.deepEqual(testDiscovery.granted, ["test:read", "test:write"], "test grants all required scopes");
  assert.deepEqual(testDiscovery.missing, []);
  const connected = await asOrg(ctx.app, orgId, async (c) => {
    const { rows: [row] } = await c.query("SELECT status, scopes_granted FROM ads_hub_provider_configs WHERE id = $1", [testConfig.id]);
    return row;
  });
  assert.equal(connected.status, "connected", "full grant moves test to connected");
  assert.deepEqual(connected.scopes_granted, ["test:read", "test:write"]);
  const metaDiscovery = await asOrg(ctx.app, orgId, (c) => discoverPermissions(c, orgId, metaConfig.id));
  assert.deepEqual(metaDiscovery.granted, [], "unconnected providers grant nothing");
  assert.deepEqual(metaDiscovery.missing, ["ads_read", "ads_management"], "missing lists the required scopes");
  const metaRows = await asOrg(ctx.app, orgId, async (c) => {
    const { rows } = await c.query("SELECT scope, granted FROM ads_hub_permissions WHERE config_id = $1 ORDER BY scope", [metaConfig.id]);
    return rows;
  });
  assert.deepEqual(metaRows, [{ scope: "ads_management", granted: false }, { scope: "ads_read", granted: false }]);
  const metaStill = await asOrg(ctx.app, orgId, async (c) => {
    const { rows: [row] } = await c.query("SELECT status FROM ads_hub_provider_configs WHERE id = $1", [metaConfig.id]);
    return row;
  });
  assert.equal(metaStill.status, "disconnected", "a failed discovery never connects the config");
  // Disconnect walks the machine back.
  const disconnected = await asOrg(ctx.app, orgId, (c) => disconnectProvider(c, orgId, testConfig.id));
  assert.equal(disconnected.status, "disconnected");
  assert.equal(await asOrg(ctx.app, orgId, (c) => disconnectProvider(c, orgId, randomUUID())), null, "disconnect of a foreign config is null");
});

test("ads-hub: feed generation from real rows — valid rows mapped, invalid rows named", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const { store } = await seed(orgId, "feed");
  const { feed, generation } = await asOrg(ctx.app, orgId, (c) => generateFeed(c, orgId, store.id, "google"));
  assert.equal(feed.provider, "google");
  assert.equal(feed.format, "google_shopping");
  assert.equal(feed.status, "draft");
  assert.equal(feed.row_count, 1, "only the priced variant is a valid row");
  assert.equal(generation.rowCount, 1);
  assert.equal(generation.invalidRows.length, 1, "the zero-price variant is invalid, not silently dropped");
  assert.equal(generation.invalidRows[0].name, "feed bad", "invalid rows are named");
  assert.match(generation.invalidRows[0].reason, /price/);
  assert.equal(generation.rows.length, 1);
  assert.equal(generation.rows[0].id, "feed-GOOD", "Google Shopping rows carry the sku as id");
  assert.equal(generation.rows[0].price, "19.99 USD");
  assert.equal(generation.rows[0].availability, "in_stock", "tracked stock 10 > reserved 0 is in stock");
  assert.equal(generation.rows[0].image_link, null, "no image source exists — never invented");
  // Meta format maps differently; regenerating updates the same feed row.
  const meta = await asOrg(ctx.app, orgId, (c) => generateFeed(c, orgId, store.id, "meta"));
  assert.equal(meta.feed.format, "meta_catalog");
  assert.equal(meta.generation.rows[0].currency, "USD");
  const googleAgain = await asOrg(ctx.app, orgId, (c) => generateFeed(c, orgId, store.id, "google"));
  assert.equal(googleAgain.feed.id, feed.id, "regenerating reuses the store+provider feed row");
  const generations = await asOrg(ctx.app, orgId, async (c) => {
    const { rows } = await c.query("SELECT COUNT(*)::int AS n FROM ads_hub_feed_generations WHERE feed_id = $1", [feed.id]);
    return rows[0].n;
  });
  assert.equal(generations, 2, "each generation is its own row");
});

test("ads-hub: tracking config + verify", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const { store } = await seed(orgId, "track");
  const tracking = await asOrg(ctx.app, orgId, (c) =>
    configureTracking(c, orgId, store.id, { provider: "meta", trackingType: "pixel", config: { pixelId: "123" } }),
  );
  assert.equal(tracking.status, "inactive");
  assert.equal(tracking.verified_at, null, "unverified until verified");
  await asOrg(ctx.app, orgId, async (c) => {
    await assert.rejects(
      configureTracking(c, orgId, store.id, { provider: "meta", trackingType: "beacon", config: {} }),
      (err) => err.code === "ads_invalid_tracking_type",
    );
  });
  const verified = await asOrg(ctx.app, orgId, (c) => verifyTracking(c, orgId, tracking.id));
  assert.equal(verified.status, "active");
  assert.ok(verified.verified_at, "verification is recorded with a timestamp");
  await asOrg(ctx.app, orgId, async (c) => {
    await assert.rejects(verifyTracking(c, orgId, randomUUID()), (err) => err.code === "ads_tracking_not_found");
  });
});

test("ads-hub: hub campaign creation flows through the policy cap and the store budget gate", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const { store } = await seed(orgId, "camp");
  // Policy cap 100 minor: a 5000-minor daily budget is refused first.
  await asOrg(ctx.app, orgId, (c) => setPolicy(c, orgId, { dailyAdBudgetMinor: 100 }));
  await asOrg(ctx.app, orgId, async (c) => {
    await assert.rejects(
      createHubCampaign(c, orgId, store.id, { provider: "test", name: "Too Big", dailyBudgetMinor: 5000, currency: "USD" }),
      (err) => err.code === "ads_policy_cap_exceeded",
    );
  });
  // Raise the cap, then the store budget gate binds: an active ads
  // budget of 1000 minor with 5000 minor already spent refuses.
  await asOrg(ctx.app, orgId, (c) => setPolicy(c, orgId, { dailyAdBudgetMinor: 100000 }));
  const budget = await asOrg(ctx.app, orgId, (c) => createStoreBudget(c, orgId, store.id, { channel: "ads", capMinor: 1000, period: "monthly" }));
  await asOrg(ctx.app, orgId, (c) => activateStoreBudget(c, orgId, budget.id));
  const blocked = await asOrg(ctx.app, orgId, async (c) => {
    const campaign = await createHubCampaign(c, orgId, store.id, { provider: "test", name: "Gate Probe", dailyBudgetMinor: 50, currency: "USD" });
    await c.query(
      "INSERT INTO ad_metrics (org_id, store_id, campaign_id, metric_date, spend_minor, impressions, clicks, conversions, revenue_minor, source) VALUES ($1, $2, $3, $4, 5000, 100, 10, 1, 8000, 'manual')",
      [orgId, store.id, campaign.id, today()],
    );
    return campaign;
  });
  await asOrg(ctx.app, orgId, async (c) => {
    await assert.rejects(
      createHubCampaign(c, orgId, store.id, { provider: "test", name: "Over Cap", dailyBudgetMinor: 50, currency: "USD" }),
      (err) => err.code === "store_budget_exceeded",
    );
  });
  assert.equal(blocked.status, "active", "test campaigns are created active");
  // A provider with no hub config at all cannot create a campaign.
  await asOrg(ctx.app, orgId, async (c) => {
    await assert.rejects(
      createHubCampaign(c, orgId, store.id, { provider: "meta", name: "No Config", dailyBudgetMinor: 50, currency: "USD" }),
      (err) => err.code === "ads_provider_not_connected",
    );
  });
});

test("ads-hub: non-test campaigns are created paused (manual) once connected", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const { store } = await seed(orgId, "paused");
  await asOrg(ctx.app, orgId, (c) => setPolicy(c, orgId, { dailyAdBudgetMinor: 100000 }));
  const config = await asOrg(ctx.app, orgId, (c) => connectProvider(c, orgId, store.id, { provider: "meta", authRef: "vault://ads/meta" }));
  void config;
  const campaign = await asOrg(ctx.app, orgId, (c) =>
    createHubCampaign(c, orgId, store.id, { provider: "meta", name: "Meta Manual", dailyBudgetMinor: 50, currency: "USD" }),
  );
  assert.equal(campaign.status, "paused", "no live connector — the campaign spends nothing until done by hand");
  assert.equal(campaign.platform, "meta");
});

test("ads-hub: performance import is idempotent on (campaign, date); unknown campaigns are refused by name", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const { store } = await seed(orgId, "import");
  await asOrg(ctx.app, orgId, (c) => setPolicy(c, orgId, { dailyAdBudgetMinor: 100000 }));
  const campaign = await asOrg(ctx.app, orgId, (c) =>
    createHubCampaign(c, orgId, store.id, { provider: "test", name: "Import Camp", dailyBudgetMinor: 50, currency: "USD" }),
  );
  const rows = [{ campaignName: "Import Camp", metricDate: today(), spendMinor: 1000, impressions: 500, clicks: 20, conversions: 2, revenueMinor: 5000 }];
  const first = await asOrg(ctx.app, orgId, (c) => importPerformance(c, orgId, store.id, { provider: "test", rows }));
  assert.equal(first.length, 1);
  const second = await asOrg(ctx.app, orgId, (c) => importPerformance(c, orgId, store.id, { provider: "test", rows }));
  assert.equal(second.length, 1, "re-import returns the same row, not a second one");
  const count = await asOrg(ctx.app, orgId, async (c) => {
    const { rows: r } = await c.query("SELECT COUNT(*)::int AS n, MAX(source) AS source FROM ad_metrics WHERE campaign_id = $1", [campaign.id]);
    return r[0];
  });
  assert.equal(count.n, 1, "one metrics row after two identical imports");
  assert.equal(count.source, "import");
  await asOrg(ctx.app, orgId, async (c) => {
    await assert.rejects(
      importPerformance(c, orgId, store.id, { provider: "test", rows: [{ campaignName: "Ghost Camp", metricDate: today(), spendMinor: 1 }] }),
      (err) => err.code === "ads_unknown_campaign" && /Ghost Camp/.test(err.message),
    );
  });
});

test("ads-hub: click first-touch wins; order attribution uses the real order total", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const { store, products } = await seed(orgId, "attr");
  await asOrg(ctx.app, orgId, (c) => setPolicy(c, orgId, { dailyAdBudgetMinor: 100000 }));
  const campaign = await asOrg(ctx.app, orgId, (c) =>
    createHubCampaign(c, orgId, store.id, { provider: "test", name: "Attr Camp", dailyBudgetMinor: 50, currency: "USD" }),
  );
  const session = tokenHash(`ads-hub-click-${randomUUID()}`);
  const first = await asOrg(ctx.app, orgId, (c) => recordAdClick(c, orgId, { sessionTokenHash: session, provider: "test", campaignId: campaign.id }));
  assert.equal(first.recorded, true);
  const second = await asOrg(ctx.app, orgId, (c) => recordAdClick(c, orgId, { sessionTokenHash: session, provider: "google", campaignId: null }));
  assert.equal(second.recorded, false, "the second click for the same session is ignored — first touch wins");
  assert.equal(second.click, null);
  const order = await seedPlacedOrder(orgId, store, products.good.variant.id, 2, 1999);
  assert.equal(order.total_minor, 3998);
  const attributed = await asOrg(ctx.app, orgId, (c) => attributeOrder(c, orgId, { orderId: order.id, sessionTokenHash: session, model: "first_touch" }));
  assert.equal(attributed.attribution.provider, "test");
  assert.equal(attributed.attribution.campaign_id, campaign.id);
  assert.equal(attributed.attribution.attributed_revenue_minor, 4947, "attributed revenue is the real stored order total (lines 3998 + freight + tax per sync_order_total)");
  assert.equal(attributed.attribution.weight_bps, 10000);
  assert.equal(attributed.marginMinor, null, "no captured intent yet — the margin is unknown, never guessed");
  assert.equal(attributed.marginStatus, "partial");
  const again = await asOrg(ctx.app, orgId, (c) => attributeOrder(c, orgId, { orderId: order.id, sessionTokenHash: session, model: "first_touch" }));
  assert.equal(again.attribution.id, attributed.attribution.id, "re-attribution is idempotent");
  const none = await asOrg(ctx.app, orgId, (c) => attributeOrder(c, orgId, { orderId: order.id, sessionTokenHash: tokenHash("no-click"), model: "first_touch" }));
  assert.equal(none, null, "no click recorded for the session — nothing to attribute");
});

test("ads-hub: budget recommendations are plans, never applied changes", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const { store } = await seed(orgId, "reco");
  await asOrg(ctx.app, orgId, (c) => setPolicy(c, orgId, { dailyAdBudgetMinor: 100000 }));
  const { winner, loser } = await asOrg(ctx.app, orgId, async (c) => {
    const w = await createHubCampaign(c, orgId, store.id, { provider: "test", name: "Winner", dailyBudgetMinor: 50, currency: "USD" });
    const l = await createHubCampaign(c, orgId, store.id, { provider: "test", name: "Loser", dailyBudgetMinor: 50, currency: "USD" });
    return { winner: w, loser: l };
  });
  await asOrg(ctx.app, orgId, (c) => importPerformance(c, orgId, store.id, { provider: "test", rows: [
    { campaignName: "Winner", metricDate: today(), spendMinor: 1000, impressions: 1000, clicks: 50, conversions: 5, revenueMinor: 5000 },
    { campaignName: "Loser", metricDate: today(), spendMinor: 1000, impressions: 1000, clicks: 50, conversions: 0, revenueMinor: 0 },
  ] }));
  const created = await asOrg(ctx.app, orgId, (c) => recommendBudget(c, orgId, store.id));
  assert.equal(created.length, 2);
  const byCampaign = new Map(created.map((r) => [r.campaign_id, r]));
  assert.equal(byCampaign.get(winner.id).action, "shift_budget", "ROAS 5 shifts budget toward the winner");
  assert.equal(byCampaign.get(winner.id).status, "proposed");
  assert.equal(byCampaign.get(loser.id).action, "pause", "ROAS 0 pauses the loser");
  assert.equal(byCampaign.get(loser.id).status, "proposed");
  const statuses = await asOrg(ctx.app, orgId, async (c) => {
    const { rows } = await c.query("SELECT status FROM ad_campaigns WHERE id = ANY($1) ORDER BY name", [[winner.id, loser.id]]);
    return rows.map((r) => r.status);
  });
  assert.deepEqual(statuses, ["active", "active"], "a recommendation never changes a campaign — it is a plan");
  const rerun = await asOrg(ctx.app, orgId, (c) => recommendBudget(c, orgId, store.id));
  assert.equal(rerun.length, 0, "re-running does not duplicate open proposals");
  // The plan can be approved and then marked applied — applied is a
  // record that the owner did the change by hand, not a platform write.
  const approved = await asOrg(ctx.app, orgId, (c) => approveOptimization(c, orgId, byCampaign.get(winner.id).id));
  assert.equal(approved.status, "approved");
  const applied = await asOrg(ctx.app, orgId, (c) => applyOptimization(c, orgId, byCampaign.get(winner.id).id));
  assert.equal(applied.status, "applied");
  const rejected = await asOrg(ctx.app, orgId, (c) => rejectOptimization(c, orgId, byCampaign.get(loser.id).id));
  assert.equal(rejected.status, "rejected");
  assert.equal(await asOrg(ctx.app, orgId, (c) => approveOptimization(c, orgId, byCampaign.get(loser.id).id)), null, "a rejected proposal cannot be approved");
});

test("ads-hub: monitoring opens deduped alerts", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const { store } = await seed(orgId, "mon");
  await asOrg(ctx.app, orgId, (c) => setPolicy(c, orgId, { dailyAdBudgetMinor: 100000 }));
  const campaign = await asOrg(ctx.app, orgId, (c) =>
    createHubCampaign(c, orgId, store.id, { provider: "test", name: "Bleeder", dailyBudgetMinor: 50, currency: "USD" }),
  );
  await asOrg(ctx.app, orgId, (c) => importPerformance(c, orgId, store.id, { provider: "test", rows: [
    { campaignName: "Bleeder", metricDate: today(), spendMinor: 2000, impressions: 1000, clicks: 10, conversions: 0, revenueMinor: 0 },
  ] }));
  const first = await asOrg(ctx.app, orgId, (c) => monitorCampaigns(c, orgId, store.id));
  assert.equal(first.length, 1, "one low-ROAS alert");
  assert.equal(first[0].kind, "low_roas");
  assert.equal(first[0].status, "open");
  const second = await asOrg(ctx.app, orgId, (c) => monitorCampaigns(c, orgId, store.id));
  assert.equal(second.length, 0, "a second run opens nothing while the first alert is still open");
  const openCount = await asOrg(ctx.app, orgId, async (c) => {
    const { rows } = await c.query("SELECT COUNT(*)::int AS n FROM ads_hub_alerts WHERE store_id = $1 AND status = 'open'", [store.id]);
    return rows[0].n;
  });
  assert.equal(openCount, 1, "exactly one open alert for the same store+campaign+provider+kind");
  const acknowledged = await asOrg(ctx.app, orgId, (c) => acknowledgeAlert(c, orgId, first[0].id));
  assert.equal(acknowledged.status, "acknowledged");
  const resolved = await asOrg(ctx.app, orgId, (c) => resolveAlert(c, orgId, first[0].id));
  assert.equal(resolved.status, "resolved");
  // Resolving frees the dedup slot: the next run opens a fresh alert.
  const third = await asOrg(ctx.app, orgId, (c) => monitorCampaigns(c, orgId, store.id));
  assert.equal(third.length, 1, "after resolution the monitor can alert again");
  assert.notEqual(third[0].id, first[0].id);
  void campaign;
});

test("ads-hub: rate limits refuse when the window is exhausted", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  await seed(orgId, "rate");
  // One ordinary call records fine.
  const one = await asOrg(ctx.app, orgId, (c) => recordApiCall(c, orgId, "meta"));
  assert.equal(one.calls, 1);
  assert.equal(one.limit, 200, "meta's documented limit");
  assert.equal(one.remaining, 199);
  const check = await asOrg(ctx.app, orgId, (c) => checkRateLimit(c, orgId, "meta"));
  assert.equal(check.allowed, true);
  assert.equal(check.calls, 1);
  // Exhaust the test window by hand (limit 1000 per 60s), then the
  // hub must refuse — never retry past a limit.
  const windowStart = new Date(Math.floor(Date.now() / 60000) * 60000).toISOString();
  await asOrg(ctx.app, orgId, (c) =>
    c.query("INSERT INTO ads_hub_rate_limits (org_id, provider, window_start, calls, limit_per_window) VALUES ($1, 'test', $2, 1000, 1000)", [orgId, windowStart]),
  );
  const exhausted = await asOrg(ctx.app, orgId, (c) => checkRateLimit(c, orgId, "test"));
  assert.equal(exhausted.allowed, false);
  assert.equal(exhausted.remaining, 0);
  await asOrg(ctx.app, orgId, async (c) => {
    await assert.rejects(recordApiCall(c, orgId, "test"), (err) => err.code === "ads_rate_limited");
  });
});
