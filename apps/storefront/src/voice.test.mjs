import test from "node:test";
import { createCsrfToken } from "./csrf.mjs";
import assert from "node:assert/strict";
import http from "node:http";
import { randomUUID, randomBytes } from "node:crypto";
import { createStorefrontServer } from "./server.mjs";
import { setupTestDb, teardownTestDb, asOrg, hasDb, skipReason } from "../../../packages/commerce-core/src/db-setup.mjs";
import { sha256Hex } from "../../api/src/auth.mjs";

// Real-Postgres + real-HTTP tests for Phase 6 workstream H (voice
// AI). Hindi/Hinglish first: a voice description (TTS) of a
// product, an owner's voice note (ASR), and voice search (ASR ->
// /search). The test adapter returns the text that WOULD be spoken
// and no audio, so the flow (draft -> approve -> publish -> render)
// is what is tested — never a dead audio player. Test files run
// serially (--test-concurrency=1) because every file resets the
// same disposable database.

let ctx;
let storefront;
let port;
process.env.CSRF_SECRET = "test-csrf-secret";

const HOST = "voice.example.test";
let orgId;
let orgBId;
let storeId;
let ownerToken;
let ownerBToken;
let voiceAssetId;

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

const asAdminPath = (path, method = "GET", body = null) => request({ method, path, body, extraCookie: `owner_token=${ownerToken}` });
const asAdminBPath = (path) => request({ path, extraCookie: `owner_token=${ownerBToken}` });
const pdp = (path) => request({ path });

test.before(async () => {
  if (!hasDb) return;
  ctx = await setupTestDb();
  orgId = randomUUID();
  orgBId = randomUUID();
  await asOrg(ctx.app, orgId, async (c) => {
    await c.query("INSERT INTO organizations (id, slug, name) VALUES ($1, $2, $3)", [orgId, "voice-org", "Voice Org"]);
    const { rows: [brand] } = await c.query("INSERT INTO brands (org_id, slug, name) VALUES ($1, $2, $3) RETURNING id", [orgId, "voice-brand", "Voice Brand"]);
    const { rows: [store] } = await c.query(
      "INSERT INTO stores (org_id, brand_id, slug, name, default_currency) VALUES ($1, $2, $3, $4, 'INR') RETURNING id",
      [orgId, brand.id, "voice-store", "Voice Store"],
    );
    storeId = store.id;
    await c.query("INSERT INTO domains (store_id, hostname, is_primary, verified_at) VALUES ($1, $2, true, now())", [store.id, HOST]);
    const { rows: [product] } = await c.query(
      "INSERT INTO products (store_id, slug, name, description, status) VALUES ($1, $2, $3, $4, 'active') RETURNING id",
      [store.id, "alpha", "Alpha", "A sturdy alpha widget"],
    );
    await c.query("INSERT INTO product_variants (product_id, sku, price_minor, currency, status) VALUES ($1, $2, 1999, 'INR', 'active')", [product.id, "ALPHA-1"]);
    const { rows: [member] } = await c.query("INSERT INTO organization_members (org_id, user_id, role) VALUES ($1, $2, 'owner') RETURNING id", [orgId, randomUUID()]);
    ownerToken = randomBytes(32).toString("hex");
    await c.query("INSERT INTO owner_sessions (org_id, member_id, session_token_hash, expires_at) VALUES ($1, $2, $3, now() + interval '1 day')", [orgId, member.id, sha256Hex(ownerToken)]);
  });
  await asOrg(ctx.app, orgBId, async (c) => {
    await c.query("INSERT INTO organizations (id, slug, name) VALUES ($1, $2, $3)", [orgBId, "voice-other", "Voice Other"]);
    const { rows: [member] } = await c.query("INSERT INTO organization_members (org_id, user_id, role) VALUES ($1, $2, 'owner') RETURNING id", [orgBId, randomUUID()]);
    ownerBToken = randomBytes(32).toString("hex");
    await c.query("INSERT INTO owner_sessions (org_id, member_id, session_token_hash, expires_at) VALUES ($1, $2, $3, now() + interval '1 day')", [orgBId, member.id, sha256Hex(ownerBToken)]);
  });
  storefront = createStorefrontServer(ctx.app);
  port = await storefront.listen(0);
});

test.after(async () => {
  if (storefront) await storefront.close();
  if (ctx) await teardownTestDb(ctx);
});

test("voice: drafting a Hindi voice description stores the spoken text as a draft", { skip: !hasDb && skipReason }, async () => {
  const created = await asAdminPath("/admin/voice", "POST", { store_id: storeId, subject_type: "product", subject_slug: "alpha", kind: "tts", language: "hi" });
  assert.equal(created.status, 303);
  assert.match(created.location, /^\/admin\/voice\/[0-9a-f-]{36}$/);
  voiceAssetId = created.location.split("/").pop();
  const detail = await asAdminPath(`/admin/voice/${voiceAssetId}`);
  assert.equal(detail.status, 200);
  assert.match(detail.body, /Status: draft/);
  assert.match(detail.body, /Voice description/);
  // The spoken text is the product's own text (no audio yet — test adapter returns text only).
  assert.match(detail.body, /Alpha\. A sturdy alpha widget/);
  assert.match(detail.body, /no audio yet/);
  let jobStatus;
  await asOrg(ctx.app, orgId, async (c) => {
    const { rows: [row] } = await c.query("SELECT j.status FROM voice_assets v JOIN ai_jobs j ON j.id = v.ai_job_id WHERE v.id = $1", [voiceAssetId]);
    jobStatus = row?.status;
  });
  assert.equal(jobStatus, "succeeded");
});

test("voice: a draft never renders; approve -> publish renders it on the PDP", { skip: !hasDb && skipReason }, async () => {
  const before = await pdp("/products/alpha");
  assert.equal(before.status, 200);
  assert.doesNotMatch(before.body, /Voice description/);
  const approved = await asAdminPath(`/admin/voice/${voiceAssetId}/approve`, "POST");
  assert.equal(approved.status, 303);
  const published = await asAdminPath(`/admin/voice/${voiceAssetId}/publish`, "POST");
  assert.equal(published.status, 303);
  const after = await pdp("/products/alpha");
  assert.equal(after.status, 200);
  assert.match(after.body, /Voice description \(Hindi\)/);
  assert.match(after.body, /Alpha\. A sturdy alpha widget/);
  // No audio exists, so no dead player is rendered.
  assert.doesNotMatch(after.body, /<audio/);
});

test("voice: a voice note is transcribed and published", { skip: !hasDb && skipReason }, async () => {
  const created = await asAdminPath("/admin/voice", "POST", { store_id: storeId, subject_type: "product", subject_slug: "alpha", kind: "voice_note", language: "hi", audio_ref: "note-001" });
  assert.equal(created.status, 303);
  const noteId = created.location.split("/").pop();
  const detail = await asAdminPath(`/admin/voice/${noteId}`);
  assert.match(detail.body, /\[TEST\] Transcription of note-001/);
  const approved = await asAdminPath(`/admin/voice/${noteId}/approve`, "POST");
  assert.equal(approved.status, 303);
  const published = await asAdminPath(`/admin/voice/${noteId}/publish`, "POST");
  assert.equal(published.status, 303);
  const after = await pdp("/products/alpha");
  assert.match(after.body, /Owner's note \(Hindi\)/);
  assert.match(after.body, /\[TEST\] Transcription of note-001/);
});

test("voice: voice search transcribes and redirects to search", { skip: !hasDb && skipReason }, async () => {
  const searched = await request({ method: "POST", path: "/voice-search", body: { audio_ref: "query-001" } });
  assert.equal(searched.status, 303);
  assert.match(searched.location, /^\/search\?q=/);
  assert.match(searched.location, /Transcription%20of%20query-001/);
});

test("voice: publishing from draft is a 404; another org's admin gets a 404", { skip: !hasDb && skipReason }, async () => {
  const created = await asAdminPath("/admin/voice", "POST", { store_id: storeId, subject_type: "product", subject_slug: "alpha", kind: "tts", language: "hi", text: "Custom spoken text" });
  assert.equal(created.status, 303);
  const secondId = created.location.split("/").pop();
  const jumped = await asAdminPath(`/admin/voice/${secondId}/publish`, "POST");
  assert.equal(jumped.status, 404);
  const other = await asAdminBPath(`/admin/voice/${voiceAssetId}`);
  assert.equal(other.status, 404);
});
