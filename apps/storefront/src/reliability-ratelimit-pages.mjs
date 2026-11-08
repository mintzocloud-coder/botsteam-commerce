// @botsteam-commerce/storefront — Wave 0066: rate-limit + bot
// mitigation admin pages.
//
// INTEGRATOR WIRING (admin.mjs / server.mjs — this file changes
// neither; the integrator adds the dispatch):
//   import { rateLimitPage, rateLimitLiftRoute } from "./reliability-ratelimit-pages.mjs";
//   // handleAdmin POST (CSRF is checked in handleAdmin before
//   // dispatch, exactly as for the 0061 BI routes):
//   //   /admin/reliability/rate-limits/lift -> rateLimitLiftRoute
//   // handleAdmin GET:
//   //   /admin/reliability/rate-limits      -> rateLimitPage
//   // + ADMIN_NAV entry: { href: "/admin/reliability/rate-limits", label: "Rate Limits" }.
//
// Permission: reliability.ratelimit.manage. Page functions take
// { memberId }: when the wiring passes one, the view permission is
// enforced; when it does not, the page renders (the BI GET pattern
// — the owner session gate already ran). A null memberId on a POST
// route fails closed (denied) and the write never runs.
//
// Honesty rules, enforced here, not just in the engine:
// - Mitigation is rate-based + header-based ONLY — no CAPTCHA
//   vendor is integrated, and the page says so.
// - Every block is a row and is shown here — never a silent drop.
// - Known-good monitoring/health-check bots are never blocked; the
//   allowlist is named on the page.

import { escapeHtml } from "./render.mjs";
import {
  renderAdminPage,
  table,
  getOrgName,
  writeAdminAudit,
  denyWithoutPermission,
} from "./admin.mjs";
import {
  listBlocks,
  listBuckets,
  liftBlock,
  KNOWN_GOOD_BOT_UAS,
} from "../../../packages/commerce-core/src/reliability-rate-limit.mjs";

export const RELIABILITY_RATELIMIT_PERMISSIONS = {
  rateLimit: "reliability.ratelimit.manage",
};

async function gateView(client, orgId, memberId, permission) {
  if (memberId === null || memberId === undefined) return null;
  return denyWithoutPermission(client, orgId, memberId, permission);
}

/** GET /admin/reliability/rate-limits — live blocks + recent bucket counters. */
export async function rateLimitPage(client, orgId, url, { memberId = null } = {}, error = null) {
  const denied = await gateView(client, orgId, memberId, RELIABILITY_RATELIMIT_PERMISSIONS.rateLimit);
  if (denied) return denied;
  const orgName = await getOrgName(client, orgId);
  const blocks = await listBlocks(client, orgId, { limit: 20 });
  const buckets = await listBuckets(client, orgId, { limit: 20 });
  const live = blocks.filter((b) => b.status === "blocked");
  const body = `
${error ? `<p class="error">${escapeHtml(error)}</p>` : ""}
<h1>Rate Limits &amp; Bot Mitigation</h1>
<p>Durable fixed-window rate limits (counters survive restarts and coordinate across processes) plus temporary blocks. Mitigation is <strong>rate-based + header-based only — no CAPTCHA vendor is integrated</strong>. Every block is logged here; nothing is dropped silently.</p>
<p>Known-good bots are never blocked (allowlisted user-agents, substring match): ${KNOWN_GOOD_BOT_UAS.map((u) => escapeHtml(u)).join(", ")}.</p>
<h2>Blocks${live.length > 0 ? ` — ${live.length} live` : ""}</h2>
${table(["Key", "Reason", "Status", "Expires", ""], blocks.map((b) => [
  escapeHtml(b.key),
  escapeHtml(b.reason),
  escapeHtml(b.status),
  escapeHtml(b.expiresAt ? String(b.expiresAt) : "—"),
  b.status === "blocked"
    ? `<form method="post" action="/admin/reliability/rate-limits/lift" style="display:inline"><input type="hidden" name="block_id" value="${b.id}"><button type="submit">Lift</button></form>`
    : "",
]))}
<h2>Recent buckets</h2>
<p>Fixed-window counters: key, window start, hits in that window. Global (pre-auth) buckets have no org of their own and are shown here too.</p>
${table(["Key", "Window start", "Hits"], buckets.map((b) => [
  escapeHtml(b.key),
  escapeHtml(b.window_start),
  String(b.count),
]))}
`;
  return { status: 200, html: renderAdminPage({ orgName, title: "Rate Limits", body }) };
}

/** POST /admin/reliability/rate-limits/lift — lift a block (blocked -> lifted). */
export async function rateLimitLiftRoute(client, orgId, { form, memberId, traceId }) {
  const denied = await denyWithoutPermission(client, orgId, memberId, RELIABILITY_RATELIMIT_PERMISSIONS.rateLimit);
  if (denied) return denied;
  const blockId = (form.get("block_id") ?? "").trim();
  try {
    if (!blockId) throw new Error("Pick a block to lift.");
    const lifted = await liftBlock(client, { orgId, blockId });
    await writeAdminAudit(client, { orgId, memberId, entityType: "reliability_rate_limit_blocks", entityId: lifted.id, action: "reliability_rate_limit_block_lifted", details: { key: lifted.key, reason: lifted.reason }, traceId });
    return { status: 303, redirect: "/admin/reliability/rate-limits" };
  } catch (err) {
    return rateLimitPage(client, orgId, { searchParams: new URLSearchParams() }, { memberId }, err.message);
  }
}
