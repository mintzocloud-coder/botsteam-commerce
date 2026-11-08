// Real-Postgres + real-HTTP tests for the Wave 0064 public routes:
// /signup + /signup/verify + /signup/wizard, /login +
// /login/verify (host-independent) and /partner + /partner/login +
// /partner/dashboard (store-scoped).
//
//   TEST_DATABASE_URL=<redacted>
import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { randomUUID } from "node:crypto";
import { createStorefrontServer } from "./server.mjs";
import { setupTestDb, teardownTestDb, asOrg, hasDb, skipReason } from "../../../packages/commerce-core/src/db-setup.mjs";
import {
  createSignup,
  requestLoginToken,
} from "../../../packages/commerce-core/src/merchant-signup.mjs";
import { issuePartnerToken } from "../../../packages/commerce-core/src/partner-portal.mjs";
import { createVendor, approveVendor } from "../../../packages/commerce-core/src/mv.mjs";

process.env.CSRF_SECRET = "wave0064-signup-routes-test-secret";

let ctx;
let storefront;
let port;
const HOST = "wave0064.example.test";
let orgId;
let storeId;
let vendorId;

test.before(async () => {
  if (!hasDb) return;
  ctx = await setupTestDb();
  orgId = randomUUID();
  await asOrg(ctx.app, orgId, async (c) => {
    await c.query("INSERT INTO organizations (id, slug, name) VALUES ($1, $2, $3)", [orgId, "wave0064", "Wave 0064 Org"]);
    const { rows: [brand] } = await c.query("INSERT INTO brands (org_id, slug, name) VALUES ($1, $2, $3) RETURNING id", [orgId, "wave-brand", "Wave Brand"]);
    const { rows: [store] } = await c.query(
      "INSERT INTO stores (org_id, brand_id, slug, name, default_currency, default_country) VALUES ($1, $2, $3, $4, 'USD', 'US') RETURNING id",
      [orgId, brand.id, "wave-store", "Wave Store"],
    );
    storeId = store.id;
    await c.query("INSERT INTO domains (store_id, hostname, is_primary, verified_at) VALUES ($1, $2, true, now())", [store.id, HOST]);
    const vendor = await createVendor(c, orgId, { storeId: store.id, name: "Route Vendor", email: "route-vendor@example.test", commissionBps: 1000 });
    vendorId = (await approveVendor(c, orgId, vendor.id)).id;
  });
  storefront = createStorefrontServer(ctx.app);
  port = await storefront.listen(0);
});

test.after(async () => {
  if (storefront) await storefront.close();
  if (ctx) await teardownTestDb(ctx);
});

const jar = {};
function clearJar() {
  for (const k of Object.keys(jar)) delete jar[k];
}

function request({ method = "GET", path, body = null, host = HOST }) {
  const payload = body ? new URLSearchParams(body).toString() : null;
  const cookie = Object.entries(jar).map(([k, v]) => `${k}=${v}`).join("; ");
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: "127.0.0.1",
        port,
        path,
        method,
        headers: { Host: host, ...(cookie ? { Cookie: cookie } : {}), ...(payload ? { "Content-Type": "application/x-www-form-urlencoded", "Content-Length": Buffer.byteLength(payload) } : {}) },
      },
      (res) => {
        let data = "";
        res.on("data", (chunk) => (data += chunk));
        res.on("end", () => {
          const sc = res.headers["set-cookie"];
          for (const c of Array.isArray(sc) ? sc : sc ? [sc] : []) {
            const [pair] = c.split(";");
            const eq = pair.indexOf("=");
            if (eq > 0) jar[pair.slice(0, eq)] = pair.slice(eq + 1);
          }
          resolve({ status: res.statusCode, location: res.headers.location, text: data });
        });
      },
    );
    req.on("error", reject);
    if (payload) req.write(payload);
    req.end();
  });
}

function csrfFrom(html) {
  const m = /name="csrf_token" value="([^"]+)"/.exec(html);
  return m ? m[1] : null;
}

const uniq = () => randomUUID().slice(0, 8);

test("signup-routes: GET /signup renders the form; POST without CSRF is 403; POST with CSRF creates the signup and never renders the token", { skip: !hasDb && skipReason }, async () => {
  clearJar();
  const form = await request({ path: "/signup" });
  assert.equal(form.status, 200);
  assert.match(form.text, /Start your store/);
  const csrf = csrfFrom(form.text);
  assert.ok(csrf, "the form carries a CSRF token");
  const noCsrf = await request({ method: "POST", path: "/signup", body: { email: "x@example.test", business_name: "X", slug: "x", plan: "starter" } });
  assert.equal(noCsrf.status, 403);
  const tag = uniq();
  const created = await request({
    method: "POST",
    path: "/signup",
    body: { csrf_token: csrf, email: `route-${tag}@example.test`, business_name: "Route Co", slug: `route-${tag}`, plan: "starter" },
  });
  assert.equal(created.status, 200);
  assert.match(created.text, /Check your email/);
  const { rows: [row] } = await ctx.app.query("SELECT * FROM merchant_signups WHERE email = $1", [`route-${tag}@example.test`]);
  assert.equal(row.status, "pending");
  assert.ok(!created.text.includes(row.verification_token_hash), "the page never renders the token hash, let alone the raw token");
});

test("signup-routes: GET /signup/verify completes the signup and redirects to the wizard; a bogus link fails honestly", { skip: !hasDb && skipReason }, async () => {
  clearJar();
  const tag = uniq();
  const { verificationToken } = await asOrg(ctx.app, null, (c) =>
    createSignup(c, { email: `verify-${tag}@example.test`, businessName: "Verify Co", slug: `verify-${tag}`, plan: "starter" }),
  );
  const bad = await request({ path: "/signup/verify?token=00000000000000000000000000000000" });
  assert.equal(bad.status, 400);
  assert.match(bad.text, /isn&#39;t recognised/);
  assert.ok(!bad.text.includes("00000000000000000000000000000000"), "the error page never echoes the token");
  const good = await request({ path: `/signup/verify?token=${verificationToken}` });
  assert.equal(good.status, 303);
  assert.match(good.location, /^\/signup\/wizard\?org=/);
  const wizard = await request({ path: good.location });
  assert.equal(wizard.status, 200);
  assert.match(wizard.text, /Setup wizard/);
  assert.match(wizard.text, /business: done/);
  assert.match(wizard.text, /store: done/);
  assert.match(wizard.text, /theme: done/);
  assert.match(wizard.text, /products: to do/);
});

test("signup-routes: /login emails a link without enumerating accounts; the link signs in and sets the owner cookie", { skip: !hasDb && skipReason }, async () => {
  clearJar();
  const form = await request({ path: "/login" });
  assert.equal(form.status, 200);
  assert.match(form.text, /Sign in/);
  const csrf = csrfFrom(form.text);
  assert.ok(csrf);
  // Unknown email: the SAME answer as a known one (no enumeration).
  const unknown = await request({ method: "POST", path: "/login", body: { csrf_token: csrf, email: "nobody-here@example.test" } });
  assert.equal(unknown.status, 200);
  assert.match(unknown.text, /Check your email/);
  // A real merchant: create + verify + complete via the engine,
  // then sign in through the route.
  const tag = uniq();
  const email = `login-${tag}@example.test`;
  const { verificationToken } = await asOrg(ctx.app, null, (c) =>
    createSignup(c, { email, businessName: "Login Co", slug: `login-${tag}`, plan: "starter" }),
  );
  // The route itself verifies + completes (the token is
  // single-use — verifying here first would consume it).
  await request({ path: `/signup/verify?token=${verificationToken}` });
  const badLink = await request({ path: "/login/verify?token=11111111111111111111111111111111" });
  assert.equal(badLink.status, 400);
  assert.match(badLink.text, /isn&#39;t recognised or has expired/);
  const { loginToken } = await asOrg(ctx.app, null, (c) => requestLoginToken(c, { email }));
  const good = await request({ path: `/login/verify?token=${loginToken}` });
  assert.equal(good.status, 303);
  assert.equal(good.location, "/admin");
  assert.ok(jar.owner_token, "the owner_token cookie is set");
  assert.equal(jar.owner_token, loginToken);
});

test("signup-routes: partner login is owner-issued only; a valid partner link opens the read-only vendor dashboard", { skip: !hasDb && skipReason }, async () => {
  clearJar();
  const landing = await request({ path: "/partner" });
  assert.equal(landing.status, 200);
  assert.match(landing.text, /Partner portal/);
  const form = await request({ path: "/partner/login" });
  assert.equal(form.status, 200);
  assert.match(form.text, /Partner sign-in/);
  const csrf = csrfFrom(form.text);
  assert.ok(csrf);
  const asked = await request({ method: "POST", path: "/partner/login", body: { csrf_token: csrf, partner_kind: "vendor", id: vendorId } });
  assert.equal(asked.status, 200);
  assert.match(asked.text, /Ask the store owner/);
  // No cookie yet: the dashboard redirects to the login.
  const anon = await request({ path: "/partner/dashboard" });
  assert.equal(anon.status, 303);
  assert.equal(anon.location, "/partner/login");
  // A bogus link fails honestly, without echoing the token.
  const bad = await request({ path: "/partner/login?token=22222222222222222222222222222222" });
  assert.equal(bad.status, 400);
  assert.match(bad.text, /isn&#39;t recognised/);
  // The owner-issued link (engine) signs the partner in.
  const { token } = await asOrg(ctx.app, orgId, (c) => issuePartnerToken(c, orgId, { partnerKind: "vendor", vendorId }));
  const good = await request({ path: `/partner/login?token=${token}` });
  assert.equal(good.status, 303);
  assert.equal(good.location, "/partner/dashboard");
  assert.ok(jar.partner_token, "the partner_token cookie is set");
  const dash = await request({ path: "/partner/dashboard" });
  assert.equal(dash.status, 200);
  assert.match(dash.text, /Vendor dashboard/);
  assert.match(dash.text, /Route Vendor/);
  assert.match(dash.text, /read-only/);
});
