// @botsteam-commerce/commerce-core — AP2 / A2A / MCP protocol layers.
//
// Protocol layers ONLY, over the UCP/ACP gateway in agentic.mjs.
// No new business logic lives here: every shopping operation calls
// an existing gateway function (buildUcpCatalog, buildProductJsonLd,
// createCheckoutSession, getCheckoutSession, verifyDelegatedToken,
// completeCheckoutSession, emitOrderWebhook) and every checkout
// still passes the shared chain — stock/price revalidation,
// margin floor, tax and fraud rules — exactly as an ACP checkout
// does. Money is always integer minor units. Module functions
// never BEGIN/COMMIT — the caller owns the transaction.
//
// - AP2 (agent payment protocol): delegated payment authorisation
//   for agent checkouts. The token is minted by the EXISTING
//   issueDelegatedToken (agentic.mjs) — raw `dpt_` + 24-byte hex
//   shown once, sha256 stored, window 60–3600s — and verified
//   against the ORDER's authoritative total, never the estimate.
//   No real PSP, no new payment logic; provider is always `test`.
// - A2A (agent-to-agent): shopping tasks in a CLOSED vocabulary,
//   with a message exchange recorded as append-only protocol
//   events. Task execution dispatches to the existing gateway
//   functions; the task row only tracks the work.
// - MCP shopping: a tool surface ({name, description, inputSchema}
//   in MCP ListTools shape — the same shape FastMCP derives from
//   a tool function's signature in the Amazon Seller MCP repo,
//   checked locally at ~/workspace/amazon-seller/v0.8) whose
//   handlers call the existing gateway functions only. Consent is
//   required before ANY agent action, including reads.
// - UCP/ACP discovery stays in agentic_discovery_events (0058);
//   protocol activity is audited here, in agentic_protocol_events
//   (append-only trigger, 0063) — never duplicated across the two.
//
// Honesty: no live enrolment exists (no Google/ChatGPT/Stripe
// enrolment), and no real agent orders exist — the `test`
// provider/agent is what tests exercise. "Live on Google/ChatGPT"
// is claimed only after a real channel enrolment + a real agent
// order, which is Harshal's decision, not this module's.

import { randomUUID } from "node:crypto";
import { z } from "zod";
import {
  buildUcpCatalog, buildProductJsonLd,
  getAgentSession, createCheckoutSession, getCheckoutSession,
  completeCheckoutSession, issueDelegatedToken, verifyDelegatedToken,
  useDelegatedToken,
} from "./agentic.mjs";

export const AGENTIC_PROTOCOLS = ["ap2", "a2a", "mcp"];
export const AGENTIC_PROTOCOL_STATUSES = ["active", "paused"];

// Closed A2A shopping-task vocabulary. Anything else is refused
// with protocol_bad_task — an agent cannot invent a task type.
export const A2A_TASKS = ["search_catalog", "get_product", "create_checkout", "get_order_status"];
export const A2A_MESSAGE_ROLES = ["agent", "user"];

function protocolError(code, message, extra = {}) {
  const err = new Error(message);
  err.code = code;
  Object.assign(err, extra);
  return err;
}

function assertProtocol(protocol) {
  if (!AGENTIC_PROTOCOLS.includes(protocol)) {
    throw protocolError("protocol_bad_protocol", `protocol must be one of ${AGENTIC_PROTOCOLS.join(", ")}`);
  }
}

async function assertOrgStore(client, orgId, storeId) {
  const { rows: [row] } = await client.query(
    "SELECT id FROM stores WHERE id = $1 AND org_id = $2",
    [storeId, orgId],
  );
  if (!row) throw protocolError("protocol_not_found", `no such store: ${storeId}`);
  return row;
}

// --- Protocol enablement ---

export async function enableProtocol(client, orgId, storeId, protocol, { config = null } = {}) {
  assertProtocol(protocol);
  await assertOrgStore(client, orgId, storeId);
  if (config !== null && (typeof config !== "object" || Array.isArray(config))) {
    throw protocolError("protocol_bad_config", "protocol config must be an object");
  }
  const existing = await getProtocolRow(client, orgId, storeId, protocol);
  const merged = { ...(existing?.config ?? {}), ...(config ?? {}) };
  const { rows: [row] } = await client.query(
    `INSERT INTO agentic_protocols (org_id, store_id, protocol, enabled, config, status)
     VALUES ($1, $2, $3, true, $4::jsonb, 'active')
     ON CONFLICT (org_id, store_id, protocol) DO UPDATE
       SET enabled = true, status = 'active', config = EXCLUDED.config, updated_at = now()
     RETURNING *`,
    [orgId, storeId, protocol, JSON.stringify(merged)],
  );
  return row;
}

export async function disableProtocol(client, orgId, storeId, protocol) {
  assertProtocol(protocol);
  await assertOrgStore(client, orgId, storeId);
  const { rows: [row] } = await client.query(
    `INSERT INTO agentic_protocols (org_id, store_id, protocol, enabled, config, status)
     VALUES ($1, $2, $3, false, '{}'::jsonb, 'active')
     ON CONFLICT (org_id, store_id, protocol) DO UPDATE
       SET enabled = false, updated_at = now()
     RETURNING *`,
    [orgId, storeId, protocol],
  );
  return row;
}

export async function setProtocolStatus(client, orgId, storeId, protocol, { status, enabled = null, config = null } = {}) {
  assertProtocol(protocol);
  await assertOrgStore(client, orgId, storeId);
  if (!AGENTIC_PROTOCOL_STATUSES.includes(status)) {
    throw protocolError("protocol_bad_status", "protocol status must be active or paused");
  }
  if (enabled !== null && typeof enabled !== "boolean") {
    throw protocolError("protocol_bad_config", "enabled must be a boolean");
  }
  if (config !== null && (typeof config !== "object" || Array.isArray(config))) {
    throw protocolError("protocol_bad_config", "protocol config must be an object");
  }
  const existing = await getProtocolRow(client, orgId, storeId, protocol);
  const merged = { ...(existing?.config ?? {}), ...(config ?? {}) };
  const nextEnabled = enabled ?? existing?.enabled ?? true;
  const { rows: [row] } = await client.query(
    `INSERT INTO agentic_protocols (org_id, store_id, protocol, enabled, config, status)
     VALUES ($1, $2, $3, $4, $5::jsonb, $6)
     ON CONFLICT (org_id, store_id, protocol) DO UPDATE
       SET enabled = EXCLUDED.enabled, config = EXCLUDED.config, status = EXCLUDED.status, updated_at = now()
     RETURNING *`,
    [orgId, storeId, protocol, nextEnabled, JSON.stringify(merged), status],
  );
  return row;
}

async function getProtocolRow(client, orgId, storeId, protocol) {
  const { rows: [row] } = await client.query(
    "SELECT * FROM agentic_protocols WHERE org_id = $1 AND store_id = $2 AND protocol = $3",
    [orgId, storeId, protocol],
  );
  return row ?? null;
}

// No row yet means the migration default: enabled, active, empty
// config. A row is only written once someone changes a protocol.
export async function getProtocolStatus(client, orgId, storeId) {
  await assertOrgStore(client, orgId, storeId);
  const { rows } = await client.query(
    "SELECT * FROM agentic_protocols WHERE org_id = $1 AND store_id = $2",
    [orgId, storeId],
  );
  const byProtocol = Object.fromEntries(rows.map((r) => [r.protocol, r]));
  return AGENTIC_PROTOCOLS.map((protocol) => {
    const row = byProtocol[protocol];
    return row
      ? { protocol, enabled: row.enabled, config: row.config ?? {}, status: row.status }
      : { protocol, enabled: true, config: {}, status: "active" };
  });
}

// A disabled or paused protocol refuses ALL session/task calls.
export async function requireProtocolEnabled(client, orgId, storeId, protocol) {
  assertProtocol(protocol);
  await assertOrgStore(client, orgId, storeId);
  const row = await getProtocolRow(client, orgId, storeId, protocol);
  if (row && (!row.enabled || row.status !== "active")) {
    throw protocolError(
      "protocol_not_enabled",
      `${protocol} is ${!row.enabled ? "disabled" : "paused"} for this store`,
    );
  }
  return row;
}

// --- Protocol sessions + events (audit) ---

export async function recordProtocolEvent(client, orgId, storeId, protocol, sessionId, eventType, payload = {}) {
  assertProtocol(protocol);
  if (typeof eventType !== "string" || eventType.trim().length < 1) {
    throw protocolError("protocol_bad_event", "a protocol event needs a non-empty event_type");
  }
  if (typeof payload !== "object" || payload === null || Array.isArray(payload)) {
    throw protocolError("protocol_bad_event", "a protocol event payload must be an object");
  }
  const { rows: [row] } = await client.query(
    `INSERT INTO agentic_protocol_events (org_id, store_id, protocol, session_id, event_type, payload)
     VALUES ($1, $2, $3, $4, $5, $6::jsonb) RETURNING *`,
    [orgId, storeId, protocol, sessionId, eventType, JSON.stringify(payload)],
  );
  return row;
}

async function createProtocolSession(client, orgId, storeId, protocol, agentSessionId, taskId, payload = {}) {
  const { rows: [row] } = await client.query(
    `INSERT INTO agentic_protocol_sessions (org_id, store_id, protocol, agent_session_id, task_id, status, payload)
     VALUES ($1, $2, $3, $4, $5, 'open', $6::jsonb) RETURNING *`,
    [orgId, storeId, protocol, agentSessionId, taskId, JSON.stringify(payload)],
  );
  return row;
}

export async function getProtocolSession(client, orgId, sessionId) {
  const { rows: [row] } = await client.query(
    "SELECT * FROM agentic_protocol_sessions WHERE id = $1 AND org_id = $2",
    [sessionId, orgId],
  );
  if (!row) throw protocolError("protocol_not_found", `no such protocol session: ${sessionId}`);
  return row;
}

export async function listProtocolSessions(client, orgId, { storeId = null, protocol = null, status = null } = {}) {
  if (protocol !== null) assertProtocol(protocol);
  const args = [orgId];
  let where = "org_id = $1";
  if (storeId) { args.push(storeId); where += ` AND store_id = $${args.length}`; }
  if (protocol) { args.push(protocol); where += ` AND protocol = $${args.length}`; }
  if (status) { args.push(status); where += ` AND status = $${args.length}`; }
  const { rows } = await client.query(
    `SELECT * FROM agentic_protocol_sessions WHERE ${where} ORDER BY created_at DESC LIMIT 100`,
    args,
  );
  return rows;
}

export async function listProtocolEvents(client, orgId, { storeId = null, protocol = null, sessionId = null } = {}) {
  if (protocol !== null) assertProtocol(protocol);
  const args = [orgId];
  let where = "org_id = $1";
  if (storeId) { args.push(storeId); where += ` AND store_id = $${args.length}`; }
  if (protocol) { args.push(protocol); where += ` AND protocol = $${args.length}`; }
  if (sessionId) { args.push(sessionId); where += ` AND session_id = $${args.length}`; }
  const { rows } = await client.query(
    `SELECT * FROM agentic_protocol_events WHERE ${where} ORDER BY created_at ASC LIMIT 200`,
    args,
  );
  return rows;
}

// Consent before ANY agent action: the agent session must belong
// to this store and be authorized (explicit customer consent).
// agentic_protocol_sessions has no state_transitions rows in 0063,
// so status moves here are direct UPDATEs guarded on `open` —
// never walkMachine, which would fail on the missing edge.
async function assertAuthorizedAgentSession(client, orgId, storeId, agentSessionId) {
  const session = await getAgentSession(client, orgId, agentSessionId);
  if (session.store_id !== storeId) {
    throw protocolError("protocol_not_found", `no such agent session in this store: ${agentSessionId}`);
  }
  if (session.status !== "authorized") {
    throw protocolError(
      "agentic_session_not_authorized",
      `an agent session in ${session.status} cannot act — authorize it with customer consent first`,
    );
  }
  return session;
}

async function transitionProtocolSession(client, orgId, sessionId, to, eventType, eventPayload = {}) {
  const { rows: [row] } = await client.query(
    `UPDATE agentic_protocol_sessions SET status = $1, updated_at = now()
     WHERE id = $2 AND org_id = $3 AND status = 'open' RETURNING *`,
    [to, sessionId, orgId],
  );
  if (!row) {
    const existing = await getProtocolSession(client, orgId, sessionId);
    throw protocolError("protocol_task_not_open", `a protocol session in ${existing.status} cannot move to ${to}`);
  }
  await recordProtocolEvent(client, orgId, row.store_id, row.protocol, row.id, eventType, eventPayload);
  return row;
}

// --- Shared shopping dispatch (existing gateway functions only) ---

async function runShoppingTool(client, orgId, storeId, tool, args) {
  switch (tool) {
    case "search_catalog": {
      const catalog = await buildUcpCatalog(client, orgId, storeId, { limit: args.limit ?? 100 });
      const q = (args.query ?? "").trim().toLowerCase();
      const items = q ? catalog.items.filter((i) => i.title.toLowerCase().includes(q)) : catalog.items;
      return { ...catalog, items };
    }
    case "get_product":
      return buildProductJsonLd(client, orgId, args.productId);
    case "list_collections": {
      const params = [orgId, storeId];
      let where = "org_id = $1 AND store_id = $2";
      if (args.kind) { params.push(args.kind); where += ` AND kind = $${params.length}`; }
      const { rows } = await client.query(
        `SELECT id, slug, title, description, kind, status FROM collections WHERE ${where} ORDER BY title ASC`,
        params,
      );
      return { collections: rows };
    }
    case "create_agent_checkout":
    case "create_checkout": {
      const session = await createCheckoutSession(client, orgId, {
        agentSessionId: args.agentSessionId, lines: args.lines,
        country: args.country, currency: args.currency ?? null,
      });
      return { checkoutSession: session };
    }
    case "get_order_status": {
      if (args.checkoutSessionId) {
        const session = await getCheckoutSession(client, orgId, args.checkoutSessionId);
        if (session.store_id !== storeId) {
          throw protocolError("protocol_not_found", `no such checkout session in this store: ${args.checkoutSessionId}`);
        }
        return {
          checkoutSessionId: session.id, status: session.status, orderId: session.order_id,
          totalMinor: session.total_minor, currency: session.currency,
        };
      }
      const { rows: [order] } = await client.query(
        "SELECT id, order_number, status, total_minor, currency FROM merchant_orders WHERE id = $1 AND store_id = $2",
        [args.orderId, storeId],
      );
      if (!order) throw protocolError("protocol_not_found", `no such order in this store: ${args.orderId}`);
      return {
        orderId: order.id, orderNumber: order.order_number, status: order.status,
        totalMinor: order.total_minor, currency: order.currency,
      };
    }
    default:
      throw protocolError("protocol_bad_tool", `unknown shopping tool: ${tool}`);
  }
}

// --- AP2: delegated payment authorisation ---

export async function createAp2PaymentAuthorisation(client, orgId, storeId, { agentSessionId, orderId, amountMinor, currency, expiresInSeconds = 900 } = {}) {
  await requireProtocolEnabled(client, orgId, storeId, "ap2");
  await assertAuthorizedAgentSession(client, orgId, storeId, agentSessionId);
  if (!Number.isInteger(amountMinor) || amountMinor < 1) {
    throw protocolError("protocol_bad_amount", "the amount must be a positive integer (minor units)");
  }
  if (typeof currency !== "string" || !/^[A-Z]{3}$/.test(currency)) {
    throw protocolError("protocol_bad_currency", "currency must be a 3-letter code");
  }
  const { rows: [order] } = await client.query(
    "SELECT id, total_minor, currency FROM merchant_orders WHERE id = $1 AND store_id = $2",
    [orderId, storeId],
  );
  if (!order) throw protocolError("protocol_not_found", `no such order in this store: ${orderId}`);
  // The amount must equal the ORDER's authoritative total — never
  // an estimate, and never a different number the agent supplies.
  if (amountMinor !== order.total_minor || currency !== order.currency) {
    throw protocolError(
      "protocol_amount_mismatch",
      `the authorisation ${amountMinor} ${currency} does not equal the order total ${order.total_minor} ${order.currency}`,
    );
  }
  // Token minting is NOT reimplemented: the existing delegated-token
  // mechanism mints it (raw token shown once, sha256 stored).
  const issued = await issueDelegatedToken(client, orgId, {
    provider: "test", maxAmountMinor: amountMinor, currency, expiresInSeconds,
  });
  const authorisationId = randomUUID();
  const session = await createProtocolSession(client, orgId, storeId, "ap2", agentSessionId, authorisationId, {
    orderId: order.id, amountMinor, currency, tokenId: issued.tokenId, provider: "test",
  });
  await recordProtocolEvent(client, orgId, storeId, "ap2", session.id, "ap2_authorisation_created", {
    authorisationId, orderId: order.id, amountMinor, currency, tokenId: issued.tokenId,
  });
  return {
    authorisationId, token: issued.token, tokenId: issued.tokenId,
    expiresAt: issued.expiresAt, orderId: order.id, amountMinor, currency,
    protocolSession: session,
  };
}

// Verifies the token against the order total and completes the
// checkout via the EXISTING agent-checkout path: with a
// checkoutSessionId, core completeCheckoutSession (which re-verifies
// the token, marks it used, and completes the session); without
// one, the token is verified + marked used for an order already
// placed through the shared chain. Either way the AP2 protocol
// session completes and the event is recorded.
export async function confirmAp2Payment(client, orgId, storeId, { token, orderId, checkoutSessionId = null } = {}) {
  await requireProtocolEnabled(client, orgId, storeId, "ap2");
  const { rows: [order] } = await client.query(
    "SELECT id, total_minor, currency FROM merchant_orders WHERE id = $1 AND store_id = $2",
    [orderId, storeId],
  );
  if (!order) throw protocolError("protocol_not_found", `no such order in this store: ${orderId}`);
  const tokenRow = await verifyDelegatedToken(client, orgId, {
    token, amountMinor: order.total_minor, currency: order.currency,
  });
  const { rows: [ap2Session] } = await client.query(
    `SELECT * FROM agentic_protocol_sessions
     WHERE org_id = $1 AND store_id = $2 AND protocol = 'ap2' AND payload ->> 'tokenId' = $3
     ORDER BY created_at DESC LIMIT 1`,
    [orgId, storeId, tokenRow.id],
  );
  let completedCheckoutSession = null;
  if (checkoutSessionId) {
    completedCheckoutSession = await completeCheckoutSession(client, orgId, {
      sessionId: checkoutSessionId, delegatedToken: token, orderId: order.id,
    });
  } else {
    await useDelegatedToken(client, orgId, { tokenId: tokenRow.id, orderId: order.id });
  }
  if (ap2Session) {
    await transitionProtocolSession(client, orgId, ap2Session.id, "completed", "ap2_payment_confirmed", {
      orderId: order.id, totalMinor: order.total_minor, currency: order.currency,
      checkoutSessionId: checkoutSessionId ?? null,
    });
  } else {
    await recordProtocolEvent(client, orgId, storeId, "ap2", null, "ap2_payment_confirmed", {
      orderId: order.id, totalMinor: order.total_minor, currency: order.currency,
      checkoutSessionId: checkoutSessionId ?? null, tokenId: tokenRow.id,
    });
  }
  return {
    confirmed: true, orderId: order.id, totalMinor: order.total_minor, currency: order.currency,
    checkoutSessionId: checkoutSessionId ?? null,
    checkoutSession: completedCheckoutSession,
    tokenId: tokenRow.id, protocolSessionId: ap2Session?.id ?? null,
  };
}

// --- A2A: agent-to-agent shopping tasks ---

export async function createA2aTask(client, orgId, storeId, { agentSessionId, task, payload = {} } = {}) {
  await requireProtocolEnabled(client, orgId, storeId, "a2a");
  await assertAuthorizedAgentSession(client, orgId, storeId, agentSessionId);
  if (!A2A_TASKS.includes(task)) {
    throw protocolError("protocol_bad_task", `task must be one of ${A2A_TASKS.join(", ")}`);
  }
  if (typeof payload !== "object" || payload === null || Array.isArray(payload)) {
    throw protocolError("protocol_bad_payload", "an A2A task payload must be an object");
  }
  const taskId = randomUUID();
  const session = await createProtocolSession(client, orgId, storeId, "a2a", agentSessionId, taskId, {
    task, ...payload,
  });
  await recordProtocolEvent(client, orgId, storeId, "a2a", session.id, "a2a_task_created", {
    taskId, task,
  });
  return session;
}

export async function sendA2aMessage(client, orgId, sessionId, { role, message } = {}) {
  const session = await getProtocolSession(client, orgId, sessionId);
  if (session.protocol !== "a2a") {
    throw protocolError("protocol_bad_task", `session ${sessionId} is a ${session.protocol} session, not an A2A task`);
  }
  await requireProtocolEnabled(client, orgId, session.store_id, "a2a");
  if (session.status !== "open") {
    throw protocolError("protocol_task_not_open", `an A2A task in ${session.status} takes no more messages`);
  }
  if (!A2A_MESSAGE_ROLES.includes(role)) {
    throw protocolError("protocol_bad_role", "an A2A message role must be agent or user");
  }
  if (typeof message !== "string" || message.trim().length < 1) {
    throw protocolError("protocol_bad_message", "an A2A message needs non-empty text");
  }
  // No PII is added here beyond what the agent session already
  // holds — the message is stored as the agent sent it.
  return recordProtocolEvent(client, orgId, session.store_id, "a2a", session.id, "a2a_message", { role, message });
}

// Task execution calls the EXISTING gateway functions (via the same
// dispatch the MCP tools use) — no new business logic — then
// completes the task with the result summary in the event.
export async function executeA2aTask(client, orgId, sessionId, args = {}) {
  const session = await getProtocolSession(client, orgId, sessionId);
  if (session.protocol !== "a2a") {
    throw protocolError("protocol_bad_task", `session ${sessionId} is a ${session.protocol} session, not an A2A task`);
  }
  if (session.status !== "open") {
    throw protocolError("protocol_task_not_open", `an A2A task in ${session.status} cannot be executed`);
  }
  await requireProtocolEnabled(client, orgId, session.store_id, "a2a");
  const agent = await assertAuthorizedAgentSession(client, orgId, session.store_id, session.agent_session_id);
  const task = session.payload?.task;
  try {
    const result = await runShoppingTool(client, orgId, session.store_id, task, {
      ...args, agentSessionId: agent.id,
    });
    await transitionProtocolSession(client, orgId, session.id, "completed", "a2a_task_completed", {
      taskId: session.task_id, task,
    });
    return { task, result, protocolSession: await getProtocolSession(client, orgId, session.id) };
  } catch (err) {
    try {
      await transitionProtocolSession(client, orgId, session.id, "failed", "a2a_task_failed", {
        taskId: session.task_id, task, errorCode: err.code ?? "protocol_failed",
      });
    } catch {
      // The dispatch already failed (possibly aborting the tx) —
      // never mask the original error with the audit write.
    }
    throw err;
  }
}

export async function completeA2aTask(client, orgId, sessionId, { result = null } = {}) {
  const session = await getProtocolSession(client, orgId, sessionId);
  if (session.protocol !== "a2a") {
    throw protocolError("protocol_bad_task", `session ${sessionId} is a ${session.protocol} session, not an A2A task`);
  }
  await requireProtocolEnabled(client, orgId, session.store_id, "a2a");
  return transitionProtocolSession(client, orgId, sessionId, "completed", "a2a_task_completed", {
    taskId: session.task_id, task: session.payload?.task ?? null, result,
  });
}

export async function failA2aTask(client, orgId, sessionId, { reason = null } = {}) {
  const session = await getProtocolSession(client, orgId, sessionId);
  if (session.protocol !== "a2a") {
    throw protocolError("protocol_bad_task", `session ${sessionId} is a ${session.protocol} session, not an A2A task`);
  }
  await requireProtocolEnabled(client, orgId, session.store_id, "a2a");
  return transitionProtocolSession(client, orgId, sessionId, "failed", "a2a_task_failed", {
    taskId: session.task_id, task: session.payload?.task ?? null, reason,
  });
}

// --- MCP shopping tools ---

const mcpToolSchemas = {
  search_catalog: z.object({
    query: z.string().max(200).optional(),
    limit: z.number().int().min(1).max(100).optional(),
  }),
  get_product: z.object({ productId: z.string().min(1) }),
  list_collections: z.object({
    kind: z.enum(["collection", "category"]).optional(),
  }),
  create_agent_checkout: z.object({
    lines: z.array(z.object({ variantId: z.string().min(1), quantity: z.number().int().min(1).max(999) })).min(1),
    country: z.string().regex(/^[A-Z]{2}$/),
    currency: z.string().regex(/^[A-Z]{3}$/).optional(),
  }),
  get_order_status: z.object({
    checkoutSessionId: z.string().min(1).optional(),
    orderId: z.string().min(1).optional(),
  }),
};

export const MCP_TOOLS = [
  {
    name: "search_catalog",
    description: "Search the store's live catalog (real variants, prices and availability from the same rows the storefront renders).",
    inputSchema: z.toJSONSchema(mcpToolSchemas.search_catalog),
  },
  {
    name: "get_product",
    description: "Read one product as schema.org JSON-LD with one Offer per active variant and real availability.",
    inputSchema: z.toJSONSchema(mcpToolSchemas.get_product),
  },
  {
    name: "list_collections",
    description: "List the store's collections and categories.",
    inputSchema: z.toJSONSchema(mcpToolSchemas.list_collections),
  },
  {
    name: "create_agent_checkout",
    description: "Create an agent checkout session over the shared checkout chain (stock/price revalidation, margin floor, tax, freight). Requires an authorized agent session with customer consent. Returns an estimate only — the order total is authoritative.",
    inputSchema: z.toJSONSchema(mcpToolSchemas.create_agent_checkout),
  },
  {
    name: "get_order_status",
    description: "Read a checkout session or an order's status and authoritative total, by checkoutSessionId or orderId.",
    inputSchema: z.toJSONSchema(mcpToolSchemas.get_order_status),
  },
];

export function listMcpTools() {
  return MCP_TOOLS.map((t) => ({ ...t, inputSchema: structuredClone(t.inputSchema) }));
}

export async function handleMcpToolCall(client, orgId, storeId, { tool, args = {}, agentSessionId } = {}) {
  await requireProtocolEnabled(client, orgId, storeId, "mcp");
  if (!Object.hasOwn(mcpToolSchemas, tool)) {
    throw protocolError("protocol_bad_tool", `unknown MCP tool: ${tool}`);
  }
  const agent = await assertAuthorizedAgentSession(client, orgId, storeId, agentSessionId);
  const parsed = mcpToolSchemas[tool].safeParse(args ?? {});
  if (!parsed.success) {
    throw protocolError("protocol_bad_args", `invalid arguments for MCP tool ${tool}`, {
      issues: parsed.error.issues,
    });
  }
  if (tool === "get_order_status" && !parsed.data.checkoutSessionId && !parsed.data.orderId) {
    throw protocolError("protocol_bad_args", "get_order_status needs a checkoutSessionId or an orderId", {
      issues: [{ path: ["checkoutSessionId"], code: "custom", message: "a checkoutSessionId or an orderId is required" }],
    });
  }
  const session = await createProtocolSession(client, orgId, storeId, "mcp", agent.id, `${tool}:${randomUUID()}`, {
    tool, args: parsed.data,
  });
  await recordProtocolEvent(client, orgId, storeId, "mcp", session.id, "mcp_tool_called", { tool });
  try {
    const result = await runShoppingTool(client, orgId, storeId, tool, {
      ...parsed.data, agentSessionId: agent.id,
    });
    await transitionProtocolSession(client, orgId, session.id, "completed", "mcp_tool_completed", { tool });
    return { tool, result, protocolSessionId: session.id };
  } catch (err) {
    try {
      await transitionProtocolSession(client, orgId, session.id, "failed", "mcp_tool_failed", {
        tool, errorCode: err.code ?? "protocol_failed",
      });
    } catch {
      // Never mask the dispatch error with the audit write.
    }
    throw err;
  }
}
