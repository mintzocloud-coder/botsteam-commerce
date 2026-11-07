import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { setupTestDb, teardownTestDb, asOrg, hasDb, skipReason } from "../../../packages/commerce-core/src/db-setup.mjs";
import { createApiServer } from "./server.mjs";
import { createClient, ApiClientError } from "./sdk.mjs";
import { sha256Hex } from "./auth.mjs";
import { ROUTES } from "./router.mjs";

// Real-HTTP + real-Postgres tests for P1-11. SKIP loudly when no
// database is configured. The server starts on an ephemeral port
// and the tests call it through the SDK — the SDK is the first
// consumer of the contract, so a broken shape fails here first.
//   TEST_DATABASE_URL=postgresql://commerce_test:commerce_test@localhost:5432/commerce_test npm test

let ctx;
let api;
let client;
let orgA;
let orgB;
let storeA;
let variantA;
let variantB;
let draftVariantA;
let customerA;
let customerA2;
let customerB;
let ownerTokenA;
let customerTokenA;
let customerTokenA2;
let customerTokenB;
let ownerTokenB;
let budgetA;
let orderA;

async function rawToken() {
  return randomBytes(32).toString("hex");
}

test.before(async () => {
  if (!hasDb) return;
  ctx = await setupTestDb();
  api = createApiServer(ctx.app);
  const address = await api.listen(0);
  client = createClient(`http://127.0.0.1:${address.port}`);

  // Org A: store + 2 products (one active, one draft) + customer + owner.
  orgA = randomUUID();
  await asOrg(ctx.app, orgA, async (c) => {
    await c.query("INSERT INTO organizations (id, slug, name) VALUES ($1, $2, $3)", [orgA, "api-a", "API A Org"]);
    const { rows: [brand] } = await c.query("INSERT INTO brands (org_id, slug, name) VALUES ($1, $2, $3) RETURNING id", [orgA, "api-a-brand", "API A Brand"]);
    const { rows: [store] } = await c.query("INSERT INTO stores (org_id, brand_id, slug, name, default_currency) VALUES ($1, $2, $3, $4, 'INR') RETURNING id", [orgA, brand.id, "api-a-store", "API A Store"]);
    storeA = store.id;
    const { rows: [product] } = await c.query(
      "INSERT INTO products (store_id, slug, name, status) VALUES ($1, $2, $3, 'active') RETURNING id",
      [storeA, "widget", "Widget"],
    );
    const { rows: [variant] } = await c.query(
      "INSERT INTO product_variants (product_id, sku, price_minor, currency, status) VALUES ($1, $2, 1999, 'INR', 'active') RETURNING id",
      [product.id, "WIDGET-1"],
    );
    variantA = variant.id;
    const { rows: [product2] } = await c.query(
      "INSERT INTO products (store_id, slug, name, status) VALUES ($1, $2, $3, 'active') RETURNING id",
      [storeA, "gadget", "Gadget"],
    );
    const { rows: [variant2] } = await c.query(
      "INSERT INTO product_variants (product_id, sku, price_minor, currency, status) VALUES ($1, $2, 2999, 'INR', 'active') RETURNING id",
      [product2.id, "GADGET-1"],
    );
    variantB = variant2.id;
    const { rows: [draft] } = await c.query(
      "INSERT INTO products (store_id, slug, name, status) VALUES ($1, $2, $3, 'draft') RETURNING id",
      [storeA, "secret", "Secret Draft"],
    );
    const { rows: [draftVariant] } = await c.query(
      "INSERT INTO product_variants (product_id, sku, price_minor, currency, status) VALUES ($1, $2, 999, 'INR', 'draft') RETURNING id",
      [draft.id, "SECRET-1"],
    );
    draftVariantA = draftVariant.id;
    const { rows: [customer] } = await c.query(
      "INSERT INTO customers (org_id, email, name, status) VALUES ($1, $2, $3, 'active') RETURNING id",
      [orgA, "alice@example.test", "Alice"],
    );
    customerA = customer.id;
    const { rows: [customer2] } = await c.query(
      "INSERT INTO customers (org_id, email, name, status) VALUES ($1, $2, $3, 'active') RETURNING id",
      [orgA, "alice2@example.test", "Alice Two"],
    );
    customerA2 = customer2.id;
    const { rows: [member] } = await c.query(
      "INSERT INTO organization_members (org_id, user_id, role) VALUES ($1, $2, 'owner') RETURNING id",
      [orgA, randomUUID()],
    );
    // Budget + allow-policy for the control endpoints.
    const { rows: [budget] } = await c.query(
      "INSERT INTO budgets (org_id, scope, amount_minor, currency, period) VALUES ($1, 'ads', 100000, 'INR', 'all_time') RETURNING id",
      [orgA],
    );
    budgetA = budget.id;
    await c.query(
      "INSERT INTO policies (org_id, name, action, effect, priority, conditions) VALUES ($1, 'allow-small-purchases', 'supplier.purchase', 'allow', 1, $2::jsonb)",
      [orgA, JSON.stringify({ field: "amount_minor", op: "<=", value: 100000 })],
    );
    // An order for the customer, built through the real chain
    // (cart -> item -> quote -> checkout -> line -> order -> line).
    const { rows: [seedCart] } = await c.query(
      "INSERT INTO carts (store_id, session_token_hash, customer_id, currency, status, expires_at) VALUES ($1, $2, $3, 'INR', 'active', now() + interval '1 day') RETURNING id",
      [storeA, sha256Hex("seed-cart-token"), customerA],
    );
    await c.query(
      "INSERT INTO cart_items (cart_id, variant_id, quantity, unit_price_minor, currency) VALUES ($1, $2, 1, 1999, 'INR')",
      [seedCart.id, variantA],
    );
    const { rows: [quote] } = await c.query(
      "INSERT INTO price_quotes (variant_id, unit_price_minor, currency, valid_until) VALUES ($1, 1999, 'INR', now() + interval '15 minutes') RETURNING id",
      [variantA],
    );
    const { rows: [checkout] } = await c.query(
      "INSERT INTO checkout_sessions (cart_id, currency, status, expires_at) VALUES ($1, 'INR', 'created', now() + interval '1 hour') RETURNING id",
      [seedCart.id],
    );
    await c.query(
      "INSERT INTO checkout_lines (checkout_id, variant_id, quote_id, quantity, unit_price_minor, currency) VALUES ($1, $2, $3, 1, 1999, 'INR')",
      [checkout.id, variantA, quote.id],
    );
    const { rows: [order] } = await c.query(
      "INSERT INTO merchant_orders (store_id, checkout_id, order_number, status, total_minor, currency, customer_id) VALUES ($1, $2, 'A-1', 'placed', 1999, 'INR', $3) RETURNING id",
      [storeA, checkout.id, customerA],
    );
    orderA = order.id;
    await c.query(
      "INSERT INTO merchant_order_lines (order_id, variant_id, quote_id, quantity, unit_price_minor, currency) VALUES ($1, $2, $3, 1, 1999, 'INR')",
      [orderA, variantA, quote.id],
    );
    // Tokens (raw tokens live only in this test process).
    customerTokenA = await rawToken();
    customerTokenA2 = await rawToken();
    ownerTokenA = await rawToken();
    await c.query(
      "INSERT INTO customer_sessions (org_id, customer_id, store_id, session_token_hash, expires_at) VALUES ($1, $2, $3, $4, now() + interval '1 day')",
      [orgA, customerA, storeA, sha256Hex(customerTokenA)],
    );
    await c.query(
      "INSERT INTO customer_sessions (org_id, customer_id, store_id, session_token_hash, expires_at) VALUES ($1, $2, $3, $4, now() + interval '1 day')",
      [orgA, customerA2, storeA, sha256Hex(customerTokenA2)],
    );
    await c.query(
      "INSERT INTO owner_sessions (org_id, member_id, session_token_hash, expires_at) VALUES ($1, $2, $3, now() + interval '1 day')",
      [orgA, member.id, sha256Hex(ownerTokenA)],
    );
  });

  // Org B: a second tenant for isolation checks.
  orgB = randomUUID();
  await asOrg(ctx.app, orgB, async (c) => {
    await c.query("INSERT INTO organizations (id, slug, name) VALUES ($1, $2, $3)", [orgB, "api-b", "API B Org"]);
    const { rows: [brand] } = await c.query("INSERT INTO brands (org_id, slug, name) VALUES ($1, $2, $3) RETURNING id", [orgB, "api-b-brand", "API B Brand"]);
    const { rows: [store] } = await c.query("INSERT INTO stores (org_id, brand_id, slug, name, default_currency) VALUES ($1, $2, $3, $4, 'INR') RETURNING id", [orgB, brand.id, "api-b-store", "API B Store"]);
    const { rows: [customer] } = await c.query(
      "INSERT INTO customers (org_id, email, name, status) VALUES ($1, $2, $3, 'active') RETURNING id",
      [orgB, "bob@example.test", "Bob"],
    );
    customerB = customer.id;
    const { rows: [member] } = await c.query(
      "INSERT INTO organization_members (org_id, user_id, role) VALUES ($1, $2, 'owner') RETURNING id",
      [orgB, randomUUID()],
    );
    customerTokenB = await rawToken();
    ownerTokenB = await rawToken();
    await c.query(
      "INSERT INTO customer_sessions (org_id, customer_id, store_id, session_token_hash, expires_at) VALUES ($1, $2, $3, $4, now() + interval '1 day')",
      [orgB, customerB, store.id, sha256Hex(customerTokenB)],
    );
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

async function expectError(promise, status, code) {
  await assert.rejects(promise, (err) => {
    assert.ok(err instanceof ApiClientError, `expected ApiClientError, got ${err}`);
    assert.equal(err.status, status, `status for ${code}`);
    assert.equal(err.code, code, `code for ${code}`);
    return true;
  });
}

test("p1-11: health reports ok with a live database", { skip: !hasDb && skipReason }, async () => {
  const result = await client.health();
  assert.deepEqual(result, { status: "ok", db: "ok" });
});

test("p1-11: OpenAPI contract — every router route is documented and vice versa", { skip: !hasDb && skipReason }, () => {
  const dir = dirname(fileURLToPath(import.meta.url));
  const doc = JSON.parse(readFileSync(join(dir, "..", "openapi.json"), "utf8"));
  assert.equal(doc.openapi, "3.1.0");
  const docRoutes = new Set();
  for (const [path, methods] of Object.entries(doc.paths)) {
    // OpenAPI writes {param}; the router writes :param — normalize.
    const normalized = path.replace(/\{(\w+)\}/g, ":$1");
    for (const method of Object.keys(methods)) docRoutes.add(`${method.toUpperCase()} ${normalized}`);
  }
  const routerRoutes = new Set(ROUTES.map((r) => `${r.method} ${r.path}`));
  assert.deepEqual([...routerRoutes].sort(), [...docRoutes].sort(), "router and OpenAPI must agree exactly");
});

test("p1-11: auth — missing and unknown tokens are 401; customers see active products only", { skip: !hasDb && skipReason }, async () => {
  await expectError(client.listProducts(undefined, storeA), 401, "unauthenticated");
  await expectError(client.listProducts("not-a-real-token", storeA), 401, "unauthenticated");
  const asCustomer = await client.listProducts(customerTokenA, storeA);
  assert.equal(asCustomer.products.length, 2, "customers see the 2 active products, not the draft");
  assert.ok(asCustomer.products.every((p) => p.status === "active"));
  const asOwner = await client.listProducts(ownerTokenA, storeA);
  assert.equal(asOwner.products.length, 3, "owners see the draft product too");
  const widget = asCustomer.products.find((p) => p.slug === "widget");
  assert.deepEqual(widget.variants, [{ id: variantA, sku: "WIDGET-1", price_minor: 1999, currency: "INR" }]);
  // Pagination is enforced.
  await expectError(client.listProducts(customerTokenA, storeA, { limit: 500 }), 400, "validation_error");
});

test("p1-11: cart flow — prices come from the database, checkout total is trigger-maintained", { skip: !hasDb && skipReason }, async () => {
  const created = await client.createCart(customerTokenA, { store_id: storeA, currency: "INR" });
  const cartId = created.cart.cart_id;
  assert.equal(created.items.length, 0);
  assert.equal(created.cart.customer_id, customerA, "the cart belongs to the caller");
  // The client never sends a price — the API prices from the variant.
  const item = await client.addItem(customerTokenA, cartId, { variant_id: variantA, quantity: 2 });
  assert.equal(item.unit_price_minor, 1999);
  assert.equal(item.sku, "WIDGET-1");
  await expectError(client.addItem(customerTokenA, cartId, { variant_id: variantA, quantity: 1 }), 409, "conflict");
  const cart = await client.getCart(customerTokenA, cartId);
  assert.equal(cart.items.length, 1);
  assert.equal(cart.items[0].quantity, 2);
  const checkout = await client.checkout(customerTokenA, cartId);
  assert.equal(checkout.total_minor, 3998, "2 x 1999, computed by the database trigger");
  assert.equal(checkout.status, "created");
  // A cart with a checkout session cannot open a second one.
  await expectError(client.checkout(customerTokenA, cartId), 409, "checkout_exists");
});

test("p1-11: isolation — other orgs get 404s, other customers get 403s", { skip: !hasDb && skipReason }, async () => {
  await expectError(client.listProducts(customerTokenB, storeA), 404, "not_found");
  await expectError(client.getOrder(ownerTokenB, orderA), 404, "not_found");
  const created = await client.createCart(customerTokenA, { store_id: storeA, currency: "INR" });
  // Cross-org: RLS hides the row entirely — 404, not 403 (no leak).
  await expectError(client.getCart(customerTokenB, created.cart.cart_id), 404, "not_found");
  // Same org, different customer: the row is visible, the owner is not — 403.
  await expectError(client.getCart(customerTokenA2, created.cart.cart_id), 403, "forbidden");
  await expectError(client.getOrder(customerTokenB, orderA), 404, "not_found");
  await expectError(client.getOrder(customerTokenA2, orderA), 403, "forbidden");
});

test("p1-11: orders + me — a customer reads her own order and record", { skip: !hasDb && skipReason }, async () => {
  const result = await client.getOrder(customerTokenA, orderA);
  assert.equal(result.order.order_number, "A-1");
  assert.equal(result.order.total_minor, 1999);
  assert.equal(result.lines.length, 1);
  assert.equal(result.lines[0].line_total_minor, 1999);
  const me = await client.me(customerTokenA);
  assert.equal(me.email, "alice@example.test");
  await expectError(client.me(ownerTokenA), 403, "forbidden");
});

test("p1-11: control — policy evaluate, budget reserve, kill switch brake", { skip: !hasDb && skipReason }, async () => {
  // Customers cannot touch controls.
  await expectError(client.evaluatePolicy(customerTokenA, { action: "supplier.purchase", context: { amount_minor: 5000 } }), 403, "forbidden");
  const allowed = await client.evaluatePolicy(ownerTokenA, { action: "supplier.purchase", context: { amount_minor: 5000 } });
  assert.equal(allowed.decision, "allow");
  const reserved = await client.reserveBudget(ownerTokenA, budgetA, {
    reference_type: "supplier_purchase",
    reference_id: randomUUID(),
    amount_minor: 10000,
    expires_at: new Date(Date.now() + 3600_000).toISOString(),
  });
  assert.equal(reserved.available_minor, 90000, "100000 - 10000 held");
  await expectError(
    client.reserveBudget(ownerTokenA, budgetA, {
      reference_type: "supplier_purchase",
      reference_id: randomUUID(),
      amount_minor: 100000,
      expires_at: new Date(Date.now() + 3600_000).toISOString(),
    }),
    409,
    "insufficient_budget",
  );
  // The brake, global scope: 'all' stops both reserve and policy.
  const engaged = await client.engageKillSwitch(ownerTokenA, { scope: "all", reason: "test brake" });
  await expectError(client.engageKillSwitch(ownerTokenA, { scope: "all", reason: "again" }), 409, "conflict");
  await expectError(
    client.reserveBudget(ownerTokenA, budgetA, {
      reference_type: "supplier_purchase",
      reference_id: randomUUID(),
      amount_minor: 1000,
      expires_at: new Date(Date.now() + 3600_000).toISOString(),
    }),
    409,
    "kill_switch_active",
  );
  const denied = await client.evaluatePolicy(ownerTokenA, { action: "supplier.purchase", context: { amount_minor: 5000 } });
  assert.equal(denied.decision, "deny");
  assert.match(denied.reason, /kill switch active: all/);
  const released = await client.releaseKillSwitch(ownerTokenA, engaged.switch_id);
  assert.equal(released.released, true);
  await expectError(client.releaseKillSwitch(ownerTokenA, engaged.switch_id), 409, "conflict");
  const allowedAgain = await client.evaluatePolicy(ownerTokenA, { action: "supplier.purchase", context: { amount_minor: 5000 } });
  assert.equal(allowedAgain.decision, "allow");
  // The brake, action scope: engaging the action's own scope denies
  // that action but leaves other scopes (the 'ads' budget) alone.
  const scoped = await client.engageKillSwitch(ownerTokenA, { scope: "supplier.purchase", reason: "test action scope" });
  const scopedDenied = await client.evaluatePolicy(ownerTokenA, { action: "supplier.purchase", context: { amount_minor: 5000 } });
  assert.equal(scopedDenied.decision, "deny");
  assert.match(scopedDenied.reason, /kill switch active: supplier\.purchase/);
  const stillWorks = await client.reserveBudget(ownerTokenA, budgetA, {
    reference_type: "supplier_purchase",
    reference_id: randomUUID(),
    amount_minor: 1000,
    expires_at: new Date(Date.now() + 3600_000).toISOString(),
  });
  assert.equal(stillWorks.available_minor, 89000, "the 'ads' budget is unaffected by the action-scoped switch");
  await client.releaseKillSwitch(ownerTokenA, scoped.switch_id);
});

test("p1-11: validation — bad bodies and ids are 400s, not 500s", { skip: !hasDb && skipReason }, async () => {
  await expectError(client.createCart(customerTokenA, { store_id: storeA, currency: "IN" }), 400, "validation_error");
  await expectError(client.getCart(customerTokenA, "not-a-uuid"), 400, "validation_error");
  const created = await client.createCart(customerTokenA, { store_id: storeA, currency: "INR" });
  await expectError(client.addItem(customerTokenA, created.cart.cart_id, { variant_id: variantA, quantity: 0 }), 400, "validation_error");
  const itemB = await client.addItem(customerTokenA, created.cart.cart_id, { variant_id: variantB, quantity: 1 });
  assert.equal(itemB.unit_price_minor, 2999, "a different variant of the same store adds fine");
});

test("p1-12: trace — the server echoes X-Trace-Id and records a span per call", { skip: !hasDb && skipReason }, async () => {
  const traceId = "trace-test-products-1";
  await client.listProducts(customerTokenA, storeA, { traceId });
  const span = await asOrg(ctx.app, orgA, async (c) => {
    const { rows } = await c.query("SELECT * FROM trace_events WHERE trace_id = $1", [traceId]);
    return rows[0];
  });
  assert.ok(span, "a span was recorded");
  assert.equal(span.service, "api");
  assert.equal(span.operation, "GET /v1/stores/:storeId/products");
  assert.equal(span.status, "ok");
  assert.equal(span.error_code, null);
  assert.ok(span.duration_ms >= 0, "duration is generated");
  // The trace ID is echoed on the response header.
  const res = await fetch(`http://127.0.0.1:${api.server.address().port}/v1/stores/${storeA}/products`, {
    headers: { authorization: `Bearer ${customerTokenA}`, "x-trace-id": traceId },
  });
  assert.equal(res.headers.get("x-trace-id"), traceId);
  // A call without a trace ID gets one minted.
  const minted = await fetch(`http://127.0.0.1:${api.server.address().port}/health`);
  assert.match(minted.headers.get("x-trace-id"), /^[0-9a-f-]{36}$/i);
});

test("p1-12: trace — errors are recorded with their code", { skip: !hasDb && skipReason }, async () => {
  const traceId = "trace-test-error-1";
  const created = await client.createCart(customerTokenA, { store_id: storeA, currency: "INR" });
  const cartId = created.cart.cart_id;
  await client.addItem(customerTokenA, cartId, { variant_id: variantA, quantity: 1 });
  await expectError(
    client.addItem(customerTokenA, cartId, { variant_id: variantA, quantity: 1 }, { traceId }),
    409,
    "conflict",
  );
  const span = await asOrg(ctx.app, orgA, async (c) => {
    const { rows } = await c.query("SELECT * FROM trace_events WHERE trace_id = $1 ORDER BY created_at DESC LIMIT 1", [traceId]);
    return rows[0];
  });
  assert.ok(span, "the failed call left a span");
  assert.equal(span.operation, "POST /v1/carts/:cartId/items");
  assert.equal(span.status, "error");
  assert.equal(span.error_code, "conflict");
});

test("p1-12: trace — control actions write audit rows stamped with the trace", { skip: !hasDb && skipReason }, async () => {
  const traceId = "trace-test-audit-1";
  const engaged = await client.engageKillSwitch(ownerTokenA, { scope: "trace-audit", reason: "trace link test" }, { traceId });
  const audit = await asOrg(ctx.app, orgA, async (c) => {
    const { rows } = await c.query("SELECT * FROM audit_events WHERE trace_id = $1", [traceId]);
    return rows[0];
  });
  assert.ok(audit, "an audit row was written");
  assert.equal(audit.entity_type, "kill_switch");
  assert.equal(audit.entity_id, engaged.switch_id);
  assert.equal(audit.action, "engage");
  assert.equal(audit.actor_type, "owner");
  // The same trace also has its span — one ID tells the whole story.
  const spans = await asOrg(ctx.app, orgA, async (c) => {
    const { rows } = await c.query("SELECT COUNT(*)::int AS n FROM trace_events WHERE trace_id = $1", [traceId]);
    return rows[0].n;
  });
  assert.equal(spans, 1);
  await client.releaseKillSwitch(ownerTokenA, engaged.switch_id);
});

test("p1-11: owner_sessions — RLS enabled but NOT forced by design; expired tokens resolve to nothing", { skip: !hasDb && skipReason }, async () => {
  const { rows } = await ctx.app.query(
    "SELECT relrowsecurity, relforcerowsecurity FROM pg_class WHERE relkind = 'r' AND relname = 'owner_sessions'",
  );
  assert.equal(rows[0].relrowsecurity, true, "RLS enabled");
  assert.equal(rows[0].relforcerowsecurity, false, "NOT forced — the SECURITY DEFINER resolver needs the owner bypass");
  // Expire a session by moving its expiry into the past (the BEFORE
  // INSERT trigger blocks creating one already expired).
  const token = await rawToken();
  await asOrg(ctx.app, orgA, async (c) => {
    const { rows: [m] } = await c.query("SELECT id FROM organization_members WHERE org_id = $1 LIMIT 1", [orgA]);
    await c.query(
      "INSERT INTO owner_sessions (org_id, member_id, session_token_hash, expires_at) VALUES ($1, $2, $3, now() + interval '1 hour')",
      [orgA, m.id, sha256Hex(token)],
    );
  });
  await ctx.owner.query("UPDATE owner_sessions SET expires_at = now() - interval '1 minute' WHERE session_token_hash = $1", [sha256Hex(token)]);
  const resolved = await ctx.app.query("SELECT * FROM resolve_owner_session($1)", [sha256Hex(token)]);
  assert.equal(resolved.rows.length, 0, "expired owner sessions resolve to nothing");
  await expectError(client.listProducts(token, storeA), 401, "unauthenticated");
});

let wizardStoreId;

test("p2-09: wizard creates brand+store+domain+theme+draft pages in one call", { skip: !hasDb && skipReason }, async () => {
  const created = await client.createStore(ownerTokenA, {
    brand_name: "Wizard Brand",
    slug: "wizard-store",
    name: "Wizard Store",
    default_currency: "INR",
    hostname: "Wizard-Store.Example.TEST.",
  });
  assert.equal(created.store.status, "draft");
  assert.equal(created.store.brand_name, "Wizard Brand");
  assert.equal(created.store.domains.length, 1);
  assert.equal(created.store.domains[0].hostname, "wizard-store.example.test");
  assert.equal(created.store.domains[0].is_primary, true);
  assert.equal(created.store.domains[0].verified_at, null);
  assert.equal(created.store.theme, "Default");
  assert.deepEqual(created.store.pages.map((p) => p.slug).sort(), ["faq", "home", "privacy", "returns", "terms"]);
  assert.ok(created.store.pages.every((p) => p.status === "draft"));
  assert.equal(created.preview_url, `/preview/${created.store.id}`);
  wizardStoreId = created.store.id;
  const detail = await client.getStore(ownerTokenA, wizardStoreId);
  assert.equal(detail.slug, "wizard-store");
  assert.equal(detail.products, 0);
  assert.equal(detail.orders, 0);
});

test("p2-09: wizard rejects duplicate slugs, bad brand input and unknown brands", { skip: !hasDb && skipReason }, async () => {
  await expectError(client.createStore(ownerTokenA, { brand_name: "Other", slug: "wizard-store", name: "Dup", default_currency: "INR" }), 409, "store_slug_taken");
  await expectError(client.createStore(ownerTokenA, { slug: "no-brand", name: "No Brand", default_currency: "INR" }), 400, "validation_error");
  await expectError(client.createStore(ownerTokenA, { brand_id: randomUUID(), brand_name: "Both", slug: "both", name: "Both", default_currency: "INR" }), 400, "validation_error");
  await expectError(client.createStore(ownerTokenA, { brand_id: randomUUID(), slug: "ghost", name: "Ghost", default_currency: "INR" }), 404, "not_found");
  await expectError(client.createStore(ownerTokenA, { brand_name: "Wizard Brand", slug: "wizard-2", name: "W2", default_currency: "INR" }), 409, "brand_slug_taken");
});

test("p2-09: registry lists only the caller's org; cross-org detail is a 404; customers are forbidden", { skip: !hasDb && skipReason }, async () => {
  const mine = await client.listStores(ownerTokenA);
  assert.equal(mine.stores.length, 2, "org A has its seeded store plus the wizard store");
  assert.ok(mine.stores.every((s) => ["api-a-store", "wizard-store"].includes(s.slug)));
  const seed = mine.stores.find((s) => s.slug === "api-a-store");
  assert.equal(seed.domains, 0);
  assert.equal(seed.products, 3, "seeded store has 2 active products + 1 draft");
  const theirs = await client.listStores(ownerTokenB);
  assert.equal(theirs.stores.length, 1);
  assert.equal(theirs.stores[0].slug, "api-b-store");
  await expectError(client.getStore(ownerTokenA, theirs.stores[0].id), 404, "not_found");
  await expectError(client.listStores(customerTokenA), 403, "forbidden");
  await expectError(client.createStore(customerTokenA, { brand_name: "X", slug: "x", name: "X", default_currency: "INR" }), 403, "forbidden");
});

test("p2-09: add domain — primary moves, duplicates are 409s", { skip: !hasDb && skipReason }, async () => {
  const added = await client.addDomain(ownerTokenA, wizardStoreId, { hostname: "Second.Example.TEST", is_primary: true });
  assert.equal(added.hostname, "second.example.test");
  assert.equal(added.is_primary, true);
  assert.equal(added.verified_at, null);
  const detail = await client.getStore(ownerTokenA, wizardStoreId);
  assert.equal(detail.domains.length, 2);
  assert.equal(detail.domains.filter((d) => d.is_primary).length, 1);
  assert.equal(detail.domains.find((d) => d.is_primary).hostname, "second.example.test");
  await expectError(client.addDomain(ownerTokenA, wizardStoreId, { hostname: "second.example.test" }), 409, "hostname_taken");
  const bStores = await client.listStores(ownerTokenB);
  await expectError(client.addDomain(ownerTokenA, bStores.stores[0].id, { hostname: "other.example.test" }), 404, "not_found");
});

test("p2-10: redirects — create, list, duplicate 409, same-path 400, cross-org 404, customer 403", { skip: !hasDb && skipReason }, async () => {
  const created = await client.createRedirect(ownerTokenA, storeA, {
    source_path: "/old-widget",
    target_path: "/products/widget",
    status_code: 301,
  });
  assert.equal(created.source_path, "/old-widget");
  assert.equal(created.target_path, "/products/widget");
  assert.equal(created.status_code, 301);
  const listed = await client.listRedirects(ownerTokenA, storeA);
  assert.equal(listed.redirects.length, 1);
  assert.equal(listed.redirects[0].id, created.id);
  await expectError(
    client.createRedirect(ownerTokenA, storeA, { source_path: "/old-widget", target_path: "/shop" }),
    409,
    "redirect_exists",
  );
  await expectError(
    client.createRedirect(ownerTokenA, storeA, { source_path: "/loop", target_path: "/loop" }),
    400,
    "validation_error",
  );
  await expectError(client.listRedirects(ownerTokenB, storeA), 404, "not_found");
  await expectError(client.createRedirect(ownerTokenB, storeA, { source_path: "/x", target_path: "/y" }), 404, "not_found");
  await expectError(client.listRedirects(customerTokenA, storeA), 403, "forbidden");
});

test("p3-02: pricing rules — create, list, delete, duplicate 409, currency 400, cross-org 404, customer 403", { skip: !hasDb && skipReason }, async () => {
  // Store A is INR: a USD shipping rule is a currency mismatch.
  await expectError(
    client.createShippingRule(ownerTokenA, storeA, { country: "IN", rate_minor: 499, currency: "USD" }),
    400,
    "validation_error",
  );
  const ship = await client.createShippingRule(ownerTokenA, storeA, { country: "IN", rate_minor: 499, currency: "INR" });
  assert.equal(ship.country, "IN");
  assert.equal(ship.rate_minor, 499);
  assert.equal(ship.free_above_minor, null);
  const tax = await client.createTaxRule(ownerTokenA, storeA, { country: "IN", name: "GST", rate_bps: 1800 });
  assert.equal(tax.name, "GST");
  assert.equal(tax.rate_bps, 1800);
  assert.equal(tax.inclusive, false);
  const ships = await client.listShippingRules(ownerTokenA, storeA);
  assert.equal(ships.shipping_rules.length, 1);
  assert.equal(ships.shipping_rules[0].id, ship.id);
  const taxes = await client.listTaxRules(ownerTokenA, storeA);
  assert.equal(taxes.tax_rules.length, 1);
  assert.equal(taxes.tax_rules[0].id, tax.id);
  await expectError(
    client.createShippingRule(ownerTokenA, storeA, { country: "IN", rate_minor: 100, currency: "INR" }),
    409,
    "rule_exists",
  );
  await expectError(
    client.createTaxRule(ownerTokenA, storeA, { country: "IN", name: "VAT", rate_bps: 2000 }),
    409,
    "rule_exists",
  );
  await expectError(
    client.createShippingRule(ownerTokenA, storeA, { country: "ind", rate_minor: 100, currency: "INR" }),
    400,
    "validation_error",
  );
  await expectError(client.listShippingRules(ownerTokenB, storeA), 404, "not_found");
  await expectError(client.createTaxRule(ownerTokenB, storeA, { country: "US", name: "GST", rate_bps: 1800 }), 404, "not_found");
  await expectError(client.listTaxRules(customerTokenA, storeA), 403, "forbidden");
  const deletedShip = await client.deleteShippingRule(ownerTokenA, storeA, "IN");
  assert.equal(deletedShip.id, ship.id);
  await expectError(client.deleteShippingRule(ownerTokenA, storeA, "IN"), 404, "not_found");
  const deletedTax = await client.deleteTaxRule(ownerTokenA, storeA, "IN");
  assert.equal(deletedTax.id, tax.id);
  await expectError(client.deleteTaxRule(ownerTokenA, storeA, "IN"), 404, "not_found");
});

const REVISION_TOKENS = {
  colors: { background: "#ffffff", surface: "#f7f7f7", text: "#1a1a1a", muted: "#6b7280", primary: "#111827", accent: "#2563eb" },
  fonts: { body: "system-ui, sans-serif", heading: "Georgia, serif" },
  spacing: { radius: "8px", containerMaxWidth: 1200 },
};

async function seedRevisionContent() {
  await asOrg(ctx.app, orgA, async (c) => {
    await c.query("INSERT INTO themes (org_id, store_id, name, tokens, is_active) VALUES ($1, $2, 'Light', $3::jsonb, true)", [
      orgA,
      storeA,
      JSON.stringify(REVISION_TOKENS),
    ]);
    const { rows: [page] } = await c.query(
      "INSERT INTO pages (org_id, store_id, slug, title, status) VALUES ($1, $2, 'about', 'About v1', 'published') RETURNING id",
      [orgA, storeA],
    );
    await c.query(
      "INSERT INTO page_blocks (org_id, page_id, type, position, settings) VALUES ($1, $2, 'text', 0, $3::jsonb)",
      [orgA, page.id, JSON.stringify({ type: "text", body: "Hello v1.", align: "left" })],
    );
  });
}

async function liveAboutTitle() {
  return asOrg(ctx.app, orgA, async (c) => {
    const { rows: [row] } = await c.query("SELECT title FROM pages WHERE store_id = $1 AND slug = 'about'", [storeA]);
    return row?.title;
  });
}

async function setLiveAboutTitle(title) {
  await asOrg(ctx.app, orgA, async (c) => {
    await c.query("UPDATE pages SET title = $1 WHERE store_id = $2 AND slug = 'about'", [title, storeA]);
  });
}

test("p2-11: revisions — snapshot, publish restores, rollback creates a new published revision", { skip: !hasDb && skipReason }, async () => {
  await seedRevisionContent();
  const r1 = await client.createRevision(ownerTokenA, storeA, { note: "v1" });
  assert.equal(r1.revision_number, 1);
  assert.equal(r1.status, "draft");
  assert.equal(r1.note, "v1");
  assert.equal(r1.snapshot.pages.find((p) => p.slug === "about").title, "About v1");
  assert.equal(r1.snapshot.pages.find((p) => p.slug === "about").blocks[0].settings.body, "Hello v1.");
  assert.equal(r1.snapshot.themes.find((t) => t.name === "Light").isActive, true);

  await setLiveAboutTitle("About v2");
  assert.equal(await liveAboutTitle(), "About v2");
  const published1 = await client.publishRevision(ownerTokenA, storeA, r1.id);
  assert.equal(published1.status, "published");
  assert.ok(published1.published_at);
  assert.equal(await liveAboutTitle(), "About v1");

  const r2 = await client.createRevision(ownerTokenA, storeA, { note: "v2" });
  assert.equal(r2.revision_number, 2);
  await setLiveAboutTitle("About v3");
  const published2 = await client.publishRevision(ownerTokenA, storeA, r2.id);
  assert.equal(published2.status, "published");
  assert.equal(await liveAboutTitle(), "About v1");
  const listed = await client.listRevisions(ownerTokenA, storeA);
  assert.deepEqual(listed.revisions.map((r) => [r.revision_number, r.status]), [[1, "superseded"], [2, "published"]]);
  await expectError(client.publishRevision(ownerTokenA, storeA, r2.id), 409, "revision_not_draft");

  await setLiveAboutTitle("About v3");
  const rolled = await client.rollbackRevision(ownerTokenA, storeA, r1.id);
  assert.equal(rolled.revision_number, 3);
  assert.equal(rolled.status, "published");
  assert.equal(rolled.note, "Rollback to revision 1");
  assert.equal(await liveAboutTitle(), "About v1");
  const listed2 = await client.listRevisions(ownerTokenA, storeA);
  assert.deepEqual(listed2.revisions.map((r) => [r.revision_number, r.status]), [[1, "superseded"], [2, "superseded"], [3, "published"]]);

  const detail = await client.getRevision(ownerTokenA, storeA, r1.id);
  assert.equal(detail.snapshot.pages.find((p) => p.slug === "about").title, "About v1");

  const r4 = await client.createRevision(ownerTokenA, storeA, {});
  await expectError(client.rollbackRevision(ownerTokenA, storeA, r4.id), 409, "revision_not_rollbackable");
  await expectError(client.listRevisions(ownerTokenB, storeA), 404, "not_found");
  await expectError(client.listRevisions(customerTokenA, storeA), 403, "forbidden");
});

test("p2-11: flags — upsert, list, bad key, cross-org 404, customer 403", { skip: !hasDb && skipReason }, async () => {
  const off = await client.setFlag(ownerTokenA, storeA, "contact-form", { enabled: false });
  assert.equal(off.key, "contact-form");
  assert.equal(off.enabled, false);
  const listed = await client.listFlags(ownerTokenA, storeA);
  assert.equal(listed.flags.length, 1);
  const on = await client.setFlag(ownerTokenA, storeA, "contact-form", { enabled: true });
  assert.equal(on.id, off.id);
  assert.equal(on.enabled, true);
  await expectError(client.setFlag(ownerTokenA, storeA, "Bad Key", { enabled: true }), 400, "validation_error");
  await expectError(client.listFlags(ownerTokenB, storeA), 404, "not_found");
  await expectError(client.listFlags(customerTokenA, storeA), 403, "forbidden");
});

test("p2-12: pages — publish and unpublish drive the page machine; wrong state 409; cross-org 404; customer 403", { skip: !hasDb && skipReason }, async () => {
  // A fresh draft page of this test's own: the revisions test
  // above leaves the seeded 'about' page published.
  const { rows: [page] } = await asOrg(ctx.app, orgA, async (c) => c.query(
    "INSERT INTO pages (org_id, store_id, slug, title, status) VALUES ($1, $2, 'page-publish-test', 'Publish Test', 'draft') RETURNING id",
    [orgA, storeA],
  ));
  assert.ok(page, "draft page seeded");
  const published = await client.publishPage(ownerTokenA, storeA, page.id);
  assert.equal(published.slug, "page-publish-test");
  assert.equal(published.status, "published");
  await expectError(client.publishPage(ownerTokenA, storeA, page.id), 409, "page_not_draft");
  const draft = await client.unpublishPage(ownerTokenA, storeA, page.id);
  assert.equal(draft.status, "draft");
  await expectError(client.unpublishPage(ownerTokenA, storeA, page.id), 409, "page_not_published");
  await expectError(client.publishPage(ownerTokenB, storeA, page.id), 404, "not_found");
  await expectError(client.publishPage(customerTokenA, storeA, page.id), 403, "forbidden");
  await expectError(client.publishPage(ownerTokenA, storeA, randomUUID()), 404, "not_found");
});
