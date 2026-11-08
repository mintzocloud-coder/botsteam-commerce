// @botsteam-commerce/commerce-core — AP2 / A2A / MCP protocol tests.
import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID, createHash } from "node:crypto";
import { setupTestDb, teardownTestDb, asOrg, hasDb, skipReason } from "./db-setup.mjs";
import { registerSupplier } from "./supplier-capabilities.mjs";
import { priceCheckout } from "./pricing.mjs";
import {
  createAgentSession, authorizeAgentSession, createCheckoutSession, getCheckoutSession,
  issueDelegatedToken, verifyDelegatedToken, listDelegatedTokens,
} from "./agentic.mjs";
import {
  AGENTIC_PROTOCOLS, A2A_TASKS, MCP_TOOLS,
  enableProtocol, disableProtocol, setProtocolStatus, getProtocolStatus, requireProtocolEnabled,
  createAp2PaymentAuthorisation, confirmAp2Payment,
  createA2aTask, sendA2aMessage, executeA2aTask, completeA2aTask, failA2aTask,
  listMcpTools, handleMcpToolCall,
  getProtocolSession, listProtocolSessions, listProtocolEvents,
} from "./agentic-protocols.mjs";

let setupCtx;
test.before(async () => { setupCtx = await setupTestDb(); });
test.after(async () => { await teardownTestDb(setupCtx); });

// Seed mirrors agentic.test.mjs: one org, one brand, two stores,
// V1 tees 1999 (cost 1000, stock 10), V2 mugs 999 (cost 400,
// untracked), V3-low caps 900 (cost 1000 — below its floor).
async function seed(orgId, slug) {
  return asOrg(setupCtx.app, orgId, async (c) => {
    await c.query("INSERT INTO organizations (id, slug, name) VALUES ($1, $2, $3)", [orgId, slug, `${slug} Org`]);
    const { rows: [brand] } = await c.query("INSERT INTO brands (org_id, slug, name) VALUES ($1, $2, $3) RETURNING id", [orgId, `${slug}-brand`, `${slug} Brand`]);
    const stores = {};
    for (const key of ["a", "b"]) {
      const { rows: [store] } = await c.query(
        "INSERT INTO stores (org_id, brand_id, slug, name, default_currency, default_country) VALUES ($1, $2, $3, $4, 'USD', 'US') RETURNING id",
        [orgId, brand.id, `${slug}-store-${key}`, `${slug} Store ${key.toUpperCase()}`],
      );
      stores[key] = store;
    }
    const { rows: [customer] } = await c.query("INSERT INTO customers (org_id, email, name) VALUES ($1, $2, $3) RETURNING id", [orgId, `${slug}@example.test`, `${slug} Customer`]);
    const supplier = await registerSupplier(c, orgId, { name: `${slug} Supplier`, adapter: "test" });
    const variants = {};
    for (const [key, storeKey, price, cost, lead] of [
      ["v1", "a", 1999, 1000, 5], ["v2", "a", 999, 400, 3], ["v3low", "a", 900, 1000, 5],
      ["w1", "b", 2999, 1000, 5],
    ]) {
      const { rows: [product] } = await c.query(
        "INSERT INTO products (store_id, brand_id, slug, name, status) VALUES ($1, $2, $3, $4, 'active') RETURNING id",
        [stores[storeKey].id, brand.id, `${slug}-${key}`, `${slug} ${key.toUpperCase()}`],
      );
      const { rows: [variant] } = await c.query(
        "INSERT INTO product_variants (product_id, sku, price_minor, currency, status) VALUES ($1, $2, $3, 'USD', 'active') RETURNING id",
        [product.id, `${slug}-${key.toUpperCase()}`, price],
      );
      variants[key] = { product, variant, price };
      const { rows: [sp] } = await c.query("INSERT INTO supplier_products (supplier_id, supplier_sku, title) VALUES ($1, $2, $3) RETURNING id", [supplier.id, `${slug}-${key.toUpperCase()}`, `${slug} ${key}`]);
      await c.query("INSERT INTO supplier_offers (variant_id, supplier_product_id, cost_minor, currency, lead_time_days, is_primary) VALUES ($1, $2, $3, 'USD', $4, true)", [variant.id, sp.id, cost, lead]);
    }
    await c.query("INSERT INTO inventory_records (org_id, variant_id, location_id, supplier_id, available_quantity, reserved_quantity) VALUES ($1, $2, 'default', $3, 10, 0)", [orgId, variants.v1.variant.id, supplier.id]);
    for (const key of ["a", "b"]) {
      await c.query("INSERT INTO shipping_rules (org_id, store_id, country, rate_minor, currency) VALUES ($1, $2, 'US', 499, 'USD') ON CONFLICT DO NOTHING", [orgId, stores[key].id]);
      await c.query("INSERT INTO tax_rules (org_id, store_id, country, name, rate_bps, inclusive) VALUES ($1, $2, 'US', 'US Sales Tax', 1000, false) ON CONFLICT DO NOTHING", [orgId, stores[key].id]);
    }
    await c.query(
      "INSERT INTO collections (org_id, store_id, kind, slug, title, status) VALUES ($1, $2, 'collection', 'featured', 'Featured', 'published')",
      [orgId, stores.a.id],
    );
    return { stores, brand, variants, supplier, customer };
  });
}

async function authorizedSession(orgId, storeId, channel = "acp") {
  return asOrg(setupCtx.app, orgId, async (c) => {
    const session = await createAgentSession(c, orgId, {
      storeId, channel,
      agentId: channel === "acp" ? "chatgpt-agent-1" : null,
      agentProfileUrl: channel === "ucp" ? "https://agent.example.test/profile" : null,
    });
    const { rows: [customer] } = await c.query("SELECT id FROM customers WHERE org_id = $1 LIMIT 1", [orgId]);
    return authorizeAgentSession(c, orgId, {
      sessionId: session.id, customerId: customer.id,
      consent: { scope: "checkout", purpose: "buy on my behalf" },
    });
  });
}

async function unauthorizedSession(orgId, storeId) {
  return asOrg(setupCtx.app, orgId, async (c) => createAgentSession(c, orgId, {
    storeId, channel: "acp", agentId: "chatgpt-agent-1",
  }));
}

// A real placed order through the SQL chain, so AP2 is tested
// against an authoritative total, not a fixture.
async function seedPlacedOrder(orgId, storeId, variantId, quantity) {
  return asOrg(setupCtx.app, orgId, async (c) => {
    const { rows: [customer] } = await c.query("SELECT id FROM customers WHERE org_id = $1 LIMIT 1", [orgId]);
    const { rows: [variant] } = await c.query("SELECT price_minor, currency FROM product_variants WHERE id = $1", [variantId]);
    const cartHash = createHash("sha256").update(`agent-proto-${randomUUID()}`).digest("hex");
    const { rows: [cart] } = await c.query(
      "INSERT INTO carts (store_id, session_token_hash, status, currency, expires_at) VALUES ($1, $2, 'active', $3, now() + interval '1 day') RETURNING id",
      [storeId, cartHash, variant.currency],
    );
    await c.query("INSERT INTO cart_items (cart_id, variant_id, quantity, unit_price_minor, currency) VALUES ($1, $2, $3, $4, $5)", [cart.id, variantId, quantity, variant.price_minor, variant.currency]);
    const { rows: [quote] } = await c.query(
      "INSERT INTO price_quotes (variant_id, unit_price_minor, currency, valid_until) VALUES ($1, $2, $3, now() + interval '15 minutes') RETURNING id",
      [variantId, variant.price_minor, variant.currency],
    );
    const { rows: [checkout] } = await c.query(
      "INSERT INTO checkout_sessions (cart_id, currency, expires_at) VALUES ($1, $2, now() + interval '1 hour') RETURNING id",
      [cart.id, variant.currency],
    );
    await c.query("INSERT INTO checkout_lines (checkout_id, variant_id, quote_id, quantity, unit_price_minor, currency) VALUES ($1, $2, $3, $4, $5, $6)", [checkout.id, variantId, quote.id, quantity, variant.price_minor, variant.currency]);
    const pricedQuote = await priceCheckout(c, { checkoutId: checkout.id, country: "US" });
    const { rows: [seq] } = await c.query("SELECT nextval('order_number_seq') AS n");
    const { rows: [order] } = await c.query(
      `INSERT INTO merchant_orders (store_id, checkout_id, order_number, status, currency, customer_id, freight_minor, tax_minor, discount_minor, price_quote_id)
       VALUES ($1, $2, $3, 'placed', $4, $5, $6, $7, $8, $9) RETURNING id, order_number`,
      [storeId, checkout.id, `ORD-${String(seq.n).padStart(6, "0")}`, variant.currency, customer.id, pricedQuote.freightMinor, pricedQuote.taxMinor, pricedQuote.discountMinor, pricedQuote.id],
    );
    await c.query("INSERT INTO merchant_order_lines (order_id, variant_id, quote_id, quantity, unit_price_minor, currency) VALUES ($1, $2, $3, $4, $5, $6)", [order.id, variantId, quote.id, quantity, variant.price_minor, variant.currency]);
    const { rows: [priced] } = await c.query("SELECT total_minor FROM merchant_orders WHERE id = $1", [order.id]);
    return { order, totalMinor: priced.total_minor };
  });
}

test("protocols: all three default to enabled/active; disable and pause refuse every call with protocol_not_enabled", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const { stores } = await seed(orgId, "proto-enable");
  const agent = await authorizedSession(orgId, stores.a.id);
  await asOrg(setupCtx.app, orgId, async (c) => {
    const defaults = await getProtocolStatus(c, orgId, stores.a.id);
    assert.deepEqual(defaults.map((d) => d.protocol), ["ap2", "a2a", "mcp"], "all three protocols, in order");
    assert.ok(defaults.every((d) => d.enabled === true && d.status === "active"), "migration default: enabled and active");
    assert.deepEqual(defaults[0].config, {}, "empty config by default");
    await assert.rejects(
      enableProtocol(c, orgId, stores.a.id, "carrier-pigeon"),
      (err) => err.code === "protocol_bad_protocol", "only ap2/a2a/mcp exist",
    );
    await assert.rejects(
      setProtocolStatus(c, orgId, stores.a.id, "a2a", { status: "archived" }),
      (err) => err.code === "protocol_bad_status", "status is active or paused only",
    );
    const enabled = await enableProtocol(c, orgId, stores.a.id, "a2a", { config: { maxTasks: 5 } });
    assert.equal(enabled.enabled, true, "enable writes a row");
    assert.equal(enabled.config.maxTasks, 5, "config is stored");
    // One row per (org, store, protocol): enabling again upserts.
    await enableProtocol(c, orgId, stores.a.id, "a2a", { config: { maxTasks: 6 } });
    const { rows } = await c.query("SELECT count(*)::int AS n FROM agentic_protocols WHERE org_id = $1 AND store_id = $2 AND protocol = 'a2a'", [orgId, stores.a.id]);
    assert.equal(rows[0].n, 1, "one row per protocol");
    const status = await getProtocolStatus(c, orgId, stores.a.id);
    assert.equal(status.find((s) => s.protocol === "a2a").config.maxTasks, 6, "config merges on re-enable");

    await disableProtocol(c, orgId, stores.a.id, "a2a");
    await assert.rejects(
      createA2aTask(c, orgId, stores.a.id, { agentSessionId: agent.id, task: "search_catalog", payload: {} }),
      (err) => err.code === "protocol_not_enabled", "a disabled protocol refuses task creation",
    );
    await assert.rejects(
      requireProtocolEnabled(c, orgId, stores.a.id, "a2a"),
      (err) => err.code === "protocol_not_enabled", "the gate itself refuses",
    );
    await enableProtocol(c, orgId, stores.a.id, "a2a");
    const task = await createA2aTask(c, orgId, stores.a.id, { agentSessionId: agent.id, task: "search_catalog", payload: {} });
    assert.equal(task.status, "open", "re-enabled: tasks work again");

    await setProtocolStatus(c, orgId, stores.a.id, "a2a", { status: "paused" });
    await assert.rejects(
      sendA2aMessage(c, orgId, task.id, { role: "agent", message: "hi" }),
      (err) => err.code === "protocol_not_enabled",
      "a paused protocol refuses further task calls",
    );
    await assert.rejects(
      createA2aTask(c, orgId, stores.a.id, { agentSessionId: agent.id, task: "search_catalog", payload: {} }),
      (err) => err.code === "protocol_not_enabled", "a paused protocol refuses new tasks",
    );
    await setProtocolStatus(c, orgId, stores.a.id, "a2a", { status: "active" });
    await createA2aTask(c, orgId, stores.a.id, { agentSessionId: agent.id, task: "search_catalog", payload: {} });
  });
});

test("AP2: authorisation mints a delegated token for the order total only, and confirm completes the checkout via the existing path", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const { stores, variants } = await seed(orgId, "proto-ap2");
  const agent = await authorizedSession(orgId, stores.a.id);
  const { order, totalMinor } = await seedPlacedOrder(orgId, stores.a.id, variants.v1.variant.id, 1);
  const checkout = await asOrg(setupCtx.app, orgId, async (c) => createCheckoutSession(c, orgId, {
    agentSessionId: agent.id, lines: [{ variantId: variants.v1.variant.id, quantity: 1 }], country: "US",
  }));
  assert.equal(checkout.total_minor, totalMinor, "the checkout estimate equals the authoritative total here");
  await asOrg(setupCtx.app, orgId, async (c) => {
    // Any amount other than the authoritative total is refused.
    await assert.rejects(
      createAp2PaymentAuthorisation(c, orgId, stores.a.id, { agentSessionId: agent.id, orderId: order.id, amountMinor: totalMinor - 1, currency: "USD" }),
      (err) => err.code === "protocol_amount_mismatch", "one minor unit short is refused",
    );
    await assert.rejects(
      createAp2PaymentAuthorisation(c, orgId, stores.a.id, { agentSessionId: agent.id, orderId: order.id, amountMinor: totalMinor, currency: "EUR" }),
      (err) => err.code === "protocol_amount_mismatch", "wrong currency is refused",
    );
    await assert.rejects(
      createAp2PaymentAuthorisation(c, orgId, stores.a.id, { agentSessionId: agent.id, orderId: order.id, amountMinor: totalMinor, currency: "USD", expiresInSeconds: 30 }),
      (err) => err.code === "agentic_bad_expiry", "the delegated-token window (60–3600s) still applies",
    );
    const auth = await createAp2PaymentAuthorisation(c, orgId, stores.a.id, {
      agentSessionId: agent.id, orderId: order.id, amountMinor: totalMinor, currency: "USD",
    });
    assert.ok(auth.token.startsWith("dpt_"), "raw delegated token, shown once");
    assert.equal(auth.protocolSession.protocol, "ap2", "an AP2 protocol session is recorded");
    assert.equal(auth.protocolSession.task_id, auth.authorisationId, "task_id IS the authorisation id");
    assert.equal(auth.protocolSession.status, "open", "authorisation starts open");
    assert.ok(!JSON.stringify(auth.protocolSession.payload).includes(auth.token), "the raw token is never stored in the session payload");
    const tokens = await listDelegatedTokens(c, orgId, {});
    assert.ok(tokens.some((t) => t.id === auth.tokenId && t.status === "issued"), "the token row is issued");
    assert.ok(!JSON.stringify(tokens).includes(auth.token), "the raw token is never listed back");
    const events = await listProtocolEvents(c, orgId, { protocol: "ap2", sessionId: auth.protocolSession.id });
    assert.deepEqual(events.map((e) => e.event_type), ["ap2_authorisation_created"], "authorisation event recorded");

    const confirmed = await confirmAp2Payment(c, orgId, stores.a.id, {
      token: auth.token, orderId: order.id, checkoutSessionId: checkout.id,
    });
    assert.equal(confirmed.confirmed, true, "payment confirmed");
    assert.equal(confirmed.totalMinor, totalMinor, "confirmed against the authoritative total");
    assert.equal(confirmed.checkoutSession.status, "completed", "the existing checkout path completed the session");
    const after = await getCheckoutSession(c, orgId, checkout.id);
    assert.equal(after.status, "completed", "checkout session is completed");
    const ap2After = await getProtocolSession(c, orgId, auth.protocolSession.id);
    assert.equal(ap2After.status, "completed", "the AP2 session completes with the payment");
    const afterEvents = await listProtocolEvents(c, orgId, { protocol: "ap2", sessionId: auth.protocolSession.id });
    assert.deepEqual(afterEvents.map((e) => e.event_type), ["ap2_authorisation_created", "ap2_payment_confirmed"], "confirm event recorded");
    // Single use: the same token cannot confirm again.
    await assert.rejects(
      confirmAp2Payment(c, orgId, stores.a.id, { token: auth.token, orderId: order.id }),
      (err) => err.code === "agentic_token_used", "a delegated token is single-use",
    );
  });
});

test("AP2: confirm without a checkout session verifies + consumes the token for an already-placed order", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const { stores, variants } = await seed(orgId, "proto-ap2b");
  const agent = await authorizedSession(orgId, stores.a.id);
  const { order, totalMinor } = await seedPlacedOrder(orgId, stores.a.id, variants.v1.variant.id, 1);
  await asOrg(setupCtx.app, orgId, async (c) => {
    const auth = await createAp2PaymentAuthorisation(c, orgId, stores.a.id, {
      agentSessionId: agent.id, orderId: order.id, amountMinor: totalMinor, currency: "USD",
    });
    const confirmed = await confirmAp2Payment(c, orgId, stores.a.id, { token: auth.token, orderId: order.id });
    assert.equal(confirmed.confirmed, true, "confirmed without a checkout session");
    assert.equal(confirmed.checkoutSession, null, "no checkout session was completed");
    await assert.rejects(
      verifyDelegatedToken(c, orgId, { token: auth.token, amountMinor: totalMinor, currency: "USD" }),
      (err) => err.code === "agentic_token_used", "the token is used after confirm",
    );
    // A token minted outside AP2 (no protocol session) still verifies.
    const direct = await issueDelegatedToken(c, orgId, { provider: "test", maxAmountMinor: totalMinor, currency: "USD" });
    const { order: order2, totalMinor: total2 } = await seedPlacedOrder(orgId, stores.a.id, variants.v1.variant.id, 1);
    assert.equal(total2, totalMinor, "same lines, same total");
    const confirmed2 = await confirmAp2Payment(c, orgId, stores.a.id, { token: direct.token, orderId: order2.id });
    assert.equal(confirmed2.protocolSessionId, null, "no AP2 session exists for a directly-issued token");
  });
});

test("A2A: closed task vocabulary, messages, execute via gateway functions, complete/fail transitions", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const { stores, variants } = await seed(orgId, "proto-a2a");
  const agent = await authorizedSession(orgId, stores.a.id);
  const stranger = await unauthorizedSession(orgId, stores.a.id);
  await asOrg(setupCtx.app, orgId, async (c) => {
    assert.deepEqual(A2A_TASKS, ["search_catalog", "get_product", "create_checkout", "get_order_status"], "the vocabulary is closed and exact");
    await assert.rejects(
      createA2aTask(c, orgId, stores.a.id, { agentSessionId: agent.id, task: "send_email", payload: {} }),
      (err) => err.code === "protocol_bad_task", "anything outside the vocabulary is refused",
    );
    await assert.rejects(
      createA2aTask(c, orgId, stores.a.id, { agentSessionId: stranger.id, task: "search_catalog", payload: {} }),
      (err) => err.code === "agentic_session_not_authorized", "consent is required before any agent action",
    );
    const task = await createA2aTask(c, orgId, stores.a.id, { agentSessionId: agent.id, task: "search_catalog", payload: { query: "v1" } });
    assert.equal(task.protocol, "a2a", "A2A protocol session");
    assert.equal(task.status, "open", "a task starts open");
    assert.equal(task.payload.task, "search_catalog", "the task is in the payload");
    await assert.rejects(
      sendA2aMessage(c, orgId, task.id, { role: "system", message: "hello" }),
      (err) => err.code === "protocol_bad_role", "roles are agent or user only",
    );
    await assert.rejects(
      sendA2aMessage(c, orgId, task.id, { role: "agent", message: "   " }),
      (err) => err.code === "protocol_bad_message", "empty messages are refused",
    );
    const msg = await sendA2aMessage(c, orgId, task.id, { role: "user", message: "find the v1 product" });
    assert.equal(msg.event_type, "a2a_message", "messages are protocol events");
    assert.equal(msg.payload.role, "user", "role recorded");
    // Execution dispatches to the existing catalog function.
    const executed = await executeA2aTask(c, orgId, task.id, { query: "v1" });
    assert.equal(executed.task, "search_catalog", "executed task");
    assert.ok(executed.result.items.some((i) => i.title.includes("V1")), "the live catalog answers");
    const done = await getProtocolSession(c, orgId, task.id);
    assert.equal(done.status, "completed", "execution completes the task");
    await assert.rejects(
      completeA2aTask(c, orgId, task.id),
      (err) => err.code === "protocol_task_not_open", "a completed task cannot complete again",
    );
    await assert.rejects(
      sendA2aMessage(c, orgId, task.id, { role: "agent", message: "late" }),
      (err) => err.code === "protocol_task_not_open", "a completed task takes no more messages",
    );

    const failing = await createA2aTask(c, orgId, stores.a.id, { agentSessionId: agent.id, task: "get_product", payload: {} });
    const failed = await failA2aTask(c, orgId, failing.id, { reason: "product withdrawn" });
    assert.equal(failed.status, "failed", "fail moves open -> failed");
    await assert.rejects(
      failA2aTask(c, orgId, failing.id),
      (err) => err.code === "protocol_task_not_open", "a failed task cannot fail again",
    );
    const completed = await createA2aTask(c, orgId, stores.a.id, { agentSessionId: agent.id, task: "get_order_status", payload: {} });
    const doneTask = await completeA2aTask(c, orgId, completed.id, { result: { status: "placed" } });
    assert.equal(doneTask.status, "completed", "explicit complete works");
    const sessions = await listProtocolSessions(c, orgId, { protocol: "a2a" });
    assert.equal(sessions.length, 3, "three A2A sessions listed");
    const events = await listProtocolEvents(c, orgId, { protocol: "a2a" });
    assert.ok(events.some((e) => e.event_type === "a2a_task_failed"), "fail event audited");
  });
});

test("MCP: tool list is exactly the five shopping tools; dispatch calls existing gateway functions only", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const { stores, variants } = await seed(orgId, "proto-mcp");
  const agent = await authorizedSession(orgId, stores.a.id);
  const stranger = await unauthorizedSession(orgId, stores.a.id);
  const { order, totalMinor } = await seedPlacedOrder(orgId, stores.a.id, variants.v1.variant.id, 1);
  const tools = listMcpTools();
  assert.deepEqual(tools.map((t) => t.name), ["search_catalog", "get_product", "list_collections", "create_agent_checkout", "get_order_status"], "exactly five tools, in order");
  assert.ok(tools.every((t) => t.inputSchema?.type === "object" && typeof t.description === "string" && t.description.length > 0), "every tool carries a JSON-schema inputSchema + description");
  assert.deepEqual(MCP_TOOLS.map((t) => t.name), tools.map((t) => t.name), "the exported constant matches the list");
  await asOrg(setupCtx.app, orgId, async (c) => {
    await assert.rejects(
      handleMcpToolCall(c, orgId, stores.a.id, { tool: "delete_everything", args: {}, agentSessionId: agent.id }),
      (err) => err.code === "protocol_bad_tool", "unknown tools are refused",
    );
    await assert.rejects(
      handleMcpToolCall(c, orgId, stores.a.id, { tool: "search_catalog", args: {}, agentSessionId: stranger.id }),
      (err) => err.code === "agentic_session_not_authorized", "consent is required even for reads",
    );
    await assert.rejects(
      handleMcpToolCall(c, orgId, stores.a.id, { tool: "create_agent_checkout", args: { lines: "not-an-array", country: "US" }, agentSessionId: agent.id }),
      (err) => err.code === "protocol_bad_args" && err.issues?.[0]?.path?.[0] === "lines",
      "bad args carry Zod issues with the failing path",
    );
    await assert.rejects(
      handleMcpToolCall(c, orgId, stores.a.id, { tool: "get_order_status", args: {}, agentSessionId: agent.id }),
      (err) => err.code === "protocol_bad_args", "get_order_status needs an id",
    );

    const search = await handleMcpToolCall(c, orgId, stores.a.id, { tool: "search_catalog", args: { query: "v2" }, agentSessionId: agent.id });
    assert.ok(search.result.items.some((i) => i.title.includes("proto-mcp-V2")), "catalog search hits the live mug");
    assert.equal(search.result.items[0].availability, "unknown", "untracked availability is never guessed");
    const product = await handleMcpToolCall(c, orgId, stores.a.id, { tool: "get_product", args: { productId: variants.v1.product.id }, agentSessionId: agent.id });
    assert.equal(product.result["@type"], "Product", "JSON-LD product read");
    const collections = await handleMcpToolCall(c, orgId, stores.a.id, { tool: "list_collections", args: {}, agentSessionId: agent.id });
    assert.deepEqual(collections.result.collections.map((x) => x.slug), ["featured"], "the seeded collection lists");
    const checkout = await handleMcpToolCall(c, orgId, stores.a.id, {
      tool: "create_agent_checkout",
      args: { lines: [{ variantId: variants.v2.variant.id, quantity: 2 }], country: "US" },
      agentSessionId: agent.id,
    });
    assert.equal(checkout.result.checkoutSession.status, "active", "checkout created over the shared chain");
    assert.equal(checkout.result.checkoutSession.total_minor, 2 * 999 + 499 + Math.round((2 * 999 + 499) / 10), "estimate from real freight + tax");
    const byCheckout = await handleMcpToolCall(c, orgId, stores.a.id, {
      tool: "get_order_status", args: { checkoutSessionId: checkout.result.checkoutSession.id }, agentSessionId: agent.id,
    });
    assert.equal(byCheckout.result.status, "active", "checkout status read");
    const byOrder = await handleMcpToolCall(c, orgId, stores.a.id, {
      tool: "get_order_status", args: { orderId: order.id }, agentSessionId: agent.id,
    });
    assert.equal(byOrder.result.status, "placed", "order status read");
    assert.equal(byOrder.result.totalMinor, totalMinor, "authoritative total, not an estimate");
    // Every call recorded a completed MCP protocol session + events.
    const sessions = await listProtocolSessions(c, orgId, { protocol: "mcp" });
    assert.equal(sessions.length, 6, "six successful MCP calls recorded");
    assert.ok(sessions.every((s) => s.status === "completed"), "all completed");
    const events = await listProtocolEvents(c, orgId, { protocol: "mcp" });
    assert.ok(events.some((e) => e.event_type === "mcp_tool_completed"), "tool-completed events audited");

    // A dispatch failure is recorded as a failed session, then rethrown.
    await assert.rejects(
      handleMcpToolCall(c, orgId, stores.a.id, { tool: "get_product", args: { productId: randomUUID() }, agentSessionId: agent.id }),
      (err) => err.code === "agentic_not_found", "unknown product still fails at the gateway");
    const failedSessions = await listProtocolSessions(c, orgId, { protocol: "mcp", status: "failed" });
    assert.equal(failedSessions.length, 1, "the failed call is audited as failed");

    await disableProtocol(c, orgId, stores.a.id, "mcp");
    await assert.rejects(
      handleMcpToolCall(c, orgId, stores.a.id, { tool: "search_catalog", args: {}, agentSessionId: agent.id }),
      (err) => err.code === "protocol_not_enabled", "a disabled MCP refuses every tool call",
    );
  });
});

test("protocol events are append-only; discovery events are not duplicated here", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const { stores } = await seed(orgId, "proto-audit");
  const agent = await authorizedSession(orgId, stores.a.id);
  await asOrg(setupCtx.app, orgId, async (c) => {
    const task = await createA2aTask(c, orgId, stores.a.id, { agentSessionId: agent.id, task: "search_catalog", payload: {} });
    const { rows: [event] } = await c.query("SELECT id FROM agentic_protocol_events WHERE session_id = $1 LIMIT 1", [task.id]);
    // The rejected UPDATE aborts the tx — fence it with a SAVEPOINT
    // so the rest of the test can still read.
    await c.query("SAVEPOINT audit_sp");
    let updateError = null;
    try {
      await c.query("UPDATE agentic_protocol_events SET event_type = 'tampered' WHERE id = $1", [event.id]);
    } catch (err) {
      updateError = err;
    }
    await c.query("ROLLBACK TO SAVEPOINT audit_sp");
    await c.query("RELEASE SAVEPOINT audit_sp");
    assert.match(updateError?.message ?? "", /prevent|append|immutable|trigger/i, "protocol events cannot be updated");
    const { rows: [count] } = await c.query("SELECT count(*)::int AS n FROM agentic_discovery_events WHERE org_id = $1", [orgId]);
    assert.equal(count.n, 0, "no UCP/ACP discovery event was written by the protocol layer");
  });
});
