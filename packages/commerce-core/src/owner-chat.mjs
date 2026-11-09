// @botsteam-commerce/commerce-core — Wave 0071: Owner Single-Chat UI.
//
// One chat window for the owner to run everything from: the owner
// types, the assistant answers, suggestions are listed, and a
// haan/nahi approves or rejects through the EXISTING ai-manager
// approval flow (requestApproval / decideApproval) and then
// executePlan. There is no second approval path and no chat-side
// execution of a money step — a money step still needs its own
// per-execution approval (approval_required) and an observe_only
// policy still refuses everything (ai_observe_only).
//
// Fail-closed throughout:
//   - Intent parsing is deterministic and rule-based over a CLOSED
//     vocabulary (Hindi + English). Anything outside it is
//     'unknown': a helpful refusal, never an action.
//   - Status, order, store and product answers come from REAL
//     rows only. Zero rows is reported as zero with the date —
//     never a guessed figure. Revenue is grouped per currency
//     and never mixed.
//   - Replies are plain text. No HTML is ever stored.
//   - Approve / reject act ONLY on the pending approvals list:
//     0 pending approves nothing, >1 refuses and asks which one,
//     exactly 1 decides that approval and executes its plan.
//   - Functions take (client, orgId, ...) and NEVER BEGIN/COMMIT
//     (the caller owns the transaction), matching ai-manager.mjs
//     and voice.mjs. executePlan runs under a SAVEPOINT so a
//     refusal inside it cannot abort the chat transaction — the
//     owner's yes/no decision stands and a failure reply is
//     stored instead.

import {
  walkMachine,
  listOpportunities,
  listPendingApprovals,
  decideApproval,
  transitionPlan,
  executePlan,
} from "./ai-manager.mjs";

const OWNER_CHAT_MESSAGE_MAX = 5000;
const OWNER_CHAT_TITLE_MAX = 60;

function chatError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

function mapConversation(row) {
  if (!row) return null;
  return {
    id: row.id,
    orgId: row.org_id,
    title: row.title,
    status: row.status,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function mapMessage(row) {
  if (!row) return null;
  return {
    id: row.id,
    orgId: row.org_id,
    conversationId: row.conversation_id,
    role: row.role,
    text: row.text,
    intent: row.intent,
    actionPlanId: row.action_plan_id,
    approvalId: row.approval_id,
    executionRef: row.execution_ref,
    createdAt: row.created_at,
  };
}

// ---- Intent parsing (pure, deterministic, rule-based) ----

const INTENT_REJECT_TOKENS = new Set(["nahi", "nahin", "no", "reject", "mana", "don't", "dont", "नहीं", "नही"]);
const INTENT_REJECT_PHRASES = ["mat karo", "मत करो"];
const INTENT_HELP_TOKENS = new Set(["help", "madad", "मदद"]);
const INTENT_HELP_PHRASES = ["kya kar sakte ho", "kya kar sakti ho", "kya kar sakta ho"];
const INTENT_APPROVE_TOKENS = new Set(["haan", "ha", "yes", "approve", "ok", "karo", "manzoor", "हाँ", "हां"]);
const INTENT_APPROVE_PHRASES = ["theek hai", "kar do", "do it", "ठीक है", "कर दो"];
const INTENT_TODAY_TOKENS = new Set(["today", "aaj", "आज"]);
const INTENT_STATUS_TOKENS = new Set(["order", "orders", "sale", "sales", "revenue", "bikri", "status", "haalat", "ऑर्डर", "बिक्री", "हालत"]);
const INTENT_SUGGEST_TOKENS = new Set(["suggest", "suggestion", "suggestions", "sujhav", "sujhaav", "salah", "सुझाव", "सलाह"]);
const INTENT_SUGGEST_PHRASES = ["kya karun", "kya karu"];
const INTENT_CREATE_TOKENS = new Set(["new", "nayi", "naya", "create", "banao", "banaye", "banaiye"]);
const INTENT_STORE_TOKENS = new Set(["store", "dukaan", "shop", "दुकान"]);
const INTENT_CREATE_PHRASES = ["new store", "nayi dukaan", "naya store", "create store", "create a store", "nayi dukaan banao", "dukaan banao", "store banao"];
const INTENT_PRODUCT_TOKENS = new Set(["product", "products"]);
const INTENT_NOISE_TOKENS = new Set([
  "ka", "ki", "ke", "ko", "kya", "hai", "hain", "dikhao", "dikhaye", "batao", "bataye", "khojo",
  "show", "find", "lookup", "look", "up", "the", "a", "an", "please", "karo", "kar", "mujhe",
  "order", "orders", "number", "no", "naam", "name",
]);

function normalizeChatText(text) {
  // Possessives ('today's' -> 'today') and contractions ("don't"
  // -> 'dont', still a reject token) are folded so word matching
  // sees the base word.
  return String(text ?? "").trim().toLowerCase().replace(/[’‘]/g, "'").replace(/'s\b/g, "").replace(/'/g, "").replace(/\s+/g, " ");
}

function wordSet(normalized) {
  return new Set(normalized.split(/[\s,.;:!?]+/).filter(Boolean));
}

function matchesAny(words, normalized, tokens, phrases) {
  for (const token of tokens) if (words.has(token)) return token;
  for (const phrase of phrases) if (normalized.includes(phrase)) return phrase;
  return null;
}

function extractName(normalized, stopTokens) {
  const words = normalized.split(/[\s,.;:!?]+/).filter(Boolean);
  const kept = words.filter((w) => !stopTokens.has(w) && !INTENT_NOISE_TOKENS.has(w));
  return kept.join(" ").trim() || null;
}

export function parseOwnerChatIntent(text) {
  const normalized = normalizeChatText(text);
  if (!normalized) return { intent: "unknown", matched: null, reason: "unknown_intent" };
  const words = wordSet(normalized);

  // Reject first: a stray 'nahi' must never be read as a yes for
  // a money action. Help words next: 'madad karo' contains 'karo'
  // but is a help request, not an approval.
  let matched = matchesAny(words, normalized, INTENT_REJECT_TOKENS, INTENT_REJECT_PHRASES);
  if (matched) return { intent: "reject", matched };
  matched = matchesAny(words, normalized, INTENT_HELP_TOKENS, INTENT_HELP_PHRASES);
  if (matched) return { intent: "help", matched };
  matched = matchesAny(words, normalized, INTENT_APPROVE_TOKENS, INTENT_APPROVE_PHRASES);
  if (matched) return { intent: "approve", matched };

  // lookup_order: needs a real order number like ORD-000123.
  const orderMatch = normalized.match(/\bord-\d+\b/);
  if (orderMatch && words.has("order")) {
    return { intent: "lookup_order", matched: orderMatch[0], orderNumber: orderMatch[0].toUpperCase() };
  }

  // status_today: a today word AND a metric word, both required.
  if ([...INTENT_TODAY_TOKENS].some((t) => words.has(t)) && [...INTENT_STATUS_TOKENS].some((t) => words.has(t))) {
    return { intent: "status_today", matched: "status_today" };
  }

  matched = matchesAny(words, normalized, INTENT_SUGGEST_TOKENS, INTENT_SUGGEST_PHRASES);
  if (matched) return { intent: "list_suggestions", matched };

  // create_store before lookup_store: 'nayi dukaan banao' is a
  // creation request, not a lookup.
  matched = matchesAny(words, normalized, new Set(), INTENT_CREATE_PHRASES);
  if (matched) return { intent: "create_store", matched };
  if ([...INTENT_CREATE_TOKENS].some((t) => words.has(t)) && [...INTENT_STORE_TOKENS].some((t) => words.has(t))) {
    return { intent: "create_store", matched: "create_store" };
  }

  if ([...INTENT_STORE_TOKENS].some((t) => words.has(t))) {
    return { intent: "lookup_store", matched: "lookup_store", name: extractName(normalized, INTENT_STORE_TOKENS) };
  }
  if ([...INTENT_PRODUCT_TOKENS].some((t) => words.has(t))) {
    return { intent: "lookup_product", matched: "lookup_product", name: extractName(normalized, INTENT_PRODUCT_TOKENS) };
  }

  return { intent: "unknown", matched: null, reason: "unknown_intent" };
}

// ---- Conversations ----

async function loadConversation(client, orgId, conversationId) {
  const { rows: [row] } = await client.query(
    "SELECT id, org_id, title, status, created_at, updated_at FROM owner_conversations WHERE id = $1 AND org_id = $2",
    [conversationId, orgId],
  );
  if (!row) throw chatError("owner_conversation_not_found", "no such conversation in this org");
  return row;
}

export async function createConversation(client, orgId, { title } = {}) {
  const cleanTitle = typeof title === "string" && title.trim().length > 0
    ? title.trim().slice(0, OWNER_CHAT_TITLE_MAX)
    : "New chat";
  const { rows: [row] } = await client.query(
    `INSERT INTO owner_conversations (org_id, title) VALUES ($1, $2)
     RETURNING id, org_id, title, status, created_at, updated_at`,
    [orgId, cleanTitle],
  );
  return mapConversation(row);
}

export async function listConversations(client, orgId) {
  const { rows } = await client.query(
    "SELECT id, org_id, title, status, created_at, updated_at FROM owner_conversations WHERE org_id = $1 ORDER BY updated_at DESC, created_at DESC",
    [orgId],
  );
  return rows.map(mapConversation);
}

export async function getConversation(client, orgId, conversationId) {
  const row = await loadConversation(client, orgId, conversationId);
  const { rows } = await client.query(
    `SELECT id, org_id, conversation_id, role, text, intent, action_plan_id, approval_id, execution_ref, created_at
       FROM owner_messages WHERE org_id = $1 AND conversation_id = $2 ORDER BY created_at ASC`,
    [orgId, conversationId],
  );
  return { conversation: mapConversation(row), messages: rows.map(mapMessage) };
}

export async function archiveConversation(client, orgId, conversationId) {
  const row = await loadConversation(client, orgId, conversationId);
  const walked = await walkMachine(client, "owner_conversations", "owner_conversations", row.id, "archived");
  return walked;
}

async function insertMessage(client, orgId, { conversationId, role, text, intent = null, actionPlanId = null, approvalId = null, executionRef = null }) {
  const { rows: [row] } = await client.query(
    `INSERT INTO owner_messages (org_id, conversation_id, role, text, intent, action_plan_id, approval_id, execution_ref)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
     RETURNING id, org_id, conversation_id, role, text, intent, action_plan_id, approval_id, execution_ref, created_at`,
    [orgId, conversationId, role, text, intent, actionPlanId, approvalId, executionRef],
  );
  return mapMessage(row);
}

// ---- Answers (real rows only) ----

function formatMinor(minor, currency) {
  const amount = (minor / 100).toFixed(2);
  if (currency === "INR") return `₹${amount}`;
  if (currency === "USD") return `$${amount}`;
  return `${amount} ${currency}`;
}

async function answerStatusToday(client, orgId) {
  const { rows: [todayRow] } = await client.query("SELECT CURRENT_DATE::text AS today");
  const today = todayRow.today;
  const { rows } = await client.query(
    `SELECT o.currency AS currency, COUNT(*)::int AS orders, COALESCE(SUM(o.total_minor), 0)::int AS revenue_minor
       FROM merchant_orders o
       JOIN stores s ON s.id = o.store_id
      WHERE s.org_id = $1 AND o.status = 'paid' AND o.created_at::date = CURRENT_DATE
      GROUP BY o.currency ORDER BY o.currency`,
    [orgId],
  );
  if (rows.length === 0) {
    return `No orders yet today (${today}).`;
  }
  const lines = rows.map(
    (r) => `${r.orders} paid order${r.orders === 1 ? "" : "s"}, revenue ${formatMinor(r.revenue_minor, r.currency)} ${r.currency}`,
  );
  return `Today (${today}): ${lines.join("; ")}.`;
}

async function answerListSuggestions(client, orgId) {
  const opportunities = (await listOpportunities(client, orgId))
    .filter((o) => o.status === "new" || o.status === "researching");
  const pending = await listPendingApprovals(client, orgId);
  if (opportunities.length === 0 && pending.length === 0) {
    return "No pending suggestions.";
  }
  const lines = ["Suggestions:"];
  for (const opp of opportunities) {
    lines.push(`- ${opp.id}: ${opp.title} (${opp.status})`);
  }
  if (pending.length > 0) {
    lines.push("Pending approvals:");
    for (const approval of pending) {
      lines.push(`- ${approval.id}: ${approval.action} — ${approval.summary}`);
    }
  }
  lines.push("Say 'haan' to approve or 'nahi' to reject a pending approval.");
  return lines.join("\n");
}

async function answerLookupOrder(client, orgId, orderNumber) {
  const { rows: [order] } = await client.query(
    `SELECT o.order_number AS "orderNumber", o.status, o.total_minor AS "totalMinor", o.currency
       FROM merchant_orders o
       JOIN stores s ON s.id = o.store_id
      WHERE s.org_id = $1 AND o.order_number = $2`,
    [orgId, orderNumber],
  );
  if (!order) return `Order ${orderNumber} not found.`;
  return `Order ${order.orderNumber}: status ${order.status}, total ${formatMinor(order.totalMinor, order.currency)} ${order.currency}.`;
}

async function answerLookupStore(client, orgId, name) {
  if (!name) return "Which store? Please give the store name.";
  const { rows } = await client.query(
    "SELECT id, name, slug, status FROM stores WHERE org_id = $1 AND name ILIKE $2 ORDER BY name LIMIT 5",
    [orgId, `%${name}%`],
  );
  if (rows.length === 0) return `No store named "${name}" found.`;
  return rows.map((s) => `Store: ${s.name} (${s.slug}), status ${s.status}.`).join("\n");
}

async function answerLookupProduct(client, orgId, name) {
  if (!name) return "Which product? Please give the product name.";
  const { rows } = await client.query(
    `SELECT p.id, p.name, p.slug, p.status
       FROM products p JOIN stores s ON s.id = p.store_id
      WHERE s.org_id = $1 AND p.name ILIKE $2 ORDER BY p.name LIMIT 5`,
    [orgId, `%${name}%`],
  );
  if (rows.length === 0) return `No product named "${name}" found.`;
  return rows.map((p) => `Product: ${p.name} (${p.slug}), status ${p.status}.`).join("\n");
}

function answerCreateStore() {
  return "I can't create a store from chat. Use the store wizard at /admin/stores/new to create a new store.";
}

function answerHelp() {
  return [
    "I can help with:",
    "- Today's status — ask 'aaj ke orders kya hain' or 'today's sales'",
    "- Suggestions — ask 'koi suggestion batao'",
    "- Approve or reject a pending suggestion — say 'haan' or 'nahi'",
    "- Look up an order — 'order ORD-000123'",
    "- Look up a store — 'store Sharma'",
    "- Look up a product — 'product Widget'",
    "- Create a store — ask 'new store banao' and I will point you to the wizard",
  ].join("\n");
}

function answerUnknown() {
  return "I didn't understand that, and I took no action. I can: check today's status, list suggestions, approve or reject a pending approval, look up an order, store or product, or point you to the new-store wizard. Try 'help' for examples.";
}

// ---- Approve / reject (through the existing ai-manager flow) ----

const UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;

async function resolvePlanForApproval(client, orgId, approval) {
  if (approval.execution_id) {
    const { rows: [execution] } = await client.query(
      "SELECT plan_id FROM ai_executions WHERE id = $1", [approval.execution_id],
    );
    if (execution?.plan_id) return execution.plan_id;
  }
  const match = String(approval.summary ?? "").match(UUID_RE);
  if (match) {
    const { rows: [plan] } = await client.query(
      "SELECT id FROM ai_action_plans WHERE id = $1 AND org_id = $2", [match[0], orgId],
    );
    if (plan) return plan.id;
  }
  return null;
}

function describeApproval(approval) {
  return `${approval.id}: ${approval.action} — ${approval.summary}`;
}

async function handleApprove(client, orgId, pending) {
  if (pending.length === 0) {
    return { text: "No pending approvals. Nothing was approved.", approvalId: null, actionPlanId: null, executed: false };
  }
  if (pending.length > 1) {
    const lines = ["There is more than one pending approval, so I approved nothing. Which one should I approve?"];
    for (const approval of pending) lines.push(`- ${describeApproval(approval)}`);
    return { text: lines.join("\n"), approvalId: null, actionPlanId: null, executed: false };
  }
  const approval = pending[0];
  // The owner's yes, recorded through the EXISTING approval flow.
  await decideApproval(client, orgId, approval.id, "approved", "owner");
  const planId = await resolvePlanForApproval(client, orgId, approval);
  if (!planId) {
    return {
      text: `Approval ${approval.id} approved, but no action plan could be found for it, so nothing was executed.`,
      approvalId: approval.id,
      actionPlanId: null,
      executed: false,
    };
  }
  const { rows: [plan] } = await client.query(
    "SELECT id, steps, status FROM ai_action_plans WHERE id = $1 AND org_id = $2", [planId, orgId],
  );
  if (!plan) {
    return {
      text: `Approval ${approval.id} approved, but its action plan ${planId} was not found, so nothing was executed.`,
      approvalId: approval.id,
      actionPlanId: null,
      executed: false,
    };
  }
  if (plan.status === "draft" || plan.status === "failed") {
    try {
      await transitionPlan(client, orgId, plan.id, "approved");
    } catch (err) {
      return {
        text: `Approval ${approval.id} approved, but the plan ${plan.id} could not move to approved (${err.code ?? err.message}), so nothing was executed.`,
        approvalId: approval.id,
        actionPlanId: plan.id,
        executed: false,
      };
    }
  }
  // executePlan under a SAVEPOINT: a refusal inside it (money
  // gate, observe_only) must not abort the chat transaction —
  // the approval decision above stands and a failure reply is
  // stored instead.
  await client.query("SAVEPOINT chat_execute");
  let result;
  try {
    result = await executePlan(client, orgId, { planId: plan.id });
    await client.query("RELEASE SAVEPOINT chat_execute");
  } catch (err) {
    await client.query("ROLLBACK TO SAVEPOINT chat_execute");
    await client.query("RELEASE SAVEPOINT chat_execute");
    return {
      text: `Approval ${approval.id} approved, but the plan ${plan.id} did not execute: ${err.code ?? err.message}. Nothing was changed by this step.`,
      approvalId: approval.id,
      actionPlanId: plan.id,
      executed: false,
    };
  }
  if (result.status !== "done") {
    const failed = result.results.find((r) => r.state === "failed");
    return {
      text: `Approval ${approval.id} approved, but the plan ${plan.id} did not finish: ${failed?.error ?? "plan_failed"}. Nothing was changed by the failed step.`,
      approvalId: approval.id,
      actionPlanId: plan.id,
      executed: false,
    };
  }
  const done = result.results
    .filter((r) => r.state === "succeeded")
    .map((r) => `${r.kind}${r.result?.effect ? ` (${r.result.effect})` : ""}`)
    .join(", ");
  return {
    text: `Done — plan ${plan.id} executed: ${done}.`,
    approvalId: approval.id,
    actionPlanId: plan.id,
    executed: true,
  };
}

async function handleReject(client, orgId, pending) {
  if (pending.length === 0) {
    return { text: "No pending approvals. Nothing was rejected.", approvalId: null, actionPlanId: null, executed: false };
  }
  if (pending.length > 1) {
    const lines = ["There is more than one pending approval, so I rejected nothing. Which one should I reject?"];
    for (const approval of pending) lines.push(`- ${describeApproval(approval)}`);
    return { text: lines.join("\n"), approvalId: null, actionPlanId: null, executed: false };
  }
  const approval = pending[0];
  await decideApproval(client, orgId, approval.id, "rejected", "owner");
  return {
    text: `Rejected — ${describeApproval(approval)}. Nothing was executed.`,
    approvalId: approval.id,
    actionPlanId: null,
    executed: false,
  };
}

// ---- Post a message (owner turn + AI reply) ----

export async function postOwnerMessage(client, orgId, conversationId, text) {
  if (typeof text !== "string" || text.trim().length === 0 || text.length > OWNER_CHAT_MESSAGE_MAX) {
    throw chatError("owner_chat_message_invalid", "message text must be 1..5000 characters");
  }
  const conversation = await loadConversation(client, orgId, conversationId);
  const parsed = parseOwnerChatIntent(text);
  const cleanText = text.trim();
  const ownerMessage = await insertMessage(client, orgId, {
    conversationId: conversation.id,
    role: "owner",
    text: cleanText,
    intent: parsed.intent,
  });
  // First message names the chat: a 'New chat' takes its title
  // from the first message (truncated), never invented.
  let updatedConversation = mapConversation(conversation);
  if (conversation.title === "New chat") {
    const { rows: [row] } = await client.query(
      "UPDATE owner_conversations SET title = $1, updated_at = now() WHERE id = $2 RETURNING id, org_id, title, status, created_at, updated_at",
      [cleanText.slice(0, OWNER_CHAT_TITLE_MAX), conversation.id],
    );
    updatedConversation = mapConversation(row);
  }

  let reply;
  if (parsed.intent === "approve" || parsed.intent === "reject") {
    const pending = await listPendingApprovals(client, orgId);
    reply = parsed.intent === "approve"
      ? await handleApprove(client, orgId, pending)
      : await handleReject(client, orgId, pending);
  } else if (parsed.intent === "status_today") {
    reply = { text: await answerStatusToday(client, orgId), approvalId: null, actionPlanId: null };
  } else if (parsed.intent === "list_suggestions") {
    reply = { text: await answerListSuggestions(client, orgId), approvalId: null, actionPlanId: null };
  } else if (parsed.intent === "lookup_order") {
    reply = { text: await answerLookupOrder(client, orgId, parsed.orderNumber), approvalId: null, actionPlanId: null };
  } else if (parsed.intent === "lookup_store") {
    reply = { text: await answerLookupStore(client, orgId, parsed.name), approvalId: null, actionPlanId: null };
  } else if (parsed.intent === "lookup_product") {
    reply = { text: await answerLookupProduct(client, orgId, parsed.name), approvalId: null, actionPlanId: null };
  } else if (parsed.intent === "create_store") {
    reply = { text: answerCreateStore(), approvalId: null, actionPlanId: null };
  } else if (parsed.intent === "help") {
    reply = { text: answerHelp(), approvalId: null, actionPlanId: null };
  } else {
    reply = { text: answerUnknown(), approvalId: null, actionPlanId: null };
  }

  const aiMessage = await insertMessage(client, orgId, {
    conversationId: conversation.id,
    role: "ai",
    text: reply.text,
    intent: parsed.intent,
    actionPlanId: reply.actionPlanId,
    approvalId: reply.approvalId,
  });
  return { conversation: updatedConversation, ownerMessage, aiMessage, intent: parsed.intent, executed: reply.executed === true };
}
