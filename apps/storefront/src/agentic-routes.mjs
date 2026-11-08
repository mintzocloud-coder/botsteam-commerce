// @botsteam-commerce/storefront — AI-to-AI Commerce HTTP routes.
//
// The gateway lives on the storefront because the storefront owns the
// public catalog surface and the checkout chain. Every route returns
// JSON (never an HTML error page), and every engine error maps to a
// machine-readable { error: { code, message } } body — the agent
// reads the code, not a page.
//
//   GET  /.well-known/ucp            UCP profile (always served; it
//                                    lists only the services the
//                                    store enabled — no redirects)
//   GET  /ucp/catalog               UCP Catalog capability
//   POST /ucp/checkout              UCP REST checkout (single call:
//                                    session + consent + checkout +
//                                    complete, over the shared chain)
//   GET  /acp/feed                  ACP product feed
//   POST /acp/agent-sessions        create an agent session
//   POST /acp/agent-sessions/:id/authorize
//   POST /acp/checkout-sessions     ACP create
//   GET  /acp/checkout-sessions/:id ACP retrieve
//   POST /acp/checkout-sessions/:id/update
//   POST /acp/checkout-sessions/:id/complete
//   POST /acp/checkout-sessions/:id/cancel
//   GET  /acp/webhooks/:id          retrieve a signed webhook
//   POST /acp/webhooks/:id/acknowledge
//   POST /acp/webhooks/:id/deliver
//   GET  /agentic/mcp/tools         MCP shopping tool list
//   POST /agentic/mcp               MCP tool call (consent + protocol
//                                    enablement enforced in the core
//                                    handler, same as the ACP routes)
//
// The profile is public discovery; the feed and the checkout
// endpoints refuse when their channel is not enabled for the store
// (agentic_gateway_disabled) — an agent never sees a catalog the
// merchant did not switch on. Discovery events record the agent
// identity from the UCP-Agent / X-Agent-Id header when present;
// without one the event is anonymous traffic, never attributed.
import {
  getGatewayConfig, buildUcpProfile, buildUcpCatalog, buildAcpFeed,
  createAgentSession, authorizeAgentSession, getAgentSession,
  createCheckoutSession, getCheckoutSession, updateCheckoutSession, cancelCheckoutSession,
  getOrderWebhook, acknowledgeWebhook, deliverOrderWebhook,
  recordDiscoveryEvent, emitOrderWebhook,
  listMcpTools, handleMcpToolCall,
} from "@botsteam-commerce/commerce-core";
import { completeAgentCheckout } from "./agentic-checkout.mjs";

const UUID_RE = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > 65536) {
        req.destroy();
        reject(new Error("json body too large"));
      } else chunks.push(chunk);
    });
    req.on("end", () => {
      const text = Buffer.concat(chunks).toString("utf8").trim();
      if (!text) return resolve({});
      try {
        resolve(JSON.parse(text));
      } catch {
        const err = new Error("request body must be valid JSON");
        err.code = "agentic_bad_json";
        reject(err);
      }
    });
    req.on("error", reject);
  });
}

function json(status, value, cache) {
  return { status, body: JSON.stringify(value), contentType: "application/json", ...(cache ? { cache } : {}) };
}

function errorJson(err) {
  const code = err?.code ?? "agentic_failed";
  const status = code === "agentic_not_found" || code === "protocol_not_found" ? 404
    : code === "agentic_session_not_authorized" || code === "agentic_gateway_disabled" || code === "agentic_owner_approval_required" || code === "protocol_not_enabled" ? 403
    : code.startsWith("agentic_") || code.startsWith("protocol_") ? 400 : 500;
  const message = status === 500 ? "agentic request failed" : (err?.message ?? code);
  return json(status, { error: { code: status === 500 ? "agentic_failed" : code, message } });
}

function agentIdentity(req) {
  const header = req.headers["ucp-agent"] ?? req.headers["x-agent-id"] ?? null;
  return header ? { channel: "ucp", agentId: String(header) } : { channel: "anonymous", agentId: null };
}

async function requireChannel(client, orgId, storeId, channel) {
  const config = await getGatewayConfig(client, orgId, storeId);
  const enabled = channel === "ucp" ? config?.ucp_enabled : config?.acp_enabled;
  if (!enabled) {
    const err = new Error(`${channel.toUpperCase()} is not enabled for this store`);
    err.code = "agentic_gateway_disabled";
    throw err;
  }
  return config;
}

export async function handleAgentic(client, store, url, req, { baseUrl }) {
  const orgId = store.orgId;
  const storeId = store.storeId;
  const method = req.method;
  const path = url.pathname;
  try {
    if (path === "/.well-known/ucp" && method === "GET") {
      const { profile, ucpEnabled } = await buildUcpProfile(client, orgId, storeId, { baseUrl });
      const who = agentIdentity(req);
      await recordDiscoveryEvent(client, orgId, {
        storeId, channel: who.agentId ? "ucp" : "anonymous", agentId: who.agentId,
        event: "profile_fetch", payload: { ucpEnabled },
      });
      return json(200, profile, "public-60");
    }
    if (path === "/ucp/catalog" && method === "GET") {
      await requireChannel(client, orgId, storeId, "ucp");
      const who = agentIdentity(req);
      await recordDiscoveryEvent(client, orgId, {
        storeId, channel: who.agentId ? "ucp" : "anonymous", agentId: who.agentId,
        event: "catalog_query", payload: {},
      });
      return json(200, await buildUcpCatalog(client, orgId, storeId, { baseUrl }), "public-60");
    }
    if (path === "/ucp/checkout" && method === "POST") {
      const body = await readJsonBody(req);
      await requireChannel(client, orgId, storeId, "ucp");
      const session = await createAgentSession(client, orgId, {
        storeId, channel: "ucp",
        agentProfileUrl: body.agentProfileUrl ?? null,
        deliveryUrl: body.deliveryUrl ?? null,
      });
      const email = String(body.shipping?.email ?? "").trim().toLowerCase();
      if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) {
        const err = new Error("a valid customer email is required");
        err.code = "agentic_bad_shipping";
        throw err;
      }
      const { rows: [customer] } = await client.query(
        `INSERT INTO customers (org_id, email, name) VALUES ($1, $2, $3)
         ON CONFLICT (org_id, email) DO UPDATE SET name = EXCLUDED.name RETURNING id`,
        [orgId, email, String(body.shipping?.name ?? "").trim() || null],
      );
      await authorizeAgentSession(client, orgId, {
        sessionId: session.id, customerId: customer.id,
        consent: body.consent ?? { scope: "checkout" },
      });
      const checkout = await createCheckoutSession(client, orgId, {
        agentSessionId: session.id, lines: body.lines ?? [], country: body.country,
        currency: body.currency ?? null,
      });
      const result = await completeAgentCheckout(client, orgId, store, checkout, {
        delegatedToken: body.delegatedToken, shipping: body.shipping ?? {},
      });
      return json(200, {
        agentSessionId: session.id, checkoutSessionId: checkout.id,
        order: result.order, webhook: result.webhook, webhookError: result.webhookError,
      });
    }
    if (path === "/acp/feed" && method === "GET") {
      await requireChannel(client, orgId, storeId, "acp");
      const who = agentIdentity(req);
      await recordDiscoveryEvent(client, orgId, {
        storeId, channel: who.agentId ? "acp" : "anonymous", agentId: who.agentId,
        event: "feed_fetch", payload: {},
      });
      return json(200, await buildAcpFeed(client, orgId, storeId, { baseUrl }), "public-60");
    }
    if (path === "/acp/agent-sessions" && method === "POST") {
      const body = await readJsonBody(req);
      const session = await createAgentSession(client, orgId, {
        storeId, channel: body.channel ?? "acp",
        agentId: body.agentId ?? null,
        agentProfileUrl: body.agentProfileUrl ?? null,
        deliveryUrl: body.deliveryUrl ?? null,
      });
      return json(201, { agentSession: session });
    }
    const authorizeMatch = new RegExp(`^/acp/agent-sessions/(${UUID_RE})/authorize$`).exec(path);
    if (authorizeMatch && method === "POST") {
      const body = await readJsonBody(req);
      const email = String(body.customerEmail ?? "").trim().toLowerCase();
      if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) {
        const err = new Error("a valid customer email is required");
        err.code = "agentic_bad_shipping";
        throw err;
      }
      const { rows: [customer] } = await client.query(
        `INSERT INTO customers (org_id, email, name) VALUES ($1, $2, $3)
         ON CONFLICT (org_id, email) DO UPDATE SET name = EXCLUDED.name RETURNING id`,
        [orgId, email, String(body.customerName ?? "").trim() || null],
      );
      const session = await authorizeAgentSession(client, orgId, {
        sessionId: authorizeMatch[1], customerId: customer.id, consent: body.consent ?? null,
      });
      return json(200, { agentSession: session });
    }
    if (path === "/acp/checkout-sessions" && method === "POST") {
      const body = await readJsonBody(req);
      const agent = await getAgentSession(client, orgId, body.agentSessionId ?? "");
      await requireChannel(client, orgId, storeId, agent.channel);
      const session = await createCheckoutSession(client, orgId, {
        agentSessionId: agent.id, lines: body.lines ?? [],
        country: body.country, currency: body.currency ?? null,
      });
      return json(201, { checkoutSession: session });
    }
    const checkoutMatch = new RegExp(`^/acp/checkout-sessions/(${UUID_RE})(?:/(update|complete|cancel))?$`).exec(path);
    if (checkoutMatch) {
      const sessionId = checkoutMatch[1];
      const action = checkoutMatch[2] ?? null;
      if (!action && method === "GET") {
        return json(200, { checkoutSession: await getCheckoutSession(client, orgId, sessionId) });
      }
      if (action === "update" && method === "POST") {
        const body = await readJsonBody(req);
        return json(200, { checkoutSession: await updateCheckoutSession(client, orgId, { sessionId, lines: body.lines ?? [], country: body.country ?? null }) });
      }
      if (action === "complete" && method === "POST") {
        const body = await readJsonBody(req);
        const session = await getCheckoutSession(client, orgId, sessionId);
        const result = await completeAgentCheckout(client, orgId, store, session, {
          delegatedToken: body.delegatedToken, shipping: body.shipping ?? {},
        });
        return json(200, {
          order: result.order, checkoutSession: result.checkoutSession,
          webhook: result.webhook, webhookError: result.webhookError,
        });
      }
      if (action === "cancel" && method === "POST") {
        await cancelCheckoutSession(client, orgId, { sessionId });
        return json(200, { checkoutSession: await getCheckoutSession(client, orgId, sessionId) });
      }
    }
    if (path === "/agentic/mcp/tools" && method === "GET") {
      return json(200, { tools: listMcpTools() }, "public-60");
    }
    if (path === "/agentic/mcp" && method === "POST") {
      const body = await readJsonBody(req);
      const result = await handleMcpToolCall(client, orgId, storeId, {
        tool: body.tool, args: body.args ?? {}, agentSessionId: body.agentSessionId ?? "",
      });
      return json(200, result);
    }
    const webhookMatch = new RegExp(`^/acp/webhooks/(${UUID_RE})(?:/(acknowledge|deliver))?$`).exec(path);
    if (webhookMatch) {
      const webhookId = webhookMatch[1];
      const action = webhookMatch[2] ?? null;
      if (!action && method === "GET") {
        return json(200, { webhook: await getOrderWebhook(client, orgId, webhookId) });
      }
      if (action === "acknowledge" && method === "POST") {
        await acknowledgeWebhook(client, orgId, { webhookId });
        return json(200, { webhook: await getOrderWebhook(client, orgId, webhookId) });
      }
      if (action === "deliver" && method === "POST") {
        const body = await readJsonBody(req);
        await deliverOrderWebhook(client, orgId, { webhookId, deliveryUrl: body.deliveryUrl ?? null });
        return json(200, { webhook: await getOrderWebhook(client, orgId, webhookId) });
      }
    }
    return null;
  } catch (err) {
    return errorJson(err);
  }
}

// Admin re-emit: an order's signed webhook, created on demand when
// the automatic emission had no signing secret (or failed). The
// caller supplies the secret from the environment, never from the
// request — a secret in a form field would land in the audit log.
export async function adminEmitOrderWebhook(client, orgId, { orderId, event, agentSessionId }) {
  const signingSecret = process.env.AGENTIC_WEBHOOK_SECRET;
  return emitOrderWebhook(client, orgId, { orderId, event, agentSessionId: agentSessionId ?? null, signingSecret });
}
