// Real-HTTP tests for the Agentic Commerce surface: the UCP profile,
// the ACP feed, the JSON-LD availability, the ACP checkout sessions
// end-to-end (authorize -> create -> update -> complete with a
// delegated token -> signed webhook delivered to a real receiver),
// the UCP single-call checkout, and the admin pages.
import test from "node:test";
import { createCsrfToken } from "./csrf.mjs";
import assert from "node:assert/strict";
import http from "node:http";
import { randomUUID } from "node:crypto";
import { createStorefrontServer } from "./server.mjs";
import { setupTestDb, teardownTestDb, asOrg, hasDb, skipReason } from "../../../packages/commerce-core/src/db-setup.mjs";
import { sha256Hex } from "../../api/src/auth.mjs";

process.env.CSRF_SECRET="b2b-test-secret-do-not-use-in-production"
process.env.AGENTIC_WEBHOOK_SECRET = "agentic-pages-signing-secret";

let ctx;
let storefront;
let port;
const HOST = "agentic.example.test";
let orgId;
let ownerToken;
let storeId;
let variantId;

const jar = {};
function request({ method = "GET", path, extraCookie, body, headers: extraHeaders = {} }) {
  const cookies = { ...jar };
  if (extraCookie) {
    const [k, v] = extraCookie.split("=", 2);
    cookies[k] = v;
  }
  const headers = { host: HOST, ...extraHeaders };
  const cookieHeader = Object.entries(cookies).map(([k, v]) => `${k}=${v}`).join("; ");
  if (cookieHeader) headers.cookie = cookieHeader;
  let payload;
  if (method === "POST" && cookies.owner_token) {
    const params = new URLSearchParams(body ?? "");
    params.set("csrf_token", createCsrfToken(cookies.owner_token, process.env.CSRF_SECRET));
    body = Object.fromEntries(params.entries());
  }
  if (body) {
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

// JSON API calls to the gateway (no CSRF — these are public API
// routes, not admin forms).
function api({ method = "GET", path, body = null, headers = {} }) {
  const payload = body === null ? null : JSON.stringify(body);
  return new Promise((resolve, reject) => {
    const req = http.request({
      hostname: "127.0.0.1", port, path, method,
      headers: { host: HOST, ...(payload ? { "content-type": "application/json", "content-length": Buffer.byteLength(payload) } : {}), ...headers },
    }, (res) => {
      let data = "";
      res.on("data", (chunk) => (data += chunk));
      res.on("end", () => resolve({ status: res.statusCode, body: data, json: data ? JSON.parse(data) : null, headers: res.headers }));
    });
    req.on("error", reject);
    if (payload) req.write(payload);
    req.end();
  });
}

test.before(async () => {
  if (!hasDb) return;
  ctx = await setupTestDb();
  storefront = createStorefrontServer(ctx.app);
  port = await storefront.listen(0);
  orgId = randomUUID();
  await asOrg(ctx.app, orgId, async (c) => {
    await c.query("INSERT INTO organizations (id, slug, name) VALUES ($1, $2, $3)", [orgId, "agentic-pages-org", "Agentic Pages Org"]);
    const { rows: [brand] } = await c.query("INSERT INTO brands (org_id, slug, name) VALUES ($1, 'agentic-pages-brand', 'Agentic Pages Brand') RETURNING id", [orgId]);
    const { rows: [store] } = await c.query(
      "INSERT INTO stores (org_id, brand_id, slug, name, default_currency, default_country) VALUES ($1, $2, 'agentic-pages-store', 'Agentic Pages Store', 'USD', 'US') RETURNING id",
      [orgId, brand.id],
    );
    storeId = store.id;
    await c.query("INSERT INTO domains (store_id, hostname, is_primary, verified_at) VALUES ($1, $2, true, now())", [store.id, HOST]);
    const { rows: [product] } = await c.query(
      "INSERT INTO products (store_id, brand_id, slug, name, status) VALUES ($1, $2, 'agentic-pages-a', 'Agentic Pages A', 'active') RETURNING id",
      [store.id, brand.id],
    );
    const { rows: [variant] } = await c.query(
      "INSERT INTO product_variants (product_id, sku, price_minor, currency, status) VALUES ($1, 'AGENTIC-PAGES-A', 1999, 'USD', 'active') RETURNING id",
      [product.id],
    );
    variantId = variant.id;
    const { rows: [supplier] } = await c.query("INSERT INTO suppliers (org_id, name, adapter) VALUES ($1, 'Agentic Pages Supplier', 'test') RETURNING id", [orgId]);
    const { rows: [sp] } = await c.query("INSERT INTO supplier_products (supplier_id, supplier_sku, title) VALUES ($1, 'AGENTIC-PAGES-A-SUP', 'Agentic Pages Supply') RETURNING id", [supplier.id]);
    await c.query("INSERT INTO supplier_offers (variant_id, supplier_product_id, cost_minor, currency, lead_time_days, is_primary) VALUES ($1, $2, 1000, 'USD', 5, true)", [variant.id, sp.id]);
    await c.query("INSERT INTO inventory_records (org_id, variant_id, location_id, supplier_id, available_quantity, reserved_quantity) VALUES ($1, $2, 'default', $3, 10, 0)", [orgId, variant.id, supplier.id]);
    await c.query("INSERT INTO shipping_rules (org_id, store_id, country, rate_minor, currency) VALUES ($1, $2, 'US', 499, 'USD')", [orgId, store.id]);
    await c.query("INSERT INTO tax_rules (org_id, store_id, country, name, rate_bps, inclusive) VALUES ($1, $2, 'US', 'US Sales Tax', 1000, false)", [orgId, store.id]);
    const { rows: [member] } = await c.query(
      "INSERT INTO organization_members (org_id, user_id, role) VALUES ($1, $2, 'owner') RETURNING id",
      [orgId, randomUUID()],
    );
    ownerToken = randomUUID();
    await c.query(
      "INSERT INTO owner_sessions (org_id, member_id, session_token_hash, expires_at) VALUES ($1, $2, $3, now() + interval '1 day')",
      [orgId, member.id, sha256Hex(ownerToken)],
    );
  });
});

test.after(async () => {
  if (storefront) await storefront.close();
  if (ctx) await teardownTestDb(ctx);
});

test("agentic pages: gateway, profile, feed, JSON-LD, ACP checkout end-to-end, UCP checkout, admin", { skip: !hasDb && skipReason }, async () => {
  // The gateway is off: the profile lists no services, the feed refuses.
  const profileOff = await api({ path: "/.well-known/ucp" });
  assert.equal(profileOff.status, 200);
  assert.equal(profileOff.json.version, "2026-08-25");
  assert.deepEqual(profileOff.json.services, {});
  const feedOff = await api({ path: "/acp/feed" });
  assert.equal(feedOff.status, 403);
  assert.equal(feedOff.json.error.code, "agentic_gateway_disabled");

  // Admin: hub, then enable both channels.
  const hub = await asAdminPath("/admin/agentic");
  assert.equal(hub.status, 200);
  assert.match(hub.body, /Agentic Commerce/);
  const gatewayPage = await asAdminPath("/admin/agentic/gateway");
  assert.equal(gatewayPage.status, 200);
  const saved = await asAdminPath("/admin/agentic/gateway", "POST", {
    store_id: storeId, ucp_enabled: "1", acp_enabled: "1", signing_key_ref: "vault://agentic/pages-key",
  });
  assert.equal(saved.status, 303);

  // The profile now lists the checkout capability; the feed serves
  // the real variant, in stock; the PDP JSON-LD says InStock.
  const profile = await api({ path: "/.well-known/ucp", headers: { "ucp-agent": "https://agent.example.test/profile" } });
  assert.equal(profile.status, 200);
  assert.equal(profile.json.services.checkout.url, "https://agentic.example.test/ucp/checkout");
  assert.equal(profile.json.signingKeys[0].id, "vault://agentic/pages-key");
  assert.ok(!JSON.stringify(profile.json).includes("agentic-pages-signing-secret"), "no secret in the profile");
  const feed = await api({ path: "/acp/feed" });
  assert.equal(feed.status, 200);
  assert.equal(feed.json.items.length, 1);
  assert.equal(feed.json.items[0].sku, "AGENTIC-PAGES-A");
  assert.equal(feed.json.items[0].availability, "in_stock");
  assert.equal(feed.json.items[0].priceMinor, 1999);
  const pdp = await request({ path: "/products/agentic-pages-a" });
  assert.equal(pdp.status, 200);
  assert.match(pdp.body, /"https:\/\/schema.org\/InStock"/);

  // ACP: agent session -> authorize -> checkout -> update -> complete.
  const sessionRes = await api({ method: "POST", path: "/acp/agent-sessions", body: { channel: "acp", agentId: "chatgpt-pages-1", deliveryUrl: "https://agent.example.test/hooks" } });
  assert.equal(sessionRes.status, 201);
  const agentSessionId = sessionRes.json.agentSession.id;
  const unauthorized = await api({ method: "POST", path: "/acp/checkout-sessions", body: { agentSessionId, lines: [{ variantId, quantity: 1 }], country: "US" } });
  assert.equal(unauthorized.status, 403);
  assert.equal(unauthorized.json.error.code, "agentic_session_not_authorized");
  const authorized = await api({ method: "POST", path: `/acp/agent-sessions/${agentSessionId}/authorize`, body: { customerEmail: "agent-buyer@example.test", customerName: "Agent Buyer", consent: { scope: "checkout", purpose: "buy on my behalf" } } });
  assert.equal(authorized.status, 200);
  assert.equal(authorized.json.agentSession.status, "authorized");
  const created = await api({ method: "POST", path: "/acp/checkout-sessions", body: { agentSessionId, lines: [{ variantId, quantity: 1 }], country: "US" } });
  assert.equal(created.status, 201);
  const checkoutId = created.json.checkoutSession.id;
  assert.equal(created.json.checkoutSession.total_minor, 2748);
  assert.equal(created.json.checkoutSession.status, "active");
  const retrieved = await api({ path: `/acp/checkout-sessions/${checkoutId}` });
  assert.equal(retrieved.status, 200);
  assert.equal(retrieved.json.checkoutSession.id, checkoutId);
  const updated = await api({ method: "POST", path: `/acp/checkout-sessions/${checkoutId}/update`, body: { lines: [{ variantId, quantity: 2 }] } });
  assert.equal(updated.status, 200);
  assert.equal(updated.json.checkoutSession.total_minor, 4947);
  const backToOne = await api({ method: "POST", path: `/acp/checkout-sessions/${checkoutId}/update`, body: { lines: [{ variantId, quantity: 1 }] } });
  assert.equal(backToOne.json.checkoutSession.total_minor, 2748);

  // A delegated token from the admin (shown once), then complete.
  const issued = await asAdminPath("/admin/agentic/tokens", "POST", { max_amount_minor: "5000", currency: "USD", expires_in_seconds: "900" });
  assert.equal(issued.status, 200);
  const tokenMatch = /dpt_[0-9a-f]{48}/.exec(issued.body);
  assert.ok(tokenMatch, "the issued token is shown once on the page");
  const token = tokenMatch[0];
  const completed = await api({
    method: "POST", path: `/acp/checkout-sessions/${checkoutId}/complete`,
    body: {
      delegatedToken: token,
      shipping: { name: "Agent Buyer", email: "agent-buyer@example.test", phone: "", line1: "1 Agent Way", line2: "", city: "Surat", state: "GJ", postalCode: "395001", country: "US" },
    },
  });
  assert.equal(completed.status, 200);
  assert.ok(completed.json.order.id, "a real order was placed");
  assert.equal(completed.json.checkoutSession.status, "completed");
  assert.ok(completed.json.webhook, "the signed webhook was emitted");
  assert.equal(completed.json.webhook.status, "pending");
  assert.equal(completed.json.webhookError, null);
  const webhookId = completed.json.webhook.id;
  const webhook = await api({ path: `/acp/webhooks/${webhookId}` });
  assert.equal(webhook.status, 200);
  assert.equal(webhook.json.webhook.status, "pending");

  // Delivery is a real POST to a local receiver, signature in header.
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
  const receiverPort = receiver.address().port;
  try {
    const delivered = await api({ method: "POST", path: `/acp/webhooks/${webhookId}/deliver`, body: { deliveryUrl: `http://127.0.0.1:${receiverPort}/hooks` } });
    assert.equal(delivered.status, 200);
    assert.equal(delivered.json.webhook.status, "sent");
    assert.equal(received.length, 1, "one POST arrived at the receiver");
    assert.equal(received[0].payload.orderId, completed.json.order.id);
    const acked = await api({ method: "POST", path: `/acp/webhooks/${webhookId}/acknowledge`, body: {} });
    assert.equal(acked.status, 200);
    assert.equal(acked.json.webhook.status, "acknowledged");
  } finally {
    await new Promise((resolve) => receiver.close(resolve));
  }

  // UCP single-call checkout places a second real order.
  const ucpIssued = await asAdminPath("/admin/agentic/tokens", "POST", { max_amount_minor: "5000", currency: "USD", expires_in_seconds: "900" });
  const ucpToken = /dpt_[0-9a-f]{48}/.exec(ucpIssued.body)[0];
  const ucp = await api({
    method: "POST", path: "/ucp/checkout",
    headers: { "ucp-agent": "https://agent.example.test/profile" },
    body: {
      agentProfileUrl: "https://agent.example.test/profile",
      lines: [{ variantId, quantity: 1 }],
      country: "US",
      consent: { scope: "checkout" },
      delegatedToken: ucpToken,
      shipping: { name: "UCP Buyer", email: "ucp-buyer@example.test", phone: "", line1: "2 UCP Way", line2: "", city: "Surat", state: "GJ", postalCode: "395001", country: "US" },
    },
  });
  assert.equal(ucp.status, 200);
  assert.ok(ucp.json.order.id, "the UCP checkout placed a real order");
  assert.notEqual(ucp.json.order.id, completed.json.order.id, "a second, distinct order");

  // Admin pages show the trail.
  const sessionsPage = await asAdminPath("/admin/agentic/sessions");
  assert.equal(sessionsPage.status, 200);
  assert.match(sessionsPage.body, /chatgpt-pages-1/);
  const checkoutsPage = await asAdminPath("/admin/agentic/checkouts");
  assert.equal(checkoutsPage.status, 200);
  assert.match(checkoutsPage.body, /completed/);
  const tokensPage = await asAdminPath("/admin/agentic/tokens");
  assert.equal(tokensPage.status, 200);
  assert.match(tokensPage.body, /used/);
  const webhooksPage = await asAdminPath("/admin/agentic/webhooks");
  assert.equal(webhooksPage.status, 200);
  assert.match(webhooksPage.body, /acknowledged/);
  const analyticsPage = await asAdminPath("/admin/agentic/analytics");
  assert.equal(analyticsPage.status, 200);
  assert.match(analyticsPage.body, /acp/);
  assert.match(analyticsPage.body, /100\.00%/);
});
