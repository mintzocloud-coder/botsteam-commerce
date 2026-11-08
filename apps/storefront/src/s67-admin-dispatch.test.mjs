// Real-HTTP dispatch tests for the Wave 0067 admin pages (Builder A/B/C/D):
// every new GET page renders 200 through handleAdmin, and one POST route
// per builder reaches its handler (303) — proving the dispatch wiring
// the coordinator added in admin.mjs, not just the page functions.
//
//   TEST_DATABASE_URL=postgres://commerce_test:commerce_test@localhost:5432/commerce_test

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
process.env.CSRF_SECRET = "s67-dispatch-test-secret";
// The preorder routes build the test PSP provider via
// getTestProvider(), which needs the webhook secret configured.
process.env.PSP_TEST_WEBHOOK_SECRET = "s67-dispatch-test-secret";

const HOST = "s67-dispatch.example.test";
let orgId;
let ownerToken;

const jar = {};
function request({ method = "GET", path, body }) {
  const headers = { host: HOST };
  const cookieHeader = Object.entries(jar).map(([k, v]) => `${k}=${v}`).join("; ");
  if (cookieHeader) headers.cookie = cookieHeader;
  let payload;
  if (method === "POST" && jar.owner_token) {
    const params = new URLSearchParams(body ?? "");
    params.set("csrf_token", createCsrfToken(jar.owner_token, process.env.CSRF_SECRET));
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
        resolve({ status: res.statusCode, body: data, location: res.headers.location });
      });
    });
    req.on("error", reject);
    if (payload) req.write(payload);
    req.end();
  });
}

test.before(async () => {
  if (!hasDb) return;
  ctx = await setupTestDb();
  orgId = randomUUID();
  await asOrg(ctx.app, orgId, async (c) => {
    await c.query("INSERT INTO organizations (id, slug, name) VALUES ($1, $2, $3)", [orgId, "s67-dispatch-org", "S67 Dispatch Org"]);
    const { rows: [brand] } = await c.query("INSERT INTO brands (org_id, slug, name) VALUES ($1, $2, $3) RETURNING id", [orgId, "s67-brand", "S67 Brand"]);
    const { rows: [store] } = await c.query(
      "INSERT INTO stores (org_id, brand_id, slug, name, default_currency) VALUES ($1, $2, $3, $4, 'USD') RETURNING id",
      [orgId, brand.id, "s67-store", "S67 Store"],
    );
    await c.query("INSERT INTO domains (store_id, hostname, is_primary, verified_at) VALUES ($1, $2, true, now())", [store.id, HOST]);
    const { rows: [member] } = await c.query("INSERT INTO organization_members (org_id, user_id, role) VALUES ($1, $2, 'owner') RETURNING id", [orgId, randomUUID()]);
    ownerToken = randomBytes(32).toString("hex");
    await c.query("INSERT INTO owner_sessions (org_id, member_id, session_token_hash, expires_at) VALUES ($1, $2, $3, now() + interval '1 day')", [orgId, member.id, sha256Hex(ownerToken)]);
  });
  jar.owner_token = ownerToken;
  storefront = createStorefrontServer(ctx.app);
  port = await storefront.listen(0);
});

test.after(async () => {
  if (storefront) await storefront.close();
  if (ctx) await teardownTestDb(ctx);
});

const GET_PAGES = [
  // Builder A: B2B2C + preorder + digital.
  "/admin/b2b2c/channels",
  "/admin/b2b2c/orders",
  "/admin/preorders",
  "/admin/digital/deliveries",
  // Builder B: boxes + live + distributors + PIM verticals.
  "/admin/boxes",
  "/admin/live/events",
  "/admin/partners/distributors",
  "/admin/pim/verticals",
  // Builder C: B2B depth + EDI + marketplace connectors.
  "/admin/b2b/branches",
  "/admin/b2b/proforma",
  "/admin/b2b/contracts",
  "/admin/b2b/collections",
  "/admin/b2b/edi",
  "/admin/marketplace/connectors",
  // Builder D: §63 closure status + substitute proposals.
  "/admin/acceptance",
  "/admin/substitutes",
];

for (const path of GET_PAGES) {
  test(`s67 dispatch: GET ${path} renders 200`, { skip: !hasDb && skipReason }, async () => {
    const res = await request({ path });
    assert.equal(res.status, 200, `${path} should render, got ${res.status}`);
    assert.doesNotMatch(res.body, /Not found/);
  });
}

test("s67 dispatch: POST /admin/preorders/expire (Builder A) reaches its route", { skip: !hasDb && skipReason }, async () => {
  const res = await request({ method: "POST", path: "/admin/preorders/expire", body: "store_id=" });
  assert.equal(res.status, 303, `expire should redirect, got ${res.status}: ${res.body.slice(0, 200)}`);
  assert.equal(res.location, "/admin/preorders?store=");
});

test("s67 dispatch: POST /admin/pim/verticals/seed (Builder B) reaches its route", { skip: !hasDb && skipReason }, async () => {
  const res = await request({ method: "POST", path: "/admin/pim/verticals/seed" });
  assert.equal(res.status, 303, `seed should redirect, got ${res.status}: ${res.body.slice(0, 200)}`);
  assert.equal(res.location, "/admin/pim/verticals");
});

test("s67 dispatch: POST /admin/marketplace/connectors/verify (Builder C) reaches its route", { skip: !hasDb && skipReason }, async () => {
  const res = await request({ method: "POST", path: "/admin/marketplace/connectors/verify" });
  assert.equal(res.status, 303, `verify should redirect, got ${res.status}: ${res.body.slice(0, 200)}`);
  assert.equal(res.location, "/admin/marketplace/connectors");
});

test("s67 dispatch: POST /admin/acceptance/1/mark (Builder D) reaches its route", { skip: !hasDb && skipReason }, async () => {
  const res = await request({ method: "POST", path: "/admin/acceptance/1/mark", body: "status=pass&note=s67 dispatch test — acceptance-63.test.mjs #1" });
  assert.equal(res.status, 303, `mark should redirect, got ${res.status}: ${res.body.slice(0, 200)}`);
  assert.equal(res.location, "/admin/acceptance");
  const page = await request({ path: "/admin/acceptance" });
  assert.equal(page.status, 200);
  assert.match(page.body, /s67 dispatch test/);
});
