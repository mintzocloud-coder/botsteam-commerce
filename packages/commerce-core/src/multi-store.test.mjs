import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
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

test("multi-store: migration 0048 creates the five tables with RLS forced + 18 new machine rows (state total 294)", { skip: !hasDb && skipReason }, async () => {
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
  assert.equal(total[0].n, 294, "276 + 18 (0048 multi-store core) = 294");
});

test("multi-store: the lifecycle walks draft → configured → tested → staged → live → paused → live → archived, and refuses a jump", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const store = await seedStore(orgId, "ms-life");
  const walk = async (to) => runAsOrg(orgId, async (c) => transitionStore(c, orgId, store.id, to));
  await walk("configured");
  await walk("tested");
  await walk("staged");
  await walk("live");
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
