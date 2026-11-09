// @botsteam-commerce/api — WhatsApp API routes (Wave 0072) tests.
//
// Real-HTTP + real-Postgres, same harness as api.test.mjs. The
// server boots on an ephemeral port and the tests call it with
// raw fetch (the SDK has no WhatsApp methods in this wave).
//   TEST_DATABASE_URL=postgres://commerce_test:commerce_test@localhost:5432/commerce_test_wa_b npm test -- src/whatsapp-api.test.mjs
//
// Readiness: Builder A owns the engine (whatsapp.mjs) and the
// migration (0072_whatsapp.sql). The DB-backed tests below only run
// when BOTH have landed (engine importable + wa_* tables present);
// until then they skip loudly with the reason, and the
// *-unavailable tests assert the fail-closed 503 instead. Nothing
// here invents schema: readiness is probed from information_schema
// and the engine import, never from a CREATE TABLE.
import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { setupTestDb, teardownTestDb, asOrg, hasDb, skipReason } from "../../../packages/commerce-core/src/db-setup.mjs";
import { createApiServer } from "./server.mjs";
import { sha256Hex } from "./auth.mjs";
import { ROUTES } from "./router.mjs";

let ctx;
let api;
let base;
let orgA;
let orgB;
let storeA;
let customerA;
let ownerTokenA;
let customerTokenA;
let ownerTokenB;
let waEngine = false;
let waTables = false;
let waReady = false;

const PHONE_A = "+919876543210"; // opted in by the opt-in test, used by the send tests
const PHONE_B = "+919876543211"; // never opted in

async function rawToken() {
  return randomBytes(32).toString("hex");
}

async function call(method, path, token, body) {
  const headers = { "content-type": "application/json" };
  if (token) headers.authorization = `Bearer ${token}`;
  const res = await fetch(`${base}${path}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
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

  // Engine present? (Builder A's file; import failure is not a
  // test failure — it means the wave dependency has not landed.)
  try {
    await import("../../../packages/commerce-core/src/whatsapp.mjs");
    waEngine = true;
  } catch {
    waEngine = false;
  }
  // Tables present? (Builder A's migration; probed, never created.)
  const { rows } = await ctx.app.query(
    `SELECT table_name FROM information_schema.tables
     WHERE table_schema = 'public'
     AND table_name IN ('wa_messages', 'wa_optins', 'wa_funnels', 'wa_funnel_events')`,
  );
  const found = new Set(rows.map((r) => r.table_name));
  waTables = ["wa_messages", "wa_optins", "wa_funnels", "wa_funnel_events"].every((t) => found.has(t));
  waReady = waEngine && waTables;

  orgA = randomUUID();
  await asOrg(ctx.app, orgA, async (c) => {
    await c.query("INSERT INTO organizations (id, slug, name) VALUES ($1, $2, $3)", [orgA, "wa-a", "WA A Org"]);
    const { rows: [brand] } = await c.query("INSERT INTO brands (org_id, slug, name) VALUES ($1, $2, $3) RETURNING id", [orgA, "wa-a-brand", "WA A Brand"]);
    const { rows: [store] } = await c.query("INSERT INTO stores (org_id, brand_id, slug, name, default_currency) VALUES ($1, $2, $3, $4, 'INR') RETURNING id", [orgA, brand.id, "wa-a-store", "WA A Store"]);
    storeA = store.id;
    const { rows: [customer] } = await c.query(
      "INSERT INTO customers (org_id, email, name, status) VALUES ($1, $2, $3, 'active') RETURNING id",
      [orgA, "wa-alice@example.test", "WA Alice"],
    );
    customerA = customer.id;
    const { rows: [member] } = await c.query(
      "INSERT INTO organization_members (org_id, user_id, role) VALUES ($1, $2, 'owner') RETURNING id",
      [orgA, randomUUID()],
    );
    customerTokenA = await rawToken();
    ownerTokenA = await rawToken();
    await c.query(
      "INSERT INTO customer_sessions (org_id, customer_id, store_id, session_token_hash, expires_at) VALUES ($1, $2, $3, $4, now() + interval '1 day')",
      [orgA, customerA, storeA, sha256Hex(customerTokenA)],
    );
    await c.query(
      "INSERT INTO owner_sessions (org_id, member_id, session_token_hash, expires_at) VALUES ($1, $2, $3, now() + interval '1 day')",
      [orgA, member.id, sha256Hex(ownerTokenA)],
    );
  });

  // Org B: a second tenant for the isolation check.
  orgB = randomUUID();
  await asOrg(ctx.app, orgB, async (c) => {
    await c.query("INSERT INTO organizations (id, slug, name) VALUES ($1, $2, $3)", [orgB, "wa-b", "WA B Org"]);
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
});

test.after(async () => {
  if (api) await api.close();
  if (ctx) await teardownTestDb(ctx);
});

// The router <-> OpenAPI contract for the seven WhatsApp routes.
// DB-free: it only reads the route table and openapi.json.
test("wave-0072: contract — the seven WhatsApp routes are in the router and in openapi.json", () => {
  const dir = dirname(fileURLToPath(import.meta.url));
  const doc = JSON.parse(readFileSync(join(dir, "..", "openapi.json"), "utf8"));
  const docRoutes = new Set();
  for (const [path, methods] of Object.entries(doc.paths)) {
    const normalized = path.replace(/\{(\w+)\}/g, ":$1");
    for (const method of Object.keys(methods)) docRoutes.add(`${method.toUpperCase()} ${normalized}`);
  }
  const expected = [
    "POST /v1/whatsapp/send",
    "GET /v1/whatsapp/messages",
    "POST /v1/whatsapp/funnels",
    "GET /v1/whatsapp/funnels",
    "POST /v1/whatsapp/funnels/:funnelId/toggle",
    "POST /v1/whatsapp/funnels/:funnelId/test-event",
    "POST /v1/whatsapp/optin",
  ];
  for (const route of expected) {
    assert.ok(ROUTES.some((r) => `${r.method} ${r.path}` === route), `${route} is in the router`);
    assert.ok(docRoutes.has(route), `${route} is in openapi.json`);
  }
  // The docs page renders the new routes from openapi.json.
  assert.ok(JSON.stringify(doc.paths).includes("/v1/whatsapp/send"), "openapi.json carries the WhatsApp paths");
});

test("wave-0072: auth — unauthenticated callers are refused on every WhatsApp route", { skip: !hasDb && skipReason }, async () => {
  await expectError(call("POST", "/v1/whatsapp/send", undefined, { storeId: storeA, phone: PHONE_A, template: "order_confirm", class: "utility", idempotencyKey: "noauth-1" }), 401, "unauthenticated");
  await expectError(call("POST", "/v1/whatsapp/send", "not-a-real-token", { storeId: storeA, phone: PHONE_A, template: "order_confirm", class: "utility", idempotencyKey: "noauth-2" }), 401, "unauthenticated");
  await expectError(call("GET", "/v1/whatsapp/messages", undefined), 401, "unauthenticated");
  await expectError(call("GET", "/v1/whatsapp/funnels", undefined), 401, "unauthenticated");
  await expectError(call("POST", "/v1/whatsapp/optin", undefined, { storeId: storeA, phone: PHONE_A }), 401, "unauthenticated");
  await expectError(call("POST", `/v1/whatsapp/funnels/${randomUUID()}/toggle`, undefined, {}), 401, "unauthenticated");
  await expectError(call("POST", `/v1/whatsapp/funnels/${randomUUID()}/test-event`, undefined, { commentRef: "c1", commentText: "hi" }), 401, "unauthenticated");
});

test("wave-0072: auth — customers cannot touch WhatsApp routes (owner only)", { skip: !hasDb && skipReason }, async () => {
  await expectError(call("POST", "/v1/whatsapp/send", customerTokenA, { storeId: storeA, phone: PHONE_A, template: "order_confirm", class: "utility", idempotencyKey: "cust-1" }), 403, "forbidden");
  await expectError(call("POST", "/v1/whatsapp/optin", customerTokenA, { storeId: storeA, phone: PHONE_A }), 403, "forbidden");
  await expectError(call("GET", "/v1/whatsapp/messages", customerTokenA), 403, "forbidden");
});

test("wave-0072: validation — bad bodies are 400 validation_error before any engine call", { skip: !hasDb && skipReason }, async () => {
  // Unknown class.
  await expectError(call("POST", "/v1/whatsapp/send", ownerTokenA, { storeId: storeA, phone: PHONE_A, template: "order_confirm", class: "transactional", idempotencyKey: "bad-1" }), 400, "validation_error");
  // Missing idempotency key.
  await expectError(call("POST", "/v1/whatsapp/send", ownerTokenA, { storeId: storeA, phone: PHONE_A, template: "order_confirm", class: "utility" }), 400, "validation_error");
  // storeId must be a UUID.
  await expectError(call("POST", "/v1/whatsapp/send", ownerTokenA, { storeId: "not-a-uuid", phone: PHONE_A, template: "order_confirm", class: "utility", idempotencyKey: "bad-2" }), 400, "validation_error");
  // Empty keyword on funnel create.
  await expectError(call("POST", "/v1/whatsapp/funnels", ownerTokenA, { storeId: storeA, keyword: "  ", dmTemplate: "order_confirm" }), 400, "validation_error");
  // limit above the 200 cap on the messages list.
  await expectError(call("GET", "/v1/whatsapp/messages?limit=500", ownerTokenA), 400, "validation_error");
  // Non-UUID funnel id on toggle.
  await expectError(call("POST", "/v1/whatsapp/funnels/not-a-uuid/toggle", ownerTokenA, {}), 400, "validation_error");
});

// Until Builder A lands, the engine-backed and table-backed routes
// fail closed with 503 whatsapp_unavailable — never a 500, never
// a crash of the router. These tests assert that dependency
// behaviour and skip once the wave is complete.
test("wave-0072: unavailable — engine/tables missing reads 503 whatsapp_unavailable, not 500", { skip: !hasDb && skipReason }, async (t) => {
  if (waReady) {
    t.skip("engine + tables present — the unavailable path no longer applies");
    return;
  }
  await expectError(call("POST", "/v1/whatsapp/send", ownerTokenA, { storeId: storeA, phone: PHONE_A, template: "order_confirm", class: "utility", idempotencyKey: "unavail-1" }), 503, "whatsapp_unavailable");
  await expectError(call("GET", "/v1/whatsapp/messages", ownerTokenA), 503, "whatsapp_unavailable");
  await expectError(call("POST", "/v1/whatsapp/funnels", ownerTokenA, { storeId: storeA, keyword: "STORE", dmTemplate: "order_confirm" }), 503, "whatsapp_unavailable");
  await expectError(call("POST", "/v1/whatsapp/optin", ownerTokenA, { storeId: storeA, phone: PHONE_A }), 503, "whatsapp_unavailable");
});

function requireWaReady(t) {
  if (!waReady) {
    t.skip(`Builder A dependency not landed yet (engine: ${waEngine}, wa_* tables: ${waTables}) — run again once whatsapp.mjs + migration 0072 are in the tree`);
    return false;
  }
  return true;
}

test("wave-0072: opt-in — owner records an opt-in for a phone", { skip: !hasDb && skipReason }, async (t) => {
  if (!requireWaReady(t)) return;
  const { status, body } = await call("POST", "/v1/whatsapp/optin", ownerTokenA, { storeId: storeA, customerId: customerA, phone: PHONE_A, source: "checkout" });
  assert.equal(status, 201, `opt-in create: ${JSON.stringify(body)}`);
  assert.equal(body.phone, PHONE_A);
  assert.equal(body.status, "opted_in");
  assert.equal(body.store_id, storeA);
});

test("wave-0072: send — no opt-in is refused with whatsapp_optin_missing", { skip: !hasDb && skipReason }, async (t) => {
  if (!requireWaReady(t)) return;
  await expectError(call("POST", "/v1/whatsapp/send", ownerTokenA, { storeId: storeA, phone: PHONE_B, template: "order_confirm", class: "utility", params: { orderId: randomUUID() }, idempotencyKey: "nooptin-1" }), 403, "whatsapp_optin_missing");
});

test("wave-0072: send — marketing without approval is refused with whatsapp_approval_required", { skip: !hasDb && skipReason }, async (t) => {
  if (!requireWaReady(t)) return;
  await expectError(call("POST", "/v1/whatsapp/send", ownerTokenA, { storeId: storeA, phone: PHONE_A, template: "festival_reengage", class: "marketing", params: { festivalName: "Diwali" }, idempotencyKey: "mkt-noapproval-1" }), 403, "whatsapp_approval_required");
});

test("wave-0072: send — template/class mismatch and unknown template are 400s with the engine code", { skip: !hasDb && skipReason }, async (t) => {
  if (!requireWaReady(t)) return;
  // order_confirm is a utility template; declaring it marketing is refused by the router.
  await expectError(call("POST", "/v1/whatsapp/send", ownerTokenA, { storeId: storeA, phone: PHONE_A, template: "order_confirm", class: "marketing", params: { orderId: randomUUID() }, idempotencyKey: "mismatch-1" }), 400, "whatsapp_template_class_mismatch");
  // Unknown template: the engine answers whatsapp_unknown_template.
  await expectError(call("POST", "/v1/whatsapp/send", ownerTokenA, { storeId: storeA, phone: PHONE_A, template: "no_such_template", class: "utility", params: {}, idempotencyKey: "unknown-tpl-1" }), 400, "whatsapp_unknown_template");
  // Missing a required template param: order_confirm needs orderId.
  await expectError(call("POST", "/v1/whatsapp/send", ownerTokenA, { storeId: storeA, phone: PHONE_A, template: "order_confirm", class: "utility", params: {}, idempotencyKey: "missing-param-1" }), 400, "whatsapp_template_param_missing");
});

test("wave-0072: send — utility with opt-in queues (200, status queued, cost NULL, never a claimed delivery)", { skip: !hasDb && skipReason }, async (t) => {
  if (!requireWaReady(t)) return;
  const { status, body } = await call("POST", "/v1/whatsapp/send", ownerTokenA, {
    storeId: storeA, phone: PHONE_A, template: "order_confirm", class: "utility",
    params: { orderId: randomUUID() }, idempotencyKey: "send-utility-1",
  });
  assert.equal(status, 200, `utility send: ${JSON.stringify(body)}`);
  assert.equal(body.status, "queued");
  assert.equal(body.template, "order_confirm");
  assert.equal(body.class, "utility");
  assert.equal(body.phone, PHONE_A);
  assert.equal(body.cost_minor, null, "test provider never charges — cost stays NULL");
  assert.ok(typeof body.reason === "string" && body.reason.length > 0, "a named reason is returned");
  assert.notEqual(body.status, "sent", "a queued row is never claimed as sent");
});

test("wave-0072: send — dedupe: the same idempotencyKey twice queues one message row", { skip: !hasDb && skipReason }, async (t) => {
  if (!requireWaReady(t)) return;
  const first = await call("POST", "/v1/whatsapp/send", ownerTokenA, {
    storeId: storeA, phone: PHONE_A, template: "shipping_update", class: "utility",
    params: { orderId: randomUUID() }, idempotencyKey: "dedupe-1",
  });
  assert.equal(first.status, 200, `first dedupe send: ${JSON.stringify(first.body)}`);
  const second = await call("POST", "/v1/whatsapp/send", ownerTokenA, {
    storeId: storeA, phone: PHONE_A, template: "shipping_update", class: "utility",
    params: { orderId: randomUUID() }, idempotencyKey: "dedupe-1",
  });
  assert.equal(second.status, 200, `second dedupe send: ${JSON.stringify(second.body)}`);
  assert.equal(second.body.id, first.body.id, "the same key returns the same message row");
  const list = await call("GET", `/v1/whatsapp/messages?storeId=${storeA}&limit=200`, ownerTokenA);
  assert.equal(list.status, 200);
  const keyed = list.body.messages.filter((m) => m.idempotency_key === "dedupe-1");
  assert.equal(keyed.length, 1, "one row for the deduped key");
});

test("wave-0072: messages — list filters by store/status and paginates", { skip: !hasDb && skipReason }, async (t) => {
  if (!requireWaReady(t)) return;
  // Three more utility sends so pagination has rows to cut.
  for (const key of ["page-1", "page-2", "page-3"]) {
    const r = await call("POST", "/v1/whatsapp/send", ownerTokenA, {
      storeId: storeA, phone: PHONE_A, template: "cart_recovery", class: "utility",
      params: { cartId: randomUUID() }, idempotencyKey: key,
    });
    assert.equal(r.status, 200, `pagination seed ${key}: ${JSON.stringify(r.body)}`);
  }
  const page1 = await call("GET", `/v1/whatsapp/messages?storeId=${storeA}&limit=2&offset=0`, ownerTokenA);
  assert.equal(page1.status, 200);
  assert.equal(page1.body.messages.length, 2, "limit=2 returns two rows");
  assert.equal(page1.body.limit, 2);
  assert.equal(page1.body.offset, 0);
  const page2 = await call("GET", `/v1/whatsapp/messages?storeId=${storeA}&limit=2&offset=2`, ownerTokenA);
  assert.equal(page2.body.messages.length, 2, "offset=2 returns the next two rows");
  assert.ok(!page2.body.messages.some((m) => page1.body.messages.some((p) => p.id === m.id)), "pages do not overlap");
  const queued = await call("GET", `/v1/whatsapp/messages?storeId=${storeA}&status=queued&limit=200`, ownerTokenA);
  assert.ok(queued.body.messages.length >= 5, "queued filter returns the queued rows");
  assert.ok(queued.body.messages.every((m) => m.status === "queued"));
  // Other orgs see nothing (RLS): org B's owner lists zero rows.
  const otherOrg = await call("GET", "/v1/whatsapp/messages?limit=200", ownerTokenB);
  assert.equal(otherOrg.status, 200);
  assert.equal(otherOrg.body.messages.length, 0, "org B sees none of org A's messages");
});

test("wave-0072: funnels — create, list (store/active filters), toggle flips active", { skip: !hasDb && skipReason }, async (t) => {
  if (!requireWaReady(t)) return;
  const { status, body } = await call("POST", "/v1/whatsapp/funnels", ownerTokenA, {
    storeId: storeA, keyword: "STORE", dmTemplate: "order_confirm", link: "https://example.test/store",
  });
  assert.equal(status, 201, `funnel create: ${JSON.stringify(body)}`);
  assert.equal(body.keyword, "store", "the engine stores keywords lowercase");
  assert.equal(body.dm_template, "order_confirm");
  assert.equal(body.active, true);
  const funnelId = body.id;

  const list = await call("GET", `/v1/whatsapp/funnels?storeId=${storeA}`, ownerTokenA);
  assert.equal(list.status, 200);
  assert.ok(list.body.funnels.some((f) => f.id === funnelId), "the created funnel is listed");
  const activeOnly = await call("GET", `/v1/whatsapp/funnels?storeId=${storeA}&active=true`, ownerTokenA);
  assert.ok(activeOnly.body.funnels.some((f) => f.id === funnelId), "active filter includes it while active");
  assert.ok(activeOnly.body.funnels.every((f) => f.active === true));

  const toggledOff = await call("POST", `/v1/whatsapp/funnels/${funnelId}/toggle`, ownerTokenA, {});
  assert.equal(toggledOff.status, 200);
  assert.equal(toggledOff.body.active, false, "first toggle turns it off");
  const inactiveOnly = await call("GET", `/v1/whatsapp/funnels?storeId=${storeA}&active=false`, ownerTokenA);
  assert.ok(inactiveOnly.body.funnels.some((f) => f.id === funnelId), "inactive filter finds it while off");
  const toggledOn = await call("POST", `/v1/whatsapp/funnels/${funnelId}/toggle`, ownerTokenA, {});
  assert.equal(toggledOn.body.active, true, "second toggle turns it back on");

  await expectError(call("POST", `/v1/whatsapp/funnels/${randomUUID()}/toggle`, ownerTokenA, {}), 404, "whatsapp_funnel_not_found");
});

test("wave-0072: funnels — manual test event matches whole-word keyword, never a live IG call", { skip: !hasDb && skipReason }, async (t) => {
  if (!requireWaReady(t)) return;
  const { status, body } = await call("POST", "/v1/whatsapp/funnels", ownerTokenA, {
    storeId: storeA, keyword: "ALIPPO", dmTemplate: "festival_reengage",
  });
  assert.equal(status, 201, `test-event funnel create: ${JSON.stringify(body)}`);
  const funnelId = body.id;

  const matched = await call("POST", `/v1/whatsapp/funnels/${funnelId}/test-event`, ownerTokenA, {
    commentRef: "commenter-1", commentText: "I want ALIPPO deals please",
  });
  assert.equal(matched.status, 201, `matched test event: ${JSON.stringify(matched.body)}`);
  assert.equal(matched.body.matched, true);
  assert.equal(matched.body.funnel_id, funnelId, "the ALIPPO funnel is the one that matched");
  assert.ok(matched.body.event_id, "a matched comment records an event row");
  assert.equal(matched.body.dm_status, "needs_optin", "no opt-in exists for the commenter ref, so no DM is sent");
  assert.ok(matched.body.event, "the recorded event row is returned");
  assert.equal(matched.body.event.funnel_id, funnelId);
  assert.equal(matched.body.event.dm_status, "needs_optin");
  assert.equal(matched.body.event.matched, true);

  const unmatched = await call("POST", `/v1/whatsapp/funnels/${funnelId}/test-event`, ownerTokenA, {
    commentRef: "commenter-2", commentText: "hello there, nice post",
  });
  assert.equal(unmatched.status, 201);
  assert.equal(unmatched.body.matched, false);
  assert.equal(unmatched.body.funnel_id, null, "no funnel matched");
  assert.equal(unmatched.body.event_id, null, "a non-match records no event row");
  assert.equal(unmatched.body.dm_status, "not_matched");
  assert.equal(unmatched.body.event, null);

  await expectError(call("POST", `/v1/whatsapp/funnels/${randomUUID()}/test-event`, ownerTokenA, { commentRef: "c9", commentText: "ALIPPO" }), 404, "whatsapp_funnel_not_found");
});
