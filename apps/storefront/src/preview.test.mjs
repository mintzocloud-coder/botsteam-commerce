import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { randomUUID, randomBytes } from "node:crypto";
import { createStorefrontServer } from "./server.mjs";
import { setupTestDb, teardownTestDb, asOrg, hasDb, skipReason } from "../../../packages/commerce-core/src/db-setup.mjs";
import { sha256Hex } from "../../api/src/auth.mjs";

// Real-Postgres + real-HTTP tests for P2-09 preview. Test files run
// serially (root test script: --test-concurrency=1) because every
// file resets the same disposable database.
//
// Preview names the store in the URL and proves ownership with an
// owner session cookie — no verified domain needed. A missing
// session, another org's store, or a missing store is the same
// 404 as an unknown host: nothing about it ever leaks. Preview
// is read-only viewing: transactional paths are not available.

let ctx;
let storefront;
let port;
let orgId;
let storeId;
let productSlug = "preview-widget";
let ownerToken;
let otherOwnerToken;

test.before(async () => {
  if (!hasDb) return;
  ctx = await setupTestDb();
  orgId = randomUUID();
  await asOrg(ctx.app, orgId, async (c) => {
    await c.query("INSERT INTO organizations (id, slug, name) VALUES ($1, $2, $3)", [orgId, "preview", "Preview Org"]);
    const { rows: [brand] } = await c.query("INSERT INTO brands (org_id, slug, name) VALUES ($1, $2, $3) RETURNING id", [
      orgId,
      "preview-brand",
      "Preview Brand",
    ]);
    const { rows: [store] } = await c.query(
      "INSERT INTO stores (org_id, brand_id, slug, name, default_currency) VALUES ($1, $2, $3, $4, 'INR') RETURNING id",
      [orgId, brand.id, "preview-store", "Preview Store"],
    );
    storeId = store.id;
    // Deliberately NO domain row: preview must work before DNS.
    const { rows: [member] } = await c.query(
      "INSERT INTO organization_members (org_id, user_id, role) VALUES ($1, $2, 'owner') RETURNING id",
      [orgId, randomUUID()],
    );
    ownerToken = randomBytes(32).toString("hex");
    await c.query(
      "INSERT INTO owner_sessions (org_id, member_id, session_token_hash, expires_at) VALUES ($1, $2, $3, now() + interval '1 day')",
      [orgId, member.id, sha256Hex(ownerToken)],
    );
    const { rows: [page] } = await c.query(
      "INSERT INTO pages (org_id, store_id, slug, title, status) VALUES ($1, $2, 'home', 'Home', 'published') RETURNING id",
      [orgId, store.id],
    );
    await c.query(
      "INSERT INTO page_blocks (org_id, page_id, type, position, settings) VALUES ($1, $2, 'text', 0, $3::jsonb)",
      [orgId, page.id, JSON.stringify({ type: "text", body: "Welcome to Preview Store.", align: "left" })],
    );
    const { rows: [product] } = await c.query(
      "INSERT INTO products (store_id, brand_id, slug, name, status) VALUES ($1, $2, $3, 'Preview Widget', 'active') RETURNING id",
      [store.id, brand.id, productSlug],
    );
    await c.query(
      "INSERT INTO product_variants (product_id, sku, price_minor, currency, status) VALUES ($1, 'PREVIEW-1', 2999, 'INR', 'active')",
      [product.id],
    );
  });
  // A second org with its own owner session (cross-org check).
  const otherOrg = randomUUID();
  await asOrg(ctx.app, otherOrg, async (c) => {
    await c.query("INSERT INTO organizations (id, slug, name) VALUES ($1, $2, $3)", [otherOrg, "preview-other", "Other Org"]);
    const { rows: [member] } = await c.query(
      "INSERT INTO organization_members (org_id, user_id, role) VALUES ($1, $2, 'owner') RETURNING id",
      [otherOrg, randomUUID()],
    );
    otherOwnerToken = randomBytes(32).toString("hex");
    await c.query(
      "INSERT INTO owner_sessions (org_id, member_id, session_token_hash, expires_at) VALUES ($1, $2, $3, now() + interval '1 day')",
      [otherOrg, member.id, sha256Hex(otherOwnerToken)],
    );
  });
  storefront = createStorefrontServer(ctx.app);
  port = await storefront.listen(0);
});

test.after(async () => {
  if (storefront) await storefront.close();
  if (ctx) await teardownTestDb(ctx);
});

function request({ method = "GET", path, cookie }) {
  const headers = { host: "preview.example.test" };
  if (cookie) headers.cookie = cookie;
  return new Promise((resolve, reject) => {
    const req = http.request({ hostname: "127.0.0.1", port, path, method, headers }, (res) => {
      let data = "";
      res.on("data", (chunk) => (data += chunk));
      res.on("end", () => resolve({ status: res.statusCode, body: data }));
    });
    req.on("error", reject);
    req.end();
  });
}

const ownerCookie = () => `owner_token=${ownerToken}`;
const otherCookie = () => `owner_token=${otherOwnerToken}`;

test("preview renders the store with a banner and no domain needed", { skip: !hasDb ? skipReason : false }, async () => {
  const { status, body } = await request({ path: `/preview/${storeId}`, cookie: ownerCookie() });
  assert.equal(status, 200);
  assert.match(body, /Preview/);
  assert.match(body, /not live yet/);
  assert.match(body, /Preview Store/);
  assert.match(body, /Welcome to Preview Store\./);
});

test("preview without a session, with another org's session, or for a missing store is a 404", { skip: !hasDb ? skipReason : false }, async () => {
  const noSession = await request({ path: `/preview/${storeId}` });
  assert.equal(noSession.status, 404);
  const wrongOrg = await request({ path: `/preview/${storeId}`, cookie: otherCookie() });
  assert.equal(wrongOrg.status, 404);
  const missing = await request({ path: `/preview/${randomUUID()}`, cookie: ownerCookie() });
  assert.equal(missing.status, 404);
});

test("preview product page renders", { skip: !hasDb ? skipReason : false }, async () => {
  const { status, body } = await request({ path: `/preview/${storeId}/products/${productSlug}`, cookie: ownerCookie() });
  assert.equal(status, 200);
  assert.match(body, /Preview Widget/);
  assert.match(body, /Preview/);
});

test("transactional paths are not available in preview", { skip: !hasDb ? skipReason : false }, async () => {
  const cart = await request({ method: "POST", path: `/preview/${storeId}/cart/add`, cookie: ownerCookie() });
  assert.equal(cart.status, 404);
  const account = await request({ path: `/preview/${storeId}/account`, cookie: ownerCookie() });
  assert.equal(account.status, 404);
});
