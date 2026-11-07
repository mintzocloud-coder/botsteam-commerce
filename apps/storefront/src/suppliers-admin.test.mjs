import test from "node:test";
import { createCsrfToken } from "./csrf.mjs";
import assert from "node:assert/strict";
import http from "node:http";
import { randomUUID, randomBytes } from "node:crypto";
import { createStorefrontServer } from "./server.mjs";
import { setupTestDb, teardownTestDb, asOrg, hasDb, skipReason } from "../../../packages/commerce-core/src/db-setup.mjs";
import { sha256Hex } from "../../api/src/auth.mjs";

// Real-HTTP tests for the supplier adapter framework's admin surface
// (/admin/suppliers). The capability matrix is covered in
// supplier-capabilities.test.mjs and the thirteen-method contract in
// packages/supplier/src/adapter.test.mjs; this file proves the admin
// page registers a supplier, runs the conformance suite to verify
// the test adapter, and walks a capability by hand. Test files run
// serially (--test-concurrency=1) because every file resets the same
// disposable database.

let ctx;
let storefront;
let port;
process.env.CSRF_SECRET = "test-csrf-secret";

const HOST = "suppliers.example.test";
let orgId;
let ownerToken;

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

test.before(async () => {
  if (!hasDb) return;
  ctx = await setupTestDb();
  orgId = randomUUID();
  await asOrg(ctx.app, orgId, async (c) => {
    await c.query("INSERT INTO organizations (id, slug, name) VALUES ($1, $2, $3)", [orgId, "supplier-org", "Supplier Org"]);
    const { rows: [brand] } = await c.query("INSERT INTO brands (org_id, slug, name) VALUES ($1, $2, $3) RETURNING id", [orgId, "supplier-brand", "Supplier Brand"]);
    const { rows: [store] } = await c.query(
      "INSERT INTO stores (org_id, brand_id, slug, name, default_currency, default_country) VALUES ($1, $2, $3, $4, 'USD', 'US') RETURNING id",
      [orgId, brand.id, "supplier-store", "Supplier Store"],
    );
    await c.query("INSERT INTO domains (store_id, hostname, is_primary, verified_at) VALUES ($1, $2, true, now())", [store.id, HOST]);
    const { rows: [member] } = await c.query("INSERT INTO organization_members (org_id, user_id, role) VALUES ($1, $2, 'owner') RETURNING id", [orgId, randomUUID()]);
    ownerToken = randomBytes(32).toString("hex");
    await c.query("INSERT INTO owner_sessions (org_id, member_id, session_token_hash, expires_at) VALUES ($1, $2, $3, now() + interval '1 day')", [orgId, member.id, sha256Hex(ownerToken)]);
  });
  storefront = createStorefrontServer(ctx.app);
  port = await storefront.listen(0);
});

test.after(async () => {
  if (storefront) await storefront.close();
  if (ctx) await teardownTestDb(ctx);
});

test("supplier framework: /admin/suppliers registers a supplier with all thirteen capabilities unverified", { skip: !hasDb && skipReason }, async () => {
  const page = await asAdminPath("/admin/suppliers");
  assert.equal(page.status, 200);
  assert.match(page.body, /Register a supplier/);
  const registered = await asAdminPath("/admin/suppliers/register", "POST", { name: "Test Supplier", adapter: "test" });
  assert.equal(registered.status, 200);
  assert.match(registered.body, /registered — all thirteen capabilities start unverified/);
  let supplierId;
  await asOrg(ctx.app, orgId, async (c) => {
    const { rows: [row] } = await c.query("SELECT id FROM suppliers WHERE org_id = $1", [orgId]);
    supplierId = row.id;
    const { rows: [count] } = await c.query("SELECT COUNT(*)::int AS n FROM supplier_capabilities WHERE supplier_id = $1", [supplierId]);
    assert.equal(count.n, 13);
  });
  const detail = await asAdminPath(`/admin/suppliers/${supplierId}`);
  assert.equal(detail.status, 200);
  assert.match(detail.body, /0 of 13 capabilities verified/);
});

test("supplier framework: verify-test runs the conformance suite and a capability can be walked by hand", { skip: !hasDb && skipReason }, async () => {
  let supplierId;
  await asOrg(ctx.app, orgId, async (c) => {
    const { rows: [row] } = await c.query("SELECT id FROM suppliers WHERE org_id = $1", [orgId]);
    supplierId = row.id;
  });
  const verified = await asAdminPath(`/admin/suppliers/${supplierId}/verify-test`, "POST");
  assert.equal(verified.status, 200);
  assert.match(verified.body, /Conformance passed \(25 checks\) — 13 capabilities marked verified_sandbox/);
  const walked = await asAdminPath(`/admin/suppliers/${supplierId}/capabilities`, "POST", {
    capability: "search", to: "verified_live", countries: "US", currencies: "USD", proof: "live sandbox order",
  });
  assert.equal(walked.status, 200);
  assert.match(walked.body, /search is now verified_live/);
  let status;
  await asOrg(ctx.app, orgId, async (c) => {
    const { rows: [row] } = await c.query("SELECT status FROM supplier_capabilities WHERE supplier_id = $1 AND capability = 'search'", [supplierId]);
    status = row.status;
  });
  assert.equal(status, "verified_live");
});
