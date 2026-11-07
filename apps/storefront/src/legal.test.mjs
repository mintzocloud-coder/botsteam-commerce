import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { randomUUID } from "node:crypto";
import { createStorefrontServer } from "./server.mjs";
import { setupTestDb, teardownTestDb, asOrg, hasDb, skipReason } from "../../../packages/commerce-core/src/db-setup.mjs";

// Real-Postgres + real-HTTP tests for P2-08. Test files run serially
// (root test script: --test-concurrency=1) because every file resets
// the same disposable database.
//
// The legal screens are the owner's words: the storefront links
// only the standard pages the owner actually published, and the
// contact form stores the guest's message in the inbox.

let ctx;
let storefront;
let port;
const HOST = "legal.example.test";
let orgId;
let storeId;

test.before(async () => {
  if (!hasDb) return;
  ctx = await setupTestDb();
  orgId = randomUUID();
  await asOrg(ctx.app, orgId, async (c) => {
    await c.query("INSERT INTO organizations (id, slug, name) VALUES ($1, $2, $3)", [orgId, "legal", "Legal Org"]);
    const { rows: [brand] } = await c.query("INSERT INTO brands (org_id, slug, name) VALUES ($1, $2, $3) RETURNING id", [
      orgId,
      "legal-brand",
      "Legal Brand",
    ]);
    const { rows: [store] } = await c.query(
      "INSERT INTO stores (org_id, brand_id, slug, name, default_currency) VALUES ($1, $2, $3, $4, 'INR') RETURNING id",
      [orgId, brand.id, "legal-store", "Legal Store"],
    );
    storeId = store.id;
    await c.query("INSERT INTO domains (store_id, hostname, is_primary, verified_at) VALUES ($1, $2, true, now())", [
      store.id,
      HOST,
    ]);
    // Published: privacy + terms. Draft: returns (must NOT link).
    const { rows: [privacy] } = await c.query(
      "INSERT INTO pages (org_id, store_id, slug, title, status) VALUES ($1, $2, 'privacy', 'Privacy Policy', 'published') RETURNING id",
      [orgId, store.id],
    );
    await c.query(
      "INSERT INTO page_blocks (org_id, page_id, type, position, settings) VALUES ($1, $2, 'text', 0, $3::jsonb)",
      [orgId, privacy.id, JSON.stringify({ type: "text", body: "We never sell your data.", align: "left" })],
    );
    await c.query(
      "INSERT INTO pages (org_id, store_id, slug, title, status) VALUES ($1, $2, 'terms', 'Terms of Service', 'published')",
      [orgId, store.id],
    );
    await c.query(
      "INSERT INTO pages (org_id, store_id, slug, title, status) VALUES ($1, $2, 'returns', 'Returns', 'draft')",
      [orgId, store.id],
    );
  });
  storefront = createStorefrontServer(ctx.app);
  port = await storefront.listen(0);
});

test.after(async () => {
  if (storefront) await storefront.close();
  if (ctx) await teardownTestDb(ctx);
});

function request({ method = "GET", path, body }) {
  const headers = { host: HOST };
  let payload;
  if (body) {
    payload = new URLSearchParams(body).toString();
    headers["content-type"] = "application/x-www-form-urlencoded";
    headers["content-length"] = Buffer.byteLength(payload);
  }
  return new Promise((resolve, reject) => {
    const req = http.request({ hostname: "127.0.0.1", port, path, method, headers }, (res) => {
      let data = "";
      res.on("data", (chunk) => (data += chunk));
      res.on("end", () => resolve({ status: res.statusCode, body: data }));
    });
    req.on("error", reject);
    if (payload) req.write(payload);
    req.end();
  });
}

async function inboxCount() {
  // Read through the app role with the org set — inbox_messages is
  // RLS FORCED, so an org-less owner query sees nothing.
  return asOrg(ctx.app, orgId, async (c) => {
    const { rows: [{ count }] } = await c.query(
      "SELECT count(*)::int AS count FROM inbox_messages WHERE org_id = $1 AND provider = 'contact-form'",
      [orgId],
    );
    return count;
  });
}

test("footer links only the published standard pages", { skip: !hasDb ? skipReason : false }, async () => {
  const { status, body } = await request({ path: "/" });
  assert.equal(status, 200);
  assert.match(body, /href="\/p\/privacy">Privacy Policy</);
  assert.match(body, /href="\/p\/terms">Terms of Service</);
  assert.doesNotMatch(body, /\/p\/returns/);
  assert.doesNotMatch(body, /\/p\/faq/);
  assert.doesNotMatch(body, /\/contact/);
});

test("a published legal page renders; a draft one is a 404", { skip: !hasDb ? skipReason : false }, async () => {
  const ok = await request({ path: "/p/privacy" });
  assert.equal(ok.status, 200);
  assert.match(ok.body, /We never sell your data\./);
  const draft = await request({ path: "/p/returns" });
  assert.equal(draft.status, 404);
});

test("contact form stores the message in the inbox and thanks the guest", { skip: !hasDb ? skipReason : false }, async () => {
  const form = await request({ path: "/contact" });
  assert.equal(form.status, 200);
  assert.match(form.body, /<form method="post" action="\/contact">/);
  assert.equal(await inboxCount(), 0);
  const sent = await request({
    method: "POST",
    path: "/contact",
    body: { name: "Meera", email: "meera@example.com", message: "Do you ship to Surat?" },
  });
  assert.equal(sent.status, 200);
  assert.match(sent.body, /Thank you/);
  assert.equal(await inboxCount(), 1);
  const row = await asOrg(ctx.app, orgId, async (c) => {
    const { rows: [r] } = await c.query(
      "SELECT payload FROM inbox_messages WHERE org_id = $1 AND provider = 'contact-form'",
      [orgId],
    );
    return r;
  });
  assert.equal(row.payload.email, "meera@example.com");
  assert.equal(row.payload.message, "Do you ship to Surat?");
});

test("an invalid contact form is rejected and stores nothing", { skip: !hasDb ? skipReason : false }, async () => {
  const bad = await request({
    method: "POST",
    path: "/contact",
    body: { name: "Meera", email: "not-an-email", message: "Hi" },
  });
  assert.equal(bad.status, 400);
  assert.match(bad.body, /valid email/);
  assert.equal(await inboxCount(), 1);
});
