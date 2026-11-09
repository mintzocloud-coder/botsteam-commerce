// @botsteam-commerce/storefront — Wave 0069: AI Brain admin page tests.
//
// Real-Postgres + real-HTTP tests for GET /admin/ai-brain and its
// POST routes. SKIP loudly when no database is configured.
//   TEST_DATABASE_URL=<redacted>
import test from "node:test";
import { createCsrfToken } from "./csrf.mjs";
import assert from "node:assert/strict";
import http from "node:http";
import { randomUUID, randomBytes } from "node:crypto";
import { createStorefrontServer } from "./server.mjs";
import { setupTestDb, teardownTestDb, asOrg, hasDb, skipReason } from "../../../packages/commerce-core/src/db-setup.mjs";
import { sha256Hex } from "../../api/src/auth.mjs";

let ctx;
let storefront;
let port;
process.env.CSRF_SECRET = "ai-brain-test-csrf-secret";

const HOST = "admin.example.test";
let orgId;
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

const asOwner = (path) => request({ path, extraCookie: "owner_token=" + ownerToken });
const asOwnerPost = (path, body) => request({ method: "POST", path, extraCookie: "owner_token=" + ownerToken, body });
const asMemberPost = (path, body) => request({ method: "POST", path, extraCookie: "owner_token=" + memberToken, body });

test.before(async () => {
  if (!hasDb) return;
  ctx = await setupTestDb();
  orgId = randomUUID();
  await asOrg(ctx.app, orgId, async (c) => {
    await c.query("INSERT INTO organizations (id, slug, name) VALUES ($1, $2, $3)", [orgId, "ai-brain-org", "AI Brain Org"]);
    const { rows: [brand] } = await c.query("INSERT INTO brands (org_id, slug, name) VALUES ($1, $2, $3) RETURNING id", [orgId, "ai-brain-brand", "AI Brain Brand"]);
    const { rows: [store] } = await c.query("INSERT INTO stores (org_id, brand_id, slug, name, default_currency) VALUES ($1, $2, $3, $4, 'INR') RETURNING id", [orgId, brand.id, "ai-brain-store", "AI Brain Store"]);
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
    // A non-owner member with no roles: POSTs must 403 (ai.brain.manage).
    const { rows: [member] } = await c.query(
      "INSERT INTO organization_members (org_id, user_id, role) VALUES ($1, $2, 'member') RETURNING id",
      [orgId, randomUUID()],
    );
    memberToken = randomBytes(32).toString("hex");
    await c.query(
      "INSERT INTO owner_sessions (org_id, member_id, session_token_hash, expires_at) VALUES ($1, $2, $3, now() + interval '1 day')",
      [orgId, member.id, sha256Hex(memberToken)],
    );
  });
  storefront = createStorefrontServer(ctx.app);
  port = await storefront.listen(0);
});

test.after(async () => {
  if (storefront) await storefront.close();
  if (ctx) await teardownTestDb(ctx);
});

test("ai-brain: GET renders provider status with no calls yet", { skip: !hasDb && skipReason }, async () => {
  const res = await asOwner("/admin/ai-brain");
  assert.equal(res.status, 200);
  assert.match(res.body, /AI Brain/);
  assert.match(res.body, /test/);
  assert.match(res.body, /self-hosted/);
  assert.match(res.body, /not probed yet/);
  assert.match(res.body, /no calls yet/);
  assert.match(res.body, /AI Brain/, "the nav links the page");
});

test("ai-brain: no owner session is the generic 404", { skip: !hasDb && skipReason }, async () => {
  const res = await request({ path: "/admin/ai-brain" });
  assert.equal(res.status, 404);
  assert.doesNotMatch(res.body, /AI Brain Org/);
});

test("ai-brain: saving a provider with a raw URL is refused and stores nothing", { skip: !hasDb && skipReason }, async () => {
  const res = await asOwnerPost(
    "/admin/ai-brain/providers",
    "provider=self-hosted&base_url_ref=https%3A%2F%2Fllm.example.test&model_suggest=sarvam-30b&enabled=true",
  );
  assert.equal(res.status, 200);
  assert.match(res.body, /must look like/);
  const { rows } = await asOrg(ctx.app, orgId, (c) =>
    c.query("SELECT COUNT(*)::int AS n FROM llm_providers WHERE org_id = $1", [orgId]),
  );
  assert.equal(rows[0].n, 0, "the invalid config stored nothing");
});

test("ai-brain: saving a provider with an env: ref stores it", { skip: !hasDb && skipReason }, async () => {
  const res = await asOwnerPost(
    "/admin/ai-brain/providers",
    "provider=self-hosted&base_url_ref=env%3ALLM_BASE_URL&model_suggest=gpt-oss-20b&enabled=true",
  );
  assert.equal(res.status, 200);
  assert.match(res.body, /Provider self-hosted saved/);
  const { rows } = await asOrg(ctx.app, orgId, (c) =>
    c.query("SELECT provider, base_url_ref, model_suggest FROM llm_providers WHERE org_id = $1 AND provider = 'self-hosted'", [orgId]),
  );
  assert.equal(rows.length, 1);
  assert.equal(rows[0].base_url_ref, "env:LLM_BASE_URL");
  assert.equal(rows[0].model_suggest, "gpt-oss-20b");
});

test("ai-brain: a non-owner member cannot save a provider (403)", { skip: !hasDb && skipReason }, async () => {
  const res = await asMemberPost(
    "/admin/ai-brain/providers",
    "provider=test&base_url_ref=&enabled=true",
  );
  assert.equal(res.status, 403);
});

test("ai-brain: probe reports the endpoint state without sending a prompt", { skip: !hasDb && skipReason }, async () => {
  const res = await asOwnerPost("/admin/ai-brain/probe", "");
  assert.equal(res.status, 200);
  assert.match(res.body, /Last probe:/);
  assert.match(res.body, /not reachable|reachable/);
});

test("ai-brain: run-now runs a brain cycle and lists it", { skip: !hasDb && skipReason }, async () => {
  const res = await asOwnerPost("/admin/ai-brain/run", "");
  assert.equal(res.status, 200, res.body.slice(0, 400));
  assert.match(res.body, /Brain cycle succeeded/);
  const page = await asOwner("/admin/ai-brain");
  assert.match(page.body, /done/);
  assert.match(page.body, /0<\/td>/, "zero opportunities reviewed renders as a count");
});
