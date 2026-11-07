import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { randomUUID, randomBytes } from "node:crypto";
import { createStorefrontServer } from "./server.mjs";
import { setupTestDb, teardownTestDb, asOrg, hasDb, skipReason } from "../../../packages/commerce-core/src/db-setup.mjs";
import { sha256Hex } from "../../api/src/auth.mjs";
import { createCsrfToken } from "./csrf.mjs";
import { renderXlsxWorkbook } from "@botsteam-commerce/commerce-core";

// Real-HTTP tests for the §35 import wizard: the list and upload
// pages render, a multipart catalog upload validates and commits
// end to end, a >50% price change needs an explicit confirmation,
// a rollback removes what the commit created, and the template and
// catalog downloads are real files. A missing session gets the
// generic 404. Test files run serially (--test-concurrency=1)
// because every file resets the same disposable database.

process.env.CSRF_SECRET= "test-csrf-secret";

let ctx;
let storefront;
let port;
const HOST = "imports-pages.example.test";
let orgId;
let storeId;
let ownerToken;

const jar = {};
function request({ method = "GET", path, extraCookie, body, contentType }) {
  const cookies = { ...jar };
  if (extraCookie) {
    const [k, v] = extraCookie.split("=", 2);
    cookies[k] = v;
  }
  const headers = { host: HOST };
  const cookieHeader = Object.entries(cookies).map(([k, v]) => `${k}=${v}`).join("; ");
  if (cookieHeader) headers.cookie = cookieHeader;
  let payload = null;
  if (body) {
    if (Buffer.isBuffer(body)) payload = body;
    else {
      payload = Buffer.from(new URLSearchParams(body).toString(), "utf8");
      headers["content-type"] = "application/x-www-form-urlencoded";
    }
    if (contentType) headers["content-type"] = contentType;
    headers["content-length"] = payload.length;
  }
  return new Promise((resolve, reject) => {
    const req = http.request({ hostname: "127.0.0.1", port, path, method, headers }, (res) => {
      const chunks = [];
      res.on("data", (chunk) => chunks.push(chunk));
      res.on("end", () => {
        for (const set of res.headers["set-cookie"] ?? []) {
          const [pair] = set.split(";");
          const [k, v] = pair.split("=", 2);
          jar[k] = v;
        }
        resolve({ status: res.statusCode, body: Buffer.concat(chunks), headers: res.headers, location: res.headers.location });
      });
    });
    req.on("error", reject);
    if (payload) req.write(payload);
    req.end();
  });
}

const asAdmin = (path, method = "GET", body = null, contentType = null) =>
  request({ method, path, body, contentType, extraCookie: `owner_token=${ownerToken}` });

// P8-02: admin POSTs carry the session-bound CSRF token.
const adminPost = (path, body = {}) => asAdmin(path, "POST", { ...body, csrf_token: createCsrfToken(ownerToken, process.env.CSRF_SECRET) });

function multipartUpload({ fields, file }) {
  const boundary = `----test-boundary-${randomBytes(8).toString("hex")}`;
  const chunks = [];
  for (const [name, value] of Object.entries(fields)) {
    chunks.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`));
  }
  chunks.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${file.filename}"\r\nContent-Type: ${file.contentType}\r\n\r\n`));
  chunks.push(file.bytes);
  chunks.push(Buffer.from(`\r\n--${boundary}--\r\n`));
  return { body: Buffer.concat(chunks), contentType: `multipart/form-data; boundary=${boundary}` };
}

function catalogXlsx({ price = 19.99, compareAt = 24.99 } = {}) {
  return renderXlsxWorkbook([
    { name: "Products", columns: ["handle", "title", "status"], rows: [{ handle: "tee-s", title: "Tee S", status: "active" }] },
    { name: "Variants", columns: ["handle", "sku", "status"], rows: [{ handle: "tee-s", sku: "TEE-S", status: "active" }] },
    { name: "Prices", columns: ["handle", "sku", "currency", "selling_price", "compare_at_price"], rows: [{ handle: "tee-s", sku: "TEE-S", currency: "USD", selling_price: price, compare_at_price: compareAt }] },
    { name: "Inventory", columns: ["handle", "sku", "available_quantity", "reserved_quantity"], rows: [{ handle: "tee-s", sku: "TEE-S", available_quantity: 10, reserved_quantity: 0 }] },
  ]);
}

async function uploadCatalog({ price, compareAt } = {}) {
  const bytes = catalogXlsx({ price, compareAt });
  const { body, contentType } = multipartUpload({
    fields: {
      store_id: storeId,
      kind: "upsert",
      csrf_token: createCsrfToken(ownerToken, process.env.CSRF_SECRET),
    },
    file: { filename: "catalog.xlsx", contentType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", bytes },
  });
  const res = await asAdmin("/admin/imports/upload", "POST", body, contentType);
  assert.equal(res.status, 303, `upload: ${res.body.toString("utf8").slice(0, 300)}`);
  const jobId = res.location.split("/").pop();
  return jobId;
}

test.before(async () => {
  if (!hasDb) return;
  ctx = await setupTestDb();
  storefront = createStorefrontServer(ctx.app);
  port = await storefront.listen(0);
  orgId = randomUUID();
  await asOrg(ctx.app, orgId, async (c) => {
    await c.query("INSERT INTO organizations (id, slug, name) VALUES ($1, $2, $3)", [orgId, "imports-pages-org", "Imports Pages Org"]);
    const { rows: [brand] } = await c.query("INSERT INTO brands (org_id, slug, name) VALUES ($1, $2, $3) RETURNING id", [orgId, "imports-pages-brand", "Imports Pages Brand"]);
    const { rows: [store] } = await c.query(
      "INSERT INTO stores (org_id, brand_id, slug, name, default_currency, default_country) VALUES ($1, $2, $3, $4, 'USD', 'US') RETURNING id",
      [orgId, brand.id, "imports-pages-store", "Imports Pages Store"],
    );
    storeId = store.id;
    await c.query("INSERT INTO domains (store_id, hostname, is_primary, verified_at) VALUES ($1, $2, true, now())", [store.id, HOST]);
    const { rows: [member] } = await c.query("INSERT INTO organization_members (org_id, user_id, role) VALUES ($1, $2, 'owner') RETURNING id", [orgId, randomUUID()]);
    ownerToken = randomBytes(32).toString("hex");
    await c.query("INSERT INTO owner_sessions (org_id, member_id, session_token_hash, expires_at) VALUES ($1, $2, $3, now() + interval '1 day')", [orgId, member.id, sha256Hex(ownerToken)]);
  });
});

test.after(async () => {
  if (storefront) await new Promise((resolve) => storefront.close(resolve));
  if (ctx) await teardownTestDb(ctx);
});

test("import list, upload form, template and catalog downloads render", { skip: !hasDb && skipReason }, async () => {
  const list = await asAdmin("/admin/imports");
  assert.equal(list.status, 200);
  assert.match(list.body.toString("utf8"), /Catalog imports/);
  const form = await asAdmin("/admin/imports/new");
  assert.equal(form.status, 200);
  assert.match(form.body.toString("utf8"), /multipart\/form-data/);
  assert.match(form.body.toString("utf8"), /catalog-template/);
  const template = await asAdmin("/admin/imports/templates?format=xlsx");
  assert.equal(template.status, 200);
  assert.equal(template.body.subarray(0, 2).toString("ascii"), "PK");
  assert.match(template.headers["content-type"], /spreadsheetml\.sheet/);
  const csvTemplate = await asAdmin("/admin/imports/templates?format=csv");
  assert.equal(csvTemplate.status, 200);
  assert.match(csvTemplate.body.toString("utf8"), /handle/);
  const exported = await asAdmin("/admin/exports/catalog?format=xlsx");
  assert.equal(exported.status, 200);
  assert.equal(exported.body.subarray(0, 2).toString("ascii"), "PK");
  const anon = await request({ path: "/admin/imports" });
  assert.equal(anon.status, 404);
});

test("upload → validate → commit → rollback runs end to end over HTTP", { skip: !hasDb && skipReason }, async () => {
  const jobId = await uploadCatalog();
  let detail = await asAdmin(`/admin/imports/${jobId}`);
  assert.equal(detail.status, 200);
  assert.match(detail.body.toString("utf8"), /uploaded/);

  const validated = await adminPost(`/admin/imports/${jobId}/validate`);
  assert.equal(validated.status, 303);
  detail = await asAdmin(`/admin/imports/${jobId}`);
  assert.match(detail.body.toString("utf8"), /awaiting_approval/);
  assert.match(detail.body.toString("utf8"), /create 4/);

  const committed = await adminPost(`/admin/imports/${jobId}/commit`);
  assert.equal(committed.status, 303);
  detail = await asAdmin(`/admin/imports/${jobId}`);
  assert.match(detail.body.toString("utf8"), /done/);
  const products = await asOrg(ctx.app, orgId, async (c) => (await c.query("SELECT slug FROM products WHERE store_id = $1", [storeId])).rows);
  assert.deepEqual(products.map((p) => p.slug), ["tee-s"]);

  const rolledBack = await adminPost(`/admin/imports/${jobId}/rollback`);
  assert.equal(rolledBack.status, 303);
  detail = await asAdmin(`/admin/imports/${jobId}`);
  assert.match(detail.body.toString("utf8"), /rolled_back/);
  const after = await asOrg(ctx.app, orgId, async (c) => (await c.query("SELECT id FROM products WHERE store_id = $1", [storeId])).rows);
  assert.equal(after.length, 0);
});

test("a >50% price change needs an explicit confirmation before commit", { skip: !hasDb && skipReason }, async () => {
  // First commit the catalog at $19.99, then re-upload at $29.99 (+50.05%).
  const first = await uploadCatalog();
  await adminPost(`/admin/imports/${first}/validate`);
  await adminPost(`/admin/imports/${first}/commit`);

  const jobId = await uploadCatalog({ price: 29.99, compareAt: 39.99 });
  await adminPost(`/admin/imports/${jobId}/validate`);
  const detail = await asAdmin(`/admin/imports/${jobId}`);
  assert.match(detail.body.toString("utf8"), /price changes over 50%/);
  assert.match(detail.body.toString("utf8"), /confirm_risky/);

  const unconfirmed = await adminPost(`/admin/imports/${jobId}/commit`);
  assert.equal(unconfirmed.status, 200);
  assert.match(unconfirmed.body.toString("utf8"), /review them and confirm before committing/);

  const confirmed = await adminPost(`/admin/imports/${jobId}/commit`, { confirm_risky: "on" });
  assert.equal(confirmed.status, 303);
  const done = await asAdmin(`/admin/imports/${jobId}`);
  assert.match(done.body.toString("utf8"), /done/);
});
