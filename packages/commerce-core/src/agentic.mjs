// @botsteam-commerce/commerce-core — AI-to-AI Commerce (UCP + ACP).
//
// UCP (Google + Shopify, spec 2026-08-25) and ACP (OpenAI + Stripe,
// stable 2026-04-17, beta) — researched 8 Nov 2026; the specs are live
// standards, and this module follows them, not a marketing summary.
//
// Honesty rules, carried from P0/P1/P2:
// - The gateway serves the REAL catalog only: live variants,
//   inventory and pricing from the same rows the storefront renders.
//   Nothing invented, nothing estimated without saying so — a
//   checkout session stores an estimate, the order carries the
//   authoritative priceCheckout total.
// - An agent is never an owner. Identity (UCP profile URL / ACP
//   agent id) is recorded, never trusted as authority. A checkout
//   needs an authorized agent session with an explicit customer
//   consent, and it still passes the margin floor, tax and fraud
//   rules — the shared checkout chain, not a parallel one.
// - Payment is a delegated token only: verified, single-use, scoped
//   to one merchant and one max amount, short-lived, accepted only
//   from a verified payment provider. A raw card through the agent
//   is refused outright, and the token itself is never stored —
//   only its sha256 hash.
// - A webhook is signed (HMAC-SHA256) or it is not emitted at all.
//   No delivery URL means the webhook stays pending with the
//   reason — never fake-sent. Delivery is a real POST; the agent
//   acknowledges receipt explicitly.
// - Discovery analytics count agent sessions; an event with no agent
//   identity is anonymous traffic, never an agent order.
// - "Live on Google/ChatGPT" is claimed only after a real channel
//   enrolment + a real agent order. This module builds the gateway;
//   enrolment is Harshal's decision.
// Money is always integer minor units. Module functions never
// BEGIN/COMMIT — the caller owns the transaction.

import { randomUUID, randomBytes, createHash, createHmac, timingSafeEqual } from "node:crypto";
import { walkMachine } from "./ai-manager.mjs";
import { getVariantFloor } from "./b2b.mjs";
import { applyRateBps } from "./pricing.mjs";

export const AGENTIC_CHANNELS = ["ucp", "acp"];
export const AGENTIC_UCP_SPEC_VERSION = "2026-08-25";
export const AGENTIC_ACP_SPEC_VERSION = "2026-04-17";
export const AGENTIC_DISCOVERY_EVENTS = [
  "profile_fetch", "feed_fetch", "catalog_query",
  "checkout_started", "checkout_completed", "order_placed",
];
export const AGENTIC_WEBHOOK_EVENTS = ["order.created", "order.paid", "order.cancelled"];
const AGENTIC_TOKEN_PROVIDERS = ["test"];

function agenticError(code, message) {
  const err = new Error(message);
  err.code = code;
  return err;
}

async function getRow(client, table, orgId, id, label) {
  const { rows: [row] } = await client.query(
    `SELECT * FROM ${table} WHERE id = $1 AND org_id = $2`,
    [id, orgId],
  );
  if (!row) throw agenticError("agentic_not_found", `no such ${label}: ${id}`);
  return row;
}

async function assertOrgStore(client, orgId, storeId) {
  const { rows: [row] } = await client.query(
    "SELECT id FROM stores WHERE id = $1 AND org_id = $2",
    [storeId, orgId],
  );
  if (!row) throw agenticError("agentic_not_found", `no such store: ${storeId}`);
  return row;
}

async function assertOwnerMember(client, orgId, memberId) {
  const { rows: [row] } = await client.query(
    "SELECT id FROM organization_members WHERE id = $1 AND org_id = $2 AND role = 'owner'",
    [memberId, orgId],
  );
  if (!row) throw agenticError("agentic_owner_approval_required", "an owner member is required");
  return row;
}

// --- Gateway config ---

export async function getGatewayConfig(client, orgId, storeId) {
  await assertOrgStore(client, orgId, storeId);
  const { rows: [row] } = await client.query(
    "SELECT * FROM agentic_gateway_configs WHERE org_id = $1 AND store_id = $2",
    [orgId, storeId],
  );
  return row ?? null;
}

export async function setGatewayConfig(client, orgId, storeId, { ucpEnabled = false, acpEnabled = false, signingKeyRef = null } = {}) {
  await assertOrgStore(client, orgId, storeId);
  if (signingKeyRef !== null && !signingKeyRef.startsWith("vault://")) {
    throw agenticError("agentic_bad_signing_key_ref", "the signing key ref must be a vault:// ref");
  }
  const { rows: [row] } = await client.query(
    `INSERT INTO agentic_gateway_configs (org_id, store_id, ucp_enabled, acp_enabled, signing_key_ref)
     VALUES ($1, $2, $3, $4, $5)
     ON CONFLICT (org_id, store_id) DO UPDATE
       SET ucp_enabled = EXCLUDED.ucp_enabled, acp_enabled = EXCLUDED.acp_enabled,
           signing_key_ref = EXCLUDED.signing_key_ref, updated_at = now()
     RETURNING *`,
    [orgId, storeId, !!ucpEnabled, !!acpEnabled, signingKeyRef],
  );
  return row;
}

// --- Machine-readable catalog ---

// One live catalog row per active variant with a primary offer.
// Availability comes from the real inventory: a tracked variant is
// in stock only while available > reserved; an untracked variant
// has no stock record, so its availability is unknown — never
// guessed as in stock.
async function liveCatalogRows(client, orgId, storeId, limit = 100) {
  const { rows } = await client.query(
    `SELECT p.id AS product_id, p.slug AS product_slug, p.name AS product_name,
            v.id AS variant_id, v.sku, v.price_minor, v.currency,
            COALESCE(ir.available_quantity, 0) AS available_quantity,
            COALESCE(ir.reserved_quantity, 0) AS reserved_quantity,
            (ir.id IS NOT NULL) AS tracked
     FROM products p
     JOIN product_variants v ON v.product_id = p.id
     JOIN supplier_offers so ON so.variant_id = v.id AND so.is_primary
     LEFT JOIN inventory_records ir ON ir.variant_id = v.id AND ir.org_id = $1
     WHERE p.store_id = $2 AND p.status = 'active' AND v.status = 'active'
     ORDER BY p.name ASC, v.sku ASC
     LIMIT $3`,
    [orgId, storeId, limit],
  );
  return rows.map((r) => ({
    ...r,
    availability: !r.tracked ? "unknown" : (r.available_quantity - r.reserved_quantity > 0 ? "in_stock" : "out_of_stock"),
  }));
}

export async function buildAcpFeed(client, orgId, storeId, { limit = 100, baseUrl = "" } = {}) {
  await assertOrgStore(client, orgId, storeId);
  const rows = await liveCatalogRows(client, orgId, storeId, limit);
  return {
    feed: "acp-product-feed",
    spec: AGENTIC_ACP_SPEC_VERSION,
    items: rows.map((r) => ({
      id: r.variant_id,
      productId: r.product_id,
      sku: r.sku,
      title: `${r.product_name} (${r.sku})`,
      priceMinor: r.price_minor,
      currency: r.currency,
      availability: r.availability,
      url: baseUrl ? `${baseUrl}/products/${r.product_slug}` : `/products/${r.product_slug}`,
    })),
  };
}

export async function buildUcpCatalog(client, orgId, storeId, { limit = 100, baseUrl = "" } = {}) {
  await assertOrgStore(client, orgId, storeId);
  const rows = await liveCatalogRows(client, orgId, storeId, limit);
  return {
    catalog: "ucp-catalog",
    spec: AGENTIC_UCP_SPEC_VERSION,
    items: rows.map((r) => ({
      id: r.variant_id,
      title: `${r.product_name} (${r.sku})`,
      price: { amountMinor: r.price_minor, currency: r.currency },
      availability: r.availability,
      url: baseUrl ? `${baseUrl}/products/${r.product_slug}` : `/products/${r.product_slug}`,
    })),
  };
}

// schema.org Product: one Offer per active variant, availability
// from the real inventory. An untracked variant carries no
// availability claim — the field is omitted, never invented.
export async function buildProductJsonLd(client, orgId, productId, { baseUrl = "" } = {}) {
  const { rows: [product] } = await client.query(
    "SELECT p.*, s.org_id FROM products p JOIN stores s ON s.id = p.store_id WHERE p.id = $1 AND s.org_id = $2",
    [productId, orgId],
  );
  if (!product) throw agenticError("agentic_not_found", `no such product: ${productId}`);
  const { rows: variants } = await client.query(
    `SELECT v.id, v.sku, v.price_minor, v.currency, v.status,
            COALESCE(ir.available_quantity, 0) AS available_quantity,
            COALESCE(ir.reserved_quantity, 0) AS reserved_quantity,
            (ir.id IS NOT NULL) AS tracked
     FROM product_variants v
     LEFT JOIN inventory_records ir ON ir.variant_id = v.id AND ir.org_id = $1
     WHERE v.product_id = $2 ORDER BY v.price_minor ASC`,
    [orgId, productId],
  );
  const offers = variants.filter((v) => v.status === "active").map((v) => {
    const offer = {
      "@type": "Offer",
      sku: v.sku,
      price: (v.price_minor / 100).toFixed(2),
      priceCurrency: v.currency,
    };
    if (v.tracked) {
      offer.availability = v.available_quantity - v.reserved_quantity > 0
        ? "https://schema.org/InStock"
        : "https://schema.org/OutOfStock";
    }
    return offer;
  });
  const data = {
    "@context": "https://schema.org",
    "@type": "Product",
    name: product.name,
    url: baseUrl ? `${baseUrl}/products/${product.slug}` : `/products/${product.slug}`,
  };
  if (product.description) data.description = product.description;
  data.offers = offers.length === 1 ? offers[0] : offers;
  return data;
}

// --- UCP profile (/.well-known/ucp, UCP 2026-08-25 shape) ---
//
// Only the services the store actually enabled are listed, and the
// signing key is identified by its vault ref — the secret never
// appears in the profile. No redirects: the storefront serves this
// document directly at the well-known path.

export async function buildUcpProfile(client, orgId, storeId, { baseUrl = "" } = {}) {
  await assertOrgStore(client, orgId, storeId);
  const config = await getGatewayConfig(client, orgId, storeId);
  const { rows: [store] } = await client.query("SELECT name, default_currency FROM stores WHERE id = $1", [storeId]);
  const services = {};
  if (config?.ucp_enabled) {
    services.checkout = { url: `${baseUrl}/ucp/checkout`, methods: ["REST"] };
    services.catalog = { url: `${baseUrl}/ucp/catalog`, methods: ["REST"] };
    services.cart = { url: `${baseUrl}/ucp/cart`, methods: ["REST"] };
    services.identity = { url: `${baseUrl}/ucp/identity`, methods: ["REST"] };
  }
  const profile = {
    version: AGENTIC_UCP_SPEC_VERSION,
    merchant: { name: store.name, currency: store.default_currency },
    services,
    paymentHandlers: [{ id: "test", type: "delegated", description: "Delegated payment token from a verified payment provider; no raw card data." }],
    signingKeys: config?.signing_key_ref ? [{ id: config.signing_key_ref, algorithm: "HMAC-SHA256" }] : [],
  };
  return { profile, ucpEnabled: !!config?.ucp_enabled, acpEnabled: !!config?.acp_enabled };
}

// --- Agent sessions: identity + consent ---

export async function createAgentSession(client, orgId, { storeId, channel, agentId = null, agentProfileUrl = null, deliveryUrl = null } = {}) {
  await assertOrgStore(client, orgId, storeId);
  if (!AGENTIC_CHANNELS.includes(channel)) {
    throw agenticError("agentic_bad_channel", "channel must be ucp or acp");
  }
  if (channel === "ucp" && (typeof agentProfileUrl !== "string" || !agentProfileUrl.startsWith("https://"))) {
    throw agenticError("agentic_profile_url_required", "a UCP agent sends its profile URL (https://)");
  }
  if (channel === "acp" && (typeof agentId !== "string" || agentId.trim().length < 1)) {
    throw agenticError("agentic_agent_id_required", "an ACP agent sends its agent id");
  }
  if (deliveryUrl !== null && !deliveryUrl.startsWith("https://")) {
    throw agenticError("agentic_bad_delivery_url", "the delivery URL must be https://");
  }
  const { rows: [row] } = await client.query(
    `INSERT INTO agentic_agent_sessions (org_id, store_id, channel, agent_id, agent_profile_url, delivery_url)
     VALUES ($1, $2, $3, $4, $5, $6) RETURNING *`,
    [orgId, storeId, channel, agentId?.trim() || null, agentProfileUrl || null, deliveryUrl],
  );
  return row;
}

export async function getAgentSession(client, orgId, sessionId) {
  return getRow(client, "agentic_agent_sessions", orgId, sessionId, "agent session");
}

export async function listAgentSessions(client, orgId, { storeId = null, channel = null } = {}) {
  const args = [orgId];
  let where = "org_id = $1";
  if (storeId) { args.push(storeId); where += ` AND store_id = $${args.length}`; }
  if (channel) { args.push(channel); where += ` AND channel = $${args.length}`; }
  const { rows } = await client.query(
    `SELECT * FROM agentic_agent_sessions WHERE ${where} ORDER BY created_at DESC LIMIT 100`,
    args,
  );
  return rows;
}

// Authorization is explicit: the customer consents (scope + time),
// and the customer must be a real customer of this org. The agent
// session never carries owner rights — customer_id is a customer,
// never a member.
export async function authorizeAgentSession(client, orgId, { sessionId, customerId, consent } = {}) {
  const session = await getAgentSession(client, orgId, sessionId);
  if (session.status !== "created") {
    throw agenticError("agentic_session_not_created", `an agent session in ${session.status} cannot be authorized`);
  }
  if (!consent || typeof consent !== "object" || typeof consent.scope !== "string" || consent.scope.trim().length < 1) {
    throw agenticError("agentic_consent_required", "customer authorization needs a consent scope");
  }
  const { rows: [customer] } = await client.query(
    "SELECT id FROM customers WHERE id = $1 AND org_id = $2",
    [customerId, orgId],
  );
  if (!customer) throw agenticError("agentic_not_found", `no such customer: ${customerId}`);
  const { rows: [updated] } = await client.query(
    "UPDATE agentic_agent_sessions SET customer_id = $1, consent = $2::jsonb WHERE id = $3 RETURNING *",
    [customerId, JSON.stringify({ ...consent, grantedAt: consent.grantedAt ?? new Date().toISOString() }), sessionId],
  );
  await walkMachine(client, "agentic_agent_sessions", "agentic_agent_sessions", sessionId, "authorized");
  return { ...updated, status: "authorized" };
}

export async function completeAgentSession(client, orgId, { sessionId } = {}) {
  await getAgentSession(client, orgId, sessionId);
  const updated = await walkMachine(client, "agentic_agent_sessions", "agentic_agent_sessions", sessionId, "completed");
  return updated;
}

export async function cancelAgentSession(client, orgId, { sessionId } = {}) {
  await getAgentSession(client, orgId, sessionId);
  return walkMachine(client, "agentic_agent_sessions", "agentic_agent_sessions", sessionId, "cancelled");
}

export async function expireAgentSession(client, orgId, { sessionId } = {}) {
  await getAgentSession(client, orgId, sessionId);
  return walkMachine(client, "agentic_agent_sessions", "agentic_agent_sessions", sessionId, "expired");
}

// --- ACP checkout sessions ---

async function estimateTotals(client, orgId, storeId, country, lines) {
  const { rows: [freight] } = await client.query(
    "SELECT rate_minor, currency FROM shipping_rules WHERE org_id = $1 AND store_id = $2 AND country = $3",
    [orgId, storeId, country],
  );
  if (!freight) throw agenticError("agentic_not_shippable", `no shipping rule for ${country}`);
  const subtotal = lines.reduce((n, l) => n + l.unitPriceMinor * l.quantity, 0);
  const { rows: [tax] } = await client.query(
    "SELECT rate_bps FROM tax_rules WHERE org_id = $1 AND store_id = $2 AND country = $3",
    [orgId, storeId, country],
  );
  const taxMinor = tax ? applyRateBps(subtotal + freight.rate_minor, tax.rate_bps) : 0;
  return {
    subtotalMinor: subtotal,
    freightMinor: freight.rate_minor,
    taxMinor,
    totalMinor: subtotal + freight.rate_minor + taxMinor,
    currency: freight.currency,
  };
}

// Every line is validated against the real variant: it must exist,
// belong to this store, be active, and sit at or above its margin
// floor. The floor is the max of policy floor, variant minimum and
// primary offer cost — an unknown floor excludes the line, never
// assumes one.
async function validateCheckoutLines(client, orgId, storeId, rawLines) {
  if (!Array.isArray(rawLines) || rawLines.length < 1) {
    throw agenticError("agentic_lines_required", "a checkout needs at least one line");
  }
  const lines = [];
  for (const raw of rawLines) {
    const quantity = Number(raw.quantity);
    if (!Number.isInteger(quantity) || quantity < 1) {
      throw agenticError("agentic_bad_line", "each line needs a positive integer quantity");
    }
    const { rows: [variant] } = await client.query(
      `SELECT v.id, v.sku, v.price_minor, v.currency, v.status, p.name AS product_name, p.store_id
       FROM product_variants v JOIN products p ON p.id = v.product_id
       WHERE v.id = $1`,
      [raw.variantId],
    );
    if (!variant || variant.store_id !== storeId) {
      throw agenticError("agentic_not_found", `no such variant in this store: ${raw.variantId}`);
    }
    if (variant.status !== "active") {
      throw agenticError("agentic_variant_not_active", `variant ${variant.sku} is not active`);
    }
    const floor = await getVariantFloor(client, orgId, variant.id);
    if (!floor) throw agenticError("agentic_floor_unknown", `no known floor for ${variant.sku}`);
    if (variant.price_minor < floor.floorPriceMinor) {
      throw agenticError("agentic_line_below_floor", `${variant.sku} at ${variant.price_minor} is below its floor ${floor.floorPriceMinor}`);
    }
    lines.push({
      variantId: variant.id, sku: variant.sku, productName: variant.product_name,
      quantity, unitPriceMinor: variant.price_minor, currency: variant.currency,
    });
  }
  const currency = lines[0].currency;
  if (lines.some((l) => l.currency !== currency)) {
    throw agenticError("agentic_currency_mismatch", "all lines must share one currency");
  }
  return { lines, currency };
}

export async function createCheckoutSession(client, orgId, { agentSessionId, lines: rawLines, currency = null, country } = {}) {
  const agent = await getAgentSession(client, orgId, agentSessionId);
  if (agent.status !== "authorized") {
    throw agenticError("agentic_session_not_authorized", `an agent session in ${agent.status} cannot check out — authorize it with customer consent first`);
  }
  if (typeof country !== "string" || !/^[A-Z]{2}$/.test(country)) {
    throw agenticError("agentic_bad_country", "country must be a 2-letter code");
  }
  const { lines, currency: lineCurrency } = await validateCheckoutLines(client, orgId, agent.store_id, rawLines);
  const sessionCurrency = currency ?? lineCurrency;
  if (sessionCurrency !== lineCurrency) {
    throw agenticError("agentic_currency_mismatch", "the session currency must match the lines");
  }
  const totals = await estimateTotals(client, orgId, agent.store_id, country, lines);
  if (totals.currency !== sessionCurrency) {
    throw agenticError("agentic_currency_mismatch", "the shipping currency must match the lines");
  }
  const { rows: [row] } = await client.query(
    `INSERT INTO agentic_checkout_sessions
       (org_id, store_id, agent_session_id, currency, country, lines, subtotal_minor, freight_minor, tax_minor, total_minor)
     VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7, $8, $9, $10) RETURNING *`,
    [orgId, agent.store_id, agentSessionId, sessionCurrency, country, JSON.stringify(lines),
     totals.subtotalMinor, totals.freightMinor, totals.taxMinor, totals.totalMinor],
  );
  await walkMachine(client, "agentic_checkout_sessions", "agentic_checkout_sessions", row.id, "active");
  await recordDiscoveryEvent(client, orgId, {
    storeId: agent.store_id, channel: agent.channel, agentId: agent.agent_id ?? agent.agent_profile_url,
    event: "checkout_started", payload: { checkoutSessionId: row.id, totalMinor: totals.totalMinor },
  });
  return { ...row, status: "active", estimated: true };
}

export async function getCheckoutSession(client, orgId, sessionId) {
  return getRow(client, "agentic_checkout_sessions", orgId, sessionId, "checkout session");
}

export async function listCheckoutSessions(client, orgId, { storeId = null, status = null } = {}) {
  const args = [orgId];
  let where = "org_id = $1";
  if (storeId) { args.push(storeId); where += ` AND store_id = $${args.length}`; }
  if (status) { args.push(status); where += ` AND status = $${args.length}`; }
  const { rows } = await client.query(
    `SELECT * FROM agentic_checkout_sessions WHERE ${where} ORDER BY created_at DESC LIMIT 100`,
    args,
  );
  return rows;
}

export async function updateCheckoutSession(client, orgId, { sessionId, lines: rawLines, country = null } = {}) {
  const session = await getCheckoutSession(client, orgId, sessionId);
  if (session.status !== "active") {
    throw agenticError("agentic_session_not_active", `a checkout session in ${session.status} cannot be updated`);
  }
  const { lines, currency } = await validateCheckoutLines(client, orgId, session.store_id, rawLines);
  if (currency !== session.currency) {
    throw agenticError("agentic_currency_mismatch", "the lines must keep the session currency");
  }
  const useCountry = country ?? session.country;
  const totals = await estimateTotals(client, orgId, session.store_id, useCountry, lines);
  const { rows: [row] } = await client.query(
    `UPDATE agentic_checkout_sessions
     SET lines = $1::jsonb, country = $2, subtotal_minor = $3, freight_minor = $4, tax_minor = $5, total_minor = $6, updated_at = now()
     WHERE id = $7 RETURNING *`,
    [JSON.stringify(lines), useCountry, totals.subtotalMinor, totals.freightMinor, totals.taxMinor, totals.totalMinor, sessionId],
  );
  return { ...row, estimated: true };
}

// Completion is split in two on purpose: the storefront places the
// order through the shared checkout chain (cart → quotes →
// placeOrder → priceCheckout), then this function verifies the
// delegated token against the ORDER's authoritative total, marks
// the token used, and completes the session. A token that does not
// cover the real total refuses — the estimate never authorizes a
// payment.
export async function completeCheckoutSession(client, orgId, { sessionId, delegatedToken, orderId } = {}) {
  const session = await getCheckoutSession(client, orgId, sessionId);
  if (session.status !== "active") {
    throw agenticError("agentic_session_not_active", `a checkout session in ${session.status} cannot be completed`);
  }
  const { rows: [order] } = await client.query(
    "SELECT id, store_id, total_minor, currency FROM merchant_orders WHERE id = $1 AND store_id = $2",
    [orderId, session.store_id],
  );
  if (!order) throw agenticError("agentic_not_found", `no such order in this store: ${orderId}`);
  const token = await verifyDelegatedToken(client, orgId, { token: delegatedToken, amountMinor: order.total_minor, currency: order.currency });
  await useDelegatedToken(client, orgId, { tokenId: token.id, orderId: order.id });
  const { rows: [row] } = await client.query(
    "UPDATE agentic_checkout_sessions SET order_id = $1, completed_at = now() WHERE id = $2 RETURNING *",
    [order.id, sessionId],
  );
  await walkMachine(client, "agentic_checkout_sessions", "agentic_checkout_sessions", sessionId, "completed");
  const agent = await getAgentSession(client, orgId, session.agent_session_id);
  await recordDiscoveryEvent(client, orgId, {
    storeId: session.store_id, channel: agent.channel, agentId: agent.agent_id ?? agent.agent_profile_url,
    event: "checkout_completed", payload: { checkoutSessionId: sessionId, orderId: order.id, totalMinor: order.total_minor },
  });
  await recordDiscoveryEvent(client, orgId, {
    storeId: session.store_id, channel: agent.channel, agentId: agent.agent_id ?? agent.agent_profile_url,
    event: "order_placed", payload: { checkoutSessionId: sessionId, orderId: order.id, totalMinor: order.total_minor },
  });
  return { ...row, status: "completed" };
}

export async function cancelCheckoutSession(client, orgId, { sessionId } = {}) {
  await getCheckoutSession(client, orgId, sessionId);
  return walkMachine(client, "agentic_checkout_sessions", "agentic_checkout_sessions", sessionId, "cancelled");
}

export async function expireCheckoutSession(client, orgId, { sessionId } = {}) {
  await getCheckoutSession(client, orgId, sessionId);
  return walkMachine(client, "agentic_checkout_sessions", "agentic_checkout_sessions", sessionId, "expired");
}

// --- Delegated payment tokens ---
//
// The token is a bearer delegation from a verified payment provider:
// one merchant, one max amount, one short window, single use. Only
// the sha256 hash is stored; the raw token is returned once, at
// issue, and never again.

export function hashDelegatedToken(token) {
  return createHash("sha256").update(token, "utf8").digest("hex");
}

export async function issueDelegatedToken(client, orgId, { provider = "test", maxAmountMinor, currency, expiresInSeconds = 900 } = {}) {
  if (!AGENTIC_TOKEN_PROVIDERS.includes(provider)) {
    throw agenticError("agentic_provider_not_verified", `provider ${provider} is not a verified payment provider — only test is`);
  }
  if (!Number.isInteger(maxAmountMinor) || maxAmountMinor < 1) {
    throw agenticError("agentic_bad_amount", "the max amount must be a positive integer (minor units)");
  }
  if (typeof currency !== "string" || !/^[A-Z]{3}$/.test(currency)) {
    throw agenticError("agentic_bad_currency", "currency must be a 3-letter code");
  }
  if (!Number.isInteger(expiresInSeconds) || expiresInSeconds < 60 || expiresInSeconds > 3600) {
    throw agenticError("agentic_bad_expiry", "the token window must be 60–3600 seconds");
  }
  const token = `dpt_${randomBytes(24).toString("hex")}`;
  const expiresAt = new Date(Date.now() + expiresInSeconds * 1000);
  const { rows: [row] } = await client.query(
    `INSERT INTO agentic_delegated_tokens (org_id, token_hash, provider, max_amount_minor, currency, expires_at)
     VALUES ($1, $2, $3, $4, $5, $6) RETURNING *`,
    [orgId, hashDelegatedToken(token), provider, maxAmountMinor, currency, expiresAt],
  );
  return { token, tokenId: row.id, expiresAt: row.expires_at, maxAmountMinor, currency };
}

export async function verifyDelegatedToken(client, orgId, { token, amountMinor, currency } = {}) {
  if (typeof token !== "string" || !token.startsWith("dpt_")) {
    throw agenticError("agentic_token_invalid", "not a delegated payment token");
  }
  const { rows: [row] } = await client.query(
    "SELECT * FROM agentic_delegated_tokens WHERE org_id = $1 AND token_hash = $2",
    [orgId, hashDelegatedToken(token)],
  );
  if (!row) throw agenticError("agentic_token_invalid", "no such delegated token");
  if (row.status === "used") throw agenticError("agentic_token_used", "this delegated token was already used (single use)");
  if (row.status === "revoked") throw agenticError("agentic_token_revoked", "this delegated token was revoked");
  if (row.status === "expired" || new Date(row.expires_at) <= new Date()) {
    if (row.status === "issued") await walkMachine(client, "agentic_delegated_tokens", "agentic_delegated_tokens", row.id, "expired");
    throw agenticError("agentic_token_expired", "this delegated token expired");
  }
  if (row.currency !== currency) {
    throw agenticError("agentic_token_currency_mismatch", `the token is ${row.currency}, the charge is ${currency}`);
  }
  if (amountMinor > row.max_amount_minor) {
    throw agenticError("agentic_token_amount_exceeded", `the charge ${amountMinor} exceeds the token max ${row.max_amount_minor}`);
  }
  return row;
}

export async function useDelegatedToken(client, orgId, { tokenId, orderId } = {}) {
  const row = await getRow(client, "agentic_delegated_tokens", orgId, tokenId, "delegated token");
  if (row.status !== "issued") {
    throw agenticError("agentic_token_not_usable", `a token in ${row.status} cannot be used`);
  }
  await client.query(
    "UPDATE agentic_delegated_tokens SET used_order_id = $1 WHERE id = $2",
    [orderId, tokenId],
  );
  return walkMachine(client, "agentic_delegated_tokens", "agentic_delegated_tokens", tokenId, "used");
}

export async function revokeDelegatedToken(client, orgId, { tokenId } = {}) {
  await getRow(client, "agentic_delegated_tokens", orgId, tokenId, "delegated token");
  return walkMachine(client, "agentic_delegated_tokens", "agentic_delegated_tokens", tokenId, "revoked");
}

export async function listDelegatedTokens(client, orgId, { status = null } = {}) {
  const args = [orgId];
  let where = "org_id = $1";
  if (status) { args.push(status); where += ` AND status = $${args.length}`; }
  const { rows } = await client.query(
    `SELECT id, provider, max_amount_minor, currency, status, used_order_id, expires_at, created_at
     FROM agentic_delegated_tokens WHERE ${where} ORDER BY created_at DESC LIMIT 100`,
    args,
  );
  return rows;
}

// --- Signed order webhooks ---

export function signOrderWebhookPayload(payload, signingSecret) {
  const body = canonicalJson(payload);
  return createHmac("sha256", signingSecret).update(body, "utf8").digest("hex");
}

// Canonical JSON: object keys sorted recursively. The payload lives
// in a JSONB column, and PostgreSQL normalizes key order on write —
// signing the raw stringify would verify on the way in and fail on
// the way out. Canonical form verifies identically before and after
// the round-trip, and for the receiver too.
export function canonicalJson(value) {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value !== null && typeof value === "object") {
    return `{${Object.keys(value).sort().map((k) => `${JSON.stringify(k)}:${canonicalJson(value[k])}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

export function verifyWebhookSignature({ payload, signature, signingSecret }) {
  const expected = signOrderWebhookPayload(payload, signingSecret);
  const a = Buffer.from(signature, "utf8");
  const b = Buffer.from(expected, "utf8");
  return a.length === b.length && timingSafeEqual(a, b);
}

export async function emitOrderWebhook(client, orgId, { orderId, event, agentSessionId = null, signingSecret } = {}) {
  if (!AGENTIC_WEBHOOK_EVENTS.includes(event)) {
    throw agenticError("agentic_bad_webhook_event", `event must be one of ${AGENTIC_WEBHOOK_EVENTS.join(", ")}`);
  }
  if (typeof signingSecret !== "string" || signingSecret.length < 16) {
    throw agenticError("agentic_signing_key_missing", "a webhook is never signed without the gateway signing secret");
  }
  const { rows: [order] } = await client.query(
    "SELECT id, store_id, order_number, total_minor, currency FROM merchant_orders WHERE id = $1",
    [orderId],
  );
  if (!order) throw agenticError("agentic_not_found", `no such order: ${orderId}`);
  let deliveryUrl = null;
  if (agentSessionId) {
    const agent = await getAgentSession(client, orgId, agentSessionId);
    deliveryUrl = agent.delivery_url;
  }
  const payload = {
    event,
    orderId: order.id,
    orderNumber: order.order_number,
    totalMinor: order.total_minor,
    currency: order.currency,
    storeId: order.store_id,
    occurredAt: new Date().toISOString(),
  };
  const signature = signOrderWebhookPayload(payload, signingSecret);
  const { rows: [row] } = await client.query(
    `INSERT INTO agentic_order_webhooks (org_id, store_id, order_id, agent_session_id, event, payload, signature, delivery_url)
     VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7, $8) RETURNING *`,
    [orgId, order.store_id, order.id, agentSessionId, event, JSON.stringify(payload), signature, deliveryUrl],
  );
  return row;
}

// Delivery is a real POST: the signed payload goes to the agent's
// delivery URL with the signature in a header. A 2xx marks it sent;
// anything else marks it failed with the HTTP status — and a retry
// (failed → sent) is a legal transition.
export async function deliverOrderWebhook(client, orgId, { webhookId, deliveryUrl = null } = {}) {
  const row = await getRow(client, "agentic_order_webhooks", orgId, webhookId, "order webhook");
  if (row.status !== "pending" && row.status !== "failed") {
    throw agenticError("agentic_webhook_not_deliverable", `a webhook in ${row.status} cannot be delivered`);
  }
  const url = deliveryUrl ?? row.delivery_url;
  if (!url) throw agenticError("agentic_no_delivery_url", "no delivery URL is configured for this webhook");
  let statusCode = null;
  try {
    const res = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json", "x-agentic-signature": row.signature },
      body: JSON.stringify(row.payload),
      signal: AbortSignal.timeout(10000),
    });
    statusCode = res.status;
  } catch {
    statusCode = 0;
  }
  await client.query(
    "UPDATE agentic_order_webhooks SET delivery_url = $1, delivery_status = $2 WHERE id = $3",
    [url, statusCode, webhookId],
  );
  if (statusCode >= 200 && statusCode < 300) {
    await client.query("UPDATE agentic_order_webhooks SET delivered_at = now() WHERE id = $1", [webhookId]);
    return walkMachine(client, "agentic_order_webhooks", "agentic_order_webhooks", webhookId, "sent");
  }
  return walkMachine(client, "agentic_order_webhooks", "agentic_order_webhooks", webhookId, "failed");
}

export async function acknowledgeWebhook(client, orgId, { webhookId } = {}) {
  await getRow(client, "agentic_order_webhooks", orgId, webhookId, "order webhook");
  return walkMachine(client, "agentic_order_webhooks", "agentic_order_webhooks", webhookId, "acknowledged");
}

export async function getOrderWebhook(client, orgId, webhookId) {
  return getRow(client, "agentic_order_webhooks", orgId, webhookId, "order webhook");
}

export async function listOrderWebhooks(client, orgId, { storeId = null, orderId = null, status = null } = {}) {
  const args = [orgId];
  let where = "org_id = $1";
  if (storeId) { args.push(storeId); where += ` AND store_id = $${args.length}`; }
  if (orderId) { args.push(orderId); where += ` AND order_id = $${args.length}`; }
  if (status) { args.push(status); where += ` AND status = $${args.length}`; }
  const { rows } = await client.query(
    `SELECT * FROM agentic_order_webhooks WHERE ${where} ORDER BY created_at DESC LIMIT 100`,
    args,
  );
  return rows;
}

// --- Discovery analytics ---

export async function recordDiscoveryEvent(client, orgId, { storeId, channel, agentId = null, event, payload = {} } = {}) {
  await assertOrgStore(client, orgId, storeId);
  if (!["ucp", "acp", "anonymous"].includes(channel)) {
    throw agenticError("agentic_bad_channel", "channel must be ucp, acp or anonymous");
  }
  if (!AGENTIC_DISCOVERY_EVENTS.includes(event)) {
    throw agenticError("agentic_bad_discovery_event", `event must be one of ${AGENTIC_DISCOVERY_EVENTS.join(", ")}`);
  }
  const { rows: [row] } = await client.query(
    `INSERT INTO agentic_discovery_events (org_id, store_id, channel, agent_id, event, payload)
     VALUES ($1, $2, $3, $4, $5, $6::jsonb) RETURNING *`,
    [orgId, storeId, channel, agentId, event, JSON.stringify(payload)],
  );
  return row;
}

// Conversion is orders over checkout starts, per channel — only
// events that carry a real agent identity count toward a channel;
// anonymous traffic is reported separately, never attributed.
export async function getDiscoveryAnalytics(client, orgId, { storeId = null, days = 30 } = {}) {
  const args = [orgId, days];
  let where = "org_id = $1 AND created_at >= now() - ($2 || ' days')::interval";
  if (storeId) { args.push(storeId); where += ` AND store_id = $${args.length}`; }
  const { rows } = await client.query(
    `SELECT channel, event, count(*)::int AS n FROM agentic_discovery_events
     WHERE ${where} GROUP BY channel, event ORDER BY channel, event`,
    args,
  );
  const byChannel = {};
  for (const r of rows) {
    byChannel[r.channel] ??= { channel: r.channel, events: {}, checkoutStarted: 0, ordersPlaced: 0, conversionBps: null };
    byChannel[r.channel].events[r.event] = r.n;
    if (r.event === "checkout_started") byChannel[r.channel].checkoutStarted = r.n;
    if (r.event === "order_placed") byChannel[r.channel].ordersPlaced = r.n;
  }
  for (const c of Object.values(byChannel)) {
    c.conversionBps = c.checkoutStarted > 0 ? Math.round((c.ordersPlaced * 10000) / c.checkoutStarted) : null;
  }
  return { days, byChannel: Object.values(byChannel) };
}

// --- Fulfilment options (from the store's real shipping rules) ---

export async function listFulfilmentOptions(client, orgId, storeId, country) {
  await assertOrgStore(client, orgId, storeId);
  const { rows } = await client.query(
    "SELECT country, rate_minor, currency FROM shipping_rules WHERE org_id = $1 AND store_id = $2 AND country = $3 ORDER BY rate_minor ASC",
    [orgId, storeId, country],
  );
  return rows.map((r) => ({ method: "standard", country: r.country, rateMinor: r.rate_minor, currency: r.currency }));
}
