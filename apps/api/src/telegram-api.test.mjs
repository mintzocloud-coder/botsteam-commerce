// @botsteam-commerce/api — Telegram Bot + Channel Monitoring API tests (Wave 0075).
//
// Real-HTTP + real-Postgres, same harness as api.test.mjs. The
// server boots on an ephemeral port and the tests call it with
// raw fetch (the SDK has no Telegram methods in this wave).
//   TEST_DATABASE_URL=postgres://commerce_test:commerce_test@localhost:5432/commerce_test_tg_b npm test -- src/telegram-api.test.mjs
//
// Readiness: Builder A owns the engine (telegram.mjs /
// telegram-monitor.mjs) and the migration (0075_telegram.sql).
// The DB-backed tests below only run when BOTH have landed
// (engine importable + telegram_* tables present); until then
// they skip loudly with the reason, and the *-unavailable tests
// assert the fail-closed 503 instead. Nothing here invents
// schema: readiness is probed from information_schema and the
// engine import, never from a CREATE TABLE. Mentions are seeded
// by direct SQL (the monitor pipeline is the engine's job); the
// import-draft and webhook tests exercise the engine through
// the routes.
//
// Webhook wiring (the router resolves the deployment org from
// TELEGRAM_WEBHOOK_ORG_ID and the bot's vault:// refs from the
// runtime-injected TELEGRAM_BOT_TOKEN / TELEGRAM_WEBHOOK_SECRET
// env vars — the same values Builder A's engine tests use — and
// the outbound Telegram fetch is stubbed through the router's
// test-only setTelegramFetchImplForTests, so no test ever touches
// api.telegram.org). The bot is registered with the engine's
// test refs vault://tg/test-token and
// vault://tg/test-webhook-secret.
import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { setupTestDb, teardownTestDb, asOrg, hasDb, skipReason } from "../../../packages/commerce-core/src/db-setup.mjs";
import { createApiServer } from "./server.mjs";
import { sha256Hex } from "./auth.mjs";
import { ROUTES, setTelegramFetchImplForTests } from "./router.mjs";
import {
  telegramBotSchema,
  telegramBotListResponseSchema,
  telegramChannelSchema,
  telegramChannelListResponseSchema,
  telegramMentionListResponseSchema,
  telegramImportDraftResponseSchema,
  telegramChatSchema,
} from "./schemas.mjs";

let ctx;
let api;
let base;
let orgA;
let orgB;
let storeA;
let storeB;
let ownerTokenA;
let ownerTokenB;
let customerTokenA;
let tgEngine = false;
let tgTables = false;
let tgReady = false;
let channelA = null;
let mentionUnknown = null;
let mentionInStock = null;
let telegramFetchCalls = [];

const TG_TEST_WEBHOOK_SECRET = "test-webhook-secret";
const TG_TEST_TOKEN_SECRET = "test-token-secret";
const TG_TEST_WEBHOOK_SECRET_REF = "vault://tg/test-webhook-secret";
const TG_TEST_TOKEN_REF = "vault://tg/test-token";

async function rawToken() {
  return randomBytes(32).toString("hex");
}

async function call(method, path, token, body, extraHeaders = {}) {
  const headers = { "content-type": "application/json", ...extraHeaders };
  if (token) headers.authorization = `Bearer ${token}`;
  const res = await fetch(`${base}${path}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const json = await res.json().catch(() => ({}));
  return { status: res.status, body: json };
}

async function webhookCall(update, secret) {
  const headers = { "content-type": "application/json" };
  if (secret !== undefined && secret !== null) headers["x-telegram-bot-api-secret-token"] = secret;
  const res = await fetch(`${base}/webhooks/telegram`, {
    method: "POST",
    headers,
    body: JSON.stringify(update),
  });
  const json = await res.json().catch(() => ({}));
  return { status: res.status, body: json };
}

async function expectError(promise, status, code) {
  const { status: gotStatus, body } = await promise;
  assert.equal(gotStatus, status, `status for ${code}: got ${gotStatus} ${JSON.stringify(body)}`);
  assert.equal(body?.error?.code, code, `code for ${code}`);
}

test.before(async () => {
  if (!hasDb) return;
  ctx = await setupTestDb();
  api = createApiServer(ctx.app);
  const address = await api.listen(0);
  base = `http://127.0.0.1:${address.port}`;

  // Engine present? (Builder A's files; import failure is not a
  // test failure — it means the wave dependency has not landed.)
  try {
    await import("../../../packages/commerce-core/src/telegram.mjs");
    await import("../../../packages/commerce-core/src/telegram-monitor.mjs");
    tgEngine = true;
  } catch {
    tgEngine = false;
  }
  // Tables present? (Builder A's migration; probed, never created.)
  const { rows } = await ctx.app.query(
    `SELECT table_name FROM information_schema.tables
     WHERE table_schema = 'public'
     AND table_name IN ('telegram_bots', 'telegram_chats', 'telegram_commands',
       'telegram_monitored_channels', 'telegram_product_mentions', 'telegram_listings')`,
  );
  const found = new Set(rows.map((r) => r.table_name));
  tgTables = ["telegram_bots", "telegram_chats", "telegram_commands", "telegram_monitored_channels", "telegram_product_mentions", "telegram_listings"].every((t) => found.has(t));
  tgReady = tgEngine && tgTables;

  orgA = randomUUID();
  await asOrg(ctx.app, orgA, async (c) => {
    await c.query("INSERT INTO organizations (id, slug, name) VALUES ($1, $2, $3)", [orgA, "tg-a", "TG A Org"]);
    const { rows: [brand] } = await c.query("INSERT INTO brands (org_id, slug, name) VALUES ($1, $2, $3) RETURNING id", [orgA, "tg-a-brand", "TG A Brand"]);
    const { rows: [store] } = await c.query("INSERT INTO stores (org_id, brand_id, slug, name, default_currency) VALUES ($1, $2, $3, $4, 'INR') RETURNING id", [orgA, brand.id, "tg-a-store", "TG A Store"]);
    storeA = store.id;
    const { rows: [customer] } = await c.query(
      "INSERT INTO customers (org_id, email, name, status) VALUES ($1, $2, $3, 'active') RETURNING id",
      [orgA, "tg-alice@example.test", "TG Alice"],
    );
    const { rows: [member] } = await c.query(
      "INSERT INTO organization_members (org_id, user_id, role) VALUES ($1, $2, 'owner') RETURNING id",
      [orgA, randomUUID()],
    );
    customerTokenA = await rawToken();
    ownerTokenA = await rawToken();
    await c.query(
      "INSERT INTO customer_sessions (org_id, customer_id, store_id, session_token_hash, expires_at) VALUES ($1, $2, $3, $4, now() + interval '1 day')",
      [orgA, customer.id, storeA, sha256Hex(customerTokenA)],
    );
    await c.query(
      "INSERT INTO owner_sessions (org_id, member_id, session_token_hash, expires_at) VALUES ($1, $2, $3, now() + interval '1 day')",
      [orgA, member.id, sha256Hex(ownerTokenA)],
    );
  });

  // Org B: a second tenant for the isolation checks.
  orgB = randomUUID();
  await asOrg(ctx.app, orgB, async (c) => {
    await c.query("INSERT INTO organizations (id, slug, name) VALUES ($1, $2, $3)", [orgB, "tg-b", "TG B Org"]);
    const { rows: [brand] } = await c.query("INSERT INTO brands (org_id, slug, name) VALUES ($1, $2, $3) RETURNING id", [orgB, "tg-b-brand", "TG B Brand"]);
    const { rows: [store] } = await c.query("INSERT INTO stores (org_id, brand_id, slug, name, default_currency) VALUES ($1, $2, $3, $4, 'INR') RETURNING id", [orgB, brand.id, "tg-b-store", "TG B Store"]);
    storeB = store.id;
    const { rows: [member] } = await c.query(
      "INSERT INTO organization_members (org_id, user_id, role) VALUES ($1, $2, 'owner') RETURNING id",
      [orgB, randomUUID()],
    );
    ownerTokenB = await rawToken();
    await c.query(
      "INSERT INTO owner_sessions (org_id, member_id, session_token_hash, expires_at) VALUES ($1, $2, $3, now() + interval '1 day')",
      [orgB, member.id, sha256Hex(ownerTokenB)],
    );
  });

  // Webhook wiring for this file: the webhook serves org A, the
  // bot's refs resolve from these env vars, and outbound Telegram
  // sends go to a recording stub (never api.telegram.org).
  process.env.TELEGRAM_WEBHOOK_ORG_ID = orgA;
  process.env.TELEGRAM_BOT_TOKEN = TG_TEST_TOKEN_SECRET;
  process.env.TELEGRAM_WEBHOOK_SECRET = TG_TEST_WEBHOOK_SECRET;
  setTelegramFetchImplForTests(async (url, options) => {
    telegramFetchCalls.push({ url: String(url), options });
    return { ok: true, status: 200, json: async () => ({ ok: true, result: { message_id: 9001 } }) };
  });
});

test.after(async () => {
  setTelegramFetchImplForTests(null);
  delete process.env.TELEGRAM_WEBHOOK_ORG_ID;
  delete process.env.TELEGRAM_BOT_TOKEN;
  delete process.env.TELEGRAM_WEBHOOK_SECRET;
  if (api) await api.close();
  if (ctx) await teardownTestDb(ctx);
});

// The router <-> OpenAPI contract for the eight Telegram routes.
// DB-free: it only reads the route table and openapi.json.
test("wave-0075: contract — the eight Telegram routes are in the router and in openapi.json", () => {
  const dir = dirname(fileURLToPath(import.meta.url));
  const doc = JSON.parse(readFileSync(join(dir, "..", "openapi.json"), "utf8"));
  const docRoutes = new Set();
  for (const [path, methods] of Object.entries(doc.paths)) {
    const normalized = path.replace(/\{(\w+)\}/g, ":$1");
    for (const method of Object.keys(methods)) docRoutes.add(`${method.toUpperCase()} ${normalized}`);
  }
  const expected = [
    "POST /v1/telegram/bots",
    "GET /v1/telegram/bots",
    "POST /v1/telegram/channels",
    "GET /v1/telegram/channels",
    "GET /v1/telegram/mentions",
    "POST /v1/telegram/mentions/:mentionId/import-draft",
    "POST /v1/telegram/chats/bind",
    "POST /webhooks/telegram",
  ];
  for (const route of expected) {
    assert.ok(ROUTES.some((r) => `${r.method} ${r.path}` === route), `${route} is in the router`);
    assert.ok(docRoutes.has(route), `${route} is in openapi.json`);
  }
  assert.ok(JSON.stringify(doc.paths).includes("/v1/telegram/bots"), "openapi.json carries the Telegram paths");
  assert.ok(JSON.stringify(doc.paths).includes("/webhooks/telegram"), "openapi.json carries the Telegram webhook");
});

test("wave-0075: auth — unauthenticated callers are refused on every owner Telegram route", { skip: !hasDb && skipReason }, async () => {
  await expectError(call("POST", "/v1/telegram/bots", undefined, { username: "tg_bot", tokenRef: TG_TEST_TOKEN_REF }), 401, "unauthenticated");
  await expectError(call("POST", "/v1/telegram/bots", "not-a-real-token", { username: "tg_bot", tokenRef: TG_TEST_TOKEN_REF }), 401, "unauthenticated");
  await expectError(call("GET", "/v1/telegram/bots", undefined), 401, "unauthenticated");
  await expectError(call("POST", "/v1/telegram/channels", undefined, { channelId: "-1001234567890" }), 401, "unauthenticated");
  await expectError(call("GET", "/v1/telegram/channels", undefined), 401, "unauthenticated");
  await expectError(call("GET", "/v1/telegram/mentions", undefined), 401, "unauthenticated");
  await expectError(call("POST", `/v1/telegram/mentions/${randomUUID()}/import-draft`, undefined, { storeId: storeA }), 401, "unauthenticated");
  await expectError(call("POST", "/v1/telegram/chats/bind", undefined, { telegramChatId: "123456789" }), 401, "unauthenticated");
});

test("wave-0075: auth — customers cannot touch Telegram routes (owner only)", { skip: !hasDb && skipReason }, async () => {
  await expectError(call("POST", "/v1/telegram/bots", customerTokenA, { username: "tg_bot", tokenRef: TG_TEST_TOKEN_REF }), 403, "forbidden");
  await expectError(call("GET", "/v1/telegram/bots", customerTokenA), 403, "forbidden");
  await expectError(call("POST", "/v1/telegram/channels", customerTokenA, { channelId: "-1001234567890" }), 403, "forbidden");
  await expectError(call("GET", "/v1/telegram/channels", customerTokenA), 403, "forbidden");
  await expectError(call("GET", "/v1/telegram/mentions", customerTokenA), 403, "forbidden");
  await expectError(call("POST", `/v1/telegram/mentions/${randomUUID()}/import-draft`, customerTokenA, { storeId: storeA }), 403, "forbidden");
  await expectError(call("POST", "/v1/telegram/chats/bind", customerTokenA, { telegramChatId: "123456789" }), 403, "forbidden");
});

test("wave-0075: validation — bad bodies are 400 before any engine call", { skip: !hasDb && skipReason }, async () => {
  // Plaintext bot token ref is refused, never stored.
  await expectError(call("POST", "/v1/telegram/bots", ownerTokenA, { username: "tg_bot", tokenRef: "123456:ABC-plaintext-token" }), 400, "telegram_token_ref_invalid");
  // A vault:// token ref with a plaintext webhook secret is refused too.
  await expectError(call("POST", "/v1/telegram/bots", ownerTokenA, { username: "tg_bot", tokenRef: TG_TEST_TOKEN_REF, webhookSecretRef: "plaintext-secret" }), 400, "telegram_webhook_secret_ref_invalid");
  // Empty username.
  await expectError(call("POST", "/v1/telegram/bots", ownerTokenA, { username: "  ", tokenRef: TG_TEST_TOKEN_REF }), 400, "validation_error");
  // Channel without an id.
  await expectError(call("POST", "/v1/telegram/channels", ownerTokenA, { title: "No id channel" }), 400, "validation_error");
  // Import-draft without storeId (required: the draft needs its store).
  await expectError(call("POST", `/v1/telegram/mentions/${randomUUID()}/import-draft`, ownerTokenA, {}), 400, "validation_error");
  await expectError(call("POST", `/v1/telegram/mentions/${randomUUID()}/import-draft`, ownerTokenA, { storeId: "not-a-uuid" }), 400, "validation_error");
  // Non-UUID mention id on import-draft.
  await expectError(call("POST", "/v1/telegram/mentions/not-a-uuid/import-draft", ownerTokenA, { storeId: storeA }), 400, "validation_error");
  // Bind without a chat id.
  await expectError(call("POST", "/v1/telegram/chats/bind", ownerTokenA, {}), 400, "validation_error");
  // limit above the 200 cap on the mentions list.
  await expectError(call("GET", "/v1/telegram/mentions?limit=500", ownerTokenA), 400, "validation_error");
  // Unknown stock_status filter.
  await expectError(call("GET", "/v1/telegram/mentions?stockStatus=maybe", ownerTokenA), 400, "validation_error");
});

// Until Builder A lands, the engine-backed and table-backed routes
// fail closed with 503 telegram_unavailable — never a 500, never
// a crash of the router. These tests assert that dependency
// behaviour and skip once the wave is complete.
test("wave-0075: unavailable — engine/tables missing reads 503 telegram_unavailable, not 500", { skip: !hasDb && skipReason }, async (t) => {
  if (tgReady) {
    t.skip("engine + tables present — the unavailable path no longer applies");
    return;
  }
  await expectError(call("POST", "/v1/telegram/bots", ownerTokenA, { username: "tg_bot", tokenRef: TG_TEST_TOKEN_REF }), 503, "telegram_unavailable");
  await expectError(call("GET", "/v1/telegram/bots", ownerTokenA), 503, "telegram_unavailable");
  await expectError(call("POST", "/v1/telegram/channels", ownerTokenA, { channelId: "-1001234567890" }), 503, "telegram_unavailable");
  await expectError(call("GET", "/v1/telegram/channels", ownerTokenA), 503, "telegram_unavailable");
  await expectError(call("GET", "/v1/telegram/mentions", ownerTokenA), 503, "telegram_unavailable");
  await expectError(call("POST", `/v1/telegram/mentions/${randomUUID()}/import-draft`, ownerTokenA, { storeId: storeA }), 503, "telegram_unavailable");
  await expectError(call("POST", "/v1/telegram/chats/bind", ownerTokenA, { telegramChatId: "123456789" }), 503, "telegram_unavailable");
  const wh = await webhookCall({ update_id: 1, message: { message_id: 1, chat: { id: 1, type: "private" }, text: "hi" } }, "any-secret");
  assert.equal(wh.status, 503, `webhook without the engine: ${JSON.stringify(wh.body)}`);
  assert.equal(wh.body?.error?.code, "telegram_unavailable");
});

function requireTgReady(t) {
  if (!tgReady) {
    t.skip(`Builder A dependency not landed yet (engine: ${tgEngine}, telegram_* tables: ${tgTables}) — run again once telegram.mjs + migration 0075 are in the tree`);
    return false;
  }
  return true;
}

async function seedMentions(t) {
  if (channelA) return;
  await asOrg(ctx.app, orgA, async (c) => {
    const { rows: [channel] } = await c.query(
      "INSERT INTO telegram_monitored_channels (org_id, channel_id, title, status) VALUES ($1, $2, $3, 'active') RETURNING id",
      [orgA, "-1001234567890", "Launch channel"],
    );
    channelA = channel.id;
    const { rows: [m1] } = await c.query(
      `INSERT INTO telegram_product_mentions
         (org_id, channel_id, message_id, raw_text, parsed_name, parsed_sku,
          parsed_price_minor, parsed_currency, match_kind, stock_status)
       VALUES ($1, $2, 101, $3, 'Silk Kurta', 'KURTA-001', 199900, 'INR', 'sku', 'unknown')
       RETURNING id`,
      [orgA, channelA, "Silk Kurta — ₹1,999\nSKU: KURTA-001"],
    );
    mentionUnknown = m1.id;
    const { rows: [m2] } = await c.query(
      `INSERT INTO telegram_product_mentions
         (org_id, channel_id, message_id, raw_text, parsed_name, parsed_sku,
          parsed_price_minor, parsed_currency, match_kind, stock_status)
       VALUES ($1, $2, 102, $3, 'Cotton Saree', NULL, 249900, 'INR', 'name', 'in_stock')
       RETURNING id`,
      [orgA, channelA, "Cotton Saree — ₹2,499"],
    );
    mentionInStock = m2.id;
  });
}

test("wave-0075: webhook — no bot configured is 401 telegram_webhook_unauthorized", { skip: !hasDb && skipReason }, async (t) => {
  if (!requireTgReady(t)) return;
  // Runs before any bot is registered in this file: no bot exists
  // for any org yet, so verification must fail closed.
  const { status, body } = await webhookCall(
    { update_id: 1, message: { message_id: 1, chat: { id: 111, type: "private" }, text: "/start" } },
    "whatever-secret",
  );
  assert.equal(status, 401, `webhook with no bot: ${JSON.stringify(body)}`);
  assert.equal(body?.error?.code, "telegram_webhook_unauthorized");
});

test("wave-0075: bots — register with a vault ref, list, org isolation", { skip: !hasDb && skipReason }, async (t) => {
  if (!requireTgReady(t)) return;
  const { status, body } = await call("POST", "/v1/telegram/bots", ownerTokenA, {
    username: "tg_test_bot", tokenRef: TG_TEST_TOKEN_REF, webhookSecretRef: TG_TEST_WEBHOOK_SECRET_REF,
  });
  assert.equal(status, 201, `bot register: ${JSON.stringify(body)}`);
  const parsed = telegramBotSchema.safeParse(body);
  assert.ok(parsed.success, `response matches TelegramBot: ${JSON.stringify(parsed.error?.issues)}`);
  assert.equal(body.username, "tg_test_bot");
  assert.equal(body.token_ref, TG_TEST_TOKEN_REF, "the ref is stored, never a secret");
  assert.equal(body.webhook_secret_ref, TG_TEST_WEBHOOK_SECRET_REF);
  assert.equal(body.status, "connected", "a registered bot walks to connected");
  assert.ok(!("token" in body) || body.token === undefined, "no raw token crosses the API");

  const list = await call("GET", "/v1/telegram/bots", ownerTokenA);
  assert.equal(list.status, 200, `bot list: ${JSON.stringify(list.body)}`);
  const listParsed = telegramBotListResponseSchema.safeParse(list.body);
  assert.ok(listParsed.success, `response matches TelegramBotListResponse: ${JSON.stringify(listParsed.error?.issues)}`);
  assert.ok(list.body.bots.some((b) => b.id === body.id), "the registered bot is listed");
  assert.equal(list.body.limit, 20);
  assert.equal(list.body.offset, 0);

  // Other orgs see nothing (RLS): org B's owner lists zero bots.
  const otherOrg = await call("GET", "/v1/telegram/bots", ownerTokenB);
  assert.equal(otherOrg.status, 200);
  assert.equal(otherOrg.body.bots.length, 0, "org B sees none of org A's bots");
});

test("wave-0075: webhook — wrong or missing secret is 401 once a bot is configured", { skip: !hasDb && skipReason }, async (t) => {
  if (!requireTgReady(t)) return;
  const update = { update_id: 2, message: { message_id: 2, chat: { id: 111, type: "private" }, text: "/start" } };
  const wrong = await webhookCall(update, "definitely-not-the-secret");
  assert.equal(wrong.status, 401, `webhook with a wrong secret: ${JSON.stringify(wrong.body)}`);
  assert.equal(wrong.body?.error?.code, "telegram_webhook_unauthorized");
  const missing = await webhookCall(update, null);
  assert.equal(missing.status, 401, `webhook with no secret header: ${JSON.stringify(missing.body)}`);
  assert.equal(missing.body?.error?.code, "telegram_webhook_unauthorized");
});

test("wave-0075: channels — add (not_added vs active by isAdmin), list, org isolation", { skip: !hasDb && skipReason }, async (t) => {
  if (!requireTgReady(t)) return;
  const notAdded = await call("POST", "/v1/telegram/channels", ownerTokenA, { channelId: "-1001111111111", title: "Drops channel" });
  assert.equal(notAdded.status, 201, `channel add (no admin confirm): ${JSON.stringify(notAdded.body)}`);
  const parsedNotAdded = telegramChannelSchema.safeParse(notAdded.body);
  assert.ok(parsedNotAdded.success, `response matches TelegramChannel: ${JSON.stringify(parsedNotAdded.error?.issues)}`);
  assert.equal(notAdded.body.status, "not_added", "without an admin confirm the channel starts not_added");
  assert.equal(notAdded.body.channel_id, "-1001111111111");

  const active = await call("POST", "/v1/telegram/channels", ownerTokenA, { channelId: "-1002222222222", title: "Launches", isAdmin: true });
  assert.equal(active.status, 201, `channel add (admin confirmed): ${JSON.stringify(active.body)}`);
  assert.equal(active.body.status, "active", "an admin-confirmed channel starts active");

  const list = await call("GET", "/v1/telegram/channels", ownerTokenA);
  assert.equal(list.status, 200, `channel list: ${JSON.stringify(list.body)}`);
  const listParsed = telegramChannelListResponseSchema.safeParse(list.body);
  assert.ok(listParsed.success, `response matches TelegramChannelListResponse: ${JSON.stringify(listParsed.error?.issues)}`);
  assert.ok(list.body.channels.some((c) => c.id === notAdded.body.id), "the not_added channel is listed");
  assert.ok(list.body.channels.some((c) => c.id === active.body.id), "the active channel is listed");

  const otherOrg = await call("GET", "/v1/telegram/channels", ownerTokenB);
  assert.equal(otherOrg.status, 200);
  assert.equal(otherOrg.body.channels.length, 0, "org B sees none of org A's channels");
});

test("wave-0075: mentions — list filters by channel and stock_status, paginates", { skip: !hasDb && skipReason }, async (t) => {
  if (!requireTgReady(t)) return;
  await seedMentions(t);
  const all = await call("GET", "/v1/telegram/mentions?limit=200", ownerTokenA);
  assert.equal(all.status, 200, `mention list: ${JSON.stringify(all.body)}`);
  const parsed = telegramMentionListResponseSchema.safeParse(all.body);
  assert.ok(parsed.success, `response matches TelegramMentionListResponse: ${JSON.stringify(parsed.error?.issues)}`);
  assert.ok(all.body.mentions.some((m) => m.id === mentionUnknown), "the unknown-stock mention is listed");
  assert.ok(all.body.mentions.some((m) => m.id === mentionInStock), "the in-stock mention is listed");
  const unknownRow = all.body.mentions.find((m) => m.id === mentionUnknown);
  assert.equal(unknownRow.parsed_price_minor, 199900, "money is integer minor units");
  assert.equal(unknownRow.parsed_currency, "INR");
  assert.equal(unknownRow.match_kind, "sku");
  assert.equal(unknownRow.stock_status, "unknown");

  const byChannel = await call("GET", `/v1/telegram/mentions?channelId=${channelA}&limit=200`, ownerTokenA);
  assert.equal(byChannel.status, 200);
  assert.ok(byChannel.body.mentions.length >= 2, "channel filter returns the seeded mentions");
  assert.ok(byChannel.body.mentions.every((m) => m.channel_id === channelA));

  const inStock = await call("GET", "/v1/telegram/mentions?stockStatus=in_stock&limit=200", ownerTokenA);
  assert.equal(inStock.status, 200);
  assert.ok(inStock.body.mentions.some((m) => m.id === mentionInStock), "stock filter finds the in-stock mention");
  assert.ok(inStock.body.mentions.every((m) => m.stock_status === "in_stock"), "stock filter returns only in_stock rows");
  assert.ok(!inStock.body.mentions.some((m) => m.id === mentionUnknown), "the unknown-stock mention is excluded");

  const page1 = await call("GET", "/v1/telegram/mentions?limit=1&offset=0", ownerTokenA);
  assert.equal(page1.status, 200);
  assert.equal(page1.body.mentions.length, 1, "limit=1 returns one row");
  const page2 = await call("GET", "/v1/telegram/mentions?limit=1&offset=1", ownerTokenA);
  assert.equal(page2.status, 200);
  assert.equal(page2.body.mentions.length, 1);
  assert.notEqual(page2.body.mentions[0].id, page1.body.mentions[0].id, "pages do not repeat");

  // Other orgs see nothing (RLS).
  const otherOrg = await call("GET", "/v1/telegram/mentions?limit=200", ownerTokenB);
  assert.equal(otherOrg.status, 200);
  assert.equal(otherOrg.body.mentions.length, 0, "org B sees none of org A's mentions");
});

test("wave-0075: import-draft — creates a DRAFT product on the store + pending approval, never active", { skip: !hasDb && skipReason }, async (t) => {
  if (!requireTgReady(t)) return;
  await seedMentions(t);
  const { status, body } = await call("POST", `/v1/telegram/mentions/${mentionUnknown}/import-draft`, ownerTokenA, { storeId: storeA });
  assert.equal(status, 201, `import-draft: ${JSON.stringify(body)}`);
  const parsed = telegramImportDraftResponseSchema.safeParse(body);
  assert.ok(parsed.success, `response matches TelegramImportDraftResponse: ${JSON.stringify(parsed.error?.issues)}`);
  assert.equal(body.product.store_id, storeA, "the draft lives on the owner-chosen store");
  assert.equal(body.product.status, "draft", "the import is a draft — never auto-listed");
  assert.notEqual(body.product.status, "active", "the draft is never active on import");
  assert.ok(typeof body.approvalId === "string" && body.approvalId.length > 0, "import-draft opens a pending approval");
  assert.equal(body.approvalStatus, "pending", "the import approval starts pending");
  // The draft product row itself is a draft in the database.
  const { rows } = await asOrg(ctx.app, orgA, async (c) =>
    c.query("SELECT id, store_id, status FROM products WHERE id = $1", [body.product.id]),
  );
  assert.equal(rows.length, 1, "the draft product row exists");
  assert.equal(rows[0].status, "draft");
  assert.equal(rows[0].store_id, storeA);

  // Unknown mention and other orgs' mentions are 404 with nothing leaked.
  // (The cross-org call uses org B's own store: the engine checks the
  // store first, so org A's store would 404 as telegram_store_not_found
  // instead — also a 404, but it would not prove the mention is hidden.)
  await expectError(call("POST", `/v1/telegram/mentions/${randomUUID()}/import-draft`, ownerTokenA, { storeId: storeA }), 404, "telegram_mention_not_found");
  await expectError(call("POST", `/v1/telegram/mentions/${mentionUnknown}/import-draft`, ownerTokenB, { storeId: storeB }), 404, "telegram_mention_not_found");
});

test("wave-0075: bind — creates one conversation per chat; a duplicate bind is idempotent", { skip: !hasDb && skipReason }, async (t) => {
  if (!requireTgReady(t)) return;
  const first = await call("POST", "/v1/telegram/chats/bind", ownerTokenA, { telegramChatId: "987654321" });
  assert.equal(first.status, 201, `first bind: ${JSON.stringify(first.body)}`);
  const parsed = telegramChatSchema.safeParse(first.body);
  assert.ok(parsed.success, `response matches TelegramChat: ${JSON.stringify(parsed.error?.issues)}`);
  assert.equal(first.body.telegram_chat_id, "987654321");
  assert.equal(first.body.status, "active");
  assert.ok(first.body.conversation_id, "a conversation is created at bind time");

  // The bound conversation exists in the owner-chat UI.
  const thread = await call("GET", `/v1/chat/conversations/${first.body.conversation_id}`, ownerTokenA);
  assert.equal(thread.status, 200, `bound conversation reads back: ${JSON.stringify(thread.body)}`);
  assert.equal(thread.body.title, "Telegram");

  // A duplicate bind returns the SAME row (200, no second conversation).
  const second = await call("POST", "/v1/telegram/chats/bind", ownerTokenA, { telegramChatId: "987654321" });
  assert.equal(second.status, 200, `duplicate bind: ${JSON.stringify(second.body)}`);
  assert.equal(second.body.id, first.body.id, "the same bind row is returned");
  assert.equal(second.body.conversation_id, first.body.conversation_id, "no second conversation is created");

  // The same chat id binds separately per org (org-scoped uniqueness).
  const asB = await call("POST", "/v1/telegram/chats/bind", ownerTokenB, { telegramChatId: "987654321" });
  assert.equal(asB.status, 201, `org B bind of the same chat id: ${JSON.stringify(asB.body)}`);
  assert.notEqual(asB.body.id, first.body.id, "org B gets its own bind row");
  assert.notEqual(asB.body.conversation_id, first.body.conversation_id, "org B gets its own conversation");

  // One ACTIVE chat per org: a second chat for org A is refused.
  await expectError(call("POST", "/v1/telegram/chats/bind", ownerTokenA, { telegramChatId: "111222333" }), 409, "telegram_chat_already_bound");
});

test("wave-0075: webhook — valid secret + unbound chat is 200 with a refusal, nothing executed", { skip: !hasDb && skipReason }, async (t) => {
  if (!requireTgReady(t)) return;
  // Non-/start text: /start would auto-bind this chat, and the
  // bind test already owns org A's one active chat.
  const probe = await webhookCall(
    { update_id: 9001, message: { message_id: 1, chat: { id: 555000111, type: "private" }, text: "hello, what can you do?" } },
    TG_TEST_WEBHOOK_SECRET,
  );
  assert.equal(probe.status, 200, `webhook with the valid secret: ${JSON.stringify(probe.body)}`);
  assert.equal(probe.body.received, true);
  assert.equal(probe.body.refused, true, "an unbound chat is refused, never executed");
  assert.equal(probe.body.applied, false, "nothing is applied for an unbound chat");
  assert.equal(probe.body.duplicate, false);
  // The refusal is recorded: a command row exists for the update.
  const { rows } = await asOrg(ctx.app, orgA, async (c) =>
    c.query("SELECT id, update_id, executed FROM telegram_commands WHERE update_id = $1", [9001]),
  );
  assert.equal(rows.length, 1, "the refused update is recorded in telegram_commands");
  assert.equal(rows[0].executed, false, "the refused command never executed");
  // The refusal reply was "sent" through the stub, never the network.
  // (The engine sends chat_id as a string.)
  assert.ok(
    telegramFetchCalls.some((c) => c.url.includes("/sendMessage") && String(JSON.parse(c.options.body).chat_id) === "555000111"),
    "the refusal reply went out via the stubbed sendMessage",
  );
});

test("wave-0075: webhook — dedupe: a repeated update_id is received once", { skip: !hasDb && skipReason }, async (t) => {
  if (!requireTgReady(t)) return;
  const update = { update_id: 9002, message: { message_id: 2, chat: { id: 555000111, type: "private" }, text: "stock check Silk Kurta" } };
  const first = await webhookCall(update, TG_TEST_WEBHOOK_SECRET);
  assert.equal(first.status, 200, `first delivery: ${JSON.stringify(first.body)}`);
  assert.equal(first.body.duplicate, false, "the first delivery is not a duplicate");
  const second = await webhookCall(update, TG_TEST_WEBHOOK_SECRET);
  assert.equal(second.status, 200, `repeat delivery: ${JSON.stringify(second.body)}`);
  assert.equal(second.body.duplicate, true, "the repeat delivery is flagged duplicate");
  assert.equal(second.body.received, true, "a duplicate still answers 200 (Telegram must stop retrying)");
});

test("wave-0075: webhook — bound chat command is applied and the reply is sent", { skip: !hasDb && skipReason }, async (t) => {
  if (!requireTgReady(t)) return;
  // Chat 987654321 was bound to org A by the bind test above.
  const before = telegramFetchCalls.length;
  const res = await webhookCall(
    { update_id: 9003, message: { message_id: 3, chat: { id: 987654321, type: "private" }, text: "hello" } },
    TG_TEST_WEBHOOK_SECRET,
  );
  assert.equal(res.status, 200, `bound-chat command: ${JSON.stringify(res.body)}`);
  assert.equal(res.body.received, true);
  assert.equal(res.body.applied, true, "a bound owner's command is applied");
  assert.equal(res.body.refused, false);
  const sent = telegramFetchCalls.slice(before).filter((c) => c.url.includes("/sendMessage"));
  assert.equal(sent.length, 1, "exactly one reply is sent for the command");
  assert.equal(String(JSON.parse(sent[0].options.body).chat_id), "987654321", "the reply goes to the bound chat");
  assert.ok(JSON.parse(sent[0].options.body).text.length > 0, "the reply is non-empty");
  const { rows } = await asOrg(ctx.app, orgA, async (c) =>
    c.query("SELECT id, update_id, executed, reply FROM telegram_commands WHERE update_id = $1", [9003]),
  );
  assert.equal(rows.length, 1, "the command is recorded");
  assert.ok(typeof rows[0].reply === "string" && rows[0].reply.length > 0, "the recorded reply is non-empty");
});

test("wave-0075: webhook — channel post on an active channel is ingested into mentions", { skip: !hasDb && skipReason }, async (t) => {
  if (!requireTgReady(t)) return;
  await seedMentions(t); // channel -1001234567890 is active for org A
  const res = await webhookCall(
    {
      update_id: 9100,
      channel_post: {
        message_id: 77,
        chat: { id: -1001234567890, title: "Launch channel" },
        text: "Silk Kurta — ₹1,999\nSKU: KURTA-001",
      },
    },
    TG_TEST_WEBHOOK_SECRET,
  );
  assert.equal(res.status, 200, `channel post: ${JSON.stringify(res.body)}`);
  assert.equal(res.body.received, true);
  assert.equal(res.body.applied, true, "an active channel's post is monitored");
  assert.equal(res.body.duplicate, false);
  const list = await call("GET", `/v1/telegram/mentions?channelId=${channelA}&limit=200`, ownerTokenA);
  assert.equal(list.status, 200);
  const ingested = list.body.mentions.find((m) => m.message_id === 77);
  assert.ok(ingested, "the ingested mention is listed");
  assert.equal(ingested.parsed_name, "Silk Kurta — ₹1,999");
  assert.equal(ingested.parsed_price_minor, 199900, "money is integer minor units");
  assert.equal(ingested.parsed_currency, "INR");
  assert.equal(ingested.stock_status, "unknown", "a launch post is a lead, never a stock fact");

  // A re-delivered post is a duplicate and stores nothing twice.
  const again = await webhookCall(
    {
      update_id: 9101,
      channel_post: {
        message_id: 77,
        chat: { id: -1001234567890, title: "Launch channel" },
        text: "Silk Kurta — ₹1,999\nSKU: KURTA-001",
      },
    },
    TG_TEST_WEBHOOK_SECRET,
  );
  assert.equal(again.status, 200);
  assert.equal(again.body.duplicate, true, "the re-delivered post is flagged duplicate");
  const relist = await call("GET", `/v1/telegram/mentions?channelId=${channelA}&limit=200`, ownerTokenA);
  assert.equal(relist.body.mentions.filter((m) => m.message_id === 77).length, 1, "one mention row for the message");
});
