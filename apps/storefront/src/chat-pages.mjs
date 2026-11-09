// @botsteam-commerce/storefront — Wave 0071 (Builder C):
// Owner single-chat UI.
//
// One chat window for the owner: a conversation list (newest
// first) + the selected thread, owner messages on the right and
// AI messages on the left, plain form POSTs (no JS framework, no
// websockets), a "New chat" button, and Approve / Reject buttons
// on suggestion cards when the AI reply references a pending
// approval. Execution results render as follow-up AI messages
// ("Done" + what changed, or failure + reason) — the engine
// writes those messages; this page only renders them.
//
// INTEGRATOR WIRING (admin.mjs — this file changes neither the
// shell nor the router; the wiring is three small additions):
//   import { chatPage, chatNewRoute, chatSendRoute, chatApproveRoute, chatRejectRoute } from "./chat-pages.mjs";
//   // ADMIN_NAV (near the AI pages):
//   //   { href: "/admin/chat", label: "Chat" }
//   // handleAdmin POST (CSRF is checked in handleAdmin before
//   // dispatch, exactly as for the other admin routes):
//   //   /admin/chat/new               -> chatNewRoute
//   //   /admin/chat/send              -> chatSendRoute
//   //   /admin/chat/:id/approve       -> chatApproveRoute
//   //   /admin/chat/:id/reject        -> chatRejectRoute
//   // handleAdmin GET:
//   //   /admin/chat                   -> chatPage
//
// Permission: chat.use (RBAC_PERMISSIONS, rbac.mjs). Owners
// always pass; a non-owner member without the permission gets a
// 403 on every POST and on the GET. Every write is audited via
// writeAdminAudit.
//
// Engine (Builder A, packages/commerce-core/src/owner-chat.mjs):
//   createConversation(client, orgId, { title })
//   postOwnerMessage(client, orgId, conversationId, text)
//     -> { conversation, ownerMessage, aiMessage, intent, executed }
//     (executed is true only when an approval's plan really ran)
//   getConversation(client, orgId, conversationId)
//     -> { conversation, messages } — messages carry role
//        ("owner"/"ai"), text, intent, actionPlanId, approvalId.
//   listConversations(client, orgId) -> newest first
//   (engine order: updated_at DESC — this page keeps it).
//
// Approve / reject go through the EXISTING ai-manager approval
// flow, exactly as the engine does for a typed "haan"/"nahi":
// there is no second approval path and no chat-side execution
// of a money step. The engine's disambiguation is 0 pending
// approves nothing, >1 refuses and asks which one, exactly 1
// decides that approval and executes its plan. The Approve /
// Reject buttons reuse that rule through postOwnerMessage —
// but only after this page has verified the named approval is
// (a) still pending in THIS org, (b) referenced by a message in
// THIS conversation, and (c) the ONLY pending approval in the
// org. A named approval failing any check decides nothing.
//
// Suggestion cards: the engine's list-suggestions reply is
// plain text listing pending approvals as "<uuid>: <action> —
// <summary>". This page extracts those UUIDs from the AI
// message text and renders a card only for the ones still
// pending in this org (via listPendingApprovals), with the
// summary read back from the ai_approvals row — never invented.
// A decided approval renders no buttons; its outcome is already
// in the follow-up AI message text.

import { escapeHtml } from "./render.mjs";
import {
  renderAdminPage,
  getOrgName,
  writeAdminAudit,
  denyWithoutPermission,
} from "./admin.mjs";
import {
  createConversation,
  postOwnerMessage,
  getConversation,
  listConversations,
} from "../../../packages/commerce-core/src/owner-chat.mjs";
import { listPendingApprovals } from "@botsteam-commerce/commerce-core";

export const CHAT_PERMISSIONS = {
  chat: "chat.use",
};

const UUID_PATTERN = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;

function messageRole(message) {
  if (message.role === "owner" || message.role === "ai") return message.role;
  if (message.direction === "in") return "owner";
  if (message.direction === "out") return "ai";
  return "ai";
}

function messageText(message) {
  const text = message.text ?? message.content ?? message.body ?? "";
  return String(text);
}

/** Pending approvals (this org) referenced by an AI message's text. */
function pendingApprovalsInMessage(message, pendingById) {
  const text = messageText(message);
  const found = new Map();
  for (const match of text.match(UUID_PATTERN) ?? []) {
    const approval = pendingById.get(match.toLowerCase());
    if (approval && !found.has(approval.id)) found.set(approval.id, approval);
  }
  return [...found.values()];
}

function renderSuggestionCard(approval, conversationId) {
  const summary = `${approval.action} — ${approval.summary ?? ""}`.trim();
  return `<div class="chat-suggestion" style="margin-top:8px;padding:8px;border:1px solid #999;background:#fff;text-align:left;">
<p><strong>Suggestion:</strong> ${escapeHtml(summary)}</p>
<form method="post" action="/admin/chat/${escapeHtml(String(conversationId))}/approve" style="display:inline"><input type="hidden" name="approval_id" value="${escapeHtml(String(approval.id))}"><button type="submit">Approve</button></form>
<form method="post" action="/admin/chat/${escapeHtml(String(conversationId))}/reject" style="display:inline"><input type="hidden" name="approval_id" value="${escapeHtml(String(approval.id))}"><button type="submit">Reject</button></form>
</div>`;
}

function renderThreadMessage(message, conversationId, pendingById) {
  const role = messageRole(message);
  const text = messageText(message);
  const align = role === "owner" ? "margin-left:auto;text-align:right;background:#e8f0fe;" : "margin-right:auto;text-align:left;background:#f1f1f1;";
  const who = role === "owner" ? "You" : "AI";
  let cards = "";
  if (role === "ai") {
    cards = pendingApprovalsInMessage(message, pendingById)
      .map((approval) => renderSuggestionCard(approval, conversationId))
      .join("");
  }
  return `<div class="chat-${role}" data-role="${role}" style="max-width:85%;margin:6px 0;padding:8px 10px;border-radius:8px;${align}"><strong>${who}:</strong> ${escapeHtml(text)}${cards}</div>`;
}

/** GET /admin/chat — the single chat window. */
export async function chatPage(client, orgId, url, { memberId = null } = {}, error = null) {
  const denied = await denyWithoutPermission(client, orgId, memberId, CHAT_PERMISSIONS.chat);
  if (denied) return denied;
  const orgName = await getOrgName(client, orgId);
  const conversations = await listConversations(client, orgId);
  const pending = await listPendingApprovals(client, orgId);
  const pendingById = new Map(pending.map((a) => [String(a.id).toLowerCase(), a]));
  const selectedId = url?.searchParams?.get("conversation") ?? null;
  let selected = null;
  let messages = [];
  let selectedError = null;
  if (selectedId) {
    try {
      const got = await getConversation(client, orgId, selectedId);
      selected = got.conversation ?? null;
      messages = got.messages ?? [];
    } catch (err) {
      // A conversation from another org (or a deleted one) is
      // simply not visible: show the list with an error, never
      // the other org's messages and never a crash.
      selectedError = "That conversation does not exist in your org.";
    }
  } else if (conversations.length > 0) {
    const got = await getConversation(client, orgId, conversations[0].id);
    selected = got.conversation ?? null;
    messages = got.messages ?? [];
  }
  const listHtml = conversations.length === 0
    ? "<p>No conversations yet — start a new chat below.</p>"
    : `<ul>${conversations.map((c) => `<li><a href="/admin/chat?conversation=${escapeHtml(String(c.id))}">${escapeHtml(String(c.title ?? "Chat"))}</a>${selected && String(c.id) === String(selected.id) ? " (open)" : ""}</li>`).join("")}</ul>`;
  const threadHtml = selected
    ? `<h3>${escapeHtml(String(selected.title ?? "Chat"))}</h3>
<div style="width:100%;max-width:720px;display:flex;flex-direction:column;">
${messages.length === 0 ? "<p>No messages yet.</p>" : messages.map((m) => renderThreadMessage(m, selected.id, pendingById)).join("")}
</div>
<form method="post" action="/admin/chat/send" style="width:100%;max-width:720px;display:flex;gap:8px;flex-wrap:wrap;margin-top:12px;"><input type="hidden" name="conversation_id" value="${escapeHtml(String(selected.id))}"><label style="flex:1 1 200px;">Message <input name="text" style="width:100%;box-sizing:border-box;" required></label><button type="submit">Send</button></form>`
    : "<p>Select a conversation or start a new chat.</p>";
  const body = `
${error ? `<p><strong>Error:</strong> ${escapeHtml(error)}</p>` : ""}
${selectedError ? `<p><strong>Error:</strong> ${escapeHtml(selectedError)}</p>` : ""}
<h3>Conversations</h3>
${listHtml}
<form method="post" action="/admin/chat/new"><button type="submit">New chat</button></form>
<h3>Chat</h3>
${threadHtml}`;
  return { status: 200, html: renderAdminPage({ orgName, title: "Chat", body }) };
}

/** POST /admin/chat/new — create a conversation, redirect to it. RBAC: chat.use. */
export async function chatNewRoute(client, orgId, { memberId, traceId }) {
  const denied = await denyWithoutPermission(client, orgId, memberId, CHAT_PERMISSIONS.chat);
  if (denied) return denied;
  try {
    const conversation = await createConversation(client, orgId, { title: "New chat" });
    await writeAdminAudit(client, {
      orgId,
      memberId,
      entityType: "owner_conversation",
      entityId: conversation.id,
      action: "chat_new",
      details: {},
      traceId,
    });
    return { status: 303, redirect: `/admin/chat?conversation=${conversation.id}` };
  } catch (err) {
    return chatPage(client, orgId, { searchParams: new URLSearchParams() }, { memberId }, err.message);
  }
}

/** POST /admin/chat/send — post one owner message, redirect back to the thread. RBAC: chat.use. */
export async function chatSendRoute(client, orgId, { form, memberId, traceId }) {
  const denied = await denyWithoutPermission(client, orgId, memberId, CHAT_PERMISSIONS.chat);
  if (denied) return denied;
  const text = (form?.get ? (form.get("text") ?? "") : (form?.text ?? "")).trim();
  const conversationId = (form?.get ? (form.get("conversation_id") ?? "") : (form?.conversation_id ?? "")).trim() || null;
  const url = { searchParams: new URLSearchParams(conversationId ? `conversation=${conversationId}` : "") };
  if (!text) {
    return chatPage(client, orgId, url, { memberId }, "Write a message first — an empty message was not sent.");
  }
  try {
    let id = conversationId;
    if (!id) {
      const created = await createConversation(client, orgId, { title: text.slice(0, 60) });
      id = created.id;
    }
    const result = await postOwnerMessage(client, orgId, id, text);
    const conversation = result.conversation ?? { id };
    await writeAdminAudit(client, {
      orgId,
      memberId,
      entityType: "owner_message",
      entityId: result.ownerMessage?.id ?? conversation.id,
      action: "chat_send",
      details: { conversation_id: conversation.id, intent: result.intent ?? null },
      traceId,
    });
    return { status: 303, redirect: `/admin/chat?conversation=${conversation.id}` };
  } catch (err) {
    return chatPage(client, orgId, url, { memberId }, err.message);
  }
}

/**
 * Shared approve/reject: the pending approval is named by the
 * form. It is decided ONLY when it is still pending in this org,
 * is referenced by a message in this conversation, and is the
 * only pending approval in the org (the engine's disambiguation:
 * 0 approves nothing, >1 refuses). The decision itself is posted
 * as the owner's "haan"/"nahi" through the engine, so the
 * existing ai-manager flow decides it and executes the plan, and
 * the follow-up AI message ("Done" + what changed, or failure +
 * reason) renders on the redirected thread.
 */
async function chatDecideRoute(client, orgId, conversationId, decision, { form, memberId, traceId }) {
  const denied = await denyWithoutPermission(client, orgId, memberId, CHAT_PERMISSIONS.chat);
  if (denied) return denied;
  const approvalId = (form?.get ? (form.get("approval_id") ?? "") : (form?.approval_id ?? "")).trim() || null;
  const url = { searchParams: new URLSearchParams(`conversation=${conversationId}`) };
  if (!approvalId) {
    return chatPage(client, orgId, url, { memberId }, "No suggestion was named — nothing was decided.");
  }
  try {
    const pending = await listPendingApprovals(client, orgId);
    const named = pending.find((a) => String(a.id) === approvalId);
    if (!named) {
      return chatPage(client, orgId, url, { memberId }, "That suggestion is not pending in your org — nothing was decided.");
    }
    if (pending.length > 1) {
      return chatPage(client, orgId, url, { memberId }, "There is more than one pending approval, so nothing was decided. Say which one to decide in the chat.");
    }
    const got = await getConversation(client, orgId, conversationId);
    const referenced = (got.messages ?? []).some(
      (m) => messageText(m).includes(approvalId) || String(m.approvalId ?? "") === approvalId,
    );
    if (!referenced) {
      return chatPage(client, orgId, url, { memberId }, "That suggestion was not made in this conversation — nothing was decided.");
    }
    const result = await postOwnerMessage(client, orgId, conversationId, decision === "approved" ? "haan" : "nahi");
    await writeAdminAudit(client, {
      orgId,
      memberId,
      entityType: "ai_approvals",
      entityId: approvalId,
      action: decision === "approved" ? "chat_approve" : "chat_reject",
      details: { conversation_id: conversationId, intent: result.intent ?? null },
      traceId,
    });
    return { status: 303, redirect: `/admin/chat?conversation=${conversationId}` };
  } catch (err) {
    return chatPage(client, orgId, url, { memberId }, err.message);
  }
}

/** POST /admin/chat/:id/approve — approve the named pending suggestion. RBAC: chat.use. */
export async function chatApproveRoute(client, orgId, conversationId, { form, memberId, traceId }) {
  return chatDecideRoute(client, orgId, conversationId, "approved", { form, memberId, traceId });
}

/** POST /admin/chat/:id/reject — reject the named pending suggestion. RBAC: chat.use. */
export async function chatRejectRoute(client, orgId, conversationId, { form, memberId, traceId }) {
  return chatDecideRoute(client, orgId, conversationId, "rejected", { form, memberId, traceId });
}
