import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID, createHash } from "node:crypto";
import { priceCheckout } from "./pricing.mjs";
import { setupTestDb, teardownTestDb, asOrg, hasDb, skipReason } from "./db-setup.mjs";
import {
  transitionStore,
  listStoresPortfolio,
  scoreNiche,
  proposeNiche,
  acceptNiche,
  rejectNiche,
  listNiches,
  createBrandKit,
  approveBrandKit,
  applyBrandKit,
  listBrandKits,
  saveLibraryTheme,
  listLibraryThemes,
  applyThemeToStore,
  getStoreTheme,
  createStorePage,
  publishStorePage,
  unpublishStorePage,
  renderStorePage,
  listStorePages,
  verifyStoreDomain,
  configureStorePsp,
  activateStorePsp,
  disableStorePsp,
  generateStorePolicy,
  approveStorePolicy,
  publishStorePolicy,
  runSeoChecklist,
  runStoreQa,
  stageStore,
  publishStore,
  rollbackStore,
  listStoreRevisions,
} from "./multi-store.mjs";

// Real-Postgres tests for the Multi-Store Engine, part 1:
// lifecycle machine + portfolio dashboard + niche discovery +
// brand generation + page builder + theme library.

let ctx;
test.before(async () => {
  if (!hasDb) return;
  ctx = await setupTestDb();
});
test.after(async () => {
  if (ctx) await teardownTestDb(ctx);
});

async function runAsOrg(orgId, fn) {
  return asOrg(ctx.app, orgId, fn);
}

async function seedOrg(orgId, slug) {
  return runAsOrg(orgId, async (c) => {
    await c.query("INSERT INTO organizations (id, slug, name) VALUES ($1, $2, $3) ON CONFLICT (id) DO NOTHING", [orgId, slug, `${slug} Org`]);
    const { rows: [brand] } = await c.query("INSERT INTO brands (org_id, slug, name) VALUES ($1, $2, $3) RETURNING id", [orgId, `${slug}-brand`, `${slug} Brand`]);
    return { brand };
  });
}

async function seedQaReadyStore(orgId, slug) {
  const store = await seedStore(orgId, slug);
  await runAsOrg(orgId, async (c) => {
    const { rows: [product] } = await c.query(
      "INSERT INTO products (store_id, slug, name, description, status) VALUES ($1, $2, $3, $4, 'active') RETURNING id",
      [store.id, `${slug}-widget`, `${slug} Widget`, `${slug} widget, honestly made.`],
    );
    const { rows: [variant] } = await c.query(
      "INSERT INTO product_variants (product_id, sku, price_minor, currency, status) VALUES ($1, $2, 1999, 'USD', 'active') RETURNING id",
      [product.id, `${slug}-SKU`],
    );
    await c.query("INSERT INTO shipping_rules (org_id, store_id, country, rate_minor, currency) VALUES ($1, $2, 'US', 499, 'USD')", [orgId, store.id]);
    const { rows: [supplier] } = await c.query("INSERT INTO suppliers (org_id, name, adapter) VALUES ($1, $2, 'test') RETURNING id", [orgId, `${slug} Supplier`]);
    const { rows: [sp] } = await c.query("INSERT INTO supplier_products (supplier_id, supplier_sku, title) VALUES ($1, $2, $3) RETURNING id", [supplier.id, `${slug}-SP`, `${slug} supply`]);
    await c.query("INSERT INTO supplier_offers (variant_id, supplier_product_id, cost_minor, currency, is_primary) VALUES ($1, $2, 1000, 'USD', true)", [variant.id, sp.id]);
    await c.query("INSERT INTO supplier_capabilities (org_id, supplier_id, capability, status) VALUES ($1, $2, 'create_order', 'verified_sandbox')", [orgId, supplier.id]);
  });
  for (const kind of ["privacy", "returns", "shipping", "terms"]) {
    await runAsOrg(orgId, async (c) => {
      const policy = await generateStorePolicy(c, orgId, store.id, kind, { contactEmail: "owner@example.test", returnsWindowDays: 30, shippingCountries: ["US", "IN"] });
      await approveStorePolicy(c, orgId, policy.id);
      await publishStorePolicy(c, orgId, policy.id);
    });
  }
  await runAsOrg(orgId, async (c) => {
    const config = await configureStorePsp(c, orgId, store.id, { provider: "test", mode: "test", vaultRef: "vault://test/psp" });
    await activateStorePsp(c, orgId, config.id);
    const page = await createStorePage(c, orgId, store.id, { slug: "home", title: "Home", sections: [{ type: "hero", content: { heading: `${store.name} Home`, subheading: "Welcome." } }] });
    await publishStorePage(c, orgId, page.id);
  });
  return store;
}

async function seedStore(orgId, slug, status = "draft") {
  const { brand } = await seedOrg(orgId, slug);
  return runAsOrg(orgId, async (c) => {
    const { rows: [store] } = await c.query(
      "INSERT INTO stores (org_id, brand_id, slug, name, default_currency, default_country, status) VALUES ($1, $2, $3, $4, 'USD', 'US', $5) RETURNING *",
      [orgId, brand.id, `${slug}-store`, `${slug} Store`, status],
    );
    return store;
  });
}

test("multi-store: migration 0048 creates the five tables with RLS forced + 18 new machine rows", { skip: !hasDb && skipReason }, async () => {
  const { rows } = await ctx.app.query(
    "SELECT table_name, string_agg(column_name, ',' ORDER BY ordinal_position) AS cols FROM information_schema.columns WHERE table_schema = 'public' AND table_name = ANY($1) GROUP BY table_name",
    [["store_niches", "store_brand_kits", "store_pages", "library_themes", "store_theme_assignments"]],
  );
  assert.equal(rows.length, 5, "all five tables must exist");
  const byTable = Object.fromEntries(rows.map((r) => [r.table_name, r.cols]));
  assert.equal(byTable.store_niches, "id,org_id,store_id,name,category,score,evidence,status,created_at,updated_at");
  assert.equal(byTable.store_brand_kits, "id,org_id,store_id,names,story,palette,voice,status,created_at,updated_at");
  assert.equal(byTable.store_pages, "id,org_id,store_id,slug,title,sections,status,created_at,updated_at");
  assert.equal(byTable.library_themes, "id,org_id,name,tokens,created_at,updated_at");
  assert.equal(byTable.store_theme_assignments, "id,org_id,store_id,library_theme_id,overrides,created_at,updated_at");
  for (const table of ["store_niches", "store_brand_kits", "store_pages", "library_themes", "store_theme_assignments"]) {
    const { rows: rls } = await ctx.app.query("SELECT relrowsecurity, relforcerowsecurity FROM pg_class WHERE relname = $1", [table]);
    assert.equal(rls[0].relrowsecurity, true, `${table} RLS enabled`);
    assert.equal(rls[0].relforcerowsecurity, true, `${table} RLS forced`);
    const { rows: policies } = await ctx.app.query("SELECT policyname FROM pg_policies WHERE tablename = $1", [table]);
    assert.deepEqual(policies.map((r) => r.policyname), ["org_isolation"], `${table} policy`);
  }
  const { rows: machine } = await ctx.owner.query(
    "SELECT entity, from_status, to_status FROM state_transitions WHERE entity = ANY($1) ORDER BY entity, from_status NULLS FIRST, to_status",
    [["stores", "store_niches", "store_brand_kits", "store_pages"]],
  );
  assert.equal(machine.length, 18, "9 stores + 3 niches + 3 brand kits + 3 pages = 18");
  const { rows: total } = await ctx.owner.query("SELECT COUNT(*)::int AS n FROM state_transitions");
  assert.equal(total[0].n, 841, "294 + 8 (0049 multi-store part 2) + 4 (0050 multi-store part 3) + 29 (0051 B2B core) + 18 (0052 D2C extensions) + 29 (0053 multi-vendor) + 3 (0054 strategy engine) + 5 (0055 ux delight) + 30 (0056 p1 growth) + 28 (0057 p2 growth) + 22 (0058 agentic commerce) + 22 (0059 ads hub) + 10 (0060 notifications) + 4 (0061 bi_profit_leaks) + 18 (0062 cx reliability: 8 supplier_disputes + 5 fraud_reviews + 5 dunning_attempts) + 17 (0063 cx experience: 5 loyalty_programs + 4 gift_cards + 5 size_exchanges + 3 creator_content) + 47 (0064 advanced modules: 3 pim_attribute_sets + 4 pim_enrichments + 3 pim_bulk_edits + 5 merch_rules + 7 saas_subscriptions + 7 saas_invoices + 5 saas_kyc_cases + 2 api_keys + 5 merchant_signups + 3 partner_sessions + 3 app_listings) + 40 (0065 bi wave 2: 4 bi_kpi_breaches + 7 bi_lifecycle_stages + 5 bi_lifecycle_actions + 7 bi_incubator_ideas + 6 bi_price_experiments + 7 bi_portfolio_budgets + 4 bi_return_recommendations) + 44 (0066: 4 slo_breaches + 4 drills + 4 cdn_invalidations + 5 mfa + 3 rate_blocks + 5 dsar + 7 consent + 3 retention_runs + 5 a11y + 4 dlq) + 63 (0067) + 17 (0068 voice: 13 voice_sessions + 4 voice_suggestions) + 3 (0069 llm brain: 3 brain_cycles) = 755 + 63 (0067: 4 b2b2c_channels + 5 b2b2c_orders + 6 preorder_reservations + 4 digital_deliveries + 4 curated_boxes + 5 live_events + 6 distributor_accounts + 3 b2b_proforma_invoices + 6 b2b_contracts + 6 b2b_collections + 8 b2b_edi_documents + 6 substitute_proposals) + 17 (0068 voice: 13 voice_sessions + 4 voice_suggestions) + 3 (0069 llm brain: 3 brain_cycles) + 3 (0071 owner_conversations) + 13 (0072 whatsapp) + 35 (0073 supplier fallbacks) + 19 (0074: 1 fulfillments + 5 shipment_carriers + 13 shipment_ndr_cases)  + 16 (0075: 5 telegram_bots + 3 telegram_chats + 5 telegram_monitored_channels + 3 telegram_listings) = 841");
});

test("multi-store: the lifecycle walks draft → configured → tested → staged → live → paused → live → archived, and refuses a jump", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const store = await seedQaReadyStore(orgId, "ms-life");
  const walk = async (to) => runAsOrg(orgId, async (c) => transitionStore(c, orgId, store.id, to));
  await walk("configured");
  await walk("tested"); // the QA gate runs here and passes
  const staged = await runAsOrg(orgId, async (c) => stageStore(c, orgId, store.id, {}));
  assert.equal(staged.store.status, "staged");
  assert.equal(staged.revision.status, "draft");
  const published = await runAsOrg(orgId, async (c) => publishStore(c, orgId, store.id, {}));
  assert.equal(published.store.status, "live");
  assert.equal(published.revision.status, "published");
  await walk("paused");
  await walk("live");
  await walk("archived");
  const final = await runAsOrg(orgId, async (c) => {
    const { rows: [row] } = await c.query("SELECT status FROM stores WHERE id = $1", [store.id]);
    return row;
  });
  assert.equal(final.status, "archived");
  const org2 = randomUUID();
  const store2 = await seedStore(org2, "ms-jump");
  await assert.rejects(
    runAsOrg(org2, async (c) => transitionStore(c, org2, store2.id, "live")),
    (err) => err.code === "invalid_transition",
    "draft cannot jump to live — it must be configured, tested, and staged first",
  );
  // 'active' stays a valid stored value (legacy sellable state).
  const store3 = await seedStore(randomUUID(), "ms-legacy", "active");
  assert.equal(store3.status, "active");
});

test("multi-store: niche scoring is a fixed formula over real evidence, and acceptance creates the store", { skip: !hasDb && skipReason }, async () => {
  // 0.40×80 + 0.25×100 (1500 bps → 100) + 0.20×70 + 0.15×80 = 83.
  assert.equal(scoreNiche({ competitorCount: 2, demandIndex: 80, avgMarginBps: 1500, saturationIndex: 30 }), 83);
  assert.throws(() => scoreNiche({ competitorCount: 2, demandIndex: 80 }), (err) => err.code === "niche_evidence_incomplete");
  const orgId = randomUUID();
  await seedOrg(orgId, "ms-niche");
  const niche = await runAsOrg(orgId, async (c) => proposeNiche(c, orgId, {
    name: "Handwoven scarves",
    category: "Fashion",
    evidence: { competitorCount: 2, demandIndex: 80, avgMarginBps: 1500, saturationIndex: 30 },
  }));
  assert.equal(niche.status, "proposed");
  assert.equal(Number(niche.score), 83);
  const accepted = await runAsOrg(orgId, async (c) => acceptNiche(c, orgId, niche.id, { storeSlug: "scarves", storeName: "Scarves & Co" }));
  assert.equal(accepted.niche.status, "accepted");
  assert.equal(accepted.store.status, "draft");
  assert.equal(accepted.store.slug, "scarves");
  assert.equal(accepted.niche.store_id, accepted.store.id);
  const niches = await runAsOrg(orgId, async (c) => listNiches(c, orgId, {}));
  assert.equal(niches.length, 1);
  const niche2 = await runAsOrg(orgId, async (c) => proposeNiche(c, orgId, {
    name: "Pet rocks",
    category: "Toys",
    evidence: { competitorCount: 40, demandIndex: 10, avgMarginBps: 100, saturationIndex: 95 },
  }));
  assert.equal(Number(niche2.score), 4 + 2.5 + 1 + 0, "0.40×10 + 0.25×10 + 0.20×5 + 0.15×0 = 7.5");
  const rejected = await runAsOrg(orgId, async (c) => rejectNiche(c, orgId, niche2.id));
  assert.equal(rejected.status, "rejected");
});

test("multi-store: a brand kit approves, then applies its palette as a library theme and its story as a draft page", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const store = await seedStore(orgId, "ms-brand");
  const kit = await runAsOrg(orgId, async (c) => createBrandKit(c, orgId, store.id, {
    names: ["Scarves & Co", "Weave & Co"],
    story: "Handwoven scarves from Surat, made to last.",
    palette: { colors: { primary: "#7c3aed", accent: "#f59e0b" } },
    voice: "Warm, honest, craft-first.",
  }));
  assert.equal(kit.status, "draft");
  await assert.rejects(
    runAsOrg(orgId, async (c) => createBrandKit(c, orgId, store.id, {
      names: ["Bad"], story: "x", palette: { colors: { primary: "not-a-color" } }, voice: "",
    })),
    (err) => err.code === "invalid_palette",
  );
  const approved = await runAsOrg(orgId, async (c) => approveBrandKit(c, orgId, kit.id));
  assert.equal(approved.status, "approved");
  const applied = await runAsOrg(orgId, async (c) => applyBrandKit(c, orgId, kit.id));
  assert.equal(applied.status, "applied");
  const themes = await runAsOrg(orgId, async (c) => listLibraryThemes(c, orgId));
  assert.equal(themes.length, 1);
  assert.equal(themes[0].name, "ms-brand Store brand theme");
  const storeTheme = await runAsOrg(orgId, async (c) => getStoreTheme(c, orgId, store.id));
  assert.equal(storeTheme.source, "library");
  assert.equal(storeTheme.tokens.colors.primary, "#7c3aed");
  const pages = await runAsOrg(orgId, async (c) => listStorePages(c, orgId, store.id));
  assert.equal(pages.length, 1);
  assert.equal(pages[0].slug, "our-story");
  assert.equal(pages[0].status, "draft", "the story page stays draft — the owner publishes it");
});

test("multi-store: pages validate sections, publish, render with the store theme, and name missing references", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const store = await seedStore(orgId, "ms-pages");
  await assert.rejects(
    runAsOrg(orgId, async (c) => createStorePage(c, orgId, store.id, {
      slug: "home", title: "Home", sections: [{ type: "carousel", content: {} }],
    })),
    (err) => err.code === "invalid_section_type",
  );
  const page = await runAsOrg(orgId, async (c) => createStorePage(c, orgId, store.id, {
    slug: "home",
    title: "Home",
    sections: [
      { type: "hero", content: { heading: "Welcome to the store", subheading: "Real things, honestly priced." } },
      { type: "story", content: { title: "Our story", body: "We started in Surat." } },
      { type: "collection_grid", content: { collectionSlug: "no-such-collection" } },
      { type: "faq", content: { items: [{ q: "Do you ship?", a: "Yes, across India." }] } },
    ],
  }));
  assert.equal(page.status, "draft");
  await assert.rejects(
    runAsOrg(orgId, async (c) => renderStorePage(c, orgId, store.id, "home")),
    (err) => err.code === "store_page_not_published",
    "a draft page never renders",
  );
  const published = await runAsOrg(orgId, async (c) => publishStorePage(c, orgId, page.id));
  assert.equal(published.status, "published");
  const rendered = await runAsOrg(orgId, async (c) => renderStorePage(c, orgId, store.id, "home"));
  assert.match(rendered.html, /Welcome to the store/);
  assert.match(rendered.html, /We started in Surat\./);
  assert.match(rendered.html, /Do you ship\?/);
  assert.match(rendered.html, /Collection “no-such-collection” not found/);
  const unpublished = await runAsOrg(orgId, async (c) => unpublishStorePage(c, orgId, page.id));
  assert.equal(unpublished.status, "draft");
});

test("multi-store: the theme library saves once, applies to many stores, and overrides merge over the library tokens", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const a = await seedStore(orgId, "ms-theme-a");
  const b = await seedStore(orgId, "ms-theme-b");
  await assert.rejects(
    runAsOrg(orgId, async (c) => saveLibraryTheme(c, orgId, { name: "Bad", tokens: { colors: { primary: "red" } } })),
    (err) => err.code === "invalid_theme_tokens",
  );
  const theme = await runAsOrg(orgId, async (c) => saveLibraryTheme(c, orgId, {
    name: "Autumn",
    tokens: { colors: { primary: "#92400e", accent: "#f59e0b" } },
  }));
  await runAsOrg(orgId, async (c) => applyThemeToStore(c, orgId, a.id, theme.id, { colors: { accent: "#111827" } }));
  await runAsOrg(orgId, async (c) => applyThemeToStore(c, orgId, b.id, theme.id, {}));
  const themeA = await runAsOrg(orgId, async (c) => getStoreTheme(c, orgId, a.id));
  assert.equal(themeA.tokens.colors.primary, "#92400e", "library token survives");
  assert.equal(themeA.tokens.colors.accent, "#111827", "the override wins");
  const themeB = await runAsOrg(orgId, async (c) => getStoreTheme(c, orgId, b.id));
  assert.equal(themeB.tokens.colors.accent, "#f59e0b", "no override, the library token shows");
  const storeC = await seedStore(orgId, "ms-theme-c");
  const themeC = await runAsOrg(orgId, async (c) => getStoreTheme(c, orgId, storeC.id));
  assert.equal(themeC.source, "default", "no assignment and no active theme means the defaults");
});

test("multi-store: the portfolio lists every store, paginated with no count cap, and stays isolated per org", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  for (let i = 0; i < 25; i++) await seedStore(orgId, `ms-port-${String(i).padStart(2, "0")}`);
  const page1 = await runAsOrg(orgId, async (c) => listStoresPortfolio(c, orgId, { limit: 20, offset: 0 }));
  assert.equal(page1.total, 25);
  assert.equal(page1.stores.length, 20, "page 1 holds 20");
  const page2 = await runAsOrg(orgId, async (c) => listStoresPortfolio(c, orgId, { limit: 20, offset: 20 }));
  assert.equal(page2.stores.length, 5, "page 2 holds the remaining 5 — no store is dropped by a cap");
  assert.equal(page1.stores[0].status, "draft");
  assert.equal(page1.stores[0].products, 0);
  assert.equal(page1.stores[0].open_incidents, 0);
  assert.equal(page1.stores[0].latest_revenue_minor, null, "no truth rollup yet — unknown, never zero");
  const orgB = randomUUID();
  const other = await runAsOrg(orgB, async (c) => listStoresPortfolio(c, orgB, {}));
  assert.equal(other.total, 0, "another org sees none of this org's stores");
});

test("multi-store part 2: migration 0049 creates the five tables with RLS forced + 8 new machine rows (state total 841) + store_qa probe", { skip: !hasDb && skipReason }, async () => {
  const { rows } = await ctx.app.query(
    "SELECT table_name, string_agg(column_name, ',' ORDER BY ordinal_position) AS cols FROM information_schema.columns WHERE table_schema = 'public' AND table_name = ANY($1) GROUP BY table_name",
    [["store_domain_status", "store_psp_configs", "store_seo_checks", "store_policies", "store_qa_runs"]],
  );
  assert.equal(rows.length, 5, "all five tables must exist");
  const byTable = Object.fromEntries(rows.map((r) => [r.table_name, r.cols]));
  assert.equal(byTable.store_domain_status, "id,org_id,store_id,domain_id,mapping_verified,cert_status,cert_verified_at,checked_at,details");
  assert.equal(byTable.store_psp_configs, "id,org_id,store_id,provider,mode,vault_ref,status,created_at,updated_at");
  assert.equal(byTable.store_seo_checks, "id,org_id,store_id,item,status,evidence,checked_at");
  assert.equal(byTable.store_policies, "id,org_id,store_id,kind,body,facts,status,created_at,updated_at");
  assert.equal(byTable.store_qa_runs, "id,org_id,store_id,status,checks,created_at");
  for (const table of ["store_domain_status", "store_psp_configs", "store_seo_checks", "store_policies", "store_qa_runs"]) {
    const { rows: rls } = await ctx.app.query("SELECT relrowsecurity, relforcerowsecurity FROM pg_class WHERE relname = $1", [table]);
    assert.equal(rls[0].relrowsecurity, true, `${table} RLS enabled`);
    assert.equal(rls[0].relforcerowsecurity, true, `${table} RLS forced`);
  }
  const { rows: machine } = await ctx.owner.query(
    "SELECT entity, from_status, to_status FROM state_transitions WHERE entity = ANY($1) ORDER BY entity, from_status NULLS FIRST, to_status",
    [["store_psp_configs", "store_policies"]],
  );
  assert.equal(machine.length, 8, "4 PSP + 4 policy rows");
  const { rows: total } = await ctx.owner.query("SELECT COUNT(*)::int AS n FROM state_transitions");
  assert.equal(total[0].n, 841, "294 + 8 (0049 multi-store part 2) + 4 (0050 multi-store part 3) + 29 (0051 B2B core) + 18 (0052 D2C extensions) + 29 (0053 multi-vendor) + 3 (0054 strategy engine) + 5 (0055 ux delight) + 30 (0056 p1 growth) + 28 (0057 p2 growth) + 22 (0058 agentic commerce) + 22 (0059 ads hub) + 10 (0060 notifications) + 4 (0061 bi_profit_leaks) + 18 (0062 cx reliability: 8 supplier_disputes + 5 fraud_reviews + 5 dunning_attempts) + 17 (0063 cx experience: 5 loyalty_programs + 4 gift_cards + 5 size_exchanges + 3 creator_content) + 47 (0064 advanced modules: 3 pim_attribute_sets + 4 pim_enrichments + 3 pim_bulk_edits + 5 merch_rules + 7 saas_subscriptions + 7 saas_invoices + 5 saas_kyc_cases + 2 api_keys + 5 merchant_signups + 3 partner_sessions + 3 app_listings) + 40 (0065 bi wave 2: 4 bi_kpi_breaches + 7 bi_lifecycle_stages + 5 bi_lifecycle_actions + 7 bi_incubator_ideas + 6 bi_price_experiments + 7 bi_portfolio_budgets + 4 bi_return_recommendations) + 44 (0066: 4 slo_breaches + 4 drills + 4 cdn_invalidations + 5 mfa + 3 rate_blocks + 5 dsar + 7 consent + 3 retention_runs + 5 a11y + 4 dlq) + 63 (0067) + 17 (0068 voice: 13 voice_sessions + 4 voice_suggestions) + 3 (0069 llm brain: 3 brain_cycles) = 755 + 63 (0067: 4 b2b2c_channels + 5 b2b2c_orders + 6 preorder_reservations + 4 digital_deliveries + 4 curated_boxes + 5 live_events + 6 distributor_accounts + 3 b2b_proforma_invoices + 6 b2b_contracts + 6 b2b_collections + 8 b2b_edi_documents + 6 substitute_proposals) + 17 (0068 voice: 13 voice_sessions + 4 voice_suggestions) + 3 (0069 llm brain: 3 brain_cycles) + 3 (0071 owner_conversations) + 13 (0072 whatsapp) + 35 (0073 supplier fallbacks) + 19 (0074: 1 fulfillments + 5 shipment_carriers + 13 shipment_ndr_cases)  + 16 (0075: 5 telegram_bots + 3 telegram_chats + 5 telegram_monitored_channels + 3 telegram_listings) = 841");
  const { rows: [incidents] } = await ctx.owner.query(
    "SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint WHERE conrelid = 'ai_incidents'::regclass AND conname = 'ai_incidents_probe_check'",
  );
  assert.match(incidents.def, /store_qa/, "ai_incidents probe CHECK gains store_qa");
});

test("multi-store part 2: domain verification proves the mapping by fetching the store and never claims a cert over http", { skip: !hasDb && skipReason }, async () => {
  const http = await import("node:http");
  const orgId = randomUUID();
  const store = await seedStore(orgId, "ms-domain");
  const server = http.createServer((req, res) => { res.writeHead(200, { "content-type": "text/html" }); res.end(`<html><body>${store.name} — welcome</body></html>`); });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;
  try {
    const { rows: [domain] } = await runAsOrg(orgId, async (c) => {
      const r = await c.query("INSERT INTO domains (store_id, hostname, is_primary, verified_at) VALUES ($1, $2, true, now()) RETURNING id", [store.id, "ms-domain.example.test"]);
      return r;
    });
    const ok = await runAsOrg(orgId, async (c) => verifyStoreDomain(c, orgId, store.id, domain.id, { probeUrl: `http://127.0.0.1:${port}/` }));
    assert.equal(ok.mapping_verified, true, "the probe fetched the store and found its name");
    assert.equal(ok.cert_status, "unknown", "http proves the mapping, never the certificate");
    assert.equal(ok.details.httpStatus, 200);
    // A probe that cannot reach anything records the failure.
    const failed = await runAsOrg(orgId, async (c) => verifyStoreDomain(c, orgId, store.id, domain.id, { probeUrl: "http://127.0.0.1:1/" }));
    assert.equal(failed.mapping_verified, false);
    assert.match(failed.details.error ?? "", /./, "the failure is recorded with its error");
    // An https probe with no TLS server behind it fails honestly.
    const tls = await runAsOrg(orgId, async (c) => verifyStoreDomain(c, orgId, store.id, domain.id, { probeUrl: `https://127.0.0.1:${port}/` }));
    assert.equal(tls.mapping_verified, false);
    assert.equal(tls.cert_status, "unknown");
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test("multi-store part 2: PSP configs take vault refs only, and live mode needs the owner's yes", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const store = await seedStore(orgId, "ms-psp");
  await assert.rejects(
    runAsOrg(orgId, async (c) => configureStorePsp(c, orgId, store.id, { provider: "test", mode: "test", vaultRef: "sk_live_123" })),
    (err) => err.code === "psp_vault_ref_required",
    "a plaintext key is refused — vault refs only",
  );
  await assert.rejects(
    runAsOrg(orgId, async (c) => configureStorePsp(c, orgId, store.id, { provider: "stripe", mode: "test", vaultRef: "vault://test/stripe" })),
    (err) => err.code === "unknown_psp_provider",
  );
  await assert.rejects(
    runAsOrg(orgId, async (c) => configureStorePsp(c, orgId, store.id, { provider: "test", mode: "live", vaultRef: "vault://test/psp" })),
    (err) => err.code === "live_psp_needs_approval",
    "live mode without the owner's yes is refused",
  );
  const config = await runAsOrg(orgId, async (c) => configureStorePsp(c, orgId, store.id, { provider: "test", mode: "test", vaultRef: "vault://test/psp" }));
  assert.equal(config.status, "draft");
  const active = await runAsOrg(orgId, async (c) => activateStorePsp(c, orgId, config.id));
  assert.equal(active.status, "active");
  const disabled = await runAsOrg(orgId, async (c) => disableStorePsp(c, orgId, config.id));
  assert.equal(disabled.status, "disabled");
  const reactivated = await runAsOrg(orgId, async (c) => activateStorePsp(c, orgId, config.id));
  assert.equal(reactivated.status, "active");
});

test("multi-store part 2: policies never publish with missing facts or placeholders", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const store = await seedStore(orgId, "ms-policy");
  const incomplete = await runAsOrg(orgId, async (c) => generateStorePolicy(c, orgId, store.id, "returns", { contactEmail: "owner@example.test" }));
  assert.deepEqual(incomplete.facts.missing, ["returnsWindowDays"], "the missing fact is named, not guessed");
  assert.doesNotMatch(incomplete.body, /returnsWindowDays|TODO|placeholder/i, "the body carries no placeholder for the missing fact");
  const approved = await runAsOrg(orgId, async (c) => approveStorePolicy(c, orgId, incomplete.id));
  assert.equal(approved.status, "approved");
  await assert.rejects(
    runAsOrg(orgId, async (c) => publishStorePolicy(c, orgId, incomplete.id)),
    (err) => err.code === "store_policy_facts_missing",
    "a policy with missing facts can never be published",
  );
  const complete = await runAsOrg(orgId, async (c) => generateStorePolicy(c, orgId, store.id, "returns", { contactEmail: "owner@example.test", returnsWindowDays: 30 }));
  assert.deepEqual(complete.facts.missing, []);
  assert.match(complete.body, /within 30 days/);
  const approved2 = await runAsOrg(orgId, async (c) => approveStorePolicy(c, orgId, complete.id));
  const published = await runAsOrg(orgId, async (c) => publishStorePolicy(c, orgId, approved2.id));
  assert.equal(published.status, "published");
});

test("multi-store part 2: the SEO checklist is computed from real data — it fails honestly on an empty store", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const empty = await seedStore(orgId, "ms-seo-empty");
  const emptyResults = await runAsOrg(orgId, async (c) => runSeoChecklist(c, orgId, empty.id));
  assert.equal(emptyResults.title.status, "fail");
  assert.equal(emptyResults.description.status, "fail");
  assert.equal(emptyResults.sitemap.status, "pass", "the fixed paths always give a sitemap — 6 URLs even with no content");
  assert.equal(emptyResults.sitemap.evidence.urlCount, 6);
  assert.equal(emptyResults.structured_data.status, "fail");
  const ready = await seedQaReadyStore(orgId, "ms-seo-ready");
  const readyResults = await runAsOrg(orgId, async (c) => runSeoChecklist(c, orgId, ready.id));
  assert.equal(readyResults.title.status, "pass");
  assert.equal(readyResults.description.status, "pass");
  assert.equal(readyResults.sitemap.status, "pass");
  assert.equal(readyResults.structured_data.status, "pass");
  assert.equal(readyResults.structured_data.evidence.priceMinor, 1999);
});

test("multi-store part 2: the QA suite passes a ready store and blocks a bare store with an incident + a refused transition", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const ready = await seedQaReadyStore(orgId, "ms-qa-ready");
  // A second store with a real placed order, so the isolation
  // check has another store to leak from (and proves it does not).
  const other = await seedStore(orgId, "ms-qa-other");
  await runAsOrg(orgId, async (c) => {
    const { rows: [product] } = await c.query(
      "INSERT INTO products (store_id, slug, name, description, status) VALUES ($1, $2, $3, $4, 'active') RETURNING id",
      [other.id, "ms-qa-other-widget", "Other Widget", "Other widget."],
    );
    const { rows: [variant] } = await c.query(
      "INSERT INTO product_variants (product_id, sku, price_minor, currency, status) VALUES ($1, $2, 1999, 'USD', 'active') RETURNING id",
      [product.id, "ms-qa-other-SKU"],
    );
    const { rows: [quote] } = await c.query(
      "INSERT INTO price_quotes (variant_id, unit_price_minor, currency, valid_from, valid_until) VALUES ($1, 1999, 'USD', now(), now() + interval '1 hour') RETURNING id",
      [variant.id],
    );
    const { rows: [cart] } = await c.query(
      "INSERT INTO carts (store_id, session_token_hash, currency, expires_at) VALUES ($1, $2, 'USD', now() + interval '1 day') RETURNING id",
      [other.id, createHash("sha256").update("ms-qa-other-cart").digest("hex")],
    );
    await c.query("INSERT INTO cart_items (cart_id, variant_id, quantity, unit_price_minor, currency) VALUES ($1, $2, 1, 1999, 'USD')", [cart.id, variant.id]);
    const { rows: [checkout] } = await c.query(
      "INSERT INTO checkout_sessions (cart_id, currency, expires_at) VALUES ($1, 'USD', now() + interval '1 hour') RETURNING id",
      [cart.id],
    );
    await c.query("INSERT INTO checkout_lines (checkout_id, variant_id, quote_id, quantity, unit_price_minor, currency) VALUES ($1, $2, $3, 1, 1999, 'USD')", [checkout.id, variant.id, quote.id]);
    await c.query("INSERT INTO shipping_rules (org_id, store_id, country, rate_minor, currency) VALUES ($1, $2, 'US', 499, 'USD')", [orgId, other.id]);
    await c.query("INSERT INTO tax_rules (org_id, store_id, country, name, rate_bps, inclusive) VALUES ($1, $2, 'US', 'US Sales Tax', 1000, false)", [orgId, other.id]);
    const priced = await priceCheckout(c, { checkoutId: checkout.id, country: "US" });
    const { rows: [customer] } = await c.query("INSERT INTO customers (org_id, email, name, status) VALUES ($1, $2, $3, 'active') RETURNING id", [orgId, "qa-other@example.test", "QA Other"]);
    const { rows: [seq] } = await c.query("SELECT nextval('order_number_seq') AS n");
    const orderNumber = `ORD-${String(seq.n).padStart(6, "0")}`;
    await c.query(
      `INSERT INTO merchant_orders (store_id, checkout_id, order_number, status, currency, customer_id, freight_minor, tax_minor, discount_minor, price_quote_id)
       VALUES ($1, $2, $3, 'placed', 'USD', $4, $5, $6, $7, $8)`,
      [other.id, checkout.id, orderNumber, customer.id, priced.freightMinor, priced.taxMinor, priced.discountMinor, priced.id],
    );
  });
  const qa = await runAsOrg(orgId, async (c) => runStoreQa(c, orgId, ready.id));
  assert.equal(qa.pass, true, `all 8 checks pass: ${JSON.stringify(qa.checks.filter((x) => !x.pass))}`);
  assert.deepEqual(qa.checks.map((c) => c.check), ["renders", "checkout", "offers", "seo", "policies", "payment", "localization", "isolation"]);
  assert.equal(qa.checks.find((c) => c.check === "isolation").evidence.otherStores, 1);
  const bare = await seedStore(orgId, "ms-qa-bare");
  const bareQa = await runAsOrg(orgId, async (c) => runStoreQa(c, orgId, bare.id));
  assert.equal(bareQa.pass, false);
  assert.equal(bareQa.checks.find((c) => c.check === "checkout").pass, false);
  assert.equal(bareQa.checks.find((c) => c.check === "offers").pass, false);
  assert.equal(bareQa.checks.find((c) => c.check === "policies").pass, false);
  assert.equal(bareQa.checks.find((c) => c.check === "payment").pass, false);
  const { rows: [incident] } = await runAsOrg(orgId, async (c) => {
    const r = await c.query("SELECT probe, severity, store_id, title FROM ai_incidents WHERE store_id = $1 AND probe = 'store_qa' ORDER BY created_at DESC LIMIT 1", [bare.id]);
    return r;
  });
  assert.equal(incident.probe, "store_qa");
  assert.equal(incident.severity, "high");
  assert.match(incident.title, /Store QA failed/);
  // The gate: configured → tested is refused while QA fails.
  await runAsOrg(orgId, async (c) => transitionStore(c, orgId, bare.id, "configured"));
  await assert.rejects(
    runAsOrg(orgId, async (c) => transitionStore(c, orgId, bare.id, "tested")),
    (err) => err.code === "store_qa_failed",
    "a store that fails QA cannot advance",
  );
});

test("multi-store part 2: publish twice, then roll back — the store stays live on the earlier snapshot", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const store = await seedQaReadyStore(orgId, "ms-rollback");
  await runAsOrg(orgId, async (c) => transitionStore(c, orgId, store.id, "configured"));
  await runAsOrg(orgId, async (c) => transitionStore(c, orgId, store.id, "tested"));
  await runAsOrg(orgId, async (c) => stageStore(c, orgId, store.id, {}));
  const v1 = await runAsOrg(orgId, async (c) => publishStore(c, orgId, store.id, {}));
  assert.equal(v1.store.status, "live");
  assert.equal(v1.revision.revision_number, 2, "revision 1 is the staged draft, revision 2 is the first publish");
  // A content change, then a republish while live.
  await runAsOrg(orgId, async (c) => {
    const { rows: [page] } = await c.query("SELECT id FROM store_pages WHERE store_id = $1 AND slug = 'home'", [store.id]);
    await c.query("UPDATE store_pages SET sections = $2::jsonb WHERE id = $1", [page.id, JSON.stringify([{ type: "hero", content: { heading: "New headline", subheading: "Changed." } }])]);
  });
  const v2 = await runAsOrg(orgId, async (c) => publishStore(c, orgId, store.id, {}));
  assert.equal(v2.store.status, "live", "a republish keeps the store live");
  assert.equal(v2.revision.revision_number, 3);
  const rolled = await runAsOrg(orgId, async (c) => rollbackStore(c, orgId, store.id, {}));
  assert.equal(rolled.store.status, "live");
  assert.equal(rolled.rolledBackFrom, 3);
  assert.equal(rolled.rolledBackTo, 2);
  assert.match(rolled.revision.note, /rollback to revision 2/);
  assert.equal(rolled.revision.snapshot.pages[0].sections[0].content.heading, "ms-rollback Store Home", "the rolled-back snapshot is the v1 content, not the changed headline");
  const revisions = await runAsOrg(orgId, async (c) => listStoreRevisions(c, orgId, store.id, {}));
  assert.equal(revisions[0].status, "published");
  assert.equal(revisions[0].revision_number, 4);
  assert.equal(revisions.filter((r) => r.status === "published").length, 1, "exactly one published revision per store");
});
