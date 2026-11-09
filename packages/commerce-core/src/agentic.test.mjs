// @botsteam-commerce/commerce-core — AI-to-AI Commerce (UCP + ACP) tests.
import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { randomUUID, createHash } from "node:crypto";
import { setupTestDb, teardownTestDb, asOrg, hasDb, skipReason } from "./db-setup.mjs";
import { registerSupplier } from "./supplier-capabilities.mjs";
import { priceCheckout } from "./pricing.mjs";
import {
  setGatewayConfig, getGatewayConfig, buildUcpProfile, buildAcpFeed, buildUcpCatalog, buildProductJsonLd,
  createAgentSession, getAgentSession, authorizeAgentSession, completeAgentSession, cancelAgentSession,
  createCheckoutSession, getCheckoutSession, updateCheckoutSession, completeCheckoutSession, cancelCheckoutSession,
  issueDelegatedToken, verifyDelegatedToken, useDelegatedToken, revokeDelegatedToken,
  signOrderWebhookPayload, verifyWebhookSignature, emitOrderWebhook, deliverOrderWebhook, acknowledgeWebhook,
  recordDiscoveryEvent, getDiscoveryAnalytics, listFulfilmentOptions,
} from "./agentic.mjs";

let setupCtx;
test.before(async () => { setupCtx = await setupTestDb(); });
test.after(async () => { await teardownTestDb(setupCtx); });

// Seed: one org, one brand, two stores, real suppliers, real primary
// offers, real inventory. Store A: V1 tees 1999 (cost 1000, lead 5d,
// stock 10), V2 mugs 999 (cost 400, lead 3d, untracked), V3-low caps
// 900 (cost 1000 — below its own floor). Store B: W1 jackets 2999.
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
    const { rows: [owner] } = await c.query("INSERT INTO organization_members (org_id, user_id, role) VALUES ($1, $2, 'owner') RETURNING id", [orgId, `owner-${randomUUID()}`]);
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
    return { stores, brand, variants, supplier, owner, customer };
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

// A real placed order through the SQL chain (cart → quotes →
// checkout session → order), so completeCheckoutSession is tested
// against an authoritative total, not a fixture.
async function seedPlacedOrder(orgId, storeId, variantId, quantity) {
  return asOrg(setupCtx.app, orgId, async (c) => {
    const { rows: [customer] } = await c.query("SELECT id FROM customers WHERE org_id = $1 LIMIT 1", [orgId]);
    const { rows: [variant] } = await c.query("SELECT price_minor, currency FROM product_variants WHERE id = $1", [variantId]);
    const cartHash = createHash("sha256").update(`agent-test-${randomUUID()}`).digest("hex");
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
    // The authoritative price — freight + tax from the store's real
    // rules, via the same priceCheckout the guest checkout uses.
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

test("agentic drift: 9 tables, RLS forced, 22 machine rows, state total 841", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  await asOrg(setupCtx.app, orgId, async (c) => {
    const { rows } = await c.query(
      "SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' AND table_name LIKE 'agentic_%' ORDER BY table_name",
    );
    assert.deepEqual(rows.map((r) => r.table_name), [
      "agentic_agent_sessions", "agentic_checkout_sessions", "agentic_delegated_tokens",
      "agentic_discovery_events", "agentic_gateway_configs", "agentic_order_webhooks",
      "agentic_protocol_events", "agentic_protocol_sessions", "agentic_protocols",
    ]);
    const { rows: [forced] } = await c.query("SELECT count(*)::int AS n FROM pg_class WHERE relname LIKE 'agentic_%' AND relforcerowsecurity = true");
    assert.equal(forced.n, 9, "every agentic table is RLS FORCED");
    const { rows: machine } = await c.query("SELECT entity, count(*)::int AS n FROM state_transitions WHERE entity LIKE 'agentic_%' GROUP BY entity ORDER BY entity");
    assert.deepEqual(Object.fromEntries(machine.map((r) => [r.entity, r.n])), {
      agentic_agent_sessions: 7, agentic_checkout_sessions: 6,
      agentic_delegated_tokens: 4, agentic_order_webhooks: 5,
    });
    const { rows: [state] } = await c.query("SELECT count(*)::int AS n FROM state_transitions");
    assert.equal(state.n, 841, "448 + 22 (0058 agentic commerce) + 22 (0059 ads hub: 6 provider_configs + 5 feeds + 3 tracking + 4 optimizations + 4 alerts) + 10 (0060 notifications: 4 notifications + 6 notification_providers) + 4 (0061 bi_profit_leaks) + 18 (0062 cx reliability: 8 supplier_disputes + 5 fraud_reviews + 5 dunning_attempts) + 17 (0063 cx experience: 5 loyalty_programs + 4 gift_cards + 5 size_exchanges + 3 creator_content) + 47 (0064 advanced modules: 3 pim_attribute_sets + 4 pim_enrichments + 3 pim_bulk_edits + 5 merch_rules + 7 saas_subscriptions + 7 saas_invoices + 5 saas_kyc_cases + 2 api_keys + 5 merchant_signups + 3 partner_sessions + 3 app_listings) + 40 (0065 bi wave 2: 4 bi_kpi_breaches + 7 bi_lifecycle_stages + 5 bi_lifecycle_actions + 7 bi_incubator_ideas + 6 bi_price_experiments + 7 bi_portfolio_budgets + 4 bi_return_recommendations) + 44 (0066: 4 slo_breaches + 4 drills + 4 cdn_invalidations + 5 mfa + 3 rate_blocks + 5 dsar + 7 consent + 3 retention_runs + 5 a11y + 4 dlq) + 63 (0067: 4 b2b2c_channels + 5 b2b2c_orders + 6 preorder_reservations + 4 digital_deliveries + 4 curated_boxes + 5 live_events + 6 distributor_accounts + 3 b2b_proforma_invoices + 6 b2b_contracts + 6 b2b_collections + 8 b2b_edi_documents + 6 substitute_proposals) + 17 (0068 voice: 13 voice_sessions + 4 voice_suggestions) + 3 (0069 llm brain: 3 brain_cycles) + 3 (0071 owner_conversations) + 13 (0072 whatsapp) + 35 (0073 supplier fallbacks) + 19 (0074: 1 fulfillments + 5 shipment_carriers + 13 shipment_ndr_cases)  + 16 (0075: 5 telegram_bots + 3 telegram_chats + 5 telegram_monitored_channels + 3 telegram_listings) = 841");
  });
});

test("agentic gateway: config is per-store and vault-only; the UCP profile lists only enabled services; the feed and JSON-LD carry real availability", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const { stores, variants, brand, supplier } = await seed(orgId, "agentic-gateway");
  await asOrg(setupCtx.app, orgId, async (c) => {
    await assert.rejects(
      setGatewayConfig(c, orgId, stores.a.id, { ucpEnabled: true, signingKeyRef: "plain-secret" }),
      (err) => err.code === "agentic_bad_signing_key_ref", "a signing key ref must be vault://",
    );
    const disabled = await buildUcpProfile(c, orgId, stores.a.id, { baseUrl: "https://shop.example.test" });
    assert.deepEqual(disabled.profile.services, {}, "nothing enabled means no services listed");
    assert.equal(disabled.ucpEnabled, false, "UCP off by default");
    await setGatewayConfig(c, orgId, stores.a.id, { ucpEnabled: true, acpEnabled: true, signingKeyRef: "vault://agentic/test-key" });
    const enabled = await buildUcpProfile(c, orgId, stores.a.id, { baseUrl: "https://shop.example.test" });
    assert.equal(enabled.profile.version, "2026-08-25", "the UCP spec version is the current one");
    assert.equal(enabled.profile.services.checkout.url, "https://shop.example.test/ucp/checkout", "checkout is a REST capability");
    assert.equal(enabled.profile.signingKeys[0].id, "vault://agentic/test-key", "the key is identified by its ref");
    assert.ok(!JSON.stringify(enabled.profile).includes("test-key-secret"), "no secret ever appears in the profile");

    const feed = await buildAcpFeed(c, orgId, stores.a.id, { baseUrl: "https://shop.example.test" });
    const bySku = Object.fromEntries(feed.items.map((i) => [i.sku, i]));
    assert.equal(bySku["agentic-gateway-V1"].availability, "in_stock", "10 on hand is in stock");
    assert.equal(bySku["agentic-gateway-V1"].priceMinor, 1999, "the live price");
    assert.equal(bySku["agentic-gateway-V2"].availability, "unknown", "an untracked variant is unknown, never guessed");
    assert.equal(bySku["agentic-gateway-V2"].url, "https://shop.example.test/products/agentic-gateway-v2", "the real product URL");
    assert.ok(!feed.items.some((i) => i.sku === "agentic-gateway-W1"), "the feed is per-store");

    const catalog = await buildUcpCatalog(c, orgId, stores.a.id);
    assert.equal(catalog.spec, "2026-08-25", "the UCP catalog carries the spec version");

    // JSON-LD: one product, three variants — tracked in stock,
    // tracked out of stock, untracked (no availability claim).
    const { rows: [product] } = await c.query(
      "INSERT INTO products (store_id, brand_id, slug, name, status) VALUES ($1, $2, 'agentic-gateway-ld', 'LD Product', 'active') RETURNING id",
      [stores.a.id, brand.id],
    );
    const variantIds = [];
    for (const [sku, price, stock] of [["LD-A", 1499, 5], ["LD-B", 1999, 0], ["LD-C", 2499, null]]) {
      const { rows: [v] } = await c.query(
        "INSERT INTO product_variants (product_id, sku, price_minor, currency, status) VALUES ($1, $2, $3, 'USD', 'active') RETURNING id",
        [product.id, sku, price],
      );
      variantIds.push(v.id);
      if (stock !== null) {
        await c.query("INSERT INTO inventory_records (org_id, variant_id, location_id, supplier_id, available_quantity, reserved_quantity) VALUES ($1, $2, 'default', $3, $4, 0)", [orgId, v.id, supplier.id, stock]);
      }
    }
    const ld = await buildProductJsonLd(c, orgId, product.id, { baseUrl: "https://shop.example.test" });
    assert.equal(ld["@type"], "Product", "schema.org Product");
    assert.equal(ld.offers.length, 3, "one offer per active variant");
    const byOfferSku = Object.fromEntries(ld.offers.map((o) => [o.sku, o]));
    assert.equal(byOfferSku["LD-A"].availability, "https://schema.org/InStock", "5 on hand");
    assert.equal(byOfferSku["LD-B"].availability, "https://schema.org/OutOfStock", "0 on hand");
    assert.ok(!("availability" in byOfferSku["LD-C"]), "untracked carries no availability claim");
  });
});

test("agentic identity: a UCP agent needs its profile URL, an ACP agent its id; authorization needs explicit consent and a real customer; no owner rights ride along", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const { stores, customer, owner } = await seed(orgId, "agentic-identity");
  await asOrg(setupCtx.app, orgId, async (c) => {
    await assert.rejects(
      createAgentSession(c, orgId, { storeId: stores.a.id, channel: "ucp", agentId: "x" }),
      (err) => err.code === "agentic_profile_url_required", "UCP without a profile URL is refused",
    );
    await assert.rejects(
      createAgentSession(c, orgId, { storeId: stores.a.id, channel: "acp" }),
      (err) => err.code === "agentic_agent_id_required", "ACP without an agent id is refused",
    );
    await assert.rejects(
      createAgentSession(c, orgId, { storeId: stores.a.id, channel: "carrier-pigeon" }),
      (err) => err.code === "agentic_bad_channel", "only ucp and acp exist",
    );
    const session = await createAgentSession(c, orgId, {
      storeId: stores.a.id, channel: "ucp", agentProfileUrl: "https://agent.example.test/profile",
      deliveryUrl: "https://agent.example.test/hooks",
    });
    assert.equal(session.status, "created", "a session is born created");
    await assert.rejects(
      authorizeAgentSession(c, orgId, { sessionId: session.id, customerId: customer.id, consent: {} }),
      (err) => err.code === "agentic_consent_required", "authorization without a consent scope is refused",
    );
    await assert.rejects(
      authorizeAgentSession(c, orgId, { sessionId: session.id, customerId: randomUUID(), consent: { scope: "checkout" } }),
      (err) => err.code === "agentic_not_found", "the customer must be a real customer of this org",
    );
    const authorized = await authorizeAgentSession(c, orgId, {
      sessionId: session.id, customerId: customer.id, consent: { scope: "checkout", purpose: "buy on my behalf" },
    });
    assert.equal(authorized.status, "authorized", "explicit consent authorizes");
    assert.equal(authorized.customer_id, customer.id, "the session carries a customer, never a member");
    assert.notEqual(authorized.customer_id, owner.id, "and never the owner");
    const done = await completeAgentSession(c, orgId, { sessionId: session.id });
    assert.equal(done.to, "completed", "an agent session completes explicitly");
    await assert.rejects(
      authorizeAgentSession(c, orgId, { sessionId: session.id, customerId: customer.id, consent: { scope: "checkout" } }),
      (err) => err.code === "agentic_session_not_created", "a completed session cannot be re-authorized",
    );
    const second = await createAgentSession(c, orgId, { storeId: stores.a.id, channel: "acp", agentId: "agent-2" });
    const cancelled = await cancelAgentSession(c, orgId, { sessionId: second.id });
    assert.equal(cancelled.to, "cancelled", "cancel works from created");
  });
});

test("agentic checkout: an unauthorized session cannot check out; a below-floor line is refused; the estimate is subtotal + freight + tax", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const { stores, variants } = await seed(orgId, "agentic-checkout");
  await asOrg(setupCtx.app, orgId, async (c) => {
    const pending = await createAgentSession(c, orgId, { storeId: stores.a.id, channel: "acp", agentId: "agent-pending" });
    await assert.rejects(
      createCheckoutSession(c, orgId, { agentSessionId: pending.id, lines: [{ variantId: variants.v1.variant.id, quantity: 1 }], country: "US" }),
      (err) => err.code === "agentic_session_not_authorized", "authorize with consent first",
    );
  });
  const authorized = await authorizedSession(orgId, stores.a.id);
  await asOrg(setupCtx.app, orgId, async (c) => {
    await assert.rejects(
      createCheckoutSession(c, orgId, { agentSessionId: authorized.id, lines: [{ variantId: variants.v3low.variant.id, quantity: 1 }], country: "US" }),
      (err) => err.code === "agentic_line_below_floor", "900 is below the 1000 floor",
    );
    await assert.rejects(
      createCheckoutSession(c, orgId, { agentSessionId: authorized.id, lines: [{ variantId: variants.v1.variant.id, quantity: 1 }], country: "XX" }),
      (err) => err.code === "agentic_not_shippable", "no shipping rule for XX",
    );
    const session = await createCheckoutSession(c, orgId, {
      agentSessionId: authorized.id,
      lines: [{ variantId: variants.v1.variant.id, quantity: 2 }],
      country: "US",
    });
    assert.equal(session.status, "active", "a validated session is active");
    assert.equal(session.subtotal_minor, 3998, "2 x 1999");
    assert.equal(session.freight_minor, 499, "the real shipping rule");
    assert.equal(session.tax_minor, 450, "10% of 3998 + 499, rounded");
    assert.equal(session.total_minor, 4947, "3998 + 499 + 450");
    assert.equal(session.estimated, true, "the session total is an estimate until completion");
    const updated = await updateCheckoutSession(c, orgId, {
      sessionId: session.id, lines: [{ variantId: variants.v1.variant.id, quantity: 1 }],
    });
    assert.equal(updated.total_minor, 2748, "1 x 1999 + 499 + 250");
    const cancelled = await cancelCheckoutSession(c, orgId, { sessionId: session.id });
    assert.equal(cancelled.to, "cancelled", "cancel works from active");
    await assert.rejects(
      updateCheckoutSession(c, orgId, { sessionId: session.id, lines: [{ variantId: variants.v1.variant.id, quantity: 1 }] }),
      (err) => err.code === "agentic_session_not_active", "a cancelled session cannot be updated",
    );
    const options = await listFulfilmentOptions(c, orgId, stores.a.id, "US");
    assert.deepEqual(options, [{ method: "standard", country: "US", rateMinor: 499, currency: "USD" }], "fulfilment comes from the real shipping rule");
  });
});

test("agentic tokens: issued once and hashed, single-use, scoped to one amount and one short window; the wrong provider is refused", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  await seed(orgId, "agentic-tokens");
  await asOrg(setupCtx.app, orgId, async (c) => {
    await assert.rejects(
      issueDelegatedToken(c, orgId, { provider: "stripe-live", maxAmountMinor: 5000, currency: "USD" }),
      (err) => err.code === "agentic_provider_not_verified", "only the verified test provider issues tokens",
    );
    await assert.rejects(
      issueDelegatedToken(c, orgId, { provider: "test", maxAmountMinor: 0, currency: "USD" }),
      (err) => err.code === "agentic_bad_amount", "the max must be positive",
    );
    await assert.rejects(
      issueDelegatedToken(c, orgId, { provider: "test", maxAmountMinor: 5000, currency: "USD", expiresInSeconds: 30 }),
      (err) => err.code === "agentic_bad_expiry", "the window is 60–3600 seconds",
    );
    const { token, tokenId } = await issueDelegatedToken(c, orgId, { provider: "test", maxAmountMinor: 5000, currency: "USD", expiresInSeconds: 900 });
    assert.ok(token.startsWith("dpt_"), "the raw token is returned once, at issue");
    const { rows: [stored] } = await c.query("SELECT token_hash FROM agentic_delegated_tokens WHERE id = $1", [tokenId]);
    assert.equal(stored.token_hash, createHash("sha256").update(token).digest("hex"), "only the hash is stored");
    assert.notEqual(stored.token_hash, token, "the raw token never lands in the database");
    const verified = await verifyDelegatedToken(c, orgId, { token, amountMinor: 2748, currency: "USD" });
    assert.equal(verified.id, tokenId, "the token verifies");
    await assert.rejects(
      verifyDelegatedToken(c, orgId, { token, amountMinor: 5001, currency: "USD" }),
      (err) => err.code === "agentic_token_amount_exceeded", "the charge must fit the token max",
    );
    await assert.rejects(
      verifyDelegatedToken(c, orgId, { token, amountMinor: 100, currency: "INR" }),
      (err) => err.code === "agentic_token_currency_mismatch", "the token is USD",
    );
    await assert.rejects(
      verifyDelegatedToken(c, orgId, { token: "dpt_nope", amountMinor: 100, currency: "USD" }),
      (err) => err.code === "agentic_token_invalid", "an unknown token is invalid",
    );
    const used = await useDelegatedToken(c, orgId, { tokenId, orderId: null });
    assert.equal(used.to, "used", "single use");
    await assert.rejects(
      verifyDelegatedToken(c, orgId, { token, amountMinor: 100, currency: "USD" }),
      (err) => err.code === "agentic_token_used", "a used token never verifies again",
    );
    const { token: token2, tokenId: token2Id } = await issueDelegatedToken(c, orgId, { provider: "test", maxAmountMinor: 5000, currency: "USD" });
    await c.query("UPDATE agentic_delegated_tokens SET expires_at = now() - interval '1 minute' WHERE id = $1", [token2Id]);
    await assert.rejects(
      verifyDelegatedToken(c, orgId, { token: token2, amountMinor: 100, currency: "USD" }),
      (err) => err.code === "agentic_token_expired", "an expired token walks to expired and refuses",
    );
    const { rows: [expired] } = await c.query("SELECT status FROM agentic_delegated_tokens WHERE id = $1", [token2Id]);
    assert.equal(expired.status, "expired", "the expiry is recorded, not just thrown");
    const { tokenId: token3Id } = await issueDelegatedToken(c, orgId, { provider: "test", maxAmountMinor: 5000, currency: "USD" });
    const revoked = await revokeDelegatedToken(c, orgId, { tokenId: token3Id });
    assert.equal(revoked.to, "revoked", "revoke works from issued");
  });
});

test("agentic complete: the token is verified against the order's authoritative total, marked used, and the session completes", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const { stores, variants } = await seed(orgId, "agentic-complete");
  const authorized = await authorizedSession(orgId, stores.a.id);
  const { order, totalMinor } = await seedPlacedOrder(orgId, stores.a.id, variants.v1.variant.id, 1);
  assert.equal(totalMinor, 2748, "1 x 1999 + 499 + 250, trigger-maintained");
  await asOrg(setupCtx.app, orgId, async (c) => {
    const session = await createCheckoutSession(c, orgId, {
      agentSessionId: authorized.id,
      lines: [{ variantId: variants.v1.variant.id, quantity: 1 }],
      country: "US",
    });
    assert.equal(session.total_minor, 2748, "the estimate matches the authoritative total here");
    const { token: small } = await issueDelegatedToken(c, orgId, { provider: "test", maxAmountMinor: 1000, currency: "USD" });
    await assert.rejects(
      completeCheckoutSession(c, orgId, { sessionId: session.id, delegatedToken: small, orderId: order.id }),
      (err) => err.code === "agentic_token_amount_exceeded", "a token below the real total refuses",
    );
    const { token, tokenId } = await issueDelegatedToken(c, orgId, { provider: "test", maxAmountMinor: 5000, currency: "USD" });
    const completed = await completeCheckoutSession(c, orgId, { sessionId: session.id, delegatedToken: token, orderId: order.id });
    assert.equal(completed.status, "completed", "the session completes");
    assert.equal(completed.order_id, order.id, "the order is linked");
    const { rows: [used] } = await c.query("SELECT status, used_order_id FROM agentic_delegated_tokens WHERE id = $1", [tokenId]);
    assert.equal(used.status, "used", "the token is spent");
    assert.equal(used.used_order_id, order.id, "spent on this order");
    await assert.rejects(
      completeCheckoutSession(c, orgId, { sessionId: session.id, delegatedToken: token, orderId: order.id }),
      (err) => err.code === "agentic_session_not_active", "a completed session cannot complete again",
    );
  });
});

test("agentic webhooks: unsigned emission is refused; the signature verifies; delivery is a real POST and acknowledgement is explicit", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const { stores, variants } = await seed(orgId, "agentic-webhooks");
  const { order } = await seedPlacedOrder(orgId, stores.a.id, variants.v1.variant.id, 1);
  const secret = "agentic-test-signing-secret";
  await asOrg(setupCtx.app, orgId, async (c) => {
    await assert.rejects(
      emitOrderWebhook(c, orgId, { orderId: order.id, event: "order.created" }),
      (err) => err.code === "agentic_signing_key_missing", "no secret, no webhook",
    );
    await assert.rejects(
      emitOrderWebhook(c, orgId, { orderId: order.id, event: "order.shipped", signingSecret: secret }),
      (err) => err.code === "agentic_bad_webhook_event", "only the three order events exist",
    );
    const webhook = await emitOrderWebhook(c, orgId, { orderId: order.id, event: "order.created", signingSecret: secret });
    assert.equal(webhook.status, "pending", "born pending — never fake-sent");
    assert.equal(webhook.payload.orderId, order.id, "the payload names the order");
    assert.ok(verifyWebhookSignature({ payload: webhook.payload, signature: webhook.signature, signingSecret: secret }), "the signature verifies");
    assert.ok(!verifyWebhookSignature({ payload: webhook.payload, signature: webhook.signature, signingSecret: "wrong-secret" }), "the wrong secret fails");
    assert.equal(webhook.signature, signOrderWebhookPayload(webhook.payload, secret), "the signature is HMAC-SHA256 over the payload");
    await assert.rejects(
      deliverOrderWebhook(c, orgId, { webhookId: webhook.id }),
      (err) => err.code === "agentic_no_delivery_url", "no URL configured means no delivery attempt",
    );
    // A real POST to a local receiver, signature in the header.
    const received = [];
    const receiver = http.createServer((req, res) => {
      let body = "";
      req.on("data", (chunk) => (body += chunk));
      req.on("end", () => {
        received.push({ signature: req.headers["x-agentic-signature"], payload: JSON.parse(body) });
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true }));
      });
    });
    await new Promise((resolve) => receiver.listen(0, "127.0.0.1", resolve));
    const port = receiver.address().port;
    try {
      const delivered = await deliverOrderWebhook(c, orgId, { webhookId: webhook.id, deliveryUrl: `http://127.0.0.1:${port}/hooks` });
      assert.equal(delivered.to, "sent", "a 2xx marks it sent");
      assert.equal(received.length, 1, "one POST arrived");
      assert.equal(received[0].signature, webhook.signature, "the header carries the signature");
      assert.equal(received[0].payload.orderId, order.id, "the body carries the order");
      assert.ok(verifyWebhookSignature({ payload: received[0].payload, signature: received[0].signature, signingSecret: secret }), "the delivered signature verifies");
      const acked = await acknowledgeWebhook(c, orgId, { webhookId: webhook.id });
      assert.equal(acked.to, "acknowledged", "acknowledgement is explicit");
    } finally {
      await new Promise((resolve) => receiver.close(resolve));
    }
  });
});

test("agentic discovery: traffic splits by AI channel with a real conversion; anonymous traffic is never attributed", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const { stores } = await seed(orgId, "agentic-discovery");
  await asOrg(setupCtx.app, orgId, async (c) => {
    await recordDiscoveryEvent(c, orgId, { storeId: stores.a.id, channel: "ucp", agentId: "https://agent.example.test/profile", event: "profile_fetch" });
    await recordDiscoveryEvent(c, orgId, { storeId: stores.a.id, channel: "ucp", agentId: "https://agent.example.test/profile", event: "checkout_started" });
    await recordDiscoveryEvent(c, orgId, { storeId: stores.a.id, channel: "ucp", agentId: "https://agent.example.test/profile", event: "checkout_started" });
    await recordDiscoveryEvent(c, orgId, { storeId: stores.a.id, channel: "ucp", agentId: "https://agent.example.test/profile", event: "order_placed" });
    await recordDiscoveryEvent(c, orgId, { storeId: stores.a.id, channel: "acp", agentId: "chatgpt-agent-1", event: "feed_fetch" });
    await recordDiscoveryEvent(c, orgId, { storeId: stores.a.id, channel: "anonymous", event: "profile_fetch" });
    await recordDiscoveryEvent(c, orgId, { storeId: stores.a.id, channel: "anonymous", event: "profile_fetch" });
    await assert.rejects(
      recordDiscoveryEvent(c, orgId, { storeId: stores.a.id, channel: "ucp", event: "order_shipped" }),
      (err) => err.code === "agentic_bad_discovery_event", "only the six discovery events exist",
    );
    const analytics = await getDiscoveryAnalytics(c, orgId, { storeId: stores.a.id, days: 30 });
    const byChannel = Object.fromEntries(analytics.byChannel.map((r) => [r.channel, r]));
    assert.equal(byChannel.ucp.events.profile_fetch, 1, "one UCP profile fetch");
    assert.equal(byChannel.ucp.checkoutStarted, 2, "two UCP checkout starts");
    assert.equal(byChannel.ucp.ordersPlaced, 1, "one UCP order");
    assert.equal(byChannel.ucp.conversionBps, 5000, "1 of 2 checkouts ordered");
    assert.equal(byChannel.acp.events.feed_fetch, 1, "one ACP feed fetch");
    assert.equal(byChannel.acp.conversionBps, null, "no ACP checkouts means no conversion — never zero");
    assert.equal(byChannel.anonymous.events.profile_fetch, 2, "anonymous fetches stay anonymous");
  });
});
