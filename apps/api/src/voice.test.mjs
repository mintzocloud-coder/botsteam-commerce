// @botsteam-commerce/api — Voice AI API routes (Wave 0068) tests.
//
// Real-HTTP + real-Postgres, same harness as the other API route tests.
// The server boots on an ephemeral port and the tests call it with
// raw fetch (the SDK has no voice methods in this wave).
//   TEST_DATABASE_URL=postgres://commerce_test:commerce_test@localhost:5432/commerce_test_voice_b npm test -- src/voice.test.mjs
//
// The engine (voice.mjs) and migration 0068 landed with Builder A:
// the tests below assume both are present and fail (not skip) when
// they are not — a missing voice_* table is a real failure here,
// not a pending dependency. Nothing here invents schema: plan
// seeding goes through the engine (createActionPlan /
// submitVoiceTranscript / speakVoiceSuggestion), exactly as the
// engine's own tests do.
import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID, randomBytes, createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { setupTestDb, teardownTestDb, asOrg, hasDb, skipReason } from "../../../packages/commerce-core/src/db-setup.mjs";
import { createApiServer } from "./server.mjs";
import { sha256Hex } from "./auth.mjs";
import { ROUTES } from "./router.mjs";
import { createActionPlan, setPolicy, decideApproval, listPendingApprovals } from "../../../packages/commerce-core/src/ai-manager.mjs";
import {
  connectVoiceProvider,
  submitVoiceTranscript,
  speakVoiceSuggestion,
} from "../../../packages/commerce-core/src/voice.mjs";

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

async function callRaw(method, path, token, bodyBuffer, contentType) {
  const headers = {};
  if (contentType) headers["content-type"] = contentType;
  if (token) headers.authorization = `Bearer ${token}`;
  const res = await fetch(`${base}${path}`, { method, headers, body: bodyBuffer });
  const json = await res.json().catch(() => ({}));
  return { status: res.status, body: json };
}

function multipartAudio({ filename = "note.webm", mime = "audio/webm", bytes = Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0x00, 0xff]), field = "audio" } = {}) {
  const boundary = `----voice-api-test-${randomUUID().slice(0, 8)}`;
  const head = Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${field}"; filename="${filename}"\r\nContent-Type: ${mime}\r\n\r\n`, "utf8");
  const tail = Buffer.from(`\r\n--${boundary}--\r\n`, "utf8");
  return { body: Buffer.concat([head, bytes, tail]), contentType: `multipart/form-data; boundary=${boundary}` };
}

function multipartFieldsOnly(fields) {
  const boundary = `----voice-api-test-${randomUUID().slice(0, 8)}`;
  const chunks = [];
  for (const [name, value] of Object.entries(fields)) {
    chunks.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`, "utf8"));
  }
  chunks.push(Buffer.from(`--${boundary}--\r\n`, "utf8"));
  return { body: Buffer.concat(chunks), contentType: `multipart/form-data; boundary=${boundary}` };
}

async function expectError(promise, status, code) {
  const { status: gotStatus, body } = await promise;
  assert.equal(gotStatus, status, `status for ${code}: got ${gotStatus} ${JSON.stringify(body)}`);
  assert.equal(body?.error?.code, code, `code for ${code}`);
}

async function seedAnsweredSessionWithSuggestion(orgId, planSteps) {
  // Session -> answered via a suggest transcript, then the plan is
  // spoken: session awaiting_approval, suggestion 'spoken'. (Same
  // helper as the engine's voice.test.mjs.)
  let session;
  await asOrg(ctx.app, orgId, async (c) => {
    const { rows: [row] } = await c.query(
      "INSERT INTO voice_sessions (org_id, language) VALUES ($1, 'hi') RETURNING id, org_id, language, status",
      [orgId],
    );
    session = row;
    await setPolicy(c, orgId, { authorityMode: "supervised_autonomy" });
  });
  let plan;
  await asOrg(ctx.app, orgId, async (c) => {
    plan = await createActionPlan(c, orgId, { steps: planSteps });
  });
  await asOrg(ctx.app, orgId, async (c) => {
    await submitVoiceTranscript(c, orgId, { sessionId: session.id, transcript: "koi suggestion batao" });
  });
  let spoken;
  await asOrg(ctx.app, orgId, async (c) => {
    spoken = await speakVoiceSuggestion(c, orgId, { sessionId: session.id, planId: plan.id });
  });
  return { session, plan, spoken };
}

async function seedPaidOrders(orgId, storeId) {
  // Two paid orders today (2 x 1999 + 1 x 2500 = 6498) and one
  // still-placed order (1 x 999) that must NOT be counted. (Same
  // seed as the engine's voice.test.mjs.)
  return asOrg(ctx.app, orgId, async (c) => {
    const { rows: [brand] } = await c.query("SELECT id FROM brands WHERE org_id = $1 LIMIT 1", [orgId]);
    const { rows: [product] } = await c.query(
      "INSERT INTO products (store_id, brand_id, slug, name, status) VALUES ($1, $2, $3, $4, 'active') RETURNING id",
      [storeId, brand.id, `voice-widget-${randomUUID().slice(0, 8)}`, "Voice Widget"],
    );
    const { rows: [variant] } = await c.query(
      "INSERT INTO product_variants (product_id, sku, price_minor, currency, status) VALUES ($1, $2, 1999, 'USD', 'active') RETURNING id",
      [product.id, `VOICE-1-${randomUUID().slice(0, 8)}`],
    );
    const { rows: [quote] } = await c.query(
      "INSERT INTO price_quotes (variant_id, unit_price_minor, currency, valid_from, valid_until) VALUES ($1, 1999, 'USD', now(), now() + interval '1 hour') RETURNING id",
      [variant.id],
    );
    const mkOrder = async (qty, unitPrice, status, n) => {
      const { rows: [cart] } = await c.query(
        "INSERT INTO carts (store_id, session_token_hash, currency, expires_at) VALUES ($1, $2, 'USD', now() + interval '1 day') RETURNING id",
        [storeId, createHash("sha256").update(`voice-cart-${n}-${randomUUID()}`).digest("hex")],
      );
      const { rows: [checkout] } = await c.query(
        "INSERT INTO checkout_sessions (cart_id, currency, expires_at) VALUES ($1, 'USD', now() + interval '1 hour') RETURNING id",
        [cart.id],
      );
      const { rows: [seq] } = await c.query("SELECT nextval('order_number_seq') AS n");
      const { rows: [order] } = await c.query(
        "INSERT INTO merchant_orders (store_id, checkout_id, order_number, status, currency) VALUES ($1, $2, $3, 'placed', 'USD') RETURNING id",
        [storeId, checkout.id, `ORD-${String(seq.n).padStart(6, "0")}`],
      );
      await c.query(
        "INSERT INTO merchant_order_lines (order_id, variant_id, quote_id, quantity, unit_price_minor, currency) VALUES ($1, $2, $3, $4, $5, 'USD')",
        [order.id, variant.id, quote.id, qty, unitPrice],
      );
      if (status !== "placed") {
        await c.query("UPDATE merchant_orders SET status = $1 WHERE id = $2", [status, order.id]);
      }
      return order.id;
    };
    await mkOrder(2, 1999, "paid", 1);
    await mkOrder(1, 2500, "paid", 2);
    await mkOrder(1, 999, "placed", 3);
  });
}

test.before(async () => {
  if (!hasDb) return;
  ctx = await setupTestDb();
  api = createApiServer(ctx.app);
  const address = await api.listen(0);
  base = `http://127.0.0.1:${address.port}`;

  orgA = randomUUID();
  await asOrg(ctx.app, orgA, async (c) => {
    await c.query("INSERT INTO organizations (id, slug, name) VALUES ($1, $2, $3)", [orgA, "voice-a", "Voice A Org"]);
    const { rows: [brand] } = await c.query("INSERT INTO brands (org_id, slug, name) VALUES ($1, $2, $3) RETURNING id", [orgA, "voice-a-brand", "Voice A Brand"]);
    const { rows: [store] } = await c.query("INSERT INTO stores (org_id, brand_id, slug, name, default_currency) VALUES ($1, $2, $3, $4, 'USD') RETURNING id", [orgA, brand.id, "voice-a-store", "Voice A Store"]);
    storeA = store.id;
    const { rows: [customer] } = await c.query(
      "INSERT INTO customers (org_id, email, name, status) VALUES ($1, $2, $3, 'active') RETURNING id",
      [orgA, "voice-alice@example.test", "Voice Alice"],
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
    // The test STT provider is configured for org A, so audio
    // uploads can be transcribed (by recording a no-transcript
    // turn, never by faking one).
    await connectVoiceProvider(c, orgA, { kind: "stt", provider: "test" });
  });

  // Org B: a second tenant for the isolation check. No STT
  // provider is configured here on purpose (the not-configured
  // audio refusal is asserted against it).
  orgB = randomUUID();
  await asOrg(ctx.app, orgB, async (c) => {
    await c.query("INSERT INTO organizations (id, slug, name) VALUES ($1, $2, $3)", [orgB, "voice-b", "Voice B Org"]);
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

// The router <-> OpenAPI contract for the eight Voice routes.
// DB-free: it only reads the route table and openapi.json.
test("wave-0068: contract — the eight Voice routes are in the router and in openapi.json", () => {
  const dir = dirname(fileURLToPath(import.meta.url));
  const doc = JSON.parse(readFileSync(join(dir, "..", "openapi.json"), "utf8"));
  const docRoutes = new Set();
  for (const [path, methods] of Object.entries(doc.paths)) {
    const normalized = path.replace(/\{(\w+)\}/g, ":$1");
    for (const method of Object.keys(methods)) docRoutes.add(`${method.toUpperCase()} ${normalized}`);
  }
  const expected = [
    "POST /v1/voice/sessions",
    "GET /v1/voice/sessions",
    "GET /v1/voice/sessions/:sessionId",
    "POST /v1/voice/sessions/:sessionId/audio",
    "POST /v1/voice/sessions/:sessionId/transcript",
    "POST /v1/voice/sessions/:sessionId/approve",
    "POST /v1/voice/sessions/:sessionId/reject",
    "GET /v1/voice/suggestions",
  ];
  for (const route of expected) {
    assert.ok(ROUTES.some((r) => `${r.method} ${r.path}` === route), `${route} is in the router`);
    assert.ok(docRoutes.has(route), `${route} is in openapi.json`);
  }
  // The audio upload is documented as multipart/form-data.
  const audioOp = doc.paths["/v1/voice/sessions/{sessionId}/audio"].post;
  assert.ok(audioOp.requestBody.content["multipart/form-data"], "audio upload is multipart/form-data in openapi.json");
  assert.ok(JSON.stringify(doc.paths).includes("/v1/voice/sessions"), "openapi.json carries the Voice paths");
});

test("wave-0068: docs — GET /docs lists the Voice paths", { skip: !hasDb && skipReason }, async () => {
  const res = await fetch(`${base}/docs`);
  assert.equal(res.status, 200);
  const html = await res.text();
  assert.ok(html.includes("/v1/voice/sessions"), "docs list the voice sessions path");
  assert.ok(html.includes("/v1/voice/suggestions"), "docs list the voice suggestions path");
});

test("wave-0068: auth — unauthenticated callers are refused on every Voice route", { skip: !hasDb && skipReason }, async () => {
  const id = randomUUID();
  await expectError(call("POST", "/v1/voice/sessions", undefined, {}), 401, "unauthenticated");
  await expectError(call("POST", "/v1/voice/sessions", "not-a-real-token", {}), 401, "unauthenticated");
  await expectError(call("GET", "/v1/voice/sessions", undefined), 401, "unauthenticated");
  await expectError(call("GET", `/v1/voice/sessions/${id}`, undefined), 401, "unauthenticated");
  await expectError(call("POST", `/v1/voice/sessions/${id}/transcript`, undefined, { transcript: "haan" }), 401, "unauthenticated");
  await expectError(call("POST", `/v1/voice/sessions/${id}/approve`, undefined, {}), 401, "unauthenticated");
  await expectError(call("POST", `/v1/voice/sessions/${id}/reject`, undefined, {}), 401, "unauthenticated");
  await expectError(call("GET", "/v1/voice/suggestions", undefined), 401, "unauthenticated");
  const up = multipartAudio();
  await expectError(callRaw("POST", `/v1/voice/sessions/${id}/audio`, undefined, up.body, up.contentType), 401, "unauthenticated");
});

test("wave-0068: auth — customers cannot touch Voice routes (owner only)", { skip: !hasDb && skipReason }, async () => {
  const id = randomUUID();
  await expectError(call("POST", "/v1/voice/sessions", customerTokenA, {}), 403, "forbidden");
  await expectError(call("GET", "/v1/voice/sessions", customerTokenA), 403, "forbidden");
  await expectError(call("GET", `/v1/voice/sessions/${id}`, customerTokenA), 403, "forbidden");
  await expectError(call("POST", `/v1/voice/sessions/${id}/transcript`, customerTokenA, { transcript: "haan" }), 403, "forbidden");
  await expectError(call("GET", "/v1/voice/suggestions", customerTokenA), 403, "forbidden");
});

test("wave-0068: sessions — create defaults to hi, en works, unknown language is 400", { skip: !hasDb && skipReason }, async () => {
  const { status, body } = await call("POST", "/v1/voice/sessions", ownerTokenA, {});
  assert.equal(status, 201, `create session: ${JSON.stringify(body)}`);
  assert.equal(body.language, "hi", "language defaults to hi");
  assert.equal(body.status, "created");
  assert.equal(body.org_id, orgA);
  assert.ok(body.id, "a session id is returned");

  const en = await call("POST", "/v1/voice/sessions", ownerTokenA, { language: "en" });
  assert.equal(en.status, 201);
  assert.equal(en.body.language, "en");

  await expectError(call("POST", "/v1/voice/sessions", ownerTokenA, { language: "fr" }), 400, "validation_error");
});

test("wave-0068: sessions — list newest first with limit, get returns turns newest first, unknown id is 404", { skip: !hasDb && skipReason }, async () => {
  const mk = async () => (await call("POST", "/v1/voice/sessions", ownerTokenA, {})).body;
  const first = await mk();
  const second = await mk();
  const third = await mk();

  const list = await call("GET", "/v1/voice/sessions?limit=2", ownerTokenA);
  assert.equal(list.status, 200);
  assert.equal(list.body.sessions.length, 2, "limit=2 returns two sessions");
  assert.equal(list.body.limit, 2);
  assert.equal(list.body.sessions[0].id, third.id, "newest session is first");
  assert.equal(list.body.sessions[1].id, second.id);
  assert.ok(list.body.sessions.every((s) => s.org_id === orgA), "only this org's sessions are listed");
  // Org B sees none of org A's sessions.
  const otherOrg = await call("GET", "/v1/voice/sessions?limit=100", ownerTokenB);
  assert.equal(otherOrg.status, 200);
  assert.ok(!otherOrg.body.sessions.some((s) => s.id === first.id), "org B sees none of org A's sessions");

  await expectError(call("GET", "/v1/voice/sessions?limit=101", ownerTokenA), 400, "validation_error");

  // A transcript writes in + out turns; the detail returns them newest first.
  const detailBefore = await call("GET", `/v1/voice/sessions/${first.id}`, ownerTokenA);
  assert.equal(detailBefore.status, 200);
  assert.deepEqual(detailBefore.body.turns, [], "a fresh session has no turns");
  const replied = await call("POST", `/v1/voice/sessions/${first.id}/transcript`, ownerTokenA, { transcript: "hello duniya" });
  assert.equal(replied.status, 200);
  const detail = await call("GET", `/v1/voice/sessions/${first.id}`, ownerTokenA);
  assert.equal(detail.status, 200);
  assert.equal(detail.body.turns.length, 2, "in + out turns");
  assert.equal(detail.body.turns[0].direction, "out", "newest turn first");
  assert.equal(detail.body.turns[1].direction, "in");
  assert.equal(detail.body.turns[1].transcript, "hello duniya");
  assert.equal(detail.body.turns[1].intent, "unknown");

  await expectError(call("GET", `/v1/voice/sessions/${randomUUID()}`, ownerTokenA), 404, "voice_session_not_found");
  await expectError(call("GET", "/v1/voice/sessions/not-a-uuid", ownerTokenA), 400, "validation_error");
  await expectError(call("POST", `/v1/voice/sessions/${randomUUID()}/transcript`, ownerTokenA, { transcript: "haan" }), 404, "voice_session_not_found");
  await expectError(call("POST", `/v1/voice/sessions/${randomUUID()}/approve`, ownerTokenA, {}), 404, "voice_session_not_found");
  await expectError(call("POST", `/v1/voice/sessions/${randomUUID()}/reject`, ownerTokenA, {}), 404, "voice_session_not_found");
});

test("wave-0068: transcript — status intent returns exact seeded order counts and totals", { skip: !hasDb && skipReason }, async () => {
  await seedPaidOrders(orgA, storeA);
  const { body: session } = await call("POST", "/v1/voice/sessions", ownerTokenA, {});
  const { status, body } = await call("POST", `/v1/voice/sessions/${session.id}/transcript`, ownerTokenA, { transcript: "aaj ka status batao" });
  assert.equal(status, 200, `status transcript: ${JSON.stringify(body)}`);
  assert.equal(body.intent, "status");
  assert.equal(body.session.status, "answered");
  assert.equal(body.session.id, session.id);
  assert.match(body.replyText, /2 paid order/);
  assert.match(body.replyText, /\$64\.98/);
  // A second transcript on the answered session is refused, never a silent re-answer.
  await expectError(call("POST", `/v1/voice/sessions/${session.id}/transcript`, ownerTokenA, { transcript: "aaj ka status" }), 409, "invalid_transition");
});

test("wave-0068: transcript — Devanagari status, suggest with nothing pending, unknown takes no action", { skip: !hasDb && skipReason }, async () => {
  const dev = (await call("POST", "/v1/voice/sessions", ownerTokenA, {})).body;
  const devReply = await call("POST", `/v1/voice/sessions/${dev.id}/transcript`, ownerTokenA, { transcript: "आज कितने ऑर्डर आए" });
  assert.equal(devReply.status, 200, `Devanagari status: ${JSON.stringify(devReply.body)}`);
  assert.equal(devReply.body.intent, "status");
  assert.match(devReply.body.replyText, /paid order/);

  const sug = (await call("POST", "/v1/voice/sessions", ownerTokenA, {})).body;
  const sugReply = await call("POST", `/v1/voice/sessions/${sug.id}/transcript`, ownerTokenA, { transcript: "koi suggestion batao" });
  assert.equal(sugReply.status, 200);
  assert.equal(sugReply.body.intent, "suggest");
  assert.match(sugReply.body.replyText, /koi suggestion nahi/);

  const unk = (await call("POST", "/v1/voice/sessions", ownerTokenA, {})).body;
  const unkReply = await call("POST", `/v1/voice/sessions/${unk.id}/transcript`, ownerTokenA, { transcript: "hello duniya" });
  assert.equal(unkReply.status, 200);
  assert.equal(unkReply.body.intent, "unknown");
  assert.match(unkReply.body.replyText, /Samajh nahi aaya/);
  assert.match(unkReply.body.replyText, /koi action nahi liya/);

  // Empty / over-long transcripts are 400s before any engine call.
  const fresh = (await call("POST", "/v1/voice/sessions", ownerTokenA, {})).body;
  await expectError(call("POST", `/v1/voice/sessions/${fresh.id}/transcript`, ownerTokenA, { transcript: "   " }), 400, "validation_error");
  await expectError(call("POST", `/v1/voice/sessions/${fresh.id}/transcript`, ownerTokenA, { transcript: "x".repeat(5001) }), 400, "validation_error");
  await expectError(call("POST", `/v1/voice/sessions/${fresh.id}/transcript`, ownerTokenA, {}), 400, "validation_error");
});

test("wave-0068: transcript — Roman Hindi approve with no pending suggestion approves nothing", { skip: !hasDb && skipReason }, async () => {
  const session = (await call("POST", "/v1/voice/sessions", ownerTokenA, {})).body;
  const { status, body } = await call("POST", `/v1/voice/sessions/${session.id}/transcript`, ownerTokenA, { transcript: "haan kar do" });
  assert.equal(status, 200);
  assert.equal(body.intent, "approve");
  assert.match(body.replyText, /koi pending suggestion nahi/);
  const approvals = await asOrg(ctx.app, orgA, async (c) => {
    const { rows } = await c.query("SELECT COUNT(*)::int AS n FROM ai_approvals WHERE org_id = $1 AND action = 'voice_approve_plan'", [orgA]);
    return rows[0].n;
  });
  assert.equal(approvals, 0, "no approval row is written when there is nothing to approve");
});

test("wave-0068: approve — a real non-money plan executes and returns executed:true", { skip: !hasDb && skipReason }, async () => {
  const { session, plan, spoken } = await seedAnsweredSessionWithSuggestion(orgA, [
    { kind: "create_alert", payload: { trigger: "voice_test", message: "Voice approved alert" } },
  ]);
  const { status, body } = await call("POST", `/v1/voice/sessions/${session.id}/approve`, ownerTokenA, {});
  assert.equal(status, 200, `approve: ${JSON.stringify(body)}`);
  assert.equal(body.executed, true);
  assert.equal(body.planId, plan.id);
  assert.equal(body.suggestionId, spoken.suggestionId);
  assert.equal(body.status, "done");
  const checks = await asOrg(ctx.app, orgA, async (c) => {
    const { rows: [p] } = await c.query("SELECT status FROM ai_action_plans WHERE id = $1", [plan.id]);
    const { rows: [s] } = await c.query("SELECT status FROM voice_suggestions WHERE id = $1", [spoken.suggestionId]);
    const { rows: [a] } = await c.query("SELECT COUNT(*)::int AS n FROM ai_alerts WHERE org_id = $1 AND message = 'Voice approved alert'", [orgA]);
    const { rows: [sess] } = await c.query("SELECT status FROM voice_sessions WHERE id = $1", [session.id]);
    return { planStatus: p.status, suggestionStatus: s.status, alerts: a.n, sessionStatus: sess.status };
  });
  assert.equal(checks.planStatus, "done", "executePlan ran the plan to done");
  assert.equal(checks.suggestionStatus, "executed");
  assert.equal(checks.alerts, 1, "exactly one alert was created");
  assert.equal(checks.sessionStatus, "executed");
  // Nothing pending any more: approving again is a 409, not a second execution.
  await expectError(call("POST", `/v1/voice/sessions/${session.id}/approve`, ownerTokenA, {}), 409, "voice_no_pending_suggestion");
  const alertsAfter = await asOrg(ctx.app, orgA, async (c) => {
    const { rows: [a] } = await c.query("SELECT COUNT(*)::int AS n FROM ai_alerts WHERE org_id = $1 AND message = 'Voice approved alert'", [orgA]);
    return a.n;
  });
  assert.equal(alertsAfter, 1, "the second approve executed nothing");
});

test("wave-0068: approve by voice — Devanagari haan in a fresh session executes the pending suggestion", { skip: !hasDb && skipReason }, async () => {
  const { session, plan, spoken } = await seedAnsweredSessionWithSuggestion(orgA, [
    { kind: "create_alert", payload: { trigger: "voice_test", message: "Devanagari approval" } },
  ]);
  const approver = (await call("POST", "/v1/voice/sessions", ownerTokenA, {})).body;
  const { status, body } = await call("POST", `/v1/voice/sessions/${approver.id}/transcript`, ownerTokenA, { transcript: "हाँ कर दो" });
  assert.equal(status, 200, `Devanagari approve: ${JSON.stringify(body)}`);
  assert.equal(body.intent, "approve");
  assert.match(body.replyText, /Ho gaya/);
  const checks = await asOrg(ctx.app, orgA, async (c) => {
    const { rows: [p] } = await c.query("SELECT status FROM ai_action_plans WHERE id = $1", [plan.id]);
    const { rows: [s] } = await c.query("SELECT status FROM voice_sessions WHERE id = $1", [session.id]);
    const { rows: [a] } = await c.query("SELECT COUNT(*)::int AS n FROM ai_alerts WHERE org_id = $1 AND message = 'Devanagari approval'", [orgA]);
    return { planStatus: p.status, sessionStatus: s.status, alerts: a.n };
  });
  assert.equal(checks.planStatus, "done");
  assert.equal(checks.sessionStatus, "executed", "the suggestion's own session walked to executed");
  assert.equal(checks.alerts, 1);
  void spoken;
});

test("wave-0068: reject — the suggestion and its session are rejected and nothing runs", { skip: !hasDb && skipReason }, async () => {
  const { session, plan, spoken } = await seedAnsweredSessionWithSuggestion(orgA, [
    { kind: "create_alert", payload: { trigger: "voice_test", message: "Must not run" } },
  ]);
  const { status, body } = await call("POST", `/v1/voice/sessions/${session.id}/reject`, ownerTokenA, {});
  assert.equal(status, 200, `reject: ${JSON.stringify(body)}`);
  assert.equal(body.suggestionId, spoken.suggestionId);
  assert.equal(body.status, "rejected");
  const checks = await asOrg(ctx.app, orgA, async (c) => {
    const { rows: [s] } = await c.query("SELECT status FROM voice_suggestions WHERE id = $1", [spoken.suggestionId]);
    const { rows: [p] } = await c.query("SELECT status FROM ai_action_plans WHERE id = $1", [plan.id]);
    const { rows: [a] } = await c.query("SELECT COUNT(*)::int AS n FROM ai_alerts WHERE org_id = $1 AND message = 'Must not run'", [orgA]);
    const { rows: [sess] } = await c.query("SELECT status FROM voice_sessions WHERE id = $1", [session.id]);
    return { suggestionStatus: s.status, planStatus: p.status, alerts: a.n, sessionStatus: sess.status };
  });
  assert.equal(checks.suggestionStatus, "rejected");
  assert.equal(checks.planStatus, "draft", "a rejected plan stays a draft");
  assert.equal(checks.alerts, 0, "nothing executed");
  assert.equal(checks.sessionStatus, "rejected");
  await expectError(call("POST", `/v1/voice/sessions/${session.id}/reject`, ownerTokenA, {}), 409, "voice_no_pending_suggestion");
});

test("wave-0068: reject by voice — Roman Hindi nahi rejects the pending suggestion", { skip: !hasDb && skipReason }, async () => {
  const { session, plan, spoken } = await seedAnsweredSessionWithSuggestion(orgA, [
    { kind: "create_alert", payload: { trigger: "voice_test", message: "Must not run either" } },
  ]);
  const rejecter = (await call("POST", "/v1/voice/sessions", ownerTokenA, {})).body;
  const { status, body } = await call("POST", `/v1/voice/sessions/${rejecter.id}/transcript`, ownerTokenA, { transcript: "nahi mat karo" });
  assert.equal(status, 200, `voice reject: ${JSON.stringify(body)}`);
  assert.equal(body.intent, "reject");
  assert.match(body.replyText, /reject kar diya/);
  const { rows: [s] } = await asOrg(ctx.app, orgA, async (c) => c.query("SELECT status FROM voice_suggestions WHERE id = $1", [spoken.suggestionId]));
  assert.equal(s.status, "rejected");
  const { rows: [p] } = await asOrg(ctx.app, orgA, async (c) => c.query("SELECT status FROM ai_action_plans WHERE id = $1", [plan.id]));
  assert.equal(p.status, "draft");
  void session;
});

test("wave-0068: money gate — voice approve of a money plan is 409 approval_required and nothing executes", { skip: !hasDb && skipReason }, async () => {
  const { session, plan, spoken } = await seedAnsweredSessionWithSuggestion(orgA, [
    { kind: "launch_ad", payload: { storeId: storeA, name: "Voice ad", dailyBudgetMinor: 1000, currency: "USD" } },
  ]);
  await expectError(
    call("POST", `/v1/voice/sessions/${session.id}/approve`, ownerTokenA, {}),
    409,
    "approval_required",
  );
  const checks = await asOrg(ctx.app, orgA, async (c) => {
    const { rows: [s] } = await c.query("SELECT status FROM voice_suggestions WHERE id = $1", [spoken.suggestionId]);
    const { rows: [p] } = await c.query("SELECT status FROM ai_action_plans WHERE id = $1", [plan.id]);
    const { rows: [ca] } = await c.query("SELECT COUNT(*)::int AS n FROM ad_campaigns WHERE org_id = $1", [orgA]);
    const { rows: [sess] } = await c.query("SELECT status FROM voice_sessions WHERE id = $1", [session.id]);
    const pending = await listPendingApprovals(c, orgA);
    return { suggestionStatus: s.status, planStatus: p.status, campaigns: ca.n, sessionStatus: sess.status, pending };
  });
  assert.equal(checks.suggestionStatus, "spoken", "the suggestion stays spoken");
  assert.equal(checks.planStatus, "failed", "executePlan failed the plan at the money step");
  assert.equal(checks.campaigns, 0, "no campaign was created");
  assert.equal(checks.sessionStatus, "awaiting_approval");
  assert.equal(checks.pending.length, 1, "executePlan raised the per-execution approval");
  assert.equal(checks.pending[0].action, "launch_ad");
  // The proper path: the owner decides THAT pending approval, then
  // the voice yes runs the plan — the money step executes once.
  await asOrg(ctx.app, orgA, async (c) => {
    await decideApproval(c, orgA, checks.pending[0].id, "approved");
  });
  const second = await call("POST", `/v1/voice/sessions/${session.id}/approve`, ownerTokenA, {});
  assert.equal(second.status, 200, `approve after per-execution approval: ${JSON.stringify(second.body)}`);
  assert.equal(second.body.executed, true);
  const after = await asOrg(ctx.app, orgA, async (c) => {
    const { rows: [ca] } = await c.query("SELECT COUNT(*)::int AS n FROM ad_campaigns WHERE org_id = $1 AND status = 'paused'", [orgA]);
    return { pausedCampaigns: ca.n };
  });
  assert.equal(after.pausedCampaigns, 1, "the campaign was created paused — it never spends on its own");
});

test("wave-0068: audio — valid test audio records a turn with NO transcript and NO audio", { skip: !hasDb && skipReason }, async () => {
  const session = (await call("POST", "/v1/voice/sessions", ownerTokenA, {})).body;
  const up = multipartAudio();
  const { status, body } = await callRaw("POST", `/v1/voice/sessions/${session.id}/audio`, ownerTokenA, up.body, up.contentType);
  assert.equal(status, 200, `audio upload: ${JSON.stringify(body)}`);
  assert.equal(body.turn.transcript, null, "test provider transcribes nothing");
  assert.equal(body.turn.transcript_reason, "test_provider_no_transcription");
  assert.equal(body.turn.audio_status, "test_provider_no_audio");
  assert.equal(body.turn.direction, "in");
  assert.equal(body.turn.intent, null);
  assert.match(body.turn.audio_ref, new RegExp(`^voice-upload/${session.id}/[0-9a-f-]{36}\\.webm$`), "audio_ref is voice-upload/<sessionId>/<uuid>.<ext>");
  assert.equal(body.session.status, "transcribed");
  assert.equal(body.session.id, session.id);
  // The turn row holds the reference only — no audio bytes anywhere.
  const turns = await asOrg(ctx.app, orgA, async (c) => {
    const { rows } = await c.query("SELECT transcript, audio_ref AS \"audioRef\", audio_status AS \"audioStatus\" FROM voice_turns WHERE session_id = $1", [session.id]);
    return rows;
  });
  assert.equal(turns.length, 1);
  assert.equal(turns[0].transcript, null);
  assert.equal(turns[0].audioRef, body.turn.audio_ref);
  assert.equal(turns[0].audioStatus, "test_provider_no_audio");
  // A second upload on the transcribed session is refused.
  const again = multipartAudio();
  await expectError(callRaw("POST", `/v1/voice/sessions/${session.id}/audio`, ownerTokenA, again.body, again.contentType), 409, "invalid_transition");
});

test("wave-0068: audio — wrong mime is 415, oversized is 413, no file is 400, unknown session is 404", { skip: !hasDb && skipReason }, async () => {
  const session = (await call("POST", "/v1/voice/sessions", ownerTokenA, {})).body;
  // Wrong mime (flac is not on the allowlist).
  const flac = multipartAudio({ filename: "note.flac", mime: "audio/flac" });
  await expectError(callRaw("POST", `/v1/voice/sessions/${session.id}/audio`, ownerTokenA, flac.body, flac.contentType), 415, "voice_audio_type_unsupported");
  // A non-audio file is refused the same way.
  const text = multipartAudio({ filename: "note.txt", mime: "text/plain", bytes: Buffer.from("hello", "utf8") });
  await expectError(callRaw("POST", `/v1/voice/sessions/${session.id}/audio`, ownerTokenA, text.body, text.contentType), 415, "voice_audio_type_unsupported");
  // Oversized: 10 MB + 1 byte of audio.
  const big = multipartAudio({ bytes: Buffer.alloc(10 * 1024 * 1024 + 1, 0x01) });
  await expectError(callRaw("POST", `/v1/voice/sessions/${session.id}/audio`, ownerTokenA, big.body, big.contentType), 413, "voice_audio_too_large");
  // Multipart with no file part at all.
  const noFile = multipartFieldsOnly({ language: "hi" });
  await expectError(callRaw("POST", `/v1/voice/sessions/${session.id}/audio`, ownerTokenA, noFile.body, noFile.contentType), 400, "voice_audio_missing");
  // Not multipart at all (JSON body on the audio route).
  await expectError(call("POST", `/v1/voice/sessions/${session.id}/audio`, ownerTokenA, { audio: "x" }), 400, "voice_audio_missing");
  // Unknown session (valid audio, so the 404 comes from the session lookup, not validation).
  const ghost = multipartAudio();
  await expectError(callRaw("POST", `/v1/voice/sessions/${randomUUID()}/audio`, ownerTokenA, ghost.body, ghost.contentType), 404, "voice_session_not_found");
  // The refused uploads wrote nothing: the session is still created with no turns.
  const detail = await call("GET", `/v1/voice/sessions/${session.id}`, ownerTokenA);
  assert.equal(detail.body.status, "created");
  assert.deepEqual(detail.body.turns, []);
});

test("wave-0068: audio — no STT provider configured is 409 voice_stt_not_configured", { skip: !hasDb && skipReason }, async () => {
  // Org B has no STT provider: the engine fails closed.
  const session = (await call("POST", "/v1/voice/sessions", ownerTokenB, {})).body;
  const up = multipartAudio();
  await expectError(callRaw("POST", `/v1/voice/sessions/${session.id}/audio`, ownerTokenB, up.body, up.contentType), 409, "voice_stt_not_configured");
});

test("wave-0068: suggestions — pending spoken suggestions list with speakable text, org-scoped", { skip: !hasDb && skipReason }, async () => {
  const { session, plan, spoken } = await seedAnsweredSessionWithSuggestion(orgA, [
    { kind: "create_alert", payload: { trigger: "voice_test", message: "Listed suggestion" } },
  ]);
  const { status, body } = await call("GET", "/v1/voice/suggestions", ownerTokenA);
  assert.equal(status, 200, `suggestions list: ${JSON.stringify(body)}`);
  assert.ok(body.suggestions.length >= 1, "at least the seeded suggestion is pending");
  const mine = body.suggestions.find((s) => s.id === spoken.suggestionId);
  assert.ok(mine, "the seeded suggestion is listed");
  assert.equal(mine.plan_id, plan.id);
  assert.equal(mine.session_id, session.id);
  assert.equal(mine.speakable_text, spoken.speakableText);
  assert.equal(mine.status, "spoken");
  assert.match(mine.speakable_text, /^Plan: /);
  // Other orgs see nothing (RLS): org B's owner lists zero rows.
  const otherOrg = await call("GET", "/v1/voice/suggestions", ownerTokenB);
  assert.equal(otherOrg.status, 200);
  assert.equal(otherOrg.body.suggestions.length, 0, "org B sees none of org A's suggestions");
  // After a reject, the suggestion leaves the list.
  await call("POST", `/v1/voice/sessions/${session.id}/reject`, ownerTokenA, {});
  const after = await call("GET", "/v1/voice/suggestions", ownerTokenA);
  assert.ok(!after.body.suggestions.some((s) => s.id === spoken.suggestionId), "a rejected suggestion is no longer pending");
});
