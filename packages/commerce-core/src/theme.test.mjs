import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import {
  themeInsertSchema,
  pageInsertSchema,
  pageBlockInsertSchema,
  themeTokensSchema,
} from "./index.mjs";
import { setupTestDb, teardownTestDb, asOrg, hasDb, skipReason } from "./db-setup.mjs";

// Real-Postgres tests for P2-02. SKIP loudly when no database is configured.
//   TEST_DATABASE_URL=postgresql://commerce_test:commerce_test@localhost:5432/commerce_test npm test
// Test files run serially (root test script: --test-concurrency=1) because
// every file resets the same disposable database.

const TABLES = ["themes", "pages", "page_blocks"];
const EXPECTED_COLUMNS = {
  themes: ["id", "org_id", "store_id", "name", "tokens", "is_active", "created_at", "updated_at"],
  pages: ["id", "org_id", "store_id", "slug", "title", "status", "created_at", "updated_at"],
  page_blocks: ["id", "org_id", "page_id", "type", "position", "settings", "created_at", "updated_at"],
};

let ctx;
test.before(async () => {
  if (!hasDb) return;
  ctx = await setupTestDb();
});
test.after(async () => {
  if (ctx) await teardownTestDb(ctx);
});

const TOKENS = {
  colors: { background: "#ffffff", surface: "#f7f7f7", text: "#1a1a1a", muted: "#6b7280", primary: "#111827", accent: "#2563eb" },
  fonts: { body: "system-ui, sans-serif", heading: "Georgia, serif" },
  spacing: { radius: "8px", containerMaxWidth: 1200 },
};

async function seedOrgStore(client, orgId, slug) {
  await client.query("INSERT INTO organizations (id, slug, name) VALUES ($1, $2, $3)", [orgId, slug, `${slug} Org`]);
  const { rows: [brand] } = await client.query("INSERT INTO brands (org_id, slug, name) VALUES ($1, $2, $3) RETURNING id", [
    orgId,
    `${slug}-brand`,
    `${slug} Brand`,
  ]);
  const { rows: [store] } = await client.query(
    "INSERT INTO stores (org_id, brand_id, slug, name, default_currency) VALUES ($1, $2, $3, $4, 'INR') RETURNING id",
    [orgId, brand.id, `${slug}-store`, `${slug} Store`],
  );
  return store.id;
}

test("p2-02: migration creates the theme tables with the expected columns (drift check)", { skip: !hasDb && skipReason }, async () => {
  const { rows } = await ctx.app.query(
    "SELECT table_name, string_agg(column_name, ',' ORDER BY ordinal_position) AS cols FROM information_schema.columns WHERE table_schema = 'public' AND table_name = ANY($1) GROUP BY table_name",
    [TABLES],
  );
  assert.equal(rows.length, 3, "themes, pages, page_blocks must exist");
  for (const row of rows) {
    assert.equal(row.cols, EXPECTED_COLUMNS[row.table_name].join(","), `columns of ${row.table_name}`);
  }
});

test("p2-02: RLS is enabled AND forced on all 3 tables", { skip: !hasDb && skipReason }, async () => {
  const { rows } = await ctx.app.query(
    "SELECT relname, relrowsecurity, relforcerowsecurity FROM pg_class WHERE relkind = 'r' AND relname = ANY($1)",
    [TABLES],
  );
  assert.equal(rows.length, 3);
  for (const row of rows) {
    assert.equal(row.relrowsecurity, true, `${row.relname} RLS enabled`);
    assert.equal(row.relforcerowsecurity, true, `${row.relname} RLS forced`);
  }
  const { rows: policies } = await ctx.app.query(
    "SELECT tablename FROM pg_policies WHERE tablename = ANY($1) AND policyname = 'org_isolation'",
    [TABLES],
  );
  assert.equal(policies.length, 3, "one org_isolation policy per table");
});

test("p2-02: one active theme per store; a second active theme is refused", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const storeId = await asOrg(ctx.app, orgId, (c) => seedOrgStore(c, orgId, "theme-one"));
  await asOrg(ctx.app, orgId, async (c) => {
    await c.query("INSERT INTO themes (org_id, store_id, name, tokens, is_active) VALUES ($1, $2, $3, $4::jsonb, true)", [
      orgId,
      storeId,
      "Light",
      JSON.stringify(TOKENS),
    ]);
  });
  // A failed statement aborts its Postgres transaction, so the
  // refused insert gets a transaction of its own.
  await asOrg(ctx.app, orgId, async (c) => {
    await assert.rejects(
      c.query("INSERT INTO themes (org_id, store_id, name, tokens, is_active) VALUES ($1, $2, $3, $4::jsonb, true)", [
        orgId,
        storeId,
        "Dark",
        JSON.stringify(TOKENS),
      ]),
      /duplicate key/,
    );
  });
  await asOrg(ctx.app, orgId, async (c) => {
    // An inactive theme is fine — a store may hold a library.
    await c.query("INSERT INTO themes (org_id, store_id, name, tokens, is_active) VALUES ($1, $2, $3, $4::jsonb, false)", [
      orgId,
      storeId,
      "Dark",
      JSON.stringify(TOKENS),
    ]);
    const { rows } = await c.query("SELECT COUNT(*)::int AS n FROM themes WHERE store_id = $1", [storeId]);
    assert.equal(rows[0].n, 2);
  });
});

test("p2-02: page slugs are unique per store; the same slug in another store is fine", { skip: !hasDb && skipReason }, async () => {
  const orgA = randomUUID();
  const orgB = randomUUID();
  const storeA = await asOrg(ctx.app, orgA, (c) => seedOrgStore(c, orgA, "theme-slug-a"));
  const storeB = await asOrg(ctx.app, orgB, (c) => seedOrgStore(c, orgB, "theme-slug-b"));
  await asOrg(ctx.app, orgA, async (c) => {
    await c.query("INSERT INTO pages (org_id, store_id, slug, title) VALUES ($1, $2, 'home', 'Home')", [orgA, storeA]);
  });
  // Each refused write gets a transaction of its own — a failed
  // statement aborts its Postgres transaction.
  await asOrg(ctx.app, orgA, async (c) => {
    await assert.rejects(
      c.query("INSERT INTO pages (org_id, store_id, slug, title) VALUES ($1, $2, 'home', 'Home again')", [orgA, storeA]),
      /duplicate key/,
    );
  });
  await asOrg(ctx.app, orgA, async (c) => {
    // A bad slug is refused by the CHECK, not silently stored.
    await assert.rejects(
      c.query("INSERT INTO pages (org_id, store_id, slug, title) VALUES ($1, $2, 'Home Page', 'Bad slug')", [orgA, storeA]),
      /check constraint/,
    );
  });
  await asOrg(ctx.app, orgB, async (c) => {
    await c.query("INSERT INTO pages (org_id, store_id, slug, title) VALUES ($1, $2, 'home', 'Home')", [orgB, storeB]);
  });
});

test("p2-02: pages run on the table-driven machine (841 transitions total)", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const storeId = await asOrg(ctx.app, orgId, (c) => seedOrgStore(c, orgId, "theme-machine"));
  const pageId = await asOrg(ctx.app, orgId, async (c) => {
    const { rows: [page] } = await c.query(
      "INSERT INTO pages (org_id, store_id, slug, title) VALUES ($1, $2, 'about', 'About') RETURNING id",
      [orgId, storeId],
    );
    return page.id;
  });
  const move = (to) =>
    asOrg(ctx.app, orgId, async (c) => {
      await c.query("UPDATE pages SET status = $1 WHERE id = $2", [to, pageId]);
      const { rows } = await c.query("SELECT status FROM pages WHERE id = $1", [pageId]);
      return rows[0].status;
    });
  assert.equal(await move("published"), "published");
  assert.equal(await move("draft"), "draft", "published can go back to draft");
  assert.equal(await move("archived"), "archived", "a draft can be archived directly");
  await asOrg(ctx.app, orgId, async (c) => {
    await assert.rejects(c.query("UPDATE pages SET status = 'published' WHERE id = $1", [pageId]), /illegal status transition/);
  });
  const total = await ctx.app.query("SELECT COUNT(*)::int AS n FROM state_transitions");
  assert.equal(total.rows[0].n, 841, "77 + 5 pages rows + 4 site_revisions rows + 4 payment_intents rows + 5 collections rows + 5 announcements rows + 6 promotions rows + 5 posts rows + 4 reviews rows + 6 ai_jobs rows + 5 ai_contents rows + 2 invoices rows + 5 size_charts rows + 5 translations rows + 5 competitor_reports rows + 5 voice_assets rows + 5 ad_recommendations rows + 4 chargebacks rows + 3 (0035 settlement_batches) + 11 (0036 supplier_capabilities) + 32 (0038 ai manager: 4 agents + 9 opportunities + 7 plans + 6 executions + 3 approvals + 4 alerts) + 5 (0040 ai_experiments) + 6 (0041 ai_workflows) + 7 (0042 ai_launch_flows) + 5 (0043 ai_simulations) + 16 (0044 excel import: 12 import_jobs + 4 import_job_rows) + 10 (0045 self-evaluation: 3 ai_predictions + 7 ai_rule_weights) + 18 (0046 qa: 13 ai_incidents + 5 ai_recoveries) + 5 (0047 truth: 5 ai_reconciliation_runs) = 353 + 8 (0049 multi-store part 2: 4 store_psp_configs + 4 store_policies) + 4 (0050 multi-store part 3: 4 store_marketing_budgets) + 29 (0051 B2B core: 5 companies + 4 price lists + 7 RFQs + 6 quotations + 7 POs) + 18 (0052 D2C extensions: 4 recommendations + 6 bundles + 5 subscriptions + 3 price rules) + 29 (0053 multi-vendor: 5 vendors + 5 vendor offers + 2 vendor commissions + 5 resellers + 5 affiliates + 2 affiliate orders + 5 gift orders) + 3 (0054 strategy engine: 3 strategy_evaluations) + 5 (0055 ux delight: 5 ux_product_videos) + 30 (0056 p1 growth: 30 machine rows across 7 p1 entities) + 28 (0057 p2 growth: 6 brand_checks + 6 supplier_quality + 5 profit_allocations + 4 lab_scenarios + 7 tenants) + 22 (0058 agentic commerce: 7 agent_sessions + 6 checkout_sessions + 4 delegated_tokens + 5 order_webhooks) + 22 (0059 ads hub: 6 provider_configs + 5 feeds + 3 tracking + 4 optimizations + 4 alerts) + 10 (0060 notifications: 4 notifications + 6 notification_providers) + 4 (0061 bi_profit_leaks) + 18 (0062 cx reliability: 8 supplier_disputes + 5 fraud_reviews + 5 dunning_attempts) + 17 (0063 cx experience: 5 loyalty_programs + 4 gift_cards + 5 size_exchanges + 3 creator_content) + 47 (0064 advanced modules: 3 pim_attribute_sets + 4 pim_enrichments + 3 pim_bulk_edits + 5 merch_rules + 7 saas_subscriptions + 7 saas_invoices + 5 saas_kyc_cases + 2 api_keys + 5 merchant_signups + 3 partner_sessions + 3 app_listings) + 40 (0065 bi wave 2: 4 bi_kpi_breaches + 7 bi_lifecycle_stages + 5 bi_lifecycle_actions + 7 bi_incubator_ideas + 6 bi_price_experiments + 7 bi_portfolio_budgets + 4 bi_return_recommendations) + 44 (0066: 4 slo_breaches + 4 drills + 4 cdn_invalidations + 5 mfa + 3 rate_blocks + 5 dsar + 7 consent + 3 retention_runs + 5 a11y + 4 dlq) + 63 (0067: 4 b2b2c_channels + 5 b2b2c_orders + 6 preorder_reservations + 4 digital_deliveries + 4 curated_boxes + 5 live_events + 6 distributor_accounts + 3 b2b_proforma_invoices + 6 b2b_contracts + 6 b2b_collections + 8 b2b_edi_documents + 6 substitute_proposals) + 17 (0068 voice: 13 voice_sessions + 4 voice_suggestions) + 3 (0069 llm brain: 3 brain_cycles) + 3 (0071 owner_conversations) + 13 (0072 whatsapp) + 35 (0073 supplier fallbacks) + 19 (0074: 1 fulfillments + 5 shipment_carriers + 13 shipment_ndr_cases)  + 16 (0075: 5 telegram_bots + 3 telegram_chats + 5 telegram_monitored_channels + 3 telegram_listings) = 841");
});

test("p2-02: block positions are unique per page; blocks cascade with the page", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const storeId = await asOrg(ctx.app, orgId, (c) => seedOrgStore(c, orgId, "theme-blocks"));
  const pageId = await asOrg(ctx.app, orgId, async (c) => {
    const { rows: [page] } = await c.query(
      "INSERT INTO pages (org_id, store_id, slug, title) VALUES ($1, $2, 'home', 'Home') RETURNING id",
      [orgId, storeId],
    );
    return page.id;
  });
  await asOrg(ctx.app, orgId, async (c) => {
    await c.query("INSERT INTO page_blocks (org_id, page_id, type, position, settings) VALUES ($1, $2, 'hero', 0, $3::jsonb)", [
      orgId,
      pageId,
      JSON.stringify({ type: "hero", heading: "Welcome" }),
    ]);
  });
  // The refused duplicate position gets a transaction of its own —
  // a failed statement aborts its Postgres transaction.
  await asOrg(ctx.app, orgId, async (c) => {
    await assert.rejects(
      c.query("INSERT INTO page_blocks (org_id, page_id, type, position, settings) VALUES ($1, $2, 'text', 0, $3::jsonb)", [
        orgId,
        pageId,
        JSON.stringify({ type: "text", body: "hi" }),
      ]),
      /duplicate key/,
    );
  });
  await asOrg(ctx.app, orgId, async (c) => {
    await c.query("INSERT INTO page_blocks (org_id, page_id, type, position, settings) VALUES ($1, $2, 'spacer', 10, $3::jsonb)", [
      orgId,
      pageId,
      JSON.stringify({ type: "spacer", heightPx: 48 }),
    ]);
    await c.query("DELETE FROM pages WHERE id = $1", [pageId]);
    const { rows } = await c.query("SELECT COUNT(*)::int AS n FROM page_blocks WHERE page_id = $1", [pageId]);
    assert.equal(rows[0].n, 0, "blocks cascade with the page");
  });
});

test("p2-02: RLS isolation — each org sees only its own themes, pages and blocks", { skip: !hasDb && skipReason }, async () => {
  const orgA = randomUUID();
  const orgB = randomUUID();
  for (const [orgId, slug] of [
    [orgA, "theme-iso-a"],
    [orgB, "theme-iso-b"],
  ]) {
    await asOrg(ctx.app, orgId, async (c) => {
      const storeId = await seedOrgStore(c, orgId, slug);
      await c.query("INSERT INTO themes (org_id, store_id, name, tokens, is_active) VALUES ($1, $2, $3, $4::jsonb, true)", [
        orgId,
        storeId,
        "T",
        JSON.stringify(TOKENS),
      ]);
      await c.query("INSERT INTO pages (org_id, store_id, slug, title) VALUES ($1, $2, 'home', 'Home')", [orgId, storeId]);
    });
  }
  for (const orgId of [orgA, orgB]) {
    const n = await asOrg(ctx.app, orgId, async (c) => {
      const { rows } = await c.query("SELECT COUNT(*)::int AS n FROM themes");
      return rows[0].n;
    });
    assert.equal(n, 1, "org sees only its own theme");
  }
  const none = await asOrg(ctx.app, null, async (c) => {
    const { rows } = await c.query("SELECT COUNT(*)::int AS n FROM pages");
    return rows[0].n;
  });
  assert.equal(none, 0, "unset session sees no pages");
});

test("p2-02: Zod rejects bad tokens, slugs, block types and mismatched settings", { skip: !hasDb && skipReason }, () => {
  const badColor = { ...TOKENS, colors: { ...TOKENS.colors, primary: "blue" } };
  assert.throws(() => themeInsertSchema.parse({ orgId: randomUUID(), storeId: randomUUID(), name: "T", tokens: badColor }), /color must be/);
  assert.throws(() => themeTokensSchema.parse({ ...TOKENS, spacing: { radius: "99px", containerMaxWidth: 1200 } }), /radius/);
  assert.throws(
    () => pageInsertSchema.parse({ orgId: randomUUID(), storeId: randomUUID(), slug: "Home Page", title: "Home" }),
    /kebab-case/,
  );
  assert.throws(
    () => pageBlockInsertSchema.parse({ orgId: randomUUID(), pageId: randomUUID(), type: "video", position: 0, settings: { type: "video" } }),
    /invalid_value/,
  );
  assert.throws(
    () =>
      pageBlockInsertSchema.parse({
        orgId: randomUUID(),
        pageId: randomUUID(),
        type: "hero",
        position: 0,
        settings: { type: "hero" },
      }),
    /heading/,
    "a hero without a heading is refused",
  );
  assert.throws(
    () =>
      pageBlockInsertSchema.parse({
        orgId: randomUUID(),
        pageId: randomUUID(),
        type: "spacer",
        position: 0,
        settings: { type: "spacer", heightPx: 500 },
      }),
    /heightPx/,
  );
  assert.throws(
    () =>
      pageBlockInsertSchema.parse({
        orgId: randomUUID(),
        pageId: randomUUID(),
        type: "hero",
        position: 0,
        settings: { type: "text", body: "mismatch" },
      }),
    /must match the block type/,
  );
  // A valid block parses, with defaults applied.
  const parsed = pageBlockInsertSchema.parse({
    orgId: randomUUID(),
    pageId: randomUUID(),
    type: "product_grid",
    position: 0,
    settings: { type: "product_grid" },
  });
  assert.equal(parsed.settings.limit, 8);
});
