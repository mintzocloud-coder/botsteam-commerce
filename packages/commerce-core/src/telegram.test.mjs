// @botsteam-commerce/commerce-core — Telegram Bot engine tests (Wave 0075).
// Real-Postgres tests. SKIP loudly when no database is configured.
//   TEST_DATABASE_URL=<redacted>
// Test files run serially because every file resets the same disposable database.
// DO NOT run concurrently with other DB-backed suites: setupTestDb drops every table.
import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { setupTestDb, teardownTestDb, asOrg, hasDb, skipReason } from "./db-setup.mjs";
import { setPolicy } from "./ai-manager.mjs";
import {
  parseTelegramIntent,
  registerTelegramBot,
  getTelegramBot,
  bindTelegramChat,
  verifyTelegramWebhookSecret,
  resolveTelegramWebhook,
  handleTelegramUpdate,
  sendTelegramMessage,
  checkProductStock,
  createListDrafts,
  publishTelegramListings,
  requestTelegramPublish,
  listTelegramCommands,
  listTelegramListings,
  runTelegramUpdatePoll,
  TELEGRAM_CHANNELS,
} from "./telegram.mjs";
import { registerSupplier, walkCapability } from "./supplier-capabilities.mjs";

const TABLES = ["telegram_bots", "telegram_chats", "telegram_commands", "telegram_monitored_channels", "telegram_product_mentions", "telegram_listings"];
const EXPECTED_COLUMNS = {
  telegram_bots: ["id", "org_id", "username", "token_ref", "webhook_secret_ref", "status", "last_update_id", "created_at", "updated_at"],
  telegram_chats: ["id", "org_id", "telegram_chat_id", "conversation_id", "bound_by", "bound_at", "status", "created_at", "updated_at"],
  telegram_commands: ["id", "org_id", "chat_id", "update_id", "command", "intent", "reply", "executed", "approval_id", "action_plan_id", "created_at"],
  telegram_monitored_channels: ["id", "org_id", "channel_id", "title", "status", "added_at", "created_at", "updated_at"],
  telegram_product_mentions: ["id", "org_id", "channel_id", "message_id", "raw_text", "parsed_name", "parsed_sku", "parsed_price_minor", "parsed_currency", "matched_product_id", "matched_supplier_product_id", "match_kind", "match_confidence", "stock_status", "stock_checked_at", "stock_source", "created_at"],
  telegram_listings: ["id", "org_id", "product_id", "store_id", "channel", "status", "approval_id", "listed_at", "created_at", "updated_at"],
};
const EXPECTED_MACHINE_ROWS = {
  telegram_bots: 5,
  telegram_chats: 3,
  telegram_monitored_channels: 5,
  telegram_listings: 3,
};

const TOKEN_REF = "vault://tg/test-token";
const WEBHOOK_REF = "vault://tg/test-webhook-secret";
const TOKEN_SECRET = "test-bot-token-123";
const WEBHOOK_SECRET = "test-webhook-secret-abc";

function resolveSecret(ref) {
  if (ref === TOKEN_REF) return TOKEN_SECRET;
  if (ref === WEBHOOK_REF) return WEBHOOK_SECRET;
  throw new Error(`unexpected vault ref in test: ${ref}`);
}

// Stub fetch: records every call; sendMessage and getUpdates
// both answer OK without ever touching api.telegram.org.
function makeFetchStub({ updates = [] } = {}) {
  const calls = [];
  const fetchImpl = async (url, options) => {
    calls.push({ url, options });
    if (String(url).includes("/sendMessage")) {
      return { ok: true, status: 200, json: async () => ({ ok: true, result: { message_id: 9001 } }) };
    }
    if (String(url).includes("/getUpdates")) {
      return { ok: true, status: 200, json: async () => ({ ok: true, result: updates }) };
    }
    return { ok: false, status: 404, json: async () => ({ ok: false, description: "not found in stub" }) };
  };
  return { fetchImpl, calls };
}

let ctx;
test.before(async () => {
  if (!hasDb) return;
  ctx = await setupTestDb();
});
test.after(async () => {
  if (ctx) await teardownTestDb(ctx);
});

async function seedOrg(orgId, slug) {
  return asOrg(ctx.app, orgId, async (c) => {
    await c.query("INSERT INTO organizations (id, slug, name) VALUES ($1, $2, $3)", [orgId, slug, `${slug} Org`]);
    const { rows: [brand] } = await c.query("INSERT INTO brands (org_id, slug, name) VALUES ($1, $2, $3) RETURNING id", [orgId, `${slug}-brand`, `${slug} Brand`]);
    const { rows: [store] } = await c.query(
      "INSERT INTO stores (org_id, brand_id, slug, name, default_currency, default_country) VALUES ($1, $2, $3, $4, 'USD', 'US') RETURNING id",
      [orgId, brand.id, `${slug}-store`, `${slug} Store`],
    );
    return { store, brand };
  });
}

async function seedProduct(orgId, store, brand, { slug, name, sku, priceMinor = 1999, status = "draft", available = null, reserved = 0 }) {
  return asOrg(ctx.app, orgId, async (c) => {
    const { rows: [product] } = await c.query(
      "INSERT INTO products (store_id, brand_id, slug, name, status) VALUES ($1, $2, $3, $4, $5) RETURNING id",
      [store.id, brand.id, slug, name, status],
    );
    const { rows: [variant] } = await c.query(
      "INSERT INTO product_variants (product_id, sku, price_minor, currency, status) VALUES ($1, $2, $3, 'USD', 'active') RETURNING id",
      [product.id, sku, priceMinor],
    );
    if (available !== null) {
      await c.query(
        "INSERT INTO inventory_records (org_id, variant_id, available_quantity, reserved_quantity) VALUES ($1, $2, $3, $4)",
        [orgId, variant.id, available, reserved],
      );
    }
    return { product, variant };
  });
}

async function seedBot(orgId, { withWebhook = true } = {}) {
  return asOrg(ctx.app, orgId, async (c) =>
    registerTelegramBot(c, orgId, {
      username: "testbot",
      tokenRef: TOKEN_REF,
      webhookSecretRef: withWebhook ? WEBHOOK_REF : null,
    }));
}

async function countRows(table, orgId) {
  return asOrg(ctx.app, orgId, async (c) => {
    const { rows: [row] } = await c.query(`SELECT COUNT(*)::int AS n FROM ${table} WHERE org_id = $1`, [orgId]);
    return row.n;
  });
}

test("telegram: migration 0075 creates all 6 tables with the expected columns, RLS forced, state total 841", { skip: !hasDb && skipReason }, async () => {
  for (const table of TABLES) {
    const { rows } = await ctx.app.query(
      "SELECT column_name FROM information_schema.columns WHERE table_schema = 'public' AND table_name = $1 ORDER BY ordinal_position",
      [table],
    );
    assert.deepEqual(rows.map((r) => r.column_name), EXPECTED_COLUMNS[table], `${table} columns`);
    const { rows: [rls] } = await ctx.app.query(
      "SELECT relforcerowsecurity AS forced FROM pg_class WHERE relname = $1",
      [table],
    );
    assert.equal(rls.forced, true, `${table} has RLS FORCED`);
    const { rows: policies } = await ctx.app.query(
      "SELECT policyname FROM pg_policies WHERE schemaname = 'public' AND tablename = $1",
      [table],
    );
    assert.deepEqual(policies.map((p) => p.policyname), ["org_isolation"], `${table} has the org_isolation policy`);
  }
  const total = await ctx.app.query("SELECT COUNT(*)::int AS n FROM state_transitions");
  assert.equal(total.rows[0].n, 841, "825 (through 0074) + 16 (0075: 5 telegram_bots + 3 telegram_chats + 5 telegram_monitored_channels + 3 telegram_listings) = 841");
  const { rows } = await ctx.app.query(
    "SELECT entity, COUNT(*)::int AS n FROM state_transitions WHERE entity LIKE 'telegram_%' GROUP BY entity ORDER BY entity",
  );
  assert.deepEqual(Object.fromEntries(rows.map((r) => [r.entity, r.n])), EXPECTED_MACHINE_ROWS);
});

test("telegram: bot registration refuses a plaintext token ref and accepts vault:// refs", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  await seedOrg(orgId, "tg-plain");
  await assert.rejects(
    asOrg(ctx.app, orgId, (c) => registerTelegramBot(c, orgId, { username: "x", tokenRef: "123456:ABC-plaintext" })),
    (err) => err.code === "telegram_token_ref_invalid",
  );
  await assert.rejects(
    asOrg(ctx.app, orgId, (c) => registerTelegramBot(c, orgId, { username: "x", tokenRef: TOKEN_REF, webhookSecretRef: "plain-secret" })),
    (err) => err.code === "telegram_token_ref_invalid",
  );
  const bot = await seedBot(orgId);
  assert.equal(bot.status, "connected");
  assert.equal(bot.token_ref, TOKEN_REF);
  assert.equal(bot.webhook_secret_ref, WEBHOOK_REF);
  assert.equal(await countRows("telegram_bots", orgId), 1);
});

test("telegram: webhook secret verification is timing-safe and fail-closed", { skip: !hasDb && skipReason }, async () => {
  assert.equal(verifyTelegramWebhookSecret(WEBHOOK_SECRET, WEBHOOK_SECRET), true);
  assert.equal(verifyTelegramWebhookSecret(WEBHOOK_SECRET, "wrong-secret"), false);
  assert.equal(verifyTelegramWebhookSecret(WEBHOOK_SECRET, null), false);
  assert.equal(verifyTelegramWebhookSecret(WEBHOOK_SECRET, undefined), false);
  assert.equal(verifyTelegramWebhookSecret(WEBHOOK_SECRET, "short"), false, "length mismatch is false, never an exception");
  assert.equal(verifyTelegramWebhookSecret("", WEBHOOK_SECRET), false);

  const orgId = randomUUID();
  await seedOrg(orgId, "tg-hook");
  // No bot at all -> fail-closed telegram_not_configured.
  await assert.rejects(
    asOrg(ctx.app, orgId, (c) => resolveTelegramWebhook(c, orgId, { secretHeader: WEBHOOK_SECRET, resolveSecret })),
    (err) => err.code === "telegram_not_configured",
  );
  await seedBot(orgId);
  const bot = await asOrg(ctx.app, orgId, (c) => resolveTelegramWebhook(c, orgId, { secretHeader: WEBHOOK_SECRET, resolveSecret }));
  assert.equal(bot.token_ref, TOKEN_REF);
  await assert.rejects(
    asOrg(ctx.app, orgId, (c) => resolveTelegramWebhook(c, orgId, { secretHeader: "wrong", resolveSecret })),
    (err) => err.code === "telegram_webhook_unauthorized",
  );
  await assert.rejects(
    asOrg(ctx.app, orgId, (c) => resolveTelegramWebhook(c, orgId, { secretHeader: null, resolveSecret })),
    (err) => err.code === "telegram_webhook_unauthorized",
  );
  // Bot with no webhook secret configured cannot authenticate
  // a webhook at all.
  const orgId2 = randomUUID();
  await seedOrg(orgId2, "tg-hook2");
  await seedBot(orgId2, { withWebhook: false });
  await assert.rejects(
    asOrg(ctx.app, orgId2, (c) => resolveTelegramWebhook(c, orgId2, { secretHeader: WEBHOOK_SECRET, resolveSecret })),
    (err) => err.code === "telegram_webhook_unauthorized",
  );
});

test("telegram: intake without a bot fails closed with telegram_not_configured", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  await seedOrg(orgId, "tg-nobot");
  const { fetchImpl } = makeFetchStub();
  await assert.rejects(
    asOrg(ctx.app, orgId, (c) => handleTelegramUpdate(c, orgId, { update_id: 1, message: { chat: { id: 111 }, text: "/start" } }, { fetchImpl, resolveSecret })),
    (err) => err.code === "telegram_not_configured",
  );
  assert.equal(await countRows("telegram_commands", orgId), 0, "nothing was recorded");
});

test("telegram: send without a bot fails closed; without a vault resolver it cannot resolve the token", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  await seedOrg(orgId, "tg-nosend");
  const { fetchImpl, calls } = makeFetchStub();
  await assert.rejects(
    asOrg(ctx.app, orgId, (c) => sendTelegramMessage(c, orgId, { telegramChatId: "111", text: "hi", fetchImpl, resolveSecret })),
    (err) => err.code === "telegram_not_configured",
  );
  assert.equal(calls.length, 0, "no HTTP call was attempted");
  await seedBot(orgId);
  await assert.rejects(
    asOrg(ctx.app, orgId, (c) => sendTelegramMessage(c, orgId, { telegramChatId: "111", text: "hi", fetchImpl })),
    (err) => err.code === "telegram_vault_unresolvable",
  );
  assert.equal(calls.length, 0, "still no HTTP call without a resolvable token");
});

test("telegram: /start binds the first chat; other chats are refused and execute nothing", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const { store, brand } = await seedOrg(orgId, "tg-bind");
  void store; void brand;
  await seedBot(orgId);
  const { fetchImpl, calls } = makeFetchStub();

  const first = await asOrg(ctx.app, orgId, (c) => handleTelegramUpdate(c, orgId,
    { update_id: 10, message: { chat: { id: 111 }, from: { username: "owner" }, text: "/start" } },
    { fetchImpl, resolveSecret }));
  assert.equal(first.handled, true);
  assert.equal(first.intent, "start");
  assert.equal(first.executed, false);
  assert.match(first.reply, /bound to your owner chat/);
  assert.equal(calls.length, 1, "the /start reply was sent");
  assert.equal(await countRows("telegram_chats", orgId), 1);
  const bot = await asOrg(ctx.app, orgId, (c) => getTelegramBot(c, orgId));
  void bot;

  // A second chat's /start is refused: first /start wins.
  const second = await asOrg(ctx.app, orgId, (c) => handleTelegramUpdate(c, orgId,
    { update_id: 11, message: { chat: { id: 222 }, from: { username: "intruder" }, text: "/start" } },
    { fetchImpl, resolveSecret }));
  assert.equal(second.refused, true);
  assert.equal(second.executed, false);
  assert.match(second.reply, /already bound to another chat/);
  assert.equal(await countRows("telegram_chats", orgId), 1, "no second binding was created");

  // A non-owner chat's command gets the polite refusal, nothing executes.
  const third = await asOrg(ctx.app, orgId, (c) => handleTelegramUpdate(c, orgId,
    { update_id: 12, message: { chat: { id: 222 }, text: "stock check Red Tee" } },
    { fetchImpl, resolveSecret }));
  assert.equal(third.refused, true);
  assert.equal(third.executed, false);
  assert.match(third.reply, /only takes commands from the owner's bound chat/);
  const rows = await asOrg(ctx.app, orgId, (c) => listTelegramCommands(c, orgId, { limit: 10 }));
  const refused = rows.find((r) => String(r.update_id) === "12");
  assert.ok(refused, "the refusal has an audit row");
  assert.equal(refused.executed, false);
  assert.equal(refused.chat_id, null, "an unbound chat has no chat row");
  assert.match(refused.reply, /only takes commands from the owner's bound chat/);
});

test("telegram: dedupe on update_id — a re-delivered update runs nothing twice", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  await seedOrg(orgId, "tg-dedupe");
  await seedBot(orgId);
  const { fetchImpl, calls } = makeFetchStub();
  const update = { update_id: 20, message: { chat: { id: 111 }, from: { username: "owner" }, text: "/start" } };
  const first = await asOrg(ctx.app, orgId, (c) => handleTelegramUpdate(c, orgId, update, { fetchImpl, resolveSecret }));
  assert.equal(first.handled, true);
  const second = await asOrg(ctx.app, orgId, (c) => handleTelegramUpdate(c, orgId, update, { fetchImpl, resolveSecret }));
  assert.equal(second.handled, false);
  assert.equal(second.alreadySeen, true);
  assert.equal(calls.length, 1, "the reply was sent exactly once");
  assert.equal(await countRows("telegram_commands", orgId), 1);
  assert.equal(await countRows("telegram_chats", orgId), 1, "the chat was bound exactly once");
});

test("telegram: intent routing — unknown delegates to the brain, help answers in-engine", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  await seedOrg(orgId, "tg-route");
  await seedBot(orgId);
  const { fetchImpl } = makeFetchStub();
  await asOrg(ctx.app, orgId, async (c) => {
    await bindTelegramChat(c, orgId, { telegramChatId: "111", boundBy: "@owner" });
  });
  assert.deepEqual(parseTelegramIntent("stock check Red Tee"), { intent: "stock_check", matched: "stock check", query: "red tee" });
  assert.deepEqual(parseTelegramIntent("stock report"), { intent: "stock_report", matched: "stock report" });
  assert.deepEqual(parseTelegramIntent("list Red Tee, Blue Mug"), { intent: "list_products", matched: "list", names: ["red tee", "blue mug"] });
  assert.deepEqual(parseTelegramIntent("ye products list karo"), { intent: "list_products", matched: "list", names: [] });
  assert.equal(parseTelegramIntent("aaj ke orders kya hain").intent, "shared");
  assert.equal(parseTelegramIntent("list suggestions").intent, "shared", "list suggestions is the shared intent, not a product list");

  const unknown = await asOrg(ctx.app, orgId, (c) => handleTelegramUpdate(c, orgId,
    { update_id: 30, message: { chat: { id: 111 }, text: "blorp wibble" } },
    { fetchImpl, resolveSecret }));
  assert.equal(unknown.intent, "shared");
  assert.equal(unknown.executed, false);
  assert.match(unknown.reply, /didn't understand/);

  const help = await asOrg(ctx.app, orgId, (c) => handleTelegramUpdate(c, orgId,
    { update_id: 31, message: { chat: { id: 111 }, text: "help" } },
    { fetchImpl, resolveSecret }));
  assert.equal(help.intent, "help");
  assert.match(help.reply, /stock check/);
  assert.match(help.reply, /list <names>/);

  // 'haan' with nothing pending: the brain answers, nothing executes.
  const haan = await asOrg(ctx.app, orgId, (c) => handleTelegramUpdate(c, orgId,
    { update_id: 32, message: { chat: { id: 111 }, text: "haan" } },
    { fetchImpl, resolveSecret }));
  assert.equal(haan.executed, false);
  assert.match(haan.reply, /No pending approvals/);
});

test("telegram: stock check reads real inventory only — in stock, out of stock, unknown, never guessed", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const { store, brand } = await seedOrg(orgId, "tg-stock");
  const inStock = await seedProduct(orgId, store, brand, { slug: "red-tee", name: "Red Tee", sku: "RED-TEE-001", available: 5, reserved: 0 });
  const outStock = await seedProduct(orgId, store, brand, { slug: "zero-tee", name: "Zero Tee", sku: "ZERO-TEE-001", available: 3, reserved: 3 });
  const untracked = await seedProduct(orgId, store, brand, { slug: "blue-mug", name: "Blue Mug", sku: "BLUE-MUG-001", available: null });
  void inStock; void outStock; void untracked;
  await seedBot(orgId);
  const { fetchImpl } = makeFetchStub();
  await asOrg(ctx.app, orgId, async (c) => {
    await bindTelegramChat(c, orgId, { telegramChatId: "111", boundBy: "@owner" });
  });

  const bySku = await asOrg(ctx.app, orgId, (c) => checkProductStock(c, orgId, { productId: inStock.product.id }));
  assert.deepEqual({ s: bySku.stockStatus, src: bySku.stockSource }, { s: "in_stock", src: "catalog_inventory" });
  const bySkuOut = await asOrg(ctx.app, orgId, (c) => checkProductStock(c, orgId, { productId: outStock.product.id }));
  assert.equal(bySkuOut.stockStatus, "out_of_stock");
  const bySkuUnknown = await asOrg(ctx.app, orgId, (c) => checkProductStock(c, orgId, { productId: untracked.product.id }));
  assert.equal(bySkuUnknown.stockStatus, "unknown");
  assert.equal(bySkuUnknown.reason, "stock_untracked");

  const reply = await asOrg(ctx.app, orgId, (c) => handleTelegramUpdate(c, orgId,
    { update_id: 40, message: { chat: { id: 111 }, text: "stock check RED-TEE-001" } },
    { fetchImpl, resolveSecret }));
  assert.match(reply.reply, /Red Tee.*in_stock \(catalog_inventory\)/);
  assert.equal(reply.executed, false, "a stock check is read-only");

  const untrackedReply = await asOrg(ctx.app, orgId, (c) => handleTelegramUpdate(c, orgId,
    { update_id: 41, message: { chat: { id: 111 }, text: "stock check Blue Mug" } },
    { fetchImpl, resolveSecret }));
  assert.match(untrackedReply.reply, /Blue Mug.*unknown.*stock_untracked/);

  const missing = await asOrg(ctx.app, orgId, (c) => handleTelegramUpdate(c, orgId,
    { update_id: 42, message: { chat: { id: 111 }, text: "stock check No Such Thing" } },
    { fetchImpl, resolveSecret }));
  assert.match(missing.reply, /No product or supplier product matched/);
  assert.match(missing.reply, /guessed nothing/);

  const report = await asOrg(ctx.app, orgId, (c) => handleTelegramUpdate(c, orgId,
    { update_id: 43, message: { chat: { id: 111 }, text: "stock report" } },
    { fetchImpl, resolveSecret }));
  assert.match(report.reply, /Stock report:/);
  assert.match(report.reply, /Red Tee.*in_stock/);
  assert.match(report.reply, /Zero Tee.*out_of_stock/);
  assert.match(report.reply, /Blue Mug.*unknown/);
});

test("telegram: supplier stock goes through the capability gate — unverified is unknown, verified reads the adapter", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  await seedOrg(orgId, "tg-supstock");
  await seedBot(orgId);
  const { fetchImpl } = makeFetchStub();
  await asOrg(ctx.app, orgId, async (c) => {
    await bindTelegramChat(c, orgId, { telegramChatId: "111", boundBy: "@owner" });
  });
  const { supplier, supplierProduct } = await asOrg(ctx.app, orgId, async (c) => {
    const supplier = await registerSupplier(c, orgId, { name: "Test Supplier", adapter: "test" });
    const { rows: [sp] } = await c.query(
      "INSERT INTO supplier_products (supplier_id, supplier_sku, title) VALUES ($1, $2, $3) RETURNING id",
      [supplier.id, "TEST-TEE-001-S", "[TEST] Test T-Shirt"],
    );
    return { supplier, supplierProduct: sp };
  });

  // Capability not verified yet: unknown with the named reason.
  const unverified = await asOrg(ctx.app, orgId, (c) => checkProductStock(c, orgId, { supplierProductId: supplierProduct.id }));
  assert.equal(unverified.stockStatus, "unknown");
  assert.equal(unverified.reason, "capability_not_verified");

  await asOrg(ctx.app, orgId, async (c) => {
    await walkCapability(c, orgId, { supplierId: supplier.id, capability: "availability", to: "verified_sandbox", actorRef: "test" });
  });
  // TEST-TEE-001-S has stock 10 in the test adapter.
  const verified = await asOrg(ctx.app, orgId, (c) => checkProductStock(c, orgId, { supplierProductId: supplierProduct.id }));
  assert.equal(verified.stockStatus, "in_stock");
  assert.equal(verified.stockSource, "supplier_adapter");

  const reply = await asOrg(ctx.app, orgId, (c) => handleTelegramUpdate(c, orgId,
    { update_id: 50, message: { chat: { id: 111 }, text: "stock check TEST-TEE-001-S" } },
    { fetchImpl, resolveSecret }));
  assert.match(reply.reply, /Test T-Shirt.*in_stock \(supplier_adapter\)/);
});

test("telegram: list creates drafts only; publish happens ONLY through approval + executePlan", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const { store, brand } = await seedOrg(orgId, "tg-list");
  const red = await seedProduct(orgId, store, brand, { slug: "red-tee", name: "Red Tee", sku: "RED-TEE-001", status: "draft", available: 5 });
  const blue = await seedProduct(orgId, store, brand, { slug: "blue-mug", name: "Blue Mug", sku: "BLUE-MUG-001", status: "draft", available: 2 });
  await seedBot(orgId);
  const { fetchImpl } = makeFetchStub();
  await asOrg(ctx.app, orgId, async (c) => {
    await bindTelegramChat(c, orgId, { telegramChatId: "111", boundBy: "@owner" });
    await setPolicy(c, orgId, { authorityMode: "supervised_autonomy" });
  });

  // Direct draft creation: 2 products x 1 store x 4 channels = 8 drafts.
  const drafts = await asOrg(ctx.app, orgId, (c) => createListDrafts(c, orgId, { productIds: [red.product.id, blue.product.id] }));
  assert.equal(drafts.createdCount, 8);
  assert.deepEqual([...new Set(drafts.created.map((d) => d.channel))].sort(), [...TELEGRAM_CHANNELS].sort());
  const again = await asOrg(ctx.app, orgId, (c) => createListDrafts(c, orgId, { productIds: [red.product.id] }));
  assert.equal(again.createdCount, 0, "re-listing is idempotent");
  assert.equal(again.existingCount, 4);

  // Publish directly (executor core) flips drafts + products.
  const direct = await asOrg(ctx.app, orgId, (c) => publishTelegramListings(c, orgId, {
    listingIds: drafts.created.filter((d) => d.product_id === blue.product.id).map((d) => d.id),
  }));
  assert.equal(direct.publishedCount, 4);
  const blueAfter = await asOrg(ctx.app, orgId, async (c) => {
    const { rows: [row] } = await c.query("SELECT status FROM products WHERE id = $1", [blue.product.id]);
    return row.status;
  });
  assert.equal(blueAfter, "active", "the published product flipped draft -> active");
  const redStill = await asOrg(ctx.app, orgId, async (c) => {
    const { rows: [row] } = await c.query("SELECT status FROM products WHERE id = $1", [red.product.id]);
    return row.status;
  });
  assert.equal(redStill, "draft", "the unlisted product stayed draft");

  // The approval-gated path: a fresh org proves list -> haan -> published.
  const orgId2 = randomUUID();
  const seed2 = await seedOrg(orgId2, "tg-list2");
  const red2 = await seedProduct(orgId2, seed2.store, seed2.brand, { slug: "red-tee", name: "Red Tee", sku: "RED-TEE-001", status: "draft", available: 5 });
  await seedBot(orgId2);
  const stub2 = makeFetchStub();
  await asOrg(ctx.app, orgId2, async (c) => {
    await bindTelegramChat(c, orgId2, { telegramChatId: "111", boundBy: "@owner" });
    await setPolicy(c, orgId2, { authorityMode: "supervised_autonomy" });
  });
  const listed = await asOrg(ctx.app, orgId2, (c) => handleTelegramUpdate(c, orgId2,
    { update_id: 60, message: { chat: { id: 111 }, text: "list Red Tee" } },
    { fetchImpl: stub2.fetchImpl, resolveSecret }));
  assert.match(listed.reply, /Drafts created: 4 listing/);
  assert.match(listed.reply, /Say 'haan' to publish/);
  assert.ok(listed.approvalId, "the list command created an approval");
  assert.ok(listed.actionPlanId, "the list command created a plan");
  assert.equal(listed.executed, true, "draft creation is a change");
  // Drafts only: nothing is live yet.
  const beforeHaan = await asOrg(ctx.app, orgId2, async (c) => {
    const { rows: listings } = await c.query("SELECT status FROM telegram_listings WHERE org_id = $1", [orgId2]);
    const { rows: [product] } = await c.query("SELECT status FROM products WHERE id = $1", [red2.product.id]);
    return { listings: listings.map((l) => l.status), product: product.status };
  });
  assert.deepEqual(beforeHaan.listings, ["draft", "draft", "draft", "draft"]);
  assert.equal(beforeHaan.product, "draft");

  // The owner's 'haan' flows through the brain: approve -> executePlan -> publish.
  const haan = await asOrg(ctx.app, orgId2, (c) => handleTelegramUpdate(c, orgId2,
    { update_id: 61, message: { chat: { id: 111 }, text: "haan" } },
    { fetchImpl: stub2.fetchImpl, resolveSecret }));
  assert.equal(haan.executed, true, "the approval executed the plan");
  assert.match(haan.reply, /^Done — plan/);
  assert.match(haan.reply, /telegram_listings_published/);
  const afterHaan = await asOrg(ctx.app, orgId2, async (c) => {
    const { rows: listings } = await c.query("SELECT status FROM telegram_listings WHERE org_id = $1", [orgId2]);
    const { rows: [product] } = await c.query("SELECT status FROM products WHERE id = $1", [red2.product.id]);
    return { listings: listings.map((l) => l.status), product: product.status };
  });
  assert.deepEqual(afterHaan.listings, ["published", "published", "published", "published"]);
  assert.equal(afterHaan.product, "active");

  // The list command's audit row carries the approval + plan ids.
  const commands = await asOrg(ctx.app, orgId2, (c) => listTelegramCommands(c, orgId2, { limit: 10 }));
  const listRow = commands.find((r) => String(r.update_id) === "60");
  assert.equal(listRow.approval_id, listed.approvalId);
  assert.equal(listRow.action_plan_id, listed.actionPlanId);
  // And the listings endpoint sees the published rows.
  const published = await asOrg(ctx.app, orgId2, (c) => listTelegramListings(c, orgId2, { status: "published" }));
  assert.equal(published.length, 4);
});

test("telegram: ambiguous approval is refused — 'haan' with two pending approvals approves nothing", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const { store, brand } = await seedOrg(orgId, "tg-ambig");
  const red = await seedProduct(orgId, store, brand, { slug: "red-tee", name: "Red Tee", sku: "RED-TEE-001", status: "draft", available: 5 });
  const blue = await seedProduct(orgId, store, brand, { slug: "blue-mug", name: "Blue Mug", sku: "BLUE-MUG-001", status: "draft", available: 2 });
  await seedBot(orgId);
  const { fetchImpl } = makeFetchStub();
  await asOrg(ctx.app, orgId, async (c) => {
    await bindTelegramChat(c, orgId, { telegramChatId: "111", boundBy: "@owner" });
    await setPolicy(c, orgId, { authorityMode: "supervised_autonomy" });
  });
  // Two independent publish plans -> two pending approvals.
  const drafts = await asOrg(ctx.app, orgId, (c) => createListDrafts(c, orgId, { productIds: [red.product.id, blue.product.id] }));
  const redIds = drafts.created.filter((d) => d.product_id === red.product.id).map((d) => d.id);
  const blueIds = drafts.created.filter((d) => d.product_id === blue.product.id).map((d) => d.id);
  await asOrg(ctx.app, orgId, (c) => requestTelegramPublish(c, orgId, { listingIds: redIds }));
  await asOrg(ctx.app, orgId, (c) => requestTelegramPublish(c, orgId, { listingIds: blueIds }));
  const haan = await asOrg(ctx.app, orgId, (c) => handleTelegramUpdate(c, orgId,
    { update_id: 70, message: { chat: { id: 111 }, text: "haan" } },
    { fetchImpl, resolveSecret }));
  assert.equal(haan.executed, false, "nothing was approved");
  assert.match(haan.reply, /more than one pending approval/);
  const statuses = await asOrg(ctx.app, orgId, async (c) => {
    const { rows } = await c.query("SELECT status FROM telegram_listings WHERE org_id = $1", [orgId]);
    return rows.map((r) => r.status);
  });
  assert.ok(statuses.every((s) => s === "draft"), "every listing stayed draft");
});

test("telegram: poll job skips with a reason when a webhook is configured; polls and advances the offset otherwise", { skip: !hasDb && skipReason }, async () => {
  // Webhook configured -> skip, fetch never called.
  const orgId = randomUUID();
  await seedOrg(orgId, "tg-poll-skip");
  await seedBot(orgId, { withWebhook: true });
  const stubSkip = makeFetchStub();
  const skipped = await asOrg(ctx.app, orgId, (c) => runTelegramUpdatePoll(c, orgId, { fetchImpl: stubSkip.fetchImpl, resolveSecret }));
  assert.equal(skipped.skipped, true);
  assert.equal(skipped.reason, "telegram_poll_skipped_webhook_configured");
  assert.equal(stubSkip.calls.length, 0, "getUpdates was never called with a webhook configured");

  // No bot at all -> fail-closed skip, job never fails.
  const orgId2 = randomUUID();
  await seedOrg(orgId2, "tg-poll-nobot");
  const stubNoBot = makeFetchStub();
  const noBot = await asOrg(ctx.app, orgId2, (c) => runTelegramUpdatePoll(c, orgId2, { fetchImpl: stubNoBot.fetchImpl, resolveSecret }));
  assert.equal(noBot.skipped, true);
  assert.equal(noBot.reason, "telegram_not_configured");

  // Polling mode: one /start update is handled and the offset advances.
  const orgId3 = randomUUID();
  await seedOrg(orgId3, "tg-poll");
  await seedBot(orgId3, { withWebhook: false });
  const stubPoll = makeFetchStub({
    updates: [{ update_id: 100, message: { chat: { id: 111 }, from: { username: "owner" }, text: "/start" } }],
  });
  const polled = await asOrg(ctx.app, orgId3, (c) => runTelegramUpdatePoll(c, orgId3, { fetchImpl: stubPoll.fetchImpl, resolveSecret }));
  assert.equal(polled.skipped, false);
  assert.equal(polled.processed, 1);
  assert.equal(polled.lastUpdateId, 100);
  assert.equal(await countRows("telegram_chats", orgId3), 1, "the polled /start bound the chat");
  const botAfter = await asOrg(ctx.app, orgId3, (c) => getTelegramBot(c, orgId3));
  assert.equal(Number(botAfter.last_update_id), 100);
  // The next poll passes offset=101 to getUpdates.
  assert.match(stubPoll.calls.find((call) => String(call.url).includes("getUpdates")).url, /offset=0/);
  const stubPoll2 = makeFetchStub({ updates: [] });
  const polled2 = await asOrg(ctx.app, orgId3, (c) => runTelegramUpdatePoll(c, orgId3, { fetchImpl: stubPoll2.fetchImpl, resolveSecret }));
  assert.equal(polled2.processed, 0);
  assert.match(stubPoll2.calls.find((call) => String(call.url).includes("getUpdates")).url, /offset=101/);
});
