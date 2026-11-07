import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { getActiveTheme, resolveTokens, DEFAULT_TOKENS } from "./theme.mjs";
import { setupTestDb, teardownTestDb, asOrg, hasDb, skipReason } from "../../../packages/commerce-core/src/db-setup.mjs";

// Real-Postgres tests for the P2-02 theme module. Test files run
// serially (root test script: --test-concurrency=1) because every
// file resets the same disposable database.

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
  fonts: { body: "Georgia, serif", heading: "Georgia, serif" },
};

test("p2-02: the active theme loads; spacing defaults apply; no theme means defaults", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const storeId = await asOrg(ctx.app, orgId, async (c) => {
    await c.query("INSERT INTO organizations (id, slug, name) VALUES ($1, $2, $3)", [orgId, "theme-store", "Theme Store Org"]);
    const { rows: [brand] } = await c.query("INSERT INTO brands (org_id, slug, name) VALUES ($1, $2, $3) RETURNING id", [
      orgId,
      "theme-store-brand",
      "Theme Store Brand",
    ]);
    const { rows: [store] } = await c.query(
      "INSERT INTO stores (org_id, brand_id, slug, name, default_currency) VALUES ($1, $2, $3, $4, 'INR') RETURNING id",
      [orgId, brand.id, "theme-store-store", "Theme Store Store"],
    );
    return store.id;
  });
  // No theme yet: defaults.
  const none = await asOrg(ctx.app, orgId, async (c) => getActiveTheme(c, orgId, storeId));
  assert.equal(none, null);
  assert.deepEqual(resolveTokens(null), DEFAULT_TOKENS);
  // One active theme (without spacing — defaults fill in) + one inactive.
  await asOrg(ctx.app, orgId, async (c) => {
    await c.query("INSERT INTO themes (org_id, store_id, name, tokens, is_active) VALUES ($1, $2, $3, $4::jsonb, true)", [
      orgId,
      storeId,
      "Serif",
      JSON.stringify(TOKENS),
    ]);
    await c.query("INSERT INTO themes (org_id, store_id, name, tokens, is_active) VALUES ($1, $2, $3, $4::jsonb, false)", [
      orgId,
      storeId,
      "Sans",
      JSON.stringify({ ...TOKENS, fonts: { body: "Arial, sans-serif", heading: "Arial, sans-serif" } }),
    ]);
  });
  const active = await asOrg(ctx.app, orgId, async (c) => getActiveTheme(c, orgId, storeId));
  assert.equal(active.name, "Serif");
  const resolved = resolveTokens(active);
  assert.equal(resolved.fonts.body, "Georgia, serif");
  assert.equal(resolved.spacing.radius, "8px", "spacing defaults apply");
  assert.equal(resolved.spacing.containerMaxWidth, 1200);
  // A theme with empty tokens (the wizard's default) renders with
  // the built-in defaults instead of crashing the storefront.
  assert.deepEqual(resolveTokens({ tokens: {} }), DEFAULT_TOKENS);
  // A partial theme keeps its own values and defaults the rest;
  // an invalid value still fails.
  const partial = resolveTokens({ tokens: { colors: { accent: "#ff0000" } } });
  assert.equal(partial.colors.accent, "#ff0000");
  assert.equal(partial.colors.background, DEFAULT_TOKENS.colors.background);
  assert.throws(() => resolveTokens({ tokens: { colors: { accent: "red" } } }), /#rgb or #rrggbb/);
});
