// @botsteam-commerce/storefront — Wave 0063, CX experience:
// Admin pages + storefront surface for loyalty / gift cards /
// store credit / referrals, visual search, retention, sizing +
// size exchanges, creators + UGC + payouts, and AP2/A2A/MCP
// protocol status.
//
// INTEGRATOR WIRING (admin.mjs / server.mjs — this file changes
// neither; the integrator adds the dispatch):
//   import { loyaltyPage, loyaltySaveRoute, loyaltyStatusRoute,
//     giftCardStatusRoute, referralCreateRoute, visualSearchPage,
//     retentionPage, retentionToggleRoute, sizingReportPage,
//     sizeProductPage, sizeExchangesPage, sizeExchangeApproveRoute,
//     sizeExchangeFulfilRoute, sizeExchangeCancelRoute, creatorsPage,
//     creatorCreateRoute, creatorStatusRoute,
//     creatorContentApproveRoute, creatorContentRejectRoute,
//     payoutGenerateRoute, payoutIssueRoute, payoutPaidRoute,
//     protocolsPage, protocolToggleRoute } from "./cx-experience-pages.mjs";
//   import { purchaseGiftCardWithTestPayment, getAccountLoyalty,
//     renderAccountLoyaltySection, resolveAbandonedCart,
//     listSizeExchangesForOrder, requestSizeExchangeForAccount,
//     getFitAndCreatorForPdp, renderAccountExchangesSection,
//     parseAmountMinor } from "./cx-experience-pages.mjs";
//   // handleAdmin POST (CSRF is checked in handleAdmin before
//   // dispatch, exactly as for the 0062 CX routes):
//   //   /admin/cx/loyalty                     -> loyaltySaveRoute
//   //   /admin/cx/loyalty/:storeId/:action    -> loyaltyStatusRoute (activate|pause|archive)
//   //   /admin/cx/loyalty/gift-cards/:id/:action -> giftCardStatusRoute (expire|void)
//   //   /admin/cx/loyalty/referrals          -> referralCreateRoute
//   //   /admin/cx/retention/toggle           -> retentionToggleRoute
//   //   /admin/cx/size-exchanges/:id/approve|fulfil|cancel
//   //   /admin/cx/creators                   -> creatorCreateRoute
//   //   /admin/cx/creators/:id/pause|activate
//   //   /admin/cx/creator-content/:id/approve|reject
//   //   /admin/cx/creators/:id/payouts       -> payoutGenerateRoute
//   //   /admin/cx/payouts/:id/issue|mark-paid
//   //   /admin/cx/protocols/:protocol/enable|disable
//   // handleAdmin GET:
//   //   /admin/cx/loyalty /admin/cx/visual-search /admin/cx/retention
//   //   /admin/cx/sizing /admin/cx/sizing/product/:id
//   //   /admin/cx/size-exchanges /admin/cx/creators /admin/cx/protocols
//   // server.mjs: /gift-cards (GET purchase+lookup, POST purchase,
//   // POST lookup), /visual-search (GET + multipart POST),
//   // /cart/recover, /account loyalty section, /account/orders/:id
//   // size-exchange POST, PDP fit + creator content.
//   // + ADMIN_NAV entries for the six new pages.
//
// Conventions copied from cx-returns-pages.mjs /
// cx-promises-pages.mjs: helpers (renderAdminPage / table /
// getStores / getOrgName / writeAdminAudit /
// denyWithoutPermission) are imported from ./admin.mjs — no local
// copies. The session + CSRF gates live in handleAdmin/server.mjs
// and run BEFORE dispatch, so — exactly like the 0062 routes —
// these route functions assume they are called post-CSRF-check
// and only enforce the RBAC permission themselves.
//
// Permissions (added to RBAC_PERMISSIONS in Wave 0063):
// - loyalty + gift cards + credit + referrals: cx.loyalty.manage
// - visual search analytics: cx.visualsearch.manage
// - retention events + toggle: cx.retention.manage
// - sizing report + size exchanges: cx.sizing.manage
// - creators + UGC + payouts: cx.creators.manage
// - protocols: cx.protocols.manage
// Page functions take { memberId }: when the wiring passes one,
// the view permission is enforced; when it does not, the page
// renders (the BI GET pattern — the owner session gate already
// ran). A null memberId on a POST route fails closed (denied).
//
// Honesty rules, enforced here, not just in the engines:
// - gift-card raw codes are NEVER rendered except once, on the
//   purchase confirmation that minted them; admin lists show
//   balances/status only (code_hash is never shown either).
// - visual-search scores are labelled "similarity estimate
//   (colour histogram + perceptual hash, no ML model)" everywhere.
// - creator content is labelled "Creator content", never a
//   verified review.
// - mark-paid on a payout statement records an OUT-OF-BAND
//   payment only — the page says so, it never claims money moved.
// - size return rates with no orders show "no orders yet", never 0.

import { createHash, randomUUID } from "node:crypto";
import { escapeHtml, formatPrice } from "./render.mjs";
import {
  renderAdminPage,
  table,
  getStores,
  getOrgName,
  writeAdminAudit,
  denyWithoutPermission,
} from "./admin.mjs";
import { getTestProvider } from "./checkout.mjs";
import { hashQuoteInput } from "../../../packages/commerce-core/src/pricing.mjs";
import {
  getLoyaltyProgram,
  createLoyaltyProgram,
  updateLoyaltyProgram,
  activateLoyaltyProgram,
  pauseLoyaltyProgram,
  archiveLoyaltyProgram,
  getLoyaltyAccount,
  listLoyaltyLedger,
  purchaseGiftCard,
  lookupGiftCardByCode,
  listGiftCardTransactions,
  expireGiftCard,
  voidGiftCard,
  getStoreCreditBalance,
  listStoreCreditLedger,
  createReferralCode,
  listReferralsForReferrer,
  searchByImage,
  listVisualSearchQueries,
  VISUAL_SEARCH_MAX_BYTES,
  VISUAL_SEARCH_METHOD,
  listRetentionEvents,
  isAbandonedCartRetentionEnabled,
  setAbandonedCartRetentionEnabled,
  getSizeReturnRates,
  getSizeReturnReport,
  requestSizeExchange,
  approveSizeExchange,
  fulfillSizeExchange,
  cancelSizeExchange,
  getSizeExchange,
  listSizeExchanges,
  getProductVariantSizes,
  recommendSize,
  listApprovedContentForProduct,
  createCreator,
  pauseCreator,
  activateCreator,
  listCreators,
  approveCreatorContent,
  rejectCreatorContent,
  listCreatorContent,
  generatePayoutStatement,
  issuePayoutStatement,
  markPayoutStatementPaid,
  getCreatorPayoutSummary,
  listPayoutStatements,
  getProtocolStatus,
  enableProtocol,
  disableProtocol,
  listProtocolSessions,
  listProtocolEvents,
  listSchedulerJobs,
  issueRefund,
  markOrderPaid,
  createPaymentSession,
} from "@botsteam-commerce/commerce-core";

export const CX_EXPERIENCE_PERMISSIONS = {
  loyalty: "cx.loyalty.manage",
  visualSearch: "cx.visualsearch.manage",
  retention: "cx.retention.manage",
  sizing: "cx.sizing.manage",
  creators: "cx.creators.manage",
  protocols: "cx.protocols.manage",
};

export const VISUAL_SEARCH_SCORE_LABEL =
  "similarity estimate (colour histogram + perceptual hash, no ML model)";

function cxLinks() {
  return `<p><a href="/admin/cx/loyalty">Loyalty &amp; Gift Cards</a> &middot; <a href="/admin/cx/visual-search">Visual Search</a> &middot; <a href="/admin/cx/retention">Retention</a> &middot; <a href="/admin/cx/sizing">Sizing &amp; Exchanges</a> &middot; <a href="/admin/cx/creators">Creators</a> &middot; <a href="/admin/cx/protocols">Agentic Protocols</a></p>`;
}

async function gateView(client, orgId, memberId, permission) {
  if (memberId === null || memberId === undefined) return null;
  return denyWithoutPermission(client, orgId, memberId, permission);
}

function parseIntField(form, name, { min = null } = {}) {
  const raw = (form.get(name) ?? "").trim();
  if (raw === "") return null;
  const n = Number(raw);
  if (!Number.isInteger(n)) return null;
  if (min !== null && n < min) return null;
  return n;
}

function parseOptionalText(form, name) {
  const raw = (form.get(name) ?? "").trim();
  return raw === "" ? null : raw;
}

/** Parse a major-units amount ("25.50") into integer minor units without float drift. Returns null when malformed. */
export function parseAmountMinor(raw) {
  if (typeof raw !== "string") return null;
  const text = raw.trim();
  if (!/^\d+(\.\d{1,2})?$/.test(text)) return null;
  const [whole, frac = ""] = text.split(".");
  const minor = Number(whole) * 100 + Number((frac + "00").slice(0, 2));
  return Number.isInteger(minor) && minor > 0 ? minor : null;
}

// ---------------------------------------------------------------- loyalty

/** GET /admin/cx/loyalty — program settings + accounts/ledger + gift cards + credit + referrals. */
export async function loyaltyPage(client, orgId, url, { memberId = null } = {}, error = null) {
  const denied = await gateView(client, orgId, memberId, CX_EXPERIENCE_PERMISSIONS.loyalty);
  if (denied) return denied;
  const orgName = await getOrgName(client, orgId);
  const stores = await getStores(client);
  const storeId = url.searchParams.get("store") || stores[0]?.id || "";
  const customerId = url.searchParams.get("customer") || "";
  const program = storeId ? await getLoyaltyProgram(client, orgId, storeId) : null;
  const { rows: accounts } = storeId
    ? await client.query(
        `SELECT a.*, c.email AS customer_email, c.name AS customer_name
           FROM loyalty_accounts a JOIN customers c ON c.id = a.customer_id
          WHERE a.org_id = $1 AND a.store_id = $2 ORDER BY a.updated_at DESC LIMIT 100`,
        [orgId, storeId],
      )
    : [];
  const pickedCustomerId = customerId || accounts[0]?.customer_id || "";
  const ledger = pickedCustomerId && storeId ? await listLoyaltyLedger(client, orgId, storeId, pickedCustomerId, { limit: 50 }) : [];
  const { rows: giftCards } = storeId
    ? await client.query(
        `SELECT id, initial_minor, balance_minor, currency, status, purchased_order_id, expires_at, created_at
           FROM gift_cards WHERE org_id = $1 AND store_id = $2 ORDER BY created_at DESC LIMIT 100`,
        [orgId, storeId],
      )
    : [];
  const creditBalance = pickedCustomerId && storeId ? await getStoreCreditBalance(client, orgId, storeId, pickedCustomerId) : 0;
  const creditLedger = pickedCustomerId && storeId ? await listStoreCreditLedger(client, orgId, storeId, pickedCustomerId, { limit: 50 }) : [];
  const { rows: referrals } = storeId
    ? await client.query(
        `SELECT r.*, c.email AS referrer_email FROM referrals r
           JOIN customers c ON c.id = r.referrer_customer_id
          WHERE r.org_id = $1 AND r.store_id = $2 ORDER BY r.created_at DESC LIMIT 100`,
        [orgId, storeId],
      )
    : [];
  const body = `
${error ? `<p class="error">${escapeHtml(error)}</p>` : ""}
<h1>Loyalty &amp; Gift Cards</h1>
<p>Loyalty points, gift cards, store credit and referrals for one store. Points are integers, never money; gift-card codes are never shown here — only balances and statuses (the raw code is shown once, to the buyer, when the card is purchased).</p>
${cxLinks()}
<form method="get" action="/admin/cx/loyalty"><label>Store <select name="store"><option value="">— pick a store —</option>${stores.map((s) => `<option value="${s.id}"${s.id === storeId ? " selected" : ""}>${escapeHtml(s.name)}</option>`).join("")}</select></label> <button type="submit">Show</button></form>
${storeId ? `
<h2>Loyalty program</h2>
${program
  ? `<p>Status: <strong>${escapeHtml(program.status)}</strong> &middot; Earn: ${program.pointsPer1000Minor} points per 1000 minor units &middot; 1 point = ${program.pointsValueMinor} minor units &middot; Expiry: ${program.expiryDays === null ? "never" : `${program.expiryDays} days`}</p>
<p>Tiers: ${escapeHtml(program.tier1Name ?? "—")} (from ${program.tier1MinLifetimePoints ?? "—"}) &middot; ${escapeHtml(program.tier2Name ?? "—")} (from ${program.tier2MinLifetimePoints ?? "—"}) &middot; ${escapeHtml(program.tier3Name ?? "—")} (from ${program.tier3MinLifetimePoints ?? "—"})</p>
${program.status === "draft" || program.status === "paused" ? `<form method="post" action="/admin/cx/loyalty/${storeId}/activate" style="display:inline"><button type="submit">Activate</button></form>` : ""}
${program.status === "active" ? `<form method="post" action="/admin/cx/loyalty/${storeId}/pause" style="display:inline"><button type="submit">Pause</button></form>` : ""}
${program.status !== "archived" ? `<form method="post" action="/admin/cx/loyalty/${storeId}/archive" style="display:inline"><button type="submit">Archive</button></form>` : ""}`
  : `<p>No loyalty program for this store yet.</p>`}
<h3>${program ? "Update program" : "Create program"}</h3>
<form method="post" action="/admin/cx/loyalty"><input type="hidden" name="store_id" value="${escapeHtml(storeId)}">
<p><label>Points per 1000 minor units <input name="points_per_1000_minor" type="number" min="1" value="${program?.pointsPer1000Minor ?? 100}"></label>
<label>Minor units per point <input name="points_value_minor" type="number" min="1" value="${program?.pointsValueMinor ?? 1}"></label>
<label>Expiry (days, blank = never) <input name="expiry_days" type="number" min="1" value="${program?.expiryDays ?? ""}"></label></p>
<p><label>Tier 1 name <input name="tier1_name" value="${escapeHtml(program?.tier1Name ?? "")}"></label> <label>from lifetime points <input name="tier1_min_lifetime_points" type="number" min="0" value="${program?.tier1MinLifetimePoints ?? ""}"></label></p>
<p><label>Tier 2 name <input name="tier2_name" value="${escapeHtml(program?.tier2Name ?? "")}"></label> <label>from lifetime points <input name="tier2_min_lifetime_points" type="number" min="0" value="${program?.tier2MinLifetimePoints ?? ""}"></label></p>
<p><label>Tier 3 name <input name="tier3_name" value="${escapeHtml(program?.tier3Name ?? "")}"></label> <label>from lifetime points <input name="tier3_min_lifetime_points" type="number" min="0" value="${program?.tier3MinLifetimePoints ?? ""}"></label></p>
<p><button type="submit">${program ? "Update program" : "Create program"}</button></p></form>
<h2>Accounts</h2>
${table(["Customer", "Points balance", "Lifetime points", "Tier", ""], accounts.map((a) => [
  escapeHtml(a.customer_email ?? a.customer_name ?? a.customer_id),
  String(a.points_balance),
  String(a.lifetime_points),
  escapeHtml(a.tier ?? "—"),
  `<a href="/admin/cx/loyalty?store=${storeId}&customer=${a.customer_id}">Ledger</a>`,
]))}
${pickedCustomerId ? `<h3>Points ledger</h3>
<p>Store-credit balance for this customer: <strong>${creditBalance} minor units</strong>.</p>
${table(["Kind", "Points", "Balance after", "Reason", "Order", "When"], ledger.map((l) => [
  escapeHtml(l.kind),
  String(l.pointsDelta),
  String(l.balanceAfter),
  escapeHtml(l.reason ?? "—"),
  l.orderId ? escapeHtml(l.orderId.slice(0, 8)) : "—",
  escapeHtml(new Date(l.createdAt).toISOString().slice(0, 10)),
]))}
<h3>Store-credit ledger</h3>
${table(["Kind", "Amount", "Balance after", "Reason", "Source", "When"], creditLedger.map((l) => [
  escapeHtml(l.kind),
  String(l.amountMinor),
  String(l.balanceAfter),
  escapeHtml(l.reason ?? "—"),
  escapeHtml(l.source),
  escapeHtml(new Date(l.createdAt).toISOString().slice(0, 10)),
]))}` : ""}
<h2>Gift cards</h2>
<p>Balances and statuses only — raw codes are never stored and never shown here.</p>
${table(["Initial", "Balance", "Currency", "Status", "Purchased order", "Expires", ""], giftCards.map((g) => [
  String(g.initial_minor),
  String(g.balance_minor),
  escapeHtml(g.currency),
  escapeHtml(g.status),
  g.purchased_order_id ? escapeHtml(g.purchased_order_id.slice(0, 8)) : "—",
  g.expires_at ? escapeHtml(new Date(g.expires_at).toISOString().slice(0, 10)) : "—",
  g.status === "active"
    ? `<form method="post" action="/admin/cx/loyalty/gift-cards/${g.id}/expire" style="display:inline"><button type="submit">Expire</button></form> <form method="post" action="/admin/cx/loyalty/gift-cards/${g.id}/void" style="display:inline"><button type="submit">Void</button></form>`
    : "",
]))}
<h2>Referrals</h2>
${table(["Code", "Referrer", "Referee", "Status", "Referrer reward", "Referee reward"], referrals.map((r) => [
  escapeHtml(r.code),
  escapeHtml(r.referrer_email ?? r.referrer_customer_id),
  r.referee_customer_id ? escapeHtml(r.referee_customer_id.slice(0, 8)) : "—",
  escapeHtml(r.status),
  String(r.referrer_reward_points),
  String(r.referee_reward_points),
]))}
<h3>Create a referral code</h3>
<form method="post" action="/admin/cx/loyalty/referrals"><input type="hidden" name="store_id" value="${escapeHtml(storeId)}">
<p><label>Referrer customer ID <input name="customer_id" required></label>
<label>Referrer reward (points) <input name="referrer_reward_points" type="number" min="0" value="0"></label>
<label>Referee reward (points) <input name="referee_reward_points" type="number" min="0" value="0"></label>
<button type="submit">Create code</button></p></form>
` : "<p>Pick a store to manage its loyalty program.</p>"}`;
  return { status: 200, html: renderAdminPage({ orgName, title: "Loyalty & Gift Cards", body }) };
}

/** POST /admin/cx/loyalty — create or update the program for a store. */
export async function loyaltySaveRoute(client, orgId, { form, memberId, traceId }) {
  const denied = await denyWithoutPermission(client, orgId, memberId, CX_EXPERIENCE_PERMISSIONS.loyalty);
  if (denied) return denied;
  const storeId = (form.get("store_id") ?? "").trim();
  const patch = {
    pointsPer1000Minor: parseIntField(form, "points_per_1000_minor", { min: 1 }),
    pointsValueMinor: parseIntField(form, "points_value_minor", { min: 1 }),
    tier1Name: parseOptionalText(form, "tier1_name"),
    tier1MinLifetimePoints: parseIntField(form, "tier1_min_lifetime_points", { min: 0 }),
    tier2Name: parseOptionalText(form, "tier2_name"),
    tier2MinLifetimePoints: parseIntField(form, "tier2_min_lifetime_points", { min: 0 }),
    tier3Name: parseOptionalText(form, "tier3_name"),
    tier3MinLifetimePoints: parseIntField(form, "tier3_min_lifetime_points", { min: 0 }),
    expiryDays: parseIntField(form, "expiry_days", { min: 1 }),
  };
  for (const [key, value] of Object.entries(patch)) if (value === null) delete patch[key];
  try {
    const existing = await getLoyaltyProgram(client, orgId, storeId);
    const program = existing
      ? await updateLoyaltyProgram(client, orgId, storeId, patch)
      : await createLoyaltyProgram(client, orgId, { storeId, ...patch });
    await writeAdminAudit(client, { orgId, memberId, entityType: "loyalty_programs", entityId: program.id, action: existing ? "cx_loyalty_program_updated" : "cx_loyalty_program_created", details: { storeId, status: program.status }, traceId });
    return { status: 303, redirect: `/admin/cx/loyalty?store=${storeId}` };
  } catch (err) {
    return loyaltyPage(client, orgId, { searchParams: new URLSearchParams({ store: storeId }) }, { memberId }, err.message);
  }
}

/** POST /admin/cx/loyalty/:storeId/activate|pause|archive. */
export async function loyaltyStatusRoute(client, orgId, { storeId, action, memberId, traceId }) {
  const denied = await denyWithoutPermission(client, orgId, memberId, CX_EXPERIENCE_PERMISSIONS.loyalty);
  if (denied) return denied;
  try {
    const program =
      action === "activate" ? await activateLoyaltyProgram(client, orgId, storeId)
      : action === "pause" ? await pauseLoyaltyProgram(client, orgId, storeId)
      : await archiveLoyaltyProgram(client, orgId, storeId);
    await writeAdminAudit(client, { orgId, memberId, entityType: "loyalty_programs", entityId: program.id, action: `cx_loyalty_program_${action}d`, details: { storeId, status: program.status }, traceId });
    return { status: 303, redirect: `/admin/cx/loyalty?store=${storeId}` };
  } catch (err) {
    return loyaltyPage(client, orgId, { searchParams: new URLSearchParams({ store: storeId }) }, { memberId }, err.message);
  }
}

/** POST /admin/cx/loyalty/gift-cards/:id/expire|void. */
export async function giftCardStatusRoute(client, orgId, { giftCardId, action, memberId, traceId }) {
  const denied = await denyWithoutPermission(client, orgId, memberId, CX_EXPERIENCE_PERMISSIONS.loyalty);
  if (denied) return denied;
  try {
    const card = action === "expire" ? await expireGiftCard(client, orgId, giftCardId) : await voidGiftCard(client, orgId, giftCardId);
    await writeAdminAudit(client, { orgId, memberId, entityType: "gift_cards", entityId: card.id, action: `cx_gift_card_${action}d`, details: { status: card.status }, traceId });
    return { status: 303, redirect: `/admin/cx/loyalty?store=${card.storeId}` };
  } catch (err) {
    return loyaltyPage(client, orgId, { searchParams: new URLSearchParams() }, { memberId }, err.message);
  }
}

/** POST /admin/cx/loyalty/referrals — create a referral code for a customer. */
export async function referralCreateRoute(client, orgId, { form, memberId, traceId }) {
  const denied = await denyWithoutPermission(client, orgId, memberId, CX_EXPERIENCE_PERMISSIONS.loyalty);
  if (denied) return denied;
  const storeId = (form.get("store_id") ?? "").trim();
  const customerId = (form.get("customer_id") ?? "").trim();
  try {
    const referral = await createReferralCode(client, orgId, storeId, customerId, {
      referrerRewardPoints: parseIntField(form, "referrer_reward_points", { min: 0 }) ?? 0,
      refereeRewardPoints: parseIntField(form, "referee_reward_points", { min: 0 }) ?? 0,
    });
    await writeAdminAudit(client, { orgId, memberId, entityType: "referrals", entityId: referral.id, action: "cx_referral_code_created", details: { storeId, code: referral.code }, traceId });
    return { status: 303, redirect: `/admin/cx/loyalty?store=${storeId}` };
  } catch (err) {
    return loyaltyPage(client, orgId, { searchParams: new URLSearchParams({ store: storeId }) }, { memberId }, err.message);
  }
}

// ---------------------------------------------------------------- visual search

/** GET /admin/cx/visual-search — queries + top matches + scores, labelled as similarity estimates. */
export async function visualSearchPage(client, orgId, url, { memberId = null } = {}, error = null) {
  const denied = await gateView(client, orgId, memberId, CX_EXPERIENCE_PERMISSIONS.visualSearch);
  if (denied) return denied;
  const orgName = await getOrgName(client, orgId);
  const stores = await getStores(client);
  const storeId = url.searchParams.get("store") || stores[0]?.id || "";
  const queries = storeId ? await listVisualSearchQueries(client, orgId, storeId, { limit: 20 }) : [];
  const productIds = [...new Set(queries.flatMap((q) => (q.topMatches ?? []).map((m) => m.product_id)))];
  const { rows: products } = productIds.length > 0
    ? await client.query("SELECT id, name, slug FROM products WHERE id = ANY($1::uuid[])", [productIds])
    : { rows: [] };
  const nameById = new Map(products.map((p) => [p.id, p.name]));
  const body = `
${error ? `<p class="error">${escapeHtml(error)}</p>` : ""}
<h1>Visual Search</h1>
<p>Image searches shoppers ran, with the ranked matches. Scores are ${escapeHtml(VISUAL_SEARCH_SCORE_LABEL)} — classical colour-histogram + perceptual-hash matching, no ML model. No uploaded image is stored, and no customer PII is recorded with a query.</p>
${cxLinks()}
<form method="get" action="/admin/cx/visual-search"><label>Store <select name="store"><option value="">— pick a store —</option>${stores.map((s) => `<option value="${s.id}"${s.id === storeId ? " selected" : ""}>${escapeHtml(s.name)}</option>`).join("")}</select></label> <button type="submit">Show</button></form>
${storeId ? table(["When", "Results", "Top matches (similarity estimate)"], queries.map((q) => [
  escapeHtml(new Date(q.createdAt).toISOString().slice(0, 19).replace("T", " ")),
  String(q.resultCount),
  (q.topMatches ?? []).map((m) => `${escapeHtml(nameById.get(m.product_id) ?? m.product_id.slice(0, 8))} — ${(Number(m.score) * 100).toFixed(1)}%`).join("<br>") || "—",
])) : "<p>Pick a store to see its visual-search queries.</p>"}
<p><a href="/visual-search">Open the shopper visual-search page</a></p>`;
  return { status: 200, html: renderAdminPage({ orgName, title: "Visual Search", body }) };
}

// ---------------------------------------------------------------- retention

/** GET /admin/cx/retention — events list + scheduler job status for the three 0063 jobs + per-store toggle. */
export async function retentionPage(client, orgId, url, { memberId = null } = {}, error = null) {
  const denied = await gateView(client, orgId, memberId, CX_EXPERIENCE_PERMISSIONS.retention);
  if (denied) return denied;
  const orgName = await getOrgName(client, orgId);
  const stores = await getStores(client);
  const storeId = url.searchParams.get("store") || stores[0]?.id || "";
  const kind = url.searchParams.get("kind") || "";
  const events = await listRetentionEvents(client, orgId, {
    storeId: storeId || null,
    kind: kind || null,
    limit: 50,
  });
  const jobs = (await listSchedulerJobs(client, orgId)).filter((j) =>
    ["abandoned_cart_mark", "winback_send", "replenishment_remind"].includes(j.job),
  );
  const enabled = storeId ? await isAbandonedCartRetentionEnabled(client, orgId, storeId) : true;
  const body = `
${error ? `<p class="error">${escapeHtml(error)}</p>` : ""}
<h1>Retention</h1>
<p>Abandoned carts, cart recoveries, winback offers and replenishment reminders. Reminders are QUEUED through the test notification provider only — nothing is actually emailed or texted. Guest carts never receive reminders (they have no recipient email).</p>
${cxLinks()}
<form method="get" action="/admin/cx/retention"><label>Store <select name="store"><option value="">All stores</option>${stores.map((s) => `<option value="${s.id}"${s.id === storeId ? " selected" : ""}>${escapeHtml(s.name)}</option>`).join("")}</select></label> <label>Kind <select name="kind"><option value="">All kinds</option>${["cart_abandoned", "cart_recovered", "winback_sent", "replenishment_sent"].map((k) => `<option value="${k}"${k === kind ? " selected" : ""}>${escapeHtml(k)}</option>`).join("")}</select></label> <button type="submit">Filter</button></form>
<h2>Abandoned-cart marking</h2>
${storeId ? `<p>For this store: <strong>${enabled ? "enabled" : "disabled"}</strong> (missing flag = enabled). The threshold is 24 hours by default — the scheduler calls markAbandonedCarts with the threshold; there is no per-store numeric threshold setting.</p>
<form method="post" action="/admin/cx/retention/toggle"><input type="hidden" name="store_id" value="${escapeHtml(storeId)}"><input type="hidden" name="enabled" value="${enabled ? "0" : "1"}"><button type="submit">${enabled ? "Disable abandoned-cart marking" : "Enable abandoned-cart marking"}</button></form>` : "<p>Pick a store to toggle abandoned-cart marking.</p>"}
<h2>Scheduler jobs</h2>
${table(["Job", "Enabled", "Last run"], jobs.map((j) => [
  escapeHtml(j.job),
  j.enabled ? "yes" : "no",
  j.last_run_at ? escapeHtml(new Date(j.last_run_at).toISOString().slice(0, 19).replace("T", " ")) : "never",
]))}
<p>Jobs are run and toggled from <a href="/admin/scheduler">Scheduler</a>.</p>
<h2>Retention events</h2>
${table(["Kind", "Customer", "Cart", "Order", "Channel", "When"], events.map((e) => [
  escapeHtml(e.kind),
  e.customer_id ? escapeHtml(e.customer_id.slice(0, 8)) : "—",
  e.cart_id ? escapeHtml(e.cart_id.slice(0, 8)) : "—",
  e.order_id ? escapeHtml(e.order_id.slice(0, 8)) : "—",
  escapeHtml(e.channel ?? "—"),
  escapeHtml(new Date(e.created_at).toISOString().slice(0, 19).replace("T", " ")),
]))}`;
  return { status: 200, html: renderAdminPage({ orgName, title: "Retention", body }) };
}

/** POST /admin/cx/retention/toggle — per-store abandoned-cart on/off. */
export async function retentionToggleRoute(client, orgId, { form, memberId, traceId }) {
  const denied = await denyWithoutPermission(client, orgId, memberId, CX_EXPERIENCE_PERMISSIONS.retention);
  if (denied) return denied;
  const storeId = (form.get("store_id") ?? "").trim();
  const enabled = form.get("enabled") !== "0";
  try {
    await setAbandonedCartRetentionEnabled(client, orgId, { storeId, enabled });
    await writeAdminAudit(client, { orgId, memberId, entityType: "store_flags", entityId: storeId, action: "cx_retention_abandoned_cart_toggled", details: { storeId, enabled }, traceId });
    return { status: 303, redirect: `/admin/cx/retention?store=${storeId}` };
  } catch (err) {
    return retentionPage(client, orgId, { searchParams: new URLSearchParams({ store: storeId }) }, { memberId }, err.message);
  }
}

// ---------------------------------------------------------------- sizing

/** GET /admin/cx/sizing — the sizing report: per-product return rates, highest first. */
export async function sizingReportPage(client, orgId, url, { memberId = null } = {}, error = null) {
  const denied = await gateView(client, orgId, memberId, CX_EXPERIENCE_PERMISSIONS.sizing);
  if (denied) return denied;
  const orgName = await getOrgName(client, orgId);
  const stores = await getStores(client);
  const storeId = url.searchParams.get("store") || stores[0]?.id || "";
  const report = storeId ? await getSizeReturnReport(client, orgId, storeId, { limit: 100 }) : { products: [] };
  const body = `
${error ? `<p class="error">${escapeHtml(error)}</p>` : ""}
<h1>Sizing &amp; Exchanges</h1>
<p>Size-fit return rates from real order lines and size_fit returns. A rate is null when a size has no orders — shown as "no orders yet", never 0. Sizes exist only via a product option literally named Size.</p>
${cxLinks()}
<form method="get" action="/admin/cx/sizing"><label>Store <select name="store"><option value="">— pick a store —</option>${stores.map((s) => `<option value="${s.id}"${s.id === storeId ? " selected" : ""}>${escapeHtml(s.name)}</option>`).join("")}</select></label> <button type="submit">Show</button></form>
<p><a href="/admin/cx/size-exchanges${storeId ? `?store=${storeId}` : ""}">Size-exchange queue</a></p>
${storeId ? table(["Product", "Ordered", "Size-fit returns", "Return rate", "Worst sizes"], report.products.map((p) => [
  `<a href="/admin/cx/sizing/product/${p.productId}?store=${storeId}">${escapeHtml(p.productName)}</a>`,
  String(p.ordered),
  String(p.returnedForSize),
  p.rateBps === null ? "no orders yet" : `${(p.rateBps / 100).toFixed(1)}%`,
  p.topSizes.map((s) => `${escapeHtml(s.size)} ${s.rateBps === null ? "no orders yet" : `${(s.rateBps / 100).toFixed(1)}%`} (${s.returnedForSize}/${s.ordered})`).join("<br>") || "—",
])) : "<p>Pick a store to see its sizing report.</p>"}`;
  return { status: 200, html: renderAdminPage({ orgName, title: "Sizing & Exchanges", body }) };
}

/** GET /admin/cx/sizing/product/:id — per-size return rates for one product. */
export async function sizeProductPage(client, orgId, productId, url, { memberId = null } = {}, error = null) {
  const denied = await gateView(client, orgId, memberId, CX_EXPERIENCE_PERMISSIONS.sizing);
  if (denied) return denied;
  const orgName = await getOrgName(client, orgId);
  const storeId = url.searchParams.get("store") || "";
  const stores = await getStores(client);
  const pickedStoreId = storeId || stores[0]?.id || "";
  let rates = null;
  let loadError = error;
  if (pickedStoreId) {
    try {
      rates = await getSizeReturnRates(client, orgId, pickedStoreId, { productId });
    } catch (err) {
      loadError = err.message;
    }
  }
  const body = `
${loadError ? `<p class="error">${escapeHtml(loadError)}</p>` : ""}
<h1>Size return rates</h1>
<p>Per-size return rates for one product, from real order lines and size_fit returns. A size with no orders shows "no orders yet" — its rate is unknown, never 0.</p>
${cxLinks()}
${rates ? `
<p>Product: <strong>${escapeHtml(rates.productName)}</strong></p>
${table(["Size", "Ordered", "Returned for size", "Return rate"], rates.sizes.map((s) => [
  escapeHtml(s.size ?? "— no Size option —"),
  String(s.ordered),
  String(s.returnedForSize),
  s.rateBps === null ? "no orders yet" : `${(s.rateBps / 100).toFixed(1)}%`,
]))}` : "<p>Pick a store, then open a product from the sizing report.</p>"}
<p><a href="/admin/cx/sizing${pickedStoreId ? `?store=${pickedStoreId}` : ""}">Back to the sizing report</a></p>`;
  return { status: 200, html: renderAdminPage({ orgName, title: "Size return rates", body }) };
}

/** GET /admin/cx/size-exchanges — the owner queue, newest first. */
export async function sizeExchangesPage(client, orgId, url, { memberId = null } = {}, error = null, notice = null) {
  const denied = await gateView(client, orgId, memberId, CX_EXPERIENCE_PERMISSIONS.sizing);
  if (denied) return denied;
  const orgName = await getOrgName(client, orgId);
  const stores = await getStores(client);
  const storeId = url.searchParams.get("store") || stores[0]?.id || "";
  const status = url.searchParams.get("status") || "";
  const exchanges = storeId ? await listSizeExchanges(client, orgId, storeId, { status: status || null }) : [];
  const body = `
${error ? `<p class="error">${escapeHtml(error)}</p>` : ""}
${notice ? `<p><strong>${escapeHtml(notice)}</strong></p>` : ""}
<h1>Size exchanges</h1>
<p>Exchanges opened from an approved or received size_fit return. Fulfilling mints the replacement order. Cheaper replacement: the difference is refunded through the existing refund flow. Pricier replacement: the original line is refunded in full and the replacement order is left payable in full through the normal test payment — the customer pays the new price, so the net extra is exactly the price difference and nothing is double-charged.</p>
${cxLinks()}
<form method="get" action="/admin/cx/size-exchanges"><label>Store <select name="store"><option value="">— pick a store —</option>${stores.map((s) => `<option value="${s.id}"${s.id === storeId ? " selected" : ""}>${escapeHtml(s.name)}</option>`).join("")}</select></label> <label>Status <select name="status"><option value="">All statuses</option>${["requested", "approved", "fulfilled", "cancelled"].map((s) => `<option value="${s}"${s === status ? " selected" : ""}>${escapeHtml(s)}</option>`).join("")}</select></label> <button type="submit">Filter</button></form>
${storeId ? table(["Original order", "RMA", "Price difference", "Status", "Replacement order", "Refund", ""], await Promise.all(exchanges.map(async (e) => {
  const detail = await getSizeExchange(client, orgId, storeId, e.id);
  const variants = await getProductVariantSizes(client, e.productId);
  return [
    escapeHtml(e.originalOrderNumber ?? ""),
    escapeHtml(detail?.rmaNumber ?? "—"),
    `${e.priceDifferenceMinor} minor units${e.priceDifferenceMinor > 0 ? " (pricier — extra due)" : e.priceDifferenceMinor < 0 ? " (cheaper — refund due)" : " (even)"}`,
    escapeHtml(e.status),
    e.newOrderId ? escapeHtml(e.newOrderId.slice(0, 8)) : "—",
    e.refundId ? escapeHtml(e.refundId.slice(0, 8)) : "—",
    e.status === "requested"
      ? `<form method="post" action="/admin/cx/size-exchanges/${e.id}/approve" style="display:inline"><label>Replacement size <select name="to_variant_id">${variants.filter((v) => v.size !== null && v.variantId !== e.fromVariantId).map((v) => `<option value="${v.variantId}"${v.variantId === e.toVariantId ? " selected" : ""}>${escapeHtml(v.size ?? "")} — ${v.priceMinor}</option>`).join("")}</select></label> <button type="submit">Approve</button></form> <form method="post" action="/admin/cx/size-exchanges/${e.id}/cancel" style="display:inline"><button type="submit">Cancel</button></form>`
      : e.status === "approved"
        ? `<form method="post" action="/admin/cx/size-exchanges/${e.id}/fulfil" style="display:inline"><button type="submit">Fulfil</button></form> <form method="post" action="/admin/cx/size-exchanges/${e.id}/cancel" style="display:inline"><button type="submit">Cancel</button></form>`
        : "",
  ];
}))) : "<p>Pick a store to see its size-exchange queue.</p>"}
<p><a href="/admin/cx/sizing${storeId ? `?store=${storeId}` : ""}">Back to the sizing report</a></p>`;
  return { status: 200, html: renderAdminPage({ orgName, title: "Size exchanges", body }) };
}

/** POST /admin/cx/size-exchanges/:id/approve — fix the replacement variant + price difference. */
export async function sizeExchangeApproveRoute(client, orgId, { exchangeId, form, memberId, traceId }) {
  const denied = await denyWithoutPermission(client, orgId, memberId, CX_EXPERIENCE_PERMISSIONS.sizing);
  if (denied) return denied;
  const toVariantId = (form.get("to_variant_id") ?? "").trim() || null;
  try {
    const { rows: [exchange] } = await client.query("SELECT store_id FROM size_exchanges WHERE id = $1 AND org_id = $2", [exchangeId, orgId]);
    if (!exchange) throw new Error("no such size exchange in this org");
    const updated = await approveSizeExchange(client, orgId, exchange.store_id, exchangeId, { toVariantId, memberId });
    await writeAdminAudit(client, { orgId, memberId, entityType: "size_exchanges", entityId: exchangeId, action: "cx_size_exchange_approved", details: { to_variant_id: updated.toVariantId, price_difference_minor: updated.priceDifferenceMinor }, traceId });
    return { status: 303, redirect: `/admin/cx/size-exchanges?store=${exchange.store_id}` };
  } catch (err) {
    return sizeExchangesPage(client, orgId, { searchParams: new URLSearchParams() }, { memberId }, err.message);
  }
}

/** POST /admin/cx/size-exchanges/:id/fulfil — mint the replacement order, settle the price difference (Gap #2: refund + recharge). */
export async function sizeExchangeFulfilRoute(client, orgId, { exchangeId, memberId, traceId }) {
  const denied = await denyWithoutPermission(client, orgId, memberId, CX_EXPERIENCE_PERMISSIONS.sizing);
  if (denied) return denied;
  const { rows: [exchange] } = await client.query("SELECT store_id, original_order_id, from_variant_id, product_id FROM size_exchanges WHERE id = $1 AND org_id = $2", [exchangeId, orgId]);
  if (!exchange) return sizeExchangesPage(client, orgId, { searchParams: new URLSearchParams() }, { memberId }, "No such size exchange in this org.");
  let provider = null;
  try {
    provider = getTestProvider();
  } catch {
    provider = null;
  }
  try {
    const result = await fulfillSizeExchange(client, orgId, exchange.store_id, exchangeId, { provider, memberId });
    await writeAdminAudit(client, { orgId, memberId, entityType: "size_exchanges", entityId: exchangeId, action: "cx_size_exchange_fulfilled", details: { new_order_id: result.newOrder.id, extra_charge_due_minor: result.extraChargeDueMinor, refund_id: result.refund?.id ?? null }, traceId });
    // Gap #2 — pricier replacement, resolved with existing flows
    // only: refund the original line's FULL price through the
    // existing issueRefund (the original order walks to
    // partially_refunded — the known side effect), and leave the
    // replacement order payable IN FULL through the normal test
    // payment. The customer paid the original total, gets the
    // original line refunded, then pays the replacement total:
    // net extra = new price − old price, exactly the difference,
    // and nothing is charged twice. When the refund cannot run
    // (no test provider, or no captured intent on the original
    // order), no top-up charge is invented: the replacement stays
    // placed/unpaid and the extra due is surfaced on the queue.
    if (result.extraChargeDueMinor > 0) {
      const { rows: [line] } = await client.query(
        `SELECT mol.quantity, v.price_minor FROM merchant_order_lines mol
           JOIN product_variants v ON v.id = mol.variant_id
          WHERE mol.order_id = $1 AND mol.variant_id = $2`,
        [exchange.original_order_id, exchange.from_variant_id],
      );
      const { rows: [intent] } = await client.query(
        "SELECT provider_intent_id FROM payment_intents WHERE order_id = $1 AND status IN ('captured', 'succeeded') ORDER BY created_at DESC LIMIT 1",
        [exchange.original_order_id],
      );
      if (!provider || !intent || !line) {
        const reason = !provider ? "the test payment provider is not configured" : !intent ? "the original order has no captured payment to refund" : "the original order line could not be found";
        return sizeExchangesPage(client, orgId, { searchParams: new URLSearchParams({ store: exchange.store_id }) }, { memberId }, null,
          `Exchange fulfilled, but the original-line refund could not run (${reason}). The replacement order ${result.newOrder.orderNumber} is placed and unpaid with ${result.extraChargeDueMinor} minor units extra due — collect it through the normal payment flow; no top-up charge was invented.`);
      }
      const refundAmount = Number(line.price_minor) * Number(line.quantity);
      try {
        const issued = await issueRefund(client, orgId, provider, {
          providerIntentId: intent.provider_intent_id,
          amountMinor: refundAmount,
          reason: `Size exchange: refund of the original size so the replacement order (${result.newOrder.orderNumber}) can be paid in full`,
          returnRequestId: result.exchange.originalReturnRequestId,
        });
        // Link the refund to the exchange: fulfillSizeExchange only
        // records a refund_id for the cheaper case (its own
        // issueRefund); the gap-#2 refund issued here must be
        // recorded on the exchange row too, or the queue shows the
        // exchange as fulfilled with no refund evidence.
        await client.query("UPDATE size_exchanges SET refund_id = $1 WHERE id = $2", [issued.refund.refundId, exchangeId]);
        await writeAdminAudit(client, { orgId, memberId, entityType: "size_exchanges", entityId: exchangeId, action: "cx_size_exchange_original_refunded", details: { refund_id: issued.refund.refundId, amount_minor: refundAmount, new_order_id: result.newOrder.id }, traceId });
        return sizeExchangesPage(client, orgId, { searchParams: new URLSearchParams({ store: exchange.store_id }) }, { memberId }, null,
          `Exchange fulfilled. Original line refunded ${refundAmount} minor units (refund ${issued.refund.refundId}); replacement order ${result.newOrder.orderNumber} is payable in full through the normal test payment — net extra is the ${result.extraChargeDueMinor} minor units price difference.`);
      } catch (refundErr) {
        return sizeExchangesPage(client, orgId, { searchParams: new URLSearchParams({ store: exchange.store_id }) }, { memberId }, null,
          `Exchange fulfilled, but the original-line refund failed (${refundErr.message}). The replacement order ${result.newOrder.orderNumber} is placed and unpaid with ${result.extraChargeDueMinor} minor units extra due — collect it through the normal payment flow; no top-up charge was invented.`);
      }
    }
    return { status: 303, redirect: `/admin/cx/size-exchanges?store=${exchange.store_id}` };
  } catch (err) {
    return sizeExchangesPage(client, orgId, { searchParams: new URLSearchParams({ store: exchange.store_id }) }, { memberId }, err.message);
  }
}

/** POST /admin/cx/size-exchanges/:id/cancel. */
export async function sizeExchangeCancelRoute(client, orgId, { exchangeId, memberId, traceId }) {
  const denied = await denyWithoutPermission(client, orgId, memberId, CX_EXPERIENCE_PERMISSIONS.sizing);
  if (denied) return denied;
  const { rows: [exchange] } = await client.query("SELECT store_id FROM size_exchanges WHERE id = $1 AND org_id = $2", [exchangeId, orgId]);
  if (!exchange) return sizeExchangesPage(client, orgId, { searchParams: new URLSearchParams() }, { memberId }, "No such size exchange in this org.");
  try {
    await cancelSizeExchange(client, orgId, exchange.store_id, exchangeId, { memberId });
    await writeAdminAudit(client, { orgId, memberId, entityType: "size_exchanges", entityId: exchangeId, action: "cx_size_exchange_cancelled", details: {}, traceId });
    return { status: 303, redirect: `/admin/cx/size-exchanges?store=${exchange.store_id}` };
  } catch (err) {
    return sizeExchangesPage(client, orgId, { searchParams: new URLSearchParams({ store: exchange.store_id }) }, { memberId }, err.message);
  }
}

// ---------------------------------------------------------------- creators

/** GET /admin/cx/creators — creator list + UGC review queue + payout statements per creator. */
export async function creatorsPage(client, orgId, url, { memberId = null } = {}, error = null) {
  const denied = await gateView(client, orgId, memberId, CX_EXPERIENCE_PERMISSIONS.creators);
  if (denied) return denied;
  const orgName = await getOrgName(client, orgId);
  const creators = await listCreators(client, orgId, {});
  const creatorId = url.searchParams.get("creator") || creators[0]?.id || "";
  const content = await listCreatorContent(client, orgId, { status: "draft" });
  const creatorNames = new Map(creators.map((c) => [c.id, c.displayName]));
  const { rows: products } = content.length > 0
    ? await client.query("SELECT id, name FROM products WHERE id = ANY($1::uuid[])", [[...new Set(content.map((c) => c.productId))]])
    : { rows: [] };
  const productNames = new Map(products.map((p) => [p.id, p.name]));
  const statements = creatorId ? await listPayoutStatements(client, orgId, creatorId, {}) : [];
  const summary = creatorId ? await getCreatorPayoutSummary(client, orgId, creatorId) : null;
  const today = new Date().toISOString().slice(0, 10);
  const monthStart = today.slice(0, 8) + "01";
  const body = `
${error ? `<p class="error">${escapeHtml(error)}</p>` : ""}
<h1>Creators</h1>
<p>Creator profiles, user-generated content review, and payout statements. Approved content is labelled creator content on the product page — never a verified review. Payout statements are records of what is owed: issuing or marking one paid moves no money — marking paid records an out-of-band payment only.</p>
${cxLinks()}
<h2>Creators</h2>
${table(["Display name", "Affiliate ref", "Channels", "Status", ""], creators.map((c) => [
  escapeHtml(c.displayName),
  escapeHtml(c.affiliateRef ?? "—"),
  (c.channels ?? []).map((ch) => `${escapeHtml(ch.platform)}: ${escapeHtml(ch.handle)}`).join("<br>") || "—",
  escapeHtml(c.status),
  `${c.status === "active" ? `<form method="post" action="/admin/cx/creators/${c.id}/pause" style="display:inline"><button type="submit">Pause</button></form>` : `<form method="post" action="/admin/cx/creators/${c.id}/activate" style="display:inline"><button type="submit">Activate</button></form>`} <a href="/admin/cx/creators?creator=${c.id}">Payouts</a>`,
]))}
<h3>Add a creator</h3>
<form method="post" action="/admin/cx/creators"><p><label>Display name <input name="display_name" required></label>
<label>Customer ID (optional) <input name="customer_id"></label>
<label>Affiliate code (optional — must exist) <input name="affiliate_ref"></label>
<label>Payout ref (optional — vault:// only) <input name="payout_method_ref"></label>
<button type="submit">Add creator</button></p></form>
<h2>UGC review queue (drafts)</h2>
<p>Approving needs rights cleared — the route enforces it and surfaces the engine's error honestly when rights are not cleared.</p>
${table(["Creator", "Product", "Kind", "Content", "Rights", ""], content.map((c) => [
  escapeHtml(creatorNames.get(c.creatorId) ?? c.creatorId.slice(0, 8)),
  escapeHtml(productNames.get(c.productId) ?? c.productId.slice(0, 8)),
  escapeHtml(c.kind),
  escapeHtml((c.body ?? c.mediaUrl ?? "").slice(0, 120)),
  escapeHtml(c.rightsStatus ?? "pending"),
  `<form method="post" action="/admin/cx/creator-content/${c.id}/approve" style="display:inline"><label>Rights <select name="rights_status"><option value="cleared">cleared</option><option value="pending">pending</option><option value="rejected">rejected</option></select></label> <button type="submit">Approve</button></form> <form method="post" action="/admin/cx/creator-content/${c.id}/reject" style="display:inline"><button type="submit">Reject</button></form>`,
]))}
${creatorId ? `
<h2>Payout statements — ${escapeHtml(creatorNames.get(creatorId) ?? "")}</h2>
${summary ? `<p>Outstanding: <strong>${summary.outstandingMinor} minor units</strong> (draft ${summary.draftMinor} + issued ${summary.issuedMinor}) &middot; Recorded as paid: ${summary.paidMinor} &middot; Total: ${summary.totalMinor}.</p>` : ""}
${table(["Period", "Amount", "Status", ""], statements.map((s) => [
  `${escapeHtml(s.periodStart)} – ${escapeHtml(s.periodEnd)}`,
  String(s.amountMinor),
  escapeHtml(s.status),
  s.status === "draft"
    ? `<form method="post" action="/admin/cx/payouts/${s.id}/issue" style="display:inline"><button type="submit">Issue</button></form>`
    : s.status === "issued"
      ? `<form method="post" action="/admin/cx/payouts/${s.id}/mark-paid" style="display:inline"><button type="submit">Mark paid (out-of-band payment already made)</button></form>`
      : "",
]))}
<h3>Generate a statement</h3>
<form method="post" action="/admin/cx/creators/${creatorId}/payouts"><p><label>Period start <input type="date" name="period_start" value="${monthStart}" required></label>
<label>Period end <input type="date" name="period_end" value="${today}" required></label>
<button type="submit">Generate (or regenerate draft)</button></p></form>
` : "<p>Add a creator to manage payout statements.</p>"}`;
  return { status: 200, html: renderAdminPage({ orgName, title: "Creators", body }) };
}

/** POST /admin/cx/creators — create a creator. */
export async function creatorCreateRoute(client, orgId, { form, memberId, traceId }) {
  const denied = await denyWithoutPermission(client, orgId, memberId, CX_EXPERIENCE_PERMISSIONS.creators);
  if (denied) return denied;
  try {
    const creator = await createCreator(client, orgId, {
      displayName: (form.get("display_name") ?? "").trim(),
      customerId: parseOptionalText(form, "customer_id"),
      affiliateRef: parseOptionalText(form, "affiliate_ref"),
      payoutMethodRef: parseOptionalText(form, "payout_method_ref"),
      channels: [],
    });
    await writeAdminAudit(client, { orgId, memberId, entityType: "creators", entityId: creator.id, action: "cx_creator_created", details: { display_name: creator.displayName }, traceId });
    return { status: 303, redirect: "/admin/cx/creators" };
  } catch (err) {
    const message = err.issues ? `Invalid creator input: ${err.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ")}` : err.message;
    return creatorsPage(client, orgId, { searchParams: new URLSearchParams() }, { memberId }, message);
  }
}

/** POST /admin/cx/creators/:id/pause|activate. */
export async function creatorStatusRoute(client, orgId, { creatorId, action, memberId, traceId }) {
  const denied = await denyWithoutPermission(client, orgId, memberId, CX_EXPERIENCE_PERMISSIONS.creators);
  if (denied) return denied;
  try {
    const creator = action === "pause" ? await pauseCreator(client, orgId, creatorId) : await activateCreator(client, orgId, creatorId);
    await writeAdminAudit(client, { orgId, memberId, entityType: "creators", entityId: creator.id, action: `cx_creator_${action}d`, details: { status: creator.status }, traceId });
    return { status: 303, redirect: "/admin/cx/creators" };
  } catch (err) {
    return creatorsPage(client, orgId, { searchParams: new URLSearchParams() }, { memberId }, err.message);
  }
}

/** POST /admin/cx/creator-content/:id/approve — rights must be cleared; the engine enforces it. */
export async function creatorContentApproveRoute(client, orgId, { contentId, form, memberId, traceId }) {
  const denied = await denyWithoutPermission(client, orgId, memberId, CX_EXPERIENCE_PERMISSIONS.creators);
  if (denied) return denied;
  const rightsStatus = (form.get("rights_status") ?? "cleared").trim();
  try {
    const content = await approveCreatorContent(client, orgId, contentId, { reviewedBy: memberId ?? "owner", rightsStatus });
    await writeAdminAudit(client, { orgId, memberId, entityType: "creator_content", entityId: content.id, action: "cx_creator_content_approved", details: { rights_status: rightsStatus }, traceId });
    return { status: 303, redirect: "/admin/cx/creators" };
  } catch (err) {
    return creatorsPage(client, orgId, { searchParams: new URLSearchParams() }, { memberId }, err.message);
  }
}

/** POST /admin/cx/creator-content/:id/reject. */
export async function creatorContentRejectRoute(client, orgId, { contentId, memberId, traceId }) {
  const denied = await denyWithoutPermission(client, orgId, memberId, CX_EXPERIENCE_PERMISSIONS.creators);
  if (denied) return denied;
  try {
    const content = await rejectCreatorContent(client, orgId, contentId, { reviewedBy: memberId ?? "owner" });
    await writeAdminAudit(client, { orgId, memberId, entityType: "creator_content", entityId: content.id, action: "cx_creator_content_rejected", details: {}, traceId });
    return { status: 303, redirect: "/admin/cx/creators" };
  } catch (err) {
    return creatorsPage(client, orgId, { searchParams: new URLSearchParams() }, { memberId }, err.message);
  }
}

/** POST /admin/cx/creators/:id/payouts — generate (or regenerate a draft) statement for a period. */
export async function payoutGenerateRoute(client, orgId, { creatorId, form, memberId, traceId }) {
  const denied = await denyWithoutPermission(client, orgId, memberId, CX_EXPERIENCE_PERMISSIONS.creators);
  if (denied) return denied;
  const periodStart = (form.get("period_start") ?? "").trim();
  const periodEnd = (form.get("period_end") ?? "").trim();
  try {
    const statement = await generatePayoutStatement(client, orgId, creatorId, { periodStart, periodEnd });
    await writeAdminAudit(client, { orgId, memberId, entityType: "creator_payout_statements", entityId: statement.id, action: "cx_payout_statement_generated", details: { period_start: periodStart, period_end: periodEnd, amount_minor: statement.amountMinor }, traceId });
    return { status: 303, redirect: `/admin/cx/creators?creator=${creatorId}` };
  } catch (err) {
    return creatorsPage(client, orgId, { searchParams: new URLSearchParams({ creator: creatorId }) }, { memberId }, err.message);
  }
}

/** POST /admin/cx/payouts/:id/issue — status only, no money moves. */
export async function payoutIssueRoute(client, orgId, { statementId, memberId, traceId }) {
  const denied = await denyWithoutPermission(client, orgId, memberId, CX_EXPERIENCE_PERMISSIONS.creators);
  if (denied) return denied;
  try {
    const statement = await issuePayoutStatement(client, orgId, statementId);
    await writeAdminAudit(client, { orgId, memberId, entityType: "creator_payout_statements", entityId: statement.id, action: "cx_payout_statement_issued", details: { amount_minor: statement.amountMinor }, traceId });
    return { status: 303, redirect: `/admin/cx/creators?creator=${statement.creatorId}` };
  } catch (err) {
    return creatorsPage(client, orgId, { searchParams: new URLSearchParams() }, { memberId }, err.message);
  }
}

/** POST /admin/cx/payouts/:id/mark-paid — records an OUT-OF-BAND payment only; it does not send money. */
export async function payoutPaidRoute(client, orgId, { statementId, memberId, traceId }) {
  const denied = await denyWithoutPermission(client, orgId, memberId, CX_EXPERIENCE_PERMISSIONS.creators);
  if (denied) return denied;
  try {
    const statement = await markPayoutStatementPaid(client, orgId, statementId);
    await writeAdminAudit(client, { orgId, memberId, entityType: "creator_payout_statements", entityId: statement.id, action: "cx_payout_statement_marked_paid_out_of_band", details: { amount_minor: statement.amountMinor }, traceId });
    return { status: 303, redirect: `/admin/cx/creators?creator=${statement.creatorId}` };
  } catch (err) {
    return creatorsPage(client, orgId, { searchParams: new URLSearchParams() }, { memberId }, err.message);
  }
}

// ---------------------------------------------------------------- protocols

/** GET /admin/cx/protocols — AP2 / A2A / MCP status + sessions + events. No row = default on. */
export async function protocolsPage(client, orgId, url, { memberId = null } = {}, error = null) {
  const denied = await gateView(client, orgId, memberId, CX_EXPERIENCE_PERMISSIONS.protocols);
  if (denied) return denied;
  const orgName = await getOrgName(client, orgId);
  const stores = await getStores(client);
  const storeId = url.searchParams.get("store") || stores[0]?.id || "";
  const protocol = url.searchParams.get("protocol") || "";
  const statuses = storeId ? await getProtocolStatus(client, orgId, storeId) : [];
  const sessions = storeId ? await listProtocolSessions(client, orgId, { storeId, protocol: protocol || null }) : [];
  const events = storeId ? await listProtocolEvents(client, orgId, { storeId, protocol: protocol || null }) : [];
  const body = `
${error ? `<p class="error">${escapeHtml(error)}</p>` : ""}
<h1>Agentic Protocols</h1>
<p>AP2 (agent payments), A2A (agent-to-agent shopping tasks) and MCP (shopping tools) over the UCP/ACP gateway. A protocol with no row is enabled by default — shown as enabled/active, not "not configured". UCP/ACP discovery stays in the agentic discovery analytics, not here. No live enrolment exists (no Google/ChatGPT/Stripe enrolment); the test provider/agent is what tests exercise.</p>
${cxLinks()}
<form method="get" action="/admin/cx/protocols"><label>Store <select name="store"><option value="">— pick a store —</option>${stores.map((s) => `<option value="${s.id}"${s.id === storeId ? " selected" : ""}>${escapeHtml(s.name)}</option>`).join("")}</select></label> <label>Protocol <select name="protocol"><option value="">All protocols</option>${["ap2", "a2a", "mcp"].map((p) => `<option value="${p}"${p === protocol ? " selected" : ""}>${escapeHtml(p)}</option>`).join("")}</select></label> <button type="submit">Show</button></form>
${storeId ? `
<h2>Status</h2>
${table(["Protocol", "Enabled", "Status", ""], statuses.map((s) => [
  escapeHtml(s.protocol),
  s.enabled ? "yes — enabled (default on when never changed)" : "no — disabled",
  escapeHtml(s.status),
  s.enabled
    ? `<form method="post" action="/admin/cx/protocols/${s.protocol}/disable" style="display:inline"><input type="hidden" name="store_id" value="${escapeHtml(storeId)}"><button type="submit">Disable</button></form>`
    : `<form method="post" action="/admin/cx/protocols/${s.protocol}/enable" style="display:inline"><input type="hidden" name="store_id" value="${escapeHtml(storeId)}"><button type="submit">Enable</button></form>`,
]))}
<h2>Sessions</h2>
${table(["Protocol", "Agent session", "Task", "Status", "When"], sessions.map((s) => [
  escapeHtml(s.protocol),
  escapeHtml(String(s.agent_session_id).slice(0, 8)),
  escapeHtml(String(s.task_id).slice(0, 24)),
  escapeHtml(s.status),
  escapeHtml(new Date(s.created_at).toISOString().slice(0, 19).replace("T", " ")),
]))}
<h2>Events</h2>
${table(["Protocol", "Event", "Session", "When"], events.map((e) => [
  escapeHtml(e.protocol),
  escapeHtml(e.event_type),
  e.session_id ? escapeHtml(String(e.session_id).slice(0, 8)) : "—",
  escapeHtml(new Date(e.created_at).toISOString().slice(0, 19).replace("T", " ")),
]))}` : "<p>Pick a store to see its protocol status.</p>"}`;
  return { status: 200, html: renderAdminPage({ orgName, title: "Agentic Protocols", body }) };
}

/** POST /admin/cx/protocols/:protocol/enable|disable. */
export async function protocolToggleRoute(client, orgId, { protocol, action, form, memberId, traceId }) {
  const denied = await denyWithoutPermission(client, orgId, memberId, CX_EXPERIENCE_PERMISSIONS.protocols);
  if (denied) return denied;
  const storeId = (form.get("store_id") ?? "").trim();
  try {
    if (action === "enable") await enableProtocol(client, orgId, storeId, protocol);
    else await disableProtocol(client, orgId, storeId, protocol);
    await writeAdminAudit(client, { orgId, memberId, entityType: "agentic_protocols", entityId: storeId, action: `cx_protocol_${action}d`, details: { storeId, protocol }, traceId });
    return { status: 303, redirect: `/admin/cx/protocols?store=${storeId}` };
  } catch (err) {
    return protocolsPage(client, orgId, { searchParams: new URLSearchParams({ store: storeId }) }, { memberId }, err.message);
  }
}

// ---------------------------------------------------------------- storefront: gift cards

/**
 * Buy a gift card through the TEST PSP only, following the
 * Wave 0060 checkout payment pattern (createPaymentSession ->
 * simulate authorized -> capture -> confirm paid), then mint
 * the card with purchaseGiftCard and return its raw code ONCE.
 *
 * The charge needs an order (payment_intents.order_id is NOT
 * NULL and the intent amount always comes from the order row),
 * so a gift-card purchase order is created with the same
 * system-order pattern the size-exchange replacement order
 * uses (cart + checkout session + priced quote + order) — but
 * a gift card has NO product variant, so the order has NO
 * lines. merchant_orders.total_minor is trigger-derived from
 * lines + freight + tax − discount, so the order's total is
 * carried by setting freight_minor to the card amount (one
 * UPDATE, which fires the sync trigger); the priced quote
 * records the honest breakdown (subtotal = card amount,
 * freight/tax 0) and the confirmation page shows the card
 * amount, never a freight breakdown. verifyQuote refuses
 * lineless checkouts (checkout_empty), so the quote is
 * verified here by recomputing its hash with the same empty
 * lines it was created with, and the order is marked paid
 * through the shared markOrderPaid (the same paid-marking a
 * capture uses) — never a parallel paid writer. No live PSP,
 * no real money: the provider is always the test provider.
 */
export async function purchaseGiftCardWithTestPayment(client, orgId, storeId, provider, { amountMinor, currency, buyerCustomerId = null, buyer }) {
  if (!Number.isInteger(amountMinor) || amountMinor <= 0) {
    throw new Error("a gift card amount must be a positive integer in minor units");
  }
  if (typeof currency !== "string" || !/^[A-Z]{3}$/.test(currency)) {
    throw new Error("currency must be a 3-letter code");
  }
  const { rows: [store] } = await client.query("SELECT default_country, default_currency FROM stores WHERE id = $1 AND org_id = $2", [storeId, orgId]);
  if (!store) throw new Error("no such store in this org");
  const country = store.default_country ?? "US";
  const tokenHash = createHash("sha256").update(`gift-card-${randomUUID()}`).digest("hex");
  const { rows: [cart] } = await client.query(
    `INSERT INTO carts (store_id, session_token_hash, customer_id, currency, expires_at)
     VALUES ($1, $2, $3, $4, now() + interval '1 day') RETURNING id`,
    [storeId, tokenHash, buyerCustomerId, currency],
  );
  const { rows: [checkout] } = await client.query(
    `INSERT INTO checkout_sessions (cart_id, status, total_minor, currency, expires_at)
     VALUES ($1, 'created', $2, $3, now() + interval '1 day') RETURNING id`,
    [cart.id, amountMinor, currency],
  );
  const quoteExpiresAt = new Date(Date.now() + 3600e3);
  const quoteInput = {
    checkoutId: checkout.id,
    storeId,
    currency,
    country,
    subtotalMinor: amountMinor,
    freightMinor: 0,
    taxMinor: 0,
    discountMinor: 0,
    totalMinor: amountMinor,
    shippingRuleId: null,
    taxRuleId: null,
    expiresAt: quoteExpiresAt.toISOString(),
    lines: [],
  };
  const quoteHash = hashQuoteInput(quoteInput);
  const { rows: [pricedQuote] } = await client.query(
    `INSERT INTO checkout_price_quotes (org_id, checkout_id, store_id, currency, country, subtotal_minor, freight_minor, tax_minor, discount_minor, total_minor, shipping_rule_id, tax_rule_id, expires_at, hash)
     VALUES ($1, $2, $3, $4, $5, $6, 0, 0, 0, $6, NULL, NULL, $7, $8) RETURNING id`,
    [orgId, checkout.id, storeId, currency, country, amountMinor, quoteExpiresAt.toISOString(), quoteHash],
  );
  const { rows: [{ n }] } = await client.query("SELECT nextval('order_number_seq') AS n");
  const orderNumber = `ORD-${String(n).padStart(6, "0")}`;
  const { rows: [order] } = await client.query(
    `INSERT INTO merchant_orders (store_id, checkout_id, order_number, status, currency, customer_id, freight_minor, tax_minor, discount_minor, price_quote_id)
     VALUES ($1, $2, $3, 'placed', $4, $5, 0, 0, 0, $6) RETURNING id, order_number, total_minor, currency`,
    [storeId, checkout.id, orderNumber, currency, buyerCustomerId, pricedQuote.id],
  );
  // No lines: the total is carried by freight_minor (see the
  // header comment) — this UPDATE fires the sync trigger, so
  // total_minor becomes the card amount.
  await client.query("UPDATE merchant_orders SET freight_minor = $1 WHERE id = $2", [amountMinor, order.id]);
  await client.query("UPDATE carts SET status = 'converted' WHERE id = $1", [cart.id]);
  const { rows: [priced] } = await client.query("SELECT total_minor FROM merchant_orders WHERE id = $1", [order.id]);
  if (Number(priced.total_minor) !== amountMinor) {
    throw new Error(`gift-card purchase order total ${priced.total_minor} does not equal the card amount ${amountMinor}`);
  }
  const session = await createPaymentSession(client, orgId, provider, { orderId: order.id, buyer });
  await provider.simulateCustomerPayment(client, { providerIntentId: session.providerIntentId, outcome: "authorized" });
  await provider.capturePayment(client, { providerIntentId: session.providerIntentId });
  const { rows: [intent] } = await client.query(
    "SELECT provider_intent_id, amount_minor, currency, status FROM payment_intents WHERE provider_intent_id = $1",
    [session.providerIntentId],
  );
  if (!intent || !["captured", "succeeded"].includes(intent.status)) {
    throw new Error(`the test payment did not capture (status is ${intent?.status ?? "missing"}) — the gift card was not minted`);
  }
  if (Number(intent.amount_minor) !== amountMinor || intent.currency !== currency) {
    throw new Error("the captured test payment does not match the gift-card amount — the gift card was not minted");
  }
  // Lineless-quote verification (verifyQuote refuses an empty
  // checkout): recompute the stored hash from the same inputs.
  if (hashQuoteInput(quoteInput) !== quoteHash) {
    throw new Error("the gift-card price quote no longer verifies — the gift card was not minted");
  }
  const paid = await markOrderPaid(client, orgId, { id: order.id, order_number: orderNumber, total_minor: amountMinor, currency }, { providerIntentId: intent.provider_intent_id, provider: "test", actorRef: intent.provider_intent_id });
  const minted = await purchaseGiftCard(client, orgId, storeId, {
    amountMinor,
    currency,
    buyerCustomerId,
    orderId: order.id,
  });
  const traceId = await client.query("SELECT current_setting('app.trace_id', true) AS t");
  await client.query(
    `INSERT INTO audit_events (org_id, actor_type, actor_ref, entity_type, entity_id, action, details, trace_id)
     VALUES ($1, 'customer', $2, 'gift_cards', $3, 'gift_card_purchased', $4::jsonb, $5)`,
    [orgId, buyerCustomerId, minted.giftCard.id, JSON.stringify({ order_id: order.id, order_number: orderNumber, amount_minor: amountMinor, currency }), traceId.rows[0].t || null],
  );
  return {
    giftCard: minted.giftCard,
    transaction: minted.transaction,
    code: minted.code,
    order: paid.order,
  };
}

/** Look a gift card up by code for the balance-lookup form (balance/status only — never the raw code back). */
export async function lookupGiftCardForPage(client, orgId, code) {
  const card = await lookupGiftCardByCode(client, orgId, code);
  const transactions = await listGiftCardTransactions(client, orgId, card.id, { limit: 50 });
  return { card, transactions };
}

// ---------------------------------------------------------------- storefront: account loyalty

/** Everything the account page shows about loyalty: program, account + ledger, store credit, referrals, gift cards bought on the customer's orders. */
export async function getAccountLoyalty(client, orgId, storeId, customerId) {
  const program = await getLoyaltyProgram(client, orgId, storeId);
  const account = await getLoyaltyAccount(client, orgId, storeId, customerId);
  const ledger = account ? await listLoyaltyLedger(client, orgId, storeId, customerId, { limit: 50 }) : [];
  const creditBalance = await getStoreCreditBalance(client, orgId, storeId, customerId);
  const creditLedger = await listStoreCreditLedger(client, orgId, storeId, customerId, { limit: 50 });
  const referrals = await listReferralsForReferrer(client, orgId, storeId, customerId, { limit: 50 });
  const { rows: giftCards } = await client.query(
    `SELECT g.id, g.initial_minor, g.balance_minor, g.currency, g.status, g.purchased_order_id, g.expires_at, g.created_at,
            o.order_number AS order_number
       FROM gift_cards g JOIN merchant_orders o ON o.id = g.purchased_order_id
      WHERE g.org_id = $1 AND g.store_id = $2 AND o.customer_id = $3
      ORDER BY g.created_at DESC LIMIT 50`,
    [orgId, storeId, customerId],
  );
  for (const card of giftCards) {
    card.transactions = await listGiftCardTransactions(client, orgId, card.id, { limit: 20 });
  }
  return { program, account, ledger, creditBalance, creditLedger, referrals, giftCards };
}

/** The loyalty section HTML for the account page (rendered by the server, not render.mjs — it needs no shell). */
export function renderAccountLoyaltySection(loyalty) {
  const { program, account, ledger, creditBalance, creditLedger, referrals, giftCards } = loyalty;
  const referralRows = referrals.map((r) => `<li>Code <strong>${escapeHtml(r.code)}</strong> — ${escapeHtml(r.status)}${r.refereeCustomerId ? " — referee joined" : " — waiting for a referee"}${r.rewardedOrderId ? " — rewarded" : ""} (referrer ${r.referrerRewardPoints} pts, referee ${r.refereeRewardPoints} pts)</li>`).join("");
  const giftRows = giftCards.map((g) => `<li>Gift card on order ${escapeHtml(g.order_number ?? "")} — balance ${escapeHtml(formatPrice(g.balanceMinor, g.currency))} of ${escapeHtml(formatPrice(g.initialMinor, g.currency))} — ${escapeHtml(g.status)}${g.expiresAt ? ` — expires ${escapeHtml(new Date(g.expiresAt).toISOString().slice(0, 10))}` : ""} (the code was shown once at purchase and is never shown again)</li>`).join("");
  return `<h2>Loyalty &amp; rewards</h2>
${program ? `<p>Program: <strong>${escapeHtml(program.status)}</strong> — ${program.pointsPer1000Minor} points per 1000 minor units spent; 1 point = ${program.pointsValueMinor} minor units off a future order.</p>` : "<p>No loyalty program for this store yet.</p>"}
${account ? `<p>Your points: <strong>${account.pointsBalance}</strong> (lifetime ${account.lifetimePoints})${account.tier ? ` — tier ${escapeHtml(account.tier)}` : ""}.</p>
${ledger.length === 0 ? "<p>No points activity yet.</p>" : `<ul>${ledger.map((l) => `<li>${escapeHtml(l.kind)} ${l.pointsDelta > 0 ? "+" : ""}${l.pointsDelta} points — balance ${l.balanceAfter}${l.reason ? ` — ${escapeHtml(l.reason)}` : ""} — ${escapeHtml(new Date(l.createdAt).toISOString().slice(0, 10))}</li>`).join("")}</ul>`}` : "<p>You have no loyalty points yet — points are earned on paid orders once the program is active.</p>"}
<h3>Store credit</h3>
<p>Balance: <strong>${creditBalance} minor units</strong>.</p>
${creditLedger.length === 0 ? "<p>No store-credit activity yet.</p>" : `<ul>${creditLedger.map((l) => `<li>${escapeHtml(l.kind)} ${l.amountMinor > 0 ? "+" : ""}${l.amountMinor} minor units — balance ${l.balanceAfter} — ${escapeHtml(l.source)}${l.reason ? ` — ${escapeHtml(l.reason)}` : ""} — ${escapeHtml(new Date(l.createdAt).toISOString().slice(0, 10))}</li>`).join("")}</ul>`}
<h3>Gift cards you bought</h3>
${giftRows ? `<ul>${giftRows}</ul>` : "<p>No gift cards bought on your orders yet. <a href=\"/gift-cards\">Buy a gift card</a>.</p>"}
<h3>Referrals</h3>
${referralRows ? `<ul>${referralRows}</ul>` : "<p>No referral code yet — the store owner creates one for you.</p>"}
<p><a href="/gift-cards">Gift cards</a> &middot; <a href="/visual-search">Search by image</a></p>`;
}

// ---------------------------------------------------------------- storefront: visual search

/** Run a visual search from an uploaded buffer and attach product names for the page. */
export async function runVisualSearchForPage(client, orgId, storeId, buffer, { limit = 10, fetchImage = undefined } = {}) {
  const result = await searchByImage(client, orgId, storeId, buffer, { limit, ...(fetchImage ? { fetchImage } : {}) });
  const productIds = result.results.map((r) => r.product_id);
  const { rows: products } = productIds.length > 0
    ? await client.query("SELECT id, name, slug FROM products WHERE id = ANY($1::uuid[])", [productIds])
    : { rows: [] };
  const byId = new Map(products.map((p) => [p.id, p]));
  return {
    ...result,
    method: VISUAL_SEARCH_METHOD,
    scoreLabel: VISUAL_SEARCH_SCORE_LABEL,
    results: result.results.map((r) => ({ ...r, product: byId.get(r.product_id) ?? null })),
  };
}

// ---------------------------------------------------------------- storefront: cart recovery

/**
 * GET /cart/recover?cart_id=<id>: resolve an abandoned cart for
 * its owner only. The cart must belong to this store, be
 * abandoned, and belong to the signed-in customer — an anonymous
 * id-only lookup exposes nothing (404). On success the cart is
 * reactivated with a FRESH token (the raw token is only stored
 * as a hash, so the original cannot be reconstructed) and the
 * caller sets the new cart cookie.
 */
export async function resolveAbandonedCart(client, storeId, cartId, customerId) {
  const { rows: [cart] } = await client.query(
    "SELECT id, store_id, customer_id, currency, status FROM carts WHERE id = $1 AND store_id = $2",
    [cartId, storeId],
  );
  if (!cart || cart.status !== "abandoned" || cart.customer_id !== customerId) return null;
  const token = randomUUID().replace(/-/g, "");
  const tokenHash = createHash("sha256").update(token).digest("hex");
  await client.query(
    "UPDATE carts SET status = 'active', session_token_hash = $1, expires_at = now() + interval '24 hours', updated_at = now() WHERE id = $2",
    [tokenHash, cart.id],
  );
  const { rows: lines } = await client.query(
    `SELECT ci.id, ci.variant_id, ci.quantity, ci.unit_price_minor, ci.currency,
            ci.unit_price_minor * ci.quantity AS line_total_minor,
            v.sku, p.slug AS product_slug, p.name AS product_name
     FROM cart_items ci JOIN product_variants v ON v.id = ci.variant_id
     JOIN products p ON p.id = v.product_id WHERE ci.cart_id = $1 ORDER BY ci.created_at ASC`,
    [cart.id],
  );
  return { cart, token, lines };
}

// ---------------------------------------------------------------- storefront: size exchanges (account)

/** Size exchanges for one order (account view), with the extra charge due on pricier replacements. */
export async function listSizeExchangesForOrder(client, orgId, storeId, orderId) {
  const { rows } = await client.query(
    `SELECT se.*, o.order_number AS original_order_number
       FROM size_exchanges se JOIN merchant_orders o ON o.id = se.original_order_id
      WHERE se.org_id = $1 AND se.store_id = $2 AND se.original_order_id = $3
      ORDER BY se.created_at DESC`,
    [orgId, storeId, orderId],
  );
  return rows.map((r) => ({
    id: r.id,
    status: r.status,
    productId: r.product_id,
    fromVariantId: r.from_variant_id,
    toVariantId: r.to_variant_id,
    priceDifferenceMinor: Number(r.price_difference_minor),
    refundId: r.refund_id,
    newOrderId: r.new_order_id,
    originalOrderNumber: r.original_order_number,
    createdAt: r.created_at,
  }));
}

/** The size-exchange section HTML for the account order page. */
export function renderAccountExchangesSection(exchanges, { returnOptions = [], productSizes = [] } = {}) {
  const rows = exchanges.map((e) => `<li>Exchange ${escapeHtml(e.status)} — price difference ${e.priceDifferenceMinor} minor units${e.priceDifferenceMinor > 0 ? ` — ${e.priceDifferenceMinor} extra due on the replacement order (pay it in full through the normal checkout payment)` : e.priceDifferenceMinor < 0 ? ` — ${-e.priceDifferenceMinor} refunded` : " — even exchange, no money moves"}${e.newOrderId ? ` — replacement order ${escapeHtml(e.newOrderId.slice(0, 8))}` : ""}</li>`).join("");
  const form = returnOptions.length === 0
    ? ""
    : `<h3>Exchange for another size</h3>
<p>From an approved or received size_fit return, pick a replacement size. The replacement is priced at its own variant price; the difference is settled as described above.</p>
<form method="post" action="/account/orders/${escapeHtml(returnOptions[0].orderId)}/size-exchanges">
<p><label>Return <select name="return_request_id">${returnOptions.map((r) => `<option value="${escapeHtml(r.returnRequestId)}">${escapeHtml(r.rmaNumber ?? r.returnRequestId.slice(0, 8))} — ${escapeHtml(r.status)}</option>`).join("")}</select></label>
<label>Product <select name="product_id">${[...new Map(returnOptions.map((r) => [r.productId, r.productName]))].map(([id, name]) => `<option value="${escapeHtml(id)}">${escapeHtml(name)}</option>`).join("")}</select></label>
<label>From variant <select name="from_variant_id">${returnOptions.map((r) => `<option value="${escapeHtml(r.fromVariantId)}">${escapeHtml(r.fromSize ?? r.fromVariantId.slice(0, 8))}</option>`).join("")}</select></label>
<label>Replacement size <select name="to_variant_id">${productSizes.map((v) => `<option value="${escapeHtml(v.variantId)}">${escapeHtml(v.size ?? v.sku)} — ${v.priceMinor}</option>`).join("")}</select></label>
<button type="submit">Request size exchange</button></p></form>`;
  return `${rows ? `<h3>Size exchanges</h3><ul>${rows}</ul>` : ""}${form}`;
}

/** Request a size exchange as the account owner: the return must belong to this customer's order. */
export async function requestSizeExchangeForAccount(client, orgId, storeId, customerId, { returnRequestId, productId, fromVariantId, toVariantId }) {
  const { rows: [ret] } = await client.query(
    `SELECT rr.id, o.customer_id FROM return_requests rr JOIN merchant_orders o ON o.id = rr.order_id
      WHERE rr.id = $1 AND o.store_id = $2`,
    [returnRequestId, storeId],
  );
  if (!ret || ret.customer_id !== customerId) throw new Error("that return does not belong to your account");
  return requestSizeExchange(client, orgId, storeId, { returnRequestId, productId, fromVariantId, toVariantId });
}

// ---------------------------------------------------------------- storefront: PDP fit + creator content

/** Fit recommendation + approved creator content for a PDP. Never throws: a failure leaves both sections empty. */
export async function getFitAndCreatorForPdp(client, orgId, storeId, productId, customerId) {
  let fit = { size: null, basis: null, reason: "no_basis" };
  try {
    fit = await recommendSize(client, orgId, storeId, { customerId: customerId ?? null, productId });
  } catch {
    fit = { size: null, basis: null, reason: "no_basis" };
  }
  let creatorContent = [];
  try {
    creatorContent = await listApprovedContentForProduct(client, orgId, storeId, productId);
  } catch {
    creatorContent = [];
  }
  return { fit, creatorContent };
}

/** The PDP fit section: a recommendation WITH its basis, or the size chart when there is no basis — never a guessed size. */
export function renderPdpFitSection(fit) {
  if (fit?.size) {
    return `<h2>Your size</h2><p><strong>Recommended size: ${escapeHtml(fit.size)}</strong> — ${escapeHtml(fit.basis ?? "")}.</p>`;
  }
  return `<h2>Your size</h2><p class="muted">No fit recommendation for you yet — see the size chart below instead of a guessed size.</p>`;
}

/** The PDP creator-content section: labelled as creator content with the creator's display name, never as a verified review. */
export function renderPdpCreatorSection(creatorContent) {
  if (!creatorContent || creatorContent.length === 0) return "";
  const rows = creatorContent.map((c) => `<li><p>${c.body ? escapeHtml(c.body) : ""}${c.mediaUrl ? ` <a href="${escapeHtml(c.mediaUrl)}">Photo</a>` : ""}</p><p class="muted">Creator content — by ${escapeHtml(c.creatorDisplayName)} (${escapeHtml(c.kind)}). This is creator content, not a verified review.</p></li>`).join("");
  return `<h2>Creator content</h2><ul>${rows}</ul>`;
}

export { getStores };
