// Real-HTTP tests for the Wave 0075 Telegram admin page: bot
// status, bound owner chats, monitored channels, mentions +
// import-draft, command audit log, listings, and RBAC
// (telegram.manage) on every POST.
//
//   TEST_DATABASE_URL=postgres://commerce_test:commerce_test@localhost:5432/commerce_test_tg_c npm test -- apps/storefront/src/telegram-pages.test.mjs
// Test files run serially because every file resets the same disposable database.
// DO NOT run concurrently with other DB-backed suites: setupTestDb drops every table.
//
// Tables come from migration 0075 via setupTestDb (no fixture DDL).
// No live Telegram call is ever made here; no token value is ever rendered.
import test from "node:test";
import { createCsrfToken } from "./csrf.mjs";
import assert from "node:assert/strict";
import http from "node:http";
import { randomUUID } from "node:crypto";
import { createStorefrontServer } from "./server.mjs";
import { setupTestDb, teardownTestDb, asOrg, hasDb, skipReason } from "../../../packages/commerce-core/src/db-setup.mjs";
import { sha256Hex } from "../../api/src/auth.mjs";

process.env.CSRF_SECRET = "wave-0075-test-secret-do-not-use-in-production";


let ctx;
let storefront;
let port;
const HOST = "wave-0075.example.test";
let orgId;
let ownerToken;
let memberToken;
let member2Token;
let memberId;
let storeId;
let seedChannelId;
let seedChatId;
let seedMentionId;
let seedProductId;

const jar = {};
function request({ method = "GET", path, extraCookie, body, noCsrf = false, noCookie = false }) {
  const cookies = noCookie ? {} : { ...jar };
  if (extraCookie) {
    const [k, v] = extraCookie.split("=", 2);
    cookies[k] = v;
  }
  const headers = { host: HOST };
  const cookieHeader = Object.entries(cookies).map(([k, v]) => `${k}=${v}`).join("; ");
  if (cookieHeader) headers.cookie = cookieHeader;
  let payload;
  if (method === "POST" && cookies.owner_token && !noCsrf) {
    const params = new URLSearchParams(body ?? "");
    params.set("csrf_token", createCsrfToken(cookies.owner_token, process.env.CSRF_SECRET));
    body = Object.fromEntries(params.entries());
  }
  if (body) {
    payload = new URLSearchParams(body).toString();
    headers["content-type"] = "application/x-www-form-urlencoded";
    headers["content-length"] = Buffer.byteLength(payload);
  }
  return new Promise((resolve, reject) => {
    const req = http.request({ hostname: "127.0.0.1", port, path, method, headers }, (res) => {
      let data = "";
      res.on("data", (chunk) => (data += chunk));
      res.on("end", () => {
        for (const set of res.headers["set-cookie"] ?? []) {
          const [pair] = set.split(";");
          const [k, v] = pair.split("=", 2);
          jar[k] = v;
        }
        resolve({ status: res.statusCode, body: data, headers: res.headers, location: res.headers.location });
      });
    });
    req.on("error", reject);
    if (payload) req.write(payload);
    req.end();
  });
}

const asOwner = (path, method = "GET", body = null) => request({ method, path, body, extraCookie: `owner_token=${ownerToken}` });
const asMember = (path, method = "GET", body = null) => request({ method, path, body, extraCookie: `owner_token=${memberToken}` });
const asMember2 = (path, method = "GET", body = null) => request({ method, path, body, extraCookie: `owner_token=${member2Token}` });

test.before(async () => {
  if (!hasDb) return;
  ctx = await setupTestDb();
  storefront = createStorefrontServer(ctx.app);
  port = await storefront.listen(0);
  orgId = randomUUID();
  await asOrg(ctx.app, orgId, async (c) => {
    await c.query("INSERT INTO organizations (id, slug, name) VALUES ($1, $2, $3)", [orgId, "wave-0075-org", "Wave 0075 Org"]);
    const { rows: [brand] } = await c.query("INSERT INTO brands (org_id, slug, name) VALUES ($1, 'wave-0075-brand', 'Wave 0075 Brand') RETURNING id", [orgId]);
    const { rows: [store] } = await c.query(
      "INSERT INTO stores (org_id, brand_id, slug, name, default_currency, default_country) VALUES ($1, $2, $3, $4, 'USD', 'US') RETURNING id",
      [orgId, brand.id, "wave-0075-store", "Wave 0075 Store"],
    );
    storeId = store.id;
    const { rows: [owner] } = await c.query(
      "INSERT INTO organization_members (org_id, user_id, role) VALUES ($1, $2, 'owner') RETURNING id",
      [orgId, randomUUID()],
    );
    ownerToken = randomUUID();
    await c.query(
      "INSERT INTO owner_sessions (org_id, member_id, session_token_hash, expires_at) VALUES ($1, $2, $3, now() + interval '1 day')",
      [orgId, owner.id, sha256Hex(ownerToken)],
    );
    const { rows: [member] } = await c.query(
      "INSERT INTO organization_members (org_id, user_id, role) VALUES ($1, $2, 'member') RETURNING id",
      [orgId, randomUUID()],
    );
    memberId = member.id;
    memberToken = randomUUID();
    await c.query(
      "INSERT INTO owner_sessions (org_id, member_id, session_token_hash, expires_at) VALUES ($1, $2, $3, now() + interval '1 day')",
      [orgId, member.id, sha256Hex(memberToken)],
    );
    const { rows: [member2] } = await c.query(
      "INSERT INTO organization_members (org_id, user_id, role) VALUES ($1, $2, 'member') RETURNING id",
      [orgId, randomUUID()],
    );
    member2Token = randomUUID();
    await c.query(
      "INSERT INTO owner_sessions (org_id, member_id, session_token_hash, expires_at) VALUES ($1, $2, $3, now() + interval '1 day')",
      [orgId, member2.id, sha256Hex(member2Token)],
    );
    // Seed rows the page lists: one not_added channel, one bound
    // chat, one unmatched mention (unknown stock), one command,
    // one draft listing over a seed product.
    const { rows: [channel] } = await c.query(
      "INSERT INTO telegram_monitored_channels (org_id, channel_id, title, status) VALUES ($1, '@launch_channel', 'Launch Channel', 'not_added') RETURNING id",
      [orgId],
    );
    seedChannelId = channel.id;
    const { rows: [conversation] } = await c.query(
      "INSERT INTO owner_conversations (org_id, title) VALUES ($1, 'Telegram') RETURNING id",
      [orgId],
    );
    const { rows: [chat] } = await c.query(
      "INSERT INTO telegram_chats (org_id, telegram_chat_id, conversation_id, bound_by, status) VALUES ($1, '111222333', $2, 'owner', 'active') RETURNING id",
      [orgId, conversation.id],
    );
    seedChatId = chat.id;
    const { rows: [mention] } = await c.query(
      `INSERT INTO telegram_product_mentions (org_id, channel_id, message_id, raw_text, parsed_name, parsed_sku,
         parsed_price_minor, parsed_currency, match_kind, stock_status, stock_source)
       VALUES ($1, $2, 1001, 'Test Widget TG-100 $19.99', 'Test Widget', 'TG-100', 1999, 'USD', 'none', 'unknown', NULL)
       RETURNING id`,
      [orgId, seedChannelId],
    );
    seedMentionId = mention.id;
    await c.query(
      "INSERT INTO telegram_commands (org_id, chat_id, update_id, command, intent, reply, executed) VALUES ($1, $2, 9001, '/start', 'help', 'Hello — I can check stock, list products and report stock.', false)",
      [orgId, seedChatId],
    );
    const { rows: [product] } = await c.query(
      "INSERT INTO products (store_id, slug, name, status) VALUES ($1, 'seed-product', 'Seed Product', 'active') RETURNING id",
      [storeId],
    );
    seedProductId = product.id;
    await c.query(
      "INSERT INTO telegram_listings (org_id, product_id, store_id, channel, status) VALUES ($1, $2, $3, 'web', 'draft')",
      [orgId, seedProductId, storeId],
    );
  });
});

test.after(async () => {
  if (storefront) await storefront.close();
  if (ctx) await teardownTestDb(ctx);
});

test("telegram page: renders all sections for the owner", { skip: !hasDb && skipReason }, async () => {
  const res = await asOwner("/admin/telegram");
  assert.equal(res.status, 200, "page renders");
  for (const heading of ["Telegram", "Bot status", "Bound owner chat", "Monitored channels", "Mentions", "Command audit log", "Listings"]) {
    assert.ok(res.body.includes(heading), `page shows '${heading}'`);
  }
  assert.ok(res.body.includes("BotFather"), "page gives BotFather connect instructions");
  assert.ok(res.body.includes("vault://"), "page names the vault:// ref rule");
  assert.ok(res.body.includes("never shows a token"), "page states it never shows a token value");
  assert.ok(res.body.includes("must be added as an admin"), "page states the bot-admin platform limit");
  assert.ok(res.body.includes("not_configured"), "no bot registered yet, honestly not_configured");
  assert.ok(res.body.includes("Test Widget"), "page lists the seeded mention's parsed name");
  assert.ok(res.body.includes("TG-100"), "page lists the seeded mention's parsed SKU");
  assert.ok(res.body.includes("$19.99"), "page shows the parsed price in its own currency");
  assert.ok(res.body.includes("unknown"), "unknown stock stays unknown, never guessed");
  assert.ok(res.body.includes("approval"), "page names the approval gate for import-draft");
  assert.ok(res.body.includes("no publish button"), "page states publishing has no button here");
  assert.ok(res.body.includes('href="/admin/telegram"'), "ADMIN_NAV links the Telegram page");
});

test("telegram page: no session gets the generic 404", { skip: !hasDb && skipReason }, async () => {
  const res = await request({ path: "/admin/telegram", noCookie: true });
  assert.equal(res.status, 404, "no session is a 404, not a leak");
});

test("telegram page: POST without csrf is 403", { skip: !hasDb && skipReason }, async () => {
  const res = await request({ method: "POST", path: "/admin/telegram/bot", body: { username: "my_shop_bot", token_ref: "vault://telegram/bot-token" }, extraCookie: `owner_token=${ownerToken}`, noCsrf: true });
  assert.equal(res.status, 403, "missing csrf token is refused");
});

test("telegram page: POST without the permission is 403 (never 404)", { skip: !hasDb && skipReason }, async () => {
  // member2 has no roles at all.
  const denied = [
    await asMember2("/admin/telegram/bot", "POST", { username: "my_shop_bot", token_ref: "vault://telegram/bot-token" }),
    await asMember2("/admin/telegram/chats/bind", "POST", { telegram_chat_id: "999888777" }),
    await asMember2(`/admin/telegram/chats/${seedChatId}/revoke`, "POST", {}),
    await asMember2("/admin/telegram/channels", "POST", { channel_id: "@other_channel" }),
    await asMember2(`/admin/telegram/channels/${seedChannelId}/activate`, "POST", {}),
    await asMember2(`/admin/telegram/channels/${seedChannelId}/deactivate`, "POST", {}),
    await asMember2(`/admin/telegram/mentions/${seedMentionId}/import-draft`, "POST", { store_id: storeId }),
  ];
  for (const res of denied) assert.equal(res.status, 403, "unprivileged member is refused");
  const rows = await asOrg(ctx.app, orgId, async (c) => {
    const { rows: [bots] } = await c.query("SELECT COUNT(*)::int AS n FROM telegram_bots WHERE org_id = $1", [orgId]);
    const { rows: [chats] } = await c.query("SELECT COUNT(*)::int AS n FROM telegram_chats WHERE org_id = $1", [orgId]);
    const { rows: [channels] } = await c.query("SELECT COUNT(*)::int AS n FROM telegram_monitored_channels WHERE org_id = $1", [orgId]);
    const { rows: [m] } = await c.query("SELECT matched_product_id FROM telegram_product_mentions WHERE id = $1", [seedMentionId]);
    return { bots: bots.n, chats: chats.n, channels: channels.n, matched: m.matched_product_id };
  });
  assert.equal(rows.bots, 0, "the refused bot register wrote nothing");
  assert.equal(rows.chats, 1, "the refused bind wrote nothing");
  assert.equal(rows.channels, 1, "the refused channel add wrote nothing");
  assert.equal(rows.matched, null, "the refused import-draft wrote nothing");
});

test("telegram page: bot register refuses a plaintext token, never stores it; vault:// connects", { skip: !hasDb && skipReason }, async () => {
  const plain = await asOwner("/admin/telegram/bot", "POST", { username: "my_shop_bot", token_ref: "123456:ABC-plaintext-token" });
  assert.equal(plain.status, 200, "plaintext refusal returns the page, not a redirect");
  assert.ok(plain.body.includes("plaintext"), "plaintext refusal names the problem");
  const none = await asOrg(ctx.app, orgId, async (c) => {
    const { rows } = await c.query("SELECT id FROM telegram_bots WHERE org_id = $1", [orgId]);
    return rows;
  });
  assert.equal(none.length, 0, "no bot row was stored for the plaintext attempt");
  const connected = await asOwner("/admin/telegram/bot", "POST", { username: "my_shop_bot", token_ref: "vault://telegram/bot-token" });
  assert.equal(connected.status, 303, "vault:// register redirects");
  assert.equal(connected.location, "/admin/telegram");
  const row = await asOrg(ctx.app, orgId, async (c) => {
    const { rows: [r] } = await c.query("SELECT username, token_ref, status FROM telegram_bots WHERE org_id = $1", [orgId]);
    return r;
  });
  assert.equal(row.username, "my_shop_bot");
  assert.equal(row.token_ref, "vault://telegram/bot-token");
  assert.equal(row.status, "connected");
  const page = await asOwner("/admin/telegram");
  assert.ok(page.body.includes("my_shop_bot"), "page shows the bot username");
  assert.ok(page.body.includes("connected"), "page now reports the bot connected");
  assert.ok(!page.body.includes("123456:ABC-plaintext-token"), "the refused plaintext token never appears on the page");
});

test("telegram page: bind creates a chat + Telegram conversation; revoke flips it", { skip: !hasDb && skipReason }, async () => {
  const bound = await asOwner("/admin/telegram/chats/bind", "POST", { telegram_chat_id: "444555666", bound_by: "owner" });
  assert.equal(bound.status, 303, "bind redirects");
  assert.equal(bound.location, "/admin/telegram");
  const chat = await asOrg(ctx.app, orgId, async (c) => {
    const { rows: [r] } = await c.query("SELECT id, conversation_id, status FROM telegram_chats WHERE org_id = $1 AND telegram_chat_id = '444555666'", [orgId]);
    return r;
  });
  assert.equal(chat.status, "active", "bound chat starts active");
  const conversation = await asOrg(ctx.app, orgId, async (c) => {
    const { rows: [r] } = await c.query("SELECT title FROM owner_conversations WHERE id = $1", [chat.conversation_id]);
    return r;
  });
  assert.equal(conversation.title, "Telegram", "bind creates a Telegram-titled owner conversation");
  const page = await asOwner("/admin/telegram");
  assert.ok(page.body.includes("444555666"), "page lists the bound chat id");
  assert.ok(page.body.includes(`/admin/chat?conversation=${chat.conversation_id}`), "page links the bound conversation");
  const revoked = await asOwner(`/admin/telegram/chats/${chat.id}/revoke`, "POST", {});
  assert.equal(revoked.status, 303, "revoke redirects");
  const after = await asOrg(ctx.app, orgId, async (c) => {
    const { rows: [r] } = await c.query("SELECT status FROM telegram_chats WHERE id = $1", [chat.id]);
    return r;
  });
  assert.equal(after.status, "revoked", "revoke flips the chat to revoked");
});

test("telegram page: channel add starts not_added; activate/deactivate flip status", { skip: !hasDb && skipReason }, async () => {
  const added = await asOwner("/admin/telegram/channels", "POST", { channel_id: "@deals_channel", title: "Deals" });
  assert.equal(added.status, 303, "channel add redirects");
  assert.equal(added.location, "/admin/telegram");
  const channel = await asOrg(ctx.app, orgId, async (c) => {
    const { rows: [r] } = await c.query("SELECT id, status FROM telegram_monitored_channels WHERE org_id = $1 AND channel_id = '@deals_channel'", [orgId]);
    return r;
  });
  assert.equal(channel.status, "not_added", "a new channel starts not_added — never monitored until activated");
  const pageBefore = await asOwner("/admin/telegram");
  assert.ok(pageBefore.body.includes("must be added as an admin"), "page explains why a not_added channel is not monitored");
  const activated = await asOwner(`/admin/telegram/channels/${channel.id}/activate`, "POST", {});
  assert.equal(activated.status, 303, "activate redirects");
  const active = await asOrg(ctx.app, orgId, async (c) => {
    const { rows: [r] } = await c.query("SELECT status FROM telegram_monitored_channels WHERE id = $1", [channel.id]);
    return r;
  });
  assert.equal(active.status, "active", "activate flips the channel to active");
  const deactivated = await asOwner(`/admin/telegram/channels/${channel.id}/deactivate`, "POST", {});
  assert.equal(deactivated.status, 303, "deactivate redirects");
  const disabled = await asOrg(ctx.app, orgId, async (c) => {
    const { rows: [r] } = await c.query("SELECT status FROM telegram_monitored_channels WHERE id = $1", [channel.id]);
    return r;
  });
  assert.equal(disabled.status, "disabled", "deactivate flips the channel to disabled");
  const reactivated = await asOwner(`/admin/telegram/channels/${channel.id}/activate`, "POST", {});
  assert.equal(reactivated.status, 303, "re-activate redirects");
  const again = await asOrg(ctx.app, orgId, async (c) => {
    const { rows: [r] } = await c.query("SELECT status FROM telegram_monitored_channels WHERE id = $1", [channel.id]);
    return r;
  });
  assert.equal(again.status, "active", "activate flips a disabled channel back to active");
});

test("telegram page: import-draft needs a store, creates a draft product + pending approval, never a listing", { skip: !hasDb && skipReason }, async () => {
  const noStore = await asOwner(`/admin/telegram/mentions/${seedMentionId}/import-draft`, "POST", {});
  assert.equal(noStore.status, 200, "missing store returns the page, not a redirect");
  assert.ok(noStore.body.includes("store"), "missing-store refusal names the store requirement");
  const imported = await asOwner(`/admin/telegram/mentions/${seedMentionId}/import-draft`, "POST", { store_id: storeId });
  assert.equal(imported.status, 303, "import-draft redirects");
  assert.equal(imported.location, "/admin/telegram");
  const product = await asOrg(ctx.app, orgId, async (c) => {
    const { rows: [r] } = await c.query("SELECT id, name, slug, status FROM products WHERE store_id = $1 AND slug = 'test-widget'", [storeId]);
    return r;
  });
  assert.equal(product.name, "Test Widget");
  assert.equal(product.status, "draft", "the imported product is a draft — never published");
  const variant = await asOrg(ctx.app, orgId, async (c) => {
    const { rows: [r] } = await c.query("SELECT sku, price_minor, currency, status FROM product_variants WHERE product_id = $1", [product.id]);
    return r;
  });
  assert.equal(variant.sku, "TG-100");
  assert.equal(variant.price_minor, 1999, "price stays integer minor units");
  assert.equal(variant.currency, "USD");
  assert.equal(variant.status, "draft");
  const approval = await asOrg(ctx.app, orgId, async (c) => {
    const { rows: [r] } = await c.query("SELECT action, status, summary FROM ai_approvals WHERE org_id = $1 AND action = $2", [orgId, `telegram_import_draft:${seedMentionId}`]);
    return r;
  });
  assert.equal(approval.status, "pending", "import-draft opens a pending approval");
  assert.ok(approval.summary.includes("draft only"), "approval summary states draft-only");
  const mention = await asOrg(ctx.app, orgId, async (c) => {
    const { rows: [r] } = await c.query("SELECT matched_product_id FROM telegram_product_mentions WHERE id = $1", [seedMentionId]);
    return r;
  });
  assert.equal(mention.matched_product_id, product.id, "the mention links to the draft product");
  const listings = await asOrg(ctx.app, orgId, async (c) => {
    const { rows } = await c.query("SELECT id FROM telegram_listings WHERE org_id = $1 AND product_id = $2", [orgId, product.id]);
    return rows;
  });
  assert.equal(listings.length, 0, "import-draft creates no listing row — publishing needs its own approval");
  const page = await asOwner("/admin/telegram");
  assert.ok(page.body.includes("Test Widget"), "page now shows the matched product name");
  const repeat = await asOwner(`/admin/telegram/mentions/${seedMentionId}/import-draft`, "POST", { store_id: storeId });
  assert.equal(repeat.status, 200, "a second import returns the page, not a redirect");
  assert.ok(repeat.body.includes("already imported"), "a second import names the already-imported guard");
});

test("telegram page: command audit log + listings render from real rows", { skip: !hasDb && skipReason }, async () => {
  const page = await asOwner("/admin/telegram");
  assert.equal(page.status, 200);
  assert.ok(page.body.includes("/start"), "page lists the seeded command");
  assert.ok(page.body.includes("help"), "page lists the command intent");
  assert.ok(page.body.includes("Hello — I can check stock"), "page shows the reply excerpt");
  assert.ok(page.body.includes("Seed Product"), "page lists the seeded listing product");
  assert.ok(page.body.includes("Wave 0075 Store"), "page lists the seeded listing store");
  assert.ok(page.body.includes("web"), "page lists the seeded listing channel");
  assert.ok(page.body.includes("draft"), "page lists the seeded listing status");
});

test("telegram page: granting telegram.manage lets a member through the guards", { skip: !hasDb && skipReason }, async () => {
  const created = await asOwner("/admin/roles", "POST", { name: "Telegram operator", description: "manages Telegram" });
  assert.equal(created.status, 303, "role creation redirects");
  const roleId = await asOrg(ctx.app, orgId, async (c) => {
    const { rows: [r] } = await c.query("SELECT id FROM owner_roles WHERE org_id = $1 AND name = 'Telegram operator'", [orgId]);
    return r.id;
  });
  const deniedBefore = await asMember("/admin/telegram/bot", "POST", { username: "member_bot", token_ref: "vault://telegram/bot-token" });
  assert.equal(deniedBefore.status, 403, "member without the permission is refused first");
  const granted = await asOwner(`/admin/roles/${roleId}/permissions`, "POST", { permission: "telegram.manage" });
  assert.equal(granted.status, 303, "granting telegram.manage redirects");
  const assigned = await asOwner(`/admin/roles/${roleId}/assign`, "POST", { member_id: memberId });
  assert.equal(assigned.status, 303, "assign redirects");
  const allowed = await asMember("/admin/telegram/bot", "POST", { username: "member_bot", token_ref: "vault://telegram/bot-token" });
  assert.equal(allowed.status, 303, "member with telegram.manage passes the guard");
  const row = await asOrg(ctx.app, orgId, async (c) => {
    const { rows: [r] } = await c.query("SELECT username FROM telegram_bots WHERE org_id = $1", [orgId]);
    return r;
  });
  assert.equal(row.username, "member_bot", "member's bot register wrote");
  const rolesPage = await asMember("/admin/roles");
  assert.ok(rolesPage.body.includes("telegram.manage"), "roles page lists the new permission");
});
