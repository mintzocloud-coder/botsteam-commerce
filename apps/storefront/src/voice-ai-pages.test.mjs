// @botsteam-commerce/storefront — Wave 0068 Voice AI admin pages.
// Real-HTTP tests for GET /admin/voice (Voice AI section), the
// session detail page, and the provider / transcript / approve /
// reject POSTs. Test files run serially (--test-concurrency=1)
// because every file resets the same disposable database.
//
//   TEST_DATABASE_URL=postgresql://commerce_test:commerce_test@localhost:5432/commerce_test_voice_c node --test apps/storefront/src/voice-ai-pages.test.mjs
import test from "node:test";
import { createCsrfToken } from "./csrf.mjs";
import assert from "node:assert/strict";
import http from "node:http";
import { randomUUID, randomBytes } from "node:crypto";
import { createStorefrontServer } from "./server.mjs";
import { setupTestDb, teardownTestDb, asOrg, hasDb, skipReason } from "../../../packages/commerce-core/src/db-setup.mjs";
import { sha256Hex } from "../../api/src/auth.mjs";
import {
  createVoiceSession, submitVoiceTranscript, speakVoiceSuggestion,
} from "../../../packages/commerce-core/src/voice.mjs";
import { createActionPlan, setPolicy } from "../../../packages/commerce-core/src/ai-manager.mjs";

process.env.CSRF_SECRET = "test-csrf-secret-voice-ai";

let ctx;
let storefront;
let port;
const HOST = "voice-ai-pages.example.test";
let orgId;
let storeId;
let ownerToken;
let memberToken;

const jar = {};
function request({ method = "GET", path, extraCookie, body, csrf = true }) {
  const cookies = { ...jar };
  if (extraCookie) {
    const [k, v] = extraCookie.split("=", 2);
    cookies[k] = v;
  }
  const headers = { host: HOST };
  const cookieHeader = Object.entries(cookies).map(([k, v]) => `${k}=${v}`).join("; ");
  if (cookieHeader) headers.cookie = cookieHeader;
  let payload;
  if (method === "POST" && csrf && cookies.owner_token) {
    // P8-02: admin POSTs carry the session-bound CSRF token.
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

const asOwner = (path, method = "GET", body = null, opts = {}) => request({ method, path, body, extraCookie: `owner_token=${ownerToken}`, ...opts });
const asMember = (path, method = "GET", body = null, opts = {}) => request({ method, path, body, extraCookie: `owner_token=${memberToken}`, ...opts });

test.before(async () => {
  if (!hasDb) return;
  ctx = await setupTestDb();
  storefront = createStorefrontServer(ctx.app);
  port = await storefront.listen(0);
  orgId = randomUUID();
  await asOrg(ctx.app, orgId, async (c) => {
    await c.query("INSERT INTO organizations (id, slug, name) VALUES ($1, $2, $3)", [orgId, "voice-ai-org", "Voice AI Org"]);
    const { rows: [brand] } = await c.query("INSERT INTO brands (org_id, slug, name) VALUES ($1, $2, $3) RETURNING id", [orgId, "voice-ai-brand", "Voice AI Brand"]);
    const { rows: [store] } = await c.query(
      "INSERT INTO stores (org_id, brand_id, slug, name, default_currency, default_country) VALUES ($1, $2, $3, $4, 'USD', 'US') RETURNING id",
      [orgId, brand.id, "voice-ai-store", "Voice AI Store"],
    );
    storeId = store.id;
    await c.query("INSERT INTO domains (store_id, hostname, is_primary, verified_at) VALUES ($1, $2, true, now())", [store.id, HOST]);
    const { rows: [owner] } = await c.query("INSERT INTO organization_members (org_id, user_id, role) VALUES ($1, $2, 'owner') RETURNING id", [orgId, randomUUID()]);
    ownerToken = randomBytes(32).toString("hex");
    await c.query("INSERT INTO owner_sessions (org_id, member_id, session_token_hash, expires_at) VALUES ($1, $2, $3, now() + interval '1 day')", [orgId, owner.id, sha256Hex(ownerToken)]);
    // A member with no roles at all: every voice.manage POST must refuse them.
    const { rows: [member] } = await c.query("INSERT INTO organization_members (org_id, user_id, role) VALUES ($1, $2, 'member') RETURNING id", [orgId, randomUUID()]);
    memberToken = randomUUID();
    await c.query("INSERT INTO owner_sessions (org_id, member_id, session_token_hash, expires_at) VALUES ($1, $2, $3, now() + interval '1 day')", [orgId, member.id, sha256Hex(memberToken)]);
  });
});
test.after(async () => {
  if (storefront) await storefront.close();
  if (ctx) await teardownTestDb(ctx);
});

// Session -> answered via a suggest transcript, then the plan is
// spoken: session awaiting_approval, suggestion 'spoken'.
// (Mirrors the engine test's seedAnsweredSessionWithSuggestion.)
async function seedSpokenSuggestion(planSteps) {
  let session;
  let plan;
  let spoken;
  await asOrg(ctx.app, orgId, async (c) => {
    await setPolicy(c, orgId, { authorityMode: "supervised_autonomy" });
  });
  await asOrg(ctx.app, orgId, async (c) => {
    plan = await createActionPlan(c, orgId, { steps: planSteps });
  });
  await asOrg(ctx.app, orgId, async (c) => {
    session = await createVoiceSession(c, orgId, { language: "hi" });
    await submitVoiceTranscript(c, orgId, { sessionId: session.id, transcript: "koi suggestion batao" });
  });
  await asOrg(ctx.app, orgId, async (c) => {
    spoken = await speakVoiceSuggestion(c, orgId, { sessionId: session.id, planId: plan.id });
  });
  return { session, plan, spoken };
}

async function suggestionRow(suggestionId) {
  return asOrg(ctx.app, orgId, async (c) => {
    const { rows: [row] } = await c.query("SELECT status FROM voice_suggestions WHERE id = $1", [suggestionId]);
    return row;
  });
}

test("voice ai pages: GET /admin/voice renders the Voice AI section with provider status and the session list", { skip: !hasDb && skipReason }, async () => {
  const session = await asOrg(ctx.app, orgId, (c) => createVoiceSession(c, orgId, { language: "hi" }));
  const page = await asOwner("/admin/voice");
  assert.equal(page.status, 200, "/admin/voice renders for the owner");
  assert.match(page.body, /Voice AI/);
  assert.match(page.body, /test only, no real audio/);
  assert.match(page.body, /Speech-to-text \(STT\): <strong>not connected<\/strong>/);
  assert.match(page.body, /Text-to-speech \(TTS\): <strong>not connected<\/strong>/);
  assert.match(page.body, new RegExp(`/admin/voice/sessions/${session.id}`), "the session list links to the session detail");
  assert.match(page.body, /created/, "the session list shows the session status");
});

test("voice ai pages: POST connect provider wires the test STT provider and the page shows it", { skip: !hasDb && skipReason }, async () => {
  const connected = await asOwner("/admin/voice/providers", "POST", { kind: "stt", provider: "test" });
  assert.equal(connected.status, 303, "connect redirects");
  assert.equal(connected.location, "/admin/voice");
  const page = await asOwner("/admin/voice");
  assert.match(page.body, /Speech-to-text \(STT\): <strong>test — active<\/strong>/);
  const row = await asOrg(ctx.app, orgId, async (c) => {
    const { rows: [r] } = await c.query("SELECT provider, status FROM voice_configs WHERE org_id = $1 AND kind = 'stt'", [orgId]);
    return r;
  });
  assert.equal(row.provider, "test");
  assert.equal(row.status, "active");
  // An unknown provider kind is refused on the page, not a 500.
  const bad = await asOwner("/admin/voice/providers", "POST", { kind: "asr", provider: "test" });
  assert.equal(bad.status, 200, "a refused connect re-renders the page with the error");
  assert.match(bad.body, /unknown voice provider kind/);
});

test("voice ai pages: POST transcript shows the reply on the session detail page", { skip: !hasDb && skipReason }, async () => {
  const session = await asOrg(ctx.app, orgId, (c) => createVoiceSession(c, orgId, { language: "hi" }));
  const sent = await asOwner(`/admin/voice/sessions/${session.id}/transcript`, "POST", { transcript: "aaj ka status batao" });
  assert.equal(sent.status, 303, "transcript submit redirects to the session detail");
  assert.equal(sent.location, `/admin/voice/sessions/${session.id}`);
  const detail = await asOwner(`/admin/voice/sessions/${session.id}`);
  assert.equal(detail.status, 200);
  assert.match(detail.body, /aaj ka status batao/, "the submitted transcript is shown as a turn");
  assert.match(detail.body, /Aaj abhi tak koi paid order nahi aaya\./, "the status reply is shown");
  assert.match(detail.body, /intent: status/);
  assert.match(detail.body, /audio: text_input_no_audio/);
});

test("voice ai pages: POST approve executes a non-money plan and the suggestion is executed", { skip: !hasDb && skipReason }, async () => {
  const { session, plan, spoken } = await seedSpokenSuggestion([
    { kind: "create_alert", payload: { trigger: "voice_admin_test", message: "Voice admin approved alert" } },
  ]);
  const detailBefore = await asOwner(`/admin/voice/sessions/${session.id}`);
  assert.match(detailBefore.body, /Plan:/, "the detail page shows the suggestion speakable text");
  assert.match(detailBefore.body, /status: spoken/);
  const approved = await asOwner(`/admin/voice/suggestions/${spoken.suggestionId}/approve`, "POST", {});
  assert.equal(approved.status, 303, "approve redirects to the session detail");
  assert.equal(approved.location, `/admin/voice/sessions/${session.id}`);
  const checks = await asOrg(ctx.app, orgId, async (c) => {
    const { rows: [s] } = await c.query("SELECT status FROM voice_suggestions WHERE id = $1", [spoken.suggestionId]);
    const { rows: [p] } = await c.query("SELECT status FROM ai_action_plans WHERE id = $1", [plan.id]);
    const { rows: [a] } = await c.query("SELECT COUNT(*)::int AS n FROM ai_alerts WHERE org_id = $1 AND message = 'Voice admin approved alert'", [orgId]);
    return { suggestionStatus: s.status, planStatus: p.status, alerts: a.n };
  });
  assert.equal(checks.suggestionStatus, "executed");
  assert.equal(checks.planStatus, "done", "the plan really ran");
  assert.equal(checks.alerts, 1, "exactly one alert was created by the approved plan");
  const detailAfter = await asOwner(`/admin/voice/sessions/${session.id}`);
  assert.match(detailAfter.body, /status: executed/);
});

test("voice ai pages: POST approve on a money plan shows the named refusal and executes nothing", { skip: !hasDb && skipReason }, async () => {
  const { session, plan, spoken } = await seedSpokenSuggestion([
    { kind: "launch_ad", payload: { storeId, name: "Voice admin ad", dailyBudgetMinor: 1000, currency: "USD" } },
  ]);
  const refused = await asOwner(`/admin/voice/suggestions/${spoken.suggestionId}/approve`, "POST", {});
  assert.equal(refused.status, 200, "a money refusal re-renders the session page with the named error, not a redirect");
  assert.match(refused.body, /approval_required/, "the refusal names the error");
  assert.match(refused.body, /nothing executed/);
  const checks = await asOrg(ctx.app, orgId, async (c) => {
    const { rows: [s] } = await c.query("SELECT status FROM voice_suggestions WHERE id = $1", [spoken.suggestionId]);
    const { rows: [ca] } = await c.query("SELECT COUNT(*)::int AS n FROM ad_campaigns WHERE org_id = $1", [orgId]);
    return { suggestionStatus: s.status, campaigns: ca.n };
  });
  assert.equal(checks.suggestionStatus, "spoken", "the suggestion stays spoken");
  assert.equal(checks.campaigns, 0, "no campaign was created");
  void session;
  void plan;
});

test("voice ai pages: POST reject rejects the suggestion and runs nothing", { skip: !hasDb && skipReason }, async () => {
  const { session, plan, spoken } = await seedSpokenSuggestion([
    { kind: "create_alert", payload: { trigger: "voice_admin_test", message: "Must not run on reject" } },
  ]);
  const rejected = await asOwner(`/admin/voice/suggestions/${spoken.suggestionId}/reject`, "POST", {});
  assert.equal(rejected.status, 303, "reject redirects to the session detail");
  assert.equal(rejected.location, `/admin/voice/sessions/${session.id}`);
  const checks = await asOrg(ctx.app, orgId, async (c) => {
    const { rows: [s] } = await c.query("SELECT status FROM voice_suggestions WHERE id = $1", [spoken.suggestionId]);
    const { rows: [p] } = await c.query("SELECT status FROM ai_action_plans WHERE id = $1", [plan.id]);
    const { rows: [a] } = await c.query("SELECT COUNT(*)::int AS n FROM ai_alerts WHERE org_id = $1 AND message = 'Must not run on reject'", [orgId]);
    return { suggestionStatus: s.status, planStatus: p.status, alerts: a.n };
  });
  assert.equal(checks.suggestionStatus, "rejected");
  assert.equal(checks.planStatus, "draft", "a rejected plan stays a draft");
  assert.equal(checks.alerts, 0, "nothing executed");
  // Rejecting again is refused on the page, not a 500.
  const again = await asOwner(`/admin/voice/suggestions/${spoken.suggestionId}/reject`, "POST", {});
  assert.equal(again.status, 200);
  assert.match(again.body, /voice_no_pending_suggestion/);
  assert.equal((await suggestionRow(spoken.suggestionId)).status, "rejected");
});

test("voice ai pages: POST without CSRF is 403 and a permissionless member is refused", { skip: !hasDb && skipReason }, async () => {
  const noCsrf = await asOwner("/admin/voice/providers", "POST", { kind: "stt", provider: "test" }, { csrf: false });
  assert.equal(noCsrf.status, 403, "a POST without a CSRF token is refused");
  const deniedConnect = await asMember("/admin/voice/providers", "POST", { kind: "stt", provider: "test" });
  assert.equal(deniedConnect.status, 403, "a member without voice.manage cannot connect a provider");
  const { spoken } = await seedSpokenSuggestion([
    { kind: "create_alert", payload: { trigger: "voice_admin_test", message: "Member must not approve" } },
  ]);
  const deniedApprove = await asMember(`/admin/voice/suggestions/${spoken.suggestionId}/approve`, "POST", {});
  assert.equal(deniedApprove.status, 403, "a member without voice.manage cannot approve");
  assert.equal((await suggestionRow(spoken.suggestionId)).status, "spoken", "the refused approve executed nothing");
  const deniedReject = await asMember(`/admin/voice/suggestions/${spoken.suggestionId}/reject`, "POST", {});
  assert.equal(deniedReject.status, 403, "a member without voice.manage cannot reject");
});

test("voice ai pages: unknown session and suggestion ids get the admin 404, and no session gets the generic 404", { skip: !hasDb && skipReason }, async () => {
  const missingSession = await asOwner(`/admin/voice/sessions/${randomUUID()}`);
  assert.equal(missingSession.status, 404, "an unknown session id 404s");
  assert.match(missingSession.body, /does not exist/);
  const missingSuggestion = await asOwner(`/admin/voice/suggestions/${randomUUID()}/approve`, "POST", {});
  assert.equal(missingSuggestion.status, 404, "an unknown suggestion id 404s");
  const missingTranscript = await asOwner(`/admin/voice/sessions/${randomUUID()}/transcript`, "POST", { transcript: "status batao" });
  assert.equal(missingTranscript.status, 404, "a transcript for an unknown session 404s");
  const noSession = await request({ method: "GET", path: "/admin/voice" });
  assert.equal(noSession.status, 404, "no session gets the generic 404");
  const noSessionDetail = await request({ method: "GET", path: `/admin/voice/sessions/${randomUUID()}` });
  assert.equal(noSessionDetail.status, 404, "no session gets the generic 404 on the detail page too");
});
