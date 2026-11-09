// @botsteam-commerce/api — Wave 0071: Owner Single-Chat UI API tests.
//
// Real-HTTP + real-Postgres tests for POST /v1/chat/messages,
// GET /v1/chat/conversations/:id and GET /v1/chat/conversations.
//   TEST_DATABASE_URL=<redacted>
//
// The engine (packages/commerce-core/src/owner-chat.mjs) is the
// source of truth for intents and replies; these tests pin the
// HTTP contract only — a non-empty reply, the conversation wiring,
// ordering, pagination and org isolation — never reply wording.
// No money crosses this API (no minor-unit fields in any chat
// shape). The 0071 migration is applied explicitly here because
// db-setup.mjs does not register it yet; the migration itself is
// idempotent (IF NOT EXISTS / ON CONFLICT DO NOTHING), so a later
// registration does not double-apply it.
import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { setupTestDb, teardownTestDb, asOrg, hasDb, skipReason } from "../../../packages/commerce-core/src/db-setup.mjs";
import { createApiServer } from "./server.mjs";
import { sha256Hex } from "./auth.mjs";
import {
  chatMessageResponseSchema,
  chatConversationDetailSchema,
  chatConversationListResponseSchema,
} from "./schemas.mjs";
import { setPolicy, createOpportunity, createActionPlan, requestApproval } from "../../../packages/commerce-core/src/ai-manager.mjs";

let ctx;
let api;
let base;
let orgA;
let orgB;
let ownerTokenA;
let ownerTokenB;
let customerTokenA;

test.before(async () => {
  if (!hasDb) return;
  ctx = await setupTestDb();
  // Wave 0071 tables (not yet in db-setup.mjs's MIGRATIONS list).
  const migration = readFileSync(
    new URL("../../../packages/commerce-core/migrations/0071_owner_chat.sql", import.meta.url),
    "utf8",
  );
  await ctx.owner.query(migration);
  orgA = randomUUID();
  orgB = randomUUID();
  for (const [orgId, slug] of [[orgA, "chat-org-a"], [orgB, "chat-org-b"]]) {
    await asOrg(ctx.app, orgId, async (c) => {
      await c.query("INSERT INTO organizations (id, slug, name) VALUES ($1, $2, $3)", [orgId, slug, `Chat Org ${slug}`]);
      const { rows: [member] } = await c.query(
        "INSERT INTO organization_members (org_id, user_id, role) VALUES ($1, $2, 'owner') RETURNING id",
        [orgId, randomUUID()],
      );
      const token = randomBytes(32).toString("hex");
      await c.query(
        "INSERT INTO owner_sessions (org_id, member_id, session_token_hash, expires_at) VALUES ($1, $2, $3, now() + interval '1 day')",
        [orgId, member.id, sha256Hex(token)],
      );
      if (orgId === orgA) ownerTokenA = token;
      else ownerTokenB = token;
    });
  }
  await asOrg(ctx.app, orgA, async (c) => {
    const { rows: [brand] } = await c.query("INSERT INTO brands (org_id, slug, name) VALUES ($1, $2, $3) RETURNING id", [orgA, "chat-brand", "Chat Brand"]);
    const { rows: [store] } = await c.query("INSERT INTO stores (org_id, brand_id, slug, name, default_currency) VALUES ($1, $2, $3, $4, 'INR') RETURNING id", [orgA, brand.id, "chat-store", "Chat Store"]);
    const { rows: [customer] } = await c.query(
      "INSERT INTO customers (org_id, email, name, status) VALUES ($1, $2, $3, 'active') RETURNING id",
      [orgA, "buyer@example.test", "Buyer"],
    );
    customerTokenA = randomBytes(32).toString("hex");
    await c.query(
      "INSERT INTO customer_sessions (org_id, customer_id, store_id, session_token_hash, expires_at) VALUES ($1, $2, $3, $4, now() + interval '1 day')",
      [orgA, customer.id, store.id, sha256Hex(customerTokenA)],
    );
  });
  api = createApiServer(ctx.app);
  const address = await api.listen(0);
  base = `http://127.0.0.1:${address.port}`;
});

test.after(async () => {
  if (api) await api.close();
  if (ctx) await teardownTestDb(ctx);
});

async function call(path, { method = "GET", token = ownerTokenA, body = null } = {}) {
  const headers = {};
  if (token !== undefined && token !== null) headers.authorization = `Bearer ${token}`;
  if (body !== null) headers["content-type"] = "application/json";
  const res = await fetch(`${base}${path}`, {
    method,
    headers,
    body: body === null ? undefined : JSON.stringify(body),
  });
  return { status: res.status, body: await res.json() };
}

async function postMessage(text, conversationId = undefined, token = ownerTokenA) {
  const body = { text };
  if (conversationId !== undefined) body.conversationId = conversationId;
  return call("/v1/chat/messages", { method: "POST", token, body });
}

test("chat: POST without conversationId creates a conversation and returns the AI reply", { skip: !hasDb && skipReason }, async () => {
  const res = await postMessage("hello, what can you do?");
  assert.equal(res.status, 201, JSON.stringify(res.body));
  const parsed = chatMessageResponseSchema.safeParse(res.body);
  assert.ok(parsed.success, `response matches ChatMessageResponse: ${JSON.stringify(parsed.error?.issues)}`);
  assert.ok(res.body.conversationId, "a conversation id is returned");
  assert.equal(typeof res.body.intent, "string");
  assert.ok(res.body.intent.length > 0, "an intent is returned");
  assert.equal(typeof res.body.replyText, "string");
  assert.ok(res.body.replyText.length > 0, "a non-empty AI reply is returned");
  assert.equal(typeof res.body.executed, "boolean");
  assert.equal(res.body.executed, false, "an unknown-intent reply executed nothing");
  // The conversation exists and holds the two messages.
  const thread = await call(`/v1/chat/conversations/${res.body.conversationId}`);
  assert.equal(thread.status, 200, JSON.stringify(thread.body));
  assert.equal(thread.body.messages.length, 2, "owner turn + AI reply");
  assert.equal(thread.body.messages[0].role, "owner");
  assert.equal(thread.body.messages[0].text, "hello, what can you do?");
  assert.equal(thread.body.messages[1].role, "ai");
  assert.equal(thread.body.messages[1].text, res.body.replyText);
  assert.equal(thread.body.messages[1].id, res.body.messageId);
});

test("chat: POST 'haan' with one pending approval executes the plan and reports executed=true", { skip: !hasDb && skipReason }, async () => {
  await asOrg(ctx.app, orgA, async (c) => {
    await setPolicy(c, orgA, { authorityMode: "supervised_autonomy" });
    const opportunity = await createOpportunity(c, orgA, { source: "chat_api_test", title: "Send a test alert" });
    const plan = await createActionPlan(c, orgA, {
      opportunityId: opportunity.id,
      steps: [{ kind: "create_alert", payload: { trigger: "chat_api_test", message: "Chat API approved alert" } }],
    });
    await requestApproval(c, orgA, {
      action: "chat_approve_plan", risk: "high",
      summary: `Approve plan ${plan.id} (create alert).`,
    });
  });
  const created = await postMessage("koi suggestion batao");
  assert.equal(created.status, 201, JSON.stringify(created.body));
  assert.match(created.body.replyText, /Send a test alert/);
  assert.equal(created.body.executed, false, "listing suggestions executes nothing");
  const approved = await postMessage("haan kar do", created.body.conversationId);
  assert.equal(approved.status, 201, JSON.stringify(approved.body));
  assert.equal(approved.body.executed, true, "the explicit executed flag is true on a real execution");
  assert.match(approved.body.replyText, /^Done — plan /);
  assert.match(approved.body.replyText, /create_alert \(alert_created\)/);
  assert.ok(approved.body.approvalId, "the reply links the decided approval");
  const alerts = await asOrg(ctx.app, orgA, async (c) => {
    const { rows } = await c.query("SELECT COUNT(*)::int AS n FROM ai_alerts WHERE org_id = $1 AND message = 'Chat API approved alert'", [orgA]);
    return rows[0].n;
  });
  assert.equal(alerts, 1, "the plan step really ran via the API");
});


test("chat: POST with conversationId appends to the same conversation", { skip: !hasDb && skipReason }, async () => {
  const first = await postMessage("first message");
  assert.equal(first.status, 201, JSON.stringify(first.body));
  const second = await postMessage("second message", first.body.conversationId);
  assert.equal(second.status, 201, JSON.stringify(second.body));
  assert.equal(second.body.conversationId, first.body.conversationId, "the same conversation continues");
  const thread = await call(`/v1/chat/conversations/${first.body.conversationId}`);
  assert.equal(thread.status, 200);
  assert.equal(thread.body.messages.length, 4, "two owner turns + two AI replies");
  assert.deepEqual(thread.body.messages.map((m) => m.role), ["owner", "ai", "owner", "ai"]);
  assert.deepEqual(
    thread.body.messages.filter((m) => m.role === "owner").map((m) => m.text),
    ["first message", "second message"],
  );
});

test("chat: empty or whitespace-only text is 400 with a named error", { skip: !hasDb && skipReason }, async () => {
  for (const text of ["", "   ", "\n\t"]) {
    const res = await postMessage(text);
    assert.equal(res.status, 400, JSON.stringify(res.body));
    assert.equal(typeof res.body.error.code, "string");
    assert.ok(res.body.error.code.length > 0);
  }
  const missing = await call("/v1/chat/messages", { method: "POST", body: {} });
  assert.equal(missing.status, 400, JSON.stringify(missing.body));
  assert.equal(missing.body.error.code, "validation_error");
});

test("chat: POST to an unknown conversation is 404 with a named error", { skip: !hasDb && skipReason }, async () => {
  const res = await postMessage("hello?", randomUUID());
  assert.equal(res.status, 404, JSON.stringify(res.body));
  assert.equal(res.body.error.code, "owner_conversation_not_found");
});

test("chat: GET thread returns the conversation with messages in order", { skip: !hasDb && skipReason }, async () => {
  const first = await postMessage("thread order check");
  assert.equal(first.status, 201);
  await postMessage("follow-up", first.body.conversationId);
  const res = await call(`/v1/chat/conversations/${first.body.conversationId}`);
  assert.equal(res.status, 200, JSON.stringify(res.body));
  const parsed = chatConversationDetailSchema.safeParse(res.body);
  assert.ok(parsed.success, `response matches ChatConversationDetail: ${JSON.stringify(parsed.error?.issues)}`);
  assert.equal(res.body.id, first.body.conversationId);
  assert.equal(res.body.org_id, orgA);
  assert.ok(res.body.title, "the conversation has a title");
  assert.equal(res.body.messages.length, 4);
  const created = res.body.messages.map((m) => m.created_at);
  assert.deepEqual(created, [...created].sort(), "messages are created_at ASC");
});

test("chat: GET list paginates, newest first", { skip: !hasDb && skipReason }, async () => {
  const ids = [];
  for (const text of ["list one", "list two", "list three"]) {
    const res = await postMessage(text);
    assert.equal(res.status, 201, JSON.stringify(res.body));
    ids.push(res.body.conversationId);
  }
  const page1 = await call("/v1/chat/conversations?limit=2&offset=0");
  assert.equal(page1.status, 200, JSON.stringify(page1.body));
  const parsed = chatConversationListResponseSchema.safeParse(page1.body);
  assert.ok(parsed.success, `response matches ChatConversationListResponse: ${JSON.stringify(parsed.error?.issues)}`);
  assert.equal(page1.body.conversations.length, 2);
  assert.equal(page1.body.limit, 2);
  assert.equal(page1.body.offset, 0);
  // Newest first: the last-created conversation heads the list.
  assert.equal(page1.body.conversations[0].id, ids[2]);
  const page2 = await call("/v1/chat/conversations?limit=2&offset=2");
  assert.equal(page2.status, 200);
  const seen = [...page1.body.conversations, ...page2.body.conversations].map((c) => c.id);
  assert.ok(ids.every((id) => seen.includes(id)), "both pages together cover the three new conversations");
  assert.equal(new Set(seen).size, seen.length, "no conversation repeats across pages");
});

test("chat: cross-org access returns 404 and leaks nothing", { skip: !hasDb && skipReason }, async () => {
  const created = await postMessage("private to org A");
  assert.equal(created.status, 201, JSON.stringify(created.body));
  const asB = await call(`/v1/chat/conversations/${created.body.conversationId}`, { token: ownerTokenB });
  assert.equal(asB.status, 404, JSON.stringify(asB.body));
  assert.equal(asB.body.error.code, "owner_conversation_not_found");
  const postAsB = await postMessage("intruder", created.body.conversationId, ownerTokenB);
  assert.equal(postAsB.status, 404, JSON.stringify(postAsB.body));
  const listB = await call("/v1/chat/conversations", { token: ownerTokenB });
  assert.equal(listB.status, 200);
  assert.ok(!listB.body.conversations.some((c) => c.id === created.body.conversationId), "org B's list never shows org A's conversation");
  const unknownAsB = await call(`/v1/chat/conversations/${randomUUID()}`, { token: ownerTokenB });
  assert.equal(unknownAsB.status, 404);
});

test("chat: unauthenticated is 401 and customers are 403 (owner only)", { skip: !hasDb && skipReason }, async () => {
  for (const path of ["/v1/chat/messages", "/v1/chat/conversations", `/v1/chat/conversations/${randomUUID()}`]) {
    const method = path === "/v1/chat/messages" ? "POST" : "GET";
    const noAuth = await call(path, { method, token: null, body: method === "POST" ? { text: "hi" } : null });
    assert.equal(noAuth.status, 401, `${method} ${path} without a token`);
    assert.equal(noAuth.body.error.code, "unauthenticated");
    const asCustomer = await call(path, { method, token: customerTokenA, body: method === "POST" ? { text: "hi" } : null });
    assert.equal(asCustomer.status, 403, `${method} ${path} as a customer`);
    assert.equal(asCustomer.body.error.code, "forbidden");
  }
});

test("chat: GET an unknown conversation id is 404", { skip: !hasDb && skipReason }, async () => {
  const res = await call(`/v1/chat/conversations/${randomUUID()}`);
  assert.equal(res.status, 404, JSON.stringify(res.body));
  assert.equal(res.body.error.code, "owner_conversation_not_found");
});
