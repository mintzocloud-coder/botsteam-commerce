// @botsteam-commerce/api — No-API Supplier Fallback Kit routes
// (Wave 0073, Builder B) tests.
//
// Real-HTTP + real-Postgres, same harness as
// whatsapp-api.test.mjs. The server boots on an ephemeral port and
// the tests call it with raw fetch.
//   TEST_DATABASE_URL=postgres://commerce_test:commerce_test@localhost:5432/commerce_test_fb npm test -- apps/api/src/supplier-fallbacks-api.test.mjs
//
// Readiness: Builder A owns the engine (supplier-fallbacks.mjs)
// and the migration (0073_supplier_fallbacks.sql). The DB-backed
// tests below only run when BOTH have landed (engine importable +
// supplier_* tables present); until then they skip loudly with the
// reason, and the *-unavailable tests assert the fail-closed 503
// instead. Nothing here invents schema: readiness is probed from
// information_schema and the engine import, never from a CREATE TABLE.
import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID, randomBytes, createHash } from "node:crypto";
import { setupTestDb, teardownTestDb, asOrg, hasDb, skipReason } from "../../../packages/commerce-core/src/db-setup.mjs";
import { createApiServer } from "./server.mjs";
import { sha256Hex } from "./auth.mjs";
import { decideApproval } from "../../../packages/commerce-core/src/ai-manager.mjs";
import { registerSupplier } from "@botsteam-commerce/commerce-core";

let ctx;
let api;
let base;
let orgA;
let orgB;
let storeA;
let supplierA;
let purchaseA;
let ownerTokenA;
let customerTokenA;
let ownerTokenB;
let fbEngine = false;
let fbTables = false;
let fbReady = false;

const FALLBACK_TABLES = [
  "supplier_fallbacks", "supplier_csv_imports", "supplier_order_exports",
  "supplier_feeds", "supplier_feed_runs", "supplier_webhook_configs",
  "supplier_webhook_events", "supplier_browser_tasks",
  "supplier_internal_endpoints", "partner_api_requests",
];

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

async function expectError(promise, status, code) {
  const { status: gotStatus, body } = await promise;
  assert.equal(gotStatus, status, `status for ${code}: got ${gotStatus} ${JSON.stringify(body)}`);
  assert.equal(body?.error?.code, code, `code for ${code}`);
}

test.before(async () => {
  if (!hasDb) return;
  ctx = await setupTestDb();
  api = createApiServer(ctx.app);
  const address = await api.listen(0);
  base = `http://127.0.0.1:${address.port}`;

  try {
    await import("../../../packages/commerce-core/src/supplier-fallbacks.mjs");
    fbEngine = true;
  } catch {
    fbEngine = false;
  }
  const { rows } = await ctx.app.query(
    `SELECT table_name FROM information_schema.tables
     WHERE table_schema = 'public' AND table_name = ANY($1::text[])`,
    [FALLBACK_TABLES],
  );
  const found = new Set(rows.map((r) => r.table_name));
  fbTables = FALLBACK_TABLES.every((t) => found.has(t));
  fbReady = fbEngine && fbTables;

  orgA = randomUUID();
  await asOrg(ctx.app, orgA, async (c) => {
    await c.query("INSERT INTO organizations (id, slug, name) VALUES ($1, $2, $3)", [orgA, "fb-a", "FB A Org"]);
    const { rows: [brand] } = await c.query("INSERT INTO brands (org_id, slug, name) VALUES ($1, $2, $3) RETURNING id", [orgA, "fb-a-brand", "FB A Brand"]);
    const { rows: [store] } = await c.query("INSERT INTO stores (org_id, brand_id, slug, name, default_currency) VALUES ($1, $2, $3, $4, 'INR') RETURNING id", [orgA, brand.id, "fb-a-store", "FB A Store"]);
    storeA = store.id;
    const { rows: [customer] } = await c.query(
      "INSERT INTO customers (org_id, email, name, status) VALUES ($1, $2, $3, 'active') RETURNING id",
      [orgA, "fb-alice@example.test", "FB Alice"],
    );
    const { rows: [member] } = await c.query(
      "INSERT INTO organization_members (org_id, user_id, role) VALUES ($1, $2, 'owner') RETURNING id",
      [orgA, randomUUID()],
    );
    customerTokenA = randomBytes(32).toString("hex");
    ownerTokenA = randomBytes(32).toString("hex");
    await c.query(
      "INSERT INTO customer_sessions (org_id, customer_id, store_id, session_token_hash, expires_at) VALUES ($1, $2, $3, $4, now() + interval '1 day')",
      [orgA, customer.id, storeA, sha256Hex(customerTokenA)],
    );
    await c.query(
      "INSERT INTO owner_sessions (org_id, member_id, session_token_hash, expires_at) VALUES ($1, $2, $3, now() + interval '1 day')",
      [orgA, member.id, sha256Hex(ownerTokenA)],
    );
    const supplier = await registerSupplier(c, orgA, { name: "Usdrop API Supplier", adapter: "test" });
    supplierA = supplier.id;
    const tokenHash = createHash("sha256").update("fb-api-cart").digest("hex");
    const { rows: [cart] } = await c.query(
      "INSERT INTO carts (store_id, session_token_hash, currency, expires_at) VALUES ($1, $2, 'INR', now() + interval '1 day') RETURNING id",
      [storeA, tokenHash],
    );
    const { rows: [checkout] } = await c.query(
      "INSERT INTO checkout_sessions (cart_id, currency, expires_at) VALUES ($1, 'INR', now() + interval '1 hour') RETURNING id",
      [cart.id],
    );
    const { rows: [order] } = await c.query(
      "INSERT INTO merchant_orders (store_id, checkout_id, order_number, status, currency, total_minor) VALUES ($1, $2, $3, 'placed', 'INR', 2500) RETURNING id",
      [storeA, checkout.id, "ORD-FB-API-1"],
    );
    const { rows: [purchase] } = await c.query(
      "INSERT INTO supplier_purchases (order_id, supplier_id, status, cost_minor, currency) VALUES ($1, $2, 'draft', $3, 'INR') RETURNING id",
      [order.id, supplierA, 2500],
    );
    purchaseA = purchase.id;
  });

  orgB = randomUUID();
  await asOrg(ctx.app, orgB, async (c) => {
    await c.query("INSERT INTO organizations (id, slug, name) VALUES ($1, $2, $3)", [orgB, "fb-b", "FB B Org"]);
    const { rows: [member] } = await c.query(
      "INSERT INTO organization_members (org_id, user_id, role) VALUES ($1, $2, 'owner') RETURNING id",
      [orgB, randomUUID()],
    );
    ownerTokenB = randomBytes(32).toString("hex");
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

test("fallbacks API: auth — missing token 401, customer 403, other org 404", { skip: !hasDb && skipReason }, async () => {
  await expectError(call("GET", `/v1/suppliers/${supplierA}/fallbacks`), 401, "unauthenticated");
  await expectError(call("GET", `/v1/suppliers/${supplierA}/fallbacks`, customerTokenA), 403, "forbidden");
  if (!fbReady) return;
  await expectError(call("GET", `/v1/suppliers/${supplierA}/fallbacks`, ownerTokenB), 404, "supplier_not_found");
  await expectError(call("GET", `/v1/suppliers/${randomUUID()}/fallbacks`, ownerTokenA), 404, "supplier_not_found");
});

test("fallbacks API: engine missing answers 503 supplier_fallbacks_unavailable", { skip: !hasDb && skipReason }, async (t) => {
  if (fbReady) { t.skip("engine + tables have landed"); return; }
  await expectError(call("GET", `/v1/suppliers/${supplierA}/fallbacks`, ownerTokenA), 503, "supplier_fallbacks_unavailable");
});

test("fallbacks API: list starts empty; create configures feed + webhook rows", { skip: !hasDb && skipReason }, async (t) => {
  if (!fbReady) { t.skip("fallback engine/tables have not landed"); return; }
  const empty = await call("GET", `/v1/suppliers/${supplierA}/fallbacks`, ownerTokenA);
  assert.equal(empty.status, 200);
  assert.equal(empty.body.supplier_id, supplierA);
  assert.deepEqual(empty.body.fallbacks, []);
  await expectError(
    call("POST", `/v1/suppliers/${supplierA}/fallbacks`, ownerTokenA, { kind: "feed", config: { url: "https://example.test/feed.xml", kind: "csv" } }),
    400, "feed_kind_invalid",
  );
  await expectError(
    call("POST", `/v1/suppliers/${supplierA}/fallbacks`, ownerTokenA, { kind: "webhook", config: { slug: "api-hook", signature_scheme: "hmac-sha256", secret_ref: "plaintext" } }),
    400, "webhook_secret_ref_invalid",
  );
  const feed = await call("POST", `/v1/suppliers/${supplierA}/fallbacks`, ownerTokenA, { kind: "feed", config: { url: "https://example.test/feed.xml", kind: "rss" } });
  assert.equal(feed.status, 201);
  assert.equal(feed.body.kind, "feed");
  assert.equal(feed.body.status, "configured");
  const hook = await call("POST", `/v1/suppliers/${supplierA}/fallbacks`, ownerTokenA, { kind: "webhook", config: { slug: "api-hook", signature_scheme: "hmac-sha256", secret_ref: "vault://suppliers/api-hook" } });
  assert.equal(hook.status, 201);
  assert.equal(hook.body.kind, "webhook");
  const listed = await call("GET", `/v1/suppliers/${supplierA}/fallbacks`, ownerTokenA);
  assert.equal(listed.status, 200);
  assert.equal(listed.body.fallbacks.length, 2);
  await asOrg(ctx.app, orgA, async (c) => {
    const { rows: [feedRow] } = await c.query("SELECT kind FROM supplier_feeds WHERE supplier_id = $1", [supplierA]);
    assert.equal(feedRow.kind, "rss");
    const { rows: [hookRow] } = await c.query("SELECT slug, secret_ref FROM supplier_webhook_configs WHERE supplier_id = $1", [supplierA]);
    assert.equal(hookRow.slug, "api-hook");
    assert.equal(hookRow.secret_ref, "vault://suppliers/api-hook");
  });
});

test("fallbacks API: browser task approval gate, then approve -> executed -> confirm", { skip: !hasDb && skipReason }, async (t) => {
  if (!fbReady) { t.skip("fallback engine/tables have not landed"); return; }
  const created = await call("POST", `/v1/suppliers/${supplierA}/fallbacks`, ownerTokenA, { kind: "browser_assisted", config: {} });
  assert.equal(created.status, 201);
  const fallbackId = created.body.id;
  const prepared = await call("POST", `/v1/suppliers/${supplierA}/fallbacks/${fallbackId}/browser-tasks`, ownerTokenA, {
    action: "prepare", purchase_id: purchaseA, payload: { url: "https://example.test/orders", instructions: "place it" },
  });
  assert.equal(prepared.status, 201);
  assert.equal(prepared.body.status, "prepared");
  assert.equal(prepared.body.purchase_id, purchaseA);
  const taskId = prepared.body.id;
  // Confirm before execution is a conflict, not a silent pass.
  await expectError(
    call("POST", `/v1/suppliers/${supplierA}/fallbacks/${fallbackId}/browser-tasks`, ownerTokenA, { action: "confirm", task_id: taskId }),
    409, "browser_task_not_executed",
  );
  // First approve refuses with the approval id in the message.
  const { status: refusedStatus, body: refused } = await call("POST", `/v1/suppliers/${supplierA}/fallbacks/${fallbackId}/browser-tasks`, ownerTokenA, { action: "approve", task_id: taskId });
  assert.equal(refusedStatus, 403);
  assert.equal(refused.error.code, "browser_task_needs_approval");
  const approvalMatch = /approval_id ([0-9a-f-]{36})/.exec(refused.error.message ?? "");
  assert.ok(approvalMatch, "the refusal names the approval id");
  await asOrg(ctx.app, orgA, (c) => decideApproval(c, orgA, approvalMatch[1], "approved", "owner"));
  const approved = await call("POST", `/v1/suppliers/${supplierA}/fallbacks/${fallbackId}/browser-tasks`, ownerTokenA, { action: "approve", task_id: taskId });
  assert.equal(approved.status, 200);
  assert.equal(approved.body.status, "approved");
  assert.equal(approved.body.approval_id, approvalMatch[1]);
  const executed = await call("POST", `/v1/suppliers/${supplierA}/fallbacks/${fallbackId}/browser-tasks`, ownerTokenA, { action: "executed", task_id: taskId });
  assert.equal(executed.status, 200);
  assert.equal(executed.body.status, "executed_manually");
  const confirmed = await call("POST", `/v1/suppliers/${supplierA}/fallbacks/${fallbackId}/browser-tasks`, ownerTokenA, { action: "confirm", task_id: taskId, note: "done in browser" });
  assert.equal(confirmed.status, 200);
  assert.equal(confirmed.body.status, "confirmed");
  // Unknown task is a 404, never a 500.
  await expectError(
    call("POST", `/v1/suppliers/${supplierA}/fallbacks/${fallbackId}/browser-tasks`, ownerTokenA, { action: "approve", task_id: randomUUID() }),
    404, "browser_task_not_found",
  );
  // A missing fallback record is a 404 too.
  await expectError(
    call("POST", `/v1/suppliers/${supplierA}/fallbacks/${randomUUID()}/browser-tasks`, ownerTokenA, { action: "prepare", purchase_id: purchaseA }),
    404, "supplier_fallback_not_found",
  );
});

test("fallbacks API: API request draft carries real supplier facts; granted needs vault://", { skip: !hasDb && skipReason }, async (t) => {
  if (!fbReady) { t.skip("fallback engine/tables have not landed"); return; }
  const created = await call("POST", `/v1/suppliers/${supplierA}/fallbacks`, ownerTokenA, { kind: "api_request", config: {} });
  assert.equal(created.status, 201);
  const fallbackId = created.body.id;
  const drafted = await call("POST", `/v1/suppliers/${supplierA}/fallbacks/${fallbackId}/api-requests`, ownerTokenA, {
    action: "create", contact: { name: "Priya Partner", email: "partners@example.test", role: "partnerships" },
  });
  assert.equal(drafted.status, 201);
  assert.equal(drafted.body.status, "draft");
  assert.match(drafted.body.draft_email, /Usdrop API Supplier \(test\)/);
  assert.match(drafted.body.draft_email, /Priya Partner <partners@example\.test>/);
  const requestId = drafted.body.id;
  // Resolving a draft is a conflict: it must be sent first.
  await expectError(
    call("POST", `/v1/suppliers/${supplierA}/fallbacks/${fallbackId}/api-requests`, ownerTokenA, { action: "resolve", request_id: requestId, outcome: "denied" }),
    409, "api_request_not_resolvable",
  );
  const sent = await call("POST", `/v1/suppliers/${supplierA}/fallbacks/${fallbackId}/api-requests`, ownerTokenA, { action: "send", request_id: requestId });
  assert.equal(sent.status, 200);
  assert.equal(sent.body.status, "sent");
  await expectError(
    call("POST", `/v1/suppliers/${supplierA}/fallbacks/${fallbackId}/api-requests`, ownerTokenA, { action: "resolve", request_id: requestId, outcome: "granted" }),
    400, "api_request_granted_needs_vault_ref",
  );
  const granted = await call("POST", `/v1/suppliers/${supplierA}/fallbacks/${fallbackId}/api-requests`, ownerTokenA, {
    action: "resolve", request_id: requestId, outcome: "granted", vault_ref: "vault://suppliers/usdrop-api", notes: "keys issued",
  });
  assert.equal(granted.status, 200);
  assert.equal(granted.body.status, "granted");
  assert.equal(granted.body.vault_ref, "vault://suppliers/usdrop-api");
});
