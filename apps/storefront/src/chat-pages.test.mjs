// @botsteam-commerce/storefront — Wave 0071 (Builder C):
// Owner single-chat UI page tests.
//
// Real-Postgres + real-HTTP tests for GET /admin/chat and its
// POST routes (new / send / approve / reject). SKIP loudly when
// no database is configured.
import test from "node:test";
import { createCsrfToken } from "./csrf.mjs";
import assert from "node:assert/strict";
import http from "node:http";
import { randomUUID, randomBytes } from "node:crypto";
import { createStorefrontServer } from "./server.mjs";
import { setupTestDb, teardownTestDb, asOrg, hasDb, skipReason } from "../../../packages/commerce-core/src/db-setup.mjs";
import { sha256Hex } from "../../api/src/auth.mjs";
import { createConversation, postOwnerMessage } from "../../../packages/commerce-core/src/owner-chat.mjs";
import { setPolicy, requestApproval } from "@botsteam-commerce/commerce-core";

let ctx;
let storefront;
let port;
process.env.CSRF_SECRET = "chat-test-csrf-secret";

const HOST = "chat.example.test";
let orgId;
let org2Id;
let org2ConversationId;
let conversationId;
let approvalId;
let planId;
let ownerToken;
let memberToken;

const jar = {};
function request({ method = "GET", path, extraCookie, body }) {
  const cookies = { ...jar };
  if (extraCookie) {
    const [k, v] = extraCookie.split("=", 2);
    cookies[k] = v;
  }
  const headers = { host: HOST };
  const cookieHeader = Object.entries(cookies).map(([k, v]) => `${k}=${v}`).join("; ");
  if (cookieHeader) headers.cookie = cookieHeader;
  let payload;
  if (method === "POST" && cookies.owner_token) {
    // P8-02: admin POSTs carry the session-bound CSRF token.
    const params = new URLSearchParams(body ?? "");
    params.set("csrf_token", createCsrfToken(cookies.owner_token, process.env.CSRF_SECRET));
    payload = params.toString();
    headers["content-type"] = "application/x-www-form-urlencoded";
    headers["content-length"] = Buffer.byteLength(payload);
  } else if (body) {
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

const asOwner = (path) => request({ path, extraCookie: `owner_token=${ownerToken}` });
const asOwnerPost = (path, body) => request({ method: "POST", path, extraCookie: `owner_token=${ownerToken}`, body });
const asMemberPost = (path, body) => request({ method: "POST", path, extraCookie: `owner_token=${memberToken}`, body });
const asMember = (path) => request({ path, extraCookie: `owner_token=${memberToken}` });

test.before(async () => {
  if (!hasDb) return;
  ctx = await setupTestDb();
  orgId = randomUUID();
  org2Id = randomUUID();
  await asOrg(ctx.app, orgId, async (c) => {
    await c.query("INSERT INTO organizations (id, slug, name) VALUES ($1, $2, $3)", [orgId, "chat-org", "Chat Org"]);
    const { rows: [brand] } = await c.query("INSERT INTO brands (org_id, slug, name) VALUES ($1, $2, $3) RETURNING id", [orgId, "chat-brand", "Chat Brand"]);
    const { rows: [store] } = await c.query("INSERT INTO stores (org_id, brand_id, slug, name, default_currency) VALUES ($1, $2, $3, $4, 'INR') RETURNING id", [orgId, brand.id, "chat-store", "Chat Store"]);
    await c.query("INSERT INTO domains (store_id, hostname, is_primary, verified_at) VALUES ($1, $2, true, now())", [store.id, HOST]);
    const { rows: [owner] } = await c.query(
      "INSERT INTO organization_members (org_id, user_id, role) VALUES ($1, $2, 'owner') RETURNING id",
      [orgId, randomUUID()],
    );
    ownerToken = randomBytes(32).toString("hex");
    await c.query(
      "INSERT INTO owner_sessions (org_id, member_id, session_token_hash, expires_at) VALUES ($1, $2, $3, now() + interval '1 day')",
      [orgId, owner.id, sha256Hex(ownerToken)],
    );
    // A non-owner member with no roles: POSTs must 403 (chat.use).
    const { rows: [member] } = await c.query(
      "INSERT INTO organization_members (org_id, user_id, role) VALUES ($1, $2, 'member') RETURNING id",
      [orgId, randomUUID()],
    );
    memberToken = randomBytes(32).toString("hex");
    await c.query(
      "INSERT INTO owner_sessions (org_id, member_id, session_token_hash, expires_at) VALUES ($1, $2, $3, now() + interval '1 day')",
      [orgId, member.id, sha256Hex(memberToken)],
    );
    // Authority policy so an approved plan can actually execute.
    await setPolicy(c, orgId, { authorityMode: "supervised_autonomy" });
    // One draft plan (a non-money create_alert step) + the pending
    // approval that names it in its summary, for the approve test.
    const { rows: [plan] } = await c.query(
      "INSERT INTO ai_action_plans (org_id, steps) VALUES ($1, $2::jsonb) RETURNING id",
      [orgId, JSON.stringify([{ kind: "create_alert", payload: { trigger: "chat_test", message: "Chat test alert" } }])],
    );
    planId = plan.id;
    const approval = await requestApproval(c, orgId, {
      action: "create_alert",
      risk: "high",
      summary: `Plan ${planId} needs the owner's yes before it runs.`,
    });
    approvalId = approval.id;
  });
  // A second org with its own conversation: never visible to org 1.
  await asOrg(ctx.app, org2Id, async (c) => {
    await c.query("INSERT INTO organizations (id, slug, name) VALUES ($1, $2, $3)", [org2Id, "chat-org-2", "Chat Org 2"]);
    const conv = await createConversation(c, org2Id, { title: "Org2 chat" });
    org2ConversationId = conv.id;
    await postOwnerMessage(c, org2Id, conv.id, "ORG2-SECRET-TEXT-7f3a9");
  });
  storefront = createStorefrontServer(ctx.app);
  port = await storefront.listen(0);
});

test.after(async () => {
  if (storefront) await storefront.close();
  if (ctx) await teardownTestDb(ctx);
});

test("chat: GET without a session is the generic 404", { skip: !hasDb && skipReason }, async () => {
  const res = await request({ path: "/admin/chat" });
  assert.equal(res.status, 404);
  assert.doesNotMatch(res.body, /Chat Org/);
});

test("chat: GET with a session renders the chat window", { skip: !hasDb && skipReason }, async () => {
  const res = await asOwner("/admin/chat");
  assert.equal(res.status, 200);
  assert.match(res.body, /Chat/);
  assert.match(res.body, /New chat/);
  assert.match(res.body, /No conversations yet/);
});

test("chat: ADMIN_NAV links the page", { skip: !hasDb && skipReason }, async () => {
  const res = await asOwner("/admin/chat");
  assert.equal(res.status, 200);
  assert.ok(res.body.includes('href="/admin/chat"'), "the nav links the chat page");
});

test("chat: new chat creates a conversation and redirects to it", { skip: !hasDb && skipReason }, async () => {
  const res = await asOwnerPost("/admin/chat/new", "");
  assert.equal(res.status, 303);
  assert.match(res.location, /^\/admin\/chat\?conversation=[0-9a-f-]{36}$/);
  conversationId = res.location.split("conversation=")[1];
  const page = await asOwner(res.location);
  assert.equal(page.status, 200);
  assert.match(page.body, /New chat/);
});

test("chat: send stores the owner message and renders the AI reply", { skip: !hasDb && skipReason }, async () => {
  const res = await asOwnerPost(
    "/admin/chat/send",
    `conversation_id=${conversationId}&text=${encodeURIComponent("aaj ke orders kya hain")}`,
  );
  assert.equal(res.status, 303);
  assert.equal(res.location, `/admin/chat?conversation=${conversationId}`);
  const page = await asOwner(res.location);
  assert.equal(page.status, 200);
  assert.match(page.body, /aaj ke orders kya hain/);
  assert.match(page.body, /No orders yet today/);
  assert.match(page.body, /class="chat-owner"/);
  assert.match(page.body, /class="chat-ai"/);
  const { rows } = await asOrg(ctx.app, orgId, (c) =>
    c.query("SELECT role, text FROM owner_messages WHERE org_id = $1 AND conversation_id = $2 ORDER BY created_at", [orgId, conversationId]),
  );
  assert.equal(rows.length, 2);
  assert.equal(rows[0].role, "owner");
  assert.equal(rows[1].role, "ai");
});

test("chat: send without a conversation starts a new one", { skip: !hasDb && skipReason }, async () => {
  const res = await asOwnerPost("/admin/chat/send", `text=${encodeURIComponent("help")}`);
  assert.equal(res.status, 303);
  assert.match(res.location, /^\/admin\/chat\?conversation=[0-9a-f-]{36}$/);
  const page = await asOwner(res.location);
  assert.equal(page.status, 200);
  assert.match(page.body, /help/);
  assert.match(page.body, /I can help with/);
});

test("chat: empty message is refused gracefully", { skip: !hasDb && skipReason }, async () => {
  const before = await asOrg(ctx.app, orgId, (c) =>
    c.query("SELECT COUNT(*)::int AS n FROM owner_messages WHERE org_id = $1", [orgId]),
  );
  const res = await asOwnerPost("/admin/chat/send", `conversation_id=${conversationId}&text=`);
  assert.equal(res.status, 200);
  assert.match(res.body, /Write a message first/);
  const after = await asOrg(ctx.app, orgId, (c) =>
    c.query("SELECT COUNT(*)::int AS n FROM owner_messages WHERE org_id = $1", [orgId]),
  );
  assert.equal(after.rows[0].n, before.rows[0].n, "the empty message stored nothing");
});

test("chat: suggestions list the pending approval with Approve/Reject", { skip: !hasDb && skipReason }, async () => {
  const res = await asOwnerPost(
    "/admin/chat/send",
    `conversation_id=${conversationId}&text=${encodeURIComponent("suggestion batao")}`,
  );
  assert.equal(res.status, 303);
  const page = await asOwner(`/admin/chat?conversation=${conversationId}`);
  assert.equal(page.status, 200);
  assert.match(page.body, /Suggestion:/);
  assert.match(page.body, /Approve/);
  assert.match(page.body, /Reject/);
  assert.ok(page.body.includes(approvalId), "the pending approval id is listed");
  const match = page.body.match(/name="approval_id" value="([^"]+)"/);
  assert.ok(match, "an Approve button carries the approval id");
  assert.equal(match[1], approvalId);
});

test("chat: approve executes the plan and renders Done", { skip: !hasDb && skipReason }, async () => {
  const res = await asOwnerPost(
    `/admin/chat/${conversationId}/approve`,
    `approval_id=${approvalId}`,
  );
  assert.equal(res.status, 303);
  assert.equal(res.location, `/admin/chat?conversation=${conversationId}`);
  const page = await asOwner(res.location);
  assert.equal(page.status, 200);
  assert.match(page.body, /Done/);
  assert.match(page.body, /alert_created/);
  const { rows } = await asOrg(ctx.app, orgId, (c) =>
    c.query("SELECT status FROM ai_approvals WHERE id = $1", [approvalId]),
  );
  assert.equal(rows[0].status, "approved");
  const alerts = await asOrg(ctx.app, orgId, (c) =>
    c.query("SELECT COUNT(*)::int AS n FROM ai_alerts WHERE org_id = $1 AND message = 'Chat test alert'", [orgId]),
  );
  assert.equal(alerts.rows[0].n, 1, "the approved plan created its alert");
});

test("chat: reject decides the second approval and renders Rejected", { skip: !hasDb && skipReason }, async () => {
  let secondApprovalId;
  await asOrg(ctx.app, orgId, async (c) => {
    const { rows: [plan] } = await c.query(
      "INSERT INTO ai_action_plans (org_id, steps) VALUES ($1, $2::jsonb) RETURNING id",
      [orgId, JSON.stringify([{ kind: "create_alert", payload: { trigger: "chat_test_2", message: "Chat test alert 2" } }])],
    );
    const approval = await requestApproval(c, orgId, {
      action: "create_alert",
      risk: "high",
      summary: `Plan ${plan.id} needs the owner's yes before it runs.`,
    });
    secondApprovalId = approval.id;
  });
  const sent = await asOwnerPost(
    "/admin/chat/send",
    `conversation_id=${conversationId}&text=${encodeURIComponent("suggestion batao")}`,
  );
  assert.equal(sent.status, 303);
  const page = await asOwner(`/admin/chat?conversation=${conversationId}`);
  assert.ok(page.body.includes(secondApprovalId), "the second pending approval is listed");
  const res = await asOwnerPost(
    `/admin/chat/${conversationId}/reject`,
    `approval_id=${secondApprovalId}`,
  );
  assert.equal(res.status, 303);
  const after = await asOwner(res.location);
  assert.equal(after.status, 200);
  assert.match(after.body, /Rejected/);
  const { rows } = await asOrg(ctx.app, orgId, (c) =>
    c.query("SELECT status FROM ai_approvals WHERE id = $1", [secondApprovalId]),
  );
  assert.equal(rows[0].status, "rejected");
  const alerts = await asOrg(ctx.app, orgId, (c) =>
    c.query("SELECT COUNT(*)::int AS n FROM ai_alerts WHERE org_id = $1 AND message = 'Chat test alert 2'", [orgId]),
  );
  assert.equal(alerts.rows[0].n, 0, "the rejected plan created nothing");
});

test("chat: cross-org conversation is not visible", { skip: !hasDb && skipReason }, async () => {
  const res = await asOwner(`/admin/chat?conversation=${org2ConversationId}`);
  assert.equal(res.status, 200);
  assert.doesNotMatch(res.body, /ORG2-SECRET-TEXT-7f3a9/);
  assert.match(res.body, /does not exist in your org/);
});

test("chat: a non-owner member cannot send (403)", { skip: !hasDb && skipReason }, async () => {
  const res = await asMemberPost(
    "/admin/chat/send",
    `conversation_id=${conversationId}&text=${encodeURIComponent("aaj ke orders kya hain")}`,
  );
  assert.equal(res.status, 403);
});

test("chat: a non-owner member cannot open the chat (403)", { skip: !hasDb && skipReason }, async () => {
  const res = await asMember("/admin/chat");
  assert.equal(res.status, 403);
});
